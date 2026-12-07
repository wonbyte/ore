// Contributions: what each person did, day by day, for their profile's
// graph. One row per person, day (UTC) and repository incarnation, with
// counts of commits pushed to the default branch, issues and pull
// requests opened, and reviews; in D1 (the SEARCH binding), where an
// increment is one atomic statement. The queue's settled step writes
// them (recordContributions); GET /api/users/:login/contributions reads
// them, showing only repositories the viewer may read now.
//
// Each contribution is counted once: a key per commit hash, issue, pull
// request or review is kept per repository incarnation
// (`contribution_keys`), and a row grows only by the keys that were new.
// So an event delivered twice, a commit pushed again after a branch was
// rewound, or a merged branch's commits already counted when they landed
// count nothing more. Rows and keys older than KEEP_DAYS are pruned as
// their person's or repository's next ones are written.
//
// The default branch is the repository's when the event is processed: a
// push just before the default branch changes counts by the new one.

import type { Catalog } from "../catalog/catalog";
import { log } from "../log";
import type { OreEvent } from "../events/hooks";
import { isIssueEvent } from "../events/issue";
import { isPullRequestEvent } from "../events/pull";
import { isPushEvent } from "../events/push";

export type ContributionKind = "commits" | "issues" | "pulls" | "reviews";

export const KEEP_DAYS = 400;
// Commits counted per push at most (a first push of a long history counts
// its newest ones).
export const MAX_PUSH_COMMITS = 100;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS contributions (
    login TEXT NOT NULL,
    day TEXT NOT NULL,
    generation TEXT NOT NULL,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    commits INTEGER NOT NULL DEFAULT 0,
    issues INTEGER NOT NULL DEFAULT 0,
    pulls INTEGER NOT NULL DEFAULT 0,
    reviews INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (login, day, generation)
  )`,
  `CREATE TABLE IF NOT EXISTS contribution_keys (
    generation TEXT NOT NULL,
    key TEXT NOT NULL,
    day TEXT NOT NULL,
    PRIMARY KEY (generation, key)
  )`,
  `CREATE INDEX IF NOT EXISTS contribution_keys_day
    ON contribution_keys (generation, day)`,
];

const ready = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let made = ready.get(db);
  if (made === undefined) {
    made = db
      .batch(SCHEMA.map((statement) => db.prepare(statement)))
      .then(() => undefined);
    made.catch(() => ready.delete(db));
    ready.set(db, made);
  }
  return made;
}

export interface Contribution {
  readonly login: string;
  // ISO date-time; its UTC day is the row's.
  readonly at: string;
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  readonly kind: ContributionKind;
  // What is counted, one each: commit hashes ("c:<hash>"), or an issue,
  // pull request or review ("i:<n>", "p:<n>", "r:<n>:<review>").
  readonly keys: readonly string[];
}

// Keys inserted per statement (with the generation and day, under D1's
// 100 bound parameters).
const KEYS_PER_STATEMENT = 90;

const COLUMNS: Record<ContributionKind, string> = {
  commits: "commits",
  issues: "issues",
  pulls: "pulls",
  reviews: "reviews",
};

export function dayOf(at: string | number): string {
  return new Date(at).toISOString().slice(0, 10);
}

// Adds contributions, each key once, to its person's row for that day and
// repository, and prunes what has aged out. One batch (a transaction):
// each run of keys is inserted where absent, and the row then grows by
// the number inserted (SQLite's changes()), so concurrent deliveries of
// the same event cannot both count it.
export async function addContributions(
  db: D1Database,
  items: readonly Contribution[],
  now: number = Date.now(),
): Promise<void> {
  const kept = items.filter(
    (item) => item.keys.length > 0 && item.login !== "",
  );
  if (kept.length === 0) return;
  await ensureSchema(db);
  const cutoff = dayOf(now - KEEP_DAYS * 86_400_000);
  const statements: D1PreparedStatement[] = [];
  for (const item of kept) {
    const column = COLUMNS[item.kind];
    const day = dayOf(item.at);
    const keys = [...new Set(item.keys)];
    for (let at = 0; at < keys.length; at += KEYS_PER_STATEMENT) {
      const run = keys.slice(at, at + KEYS_PER_STATEMENT);
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO contribution_keys (generation, day, key)
             VALUES ${run.map((_, i) => `(?1, ?2, ?${i + 3})`).join(", ")}`,
          )
          .bind(item.generation, day, ...run),
        db
          .prepare(
            `INSERT INTO contributions (login, day, generation, owner, name, ${column})
             SELECT ?1, ?2, ?3, ?4, ?5, changes() WHERE changes() > 0
             ON CONFLICT (login, day, generation) DO UPDATE SET
               owner = excluded.owner, name = excluded.name,
               ${column} = contributions.${column} + excluded.${column}`,
          )
          .bind(item.login, day, item.generation, item.owner, item.name),
      );
    }
  }
  for (const login of new Set(kept.map((item) => item.login)))
    statements.push(
      db
        .prepare(`DELETE FROM contributions WHERE login = ?1 AND day < ?2`)
        .bind(login, cutoff),
    );
  for (const generation of new Set(kept.map((item) => item.generation)))
    statements.push(
      db
        .prepare(
          `DELETE FROM contribution_keys WHERE generation = ?1 AND day < ?2`,
        )
        .bind(generation, cutoff),
    );
  await db.batch(statements);
}

export interface ContributionRow {
  readonly day: string;
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  readonly commits: number;
  readonly issues: number;
  readonly pulls: number;
  readonly reviews: number;
}

// A person's rows from `from` (a day) on.
export async function listContributions(
  db: D1Database,
  login: string,
  from: string,
): Promise<ContributionRow[]> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      `SELECT day, generation, owner, name, commits, issues, pulls, reviews
       FROM contributions WHERE login = ?1 AND day >= ?2
       ORDER BY day`,
    )
    .bind(login, from)
    .all<ContributionRow>();
  return results;
}

// Storage logs read at most per push: the new line and the lines merges
// brought in.
const MAX_PUSH_LOGS = 10;

// The commits a push added to a branch, merge commits aside (their
// hashes). Storage logs
// follow first parents, so the new line is read from `after` until it
// meets the branch's line before the push (from `before`, read further
// back so that a force push that kept older commits is recognised), and
// each merge commit's other parents' lines likewise, at most
// MAX_PUSH_COMMITS commits and MAX_PUSH_LOGS reads in all.
async function pushedCommits(
  env: Env,
  artifactsName: string,
  before: string | null,
  after: string,
): Promise<string[]> {
  using artifacts = await env.ARTIFACTS.get(artifactsName);
  const known = new Set<string>();
  if (before !== null)
    for (const commit of await artifacts.log({
      ref: before,
      limit: MAX_PUSH_COMMITS * 2,
    }))
      known.add(commit.hash);
  const lines = [after];
  let reads = 0;
  let walked = 0;
  const added: string[] = [];
  while (
    lines.length > 0 &&
    reads < MAX_PUSH_LOGS &&
    walked < MAX_PUSH_COMMITS
  ) {
    const ref = lines.shift()!;
    if (known.has(ref)) continue;
    reads += 1;
    const commits = await artifacts.log({
      ref,
      limit: MAX_PUSH_COMMITS - walked,
    });
    for (const commit of commits) {
      if (known.has(commit.hash)) break;
      known.add(commit.hash);
      walked += 1;
      if (commit.parents.length > 1) lines.push(...commit.parents.slice(1));
      else added.push(commit.hash);
    }
  }
  return added;
}

const ZERO = "0".repeat(40);

// The settled step: each event's contribution, if it is one. Failures
// are logged; a lost contribution is not written again.
export async function recordContributions(
  env: Env,
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  const db = env.SEARCH;
  if (db === undefined) return;
  const items: Contribution[] = [];
  for (const event of events) {
    try {
      const base = {
        login: event.by,
        at: event.at,
        generation: event.generation,
        owner: event.owner,
        name: event.repo,
      };
      if (isPushEvent(event)) {
        if (event.kind === "delete") continue;
        const repo = await catalog.findRepo(
          event.owner,
          event.repo,
          event.generation,
        );
        if (
          repo === null ||
          repo.generation !== event.generation ||
          event.ref !== `refs/heads/${repo.defaultBranch}`
        )
          continue;
        const commits = await pushedCommits(
          env,
          repo.artifactsName,
          event.kind === "create" || event.before === ZERO
            ? null
            : event.before,
          event.after,
        );
        items.push({
          ...base,
          login: event.credit ?? event.by,
          kind: "commits",
          keys: commits.map((hash) => `c:${hash}`),
        });
      } else if (isIssueEvent(event) && event.action === "opened")
        items.push({ ...base, kind: "issues", keys: [`i:${event.number}`] });
      else if (isPullRequestEvent(event) && event.action === "opened")
        items.push({ ...base, kind: "pulls", keys: [`p:${event.number}`] });
      else if (isPullRequestEvent(event) && event.action === "reviewed")
        items.push({
          ...base,
          kind: "reviews",
          keys: [`r:${event.number}:${event.reviewId ?? event.requestId}`],
        });
    } catch (error) {
      log("error", "contributions.read_failed", {
        owner: event.owner,
        repo: event.repo,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  try {
    await addContributions(db, items);
  } catch (error) {
    log("error", "contributions.write_failed", {
      count: items.length,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
