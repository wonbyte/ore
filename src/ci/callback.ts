// ore-ci's call back when a run finishes (docs/how-it-works.md, "CI").
// ore-ci reaches this entrypoint over a service binding (ci/wrangler.jsonc,
// ORE); it is not a route, so nothing on the Internet can call it.
//
// A finished run gives its place in its user's share of CI up, starting
// the next run in their queue (src/ci/queue.ts), and becomes an ore/ci
// check event on the repository's outbox, so webhooks hear of it and the
// queue consumer retries the repository's waiting auto-merges at once,
// instead of at the next minute's sweep (which still catches anything
// this misses).

import { WorkerEntrypoint } from "cloudflare:workers";
import { advanceBisects } from "../api/bisect";
import { ORE_CI } from "../api/checks";
import { Catalog } from "../catalog/catalog";
import { StrataClient } from "../catalog/stratadb";
import type { CheckEvent } from "../events/check";
import { requestLogger, type RequestLogger } from "../log";
import { CI_RUN_ID, type CiRunFinished } from "./contract";
import { recordFinished } from "./environments";
import { runEnded } from "./queue";
import { releaseFromRun } from "./release";

export class CiCallback extends WorkerEntrypoint<Env> {
  async runFinished(run: CiRunFinished): Promise<boolean> {
    const logger = requestLogger(crypto.randomUUID());
    const catalog = new Catalog(
      new StrataClient(this.env.STRATADB, this.env.STRATADB_TOKEN, undefined, {
        caller: "ci",
      }),
    );
    return reportRunFinished(this.env, catalog, logger, run);
  }
}

// Whether the run was taken: it must be one this repository recorded.
export async function reportRunFinished(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  run: CiRunFinished,
): Promise<boolean> {
  if (
    typeof run !== "object" ||
    run === null ||
    !CI_RUN_ID.test(run.id) ||
    !/^[0-9a-f]{40}$/.test(run.sha) ||
    (run.status !== "passed" && run.status !== "failed")
  ) {
    logger.warn("ci.callback_refused", { reason: "malformed" });
    return false;
  }
  // Whatever the run was (a mirror's too, and one of a repository renamed
  // or deleted since), its place in its user's share of CI comes free and
  // their queue goes on. A run charged to another user (its repository
  // moved since it started) is found finished by that user's next drain.
  await runEnded(env, catalog, logger, run.owner, run.id);
  // Called by ore-ci over its service binding, not by a user: no role.
  // semguard: -repo-access-checked -- a service binding callback, no caller
  const repo = await catalog.getRepo(run.owner, run.name);
  // Renamed or deleted since the run started: the sweep covers it.
  if (repo === null || repo.artifactsName !== run.artifactsName) return false;
  // A mirror's run (push or pull) is not CI: it has no ore/ci check.
  const recorded = (await catalog.listCiRuns(repo)).find(
    (entry) =>
      entry.id === run.id &&
      entry.sha === run.sha &&
      entry.trigger !== "mirror" &&
      entry.trigger !== "pull-mirror",
  );
  if (recorded === undefined) {
    logger.warn("ci.callback_refused", {
      reason: "unknown run",
      owner: repo.owner,
      repo: repo.name,
      run: run.id,
    });
    return false;
  }
  // A scheduled run tests a commit its push already checked, without the
  // steps that hold credentials: it must not overwrite that commit's
  // ore/ci check (a nightly pass turning a failed deploy green).
  // A bisect's run moves the bisect on, and like a scheduled one leaves
  // the commit's ore/ci check alone.
  if (recorded.trigger === "bisect") {
    try {
      if (!repo.archived) await advanceBisects({ env, catalog, logger }, repo);
    } catch (error) {
      logger.error("ci.bisect_not_advanced", {
        owner: repo.owner,
        repo: repo.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }
  // A bisect may be waiting on this run (one it reused, a push's or a
  // scheduled run's of the same steps).
  try {
    if (
      !repo.archived &&
      (await catalog.listBisects(repo)).some(
        (entry) => entry.state === "running" && entry.probe?.run === run.id,
      )
    )
      await advanceBisects({ env, catalog, logger }, repo);
  } catch (error) {
    logger.error("ci.bisect_not_advanced", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (recorded.trigger === "schedule") {
    logger.info("ci.run_finished", {
      owner: repo.owner,
      repo: repo.name,
      run: run.id,
      status: run.status,
      trigger: "schedule",
    });
    return true;
  }
  // Its deployments, if it deploys, passed or failed with it.
  try {
    await recordFinished(catalog, repo, run.id, run.status === "passed");
  } catch (error) {
    logger.error("ci.deployments_not_recorded", {
      owner: repo.owner,
      repo: repo.name,
      run: run.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  // A passed tag run's release steps attach their outputs to its release.
  if (run.status === "passed" && recorded.ref.startsWith("refs/tags/")) {
    try {
      if (!repo.archived)
        await releaseFromRun({ env, catalog, logger }, repo, recorded);
    } catch (error) {
      logger.error("ci.release_failed", {
        owner: repo.owner,
        repo: repo.name,
        run: run.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const event: CheckEvent = {
    type: "check",
    action: "updated",
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    sha: run.sha,
    check: ORE_CI,
    status: "completed",
    conclusion: run.status === "passed" ? "success" : "failure",
    run: run.id,
    by: "ore-ci",
    at: new Date().toISOString(),
    requestId: logger.requestId,
  };
  await env.REPO_OBJECT.getByName(repo.artifactsName).enqueuePushEvents([
    event,
  ]);
  logger.info("ci.run_finished", {
    owner: repo.owner,
    repo: repo.name,
    run: run.id,
    status: run.status,
  });
  return true;
}
