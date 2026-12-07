// The pieces of a pipeline run that need no Workflows runtime: a step's
// runner options and opening the run's secrets. Kept apart from
// pipeline.ts so the unit tests can run them in Node.

import type { RunnerOptions } from "@cloudflare/ci/worker";
import type { CiStartRequest, CiStepSpec } from "../../src/ci/contract";
import { open, runSecretsContext } from "../../src/ci/sealed";
import { OUTPUTS_ALLOWANCE_MS, outputsCommand } from "./outputs";

// How long a step's workspace snapshot stays restorable: long enough to
// restart a run the next day, short enough not to pile up in R2.
const SNAPSHOT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
// The Workflow step outlives the command by this much, so a command that
// times out is reported as such instead of the step being cut off.
export const STEP_MARGIN_MS = 60_000;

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

// The most output a step returns, in bytes. @cloudflare/ci hands a step's
// logs back as a string up to 300,000 bytes per stream and as a stream
// beyond that, and Workflows cannot store a stream as a step's result: the
// step then fails after its command succeeded ("WritableStream RPC stub was
// disposed without calling close()"), as ore's own test suite did. Each
// command's output therefore goes to a file, and only its tail is printed.
export const STEP_OUTPUT_BYTES = 250_000;

// The command a step runs: its own, in a subshell (so an `exit` inside it
// still reaches the tail), with stdout and stderr together in a file, then
// the tail of that file, then, if it passed, keeping its outputs
// (outputs.ts), then the command's exit status.
//
// A matrix step's values are exported first, in the command rather than
// the runner's environment: @cloudflare/ci redacts every value of that
// environment from the logs, and "20" is not a secret. They are checked
// at the boundary to be characters the shell takes literally.
export function boundedCommand(
  run: string,
  outputs: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): string {
  return [
    ...Object.entries(env).map(([name, value]) => `export ${name}='${value}'`),
    `( ${run}`,
    `) > /tmp/ore-step-output 2>&1`,
    `ore_status=$?`,
    `tail -c ${STEP_OUTPUT_BYTES} /tmp/ore-step-output`,
    ...(outputs.length === 0
      ? []
      : [`if [ $ore_status -eq 0 ]; then`, outputsCommand(outputs), `fi`]),
    `exit $ore_status`,
  ].join("\n");
}

// A step's runner: its command, cache and timeout, and the secrets it
// names as environment variables (@cloudflare/ci redacts these values from
// the output previews and failure messages it reports).
// A step with outputs also gets ORE_OUTPUTS_URL, where they go.
export function runnerOptions(
  spec: CiStepSpec,
  secrets: Readonly<Record<string, string>> = {},
  outputsUrl?: string,
): RunnerOptions {
  const outputs = spec.outputs ?? [];
  const timeoutMs =
    spec.timeoutMinutes * 60_000 +
    (outputs.length > 0 ? OUTPUTS_ALLOWANCE_MS : 0);
  const env: Record<string, string> = { PATH: STEP_PATH };
  if (outputs.length > 0) {
    if (outputsUrl === undefined)
      throw new Error(`step ${spec.name}: no place for its outputs`);
    env["ORE_OUTPUTS_URL"] = outputsUrl;
  }
  for (const name of spec.secrets ?? []) {
    const value = secrets[name];
    if (value === undefined)
      throw new Error(`step ${spec.name}: secret ${name} was not sent`);
    env[name] = value;
  }
  return {
    name: spec.name,
    command: boundedCommand(spec.run, outputs, spec.env),
    ...(spec.sourceControl === true ? { sourceControlCredentials: true } : {}),
    env,
    ...(spec.cache !== undefined ? { cache: { inputs: [...spec.cache] } } : {}),
    config: {
      // One retry: the Sandbox layer occasionally hangs on its own (a
      // workspace restore that never returns, a process stream cut off),
      // and a single hang should not fail a run. A command that really
      // fails runs twice before the run fails. Steps must be safe to
      // repeat; ore's own are.
      retries: { limit: 1, delay: 15_000, backoff: "constant" },
      timeout: timeoutMs + STEP_MARGIN_MS,
      commandTimeoutMs: timeoutMs,
      snapshotRetentionSeconds: SNAPSHOT_RETENTION_SECONDS,
    },
  };
}
