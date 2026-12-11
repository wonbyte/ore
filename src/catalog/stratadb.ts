// ore's catalog client for stratadb: a thin layer over stratadb's own
// client (@wonbyte/stratadb-client, vendored as a tarball under vendor/),
// shaped to what the catalog needs:
//
//   get     a value and its version, or null
//   put     conditional on a version (ifMatch) or on absence (create)
//   delete  likewise conditional; succeeds when the key is absent
//   list    one page of a prefix (a whole hash tag)
//   commit  reads (versions, or null for "absent") and writes, atomically
//
// The concurrency story of the catalog is two answers: a failed condition
// (412) and a commit whose read set changed (409 "transaction_conflict").
// Both become StrataConflict, which withRetry retries from scratch. Every
// other error becomes an HttpError whose message never carries stratadb's
// wording (that travels in `detail`, for the log only).
//
// Retries of a 503, a 429, a lost connection or a stalled attempt are the
// client's: each write keeps one idempotency key for all its attempts, so
// a write whose answer was lost replays instead of conflicting with
// itself. A Retry-After longer than MAX_RETRY_WAIT_MS is not waited out in
// a request: it is passed up as a 503 with that Retry-After.
//
// Requests go through a Fetcher: in production the service binding to the
// stratadb Worker, in tests an in-process fake. Each request names the
// kind of work it serves in x-stratadb-caller ("web", "queue", "cron"),
// so stratadb's metrics tell background work from what users wait for.

import { Strata, StrataError } from "@wonbyte/stratadb-client";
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
// is passed to the caller. All three are the stratadb client's options.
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
export type StrataCaller = "web" | "queue" | "cron" | "ci";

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
  readonly #db: Strata;

  constructor(
    fetcher: Fetcher,
    token: string,
    base = "https://stratadb",
    options: {
      readonly timeoutMs?: number;
      readonly caller?: StrataCaller;
    } = {},
  ) {
    this.#db = new Strata({
      token,
      url: base,
      binding: { fetch: (request) => fetcher.fetch(request) },
      ...(options.caller === undefined ? {} : { caller: options.caller }),
      retries: ATTEMPTS - 1,
      retryBaseMs: 100,
      retryMaxMs: MAX_RETRY_WAIT_MS,
      maxRetryAfterMs: MAX_RETRY_WAIT_MS,
      timeoutMs: options.timeoutMs ?? ATTEMPT_TIMEOUT_MS,
    });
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
    const read = await call("read", () => this.#db.kv.get(key));
    return read === null
      ? null
      : { value: read.value, version: checkedVersion(read.version) };
  }

  // Writes a value. `ifMatch` makes the write conditional on the current
  // version; `create: true` makes it conditional on the key being absent;
  // `ttlSeconds` has stratadb delete it that long after.
  // Both answer with StrataConflict when the condition fails.
  async put(
    key: string,
    value: string,
    options: { ifMatch?: number; create?: boolean; ttlSeconds?: number } = {},
  ): Promise<number> {
    StrataClient.#checkKey(key);
    StrataClient.#checkValue(value);
    const written = await call(
      "write",
      () =>
        this.#db.kv.put(key, value, {
          ...(options.ifMatch === undefined
            ? {}
            : { ifVersion: options.ifMatch }),
          ...(options.create === true ? { ifAbsent: true } : {}),
          ...(options.ttlSeconds === undefined
            ? {}
            : { ttlSeconds: options.ttlSeconds }),
        }),
      key,
    );
    return checkedVersion(written.version);
  }

  async delete(key: string, options: { ifMatch?: number } = {}): Promise<void> {
    StrataClient.#checkKey(key);
    await call(
      "delete",
      () =>
        this.#db.kv.delete(
          key,
          options.ifMatch === undefined ? {} : { ifVersion: options.ifMatch },
        ),
      key,
    );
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
    const page = await call("listing", () =>
      this.#db.kv.list(prefix, {
        ...(options.after === undefined ? {} : { after: options.after }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(options.values === false ? { values: false } : {}),
      }),
    );
    return {
      items: page.items.map((item) => ({
        key: item.key,
        value: item.value ?? null,
        version: item.version ?? 0,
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
    await call("transaction commit", () =>
      this.#db.transactions.commit({ reads, writes }, { idempotencyKey }),
    );
  }
}

// Runs one client call, turning its failures into ore's: StrataConflict
// for a failed condition (on `key`) or a changed read set, HttpError for
// the rest.
async function call<T>(
  operation: string,
  run: () => Promise<T>,
  key?: string,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw translate(error, operation, key);
  }
}

function translate(error: unknown, operation: string, key?: string): Error {
  if (!(error instanceof StrataError)) {
    // No answer after every attempt (a lost connection, a timeout), or a
    // request that cannot succeed (a Worker out of subrequests).
    return new HttpError(
      "unavailable",
      "catalog unavailable",
      { "retry-after": "1" },
      `catalog ${operation}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (error.status === 0)
    // The client's own failure: no answer after every attempt (network,
    // timeout). The outcome of a write is unknown; the caller retries it
    // with the same idempotency key.
    return new HttpError(
      "unavailable",
      "catalog unavailable",
      { "retry-after": "1" },
      `catalog ${operation}: ${error.code}: ${error.reason}`,
    );
  const detail = `catalog ${operation} answered ${error.status} ${error.code}: ${error.reason}`;
  if (error.status === 412 && key !== undefined)
    return new StrataConflict(`version conflict on ${key}`);
  // Only a changed read set is retried; any other named 409 (a reused
  // idempotency key above all) is reported as it is. stratadb's commit
  // route names every 409; one without a code is not stratadb's wording,
  // and is left to the conflict retry.
  if (
    error.status === 409 &&
    (error.code === "transaction_conflict" || error.code === "http_error")
  )
    return new StrataConflict("transaction conflict");
  if (error.status === 503 || error.status === 429)
    return new HttpError(
      "unavailable",
      "catalog is busy",
      {
        "retry-after": String(Math.max(1, Math.ceil(error.retryAfter ?? 1))),
      },
      detail,
    );
  if (error.status === 401 || error.status === 403)
    return new HttpError(
      "internal",
      "internal error",
      {},
      `catalog rejected the Worker's credentials (${error.status})`,
    );
  // A key sent again with another body: the caller's own mistake, which
  // no retry fixes. Internal, so nothing up the stack retries it.
  if (error.code === "idempotency_conflict")
    return new HttpError("internal", "internal error", {}, detail);
  if (error.status === 413)
    return new HttpError(
      "unprocessable",
      "the record is too large to store",
      {},
      detail,
    );
  if (error.status === 400 || error.status === 422)
    return new HttpError("internal", "internal error", {}, detail);
  return new HttpError("upstream_error", "catalog failed", {}, detail);
}

function checkedVersion(version: number): number {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new HttpError(
      "upstream_error",
      "catalog failed",
      {},
      `catalog answered without a valid version: ${version}`,
    );
  }
  return version;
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
    "concurrent_change",
  );
}
