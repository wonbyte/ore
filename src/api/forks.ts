// A repository's forks, one key each under it, newest first.

import { reconcileImport } from "../catalog/imports";
import type { ListedFork, RepoRecord } from "../catalog/model";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { effectiveRole } from "../auth/principal";
import { loadRepo, type ApiHandler } from "./handlers";

const PAGE = 30;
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
  const { entries: page, next } = await context.catalog.listForks(
    repo,
    raw !== null && CURSOR.test(raw) ? raw : null,
    PAGE,
  );
  let reconciling = RECONCILE;
  const checked = await Promise.all(
    page.map(
      async (
        entry,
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
        );
        return roleAtLeast(role, "read")
          ? { entry, stale: false, fork }
          : { entry, stale: false };
      },
    ),
  );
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
  return json({
    forks: checked.flatMap((c) =>
      "fork" in c
        ? [
            {
              owner: c.fork.owner,
              name: c.fork.name,
              fullName: `${c.fork.owner}/${c.fork.name}`,
              description: c.fork.description,
              visibility: c.fork.visibility,
              forkedAt: c.entry.at,
            },
          ]
        : [],
    ),
    next,
  });
};
