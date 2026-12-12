// An in-memory stand-in for stratadb's HTTP API, implementing exactly the
// behaviour src/catalog/stratadb.ts relies on. Checked against stratadb's
// source (src/routes-kv.ts, src/routes-transactions.ts, src/kv.ts,
// src/validation.ts):
//
//   GET    /kv/<key>        200 + ETag "<n>", or 404
//   PUT    /kv/<key>        201 created / 200 updated; If-Match "<n>" -> 412
//                           on mismatch; If-None-Match: * -> 412 if present;
//                           a value over 65,536 bytes -> 413
//                           x-stratadb-ttl: <seconds> expires the key then
//                           (an expired key reads as absent everywhere)
//   DELETE /kv/<key>        204 (also when missing); If-Match -> 412
//   Writes and commits replay their stored outcome for a repeated
//   Idempotency-Key and the same request (200 + Idempotent-Replayed: true
//   for a put), and answer 409 idempotency_conflict for another request;
//   only applied writes are stored (a refused condition is checked again)
//   GET    /kv?prefix=&after=&limit=&values=  200 { items, next }: keys
//                           starting with the prefix, in key order; the
//                           prefix must hold a whole {hash tag} (400)
//   POST   /transactions/commit  { reads, writes } -> 200 { snapshot };
//                           Idempotency-Key required (400); a read version
//                           must be a number or null (400); at most 64
//                           reads and 16 writes (400); all keys in one slot
//                           (422); a read whose version changed -> 409
//
// Versions are a single counter, which is stricter than stratadb's
// per-slot numbering but indistinguishable to a client. It runs in the
// Node side of the test process as a Miniflare service binding, so the
// Worker under test reaches it through env.STRATADB like production.

interface Entry {
  value: string;
  version: number;
  // Milliseconds since the epoch, for a key written with a TTL.
  expiresAt?: number;
}

const MAX_KEY_BYTES = 512;
const MAX_VALUE_BYTES = 65_536;
const MAX_TXN_READS = 64;
const MAX_TXN_WRITES = 16;

function hashTag(key: string): string {
  const open = key.indexOf("{");
  const close = key.indexOf("}", open + 1);
  return open !== -1 && close !== -1 && close > open + 1
    ? key.slice(open + 1, close)
    : key;
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function error(status: number, code: string, reason: string): Response {
  return Response.json({ error: code, reason, requestId: "fake" }, { status });
}

export class FakeStrataDb {
  readonly #store = new Map<string, Entry>();
  readonly #idempotency = new Map<
    string,
    { status: number; version: number | null; fingerprint: string }
  >();
  readonly #token: string;
  #clock = 0;

  constructor(token: string) {
    this.#token = token;
  }

  // The store without its expired keys, which are dropped as they are
  // met.
  #live(key: string): Entry | undefined {
    const entry = this.#store.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.#store.delete(key);
      return undefined;
    }
    return entry;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${this.#token}`) {
      return error(401, "unauthorized", "bad token");
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith("/kv/")) {
      const key = decodeURIComponent(url.pathname.slice(4));
      if (key.length === 0 || bytes(key) > MAX_KEY_BYTES)
        return error(400, "invalid_request", "bad key");
      if (request.method === "GET") return this.#get(key);
      if (request.method === "PUT") return this.#put(key, request);
      if (request.method === "DELETE") return this.#delete(key, request);
    }
    if (url.pathname === "/kv" && request.method === "GET")
      return this.#list(url.searchParams);
    if (url.pathname === "/transactions/commit" && request.method === "POST")
      return this.#commit(request);
    return error(404, "not_found", "no such route");
  }

  #get(key: string): Response {
    const entry = this.#live(key);
    if (entry === undefined) return error(404, "not_found", "no such key");
    // Whole bytes with their length, not a stream: across the service
    // binding a streamed body under load could arrive cut at its first
    // 8 KiB chunk.
    const body = new TextEncoder().encode(entry.value);
    return new Response(body, {
      status: 200,
      headers: {
        etag: `"${entry.version}"`,
        "content-length": String(body.byteLength),
      },
    });
  }

  #list(params: URLSearchParams): Response {
    const prefix = params.get("prefix") ?? "";
    const open = prefix.indexOf("{");
    const close = prefix.indexOf("}", open + 1);
    if (open === -1 || close <= open + 1)
      return error(400, "invalid_request", "the prefix needs a hash tag");
    const after = params.get("after");
    const limit = Number(params.get("limit") ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      return error(400, "invalid_request", "bad limit");
    const values = params.get("values") !== "false";
    const keys = [...this.#store.keys()]
      .filter(
        (key) =>
          key.startsWith(prefix) &&
          (after === null || key > after) &&
          this.#live(key) !== undefined,
      )
      .sort();
    const page = keys.slice(0, limit);
    return Response.json({
      slot: 0,
      snapshot: this.#clock,
      items: page.map((key) => {
        const entry = this.#store.get(key) as Entry;
        return values
          ? { key, value: entry.value, version: entry.version }
          : { key, version: entry.version };
      }),
      next: keys.length > limit ? (page.at(-1) ?? null) : null,
    });
  }

  #ifMatch(request: Request): number | null | "invalid" {
    const header = request.headers.get("if-match");
    if (header === null) return null;
    const match = /^"(\d+)"$/.exec(header.trim());
    return match === null ? "invalid" : Number(match[1]);
  }

  // A stored outcome for the request's Idempotency-Key: the replay, a
  // conflict for another request under the same key, or null to apply it.
  #replayed(
    request: Request,
    fingerprint: string,
  ): { readonly version: number | null } | Response | null {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey === null) return null;
    const stored = this.#idempotency.get(idempotencyKey);
    if (stored === undefined) return null;
    if (stored.fingerprint !== fingerprint)
      return error(
        409,
        "idempotency_conflict",
        "key reused for another request",
      );
    return { version: stored.version };
  }

  #remember(request: Request, fingerprint: string, version: number): void {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey !== null)
      this.#idempotency.set(idempotencyKey, {
        status: 200,
        version,
        fingerprint,
      });
  }

  async #put(key: string, request: Request): Promise<Response> {
    const value = await request.text();
    if (bytes(value) > MAX_VALUE_BYTES)
      return error(413, "payload_too_large", "value too large");
    const ifMatch = this.#ifMatch(request);
    if (ifMatch === "invalid")
      return error(400, "invalid_request", "If-Match must be a version");
    const ttl = request.headers.get("x-stratadb-ttl");
    if (ttl !== null && !/^[1-9][0-9]*$/.test(ttl))
      return error(400, "invalid_request", "bad TTL");
    const fingerprint = JSON.stringify([
      "put",
      key,
      value,
      ifMatch,
      request.headers.get("if-none-match"),
      ttl,
    ]);
    const replay = this.#replayed(request, fingerprint);
    if (replay instanceof Response) return replay;
    if (replay !== null)
      return Response.json(
        { key, outcome: "updated", version: replay.version },
        {
          status: 200,
          headers: {
            etag: `"${replay.version}"`,
            "idempotent-replayed": "true",
          },
        },
      );
    const existing = this.#live(key);
    if (ifMatch !== null && existing?.version !== ifMatch)
      return error(412, "precondition_failed", "version mismatch");
    if (request.headers.get("if-none-match") === "*" && existing !== undefined)
      return error(412, "precondition_failed", "key exists");
    const version = ++this.#clock;
    this.#store.set(key, {
      value,
      version,
      ...(ttl === null ? {} : { expiresAt: Date.now() + Number(ttl) * 1000 }),
    });
    this.#remember(request, fingerprint, version);
    return Response.json(
      {
        key,
        outcome: existing === undefined ? "created" : "updated",
        version,
      },
      {
        status: existing === undefined ? 201 : 200,
        headers: { etag: `"${version}"` },
      },
    );
  }

  #delete(key: string, request: Request): Response {
    const ifMatch = this.#ifMatch(request);
    if (ifMatch === "invalid")
      return error(400, "invalid_request", "If-Match must be a version");
    const fingerprint = JSON.stringify(["delete", key, ifMatch]);
    const replay = this.#replayed(request, fingerprint);
    if (replay instanceof Response) return replay;
    if (replay !== null) return new Response(null, { status: 204 });
    const existing = this.#live(key);
    if (ifMatch !== null && existing?.version !== ifMatch)
      return error(412, "precondition_failed", "version mismatch");
    this.#store.delete(key);
    this.#remember(request, fingerprint, ++this.#clock);
    return new Response(null, { status: 204 });
  }

  async #commit(request: Request): Promise<Response> {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey === null)
      return error(
        400,
        "invalid_request",
        "the Idempotency-Key header is required",
      );
    const text = await request.text();
    const replay = this.#idempotency.get(idempotencyKey);
    if (replay !== undefined) {
      if (replay.fingerprint !== text)
        return error(
          409,
          "idempotency_conflict",
          "key reused for another transaction",
        );
      return Response.json(
        { snapshot: replay.version },
        { status: replay.status, headers: { "idempotent-replayed": "true" } },
      );
    }
    const body = JSON.parse(text) as {
      reads?: { key: string; version: unknown }[];
      writes?: { key: string; value?: unknown; delete?: unknown }[];
    };
    const reads = body.reads ?? [];
    const writes = body.writes ?? [];
    if (reads.length > MAX_TXN_READS || writes.length > MAX_TXN_WRITES)
      return error(400, "invalid_request", "too many keys in one transaction");
    for (const read of reads) {
      if (read.version !== null && typeof read.version !== "number") {
        return error(
          400,
          "invalid_request",
          "a read version must be a number, or null for an absent key",
        );
      }
    }
    for (const write of writes) {
      if (write.delete !== true && typeof write.value !== "string")
        return error(
          400,
          "invalid_request",
          "a write needs a string value, or delete: true",
        );
      if (
        typeof write.value === "string" &&
        bytes(write.value) > MAX_VALUE_BYTES
      )
        return error(413, "payload_too_large", "value too large");
    }
    const all = [
      ...writes.map((write) => write.key),
      ...reads.map((read) => read.key),
    ];
    if (all.length === 0)
      return error(400, "invalid_request", "at least one key is required");
    if (new Set(all.map(hashTag)).size > 1)
      return error(422, "keys_not_colocated", "keys span slots");
    for (const read of reads) {
      const current = this.#live(read.key)?.version ?? null;
      if (current !== read.version)
        return error(
          409,
          "transaction_conflict",
          `version of ${read.key} changed`,
        );
    }
    const version = ++this.#clock;
    for (const write of writes) {
      if (write.delete === true) this.#store.delete(write.key);
      else
        this.#store.set(write.key, { value: write.value as string, version });
    }
    this.#idempotency.set(idempotencyKey, {
      status: 200,
      version,
      fingerprint: text,
    });
    return Response.json({ snapshot: version });
  }
}
