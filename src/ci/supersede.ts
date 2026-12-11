// Cancels push runs that a newer push to the same branch has made
// pointless, so they do not hold ore-ci's few Workflow slots (2 runs at
// once, ci/wrangler.jsonc) ahead of runs that matter: on 2026-12-10 two
// runs of a pull request's replaced commits held both slots while main's
// deploy and the merge queue waited behind them for 20 minutes.
//
// A run is superseded when its branch has moved on: a push in this batch
// moved the same branch to another commit. Only push runs of branches
// other than the default branch are cancelled. The default branch's runs
// deploy, and tag, queue, schedule and by-hand runs stand for themselves.
// Mirror runs are kept too: each carries the deletes of its own pushes,
// which a later mirror run does not repeat.
//
// ore-ci keeps one run for a commit pushed to two branches, recorded once,
// under the first branch. So a run whose commit is still the tip of any
// branch is kept: another branch may be waiting on it.
//
// A superseded run still waiting in its user's CI queue (src/ci/queue.ts)
// leaves it without starting, on the same terms. The places cancelled
// runs held come free: the caller drains the queue.
//
// Best effort: a failure is logged and the runs keep going.

import type { Catalog } from "../catalog/catalog";
import type { CiRunRecord, RepoRecord } from "../catalog/model";
import { listRefs, upstreamToken } from "../git/upstream";
import type { RequestLogger } from "../log";
import { chargedUser } from "./active";
import { CiClient } from "./client";
import { MAX_STATUS_IDS } from "./contract";

// For callers without a request's context: work handed to waitUntil runs
// on its own.
const NO_CONTEXT: Pick<ExecutionContext, "waitUntil"> = {
  waitUntil: (promise) => {
    void Promise.resolve(promise).catch(() => undefined);
  },
};

// The runs among `runs` that `heads` (branch ref -> its newest commit, from
// one batch of pushes) supersedes, newest first as recorded, at most
// MAX_STATUS_IDS. `before` is when the batch began: runs it started are
// never candidates.
export function supersededCandidates(
  runs: readonly CiRunRecord[],
  heads: ReadonlyMap<string, string>,
  defaultBranch: string,
  before: string,
): (CiRunRecord & { readonly id: string })[] {
  const defaultRef = `refs/heads/${defaultBranch}`;
  const seen = new Set<string>();
  const found: (CiRunRecord & { readonly id: string })[] = [];
  for (const run of runs) {
    // A queued run goes by its queued id until it has ore-ci's.
    const id =
      run.id ??
      (run.queued !== undefined && run.error === undefined ? run.queued : null);
    if (id === null || seen.has(id)) continue;
    const head = heads.get(run.ref);
    if (
      run.trigger !== "push" ||
      run.ref === defaultRef ||
      !run.ref.startsWith("refs/heads/") ||
      head === undefined ||
      head === run.sha ||
      run.at >= before
    )
      continue;
    seen.add(id);
    found.push({ ...run, id });
    if (found.length === MAX_STATUS_IDS) break;
  }
  return found;
}

// Answers how many runs it cancelled, queued or in ore-ci.
export async function cancelSuperseded(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  heads: ReadonlyMap<string, string>,
  before: string,
): Promise<number> {
  let cancelled = 0;
  try {
    const candidates = supersededCandidates(
      await catalog.listCiRuns(repo),
      heads,
      repo.defaultBranch,
      before,
    );
    if (candidates.length === 0) return 0;
    const user = await chargedUser(catalog, repo.owner);
    const client = new CiClient(env.CI);
    const started = candidates.filter((run) => run.queued === undefined);
    const statuses = await client.statuses(started.map((run) => run.id));
    const active = candidates.filter((run) => {
      if (run.queued !== undefined) return true;
      const status = statuses.get(run.id)?.status;
      return status === "queued" || status === "running";
    });
    if (active.length === 0) return 0;
    const deps = { env, logger, ctx: NO_CONTEXT };
    const token = await upstreamToken(repo, "read", deps);
    const tips = new Set(
      (await listRefs(repo, token, ["refs/heads/"], deps)).map(
        (ref) => ref.oid,
      ),
    );
    for (const run of active) {
      if (tips.has(run.sha)) continue;
      try {
        if (run.queued !== undefined) {
          if (
            (await catalog.cancelCiQueued(user, Date.now(), run.queued)) !==
            "cancelled"
          )
            continue;
          const { queued: _queued, ...rest } = run;
          await catalog.replaceQueuedCiRun(repo, run.queued, {
            ...rest,
            id: null,
            cancelled: true,
            error: "superseded by a newer push to the branch before it started",
          });
        } else {
          if (!(await client.cancel(run.id))) continue;
          await catalog.updateCiActive(user, Date.now(), { done: [run.id] });
        }
        cancelled++;
        logger.info("ci.run_superseded", {
          owner: repo.owner,
          repo: repo.name,
          run: run.id,
          ref: run.ref,
        });
      } catch (error) {
        logger.warn("ci.supersede_failed", {
          owner: repo.owner,
          repo: repo.name,
          run: run.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    logger.error("ci.supersede_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return cancelled;
}
