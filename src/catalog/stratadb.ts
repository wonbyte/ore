// A typed client for stratadb's HTTP API, the subset ore uses:
//
//   GET    /kv/<key>               value + ETag "<version>"
//   PUT    /kv/<key>               If-Match "<version>" / If-None-Match: *
//   DELETE /kv/<key>               204, also when the key is absent
//   POST   /transactions/commit    { reads, writes } -> { snapshot }
//
// Contract details taken from stratadb's source (src/routes-kv.ts,
// src/routes-transactions.ts, src/kv.ts, src/validation.ts):
//   - A version is a number. The ETag carries it in quotes; a commit's
//     `reads[].version` must be a JSON number, or null for "must be absent".
//   - A failed If-Match / If-None-Match answers 412; a commit whose read set
//     changed answers 409. Those two answers are the whole concurrency story
//     of the catalog: every update is read-modify-write under a version,
//     retried on conflict.
//   - All keys of one commit must share a slot ({hash tag}), at most 64
//     reads and 16 writes; keys are at most 512 bytes, values 65,536.
//   - Commits require an Idempotency-Key; a retry with the same key and the
//     same body replays the stored outcome.
//
// Requests go through a Fetcher: in production the service binding to the
// stratadb Worker, in tests an in-process fake. The host of the URL is
// meaningless over a service binding and is fixed to "stratadb".
//
// Upstream messages are never put in a client-facing error; they travel in
// HttpError.detail, which only the log sees.

import { HttpError } from "../errors";

export interface Versioned<T> {
  readonly value: T;
  readonly version: number;
}

export interface CommitRead {
  readonly key: string;
  // null means "the key must still be absent".
  readonly version: number | null;
}

export type CommitWrite =
  | { readonly key: string; readonly value: string }
  | { readonly key: string; readonly delete: true };

export class StrataConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrataConflict";
  }
}

export const MAX_KEY_BYTES = 512;
export const MAX_VALUE_BYTES = 65_536;
export const MAX_TXN_READS = 64;
export const MAX_TXN_WRITES = 16;

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export class StrataClient {
  readonly #fetcher: Fetcher;
  readonly #token: string;
  readonly #base: string;

  constructor(fetcher: Fetcher, token: string, base = "https://stratadb") {
    this.#fetcher = fetcher;
    this.#token = token;
    this.#base = base.replace(/\/$/, "");
  }

  async #request(
    method: string,
    path: string,
    init: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      ...init.headers,
    };
    let response: Response;
    try {
      response = await this.#fetcher.fetch(`${this.#base}${path}`, {
        method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    } catch (error) {
      throw new HttpError(
        "unavailable",
        "catalog unavailable",
        { "retry-after": "1" },
        error instanceof Error ? error.message : String(error),
      );
    }
    if (response.status === 503 || response.status === 429) {
      await response.body?.cancel();
      throw new HttpError(
        "unavailable",
        "catalog is busy",
        { "retry-after": response.headers.get("retry-after") ?? "1" },
        `catalog answered ${response.status}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new HttpError(
        "internal",
        "internal error",
        {},
        `catalog rejected the Worker's credentials (${response.status})`,
      );
    }
    return response;
  }

  static #checkKey(key: string): void {
    if (key.length === 0 || byteLength(key) > MAX_KEY_BYTES) {
      throw new HttpError(
        "internal",
        "internal error",
        {},
        `catalog key of ${byteLength(key)} bytes is out of range`,
      );
    }
  }

  static #checkValue(value: string): void {
    if (byteLength(value) > MAX_VALUE_BYTES) {
      throw new HttpError(
        "unprocessable",
        "the record is too large to store",
        {},
        `catalog value of ${byteLength(value)} bytes`,
      );
    }
  }

  async get(key: string): Promise<Versioned<string> | null> {
    StrataClient.#checkKey(key);
    const response = await this.#request(
      "GET",
      `/kv/${encodeURIComponent(key)}`,
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status !== 200) throw await unexpected(response, "read");
    const version = parseEtag(response.headers.get("etag"));
    return { value: await response.text(), version };
  }

  // Writes a value. `ifMatch` makes the write conditional on the current
  // version; `create: true` makes it conditional on the key being absent.
  // Both answer with StrataConflict when the condition fails.
  async put(
    key: string,
    value: string,
    options: { ifMatch?: number; create?: boolean } = {},
  ): Promise<number> {
    StrataClient.#checkKey(key);
    StrataClient.#checkValue(value);
    const headers: Record<string, string> = {
      "content-type": "text/plain; charset=utf-8",
      "idempotency-key": crypto.randomUUID(),
    };
    if (options.ifMatch !== undefined)
      headers["if-match"] = `"${options.ifMatch}"`;
    if (options.create === true) headers["if-none-match"] = "*";
    const response = await this.#request(
      "PUT",
      `/kv/${encodeURIComponent(key)}`,
      { body: value, headers },
    );
    if (response.status === 412) {
      await response.body?.cancel();
      throw new StrataConflict(`version conflict on ${key}`);
    }
    if (response.status !== 200 && response.status !== 201)
      throw await unexpected(response, "write");
    await response.body?.cancel();
    return parseEtag(response.headers.get("etag"));
  }

  async delete(key: string, options: { ifMatch?: number } = {}): Promise<void> {
    StrataClient.#checkKey(key);
    const headers: Record<string, string> = {
      "idempotency-key": crypto.randomUUID(),
    };
    if (options.ifMatch !== undefined)
      headers["if-match"] = `"${options.ifMatch}"`;
    const response = await this.#request(
      "DELETE",
      `/kv/${encodeURIComponent(key)}`,
      { headers },
    );
    if (response.status === 412) {
      await response.body?.cancel();
      throw new StrataConflict(`version conflict on ${key}`);
    }
    if (response.status !== 204 && response.status !== 404)
      throw await unexpected(response, "delete");
    await response.body?.cancel();
  }

  // Applies writes atomically if every listed read is still at its
  // version. Every key must share one hash tag. The idempotency key makes a
  // retried commit safe; a new attempt after a conflict gets a new key.
  async commit(
    reads: readonly CommitRead[],
    writes: readonly CommitWrite[],
    idempotencyKey = crypto.randomUUID(),
  ): Promise<void> {
    if (reads.length > MAX_TXN_READS || writes.length > MAX_TXN_WRITES) {
      throw new HttpError(
        "internal",
        "internal error",
        {},
        `commit of ${reads.length} reads and ${writes.length} writes exceeds stratadb's limits`,
      );
    }
    for (const read of reads) StrataClient.#checkKey(read.key);
    for (const write of writes) {
      StrataClient.#checkKey(write.key);
      if ("value" in write) StrataClient.#checkValue(write.value);
    }
    const response = await this.#request("POST", "/transactions/commit", {
      body: JSON.stringify({ reads, writes }),
      headers: {
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
    });
    if (response.status === 409) {
      await response.body?.cancel();
      throw new StrataConflict("transaction conflict");
    }
    if (response.status !== 200)
      throw await unexpected(response, "transaction commit");
    await response.body?.cancel();
  }
}

function parseEtag(etag: string | null): number {
  const text = etag?.trim().replace(/^"|"$/g, "") ?? "";
  const version = Number(text);
  if (text.length === 0 || !Number.isSafeInteger(version) || version < 0) {
    throw new HttpError(
      "upstream_error",
      "catalog failed",
      {},
      `catalog answered without a valid version: ${etag ?? "none"}`,
    );
  }
  return version;
}

async function unexpected(
  response: Response,
  operation: string,
): Promise<HttpError> {
  let reason = "";
  try {
    const body = (await response.json()) as { reason?: unknown };
    if (typeof body.reason === "string") reason = `: ${body.reason}`;
  } catch {
    // The body is not JSON; the status is all there is to report.
  }
  const detail = `catalog ${operation} answered ${response.status}${reason}`;
  if (response.status === 413)
    return new HttpError(
      "unprocessable",
      "the record is too large to store",
      {},
      detail,
    );
  if (response.status === 400 || response.status === 422)
    return new HttpError("internal", "internal error", {}, detail);
  return new HttpError("upstream_error", "catalog failed", {}, detail);
}

// Retries a read-modify-write until it commits without a version conflict.
// The closure must be idempotent: it is called again from scratch.
export async function withRetry<T>(
  attempts: number,
  operation: () => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
      lastError = error;
    }
    // A short, growing, random pause, so writers racing for one record
    // (a site-wide list) do not collide again on every attempt.
    if (attempt < attempts - 1)
      await new Promise((resolve) =>
        setTimeout(resolve, Math.random() * 15 * 2 ** attempt),
      );
  }
  throw new HttpError(
    "conflict",
    "the record changed concurrently; retry",
    {},
    lastError instanceof Error ? lastError.message : undefined,
  );
}
