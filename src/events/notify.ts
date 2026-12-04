// Notifications: each issue and pull request event the queue delivers
// becomes an entry in the inboxes of the people it concerns, one entry per
// thread, newest activity winning.
//
// - Recipients: the repository's watchers, and the thread's participants
//   (its author, assignees, and whoever opened, commented on or reviewed
//   it), less whoever acted. In a private repository only those who can
//   still read it.
// - An inbox is written once per batch per user. A failed write retries
//   the messages that fed it; an entry already as new as the event is left
//   alone, so a retry neither repeats nor re-marks a read entry unread.
// - Events for a repository that is gone or re-created are dropped.

import type { Catalog } from "../catalog/catalog";
import {
  NOTIFICATION_TITLE,
  type NotificationEntry,
  type NotificationKind,
  type RepoRecord,
} from "../catalog/model";
import { roleAtLeast } from "../git/policy";
import { log } from "../log";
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
const PULL_ACTIONS: ReadonlySet<PullRequestAction> = new Set([
  "opened",
  "closed",
  "reopened",
  "merged",
  "reviewed",
  "review_dismissed",
  "commented",
]);
// Actions that make the actor a participant.
const JOINS: ReadonlySet<string> = new Set(["opened", "commented", "reviewed"]);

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

// Delivers a batch's issue and pull request events; acknowledges each
// message once every inbox it feeds is written, and retries it otherwise.
export async function notifyThreads(
  catalog: Catalog,
  items: readonly ThreadMessage[],
): Promise<void> {
  const repos = new Map<string, Promise<RepoRecord | null>>();
  const inboxes = new Map<
    string,
    { entries: NotificationEntry[]; messages: Set<Message<unknown>> }
  >();
  const failed = new Set<Message<unknown>>();
  for (const { event, message } of items) {
    try {
      const kind: NotificationKind = event.type === "issue" ? "issue" : "pull";
      const wanted =
        kind === "issue"
          ? ISSUE_ACTIONS.has(event.action as IssueAction)
          : PULL_ACTIONS.has(event.action as PullRequestAction);
      if (!wanted || typeof event.generation !== "string") continue;
      const repoKey = `${event.owner}/${event.repo}`;
      let loading = repos.get(repoKey);
      if (loading === undefined) {
        loading = catalog.getRepo(event.owner, event.repo);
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
      if (JOINS.has(event.action))
        await catalog.addThreadSubscriber(repo, kind, event.number, event.by);
      const [watchers, subscribers] = await Promise.all([
        catalog.getWatchers(repo),
        catalog.getThreadSubscribers(repo, kind, event.number),
      ]);
      const participants = new Set([
        thread.author,
        ...("assignees" in thread ? thread.assignees : []),
        ...subscribers,
      ]);
      const everyone = new Set([...watchers, ...participants]);
      everyone.delete(event.by);
      const allowed = await readers(catalog, repo, [...everyone]);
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
          reason: participants.has(login) ? "participating" : "watching",
          unread: true,
        };
        let inbox = inboxes.get(login);
        if (inbox === undefined) {
          inbox = { entries: [], messages: new Set() };
          inboxes.set(login, inbox);
        }
        inbox.entries.push(entry);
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
  for (const [login, inbox] of inboxes) {
    try {
      await catalog.updateNotifications(login, (current) =>
        merge(current, inbox.entries),
      );
    } catch (error) {
      log("error", "events.inbox_failed", {
        login,
        message: error instanceof Error ? error.message : String(error),
      });
      for (const message of inbox.messages) failed.add(message);
    }
  }
  for (const { message } of items) {
    if (failed.has(message)) message.retry();
    else message.ack();
  }
}

// Folds new entries into an inbox: a thread keeps one entry, the newest;
// the list stays oldest first.
export function merge(
  current: readonly NotificationEntry[],
  incoming: readonly NotificationEntry[],
): NotificationEntry[] {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  for (const entry of incoming) {
    const known = byId.get(entry.id);
    if (known !== undefined && known.at >= entry.at) continue;
    byId.set(entry.id, {
      ...entry,
      // Once participating, an entry stays so until the thread is read.
      reason:
        known?.unread === true && known.reason === "participating"
          ? "participating"
          : entry.reason,
    });
  }
  return [...byId.values()].sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : 0,
  );
}

// The logins that can read the repository: everyone for a public one;
// for a private one, its owner, collaborators, an owning organisation's
// members, and site administrators. The owner and collaborator lists are
// read once for all of them.
async function readers(
  catalog: Catalog,
  repo: RepoRecord,
  logins: readonly string[],
): Promise<string[]> {
  if (repo.visibility === "public" || logins.length === 0) return [...logins];
  const [owner, collaborators] = await Promise.all([
    catalog.getOwner(repo.owner),
    catalog.getCollaborators(repo),
  ]);
  const checked = await Promise.all(
    logins.map(async (login) => {
      if (login === repo.owner) return true;
      const role = collaborators[login];
      if (role !== undefined) return roleAtLeast(role, "read");
      if (
        owner?.kind === "org" &&
        (await catalog.getMembership(repo.owner, login)) !== null
      )
        return true;
      return (await catalog.getUser(login))?.siteAdmin === true;
    }),
  );
  return logins.filter((_, index) => checked[index]);
}
