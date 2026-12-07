// Step records: what each step of a run did, kept in the R2 bucket that
// also holds the Sandbox workspace snapshots. @cloudflare/ci reports every
// step's start and outcome through the source-control provider's
// notification hook; ore-ci writes one small JSON object per step and one
// text object with the tail of its output, under runs/<run id>/.
//
// The Workflow instance knows whether a run passed; these records add
// which step failed, how long each took and what it printed.

import type { CiStepRecord, CiStepStatus } from "../../src/ci/contract";
import { outputKey } from "./outputs";

// The slice of R2Bucket this module uses, so tests can pass a fake.
export interface RecordBucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<{
    text(): Promise<string>;
    readonly body: ReadableStream;
  } | null>;
  head(key: string): Promise<{ size: number; uploaded: Date } | null>;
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

async function restartedAt(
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
  await Promise.all([
    bucket.put(logKey(runId, step), log),
    bucket.put(stepKey(runId, step), JSON.stringify(record)),
  ]);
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
// it kept: an outputs object counts only if it was uploaded during this
// attempt's run of the step (an earlier attempt's stays until replaced).
export async function listStepsWithOutputs(
  bucket: RecordBucket,
  runId: string,
): Promise<CiStepRecord[]> {
  const steps = await listSteps(bucket, runId);
  return Promise.all(
    steps.map(async (step) => {
      const output = await currentOutput(bucket, runId, step);
      return output === null ? step : { ...step, output: { bytes: output } };
    }),
  );
}

async function currentOutput(
  bucket: RecordBucket,
  runId: string,
  step: CiStepRecord,
): Promise<number | null> {
  if (step.status !== "passed") return null;
  const head = await bucket.head(outputKey(runId, step.name));
  if (head === null || head.uploaded.toISOString() < step.startedAt)
    return null;
  return head.size;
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
  const bytes = await currentOutput(bucket, runId, record);
  if (bytes === null) return null;
  const object = await bucket.get(outputKey(runId, step));
  return object === null ? null : { body: object.body, bytes };
}

// A step's log, if the step belongs to the current attempt and finished.
export async function readStepLog(
  bucket: RecordBucket,
  runId: string,
  step: string,
): Promise<string | null> {
  const [record, since] = await Promise.all([
    bucket.get(stepKey(runId, step)),
    restartedAt(bucket, runId),
  ]);
  if (record === null) return null;
  const parsed = JSON.parse(await record.text()) as CiStepRecord;
  if (parsed.startedAt < since || parsed.status === "running") return null;
  const object = await bucket.get(logKey(runId, step));
  return object === null ? null : object.text();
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
