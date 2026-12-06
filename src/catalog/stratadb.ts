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
//     changed answers 409 with error "transaction_conflict". Those two
//     answers are the whole concurrency story of the catalog: every update
//     is read-modify-write under a version, retried on conflict. Errors
//     are JSON { error, reason, requestId }; `error` is the code.
//   - All keys of one commit must share a slot ({hash tag}), at most 64
//     reads and 16 writes; keys are at most 512 bytes, values 65,536.
//   - Commits require an Idempotency-Key, and puts and deletes take one; a
//     retry with the same key and the same body replays the stored outcome
//     (200, Idempotent-Replayed: true), even where the condition it was
//     sent with no longer holds. The same key with a different body
//     answers 409 "idempotency_conflict": a bug in the caller, never fixed
//     by trying again.
//   - 503 (and 429) means "retry later with the same idempotency key".
//     For "unavailable" the outcome is unknown: the write may have been
//     applied. So each write gets one key for all its attempts, and this
//     client retries 503, 429 and lost connections itself with that key.
//     A fresh key (a new request) after a lost success would turn "created"
//     into "already exists".
//
// Requests go through a Fetcher: in production the service binding to the
// stratadb Worker, in tests an in-process fake. The host of the URL is
// meaningless over a service binding and is fixed to "stratadb".
//
// Each request names the kind of work it serves in x-stratadb-caller
// ("web", "queue", "cron"). stratadb records it with its request metrics,
// so background work (the once-a-minute auto-merge sweep runs on cold
// isolates wherever Cloudflare places it, and is slower) can be told apart
// from what users wait for.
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

// Attempts for one request on 503, 429, a lost connection or a timeout
// (the first included), and the longest Retry-After waited for in between
// (stratadb asks for 1 s). A longer one (an operator's read-only window)
// is passed to the caller.
const ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 2_000;
// How long one attempt may take before it counts as lost: a stalled
// request is retried under its key like a dropped one.
const ATTEMPT_TIMEOUT_MS = 10_000;

export interface ListPage {
  readonly items: readonly {
    readonly key: string;
    // Null when listed with `values: false`.
    readonly value: string | null;
    readonly version: number;
  }[];
  readonly next: string | null;
}

export class StrataConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrataConflict";
  }
}

// What a request to stratadb is for; see the module comment.
export type StrataCaller = "web" | "queue" | "cron";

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
  readonly #timeoutMs: number;
  readonly #caller: StrataCaller | undefined;

  constructor(
    fetcher: Fetcher,
    token: string,
    base = "https://stratadb",
    options: {
      readonly timeoutMs?: number;
      readonly caller?: StrataCaller;
    } = {},
  ) {
    this.#fetcher = fetcher;
    this.#token = token;
    this.#base = base.replace(/\/$/, "");
    this.#timeoutMs = options.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
    this.#caller = options.caller;
  }

  // Sends one request, retrying a 503, a 429, a lost connection or a
  // timed-out attempt with exactly the same request (its idempotency key included), so a write
  // whose answer was lost is replayed, never applied twice or answered as
  // a conflict with itself.
  async #request(
    method: string,
    path: string,
    init: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      ...(this.#caller === undefined
        ? {}
        : { "x-stratadb-caller": this.#caller }),
      ...init.headers,
    };
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let retryAfter: number;
      let failure: HttpError;
      try {
        response = await this.#fetcher.fetch(`${this.#base}${path}`, {
          method,
          headers,
          signal: AbortSignal.timeout(this.#timeoutMs),
          ...(init.body !== undefined ? { body: init.body } : {}),
        });
      } catch (error) {
        retryAfter = 1;
        failure = new HttpError(
          "unavailable",
          "catalog unavailable",
          { "retry-after": "1" },
          `${error instanceof Error ? error.message : String(error)} after ${attempt} attempt(s)`,
        );
        // A request ore built wrong, or a Worker out of subrequests, fails
        // the same way every time: no point waiting to send it again.
        if (!transient(error) || !(await pause(attempt, retryAfter)))
          throw failure;
        continue;
      }
      if (response.status === 503 || response.status === 429) {
        const code = await errorCode(response);
        retryAfter = parseRetryAfter(response.headers.get("retry-after"));
        failure = new HttpError(
          "unavailable",
          "catalog is busy",
          { "retry-after": String(Math.max(1, Math.ceil(retryAfter))) },
          `catalog answered ${response.status}${code === null ? "" : ` ${code}`} after ${attempt} attempt(s)`,
        );
        if (!(await pause(attempt, retryAfter))) throw failure;
        continue;
      }
      return this.#checked(response);
    }
  }

  async #checked(response: Response): Promise<Response> {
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

  // One page of the keys starting with `prefix`, in key order. The prefix
  // must hold a whole hash tag, so the keys live in one slot and the page
  // is one consistent read. `next` is the key to pass as `after` for the
  // following page, null on the last one.
  async list(
    prefix: string,
    options: { after?: string; limit?: number; values?: boolean } = {},
  ): Promise<ListPage> {
    StrataClient.#checkKey(prefix);
    const query = new URLSearchParams({ prefix });
    if (options.after !== undefined) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.values === false) query.set("values", "false");
    const response = await this.#request("GET", `/kv?${query}`);
    if (response.status !== 200) throw await unexpected(response, "listing");
    const page = (await response.json()) as {
      items: { key: string; value?: string; version: number }[];
      next: string | null;
    };
    return {
      items: page.items.map((item) => ({
        key: item.key,
        value: item.value ?? null,
        version: item.version,
      })),
      next: page.next,
    };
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
      const code = await errorCode(response.clone());
      // Only a changed read set is retried; any other named 409 (a reused
      // idempotency key above all) is reported as it is. stratadb's commit
      // route names every 409; one without a code is not stratadb's
      // wording, and is left to the conflict retry as before.
      if (code === "transaction_conflict" || code === null) {
        await response.body?.cancel();
        throw new StrataConflict("transaction conflict");
      }
    }
    if (response.status !== 200)
      throw await unexpected(response, "transaction commit");
    await response.body?.cancel();
  }
}

// Waits before attempt `attempt + 1`, when there is one and the server
// asked for a wait short enough to spend inside a request; false to give
// up. Retry-After is a minimum: the jitter (up to half again) only adds,
// so clients turned away together spread out without coming back early.
async function pause(attempt: number, retryAfter: number): Promise<boolean> {
  const wait = retryAfter * 1000;
  if (attempt >= ATTEMPTS || wait > MAX_RETRY_WAIT_MS) return false;
  if (wait > 0)
    await new Promise((resolve) =>
      setTimeout(resolve, wait * (1 + Math.random() / 2)),
    );
  return true;
}

// Whether a thrown fetch may succeed when sent again: a dropped or
// timed-out connection may; a malformed request (TypeError) or the
// Worker's subrequest limit never does.
function transient(error: unknown): boolean {
  if (error instanceof TypeError) return false;
  const message = error instanceof Error ? error.message : String(error);
  return !/too many subrequests/i.test(message);
}

// Retry-After in seconds (stratadb sends delta-seconds); 1 when absent or
// not a number.
function parseRetryAfter(value: string | null): number {
  const seconds = Number(value?.trim());
  return value !== null &&
    value.trim() !== "" &&
    Number.isFinite(seconds) &&
    seconds >= 0
    ? seconds
    : 1;
}

// The `error` code of a JSON error body, consuming it; null when there is
// none.
async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : null;
  } catch {
    return null;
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
  let code: unknown;
  try {
    const body = (await response.json()) as {
      error?: unknown;
      reason?: unknown;
    };
    code = body.error;
    if (typeof body.reason === "string") reason = `: ${body.reason}`;
  } catch {
    // The body is not JSON; the status is all there is to report.
  }
  const detail = `catalog ${operation} answered ${response.status}${typeof code === "string" ? ` ${code}` : ""}${reason}`;
  // A key sent again with another body: the client's own mistake, which
  // no retry fixes. Internal, so nothing up the stack retries it.
  if (code === "idempotency_conflict")
    return new HttpError("internal", "internal error", {}, detail);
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
