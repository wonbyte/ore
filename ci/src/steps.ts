// The pieces of a pipeline run that need no Workflows runtime: a step's
// runner options and opening the run's secrets. Kept apart from
// pipeline.ts so the unit tests can run them in Node.

import type { RunnerOptions } from "@cloudflare/ci/worker";
import type { CiStartRequest, CiStepSpec } from "../../src/ci/contract";
import { open, runSecretsContext } from "../../src/ci/sealed";

// How long a step's workspace snapshot stays restorable: long enough to
// restart a run the next day, short enough not to pile up in R2.
const SNAPSHOT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
// The Workflow step outlives the command by this much, so a command that
// times out is reported as such instead of the step being cut off.
const STEP_MARGIN_MS = 60_000;

export interface SealedRunSecrets {
  readonly repo: string;
  readonly sha: string;
  readonly ref: string;
  readonly secrets?: CiStartRequest["secrets"];
}

export async function openSecrets(
  master: string,
  run: SealedRunSecrets,
): Promise<Record<string, string>> {
  if (run.secrets === undefined) return {};
  return JSON.parse(
    await open(
      master,
      "run",
      run.secrets,
      runSecretsContext(run.repo, run.sha, run.ref),
    ),
  ) as Record<string, string>;
}

// The PATH step commands run with: the base image's PATH (from its image
// config) with the Node.js 26 that ci/Dockerfile installs first. Set per
// step so the Sandbox's own processes keep the base image's Node.js.
// @cloudflare/ci redacts every value of a step's environment from the log
// previews it reports, so a step that prints its whole PATH sees it
// redacted there.
export const STEP_PATH =
  "/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

// A step's runner: its command, cache and timeout, and the secrets it
// names as environment variables (@cloudflare/ci redacts these values from
// the output previews and failure messages it reports).
export function runnerOptions(
  spec: CiStepSpec,
  secrets: Readonly<Record<string, string>> = {},
): RunnerOptions {
  const timeoutMs = spec.timeoutMinutes * 60_000;
  const env: Record<string, string> = { PATH: STEP_PATH };
  for (const name of spec.secrets ?? []) {
    const value = secrets[name];
    if (value === undefined)
      throw new Error(`step ${spec.name}: secret ${name} was not sent`);
    env[name] = value;
  }
  return {
    name: spec.name,
    command: spec.run,
    env,
    ...(spec.cache !== undefined ? { cache: { inputs: [...spec.cache] } } : {}),
    config: {
      retries: { limit: 0, delay: 1_000 },
      timeout: timeoutMs + STEP_MARGIN_MS,
      commandTimeoutMs: timeoutMs,
      snapshotRetentionSeconds: SNAPSHOT_RETENTION_SECONDS,
    },
  };
}
