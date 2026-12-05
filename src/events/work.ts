// "Your work": after an issue or pull request event settles, each person
// the record names (its author, assignees and requested reviewers) gets
// its entry written or refreshed in their work list, with the record's
// title and state as read now. Whoever a change took off the record keeps
// a stale entry until their list is read (src/api/work.ts checks each
// shown entry against the record and drops what no longer holds).
//
// Like timelines this runs in the settled step, once per event and never
// retried: an entry lost to a failure is logged, and the next event on
// the same record writes it again.

import type { Catalog } from "../catalog/catalog";
import type {
  IssueRecord,
  NotificationKind,
  PullRequestRecord,
  RepoRecord,
  WorkEntry,
  WorkRole,
  WorkState,
} from "../catalog/model";
import { NOTIFICATION_TITLE } from "../catalog/model";
import { log } from "../log";
import type { OreEvent } from "./hooks";
import { isIssueEvent } from "./issue";
import { isPullRequestEvent } from "./pull";

// Actions that can change who a record names, or its title or state,
// and the activity that moves an entry up ("newest activity first").
const ACTIONS: ReadonlySet<string> = new Set([
  "opened",
  "commented",
  "labeled",
  "milestoned",
  "review_dismissed",
  "edited",
  "closed",
  "reopened",
  "merged",
  "assigned",
  "review_requested",
  "reviewed",
  "ready_for_review",
  "converted_to_draft",
  "transferred",
]);
// Lists written at once.
const WRITERS = 6;

export function workId(
  generation: string,
  kind: NotificationKind,
  number: number,
): string {
  return `${generation}/${kind}/${number}`;
}

// What a record says about one login: the roles it holds there, with the
// title and state to show. No roles: the entry no longer belongs in their
// list. A transferred issue, or a copy still being made, belongs nowhere.
export function workFacts(
  kind: NotificationKind,
  record: IssueRecord | PullRequestRecord,
  login: string,
): {
  readonly roles: WorkRole[];
  readonly title: string;
  readonly state: WorkState;
  readonly draft: boolean;
} {
  const issue = kind === "issue" ? (record as IssueRecord) : null;
  const pull = kind === "pull" ? (record as PullRequestRecord) : null;
  const roles: WorkRole[] = [];
  const moved =
    issue !== null &&
    (issue.transferred !== undefined || issue.pendingTransfer !== undefined);
  if (!moved) {
    if (record.author === login) roles.push("author");
    if (issue?.assignees.includes(login) === true) roles.push("assignee");
    if (pull?.reviewers?.includes(login) === true && pull.state === "open")
      roles.push("reviewer");
  }
  return {
    roles,
    title: record.title.slice(0, NOTIFICATION_TITLE),
    state: pull?.state === "merged" ? "merged" : record.state,
    draft: pull?.draft === true,
  };
}

// The people a record names: who may hold a role in it.
function named(
  kind: NotificationKind,
  record: IssueRecord | PullRequestRecord,
): string[] {
  const people = new Set<string>([record.author]);
  if (kind === "issue")
    for (const login of (record as IssueRecord).assignees) people.add(login);
  else
    for (const login of (record as PullRequestRecord).reviewers ?? [])
      people.add(login);
  return [...people];
}

export function workEntry(
  repo: RepoRecord,
  kind: NotificationKind,
  number: number,
  facts: ReturnType<typeof workFacts>,
  at: string,
): WorkEntry {
  return {
    id: workId(repo.generation, kind, number),
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    kind,
    number,
    title: facts.title,
    state: facts.state,
    ...(facts.draft ? { draft: true as const } : {}),
    roles: facts.roles,
    at,
  };
}

// Puts `entry` in place of the one with its id (or adds it); an entry
// with no roles is taken out instead.
export function withEntry(
  list: readonly WorkEntry[],
  entry: WorkEntry,
): WorkEntry[] {
  const others = list.filter((each) => each.id !== entry.id);
  return entry.roles.length === 0 ? others : [...others, entry];
}

export async function recordWork(
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  // One read per record per batch, at its latest event's time.
  const records = new Map<
    string,
    {
      readonly owner: string;
      readonly repo: string;
      readonly generation: string;
      readonly kind: NotificationKind;
      readonly number: number;
      at: string;
      // Who acted: a reviewer who reviewed is off the record by now, and
      // their entry is corrected with the others'.
      readonly actors: Set<string>;
    }
  >();
  for (const event of events) {
    if (!isIssueEvent(event) && !isPullRequestEvent(event)) continue;
    if (!ACTIONS.has(event.action)) continue;
    const kind: NotificationKind = event.type === "issue" ? "issue" : "pull";
    const key = JSON.stringify([
      event.owner,
      event.repo,
      event.generation,
      kind,
      event.number,
    ]);
    const known = records.get(key);
    if (known === undefined)
      records.set(key, {
        owner: event.owner,
        repo: event.repo,
        generation: event.generation,
        kind,
        number: event.number,
        at: event.at,
        actors: new Set(event.by === "" ? [] : [event.by]),
      });
    else {
      if (event.at > known.at) known.at = event.at;
      if (event.by !== "") known.actors.add(event.by);
    }
  }
  // Each user's list is written once, with every entry of theirs.
  const lists = new Map<string, WorkEntry[]>();
  for (const target of records.values()) {
    try {
      const repo = await catalog.findRepo(
        target.owner,
        target.repo,
        target.generation,
      );
      if (repo === null || repo.generation !== target.generation) continue;
      const record =
        target.kind === "issue"
          ? await catalog.getIssue(repo, target.number)
          : await catalog.getPull(repo, target.number);
      if (record === null) continue;
      const people = new Set([...named(target.kind, record), ...target.actors]);
      for (const login of people) {
        const entry = workEntry(
          repo,
          target.kind,
          target.number,
          workFacts(target.kind, record, login),
          target.at,
        );
        const list = lists.get(login) ?? [];
        list.push(entry);
        lists.set(login, list);
      }
    } catch (error) {
      log("error", "work.read_failed", {
        owner: target.owner,
        repo: target.repo,
        number: target.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const queue = [...lists.entries()];
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [login, entries] = next;
      // An actor the record never named has nothing to write: one read,
      // no write (updateWork leaves an unchanged list alone).
      try {
        await catalog.updateWork(login, (current) =>
          entries.reduce(
            (list, entry) =>
              // An entry already as new as this read is left as it is.
              (list.find((each) => each.id === entry.id)?.at ?? "") > entry.at
                ? list
                : withEntry(list, entry),
            [...current],
          ),
        );
      } catch (error) {
        log("error", "work.write_failed", {
          login,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: WRITERS }, worker));
}
