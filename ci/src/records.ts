// Step records: what each step of a run did, kept in the R2 bucket that
// also holds the Sandbox workspace snapshots. @cloudflare/ci reports every
// step's start and outcome through the source-control provider's
// notification hook; ore-ci writes one small JSON object per step and one
// text object with the tail of its output, under runs/<run id>/.
//
// The Workflow instance knows whether a run passed; these records add
// which step failed, how long each took and what it printed.

import type { CiStepRecord, CiStepStatus } from "../../src/ci/contract";

// The slice of R2Bucket this module uses, so tests can pass a fake.
export interface RecordBucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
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

// Every step record of a run, in the order the steps started.
export async function listSteps(
  bucket: RecordBucket,
  runId: string,
): Promise<CiStepRecord[]> {
  const keys = await listKeys(bucket, `runs/${runId}/steps/`);
  const records = await Promise.all(
    keys.map(async (key) => {
      const object = await bucket.get(key);
      return object === null
        ? null
        : (JSON.parse(await object.text()) as CiStepRecord);
    }),
  );
  return records
    .filter((record): record is CiStepRecord => record !== null)
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

export async function readStepLog(
  bucket: RecordBucket,
  runId: string,
  step: string,
): Promise<string | null> {
  const object = await bucket.get(logKey(runId, step));
  return object === null ? null : object.text();
}

// Drops a run's records before it is restarted, so the new attempt's steps
// are not mixed with the old ones.
export async function clearRun(
  bucket: RecordBucket,
  runId: string,
): Promise<void> {
  const keys = await listKeys(bucket, `runs/${runId}/`);
  for (let offset = 0; offset < keys.length; offset += 1000)
    await bucket.delete(keys.slice(offset, offset + 1000));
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
