// Notifications: each issue and pull request event the queue delivers
// becomes an entry in the inboxes of the people it concerns, one entry per
// thread, newest activity winning.
//
// - Recipients: the repository's watchers, and the thread's participants
//   (its author, assignees, and whoever opened, commented on or reviewed
//   it), less whoever acted. In a private repository only those who can
//   still read it.
// - Users the event's text @mentions (src/mentions.ts), even for actions
//   that notify nobody else (an edit that adds a mention); they then
//   follow the thread.
// - Runs after the batch's pushes are recorded, so its subrequests never
//   cost them theirs.
// - An inbox is written once per batch per user. A failed write retries
//   the messages that fed it; an entry already as new as the event is left
//   alone, so a retry neither repeats nor re-marks a read entry unread.
// - Events for a repository that is gone or re-created are dropped.
// - Email (src/mail.ts): once an inbox is written, each entry that was new
//   to it is emailed to the user's verified address, as their settings
//   ask ("participating" skips what only watching brought). A retried
//   message finds its entries already there and sends nothing again; a
//   failed send is logged and not retried. Mentions and review requests
//   are emailed at most MAX_PROMPTED_MAILS_PER_HOUR an hour from one
//   actor to one user.

import type { Catalog } from "../catalog/catalog";
import {
  NOTIFICATION_TITLE,
  ownsName,
  type NotificationEntry,
  type NotificationKind,
  type RepoRecord,
} from "../catalog/model";
import { roleAtLeast } from "../git/policy";
import { MAX_MENTIONS } from "../mentions";
import { log } from "../log";
import { notificationMail, type Mailer } from "../mail";
import type { IssueAction, IssueEvent } from "./issue";
import type { PullRequestAction, PullRequestEvent } from "./pull";

// What is worth an entry; edits, labels, milestones and thread
// resolutions are not.
const ISSUE_ACTIONS: ReadonlySet<IssueAction> = new Set([
  "opened",
  "closed",
  "reopened",
  "assigned",
  "commented",
]);
// Not auto_merge_enabled or auto_merge_disabled: shown on the pull
// request and in the activity feed, not sent.
const PULL_ACTIONS: ReadonlySet<PullRequestAction> = new Set([
  "opened",
  "closed",
  "reopened",
  "merged",
  "dequeued",
  "ready_for_review",
  "reviewed",
  "review_dismissed",
  "commented",
]);
// Inboxes written at once.
const INBOX_WRITERS = 6;
// Actions that make the actor a participant.
const JOINS: ReadonlySet<string> = new Set(["opened", "commented", "reviewed"]);

// Members notified through teams per event, at most.
export const MAX_TEAM_RECIPIENTS = 100;

// Members of an organisation's teams (by slug) to tell: still in it,
// not `skip` (the actor, the author and an agent author's owner), and
// readers of the repository; at most MAX_TEAM_RECIPIENTS, the cap applied
// to those who qualify. None for a user's repository.
async function teamRecipients(
  catalog: Catalog,
  org: string,
  slugs: readonly string[],
  skip: ReadonlySet<string>,
  reader: Reader,
): Promise<string[]> {
  if (slugs.length === 0) return [];
  const [teams, members] = await Promise.all([
    catalog.teamMembers(org, slugs),
    catalog.getMembers(org),
  ]);
  const candidates = [
    ...new Set([...teams.values()].flatMap((logins) => [...logins])),
  ].filter((login) => members[login] !== undefined && !skip.has(login));
  const found: string[] = [];
  // A few at a time, stopping once the cap is reached.
  for (
    let at = 0;
    at < candidates.length && found.length < MAX_TEAM_RECIPIENTS;
    at += 8
  ) {
    const batch = candidates.slice(at, at + 8);
    const checked = await Promise.all(batch.map(reader));
    for (const [i, login] of batch.entries())
      if (checked[i] === true && found.length < MAX_TEAM_RECIPIENTS)
        found.push(login);
  }
  return found;
}

export interface ThreadMessage {
  readonly event: IssueEvent | PullRequestEvent;
  readonly message: Message<unknown>;
}

export function threadId(
  owner: string,
  name: string,
  kind: NotificationKind,
  number: number,
): string {
  return `${owner}/${name}/${kind}/${number}`;
}

// Where email goes from, when it is set up.
export interface MailSetup {
  readonly mailer: Mailer;
  // PUBLIC_URL, for links, and its host, for thread ids.
  readonly base: string;
}

// Emails sent at once.
const MAIL_SENDERS = 4;

// Mention and review-request emails one actor's events send one user in
// an hour; past it the entries still reach the inbox, unemailed. Anyone
// can mention anyone in a public repository, and each comment would
// otherwise be one more email. A person working with someone stays far
// below it.
export const MAX_PROMPTED_MAILS_PER_HOUR = 20;
// Actors counted per user and hour, so the count stays a small part of
// the settings value; a new actor past it sends no such email that hour.
const MAX_PROMPTING_ACTORS = 100;
const PROMPTED: ReadonlySet<string> = new Set(["mention", "review_requested"]);

interface Source {
  readonly entry: NotificationEntry;
  readonly repo: RepoRecord;
  readonly commentId: string | undefined;
  // Text the email quotes instead of a comment: why a merge queue took
  // the pull request out.
  readonly text?: string;
}

// Delivers a batch's issue and pull request events. Answers the messages
// to retry: those whose inboxes could not all be written.
export async function notifyThreads(
  catalog: Catalog,
  items: readonly ThreadMessage[],
  mail: MailSetup | null = null,
): Promise<Set<Message<unknown>>> {
  const repos = new Map<string, Promise<RepoRecord | null>>();
  const access = new Map<string, Reader>();
  const inboxes = new Map<
    string,
    {
      entries: NotificationEntry[];
      sources: Source[];
      messages: Set<Message<unknown>>;
    }
  >();
  const failed = new Set<Message<unknown>>();
  for (const { event, message } of items) {
    try {
      const kind: NotificationKind = event.type === "issue" ? "issue" : "pull";
      // A draft opens quietly (marking it ready for review tells
      // everyone), but its mentions are still heard.
      const quiet =
        event.type === "pull_request" &&
        event.action === "opened" &&
        event.draft === true;
      const wanted =
        !quiet &&
        (kind === "issue"
          ? ISSUE_ACTIONS.has(event.action as IssueAction)
          : PULL_ACTIONS.has(event.action as PullRequestAction));
      // Whoever the text mentions hears of it, whatever the action (an
      // edit that adds a mention too); never the actor themselves.
      const named = (Array.isArray(event.mentions) ? event.mentions : [])
        .filter((login): login is string => typeof login === "string")
        .slice(0, MAX_MENTIONS);
      const mentioned = new Set(
        named.filter((login) => login !== event.by && !login.includes("/")),
      );
      // Teams ("org/team") are heard through their members.
      const mentionedTeams = named.filter((name) => name.includes("/"));
      // Those newly asked to review a pull request hear of it, as the
      // mentioned do.
      const requested = new Set(
        event.type === "pull_request" &&
          event.action === "review_requested" &&
          Array.isArray(event.reviewers)
          ? event.reviewers
              .filter((login): login is string => typeof login === "string")
              .filter((login) => login !== event.by)
              .slice(0, MAX_MENTIONS)
          : [],
      );
      const requestedTeams =
        event.type === "pull_request" &&
        event.action === "review_requested" &&
        Array.isArray(event.teams)
          ? event.teams
              .filter((slug): slug is string => typeof slug === "string")
              .slice(0, MAX_MENTIONS)
          : [];
      if (
        (!wanted &&
          mentioned.size === 0 &&
          requested.size === 0 &&
          mentionedTeams.length === 0 &&
          requestedTeams.length === 0) ||
        typeof event.generation !== "string"
      )
        continue;
      const repoKey = `${event.owner}/${event.repo}`;
      let loading = repos.get(repoKey);
      if (loading === undefined) {
        loading = catalog.findRepo(event.owner, event.repo, event.generation);
        repos.set(repoKey, loading);
      }
      const repo = await loading;
      if (
        repo === null ||
        repo.generation !== event.generation ||
        repo.state !== "active"
      )
        continue;
      const thread =
        kind === "issue"
          ? await catalog.getIssue(repo, event.number)
          : await catalog.getPull(repo, event.number);
      if (thread === null) continue;
      let reader = access.get(repoKey);
      if (reader === undefined) {
        reader = readerOf(catalog, repo);
        access.set(repoKey, reader);
      }
      // The members of the teams named, among the repository owner's
      // teams: never the actor, nor the author (or an agent author's
      // owner), who cannot review their own work.
      if (mentionedTeams.length > 0 || requestedTeams.length > 0) {
        const author = await catalog.getUser(thread.author);
        const skip = new Set([
          event.by,
          thread.author,
          ...(author?.kind === "agent" && author.owner !== undefined
            ? [author.owner]
            : []),
        ]);
        // Only a member of the organisation (or an agent of one) may
        // call on its teams: anyone else who can comment would reach up
        // to a whole team's inboxes.
        const actor = await catalog.getUser(event.by);
        const members =
          mentionedTeams.length > 0 ? await catalog.getMembers(repo.owner) : {};
        const member =
          members[event.by] !== undefined ||
          (actor?.kind === "agent" &&
            actor.owner !== undefined &&
            members[actor.owner] !== undefined);
        for (const login of await teamRecipients(
          catalog,
          repo.owner,
          (member ? mentionedTeams : []).flatMap((name) => {
            const [org, slug] = name.split("/") as [string, string];
            return org === repo.owner ? [slug] : [];
          }),
          skip,
          reader,
        ))
          mentioned.add(login);
        for (const login of await teamRecipients(
          catalog,
          repo.owner,
          requestedTeams,
          skip,
          reader,
        ))
          requested.add(login);
      }
      if (wanted && JOINS.has(event.action))
        await catalog.addThreadSubscriber(repo, kind, event.number, event.by);
      const [watchers, subscribers] = wanted
        ? await Promise.all([
            catalog.getWatchers(repo),
            catalog.getThreadSubscribers(repo, kind, event.number),
          ])
        : [[], []];
      const participants = new Set([
        thread.author,
        ...("assignees" in thread ? thread.assignees : []),
        ...("reviewers" in thread ? (thread.reviewers ?? []) : []),
        ...subscribers,
      ]);
      // Only users are notified: a name that is no account (or is an
      // organisation) is skipped. A mention may use a name the account was
      // renamed to; each becomes the account's login.
      const names = [...new Set([...mentioned, ...requested])];
      const logins = await Promise.all(
        names.map(
          async (name) => (await catalog.findUser(name))?.login ?? null,
        ),
      );
      const known = new Map<string, string>();
      names.forEach((name, index) => {
        const login = logins[index];
        if (login !== null && login !== undefined) known.set(name, login);
      });
      const usersOf = (from: Iterable<string>) =>
        new Set(
          [...from].flatMap((name) => {
            const login = known.get(name);
            return login === undefined ? [] : [login];
          }),
        );
      const mentionedUsers = usersOf(mentioned);
      const requestedUsers = usersOf(requested);
      const everyone = wanted
        ? new Set([
            ...watchers,
            ...participants,
            ...mentionedUsers,
            ...requestedUsers,
          ])
        : new Set([...mentionedUsers, ...requestedUsers]);
      // An empty actor is ore itself (a push merged it), never a person.
      if (event.by !== "") everyone.delete(event.by);
      const recipients = [...everyone];
      const checked = await Promise.all(recipients.map(reader));
      const allowed = recipients.filter((_, index) => checked[index]);
      // A mentioned reader follows the thread from now on, as a
      // participant.
      for (const login of allowed)
        if (mentionedUsers.has(login) || requestedUsers.has(login))
          await catalog.addThreadSubscriber(repo, kind, event.number, login);
      const title = [...thread.title].slice(0, NOTIFICATION_TITLE).join("");
      for (const login of allowed) {
        const entry: NotificationEntry = {
          id: threadId(repo.owner, repo.name, kind, event.number),
          owner: repo.owner,
          name: repo.name,
          generation: repo.generation,
          kind,
          number: event.number,
          title,
          action: event.action,
          by: event.by,
          at: event.at,
          reason: requestedUsers.has(login)
            ? "review_requested"
            : mentionedUsers.has(login)
              ? "mention"
              : participants.has(login)
                ? "participating"
                : "watching",
          unread: true,
        };
        let inbox = inboxes.get(login);
        if (inbox === undefined) {
          inbox = { entries: [], sources: [], messages: new Set() };
          inboxes.set(login, inbox);
        }
        inbox.entries.push(entry);
        inbox.sources.push({
          entry,
          repo,
          // An issue's comment is quoted in the email.
          commentId:
            event.type === "issue" && typeof event.commentId === "string"
              ? event.commentId
              : undefined,
          ...(event.type === "pull_request" && event.reason !== undefined
            ? { text: event.reason }
            : {}),
        });
        inbox.messages.add(message);
      }
    } catch (error) {
      log("error", "events.notify_failed", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        message: error instanceof Error ? error.message : String(error),
      });
      failed.add(message);
    }
  }
  // A few inboxes at a time: each is its own key.
  const pending = [...inboxes];
  const outbox: { login: string; sources: Source[] }[] = [];
  const write = async () => {
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [login, inbox] = next;
      try {
        let added: ReadonlySet<NotificationEntry> = new Set();
        await catalog.updateNotifications(login, (current) => {
          added = fresh(current, inbox.entries);
          return merge(current, inbox.entries);
        });
        const sources = inbox.sources.filter(({ entry }) => added.has(entry));
        if (mail !== null && sources.length > 0)
          outbox.push({ login, sources });
      } catch (error) {
        log("error", "events.inbox_failed", {
          login,
          message: error instanceof Error ? error.message : String(error),
        });
        for (const message of inbox.messages) failed.add(message);
      }
    }
  };
  await Promise.all(Array.from({ length: INBOX_WRITERS }, write));
  if (mail !== null && outbox.length > 0) await sendMail(catalog, mail, outbox);
  return failed;
}

// The entries `merge` would take from `incoming`: those new to the inbox.
export function fresh(
  current: readonly NotificationEntry[],
  incoming: readonly NotificationEntry[],
): Set<NotificationEntry> {
  const thread = (entry: NotificationEntry) =>
    `${entry.generation}/${entry.kind}/${entry.number}`;
  const latest = new Map(current.map((entry) => [thread(entry), entry]));
  const out = new Set<NotificationEntry>();
  for (const entry of incoming) {
    const known = latest.get(thread(entry));
    if (
      known !== undefined &&
      (known.at > entry.at ||
        (known.at === entry.at &&
          known.action === entry.action &&
          known.by === entry.by))
    )
      continue;
    out.add(entry);
    latest.set(thread(entry), entry);
  }
  return out;
}

// The sources to email: all but the mentions and review requests past
// their actor's MAX_PROMPTED_MAILS_PER_HOUR for this user, those within
// it counted in the user's settings.
async function withinPromptedLimit(
  catalog: Catalog,
  login: string,
  sources: readonly Source[],
): Promise<Set<Source>> {
  const allowed = new Set(
    sources.filter((source) => !PROMPTED.has(source.entry.reason)),
  );
  if (allowed.size === sources.length) return allowed;
  const hour = new Date().toISOString().slice(0, 13);
  let counted = new Set<Source>();
  await catalog.updateEmailSettings(login, (current) => {
    counted = new Set();
    const sent = new Map(
      current.prompted?.hour === hour ? current.prompted.by : [],
    );
    for (const source of sources) {
      if (!PROMPTED.has(source.entry.reason)) continue;
      const { by } = source.entry;
      const count = sent.get(by);
      if (count === undefined && sent.size >= MAX_PROMPTING_ACTORS) continue;
      if ((count ?? 0) >= MAX_PROMPTED_MAILS_PER_HOUR) continue;
      sent.set(by, (count ?? 0) + 1);
      counted.add(source);
    }
    return { ...current, prompted: { hour, by: [...sent] } };
  });
  for (const source of counted) allowed.add(source);
  return allowed;
}

// Emails the new entries to those who asked for them. Never throws: a
// failure is logged, and the inboxes already hold everything.
async function sendMail(
  catalog: Catalog,
  mail: MailSetup,
  outbox: readonly { login: string; sources: Source[] }[],
): Promise<void> {
  const host = new URL(mail.base).host;
  const jobs: { to: string; source: Source }[] = [];
  await Promise.all(
    outbox.map(async ({ login, sources }) => {
      try {
        const [settings, user] = await Promise.all([
          catalog.getEmailSettings(login),
          catalog.getUser(login),
        ]);
        if (settings.address === null || settings.notify === "off") return;
        // A suspended account gets no mail: it would carry private text.
        if (user === null || user.suspended !== undefined) return;
        const wanted = sources.filter(
          (source) =>
            settings.notify === "all" || source.entry.reason !== "watching",
        );
        const allowed = await withinPromptedLimit(catalog, login, wanted);
        for (const source of wanted)
          if (allowed.has(source)) jobs.push({ to: settings.address, source });
      } catch (error) {
        log("error", "email.settings_failed", {
          login,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  // Each comment read once, however many it is sent to.
  const comments = new Map<string, Promise<string | null>>();
  const commentText = (source: Source): Promise<string | null> => {
    const { entry, repo, commentId } = source;
    if (commentId === undefined) return Promise.resolve(source.text ?? null);
    const key = `${repo.generation}/${entry.number}/${commentId}`;
    let text = comments.get(key);
    if (text === undefined) {
      text = catalog
        .getIssueComment(repo, entry.number, commentId)
        .then((comment) => comment?.body ?? null);
      comments.set(key, text);
    }
    return text;
  };
  const send = async () => {
    for (let job = jobs.pop(); job !== undefined; job = jobs.pop()) {
      const { entry } = job.source;
      try {
        const body = await commentText(job.source);
        await mail.mailer(
          notificationMail(job.to, entry, mail.base, host, body),
        );
      } catch (error) {
        log("error", "email.send_failed", {
          kind: "notification",
          owner: entry.owner,
          repo: entry.name,
          number: entry.number,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: MAIL_SENDERS }, send));
}

const RANK: Record<NotificationEntry["reason"], number> = {
  watching: 0,
  participating: 1,
  mention: 2,
  review_requested: 3,
};

// Folds new entries into an inbox: a thread keeps one entry, the newest;
// the list stays oldest first. Of two at the same instant (one request
// that assigned and closed), the later in the batch wins; the same event
// again (a retry) changes nothing.
export function merge(
  current: readonly NotificationEntry[],
  incoming: readonly NotificationEntry[],
): NotificationEntry[] {
  // One entry per thread: by the repository's generation, not its name,
  // which a rename or transfer changes.
  const thread = (entry: NotificationEntry) =>
    `${entry.generation}/${entry.kind}/${entry.number}`;
  const byId = new Map(current.map((entry) => [thread(entry), entry]));
  for (const entry of incoming) {
    const known = byId.get(thread(entry));
    if (
      known !== undefined &&
      (known.at > entry.at ||
        (known.at === entry.at &&
          known.action === entry.action &&
          known.by === entry.by))
    )
      continue;
    byId.set(thread(entry), {
      ...entry,
      // Until the thread is read, an entry keeps its strongest reason: a
      // mention, then participating, then watching.
      reason:
        known?.unread === true && RANK[known.reason] > RANK[entry.reason]
          ? known.reason
          : entry.reason,
    });
  }
  return [...byId.values()].sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : 0,
  );
}

type Reader = (login: string) => Promise<boolean>;

// Whether a login can read the repository: anyone for a public one; for a
// private one, its owner, collaborators, an owning organisation's members
// and site administrators. The owner, collaborator and member records are
// read once per repository per batch, and each login's answer once.
function readerOf(catalog: Catalog, repo: RepoRecord): Reader {
  if (repo.visibility === "public") return async () => true;
  const records = (async () => {
    const [owner, collaborators] = await Promise.all([
      catalog.getOwner(repo.owner),
      catalog.getCollaborators(repo),
    ]);
    const none: Readonly<Record<string, unknown>> = {};
    const [members, org] =
      owner?.kind === "org"
        ? await Promise.all([
            catalog.getMembers(repo.owner),
            catalog.getOrg(repo.owner),
          ])
        : [none, null];
    return { collaborators, members, org, kind: owner?.kind };
  })();
  const answers = new Map<string, Promise<boolean>>();
  return (login) => {
    let answer = answers.get(login);
    if (answer === undefined) {
      answer = (async () => {
        if (login === repo.owner) return true;
        const { collaborators, members, org, kind } = await records;
        if (kind === "user") {
          // The owner, by the name it goes by now (UserRecord.handle).
          const user = await catalog.getUser(login);
          if (user !== null && ownsName(user, repo.owner)) return true;
        }
        const role = collaborators[login];
        const granted =
          role !== undefined
            ? roleAtLeast(role, "read")
            : members[login] !== undefined;
        if (granted) {
          // An organisation that requires two-factor sign-in holds back
          // members and collaborators without it, mail included.
          if (org?.twoFactorRequired === undefined) return true;
          const user = await catalog.getUser(login);
          return user !== null && !(await catalog.twoFactorBlocks(org, user));
        }
        // Someone else: a site administrator, or a watcher or participant
        // who lost access.
        return (await catalog.getUser(login))?.siteAdmin === true;
      })();
      answers.set(login, answer);
    }
    return answer;
  };
}
