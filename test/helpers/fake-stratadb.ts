// An in-memory stand-in for stratadb's HTTP API, implementing exactly the
// behaviour src/catalog/stratadb.ts relies on (README "API reference"):
//
//   GET    /kv/<key>        200 + ETag, or 404
//   PUT    /kv/<key>        201 created / 200 updated; If-Match -> 412 on
//                           mismatch; If-None-Match: * -> 412 if present;
//                           Idempotency-Key replays the stored result
//   DELETE /kv/<key>        204 (also when missing); If-Match -> 412
//   POST   /transactions/read    { keys } -> { snapshot, items }
//   POST   /transactions/commit  { reads, writes } -> 200, or 409 when a
//                           read's version no longer matches; all keys of
//                           one call must share a hash tag (422)
//
// Versions are a single counter, which is stricter than stratadb's
// per-slot numbering but indistinguishable to a client. It runs in the
// Node side of the test process as a Miniflare service binding, so the
// Worker under test reaches it through env.STRATADB like production.

interface Entry {
  value: string;
  version: number;
}

function hashTag(key: string): string {
  const open = key.indexOf("{");
  const close = key.indexOf("}", open + 1);
  return open !== -1 && close !== -1 && close > open + 1
    ? key.slice(open + 1, close)
    : key;
}

function etag(version: number): string {
  return `"${version}"`;
}

function parseIfMatch(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim().replace(/^"|"$/g, "");
  const version = Number.parseInt(trimmed, 10);
  return Number.isNaN(version) ? -1 : version;
}

export class FakeStrataDb {
  readonly #store = new Map<string, Entry>();
  readonly #idempotency = new Map<
    string,
    { status: number; version: number | null }
  >();
  readonly #token: string;
  #clock = 0;
  // Counts requests, so tests can assert that caching avoided a round trip.
  requests = 0;

  constructor(token: string) {
    this.#token = token;
  }

  reset(): void {
    this.#store.clear();
    this.#idempotency.clear();
    this.requests = 0;
  }

  get(key: string): string | null {
    return this.#store.get(key)?.value ?? null;
  }

  async fetch(request: Request): Promise<Response> {
    this.requests += 1;
    if (request.headers.get("authorization") !== `Bearer ${this.#token}`) {
      return Response.json(
        { error: "unauthorized", reason: "bad token" },
        { status: 401 },
      );
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith("/kv/")) {
      const key = decodeURIComponent(url.pathname.slice(4));
      if (request.method === "GET") return this.#get(key);
      if (request.method === "PUT") return this.#put(key, request);
      if (request.method === "DELETE") return this.#delete(key, request);
    }
    if (url.pathname === "/transactions/read" && request.method === "POST")
      return this.#read(request);
    if (url.pathname === "/transactions/commit" && request.method === "POST")
      return this.#commit(request);
    return Response.json(
      { error: "not_found", reason: "no such route" },
      { status: 404 },
    );
  }

  #get(key: string): Response {
    const entry = this.#store.get(key);
    if (entry === undefined)
      return Response.json(
        { error: "not_found", reason: "no such key" },
        { status: 404 },
      );
    return new Response(entry.value, {
      status: 200,
      headers: {
        etag: etag(entry.version),
        "x-stratadb-snapshot": String(this.#clock),
      },
    });
  }

  async #put(key: string, request: Request): Promise<Response> {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey !== null) {
      const replay = this.#idempotency.get(idempotencyKey);
      if (replay !== undefined) {
        return new Response(null, {
          status: replay.status,
          headers: {
            "idempotent-replayed": "true",
            ...(replay.version !== null ? { etag: etag(replay.version) } : {}),
          },
        });
      }
    }
    const value = await request.text();
    if (new TextEncoder().encode(value).byteLength > 65_536) {
      return Response.json(
        { error: "payload_too_large", reason: "value too large" },
        { status: 413 },
      );
    }
    const existing = this.#store.get(key);
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    if (
      ifMatch !== null &&
      (existing === undefined || existing.version !== ifMatch)
    ) {
      return Response.json(
        { error: "precondition_failed", reason: "version mismatch" },
        { status: 412 },
      );
    }
    if (
      request.headers.get("if-none-match") === "*" &&
      existing !== undefined
    ) {
      return Response.json(
        { error: "precondition_failed", reason: "key exists" },
        { status: 412 },
      );
    }
    const version = ++this.#clock;
    this.#store.set(key, { value, version });
    const status = existing === undefined ? 201 : 200;
    if (idempotencyKey !== null)
      this.#idempotency.set(idempotencyKey, { status, version });
    return new Response(null, { status, headers: { etag: etag(version) } });
  }

  #delete(key: string, request: Request): Response {
    const existing = this.#store.get(key);
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    if (
      ifMatch !== null &&
      (existing === undefined || existing.version !== ifMatch)
    ) {
      return Response.json(
        { error: "precondition_failed", reason: "version mismatch" },
        { status: 412 },
      );
    }
    this.#store.delete(key);
    return new Response(null, { status: 204 });
  }

  async #read(request: Request): Promise<Response> {
    const body = (await request.json()) as { keys: string[] };
    const tags = new Set(body.keys.map(hashTag));
    if (tags.size > 1)
      return Response.json(
        { error: "unprocessable", reason: "keys span slots" },
        { status: 422 },
      );
    const items = body.keys.map((key) => {
      const entry = this.#store.get(key);
      return {
        key,
        value: entry?.value ?? null,
        version: entry === undefined ? null : String(entry.version),
      };
    });
    return Response.json({ snapshot: this.#clock, items });
  }

  async #commit(request: Request): Promise<Response> {
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey === null)
      return Response.json(
        { error: "bad_request", reason: "Idempotency-Key required" },
        { status: 400 },
      );
    const replay = this.#idempotency.get(idempotencyKey);
    if (replay !== undefined)
      return new Response(null, {
        status: replay.status,
        headers: { "idempotent-replayed": "true" },
      });
    const body = (await request.json()) as {
      reads: { key: string; version: string | null }[];
      writes: (
        { key: string; value: string } | { key: string; delete: true }
      )[];
    };
    const tags = new Set(
      [...body.reads, ...body.writes].map((item) => hashTag(item.key)),
    );
    if (tags.size > 1)
      return Response.json(
        { error: "unprocessable", reason: "keys span slots" },
        { status: 422 },
      );
    for (const read of body.reads) {
      const entry = this.#store.get(read.key);
      const current = entry === undefined ? null : String(entry.version);
      if (current !== read.version) {
        return Response.json(
          { error: "conflict", reason: `version of ${read.key} changed` },
          { status: 409 },
        );
      }
    }
    const version = ++this.#clock;
    for (const write of body.writes) {
      if ("delete" in write) this.#store.delete(write.key);
      else this.#store.set(write.key, { value: write.value, version });
    }
    this.#idempotency.set(idempotencyKey, { status: 200, version: null });
    return Response.json({ snapshot: version });
  }
}
