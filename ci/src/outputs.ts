// A step's outputs (docs/how-it-works.md, "CI outputs"): the paths a step
// names in "outputs" are packed into one .tar.gz once its command passes
// and uploaded from the Sandbox straight to the run's bucket, through a
// presigned URL that names that one object and lasts as long as the step
// and its retry. No credential reaches the container: the URL can write
// one key and nothing else, and only the upload the step's pass saw is
// ever served (records.ts pins it by etag).
//
// They live under runs/<run id>/outputs/, so the bucket's lifecycle rule
// removes them with the rest of the run's records (14 days).

import { MAX_CI_OUTPUT_BYTES } from "../../src/ci/contract";

export const outputKey = (runId: string, step: string) =>
  `runs/${runId}/outputs/${step}.tar.gz`;
// The tail of a running step's output, which it uploads every few
// seconds (steps.ts) and the log route serves until the step ends.
export const liveKey = (runId: string, step: string) =>
  `runs/${runId}/live/${step}`;

// Which upload the step's pass kept (records.ts).
export const outputPinKey = (runId: string, step: string) =>
  `runs/${runId}/outputs/${step}.json`;

// Extra time a step with outputs gets, beyond its timeoutMinutes, to pack
// and upload them: timeoutMinutes is the build's own limit.
export const OUTPUTS_ALLOWANCE_MS = 10 * 60_000;

// The shell that follows a passing command whose step has outputs: pack
// the paths (globs expanded by the shell; config.ts allowed only safe
// characters), refuse an archive over the limit, upload it. Any failure
// fails the step, with a line saying why.
export function outputsCommand(paths: readonly string[]): string {
  const archive = "/tmp/ore-outputs.tar.gz";
  return [
    `if ! tar -czf ${archive} -- ${paths.join(" ")} >/tmp/ore-outputs.log 2>&1; then`,
    `  echo "ore: the step's outputs could not be packed:"`,
    `  tail -c 2000 /tmp/ore-outputs.log`,
    `  exit 1`,
    `fi`,
    `ore_bytes=$(wc -c < ${archive})`,
    `if [ "$ore_bytes" -gt ${MAX_CI_OUTPUT_BYTES} ]; then`,
    `  echo "ore: the step's outputs are $ore_bytes bytes packed, over the limit of ${MAX_CI_OUTPUT_BYTES}"`,
    `  exit 1`,
    `fi`,
    `if ! curl -fsS --retry 3 -X PUT -H "content-type: application/gzip" --upload-file ${archive} "$ORE_OUTPUTS_URL"; then`,
    `  echo "ore: the step's outputs could not be uploaded"`,
    `  exit 1`,
    `fi`,
    `echo "ore: kept the step's outputs ($ore_bytes bytes)"`,
  ].join("\n");
}

export interface PresignInput {
  readonly method: "GET" | "PUT";
  readonly host: string;
  // The object's path, unencoded: "/<bucket>/<key>".
  readonly path: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly expiresSeconds: number;
  readonly now: Date;
}

// An S3 presigned URL (Signature Version 4, query authentication, the
// payload unsigned), which R2's S3 API accepts.
export async function presign(input: PresignInput): Promise<string> {
  const amzDate = input.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const path = input.path
    .split("/")
    .map((segment) => rfc3986(segment))
    .join("/");
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(input.expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ]
    .map(([name, value]) => `${rfc3986(name!)}=${rfc3986(value!)}`)
    .sort()
    .join("&");
  const canonical = [
    input.method,
    path,
    query,
    `host:${input.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    hex(await sha256(canonical)),
  ].join("\n");
  let key: ArrayBuffer = new TextEncoder().encode(
    `AWS4${input.secretAccessKey}`,
  ).buffer as ArrayBuffer;
  for (const part of [day, input.region, "s3", "aws4_request"])
    key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return `https://${input.host}${path}?${query}&X-Amz-Signature=${signature}`;
}

// The URL a step uploads its outputs to: R2's S3 endpoint for the
// account, path-style, good for the step's whole life and its retry.
export interface UploadEnv {
  readonly CLOUDFLARE_ACCOUNT_ID: string;
  readonly BACKUP_BUCKET_NAME: string;
  readonly R2_ACCESS_KEY_ID: string;
  readonly R2_SECRET_ACCESS_KEY: string;
}

export function outputsUrl(
  env: UploadEnv,
  runId: string,
  step: string,
  expiresSeconds: number,
  now = new Date(),
): Promise<string> {
  return uploadUrl(env, outputKey(runId, step), expiresSeconds, now);
}

export function liveUrl(
  env: UploadEnv,
  runId: string,
  step: string,
  expiresSeconds: number,
  now = new Date(),
): Promise<string> {
  return uploadUrl(env, liveKey(runId, step), expiresSeconds, now);
}

function uploadUrl(
  env: UploadEnv,
  key: string,
  expiresSeconds: number,
  now: Date,
): Promise<string> {
  return presign({
    method: "PUT",
    host: `${env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    path: `/${env.BACKUP_BUCKET_NAME}/${key}`,
    region: "auto",
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    // SigV4 allows a week at most.
    expiresSeconds: Math.min(expiresSeconds, 7 * 24 * 60 * 60),
    now,
  });
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

async function hmac(key: ArrayBuffer, text: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(text));
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
