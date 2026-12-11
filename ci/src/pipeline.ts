// The one pipeline ore-ci runs: the steps of the repository's
// .ore/ci.json, as ore validated and sent them, run in order. Each step
// restores the workspace the previous one left (so `npm ci` once serves
// every later step) unless its cache inputs hit, in which case
// @cloudflare/ci reuses an earlier snapshot and skips the command.
//
// A step is retried twice (runnerOptions in steps.ts): the Sandbox layer
// occasionally hangs on its own and Workflows loses attempts, and neither
// should fail a run. A retry replays a command an earlier attempt ran to
// the end (attempts.ts) rather than running it again. A run can also be
// restarted whole through ore's API.

import { CIWorkflow, cloudflareArtifacts } from "@cloudflare/ci";
import type {
  CiContext,
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
} from "@cloudflare/ci";
import type { CiBindings } from "@cloudflare/ci/worker";
import { attemptKey } from "./attempts";
import type { SourceControlAdapter } from "@cloudflare/ci/worker/source-control";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type {
  CiRunFinished,
  CiStartRequest,
  CiStepSpec,
} from "../../src/ci/contract";
import {
  failureText,
  markResult,
  recordStepEnd,
  recordStepStart,
} from "./records";
import { planSteps } from "../../src/ci/plan";
import {
  liveUrl,
  OUTPUTS_ALLOWANCE_MS,
  outputsUrl,
  REPORTS_ALLOWANCE_MS,
  reportsUrl,
} from "./outputs";
import { openSecrets, runnerOptions, STEP_MARGIN_MS } from "./steps";

// @cloudflare/ci's runtime contract plus this Worker's own bindings. Its
// CF_TOKEN is read only by steps that ask for Cloudflare credentials,
// which ore-ci never does, so it is not configured.
export type Bindings = CiBindings & Env;

// ore's additions to the run parameters: who asked, and the steps.
export interface OreRun {
  readonly owner: string;
  readonly name: string;
  readonly by: string;
  readonly steps: readonly CiStepSpec[];
  // Sealed by ore; opened here, never stored opened.
  readonly secrets?: CiStartRequest["secrets"];
}

export type OreParams = CiParams<CloudflareArtifacts> & {
  readonly ore: OreRun;
};

export class OreCI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  static override getProvider(): SourceControlAdapter {
    return recordingArtifacts();
  }

  protected async pipeline(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    step: WorkflowStep,
    ci: CiContext,
  ): Promise<void> {
    const payload = event.payload as OreParams;
    let failure: unknown;
    let reason: string | undefined;
    try {
      await this.#run(event, ci);
    } catch (error) {
      failure = error;
      const message = error instanceof Error ? error.message : String(error);
      reason = message === "" ? undefined : message;
    }
    // Logged with the run, so a failure outside any step (the Workflow cut
    // short, a step that never started) has a reason somewhere other than
    // the instance's own record. In a step of its own, so a replay does not
    // log it again; a log that cannot be written never fails the run.
    if (failure !== undefined) {
      const message = reason === undefined ? "" : failureText(reason);
      await step
        .do("log failure", async () => {
          console.error(
            JSON.stringify({
              level: "error",
              event: "ci.run_failed",
              run: event.instanceId,
              message,
            }),
          );
        })
        .catch(() => {});
    }
    const result: CiRunFinished = {
      id: event.instanceId,
      artifactsName: payload.repo,
      owner: payload.ore.owner,
      name: payload.ore.name,
      sha: payload.sha,
      status: failure === undefined ? "passed" : "failed",
    };
    // Once, durably: a replay does not report twice. First the result goes
    // in the run's records, so ore-ci answers it as the run's status while
    // the Workflow is still finishing (ore asks the moment it hears);
    // then ore is told, with retries. A report that still fails is logged
    // and never fails the run: ore's sweep notices the run anyway.
    try {
      await step.do(
        "report to ore",
        { retries: { limit: 2, delay: 5_000, backoff: "constant" } },
        async () => {
          await markResult(this.env.BACKUP_BUCKET, result.id, {
            status: result.status,
            ...(reason === undefined ? {} : { error: reason }),
          });
          return report(this.env, result);
        },
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "ci.report_failed",
          run: result.id,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    if (failure !== undefined) throw failure;
  }

  async #run(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    ci: CiContext,
  ): Promise<void> {
    const payload = event.payload as OreParams;
    const { steps } = payload.ore;
    // Opened outside any Workflow step, so the values are never part of a
    // step's persisted output; this runs again on every replay instead.
    const secrets = await openSecrets(this.env.CI_SECRETS_KEY, {
      repo: payload.repo,
      sha: payload.sha,
      ref: payload.ref,
      ...(payload.ore.secrets !== undefined
        ? { secrets: payload.ore.secrets }
        : {}),
    });
    const plan = planSteps(steps);
    if (!plan.ok) throw new Error(plan.error);
    // Each step starts once the steps it waits for have finished, from the
    // workspace of the first of them (or a clean checkout). Steps whose
    // dependencies are done run at the same time.
    const results: Promise<CiRunnerResult>[] = [];
    plan.plans.forEach((stepPlan, position) => {
      const spec = steps[position] as CiStepSpec;
      results[position] = (async () => {
        const waited = await Promise.all(
          stepPlan.waitFor.map(
            (index) => results[index] as Promise<CiRunnerResult>,
          ),
        );
        // Made afresh on each replay, like the secrets: a URL is never
        // part of a step's persisted output. It outlives the step and its
        // one retry.
        const expires =
          Math.ceil(
            (2 *
              (spec.timeoutMinutes * 60_000 +
                OUTPUTS_ALLOWANCE_MS +
                REPORTS_ALLOWANCE_MS +
                STEP_MARGIN_MS)) /
              1000,
          ) +
          15 * 60;
        const url =
          spec.outputs === undefined
            ? undefined
            : await outputsUrl(this.env, event.instanceId, spec.name, expires);
        const live =
          spec.secrets === undefined && spec.sourceControl !== true
            ? await liveUrl(this.env, event.instanceId, spec.name, expires)
            : undefined;
        const reports =
          spec.reports === undefined
            ? undefined
            : await reportsUrl(this.env, event.instanceId, spec.name, expires);
        const options = runnerOptions(
          spec,
          secrets,
          url,
          live,
          reports,
          attemptKey(event.instanceId, spec.name) ?? undefined,
        );
        if (stepPlan.workspaceFrom === null) return ci.runner(options);
        const parent = waited[stepPlan.waitFor.indexOf(stepPlan.workspaceFrom)];
        return (parent as CiRunnerResult).runner(options);
      })();
    });
    await Promise.all(results);
  }
}

// The Artifacts provider, with each step's start and outcome written to
// the run's records. A failure to write a record is logged and never fails
// the step: the records are a view, the Workflow is the truth.
function recordingArtifacts(): SourceControlAdapter<CloudflareArtifacts> {
  const base = cloudflareArtifacts();
  return {
    ...base,
    create(env) {
      const provider = base.create(env);
      const bucket = env.BACKUP_BUCKET;
      provider.startStepNotification = async ({ instanceId, label }) => {
        const safely = async (write: () => Promise<void>) => {
          try {
            await write();
          } catch (error) {
            console.error(
              JSON.stringify({
                level: "error",
                event: "ci.record_failed",
                run: instanceId,
                step: label,
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        };
        await safely(() => recordStepStart(bucket, instanceId, label));
        return {
          succeed: (outcome) =>
            safely(() =>
              recordStepEnd(bucket, instanceId, label, "passed", outcome),
            ),
          fail: (outcome) =>
            safely(() =>
              recordStepEnd(bucket, instanceId, label, "failed", outcome),
            ),
        };
      };
      return provider;
    },
  };
}

// Tells ore a run ended; throws when ore cannot be reached, so the step
// retries.
async function report(env: Bindings, run: CiRunFinished): Promise<boolean> {
  // ore's CiCallback (src/ci/callback.ts); generated types know only
  // that the binding names an entrypoint.
  const ore = env.ORE as unknown as {
    runFinished(run: CiRunFinished): Promise<boolean>;
  };
  return ore.runFinished(run);
}
