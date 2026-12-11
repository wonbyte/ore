// A repository's forks, one key each under it, newest first.

import { reconcileImport } from "../catalog/imports";
import type { ListedFork, RepoRecord } from "../catalog/model";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { effectiveRole } from "../auth/principal";
import { loadRepo, type ApiHandler } from "./handlers";

const PAGE = 30;
// Fork list entries one page reads at most. Forks the caller cannot see
// (private to them, or still copying) are read past without counting
// toward PAGE, so a page and its cursor tell nothing of them; past this
// many a page ends short, which takes a run of hidden forks ten pages
// long.
const MAX_SCANNED = 10 * PAGE;
// Forks still copying that one page brings up to date (each asks
// Artifacts); the rest wait for a later page view.
const RECONCILE = 5;

// A `before` cursor from a previous page's `next`.
const CURSOR = /^\d{13}:[^\s]{1,200}$/;

// GET /api/repos/:owner/:name/forks?before=: newest first, PAGE forks a
// page. Each fork is shown as it is named now, if the caller can read it
// and it has finished copying; forks that are gone are dropped from the
// list. `before` is the previous page's `next`.
export const listForks: ApiHandler = async (context) => {
  const { principal, repo } = await loadRepo(context, "read");
  const raw = new URL(context.request.url).searchParams.get("before");
  let reconciling = RECONCILE;
  const check = async (
    entry: ListedFork,
  ): Promise<
    | { readonly entry: ListedFork; readonly stale: boolean }
    | {
        readonly entry: ListedFork;
        readonly stale: false;
        readonly fork: RepoRecord;
      }
  > => {
    let fork = await context.catalog.findRepo(
      entry.owner,
      entry.name,
      entry.generation,
    );
    // A fork nobody has opened since it was made is still recorded as
    // copying: finished or failed, it is brought up to date here.
    if (
      fork?.state === "importing" &&
      fork.generation === entry.generation &&
      reconciling-- > 0
    )
      fork = await reconcileImport(
        context.env,
        context.catalog,
        fork,
        context.logger,
      );
    if (
      fork === null ||
      fork.generation !== entry.generation ||
      fork.state === "deleting" ||
      fork.state === "import_failed"
    )
      return { entry, stale: true };
    if (fork.state !== "active") return { entry, stale: false };
    const role = effectiveRole(
      principal,
      await context.catalog.resolveRole(fork, principal?.user ?? null),
      fork,
    );
    return roleAtLeast(role, "read")
      ? { entry, stale: false, fork }
      : { entry, stale: false };
  };
  const shown: { readonly entry: ListedFork; readonly fork: RepoRecord }[] = [];
  let cursor = raw !== null && CURSOR.test(raw) ? raw : null;
  let scanned = 0;
  let lastShown: string | null = null;
  // The cursor after the last fork shown, once another one follows; null
  // at the end of the list; past MAX_SCANNED, the last entry read.
  let next: string | null = null;
  scan: for (;;) {
    const page = await context.catalog.listForks(repo, cursor, PAGE);
    const checked = await Promise.all(page.entries.map(check));
    // Tidying the list is best effort: the page is answered regardless.
    try {
      await context.catalog.pruneForks(
        repo,
        checked.filter((c) => c.stale).map((c) => c.entry),
      );
    } catch (error) {
      context.logger.warn("repo.forks_prune_failed", {
        owner: repo.owner,
        repo: repo.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    for (const c of checked) {
      if (!("fork" in c)) continue;
      if (shown.length >= PAGE) {
        next = lastShown;
        break scan;
      }
      shown.push(c);
      lastShown = c.entry.cursor;
    }
    scanned += page.entries.length;
    if (page.next === null) break;
    cursor = page.next;
    if (scanned >= MAX_SCANNED) {
      next = shown.length >= PAGE ? lastShown : page.next;
      break;
    }
  }
  return json({
    forks: shown.map((c) => ({
      owner: c.fork.owner,
      name: c.fork.name,
      fullName: `${c.fork.owner}/${c.fork.name}`,
      description: c.fork.description,
      visibility: c.fork.visibility,
      forkedAt: c.entry.at,
    })),
    next,
  });
};
