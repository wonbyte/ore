// Retries against stratadb (src/catalog/stratadb.ts, over stratadb's own
// client): a 503, a 429 or a lost connection is retried with the same idempotency key, so a write
// whose answer was lost replays instead of conflicting with itself; and a
// 409 is a conflict only when stratadb says the read set changed.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  type Fetcher,
  StrataClient,
  StrataConflict,
  withRetry,
} from "../src/catalog/stratadb";
import { HttpError } from "../src/errors";

let counter = 0;
const unique = (prefix: string) =>
  `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;

const busy = (retryAfter = "0") =>
  Response.json(
    {
      error: "unavailable",
      reason:
        "the request could not be completed and its outcome is unknown; retry with the same idempotency key",
      requestId: "t",
    },
    { status: 503, headers: { "retry-after": retryAfter } },
  );

// Forwards to the fake stratadb, after `plan` decides what each attempt
// does: "ok" forwards, "lost" forwards and then answers 503 (applied, the
// answer lost), "busy" answers 503 without forwarding, "dropped" forwards
// and then throws (a connection cut after the write). Records each
// request's method and idempotency key.
function flaky(plan: (attempt: number, request: Request) => string): {
  fetcher: Fetcher;
  sent: { method: string; key: string | null }[];
} {
  const sent: { method: string; key: string | null }[] = [];
  const fetcher: Fetcher = {
    async fetch(input, init) {
      const request = new Request(input, init);
      sent.push({
        method: request.method,
        key: request.headers.get("idempotency-key"),
      });
      const step = plan(sent.length, request);
      if (step === "busy") return busy();
      const response = await env.STRATADB.fetch(request);
      if (step === "lost") {
        await response.body?.cancel();
        return busy();
      }
      if (step === "dropped") {
        await response.body?.cancel();
        throw new Error("network connection lost");
      }
      return response;
    },
  };
  return { fetcher, sent };
}

const direct = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);

describe("stratadb retries", () => {
  it("replays a create whose answer was lost instead of calling it taken", async () => {
    const key = `{${unique("r")}}:a`;
    const { fetcher, sent } = flaky((n) => (n === 1 ? "lost" : "ok"));
    const client = new StrataClient(fetcher, env.STRATADB_TOKEN);
    const version = await client.put(key, "one", { create: true });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(await direct.get(key)).toEqual({ value: "one", version });
    // A new request is a new key: now it really exists.
    await expect(
      client.put(key, "two", { create: true }),
    ).rejects.toBeInstanceOf(StrataConflict);
  });

  it("creates a user whose writes all lost their answers", async () => {
    const login = unique("u");
    const { fetcher, sent } = flaky((_, request) =>
      request.method === "PUT" &&
      sent.filter((each) => each.method === "PUT").length % 2 === 1
        ? "lost"
        : "ok",
    );
    const catalog = new Catalog(new StrataClient(fetcher, env.STRATADB_TOKEN));
    const user = {
      login,
      name: login,
      email: `${login}@example.com`,
      createdAt: new Date().toISOString(),
      siteAdmin: false,
    };
    await catalog.createUser(user);
    expect(await catalog.getUser(login)).toMatchObject({ login });
    // The name reservation, the profile and the directory entry: three
    // writes, each sent twice under one key.
    const puts = sent.filter((each) => each.method === "PUT");
    expect(puts).toHaveLength(6);
    expect(puts[1]!.key).toBe(puts[0]!.key);
    expect(puts[3]!.key).toBe(puts[2]!.key);
    expect(puts[5]!.key).toBe(puts[4]!.key);
    expect(new Set([puts[0]!.key, puts[2]!.key, puts[4]!.key]).size).toBe(3);
    // The directory is shared by every test file, so page through it: one
    // page of 1000 may not reach this login once the suite has made more.
    let found = false;
    let after: string | undefined;
    for (;;) {
      const page = await catalog.listDirectory(after, 1000);
      if (page.logins.includes(login)) found = true;
      if (found || page.next === null) break;
      after = page.next;
    }
    expect(found).toBe(true);
  });

  it("replays a commit whose answer was lost, and retries one never applied", async () => {
    const tag = unique("c");
    const lost = flaky((n) => (n === 1 ? "lost" : "ok"));
    await new StrataClient(lost.fetcher, env.STRATADB_TOKEN).commit(
      [{ key: `{${tag}}:a`, version: null }],
      [{ key: `{${tag}}:a`, value: "1" }],
    );
    // Without the replay, the second attempt's read (absent) would fail.
    expect(lost.sent).toHaveLength(2);
    expect(lost.sent[1]!.key).toBe(lost.sent[0]!.key);
    expect((await direct.get(`{${tag}}:a`))?.value).toBe("1");

    const turnedAway = flaky((n) => (n <= 2 ? "busy" : "ok"));
    await new StrataClient(turnedAway.fetcher, env.STRATADB_TOKEN).commit(
      [],
      [{ key: `{${tag}}:b`, value: "2" }],
    );
    expect(turnedAway.sent).toHaveLength(3);
    expect(new Set(turnedAway.sent.map((each) => each.key)).size).toBe(1);
    expect((await direct.get(`{${tag}}:b`))?.value).toBe("2");
  });

  it("retries a delete after a dropped connection", async () => {
    const key = `{${unique("d")}}:a`;
    const version = await direct.put(key, "x", { create: true });
    const { fetcher, sent } = flaky((n) => (n === 1 ? "dropped" : "ok"));
    // Conditional: a second, fresh delete would find the key gone and
    // still succeed, but the replay must not answer 412.
    await new StrataClient(fetcher, env.STRATADB_TOKEN).delete(key, {
      ifMatch: version,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(await direct.get(key)).toBeNull();
  });

  it("gives up after its attempts, or at once on a long Retry-After", async () => {
    const always = flaky(() => "busy");
    const error = (await new StrataClient(always.fetcher, "t")
      .get("{x}:y")
      .catch((caught: unknown) => caught)) as HttpError;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe("unavailable");
    expect(always.sent).toHaveLength(4);

    let calls = 0;
    const readOnly = new StrataClient(
      {
        fetch: async () => {
          calls += 1;
          return busy("30");
        },
      },
      "t",
    );
    const long = (await readOnly
      .put("{x}:y", "v")
      .catch((caught: unknown) => caught)) as HttpError;
    expect(long.code).toBe("unavailable");
    expect(long.headers["retry-after"]).toBe("30");
    expect(calls).toBe(1);
  });

  it("retries a stalled attempt, and waits at least the Retry-After", async () => {
    const key = `{${unique("t")}}:a`;
    let calls = 0;
    const client = new StrataClient(
      {
        fetch: (input, init) => {
          calls += 1;
          const request = new Request(input, init);
          // Later attempts reach stratadb without the 50 ms timeout, which
          // a loaded test run can outlast.
          if (calls > 1)
            return env.STRATADB.fetch(new Request(request, { signal: null }));
          // The first attempt never answers: only its timeout ends it.
          return new Promise((_, reject) => {
            request.signal.addEventListener("abort", () =>
              reject(new DOMException("timed out", "TimeoutError")),
            );
          });
        },
      },
      env.STRATADB_TOKEN,
      undefined,
      { timeoutMs: 50 },
    );
    await client.put(key, "v", { create: true });
    expect(calls).toBe(2);

    const times: number[] = [];
    const paced = new StrataClient(
      {
        fetch: async (input, init) => {
          times.push(Date.now());
          return times.length === 1
            ? busy("1")
            : env.STRATADB.fetch(input, init);
        },
      },
      env.STRATADB_TOKEN,
    );
    await paced.get(key);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1000);
  });

  it("fails at once on a request that cannot succeed when sent again", async () => {
    for (const thrown of [new Error("Too many subrequests.")]) {
      let calls = 0;
      const client = new StrataClient(
        {
          fetch: async () => {
            calls += 1;
            throw thrown;
          },
        },
        "t",
      );
      await expect(client.get("{x}:y")).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(calls).toBe(1);
    }
  });

  it("never retries a reused idempotency key, and retries only a changed read set", async () => {
    const tag = unique("i");
    const key = `idem-${tag}`;
    await direct.commit([], [{ key: `{${tag}}:a`, value: "1" }], key);
    // The same key with the same body replays.
    await direct.commit([], [{ key: `{${tag}}:a`, value: "1" }], key);
    let attempts = 0;
    const reused = await withRetry(5, async () => {
      attempts += 1;
      await direct.commit([], [{ key: `{${tag}}:a`, value: "2" }], key);
    }).catch((caught: unknown) => caught);
    expect(reused).toBeInstanceOf(HttpError);
    expect(reused).not.toBeInstanceOf(StrataConflict);
    expect((reused as HttpError).code).toBe("internal");
    expect((reused as HttpError).detail).toMatch(/idempotency_conflict/);
    expect(attempts).toBe(1);
    expect((await direct.get(`{${tag}}:a`))?.value).toBe("1");

    // A stale read is a conflict, retried until withRetry gives up.
    attempts = 0;
    const stale = await withRetry(3, async () => {
      attempts += 1;
      await direct.commit(
        [{ key: `{${tag}}:a`, version: 0 }],
        [{ key: `{${tag}}:a`, value: "3" }],
      );
    }).catch((caught: unknown) => caught);
    expect((stale as HttpError).code).toBe("conflict");
    expect(attempts).toBe(3);

    // Any other 409 is neither a conflict nor retried.
    const other = new StrataClient(
      {
        fetch: async () =>
          Response.json(
            { error: "rebalance_in_progress", reason: "r", requestId: "t" },
            { status: 409 },
          ),
      },
      "t",
    );
    const odd = await other
      .commit([], [{ key: "{x}:y", value: "v" }])
      .catch((caught: unknown) => caught);
    expect(odd).not.toBeInstanceOf(StrataConflict);
    expect((odd as HttpError).code).toBe("upstream_error");

    // A 409 that names nothing is left to the conflict retry, as before.
    const bare = new StrataClient(
      { fetch: async () => new Response("conflict", { status: 409 }) },
      "t",
    );
    await expect(
      bare.commit([], [{ key: "{x}:y", value: "v" }]),
    ).rejects.toBeInstanceOf(StrataConflict);
  });

  it("reports a reused key on a single write as internal", async () => {
    const key = `{${unique("w")}}:a`;
    const client = new StrataClient(
      {
        fetch: (input, init) => {
          const request = new Request(input, init);
          const headers = new Headers(request.headers);
          headers.set("idempotency-key", `fixed-${key}`);
          return env.STRATADB.fetch(new Request(request, { headers }));
        },
      },
      env.STRATADB_TOKEN,
    );
    await client.put(key, "1");
    const error = (await client
      .put(key, "2")
      .catch((caught: unknown) => caught)) as HttpError;
    expect(error).not.toBeInstanceOf(StrataConflict);
    expect(error.code).toBe("internal");
  });
});

describe("caller tag", () => {
  it("names the kind of work in x-stratadb-caller when given one", async () => {
    const seen: (string | null)[] = [];
    const recording: Fetcher = {
      async fetch(input, init) {
        const request = new Request(input, init);
        seen.push(request.headers.get("x-stratadb-caller"));
        return env.STRATADB.fetch(request);
      },
    };
    const key = `{${unique("c")}}:a`;
    await new StrataClient(recording, env.STRATADB_TOKEN, undefined, {
      caller: "cron",
    }).get(key);
    await new StrataClient(recording, env.STRATADB_TOKEN).get(key);
    expect(seen).toEqual(["cron", null]);
  });
});
