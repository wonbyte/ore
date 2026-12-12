// What a step keeps in the run's bucket from its container: its outputs,
// its test reports and, while it runs, the tail of its output. The
// container never writes to R2 itself. Its wrapper (steps.ts) leaves the
// files in its spool (outputs.ts SPOOL_DIR), and the sandbox's Durable
// Object (sandbox.ts) reads them out of the container with the Sandbox
// SDK's exec and file stream and writes them through the R2 binding:
//
// - the live tail every LIVE_SECONDS while the command runs;
// - the test reports once the command has ended, whatever its outcome;
// - the outputs once it has ended with status 0. An upload that fails
//   fails the step, as an archive that cannot be packed does.
//
// Why not presigned URLs the container uploads to, as before: those need
// an R2 API token (an S3 access key pair) on the Worker, a credential an
// installation on another account would have to make and rotate. The
// binding needs none, and the container gets nothing it could write with.
//
// Limits: a file is streamed, never held whole, so the Durable Object's
// memory holds one chunk of it at a time; its size is read before the
// upload and checked again in R2 afterwards, and an archive over its limit
// (MAX_CI_OUTPUT_BYTES, MAX_CI_REPORT_BYTES) is refused before a byte is
// sent. The live tail is LIVE_BYTES at most, read as text.
//
// Kept apart from sandbox.ts, which imports Workers-only modules, so tests
// can drive it with a fake container and bucket.

import {
  MAX_CI_OUTPUT_BYTES,
  MAX_CI_REPORT_BYTES,
} from "../../src/ci/contract";
import { parseAttemptKey } from "./attempts";
import {
  LIVE_FILE,
  OUTPUTS_FILE,
  REPORTS_FILE,
  SPOOL_DIR,
  liveKey,
  outputKey,
  reportKey,
} from "./outputs";

// How often a running step's output tail is copied, and how much.
export const LIVE_SECONDS = 10;
export const LIVE_BYTES = 64 * 1024;

// The environment variable that tells the sandbox what a step uploads:
// "<kinds>:<run id>/<step>", the kinds a comma-separated list of
// "outputs", "reports" and "live". Set by the Worker (steps.ts
// runnerOptions), which the container cannot change, so a step uploads
// only what its configuration asked for.
export const UPLOADS_ENV = "ORE_UPLOADS";

const KINDS = ["outputs", "reports", "live"] as const;
type Kind = (typeof KINDS)[number];

export interface UploadPlan {
  readonly runId: string;
  readonly step: string;
  readonly outputs: boolean;
  readonly reports: boolean;
  readonly live: boolean;
}

// The variable's value for a step key ("<run id>/<step>", attempts.ts),
// or null when there is nothing to upload or the key is not one ore-ci
// makes.
export function uploadsValue(
  stepKey: string | undefined,
  kinds: { outputs: boolean; reports: boolean; live: boolean },
): string | null {
  const named = KINDS.filter((kind) => kinds[kind]);
  if (named.length === 0 || parseAttemptKey(stepKey) === null) return null;
  return `${named.join(",")}:${stepKey}`;
}

export function parseUploads(value: string | undefined): UploadPlan | null {
  if (value === undefined) return null;
  const colon = value.indexOf(":");
  if (colon <= 0) return null;
  const kinds = value.slice(0, colon).split(",");
  if (!kinds.every((kind) => KINDS.some((known) => known === kind)))
    return null;
  const key = parseAttemptKey(value.slice(colon + 1));
  if (key === null) return null;
  const has = (kind: Kind) => kinds.includes(kind);
  return {
    ...key,
    outputs: has("outputs"),
    reports: has("reports"),
    live: has("live"),
  };
}

// The step's container, as the sandbox reaches it.
export interface UploadContainer {
  // Runs a command; a non-zero exit is a result, not an error.
  exec(command: string): Promise<{ exitCode: number; stdout: string }>;
  // A file's bytes, streamed.
  read(path: string): Promise<AsyncIterable<Uint8Array>>;
}

// The run's bucket, as the sandbox writes it through the binding.
export interface UploadBucket {
  // Writes exactly `size` bytes from `body`, or throws.
  putStream(
    key: string,
    size: number,
    body: AsyncIterable<Uint8Array>,
    contentType: string,
  ): Promise<void>;
  putText(key: string, text: string, contentType: string): Promise<void>;
  head(key: string): Promise<{ size: number } | null>;
}

export type Kept =
  | { readonly kind: "kept"; readonly size: number }
  | { readonly kind: "missing" }
  | { readonly kind: "over"; readonly size: number }
  | { readonly kind: "failed"; readonly reason: string };

// How many times an upload is tried, as `curl --retry 3` did.
const TRIES = 3;

// Copies one file of the spool into the bucket, at most `max` bytes.
export async function keepFile(
  container: UploadContainer,
  bucket: UploadBucket,
  path: string,
  key: string,
  max: number,
  contentType: string,
): Promise<Kept> {
  const stat = await container.exec(`stat -c %s ${path} 2>/dev/null`);
  if (stat.exitCode !== 0) return { kind: "missing" };
  const size = Number(stat.stdout.trim());
  if (!Number.isSafeInteger(size) || size < 0)
    return {
      kind: "failed",
      reason: `unreadable size "${stat.stdout.trim()}"`,
    };
  if (size > max) return { kind: "over", size };
  let reason = "";
  for (let attempt = 0; attempt < TRIES; attempt++) {
    try {
      await bucket.putStream(
        key,
        size,
        await container.read(path),
        contentType,
      );
      const head = await bucket.head(key);
      if (head !== null && head.size === size) return { kind: "kept", size };
      reason = `stored ${head?.size ?? 0} of ${size} bytes`;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  return { kind: "failed", reason };
}

export interface Finished {
  // The step's exit status: the command's, or 1 when its outputs could
  // not be kept.
  readonly exitCode: number;
  // Lines for the step's output, saying what was kept.
  readonly lines: readonly string[];
  // Why an upload failed, for the Worker's log.
  readonly errors: readonly string[];
}

// After the command: the reports whatever its status, then the outputs if
// it passed. The wrapper already said why an archive is missing (none
// written, not packed, over the limit), so a missing one adds no line,
// except outputs after a pass, which the wrapper always leaves.
export async function finishUploads(
  plan: UploadPlan,
  exitCode: number,
  container: UploadContainer,
  bucket: UploadBucket,
): Promise<Finished> {
  const lines: string[] = [];
  const errors: string[] = [];
  let status = exitCode;
  if (plan.reports) {
    const kept = await keepFile(
      container,
      bucket,
      `${SPOOL_DIR}/${REPORTS_FILE}`,
      reportKey(plan.runId, plan.step),
      MAX_CI_REPORT_BYTES,
      "application/gzip",
    );
    if (kept.kind === "kept") lines.push("ore: kept the step's test reports");
    else if (kept.kind === "over")
      lines.push(
        `ore: the step's test reports are over the limit of ${MAX_CI_REPORT_BYTES} bytes packed, and were not kept`,
      );
    else if (kept.kind === "failed") {
      lines.push("ore: the step's test reports could not be uploaded");
      errors.push(`test reports: ${kept.reason}`);
    }
  }
  if (plan.outputs && exitCode === 0) {
    const kept = await keepFile(
      container,
      bucket,
      `${SPOOL_DIR}/${OUTPUTS_FILE}`,
      outputKey(plan.runId, plan.step),
      MAX_CI_OUTPUT_BYTES,
      "application/gzip",
    );
    if (kept.kind === "kept")
      lines.push(`ore: kept the step's outputs (${kept.size} bytes)`);
    else {
      status = 1;
      if (kept.kind === "missing")
        lines.push("ore: the step's outputs were not packed");
      else if (kept.kind === "over")
        lines.push(
          `ore: the step's outputs are ${kept.size} bytes packed, over the limit of ${MAX_CI_OUTPUT_BYTES}`,
        );
      else {
        lines.push("ore: the step's outputs could not be uploaded");
        errors.push(`outputs: ${kept.reason}`);
      }
    }
  }
  return { exitCode: status, lines, errors };
}

// Copies the running command's output tail when it changed; returns what
// was copied last.
export async function copyLive(
  plan: UploadPlan,
  container: UploadContainer,
  bucket: UploadBucket,
  last: string | null,
): Promise<string | null> {
  const tail = await container.exec(
    `tail -c ${LIVE_BYTES} ${SPOOL_DIR}/${LIVE_FILE} 2>/dev/null`,
  );
  if (tail.exitCode !== 0 || tail.stdout === last) return last;
  await bucket.putText(
    liveKey(plan.runId, plan.step),
    tail.stdout,
    "text/plain; charset=utf-8",
  );
  return tail.stdout;
}

// Copies the tail every LIVE_SECONDS until `wait` says to stop (the
// command ended, its deadline passed, or the sandbox's step ended). A copy
// that fails is skipped: the live tail is a view, never the step's result.
export async function liveLoop(
  plan: UploadPlan,
  container: UploadContainer,
  bucket: UploadBucket,
  wait: (ms: number) => Promise<boolean>,
): Promise<void> {
  let last: string | null = null;
  while (await wait(LIVE_SECONDS * 1000)) {
    try {
      last = await copyLive(plan, container, bucket, last);
    } catch {
      // The next round tries again.
    }
  }
}

// The events of the Sandbox SDK's file stream (its readFileStream): a
// metadata event, chunks, then complete or error.
export type FileEvent =
  | { readonly type: "metadata"; readonly encoding?: string }
  | { readonly type: "chunk"; readonly data: string }
  | { readonly type: "complete" }
  | { readonly type: "error"; readonly error?: string };

// A file stream's bytes. A chunk is base64 when the metadata says so
// (ore-ci asks for base64, which keeps every byte), text otherwise. A
// stream that ends without "complete" is an error, never a short file.
export async function* fileBytes(
  events: AsyncIterable<FileEvent>,
): AsyncGenerator<Uint8Array> {
  let encoding: string | undefined;
  let started = false;
  for await (const event of events) {
    switch (event.type) {
      case "metadata":
        encoding = event.encoding;
        started = true;
        break;
      case "chunk": {
        if (!started) throw new Error("file stream: a chunk before metadata");
        if (encoding === "base64") {
          const binary = atob(event.data);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++)
            bytes[i] = binary.charCodeAt(i);
          yield bytes;
        } else yield new TextEncoder().encode(event.data);
        break;
      }
      case "complete":
        return;
      case "error":
        throw new Error(`file stream: ${event.error ?? "error"}`);
    }
  }
  throw new Error("file stream: ended before it completed");
}

// A shell word for any text.
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
