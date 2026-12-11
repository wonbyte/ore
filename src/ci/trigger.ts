// Starting CI runs. The push queue's consumer calls startRunsForPushes for
// the events it has just recorded; the API's "start a run" route calls
// startRun directly. Either way the pipeline is read from the commit being
// run (so a branch's own .ore/ci.json decides what runs on it), validated,
// and handed to ore-ci, and the outcome is written to the repository's run
// history, including runs that could not start and why.

import { httpErrorForArtifacts } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
  MAX_WAITING_DEPLOYMENTS,
  type CiRunRecord,
  type DeploymentRequest,
  type RepoRecord,
} from "../catalog/model";
import type { PushEvent } from "../events/push";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";
import { CiClient } from "./client";
import { MAX_STATUS_IDS } from "./contract";
import {
  CI_CONFIG_PATH,
  ciRunsOn,
  MAX_CI_CONFIG_BYTES,
  parseCiConfig,
  queueSteps,
  scheduledSteps,
  stepsFor,
} from "./config";
import {
  differsFromDefaults,
  InputError,
  inputsKey,
  resolveInputs,
  withInputs,
} from "./inputs";
import {
  environmentsOf,
  gate,
  hold,
  newDeployments,
  recordStarted,
  waitingRun,
} from "./environments";
import { startMirror } from "./mirror";
import { cancelSuperseded } from "./supersede";
import { releaseFromRun } from "./release";
import { planSteps } from "./plan";
import { planRunSecrets, sealRunSecrets, secretNamesOf } from "./secrets";

export interface RunRequest {
  readonly sha: string;
  readonly ref: string;
  readonly by: string;
  readonly trigger: CiRunRecord["trigger"];
  // A scheduled run's schedule: the pipeline at `sha` must still list it.
  readonly schedule?: string;
  // Extra identity for a run that is not one per commit (CiStartRequest).
  readonly key?: string;
  // A run started by hand: values for the pipeline's inputs
  // (src/ci/inputs.ts); every other run gets the defaults.
  readonly inputs?: Readonly<Record<string, string>>;
  // Whoever started it is an admin of the repository: only an admin may
  // set inputs that reach steps holding secrets, as only admins may push
  // to the refs whose runs receive them (secretsAllowedFor).
  readonly byAdmin?: boolean;
  // A run held for deployment approval, now approved: its deployments'
  // group (src/ci/environments.ts). It starts without asking again.
  readonly approved?: string;
}

// Keeps the site-wide list of scheduled repositories in step with a push
// to the default branch (src/ci/schedule.ts). Never throws: the push's
// own run goes ahead. A refusal (the list is full) is written to the run
// history so the repository's owners see why the schedules do not fire;
// any other failure is logged, and the next push records it again.
async function recordSchedules(
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  crons: readonly string[],
  run: RunRequest,
): Promise<void> {
  try {
    await catalog.indexCiSchedule(repo, { crons, by: run.by });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("ci.schedule_index_failed", {
      owner: repo.owner,
      repo: repo.name,
      message,
    });
    if (error instanceof HttpError && error.code === "unprocessable")
      await catalog
        .recordCiRun(repo, {
          id: null,
          at: new Date().toISOString(),
          by: run.by,
          ref: run.ref,
          sha: run.sha,
          trigger: "schedule",
          error: `${CI_CONFIG_PATH}: the schedules were not recorded: ${message}`,
        })
        .catch(() => undefined);
  }
}

export type RunOutcome =
  | { readonly kind: "started" | "existing"; readonly record: CiRunRecord }
  | { readonly kind: "invalid" | "failed"; readonly record: CiRunRecord }
  // Held until a reviewer approves its deployments.
  | { readonly kind: "waiting"; readonly record: CiRunRecord }
  | { readonly kind: "no_config" | "filtered" | "no_steps" }
  // Inputs the pipeline does not declare or take: nothing is recorded.
  | { readonly kind: "bad_inputs"; readonly error: string };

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
  let tooLarge = false;
  try {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    const file = await artifacts.readFile({
      ref: run.sha,
      path: CI_CONFIG_PATH,
    });
    // A file over the cap is refused without reading it: Artifacts allows
    // files up to 32 MiB, and the queue consumer should not buffer them.
    tooLarge = file !== null && file.size > MAX_CI_CONFIG_BYTES;
    text = file === null ? null : tooLarge ? "" : await file.text();
  } catch (error) {
    throw httpErrorForArtifacts(error, logger);
  }
  // A push to the default branch says which schedules it now has (not an
  // approved run of a held push: the branch may have moved on since).
  const defaultPush =
    run.trigger === "push" &&
    run.approved === undefined &&
    run.ref === `refs/heads/${repo.defaultBranch}`;
  if (text === null) {
    if (defaultPush) await recordSchedules(catalog, logger, repo, [], run);
    return { kind: "no_config" };
  }

  // A run approved for deployment takes the place of the entry that held
  // it; any other run is a new entry.
  const save = (record: CiRunRecord) =>
    run.approved !== undefined
      ? catalog.replaceWaitingCiRun(repo, run.approved, record)
      : catalog.recordCiRun(repo, record);
  const base = {
    at: new Date().toISOString(),
    by: run.by,
    ref: run.ref,
    sha: run.sha,
    trigger: run.trigger,
    ...(run.trigger === "schedule" && run.schedule !== undefined
      ? { schedule: run.schedule }
      : {}),
  };
  const parsed = tooLarge
    ? ({
        ok: false,
        error: `${CI_CONFIG_PATH}: larger than ${MAX_CI_CONFIG_BYTES} bytes`,
      } as const)
    : parseCiConfig(text);
  if (defaultPush)
    await recordSchedules(
      catalog,
      logger,
      repo,
      parsed.ok ? parsed.config.schedule : [],
      run,
    );
  if (!parsed.ok) {
    const record: CiRunRecord = { ...base, id: null, error: parsed.error };
    await save(record);
    return { kind: "invalid", record };
  }
  // Removed since it was recorded (a push whose update of the list
  // failed): nothing runs. The list is left alone: this commit may be
  // older than a push that has just recorded the schedule again, and only
  // pushes write it.
  if (
    run.schedule !== undefined &&
    !parsed.config.schedule.includes(run.schedule)
  )
    return { kind: "filtered" };
  if (respectFilters && !ciRunsOn(parsed.config, run.ref))
    return { kind: "filtered" };
  // Steps with their own "on" that excludes this ref are left out; a
  // pipeline with none left has nothing to run here. A merge queue's run
  // also leaves out the steps that hold credentials; a scheduled one runs
  // what its schedule names (scheduledSteps).
  const forRef = stepsFor(parsed.config, run.ref);
  let steps =
    run.trigger === "schedule" && run.schedule !== undefined
      ? scheduledSteps(parsed.config, run.ref, run.schedule)
      : run.trigger === "queue" ||
          run.trigger === "schedule" ||
          run.trigger === "preview" ||
          run.trigger === "bisect"
        ? queueSteps(forRef)
        : forRef;
  if (steps.length === 0) return { kind: "no_steps" };
  // A merge preview runs a head no rule vetted (a fork's, or a writer's
  // the branch's rules bar from it) as the base branch, whose cache scope
  // its steps would write to (and a later push of the branch restore):
  // its steps keep no cache and always run.
  if (run.trigger === "preview")
    steps = steps.map(({ cache: _cache, ...step }) => step);
  // Leaving steps out can change who waits for whom; the plan for this ref
  // must still fit.
  const plan = planSteps(steps);
  if (!plan.ok) {
    const record: CiRunRecord = {
      ...base,
      id: null,
      error: `${CI_CONFIG_PATH}: for ${run.ref}: ${plan.error}`,
    };
    await save(record);
    return { kind: "invalid", record };
  }
  // Every step gets the inputs; values set by hand that differ from the
  // defaults make the run its own (a commit that ran may run again).
  let resolved: Record<string, string>;
  try {
    resolved = resolveInputs(parsed.config.inputs, run.inputs);
  } catch (error) {
    if (error instanceof InputError)
      return { kind: "bad_inputs", error: error.message };
    throw error;
  }
  const custom = differsFromDefaults(parsed.config.inputs, resolved);
  const secretNames = secretNamesOf(steps);
  if (custom && secretNames.length > 0 && run.byAdmin !== true)
    return {
      kind: "bad_inputs",
      error: `inputs set by hand would reach steps that use secrets (${secretNames.join(", ")}); only an admin may set them`,
    };
  const key = run.key ?? (custom ? await inputsKey(resolved) : undefined);
  const runSteps = withInputs(steps, resolved);
  const recordBase = custom ? { ...base, inputs: resolved } : base;

  // The environments its steps deploy to may refuse the ref, or hold the
  // run for a reviewer's approval (src/ci/environments.ts).
  const verdict = await gate(
    catalog,
    repo,
    runSteps,
    run.ref,
    run.approved !== undefined,
  );
  const names = environmentsOf(runSteps);
  const deployBase = { ref: run.ref, sha: run.sha, by: run.by };
  const request: DeploymentRequest = {
    environments: names,
    trigger: run.trigger === "push" ? "push" : "api",
    ...(run.inputs !== undefined ? { inputs: run.inputs } : {}),
    ...(run.key !== undefined ? { key: run.key } : {}),
    ...(run.byAdmin === true ? { byAdmin: true } : {}),
  };
  // Every attempt to deploy is in the history, started or not.
  const deployed = (outcome: { run: string } | { error: string }) =>
    recordStarted(
      catalog,
      repo,
      run.approved,
      names,
      deployBase,
      request,
      outcome,
    );
  const refuse = async (error: string): Promise<RunOutcome> => {
    const record: CiRunRecord = { ...recordBase, id: null, error };
    await save(record);
    await deployed({ error });
    return { kind: "invalid", record };
  };
  if (verdict.kind === "refused") return refuse(verdict.error);
  if (verdict.kind === "review") {
    // A run its secrets would refuse never asks a reviewer.
    const plan = await planRunSecrets(
      catalog,
      repo,
      runSteps,
      run.ref,
      verdict.environments,
    );
    if (!plan.ok) return refuse(plan.error);
    const held = newDeployments(names, deployBase, "waiting", request);
    if (!(await hold(catalog, repo, held)))
      return refuse(
        `${MAX_WAITING_DEPLOYMENTS} runs already wait for a deployment's approval: approve or reject some first`,
      );
    const record = waitingRun(recordBase, held[0]!.group);
    await catalog.recordCiRun(repo, record);
    logger.info("ci.run_waiting", {
      owner: repo.owner,
      repo: repo.name,
      ref: run.ref,
      environments: names.join(","),
    });
    return { kind: "waiting", record };
  }

  const secrets = await sealRunSecrets(
    catalog,
    env.CI_SECRETS_KEY,
    repo,
    runSteps,
    run.ref,
    run.sha,
    verdict.environments,
  );
  if (!secrets.ok) return refuse(secrets.error);
  if (await ownerBusy(env, catalog, logger, repo.owner))
    return refuse(
      `${repo.owner}'s repositories already have ${MAX_ACTIVE_CI_RUNS_PER_OWNER} CI runs queued or running: start this one again once some finish`,
    );

  try {
    const started = await new CiClient(env.CI).start({
      artifactsName: repo.artifactsName,
      owner: repo.owner,
      name: repo.name,
      sha: run.sha,
      ref: run.ref,
      by: run.by,
      steps: runSteps,
      ...(secrets.sealed !== undefined ? { secrets: secrets.sealed } : {}),
      ...(key !== undefined ? { key } : {}),
    });
    const record: CiRunRecord = {
      ...recordBase,
      id: started.id,
      ...(secrets.sealed !== undefined ? { sealed: true as const } : {}),
    };
    if (started.created)
      await catalog
        .updateCiActive(repo.owner, Date.now(), {
          added: { id: started.id, at: Date.now() },
        })
        .catch((error: unknown) =>
          logger.error("ci.active_failed", {
            owner: repo.owner,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
    await save(record);
    await deployed({ run: started.id });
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
    // A tag on a commit whose run already passed (an RC promoted to the
    // final version) gets its release now: no callback will come.
    if (run.ref.startsWith("refs/tags/")) {
      try {
        const status = (await new CiClient(env.CI).statuses([started.id])).get(
          started.id,
        )?.status;
        if (status === "passed")
          await releaseFromRun({ env, catalog, logger }, repo, {
            ...(existing ?? record),
            id: started.id,
          });
      } catch (error) {
        logger.error("ci.release_failed", {
          owner: repo.owner,
          repo: repo.name,
          run: started.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { kind: "existing", record: existing ?? record };
  } catch (error) {
    logger.error("ci.start_failed", {
      owner: repo.owner,
      repo: repo.name,
      ref: run.ref,
      message: error instanceof Error ? error.message : String(error),
    });
    const record: CiRunRecord = {
      ...recordBase,
      id: null,
      error: "CI could not be reached; start the run again through the API",
    };
    // A bisect tries again on its next report or read: its attempts
    // would only crowd the history.
    if (run.trigger !== "bisect") await save(record);
    await deployed({ error: record.error ?? "" });
    return { kind: "failed", record };
  }
}

// Whether `owner`'s repositories already have MAX_ACTIVE_CI_RUNS_PER_OWNER
// runs queued or running, so that one tenant cannot hold ore-ci's whole
// pool. The list is checked against ore-ci only once it is full; runs
// found finished leave it. A failure to read it lets the run start.
async function ownerBusy(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  owner: string,
): Promise<boolean> {
  try {
    const now = Date.now();
    const active = await catalog.getCiActive(owner, now);
    if (active.length < MAX_ACTIVE_CI_RUNS_PER_OWNER) return false;
    const statuses = await new CiClient(env.CI).statuses(
      active.slice(-MAX_STATUS_IDS).map((entry) => entry.id),
    );
    const done = active
      .filter((entry) => {
        const status = statuses.get(entry.id)?.status;
        return status !== "queued" && status !== "running";
      })
      .map((entry) => entry.id);
    if (done.length > 0) await catalog.updateCiActive(owner, now, { done });
    return active.length - done.length >= MAX_ACTIVE_CI_RUNS_PER_OWNER;
  } catch (error) {
    logger.error("ci.active_failed", {
      owner,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// The runs a batch of pushes to one repository asks for: one per ref a
// branch or tag push moved to a commit (the newest push of each ref), and
// the mirror run when a mirror is set, cancelling runs these pushes
// superseded (src/ci/supersede.ts). Deletes start no CI run but are
// mirrored. ore-ci decides when two candidates are the same run (same
// commit, ref kind and steps), so the same commit pushed to two branches
// with the same steps runs once, while main's longer step list or a tag
// gets its own run. Failures are logged and recorded, never thrown: the
// pushes are already recorded, and retrying the queue message would
// record them twice.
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
    const seen = newest.get(event.ref);
    if (seen === undefined || event.at > seen.at) newest.set(event.ref, event);
  }
  const first = events[0];
  if (first === undefined) return;
  const before = new Date().toISOString();

  try {
    const repo = await catalog.findRepo(
      first.owner,
      first.repo,
      first.generation,
    );
    if (
      repo === null ||
      repo.state !== "active" ||
      repo.generation !== first.generation ||
      // Archived since the push: no runs (and no mirror pushes) start.
      repo.archived !== undefined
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
    // Runs of commits these pushes replaced on their branches.
    const heads = new Map<string, string>();
    for (const [ref, event] of newest)
      if (ref.startsWith("refs/heads/")) heads.set(ref, event.after);
    await cancelSuperseded(env, catalog, logger, repo, heads, before);
    try {
      await startMirror(env, catalog, logger, repo, events);
    } catch (error) {
      logger.error("ci.mirror_failed", {
        owner: repo.owner,
        repo: repo.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } catch (error) {
    logger.error("ci.trigger_failed", {
      owner: first.owner,
      repo: first.repo,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
