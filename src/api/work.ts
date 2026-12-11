// GET /api/user/work: the caller's issues and pull requests across
// repositories, the ones they opened, are assigned to or are asked to
// review (src/events/work.ts keeps the list). Newest activity first.
//
// Query: kind=issue|pull (default both), role=author|assignee|reviewer
// (default any), state=open|closed (default open; closed takes merged
// too), before=<cursor> from the previous page's `next`.
//
// Each entry shown is checked against its record and repository as they
// are now: a repository the caller can no longer read, a record gone or
// moved, or roles taken away drop it, and the list is corrected to match
// (best effort). At most CHECKS entries are checked per request, so a
// page may come back short with a `next` cursor all the same.

import { effectiveRole } from "../auth/principal";
import type {
  NotificationKind,
  RepoRecord,
  WorkEntry,
  WorkRole,
} from "../catalog/model";
import { HttpError } from "../errors";
import { workEntry, workFacts, withEntry } from "../events/work";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { log } from "../log";
import { type ApiHandler, requirePrincipal } from "./handlers";

const PAGE = 25;
const CHECKS = 60;
// Repositories settled before counting.
const REPO_CHECKS = 40;
const ROLES: ReadonlySet<string> = new Set(["author", "assignee", "reviewer"]);

// Newest first; ties by id, so a cursor is exact.
function newer(a: WorkEntry, b: WorkEntry): number {
  return a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.id < b.id ? 1 : -1;
}

function cursorOf(entry: WorkEntry): string {
  return `${entry.at}~${entry.id}`;
}

export const listWork: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const login = principal.user.login;
  const query = context.url.searchParams;
  const kind = query.get("kind");
  const role = query.get("role");
  const state = query.get("state") ?? "open";
  const before = query.get("before");
  if (kind !== null && kind !== "issue" && kind !== "pull")
    throw new HttpError("unprocessable", "kind must be issue or pull");
  if (role !== null && !ROLES.has(role))
    throw new HttpError(
      "unprocessable",
      "role must be author, assignee or reviewer",
    );
  if (state !== "open" && state !== "closed")
    throw new HttpError("unprocessable", "state must be open or closed");
  if (before !== null && (before.length > 200 || !before.includes("~")))
    throw new HttpError("unprocessable", "before must be a page's next cursor");

  const all = await context.catalog.getWork(login);

  // Each repository, by generation, once per request: its name now and
  // whether the caller may read it. Gone (deleted, or its name taken by
  // a newer repository): its entries go. Hidden (unreadable now): kept,
  // as access may come back, but neither shown nor counted.
  type Verdict = RepoRecord | "hidden" | "gone";
  const repos = new Map<string, Promise<Verdict>>();
  const verdict = (entry: WorkEntry): Promise<Verdict> => {
    let known = repos.get(entry.generation);
    if (known === undefined) {
      known = (async (): Promise<Verdict> => {
        const repo = await context.catalog.findRepo(
          entry.owner,
          entry.name,
          entry.generation,
        );
        if (
          repo === null ||
          repo.generation !== entry.generation ||
          repo.state === "deleting"
        )
          return "gone";
        if (repo.state !== "active") return "hidden";
        const role = await context.catalog.resolveRole(repo, principal.user);
        return roleAtLeast(effectiveRole(principal, role, repo), "read")
          ? repo
          : "hidden";
      })();
      repos.set(entry.generation, known);
    }
    return known;
  };
  // The repositories behind the newest entries are settled up front, so
  // the counts leave out what the caller cannot see; past REPO_CHECKS
  // repositories the rest count as the list holds them.
  const generations: WorkEntry[] = [];
  const seen = new Set<string>();
  for (const entry of [...all].sort(newer))
    if (!seen.has(entry.generation) && generations.length < REPO_CHECKS) {
      seen.add(entry.generation);
      generations.push(entry);
    }
  const settled = new Map<string, Verdict>();
  await Promise.all(
    generations.map(async (entry) =>
      settled.set(entry.generation, await verdict(entry)),
    ),
  );
  const removed = new Set<string>();
  for (const entry of all)
    if (settled.get(entry.generation) === "gone") removed.add(entry.id);
  const visible = (entry: WorkEntry) => {
    const known = settled.get(entry.generation);
    return known === undefined || typeof known === "object";
  };

  const counts = { open: 0, closed: 0 };
  const wanted = (entry: WorkEntry) =>
    (kind === null || entry.kind === kind) &&
    (role === null || entry.roles.includes(role as WorkRole));
  for (const entry of all)
    if (wanted(entry) && visible(entry))
      counts[entry.state === "open" ? "open" : "closed"] += 1;
  const candidates = all
    .filter(
      (entry) =>
        wanted(entry) &&
        visible(entry) &&
        (state === "open" ? entry.state === "open" : entry.state !== "open") &&
        (before === null || isOlder(entry, before)),
    )
    .sort(newer);

  const shown: WorkEntry[] = [];
  const corrections: WorkEntry[] = [];
  let checked = 0;
  let last: WorkEntry | null = null;
  for (const entry of candidates) {
    if (shown.length === PAGE || checked === CHECKS) break;
    checked += 1;
    last = entry;
    const repo = await verdict(entry);
    if (repo === "gone") {
      removed.add(entry.id);
      continue;
    }
    if (repo === "hidden") continue;
    const record =
      entry.kind === "issue"
        ? await context.catalog.getIssue(repo, entry.number)
        : await context.catalog.getPull(repo, entry.number);
    if (record === null) {
      removed.add(entry.id);
      continue;
    }
    const fresh = workEntry(
      repo,
      entry.kind as NotificationKind,
      entry.number,
      workFacts(entry.kind, record, login),
      entry.at,
    );
    if (JSON.stringify(fresh) !== JSON.stringify(entry))
      corrections.push(fresh);
    if (fresh.roles.length === 0) continue;
    const stillWanted =
      wanted(fresh) &&
      (state === "open" ? fresh.state === "open" : fresh.state !== "open");
    if (stillWanted) shown.push(fresh);
  }
  if (corrections.length > 0 || removed.size > 0) {
    try {
      await context.catalog.updateWork(login, (current) =>
        corrections
          .reduce(
            (list, fresh) =>
              // Only over the entry this request read: a newer write wins.
              list.find((each) => each.id === fresh.id)?.at === fresh.at
                ? withEntry(list, fresh)
                : list,
            [...current],
          )
          .filter((each) => !removed.has(each.id)),
      );
    } catch (error) {
      log("warn", "work.correct_failed", {
        login,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const more =
    last !== null && candidates.indexOf(last) < candidates.length - 1;
  return json({
    counts,
    items: shown.map((entry) => ({
      owner: entry.owner,
      name: entry.name,
      repo: `${entry.owner}/${entry.name}`,
      kind: entry.kind,
      number: entry.number,
      title: entry.title,
      state: entry.state,
      draft: entry.draft === true,
      roles: entry.roles,
      at: entry.at,
    })),
    next: more && last !== null ? cursorOf(last) : null,
  });
};

// Whether an entry comes after the cursor in newest-first order.
function isOlder(entry: WorkEntry, cursor: string): boolean {
  const split = cursor.indexOf("~");
  const at = cursor.slice(0, split);
  const id = cursor.slice(split + 1);
  return entry.at !== at ? entry.at < at : entry.id < id;
}
