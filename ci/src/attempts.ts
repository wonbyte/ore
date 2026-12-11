// What a step's attempt did, kept so that a retry of the step does not run
// its command again when an earlier attempt already ran it to the end.
//
// Why: Workflows sometimes loses a step's attempt while the attempt is
// still running or after it has finished (the engine's connection to the
// Worker resets: "Attempt failed due to internal workflows error", with
// "Durable Object reset because its code was updated" in ore-ci's log).
// The step is then retried, and @cloudflare/ci runs the command again
// from the start, though its container may have finished it: ore's own
// test shards ran 15 to 20 minutes twice over, and a run failed when the
// retry was lost too.
//
// So the sandbox (sandbox.ts) records, under the run in the bucket, how an
// attempt's command ended: its exit code, the tail of its output and, for
// a pass, the workspace snapshot it made. A later attempt of the same step
// in the same run finds the record and, instead of the command, replays
// it: prints the same output and exits with the same code, and a pass
// hands back the same snapshot. Retries thus repeat only what Workflows
// lost, not what a command did; a command that fails fails once.
//
// Only a step without outputs, test reports, secrets or source-control
// credentials keeps records: outputs and reports are uploaded by the
// command itself and pinned to the attempt that ran it, and a step with
// credentials may print them, which @cloudflare/ci redacts only from what
// it reports, not from the file a record is made from.
//
// Kept apart from sandbox.ts, which imports Workers-only modules, so tests
// can read it.

// The environment variable naming a step's attempts: "<run id>/<step>".
export const ATTEMPT_KEY_ENV = "ORE_ATTEMPT_KEY";

// The most output a record keeps per stream, in bytes: the step's own
// wrapper prints at most STEP_OUTPUT_BYTES (steps.ts) of the command's.
export const MAX_ATTEMPT_OUTPUT_BYTES = 300_000;

export interface AttemptSnapshot {
  readonly id: string;
  readonly dir: string;
  readonly localBucket?: boolean;
}

export interface AttemptRecord {
  // When the attempt ended, to tell it from attempts before a restart.
  readonly at: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  // A passed attempt's workspace snapshot.
  readonly snapshot?: AttemptSnapshot;
  // Carried over from before a re-run of only the failed steps
  // (records.ts carryPasses): the pass is replayed in the re-run.
  readonly carried?: true;
}

// A run id and a step name as ore-ci makes them; anything else is not a
// key this module wrote.
const KEY = /^[A-Za-z0-9-]{1,200}\/[A-Za-z0-9._-]{1,200}$/;

export function attemptKey(runId: string, step: string): string | null {
  const key = `${runId}/${step}`;
  return KEY.test(key) ? key : null;
}

export function parseAttemptKey(
  value: string | undefined,
): { runId: string; step: string } | null {
  if (value === undefined || !KEY.test(value)) return null;
  const slash = value.indexOf("/");
  return { runId: value.slice(0, slash), step: value.slice(slash + 1) };
}

export const attemptRecordKey = (runId: string, step: string) =>
  `runs/${runId}/attempts/${step}`;

function tail(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_ATTEMPT_OUTPUT_BYTES) return text;
  return new TextDecoder().decode(
    bytes.slice(bytes.length - MAX_ATTEMPT_OUTPUT_BYTES),
  );
}

export function encodeAttempt(record: AttemptRecord): string {
  return JSON.stringify({
    ...record,
    stdout: tail(record.stdout),
    stderr: tail(record.stderr),
  });
}

// A record, or null for anything that is not one or that an attempt
// before the run's latest restart (an ISO time, "" for none) wrote.
export function decodeAttempt(
  text: string,
  restartedAt: string,
): AttemptRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const { at, exitCode, stdout, stderr, snapshot, carried } = record;
  if (
    typeof at !== "string" ||
    !Number.isInteger(exitCode) ||
    typeof stdout !== "string" ||
    typeof stderr !== "string" ||
    (carried !== undefined && carried !== true)
  )
    return null;
  if (restartedAt !== "" && at < restartedAt) return null;
  if ((exitCode as number) < 0 || (exitCode as number) > 255) return null;
  let kept: AttemptSnapshot | undefined;
  if (snapshot !== undefined) {
    if (typeof snapshot !== "object" || snapshot === null) return null;
    const { id, dir, localBucket } = snapshot as Record<string, unknown>;
    if (typeof id !== "string" || typeof dir !== "string") return null;
    if (localBucket !== undefined && typeof localBucket !== "boolean")
      return null;
    kept = {
      id,
      dir,
      ...(localBucket === undefined ? {} : { localBucket }),
    };
  }
  // A pass without its snapshot cannot be replayed: the next step starts
  // from it.
  if (exitCode === 0 && kept === undefined) return null;
  return {
    at,
    exitCode: exitCode as number,
    stdout,
    stderr,
    ...(kept === undefined ? {} : { snapshot: kept }),
    ...(carried === true ? { carried: true as const } : {}),
  };
}

// The line a replay adds to the output, so its reader knows the command
// did not run again.
export const REPLAY_NOTE =
  "ore: an earlier attempt of this step ran its command to the end and Workflows lost the attempt; this is that attempt's result, not a second run";

function shellLiteral(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text))
    binary += String.fromCharCode(byte);
  return `'${btoa(binary)}'`;
}

// The shell line @cloudflare/ci starts a step's process with:
// "(<command>) > <stdout file> 2> <stderr file>". Its two files, or null
// if the line is not of that form (another version of @cloudflare/ci),
// in which case nothing is replayed.
export function processFiles(
  line: string,
): { stdout: string; stderr: string } | null {
  const match = /\) > (\/[A-Za-z0-9._/-]+) 2> (\/[A-Za-z0-9._/-]+)$/.exec(line);
  if (match === null || !line.startsWith("(")) return null;
  return { stdout: match[1] as string, stderr: match[2] as string };
}

// The line a replay adds instead when the record was carried over into a
// re-run of only the failed steps.
export const CARRIED_NOTE =
  "ore: this step passed before the run was re-run for its failed steps; this is that pass's result, not a second run";

// The line that replays a record in place of the command, writing the
// same two files the command would have.
export function replayLine(
  record: AttemptRecord,
  files: { stdout: string; stderr: string },
): string {
  const note = record.carried === true ? CARRIED_NOTE : REPLAY_NOTE;
  const stdout = `${record.stdout}${record.stdout === "" || record.stdout.endsWith("\n") ? "" : "\n"}${note}\n`;
  return [
    `(printf '%s' ${shellLiteral(stdout)} | base64 -d`,
    `printf '%s' ${shellLiteral(record.stderr)} | base64 -d >&2`,
    `exit ${record.exitCode}) > ${files.stdout} 2> ${files.stderr}`,
  ].join("; ");
}
