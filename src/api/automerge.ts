// Auto-merge: a writer asks for a pull request to merge on its own once
// nothing blocks it (reviews, checks, threads, code owners, conflicts, a
// draft). The merge is ore's own merge route, run as the writer who asked,
// so it is refused for exactly the reasons a merge by hand would be.
//
// Attempts happen when auto-merge is turned on, after the pull request's
// events (a review, a resolved thread, ready for review, an edit), and on
// a sweep every minute (the scheduled handler), which is what notices a
// CI run or a posted check finishing. Auto-merge ends when the pull
// request closes or merges, when it is turned off, when the writer who
// asked can no longer write (or revoked all their tokens since), and when
// a merge fails for a reason waiting will not fix.

import type { Principal } from "../auth/principal";
import type { Catalog } from "../catalog/catalog";
import type {
  AutoMerge,
  AutoMergeEntry,
  MergeMethod,
  PatRecord,
  PullRequestRecord,
  RepoRecord,
  UserRecord,
} from "../catalog/model";
import { HttpError, isHttpError } from "../errors";
import type { OreEvent } from "../events/hooks";
import { json, readJson } from "../http";
import type { RequestLogger } from "../log";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { emit, listed, loadPull, login, mergePull } from "./pulls";

const METHODS: ReadonlySet<string> = new Set([
  "merge",
  "squash",
  "fast-forward",
]);

// The pull request events after which an attempt may succeed.
const RETRY_ACTIONS: ReadonlySet<string> = new Set([
  "reviewed",
  "review_dismissed",
  "thread_resolved",
  "ready_for_review",
  "edited",
]);

// Attempts per sweep, so one sweep stays within a scheduled run's time.
export const SWEEP_BATCH = 25;

function entryOf(repo: RepoRecord, number: number): AutoMergeEntry {
  return {
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    number,
  };
}

// PUT /api/repos/:owner/:name/pulls/:number/auto-merge
// { method?, deleteHeadBranch? }: turn auto-merge on (writers), then try
// at once; the answer says whether it merged.
export const enableAutoMerge: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const body = await readJson<Record<string, unknown>>(context.request);
  const method = body["method"] ?? "merge";
  if (typeof method !== "string" || !METHODS.has(method))
    throw new HttpError(
      "unprocessable",
      "method must be merge, squash or fast-forward",
    );
  const deleteHead = body["deleteHeadBranch"];
  if (deleteHead !== undefined && typeof deleteHead !== "boolean")
    throw new HttpError("unprocessable", "deleteHeadBranch must be a boolean");
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
  const by = login(principal);
  const autoMerge: AutoMerge = {
    by,
    at: new Date().toISOString(),
    method: method as MergeMethod,
    ...(deleteHead === true ? { deleteHeadBranch: true as const } : {}),
  };
  // The list first: an entry without a waiting pull request is pruned by
  // the sweep, a waiting pull request the sweep never sees would not be.
  await context.catalog.indexAutoMerge(entryOf(repo, pull.number), true);
  const updated = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      if (current.state !== "open")
        throw new HttpError(
          "unprocessable",
          `the pull request is ${current.state}`,
        );
      return { ...current, autoMerge };
    },
  );
  if (pull.autoMerge === undefined)
    await emit(context, repo, updated, "auto_merge_enabled", by);
  context.logger.info("pulls.auto_merge.enabled", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    by,
  });
  const outcome = await attempt(
    context.env,
    context.catalog,
    context.logger,
    context.ctx,
    repo,
    updated,
  );
  const current = (await context.catalog.getPull(repo, pull.number)) ?? updated;
  return json({ ...listed(current), merged: outcome === "merged" });
};

// DELETE /api/repos/:owner/:name/pulls/:number/auto-merge: turn it off
// (writers).
export const disableAutoMerge: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const by = login(principal);
  const updated = await stop(context.catalog, repo, pull.number);
  if (pull.autoMerge !== undefined && updated !== null)
    await emit(context, repo, updated, "auto_merge_disabled", by);
  return json(listed(updated ?? pull));
};

// Drops a pull request's auto-merge and its entry; the record as it now
// stands, or null when it is gone.
async function stop(
  catalog: Catalog,
  repo: RepoRecord,
  number: number,
): Promise<PullRequestRecord | null> {
  let updated: PullRequestRecord | null = null;
  try {
    updated = await catalog.updatePull(repo, number, (current) => {
      const { autoMerge: _autoMerge, ...rest } = current;
      return rest;
    });
  } catch (error) {
    if (!isHttpError(error) || error.status !== 404) throw error;
  }
  await catalog.indexAutoMerge(entryOf(repo, number), false);
  return updated;
}

// A stand-in token for the writer who asked: write scope, issued when
// they asked, so a revoke-all since then ends it.
function standIn(user: UserRecord, autoMerge: AutoMerge): PatRecord {
  return {
    id: `auto-merge-${autoMerge.at}`,
    login: user.login,
    label: "auto-merge",
    scope: "write",
    hash: "",
    createdAt: autoMerge.at,
    expiresAt: null,
    lineageAt: autoMerge.at,
  };
}

type Outcome = "merged" | "waiting" | "stopped";

// One attempt to merge a pull request with auto-merge on, as the writer
// who asked. Blockers leave it waiting; a lost writer or a refusal that
// waiting will not fix ends it.
export async function attempt(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<Outcome> {
  const autoMerge = pull.autoMerge;
  if (pull.state !== "open" || autoMerge === undefined) {
    await catalog.indexAutoMerge(entryOf(repo, pull.number), false);
    return "stopped";
  }
  const end = async (reason: string): Promise<Outcome> => {
    logger.info("pulls.auto_merge.stopped", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      reason,
    });
    const updated = await stop(catalog, repo, pull.number);
    if (updated !== null)
      await emit({ env, logger }, repo, updated, "auto_merge_disabled", "");
    return "stopped";
  };
  const user = await catalog.getUser(autoMerge.by);
  if (user === null) return end("the writer who asked is gone");
  if (
    user.tokensValidFrom !== undefined &&
    Date.parse(autoMerge.at) < Date.parse(user.tokensValidFrom)
  )
    return end("the writer who asked revoked their tokens since");
  const principal: Principal = { user, pat: standIn(user, autoMerge) };
  const url = new URL(
    `https://ore.internal/api/repos/${repo.owner}/${repo.name}/pulls/${pull.number}/merge`,
  );
  const context: ApiContext = {
    env,
    ctx,
    catalog,
    logger,
    url,
    principal,
    params: {
      owner: repo.owner,
      name: repo.name,
      number: String(pull.number),
    },
    request: new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: autoMerge.method,
        ...(autoMerge.deleteHeadBranch === true
          ? { deleteHeadBranch: true }
          : {}),
      }),
    }),
  };
  let status: number;
  let reason = "";
  try {
    const response = await mergePull(context);
    status = response.status;
    if (status !== 200)
      reason =
        ((await response.json()) as { reason?: string }).reason ?? "refused";
  } catch (error) {
    if (!isHttpError(error)) throw error;
    status = error.status;
    reason = error.message;
  }
  if (status === 200) {
    await catalog.indexAutoMerge(entryOf(repo, pull.number), false);
    logger.info("pulls.auto_merge.merged", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      by: autoMerge.by,
    });
    return "merged";
  }
  // Blockers, a moving head or a busy catalog: try again later. A
  // conflict needs someone to update the branch, and auto-merge waits
  // for that too, as on GitHub.
  if (status === 409 || status === 429 || status >= 500) return "waiting";
  // Lost access (403/404), a merge method the branches refuse, nothing
  // left to merge (422): waiting will not help.
  return end(reason);
}

// The scheduled sweep: an attempt for each waiting pull request, up to
// SWEEP_BATCH of them, oldest first; entries that no longer wait are
// dropped.
export async function sweepAutoMerges(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
): Promise<void> {
  const entries = await catalog.listAutoMerges();
  for (const entry of entries.slice(0, SWEEP_BATCH)) {
    try {
      const repo = await catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      const pull =
        repo === null || repo.generation !== entry.generation
          ? null
          : await catalog.getPull(repo, entry.number);
      if (repo === null || pull === null) {
        await catalog.indexAutoMerge(entry, false);
        continue;
      }
      await attempt(env, catalog, logger, ctx, repo, pull);
    } catch (error) {
      logger.error("pulls.auto_merge.failed", {
        owner: entry.owner,
        repo: entry.name,
        number: entry.number,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // Entries tried go to the back, so a long list is worked through.
  if (entries.length > SWEEP_BATCH) await catalog.rotateAutoMerges(SWEEP_BATCH);
}

// After the queue settles events: an attempt for each pull request whose
// event may have cleared a blocker.
export async function autoMergeAfterEvents(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  events: readonly OreEvent[],
): Promise<void> {
  const seen = new Set<string>();
  for (const event of events) {
    if (event.type !== "pull_request" || !RETRY_ACTIONS.has(event.action))
      continue;
    const key = `${event.generation}#${event.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const repo = await catalog.findRepo(
        event.owner,
        event.repo,
        event.generation,
      );
      if (repo === null || repo.generation !== event.generation) continue;
      const pull = await catalog.getPull(repo, event.number);
      if (pull?.autoMerge === undefined || pull.state !== "open") continue;
      await attempt(env, catalog, logger, ctx, repo, pull);
    } catch (error) {
      logger.error("pulls.auto_merge.failed", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
