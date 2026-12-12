// Starting CI runs. The push queue's consumer calls startRunsForPushes for
// the events it has just recorded; the API's "start a run" route calls
// startRun directly. Either way the pipeline is read from the commit being
// run (so a branch's own .ore/ci.json decides what runs on it), validated,
// and handed to ore-ci, and the outcome is written to the repository's run
// history, including runs that could not start and why.

import { httpErrorForArtifacts } from "../artifacts/errors";
import { ORE_CI } from "../api/checks";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_WAITING_DEPLOYMENTS,
  type CiRunRecord,
  type DeploymentRequest,
  type RepoRecord,
} from "../catalog/model";
import type { CheckEvent } from "../events/check";
import type { PushEvent } from "../events/push";
import type { AgentQuota, Provenance } from "../catalog/agents";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";
import {
  admit,
  chargedUser,
  queuedNotStarted,
  readyQueued,
  settle,
  type Slot,
} from "./active";
import { ciClient, ciDisabledError, ciEnabled } from "./client";
import type { CiStepSpec } from "./contract";
import {
  CI_CONFIG_PATH,
  type CiConfig,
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
import { drainCiQueue } from "./queue";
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
  // A run from its user's CI queue, which a drain claimed (src/ci/queue.ts):
  // the place it holds, its token the queued run's id. It takes no other
  // place, and its record replaces the queued one.
  readonly queued?: Slot;
  // Asked for by an agent: for whom, and in which session (its record's
  // provenance).
  readonly provenance?: Provenance;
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
  // Waiting in its user's CI queue for a place (src/ci/active.ts): it
  // starts on its own once one comes free.
  | { readonly kind: "queued"; readonly record: CiRunRecord }
  | {
      readonly kind: "invalid" | "failed";
      readonly record: CiRunRecord;
      // Refused for a quota of the agent that asked for it: the API
      // answers 429 (quotaError).
      readonly quota?: {
        readonly name: AgentQuota;
        readonly retryAfterSeconds: number;
      };
    }
  // Held until a reviewer approves its deployments.
  | { readonly kind: "waiting"; readonly record: CiRunRecord }
  | { readonly kind: "no_config" | "filtered" | "no_steps" }
  // Inputs the pipeline does not declare or take: nothing is recorded.
  | { readonly kind: "bad_inputs"; readonly error: string };

// Reads the pipeline at `run.sha` and starts it. With `respectFilters`, a
// ref the pipeline's "on" does not name is skipped (pushes); without it
// the run starts anyway (an explicit request through the API). A run
// that finds no place in its user's share of ore-ci's pool is queued.
export async function startRun(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  run: RunRequest,
  respectFilters: boolean,
): Promise<RunOutcome> {
  // Without ore-ci nothing is recorded: callers that ask answer
  // ci_disabled (pushes never ask: startRunsForPushes).
  if (!ciEnabled(env)) throw ciDisabledError();
  const slot = run.queued;
  if (slot === undefined)
    return startRunNow(env, catalog, logger, repo, run, respectFilters);
  // From the queue: whatever happens, its place is settled and its
  // queued record replaced. Asking ore-ci settles it with the run; any
  // other end gives the place up.
  try {
    const outcome = await startRunNow(
      env,
      catalog,
      logger,
      repo,
      run,
      respectFilters,
    );
    if (
      outcome.kind === "no_config" ||
      outcome.kind === "filtered" ||
      outcome.kind === "no_steps" ||
      outcome.kind === "bad_inputs"
    )
      await queuedNotStarted(
        catalog,
        repo,
        slot.token,
        outcome.kind === "bad_inputs"
          ? outcome.error
          : `nothing of ${CI_CONFIG_PATH} runs on ${run.ref} at ${run.sha.slice(0, 7)} now`,
      );
    if (
      outcome.kind !== "started" &&
      outcome.kind !== "existing" &&
      outcome.kind !== "failed"
    )
      await settle(catalog, logger, slot);
    return outcome;
  } catch (error) {
    await queuedNotStarted(
      catalog,
      repo,
      slot.token,
      "the run could not start when its turn came; start it again",
    ).catch(() => undefined);
    await settle(catalog, logger, slot);
    throw error;
  }
}

async function startRunNow(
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

  // A run from the queue takes the place of its queued entry, and one
  // approved for deployment that of the entry that held it; any other
  // run is a new entry.
  const save = (record: CiRunRecord) =>
    run.queued !== undefined
      ? catalog.replaceQueuedCiRun(repo, run.queued.token, record)
      : run.approved !== undefined
        ? catalog.replaceWaitingCiRun(repo, run.approved, record)
        : catalog.recordCiRun(repo, record);
  const base = {
    at: new Date().toISOString(),
    by: run.by,
    ...(run.provenance !== undefined ? { provenance: run.provenance } : {}),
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
      run.sha,
      verdict.environments,
    );
    if (!plan.ok) return refuse(plan.error);
    const held = newDeployments(names, deployBase, "waiting", request);
    if (!(await hold(catalog, repo, held)))
      return refuse(
        `${MAX_WAITING_DEPLOYMENTS} runs already wait for a deployment's approval: approve or reject some first`,
      );
    const record = waitingRun(recordBase, held[0]!.group);
    await save(record);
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
  let slot: Slot | null = run.queued ?? null;
  // The same run as one recorded (a commit pushed to a second branch that
  // runs the same steps): ore-ci answers with that run, which takes no
  // other place, so it is not queued behind itself.
  const same =
    run.queued === undefined && key === undefined
      ? await recordedRun(catalog, repo, parsed.config, run, runSteps, resolved)
      : null;
  if (run.queued === undefined && same === null) {
    const { queued: _queued, ...request } = run;
    const admission = await admit(
      env,
      catalog,
      logger,
      repo,
      { kind: "run", request },
      // The same start twice (a redelivered push) waits once.
      JSON.stringify([
        "run",
        repo.generation,
        run.ref,
        run.sha,
        run.trigger,
        run.schedule ?? null,
        key ?? null,
        run.approved ?? null,
      ]),
    );
    if (admission.kind === "full") return refuse(admission.error);
    if (admission.kind === "quota") {
      const record: CiRunRecord = {
        ...recordBase,
        id: null,
        error: admission.error,
      };
      await save(record);
      await deployed({ error: admission.error });
      return {
        kind: "invalid",
        record,
        quota: {
          name: admission.quota,
          retryAfterSeconds: admission.retryAfterSeconds,
        },
      };
    }
    if (admission.kind === "queued") {
      const record: CiRunRecord = {
        ...recordBase,
        id: null,
        queued: admission.id,
      };
      if (!admission.fresh) return { kind: "queued", record };
      await save(record);
      await readyQueued(catalog, logger, admission.user, admission.id);
      logger.info("ci.run_queued", {
        owner: repo.owner,
        repo: repo.name,
        ref: run.ref,
        queued: admission.id,
      });
      // A place may be free: the queue was not empty when this run
      // came, and its oldest run goes first.
      await drainCiQueue(env, catalog, logger, admission.user);
      return { kind: "queued", record };
    }
    if (admission.kind === "slot") slot = admission.slot;
  }
  // Settles the place with the run ore-ci created, or gives it up; one
  // given up from a start of its own lets the queue go on.
  const settled = async (created?: string) => {
    if (
      (await settle(catalog, logger, slot, created)) &&
      run.queued === undefined &&
      slot !== null
    )
      await drainCiQueue(env, catalog, logger, slot.user);
  };

  try {
    const started = await ciClient(env).start({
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
    await settled(started.created ? started.id : undefined);
    // Gone from ore-ci after all (its records kept for a while only): a
    // new run, which counts.
    if (same !== null && started.created)
      await catalog
        .updateCiActive(same, Date.now(), {
          added: { id: started.id, at: Date.now() },
        })
        .catch(() => undefined);
    await save(record);
    await deployed({ run: started.id });
    logger.info("ci.run_started", {
      owner: repo.owner,
      repo: repo.name,
      run: started.id,
      ref: run.ref,
      created: started.created,
    });
    if (started.created) {
      await announceStarted(env, logger, repo, run.sha, started.id);
      return { kind: "started", record };
    }
    // The commit ran before: answer with the run as it was recorded then.
    const existing = (await catalog.listCiRuns(repo)).find(
      (entry) => entry.id === started.id,
    );
    // A tag on a commit whose run already passed (an RC promoted to the
    // final version) gets its release now: no callback will come.
    if (run.ref.startsWith("refs/tags/")) {
      try {
        const status = (await ciClient(env).statuses([started.id])).get(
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
    await settled();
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

// Whether a run like `run` (a push's or one asked for, with no key) is
// one the repository already recorded: one of the same commit, of the
// same ref kind, whose ref runs the same steps with the default inputs
// (ore-ci's run id, ci/src/run-id.ts, is of these). Answers the user its
// place is charged to, or null.
async function recordedRun(
  catalog: Catalog,
  repo: RepoRecord,
  config: CiConfig,
  run: RunRequest,
  steps: readonly CiStepSpec[],
  resolved: Readonly<Record<string, string>>,
): Promise<string | null> {
  const plain = (trigger: CiRunRecord["trigger"]) =>
    trigger === "push" || trigger === "api";
  if (!plain(run.trigger)) return null;
  const tag = (ref: string) => ref.startsWith("refs/tags/");
  const shape = JSON.stringify(steps);
  const found = (await catalog.listCiRuns(repo)).some(
    (entry) =>
      entry.id !== null &&
      entry.sha === run.sha &&
      plain(entry.trigger) &&
      entry.inputs === undefined &&
      tag(entry.ref) === tag(run.ref) &&
      JSON.stringify(withInputs(stepsFor(config, entry.ref), resolved)) ===
        shape,
  );
  return found ? chargedUser(catalog, repo.owner) : null;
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
  // No ore-ci on this install: a push records no run (not a failed one),
  // cancels nothing and mirrors nowhere, since push mirrors run in CI.
  if (!ciEnabled(env)) return;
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
          {
            sha: event.after,
            ref: event.ref,
            by: event.by,
            trigger: "push",
            ...(event.provenance !== undefined
              ? { provenance: event.provenance }
              : {}),
          },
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
    // The places cancelled runs held come free.
    if ((await cancelSuperseded(env, catalog, logger, repo, heads, before)) > 0)
      await drainCiQueue(
        env,
        catalog,
        logger,
        await chargedUser(catalog, repo.owner),
      );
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

// A run that started is an ore/ci check event (created, in_progress), so
// the event feed and webhooks hear of it as they hear of it finishing
// (src/ci/callback.ts). The run has started either way: a lost event is
// only logged.
async function announceStarted(
  env: Env,
  logger: RequestLogger,
  repo: RepoRecord,
  sha: string,
  run: string,
): Promise<void> {
  const event: CheckEvent = {
    type: "check",
    action: "created",
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    sha,
    check: ORE_CI,
    status: "in_progress",
    run,
    by: "ore-ci",
    at: new Date().toISOString(),
    requestId: logger.requestId,
  };
  try {
    await env.REPO_OBJECT.getByName(repo.artifactsName).enqueuePushEvents([
      event,
    ]);
  } catch (error) {
    logger.error("ci.event_failed", {
      owner: repo.owner,
      repo: repo.name,
      run,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
