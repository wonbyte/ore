// Starting CI runs. The push queue's consumer calls startRunsForPushes for
// the events it has just recorded; the API's "start a run" route calls
// startRun directly. Either way the pipeline is read from the commit being
// run (so a branch's own .ore/ci.json decides what runs on it), validated,
// and handed to ore-ci, and the outcome is written to the repository's run
// history, including runs that could not start and why.

import { httpErrorForArtifacts } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import type { CiRunRecord, RepoRecord } from "../catalog/model";
import type { PushEvent } from "../events/push";
import type { RequestLogger } from "../log";
import { CiClient } from "./client";
import { CI_CONFIG_PATH, ciRunsOn, parseCiConfig } from "./config";

export interface RunRequest {
  readonly sha: string;
  readonly ref: string;
  readonly by: string;
  readonly trigger: CiRunRecord["trigger"];
}

export type RunOutcome =
  | { readonly kind: "started" | "existing"; readonly record: CiRunRecord }
  | { readonly kind: "invalid" | "failed"; readonly record: CiRunRecord }
  | { readonly kind: "no_config" | "filtered" };

// Reads the pipeline at `run.sha` and starts it. With `respectFilters`, a
// ref the pipeline's "on" does not name is skipped (pushes); without it
// the run starts anyway (an explicit request through the API).
export async function startRun(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  run: RunRequest,
  respectFilters: boolean,
): Promise<RunOutcome> {
  let text: string | null;
  try {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    const file = await artifacts.readFile({
      ref: run.sha,
      path: CI_CONFIG_PATH,
    });
    text = file === null ? null : await file.text();
  } catch (error) {
    throw httpErrorForArtifacts(error, logger);
  }
  if (text === null) return { kind: "no_config" };

  const base = {
    at: new Date().toISOString(),
    by: run.by,
    ref: run.ref,
    sha: run.sha,
    trigger: run.trigger,
  };
  const parsed = parseCiConfig(text);
  if (!parsed.ok) {
    const record: CiRunRecord = { ...base, id: null, error: parsed.error };
    await catalog.recordCiRun(repo, record);
    return { kind: "invalid", record };
  }
  if (respectFilters && !ciRunsOn(parsed.config, run.ref))
    return { kind: "filtered" };

  try {
    const started = await new CiClient(env.CI).start({
      artifactsName: repo.artifactsName,
      owner: repo.owner,
      name: repo.name,
      sha: run.sha,
      ref: run.ref,
      by: run.by,
      steps: parsed.config.steps,
    });
    const record: CiRunRecord = { ...base, id: started.id };
    await catalog.recordCiRun(repo, record);
    logger.info("ci.run_started", {
      owner: repo.owner,
      repo: repo.name,
      run: started.id,
      ref: run.ref,
      created: started.created,
    });
    if (started.created) return { kind: "started", record };
    // The commit ran before: answer with the run as it was recorded then.
    const existing = (await catalog.listCiRuns(repo)).find(
      (entry) => entry.id === started.id,
    );
    return { kind: "existing", record: existing ?? record };
  } catch (error) {
    logger.error("ci.start_failed", {
      owner: repo.owner,
      repo: repo.name,
      ref: run.ref,
      message: error instanceof Error ? error.message : String(error),
    });
    const record: CiRunRecord = {
      ...base,
      id: null,
      error: "CI could not be reached; start the run again through the API",
    };
    await catalog.recordCiRun(repo, record);
    return { kind: "failed", record };
  }
}

// The runs a batch of pushes to one repository asks for: one per commit
// that a branch or tag now points at (deletes start nothing, and a commit
// pushed to two refs runs once, for the newest of them). Failures are
// logged and recorded, never thrown: the pushes are already recorded, and
// retrying the queue message would record them twice.
export async function startRunsForPushes(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  events: readonly PushEvent[],
): Promise<void> {
  const newest = new Map<string, PushEvent>();
  for (const event of events) {
    if (event.kind === "delete") continue;
    if (
      !event.ref.startsWith("refs/heads/") &&
      !event.ref.startsWith("refs/tags/")
    )
      continue;
    const seen = newest.get(event.after);
    if (seen === undefined || event.at > seen.at)
      newest.set(event.after, event);
  }
  const first = events[0];
  if (newest.size === 0 || first === undefined) return;

  try {
    const repo = await catalog.getRepo(first.owner, first.repo);
    if (
      repo === null ||
      repo.state !== "active" ||
      repo.generation !== first.generation
    )
      return;
    for (const event of newest.values()) {
      try {
        await startRun(
          env,
          catalog,
          logger,
          repo,
          { sha: event.after, ref: event.ref, by: event.by, trigger: "push" },
          true,
        );
      } catch (error) {
        logger.error("ci.trigger_failed", {
          owner: repo.owner,
          repo: repo.name,
          ref: event.ref,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    logger.error("ci.trigger_failed", {
      owner: first.owner,
      repo: first.repo,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
