// A typed client for stratadb's HTTP API, the subset ore uses:
//
//   GET    /kv/<key>                 value + ETag (the version)
//   PUT    /kv/<key>                 If-Match / If-None-Match conditions
//   DELETE /kv/<key>
//   POST   /transactions/read        consistent multi-key read of one slot
//   POST   /transactions/commit      validated read set, atomic writes
//
// stratadb versions every key and refuses a conditional write whose
// version no longer matches (412), and a commit whose read set changed
// (409). Those two answers are the whole concurrency story of the catalog:
// every update is read-modify-write under a version, retried on conflict.
//
// Requests go through a Fetcher: in production the service binding to the
// stratadb Worker, in tests an in-process fake. The host of the URL is
// meaningless over a service binding and is fixed to "stratadb".

import { HttpError } from "../errors";

export interface Versioned<T> {
  readonly value: T;
  readonly version: string;
}

export interface ReadItem {
  readonly key: string;
  readonly value: string | null;
  readonly version: string | null;
}

export interface ReadResult {
  readonly snapshot: number;
  readonly items: readonly ReadItem[];
}

export interface CommitRead {
  readonly key: string;
  // null means "the key must still be absent".
  readonly version: string | null;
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

// stratadb's documented limits; the client refuses to send what the server
// would refuse, with a clearer message.
export const MAX_KEY_BYTES = 512;
export const MAX_VALUE_BYTES = 65_536;

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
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
        `catalog unreachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status === 503 || response.status === 429) {
      await response.body?.cancel();
      throw new HttpError("unavailable", "catalog is busy", {
        "retry-after": response.headers.get("retry-after") ?? "1",
      });
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new HttpError(
        "internal",
        "catalog rejected the Worker's credentials",
      );
    }
    return response;
  }

  static #checkKey(key: string): void {
    if (new TextEncoder().encode(key).byteLength > MAX_KEY_BYTES) {
      throw new HttpError("unprocessable", "catalog key too long");
    }
  }

  static #checkValue(value: string): void {
    if (new TextEncoder().encode(value).byteLength > MAX_VALUE_BYTES) {
      throw new HttpError("unprocessable", "catalog value too large");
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
    if (response.status !== 200) {
      throw await unexpected(response, "read");
    }
    const version = response.headers.get("etag");
    if (version === null) {
      throw new HttpError("upstream_error", "catalog read without a version");
    }
    return { value: await response.text(), version: stripQuotes(version) };
  }

  // Writes a value. `ifMatch` makes the write conditional on the current
  // version; `create: true` makes it conditional on the key being absent.
  // Both answer with StrataConflict when the condition fails.
  async put(
    key: string,
    value: string,
    options: {
      ifMatch?: string;
      create?: boolean;
      idempotencyKey?: string;
    } = {},
  ): Promise<string> {
    StrataClient.#checkKey(key);
    StrataClient.#checkValue(value);
    const headers: Record<string, string> = {
      "content-type": "text/plain; charset=utf-8",
    };
    if (options.ifMatch !== undefined)
      headers["if-match"] = `"${options.ifMatch}"`;
    if (options.create === true) headers["if-none-match"] = "*";
    headers["idempotency-key"] = options.idempotencyKey ?? crypto.randomUUID();
    const response = await this.#request(
      "PUT",
      `/kv/${encodeURIComponent(key)}`,
      { body: value, headers },
    );
    if (response.status === 412) {
      await response.body?.cancel();
      throw new StrataConflict(`version conflict on ${key}`);
    }
    if (response.status !== 200 && response.status !== 201) {
      throw await unexpected(response, "write");
    }
    await response.body?.cancel();
    const version = response.headers.get("etag");
    if (version === null) {
      throw new HttpError("upstream_error", "catalog write without a version");
    }
    return stripQuotes(version);
  }

  async delete(key: string, options: { ifMatch?: string } = {}): Promise<void> {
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
    if (response.status !== 204 && response.status !== 404) {
      throw await unexpected(response, "delete");
    }
    await response.body?.cancel();
  }

  // Reads several keys of one slot (shared hash tag) at one snapshot.
  async read(keys: readonly string[]): Promise<ReadResult> {
    for (const key of keys) StrataClient.#checkKey(key);
    const response = await this.#request("POST", "/transactions/read", {
      body: JSON.stringify({ keys }),
      headers: { "content-type": "application/json" },
    });
    if (response.status !== 200) {
      throw await unexpected(response, "transaction read");
    }
    return (await response.json()) as ReadResult;
  }

  // Applies writes atomically if every listed read is still at its
  // version. The idempotency key makes a retried commit safe.
  async commit(
    reads: readonly CommitRead[],
    writes: readonly CommitWrite[],
    idempotencyKey = crypto.randomUUID(),
  ): Promise<void> {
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
    if (response.status !== 200) {
      throw await unexpected(response, "transaction commit");
    }
    await response.body?.cancel();
  }
}

function stripQuotes(etag: string): string {
  return etag.startsWith('"') && etag.endsWith('"') ? etag.slice(1, -1) : etag;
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
  if (response.status === 422 || response.status === 400) {
    return new HttpError("internal", `catalog refused a ${operation}${reason}`);
  }
  return new HttpError(
    "upstream_error",
    `catalog ${operation} failed with ${response.status}${reason}`,
  );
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
  }
  throw new HttpError(
    "conflict",
    `catalog update kept conflicting: ${lastError instanceof Error ? lastError.message : "unknown"}`,
  );
}
