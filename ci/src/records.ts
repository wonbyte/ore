// Step records: what each step of a run did, kept in the R2 bucket that
// also holds the Sandbox workspace snapshots. @cloudflare/ci reports every
// step's start and outcome through the source-control provider's
// notification hook; ore-ci writes one small JSON object per step and one
// text object with the tail of its output, under runs/<run id>/.
//
// The Workflow instance knows whether a run passed; these records add
// which step failed, how long each took and what it printed.

import {
  MAX_CI_OUTPUT_BYTES,
  MAX_CI_REPORT_BYTES,
  type CiStepRecord,
  type CiStepStatus,
} from "../../src/ci/contract";
import { attemptRecordKey, decodeAttempt, encodeAttempt } from "./attempts";
import {
  liveKey,
  outputKey,
  outputPinKey,
  reportKey,
  reportPinKey,
} from "./outputs";

// The slice of R2Bucket this module uses, so tests can pass a fake.
export interface RecordBucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<{
    text(): Promise<string>;
    readonly body: ReadableStream;
    readonly size: number;
    readonly etag: string;
  } | null>;
  head(
    key: string,
  ): Promise<{ size: number; uploaded: Date; etag: string } | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string[]): Promise<void>;
}

// What @cloudflare/ci hands a provider when a step ends. Its logs are the
// tails it keeps for previews (about 28 KB per stream), already redacted.
export interface StepOutcome {
  readonly cacheHit: boolean;
  readonly durationMs: number;
  readonly logs: { readonly stdout: string; readonly stderr: string };
  readonly error?: string;
}

// The longest failure message kept in a record; the full tail is in the log.
const MAX_ERROR_CHARS = 2_000;

const stepKey = (runId: string, step: string) => `runs/${runId}/steps/${step}`;
const logKey = (runId: string, step: string) => `runs/${runId}/logs/${step}`;
const restartedKey = (runId: string) => `runs/${runId}/restarted-at`;
const resultKey = (runId: string) => `runs/${runId}/result`;

// The largest live object served: the sandbox copies LIVE_BYTES
// (uploads.ts); anything much larger is not one it wrote.
const MAX_LIVE_BYTES = 128 * 1024;

export interface RunResult {
  readonly status: "passed" | "failed";
  // Why it failed: the error that ended the pipeline.
  readonly error?: string;
}

// The run's result as the pipeline reported it, written just before it
// tells ore. Until Workflows marks the instance done, this is its status;
// a failure keeps its reason, so it can be read even when the instance
// never records one (the Workflow was cut short while reporting).
export async function markResult(
  bucket: RecordBucket,
  runId: string,
  result: RunResult,
  at = new Date(),
): Promise<void> {
  await bucket.put(
    resultKey(runId),
    JSON.stringify({
      status: result.status,
      ...(result.error === undefined || result.error === ""
        ? {}
        : { error: failureText(result.error) }),
      at: at.toISOString(),
    }),
  );
}

// The current attempt's reported result, if it has one.
export async function readResult(
  bucket: RecordBucket,
  runId: string,
): Promise<RunResult | null> {
  const [object, since] = await Promise.all([
    bucket.get(resultKey(runId)),
    restartedAt(bucket, runId),
  ]);
  if (object === null) return null;
  const { status, error, at } = JSON.parse(await object.text()) as {
    status: "passed" | "failed";
    error?: string;
    at: string;
  };
  if (at < since) return null;
  return error === undefined ? { status } : { status, error };
}

// A failure as it is kept and logged: signatures cut, at most
// MAX_ERROR_CHARS.
export function failureText(error: string): string {
  return redactSignatures(error).slice(0, MAX_ERROR_CHARS);
}

// What a step printed may include presigned URLs: steps no longer get any
// (uploads.ts), but a command may print one of its own, and runs from
// before kept theirs. Their signatures are cut before anyone reads them.
export function redactSignatures(text: string): string {
  return text.replace(
    /X-Amz-(Signature|Credential)=[^&\s"']+/g,
    "X-Amz-$1=[REDACTED]",
  );
}

// When a run is restarted, records from earlier attempts stay in the
// bucket (the lifecycle rule removes them) and are hidden: only steps that
// started at or after the latest restart belong to the current attempt.
// Nothing is deleted, so a restart that fails loses no records.
export async function markRestart(
  bucket: RecordBucket,
  runId: string,
  at: Date,
): Promise<void> {
  await bucket.put(restartedKey(runId), at.toISOString());
}

// How old a pass may be and still be carried into a re-run of only the
// failed steps: its workspace snapshot must still be there to restore
// (steps.ts keeps snapshots seven days).
export const MAX_CARRY_AGE_MS = 6 * 24 * 60 * 60 * 1000;

// Before a re-run of only the failed steps (a restart that `at` marks):
// each passed step of the current attempt whose pass was recorded
// (attempts.ts) is stamped with the restart's time, so the re-run replays
// that pass, with its snapshot, instead of running its command again.
// Steps that keep no records (outputs, reports, secrets, source-control
// credentials) and passes older than MAX_CARRY_AGE_MS run again. Returns
// the names of the steps carried.
export async function carryPasses(
  bucket: RecordBucket,
  runId: string,
  at: Date,
): Promise<string[]> {
  const [steps, since] = await Promise.all([
    listSteps(bucket, runId),
    restartedAt(bucket, runId),
  ]);
  const oldest = new Date(at.getTime() - MAX_CARRY_AGE_MS).toISOString();
  const carried = await Promise.all(
    steps
      .filter((step) => step.status === "passed")
      .map(async (step) => {
        const object = await bucket.get(attemptRecordKey(runId, step.name));
        if (object === null) return null;
        const record = decodeAttempt(await object.text(), since);
        if (
          record === null ||
          record.exitCode !== 0 ||
          record.snapshot === undefined ||
          record.at < oldest
        )
          return null;
        await bucket.put(
          attemptRecordKey(runId, step.name),
          encodeAttempt({ ...record, at: at.toISOString(), carried: true }),
        );
        return step.name;
      }),
  );
  return carried.filter((name): name is string => name !== null);
}

export async function restartedAt(
  bucket: RecordBucket,
  runId: string,
): Promise<string> {
  const object = await bucket.get(restartedKey(runId));
  return object === null ? "" : (await object.text()).trim();
}

export async function recordStepStart(
  bucket: RecordBucket,
  runId: string,
  step: string,
  now = new Date(),
): Promise<void> {
  const record: CiStepRecord = {
    name: step,
    status: "running",
    startedAt: now.toISOString(),
  };
  await bucket.put(stepKey(runId, step), JSON.stringify(record));
}

export async function recordStepEnd(
  bucket: RecordBucket,
  runId: string,
  step: string,
  status: Exclude<CiStepStatus, "running">,
  outcome: StepOutcome,
  now = new Date(),
): Promise<void> {
  const record: CiStepRecord = {
    name: step,
    status,
    startedAt: new Date(now.getTime() - outcome.durationMs).toISOString(),
    durationMs: outcome.durationMs,
    cacheHit: outcome.cacheHit,
    ...(outcome.error !== undefined
      ? { error: outcome.error.slice(0, MAX_ERROR_CHARS) }
      : {}),
  };
  const log = `=== stdout ===\n${outcome.logs.stdout}\n=== stderr ===\n${outcome.logs.stderr}\n`;
  // The outputs this pass uploaded, pinned by etag: whatever is written to
  // the key afterwards (by an attempt Workflows lost, whose sandbox may
  // still be finishing) is not served.
  // Written before the record says "passed", so no reader sees a passed
  // step without its pin.
  const [outputHead, reportHead] = await Promise.all([
    bucket.head(outputKey(runId, step)),
    bucket.head(reportKey(runId, step)),
  ]);
  // No larger than the step may pack (uploads.ts refuses more; checked
  // again here).
  if (
    status === "passed" &&
    outputHead !== null &&
    outputHead.uploaded.toISOString() >= record.startedAt &&
    outputHead.size <= MAX_CI_OUTPUT_BYTES
  )
    await bucket.put(
      outputPinKey(runId, step),
      JSON.stringify({ etag: outputHead.etag, startedAt: record.startedAt }),
    );
  // Test reports, likewise pinned, whatever the outcome, if no larger
  // than the runner packs.
  if (
    reportHead !== null &&
    reportHead.uploaded.toISOString() >= record.startedAt &&
    reportHead.size <= MAX_CI_REPORT_BYTES
  )
    await bucket.put(
      reportPinKey(runId, step),
      JSON.stringify({ etag: reportHead.etag, startedAt: record.startedAt }),
    );
  await Promise.all([
    bucket.put(logKey(runId, step), log),
    bucket.put(stepKey(runId, step), JSON.stringify(record)),
  ]);
  // The sandbox refuses an archive over its limit (uploads.ts); anything
  // past the limits found here anyway (written when steps uploaded
  // through presigned URLs, which R2 cannot bound) is removed now rather
  // than kept, at the operator's cost, until the bucket's lifecycle rule.
  // So is the live tail, which nothing serves once the step has ended.
  const oversized = [liveKey(runId, step)];
  if (outputHead !== null && outputHead.size > MAX_CI_OUTPUT_BYTES)
    oversized.push(outputKey(runId, step));
  if (reportHead !== null && reportHead.size > MAX_CI_REPORT_BYTES)
    oversized.push(reportKey(runId, step));
  await bucket.delete(oversized);
}

// The current attempt's step records, in the order the steps started.
export async function listSteps(
  bucket: RecordBucket,
  runId: string,
): Promise<CiStepRecord[]> {
  const [keys, since] = await Promise.all([
    listKeys(bucket, `runs/${runId}/steps/`),
    restartedAt(bucket, runId),
  ]);
  const records = await Promise.all(
    keys.map(async (key) => {
      const object = await bucket.get(key);
      return object === null
        ? null
        : (JSON.parse(await object.text()) as CiStepRecord);
    }),
  );
  return records
    .filter(
      (record): record is CiStepRecord =>
        record !== null && record.startedAt >= since,
    )
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

// The current attempt's step records, each passed step with the outputs
// it kept: an outputs object counts only if this attempt's pass of the
// step pinned it (an earlier attempt's stays until replaced, and a later
// write through a leaked URL does not match the pin).
export async function listStepsWithOutputs(
  bucket: RecordBucket,
  runId: string,
): Promise<CiStepRecord[]> {
  const steps = await listSteps(bucket, runId);
  return Promise.all(
    steps.map(async (step) => {
      if (step.status === "running")
        return (await liveFresh(bucket, runId, step))
          ? { ...step, live: true }
          : step;
      const [output, report] = await Promise.all([
        currentOutput(bucket, runId, step),
        currentReport(bucket, runId, step),
      ]);
      return {
        ...step,
        ...(output === null ? {} : { output: { bytes: output } }),
        ...(report === null ? {} : { report: { bytes: report } }),
      };
    }),
  );
}

// Whether a running step has output so far from this run of it, of a
// size the loop writes.
async function liveFresh(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<boolean> {
  const head = await bucket.head(liveKey(runId, step.name));
  return (
    head !== null &&
    head.uploaded.toISOString() >= step.startedAt &&
    head.size <= MAX_LIVE_BYTES
  );
}

async function pinnedEtag(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<string | null> {
  if (step.status !== "passed") return null;
  const pin = await bucket.get(outputPinKey(runId, step.name));
  if (pin === null) return null;
  const { etag, startedAt } = JSON.parse(await pin.text()) as {
    etag: string;
    startedAt: string;
  };
  return startedAt === step.startedAt ? etag : null;
}

async function currentOutput(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<number | null> {
  const etag = await pinnedEtag(bucket, runId, step);
  if (etag === null) return null;
  const head = await bucket.head(outputKey(runId, step.name));
  return head !== null && head.etag === etag ? head.size : null;
}

// A step's outputs, if it passed in the current attempt and kept some.
export async function readStepOutput(
  bucket: RecordBucket,
  runId: string,
  step: string,
): Promise<{ body: ReadableStream; bytes: number } | null> {
  const record = (await listSteps(bucket, runId)).find(
    (each) => each.name === step,
  );
  if (record === undefined) return null;
  const etag = await pinnedEtag(bucket, runId, record);
  if (etag === null) return null;
  const object = await bucket.get(outputKey(runId, step));
  if (object === null) return null;
  if (object.etag !== etag) {
    await object.body.cancel();
    return null;
  }
  return { body: object.body, bytes: object.size };
}

async function reportEtag(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<string | null> {
  if (step.status === "running") return null;
  const pin = await bucket.get(reportPinKey(runId, step.name));
  if (pin === null) return null;
  const { etag, startedAt } = JSON.parse(await pin.text()) as {
    etag: string;
    startedAt: string;
  };
  return startedAt === step.startedAt ? etag : null;
}

async function currentReport(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<number | null> {
  const etag = await reportEtag(bucket, runId, step);
  if (etag === null) return null;
  const head = await bucket.head(reportKey(runId, step.name));
  return head !== null && head.etag === etag ? head.size : null;
}

// A step's test reports, if it finished in the current attempt and kept
// some.
export async function readStepReport(
  bucket: RecordBucket,
  runId: string,
  step: string,
): Promise<{ body: ReadableStream; bytes: number } | null> {
  const record = (await listSteps(bucket, runId)).find(
    (each) => each.name === step,
  );
  if (record === undefined) return null;
  const etag = await reportEtag(bucket, runId, record);
  if (etag === null) return null;
  const object = await bucket.get(reportKey(runId, step));
  if (object === null) return null;
  if (object.etag !== etag) {
    await object.body.cancel();
    return null;
  }
  return { body: object.body, bytes: object.size };
}

// A step's log, if the step belongs to the current attempt: once it
// finished, what @cloudflare/ci reported; while it runs, the tail it last
// uploaded (`live`), if one came during this run of it.
export async function readStepLog(
  bucket: RecordBucket,
  runId: string,
  step: string,
): Promise<{ text: string; live: boolean } | null> {
  const [record, since] = await Promise.all([
    bucket.get(stepKey(runId, step)),
    restartedAt(bucket, runId),
  ]);
  if (record === null) return null;
  const parsed = JSON.parse(await record.text()) as CiStepRecord;
  if (parsed.startedAt < since) return null;
  if (parsed.status === "running") {
    if (!(await liveFresh(bucket, runId, parsed))) return null;
    const object = await bucket.get(liveKey(runId, step));
    if (object === null) return null;
    if (object.size > MAX_LIVE_BYTES) {
      await object.body.cancel();
      return null;
    }
    return { text: redactSignatures(await object.text()), live: true };
  }
  const object = await bucket.get(logKey(runId, step));
  return object === null
    ? null
    : { text: redactSignatures(await object.text()), live: false };
}

async function listKeys(
  bucket: RecordBucket,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list(
      cursor === undefined ? { prefix } : { prefix, cursor },
    );
    keys.push(...page.objects.map((object) => object.key));
    if (!page.truncated || page.cursor === undefined) return keys;
    cursor = page.cursor;
  }
}
