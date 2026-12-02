// The one pipeline ore-ci runs: the steps of the repository's
// .ore/ci.json, as ore validated and sent them, run in order. Each step
// restores the workspace the previous one left (so `npm ci` once serves
// every later step) unless its cache inputs hit, in which case
// @cloudflare/ci reuses an earlier snapshot and skips the command.
//
// Steps are not retried: a command that exits non-zero has failed, and
// re-running it would only repeat the failure at the cost of another
// container. A run can be restarted whole through ore's API.

import { CIWorkflow, cloudflareArtifacts } from "@cloudflare/ci";
import type {
  CiContext,
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
} from "@cloudflare/ci";
import type { CiBindings, RunnerOptions } from "@cloudflare/ci/worker";
import type { SourceControlAdapter } from "@cloudflare/ci/worker/source-control";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { CiStepSpec } from "../../src/ci/contract";
import { recordStepEnd, recordStepStart } from "./records";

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
}

export type OreParams = CiParams<CloudflareArtifacts> & {
  readonly ore: OreRun;
};

// How long a step's workspace snapshot stays restorable: long enough to
// restart a run the next day, short enough not to pile up in R2.
const SNAPSHOT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
// The Workflow step outlives the command by this much, so a command that
// times out is reported as such instead of the step being cut off.
const STEP_MARGIN_MS = 60_000;

export class OreCI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  static override getProvider(): SourceControlAdapter {
    return recordingArtifacts();
  }

  protected async pipeline(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext,
  ): Promise<void> {
    const { steps } = (event.payload as OreParams).ore;
    let previous: CiRunnerResult | undefined;
    for (const spec of steps) {
      const options = runnerOptions(spec);
      previous =
        previous === undefined
          ? await ci.runner(options)
          : await previous.runner(options);
    }
  }
}

export function runnerOptions(spec: CiStepSpec): RunnerOptions {
  const timeoutMs = spec.timeoutMinutes * 60_000;
  return {
    name: spec.name,
    command: spec.run,
    ...(spec.cache !== undefined ? { cache: { inputs: [...spec.cache] } } : {}),
    config: {
      retries: { limit: 0, delay: 1_000 },
      timeout: timeoutMs + STEP_MARGIN_MS,
      commandTimeoutMs: timeoutMs,
      snapshotRetentionSeconds: SNAPSHOT_RETENTION_SECONDS,
    },
  };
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
