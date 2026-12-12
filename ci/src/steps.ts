// The pieces of a pipeline run that need no Workflows runtime: a step's
// runner options and opening the run's secrets. Kept apart from
// pipeline.ts so the unit tests can run them in Node.

import type { RunnerOptions } from "@cloudflare/ci/worker";
import {
  secretKey,
  type CiStartRequest,
  type CiStepSpec,
} from "../../src/ci/contract";
import { open, runSecretsContext } from "../../src/ci/sealed";
import { ATTEMPT_KEY_ENV } from "./attempts";
import {
  LIVE_FILE,
  OUTPUTS_ALLOWANCE_MS,
  OUTPUTS_FILE,
  REPORTS_FILE,
  outputsCommand,
  REPORTS_ALLOWANCE_MS,
  reportsCommand,
  SPOOL_DIR,
  SPOOL_ENV,
} from "./outputs";
import { UPLOADS_ENV, uploadsValue } from "./uploads";

// How long a step's workspace snapshot stays restorable: long enough to
// restart a run the next day, short enough not to pile up in R2.
const SNAPSHOT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
// How long a step waits for a container instance when every one is busy:
// SANDBOX_INSTANCE_TIMEOUT_MS in ci/wrangler.jsonc, which the Sandbox SDK
// reads (its own default is 30 seconds, after which the step fails with
// "There is no container instance that can be provided"). Kept equal to
// that var by ci/test/steps.test.ts.
export const INSTANCE_WAIT_MS = 180_000;
// The Workflow step outlives the command by this much, so a command that
// times out is reported as such instead of the step being cut off, even
// after the longest wait for an instance.
export const STEP_MARGIN_MS = 60_000 + INSTANCE_WAIT_MS;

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

// The command a step runs: its own, in a new shell (so an `exit` inside it
// still reaches the tail), with stdout and stderr together in a file, then
// the tail of that file, then its test reports whatever its outcome, then,
// if it passed, packing its outputs (outputs.ts), then the command's exit
// status. The archives are left in the spool (outputs.ts SPOOL_DIR, named
// by ORE_SPOOL), and the sandbox uploads them once the command has ended
// (uploads.ts).
//
// A matrix step's values are exported first, in the command rather than
// the runner's environment: @cloudflare/ci redacts every value of that
// environment from the logs, and "20" is not a secret. They are checked
// at the boundary to be characters the shell takes literally.
//
// With live output, the spool gets a link to the output file, whose tail
// the sandbox copies every LIVE_SECONDS while the command runs.
//
// ORE_SPOOL and ORE_UPLOADS are moved out of the environment before the
// command runs (the spool stays in an unexported shell variable for ore's
// own lines, which the command's new shell does not inherit), so a
// wrapper the command runs itself (ore's own tests) has no spool.
export function boundedCommand(
  run: string,
  outputs: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
  live = false,
  reports: readonly string[] = [],
  commandSeconds?: number,
): string {
  // The command, as a script run by a new shell: it inherits the exported
  // matrix and input values but none of the wrapper's own variables (the
  // spool). Base64 keeps every character of it literal.
  let binary = "";
  for (const byte of new TextEncoder().encode(`${run}\n`))
    binary += String.fromCharCode(byte);
  const script = btoa(binary);
  return [
    // A directory of the step's own: two steps (or a test of this very
    // wrapper run inside a step) never share its script or output. sh
    // reads a script as it runs, so one overwritten under it runs the
    // other's lines.
    `ore_tmp=$(mktemp -d /tmp/ore-step.XXXXXX) || { echo "ore: the step's temporary directory could not be made"; exit 1; }`,
    // Removed however the shell ends: passed, failed, an outputs refusal
    // or a kill.
    `trap 'rm -rf "$ore_tmp"' EXIT`,
    `trap 'exit 143' TERM`,
    `trap 'exit 130' INT`,
    ...Object.entries(env).map(([name, value]) => `export ${name}='${value}'`),
    `ore_spool="\${${SPOOL_ENV}:-}"; unset ${SPOOL_ENV} ${UPLOADS_ENV}`,
    ...(live
      ? [
          `: > "$ore_tmp/output"`,
          `if [ -n "$ore_spool" ] && mkdir -p "$ore_spool"; then ln -sf "$ore_tmp/output" "$ore_spool/${LIVE_FILE}"; fi`,
        ]
      : []),
    `printf '%s' '${script}' | base64 -d > "$ore_tmp/step.sh"`,
    // With a deadline of its own (a step with reports), the command stops
    // there, its whole process group, so the time after it is the reports'.
    commandSeconds === undefined
      ? `sh "$ore_tmp/step.sh" > "$ore_tmp/output" 2>&1`
      : `timeout -k 10 ${commandSeconds} sh "$ore_tmp/step.sh" > "$ore_tmp/output" 2>&1`,
    `ore_status=$?`,
    // Only what the wrapper packs below is the step's to upload.
    `if [ -n "$ore_spool" ]; then rm -f "$ore_spool/${OUTPUTS_FILE}" "$ore_spool/${REPORTS_FILE}"; fi`,
    ...(commandSeconds === undefined
      ? []
      : [
          `if [ $ore_status -eq 124 ] || [ $ore_status -eq 137 ]; then echo "ore: the command did not finish within ${Math.round(commandSeconds / 60)} minutes" >> "$ore_tmp/output"; fi`,
        ]),
    `tail -c ${STEP_OUTPUT_BYTES} "$ore_tmp/output"`,
    ...(reports.length === 0 ? [] : [reportsCommand(reports)]),
    ...(outputs.length === 0
      ? []
      : [`if [ $ore_status -eq 0 ]; then`, outputsCommand(outputs), `fi`]),
    `exit $ore_status`,
  ].join("\n");
}

// A step's runner: its command, cache and timeout, and the secrets it
// names as environment variables (@cloudflare/ci redacts these values from
// the output previews and failure messages it reports).
// `stepKey` ("<run id>/<step>", attempts.ts attemptKey) names where the
// step's records and uploads go. A step with outputs, test reports or
// live output gets ORE_UPLOADS, which tells the sandbox what to upload
// (uploads.ts), and ORE_SPOOL, where the wrapper leaves it. A step that
// names secrets has no live output: @cloudflare/ci redacts them only from
// what it reports at the end, and the live tail is the command's own
// output. Nor does one with source-control credentials (ARTIFACTS_TOKEN).
export function runnerOptions(
  spec: CiStepSpec,
  secrets: Readonly<Record<string, string>> = {},
  stepKey?: string,
): RunnerOptions {
  const outputs = spec.outputs ?? [];
  const reports = spec.reports ?? [];
  const timeoutMs =
    spec.timeoutMinutes * 60_000 +
    (outputs.length > 0 ? OUTPUTS_ALLOWANCE_MS : 0) +
    (reports.length > 0 ? REPORTS_ALLOWANCE_MS : 0);
  const env: Record<string, string> = { PATH: STEP_PATH };
  const live =
    stepKey !== undefined &&
    (spec.secrets ?? []).length === 0 &&
    spec.sourceControl !== true;
  const uploads = uploadsValue(stepKey, {
    outputs: outputs.length > 0,
    reports: reports.length > 0,
    live,
  });
  if (outputs.length > 0 && uploads === null)
    throw new Error(`step ${spec.name}: no place for its outputs`);
  if (reports.length > 0 && uploads === null)
    throw new Error(`step ${spec.name}: no place for its test reports`);
  if (uploads !== null) {
    env[UPLOADS_ENV] = uploads;
    env[SPOOL_ENV] = SPOOL_DIR;
  }
  // Records of how its attempts ended (attempts.ts), only for a step
  // without outputs, reports, secrets or source-control credentials.
  if (
    stepKey !== undefined &&
    outputs.length === 0 &&
    reports.length === 0 &&
    (spec.secrets ?? []).length === 0 &&
    spec.sourceControl !== true
  )
    env[ATTEMPT_KEY_ENV] = stepKey;
  for (const name of spec.secrets ?? []) {
    const value = secrets[secretKey(spec.environment, name)];
    if (value === undefined)
      throw new Error(`step ${spec.name}: secret ${name} was not sent`);
    env[name] = value;
  }
  return {
    name: spec.name,
    command: boundedCommand(
      spec.run,
      outputs,
      spec.env,
      live && uploads !== null,
      reports,
      reports.length > 0 ? spec.timeoutMinutes * 60 : undefined,
    ),
    ...(spec.sourceControl === true ? { sourceControlCredentials: true } : {}),
    env,
    ...(spec.cache !== undefined ? { cache: { inputs: [...spec.cache] } } : {}),
    config: {
      // Two retries: the Sandbox layer occasionally hangs on its own (a
      // workspace restore that never returns, a process stream cut off),
      // and Workflows loses attempts (attempts.ts), twice in one step on
      // 2026-12-11; neither should fail a run. A step that keeps records
      // replays a command that ran to the end instead of running it
      // again, so its command runs once however it ended; any other
      // step's command may run three times. Steps must be safe to
      // repeat; ore's own are.
      retries: { limit: 2, delay: 15_000, backoff: "constant" },
      timeout: timeoutMs + STEP_MARGIN_MS,
      commandTimeoutMs: timeoutMs,
      snapshotRetentionSeconds: SNAPSHOT_RETENTION_SECONDS,
    },
  };
}
