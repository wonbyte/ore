// A repository's forks, from the list its forks are added to.

import type { ForkEntry, RepoRecord } from "../catalog/model";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { effectiveRole } from "../auth/principal";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";

const PAGE = 30;

function position(context: ApiContext, length: number): number {
  const raw = new URL(context.request.url).searchParams.get("before");
  return raw === null || !/^\d{1,6}$/.test(raw)
    ? length
    : Math.min(Number(raw), length);
}

// GET /api/repos/:owner/:name/forks?before=: newest first, PAGE entries
// of the list at a time. Each fork is shown as it is named now, if the
// caller can read it and it has finished copying; forks that are gone
// are dropped from the list. `before` is a position in the list, from a
// previous page's `next`.
export const listForks: ApiHandler = async (context) => {
  const { principal, repo } = await loadRepo(context, "read");
  const entries = await context.catalog.getForks(repo);
  const before = position(context, entries.length);
  const start = Math.max(0, before - PAGE);
  const page = entries.slice(start, before).reverse();
  const checked = await Promise.all(
    page.map(
      async (
        entry,
      ): Promise<
        | { readonly entry: ForkEntry; readonly stale: boolean }
        | {
            readonly entry: ForkEntry;
            readonly stale: false;
            readonly fork: RepoRecord;
          }
      > => {
        const fork = await context.catalog.findRepo(
          entry.owner,
          entry.name,
          entry.generation,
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
  await context.catalog.pruneForks(
    repo,
    checked.filter((c) => c.stale).map((c) => c.entry),
  );
  return json({
    count: entries.length,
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
    next: start > 0 ? start : null,
  });
};
