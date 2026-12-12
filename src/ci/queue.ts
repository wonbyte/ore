// Each user's CI queue: the runs that found no place in their share of
// ore-ci's pool (src/ci/active.ts), oldest first, waiting in the catalog
// (CiPool, one value per user) until one comes free.
//
// A drain starts them: it takes the oldest queued run under the pool's
// version (claimCiQueued), so it holds a place and no other drain starts
// it, and starts it again from what was queued (CiQueuedStart): the
// pipeline at the commit, the environments' rules, the secrets and the
// mirror's settings are all read afresh, as for any start. The start
// settles the place, with the run ore-ci created or without one, and the
// drain goes on while places are free.
//
// No wakeup is lost, whatever stops: every queued run's user has a mark
// ({ore:ci-queue}), written before any start asks for a place, and the
// minute's sweep drains every marked user. It removes a mark only when
// the user's queue is empty, the mark is older than a start can take
// (CI_START_CLAIM_MS: a start that marked since may not have queued its
// run yet), and under the version it read (a start that marked meanwhile
// keeps it). specs/ciqueue.spock checks this, and the cap. What frees a place
// drains too, so a run seldom waits for the sweep: a run's end (ore-ci's
// callback), a cancel, a start that ended without a run, and a run
// queued while a place was free. A drain asks ore-ci which of the pool's
// runs have finished, so a run whose callback was lost, or that died,
// gives its place up at the next sweep at the latest; one ore-ci never
// answers for goes after CI_ACTIVE_TTL_MS. A start that stops half way
// holds its place for CI_START_CLAIM_MS, and its queued run is then
// started again (ore-ci answers a second start of a run with the first).

import type { Catalog } from "../catalog/catalog";
import {
  CI_START_CLAIM_MS,
  MAX_QUEUED_CI_RUNS_PER_USER,
  type CiQueuedEntry,
  type CiQueuedStart,
  type CiRunRecord,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";
import {
  chargedUser,
  finishedRuns,
  queuedNotStarted,
  settle,
  type Slot,
} from "./active";
import { ciClient, ciEnabled } from "./client";
import { startQueuedMirror } from "./mirror";
import { startQueuedPullMirror } from "./pullmirror";
import { startRun } from "./trigger";

// Starts `user`'s queued runs while they have places free. Never throws:
// what it could not do, the next drain or the minute's sweep does.
export async function drainCiQueue(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  user: string,
): Promise<void> {
  // Each turn starts or settles one queued run.
  for (let turn = 0; turn <= MAX_QUEUED_CI_RUNS_PER_USER; turn++) {
    try {
      const now = Date.now();
      const pool = await catalog.getCiPool(user, now);
      if (!pool.queued.some((entry) => entry.claimed === undefined)) return;
      const done = await finishedRuns(env, logger, user, pool);
      const claim = await catalog.claimCiQueued(user, now, done);
      if (claim === null) return;
      await startQueued(env, catalog, logger, user, claim.entry, claim.start);
    } catch (error) {
      logger.error("ci.queue_failed", {
        user,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
}

// Starts one claimed queued run, as the start it was queued from would
// have. A run whose repository has gone, been made again or archived, or
// whose start was lost, starts nothing and gives its place up.
async function startQueued(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  user: string,
  entry: CiQueuedEntry,
  start: CiQueuedStart | null,
): Promise<void> {
  const slot = { user, token: entry.id };
  const repo = await catalog.findRepo(
    entry.owner,
    entry.name,
    entry.generation,
  );
  if (
    repo === null ||
    repo.state !== "active" ||
    repo.generation !== entry.generation ||
    repo.archived !== undefined ||
    start === null
  ) {
    if (repo !== null && repo.generation === entry.generation)
      await queuedNotStarted(
        catalog,
        repo,
        entry.id,
        start === null
          ? "the queued run was lost; start it again"
          : "the repository was archived while the run waited",
      );
    await settle(catalog, logger, slot);
    return;
  }
  logger.info("ci.queued_starting", {
    owner: repo.owner,
    repo: repo.name,
    queued: entry.id,
    kind: start.kind,
  });
  switch (start.kind) {
    case "run":
      await startRun(
        env,
        catalog,
        logger,
        repo,
        { ...start.request, queued: slot },
        false,
      );
      return;
    case "mirror":
      await startQueuedMirror(env, catalog, logger, repo, start, slot);
      return;
    case "pull-mirror":
      await startQueuedPullMirror(env, catalog, logger, repo, start, slot);
      return;
    case "restart":
      await restartQueued(
        env,
        catalog,
        logger,
        repo,
        start.id,
        start.failedOnly === true,
        slot,
      );
      return;
  }
}

// Starts a finished run again from the queue. Its queued record goes once
// it has (the run's own record shows it again); one that cannot says why.
async function restartQueued(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  id: string,
  failedOnly: boolean,
  slot: Slot,
): Promise<void> {
  try {
    await ciClient(env).restart(id, failedOnly);
  } catch (error) {
    await queuedNotStarted(
      catalog,
      repo,
      slot.token,
      error instanceof HttpError && error.code !== "upstream_error"
        ? error.message
        : "CI could not be reached; re-run it again",
    );
    await settle(catalog, logger, slot);
    return;
  }
  await settle(catalog, logger, slot, id);
  const original = (await catalog.listCiRuns(repo)).find(
    (entry) => entry.id === id,
  );
  if (original !== undefined)
    await catalog.replaceQueuedCiRun(repo, slot.token, original);
  logger.info("ci.run_restarted", {
    owner: repo.owner,
    repo: repo.name,
    run: id,
  });
}

// The minute's sweep: drains the queue of every user with a mark, and
// removes the marks of those left with nothing queued. Never throws for
// one user's failure.
export async function sweepCiQueues(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
): Promise<void> {
  // Without ore-ci nothing is queued to start.
  if (!ciEnabled(env)) return;
  for (const mark of await catalog.listCiQueueMarks()) {
    try {
      await drainCiQueue(env, catalog, logger, mark.login);
      const now = Date.now();
      // Fresh: its start may not have queued its run yet.
      if (mark.at > now - CI_START_CLAIM_MS) continue;
      const pool = await catalog.getCiPool(mark.login, now);
      // Under the version read before the drain: a start that marked
      // since keeps it.
      if (pool.queued.length === 0)
        await catalog.unmarkCiQueue(mark.login, mark.version);
    } catch (error) {
      logger.error("ci.queue_failed", {
        user: mark.login,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// A run of `owner`'s repositories ended (ore-ci's callback) or was
// cancelled: its place comes free, and the queue goes on. Never throws.
export async function runEnded(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  owner: string,
  id: string,
): Promise<void> {
  try {
    const user = await chargedUser(catalog, owner);
    await catalog.updateCiActive(user, Date.now(), { done: [id] });
    await drainCiQueue(env, catalog, logger, user);
  } catch (error) {
    logger.error("ci.queue_failed", {
      owner,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// Cancels a run waiting in the queue: it leaves the queue, and its record
// says who cancelled it. Null when it is no longer queued (started, or
// cancelled already); throws "conflict" while a drain is starting it.
export async function cancelQueued(
  catalog: Catalog,
  repo: RepoRecord,
  record: CiRunRecord & { readonly queued: string },
  by: string,
): Promise<CiRunRecord | null> {
  const user = await chargedUser(catalog, repo.owner);
  const outcome = await catalog.cancelCiQueued(user, Date.now(), record.queued);
  if (outcome === "starting")
    throw new HttpError(
      "conflict",
      "the run is starting; cancel it once it has started",
    );
  if (outcome === "absent") return null;
  const { queued: _queued, ...rest } = record;
  const cancelled: CiRunRecord = {
    ...rest,
    cancelled: true,
    error: `cancelled by ${by || "ore"} before it started`,
  };
  await catalog.replaceQueuedCiRun(repo, record.queued, cancelled);
  return cancelled;
}
