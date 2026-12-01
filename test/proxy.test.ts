// The git proxy end to end inside workerd: real pkt-line requests go
// through the Worker to the Artifacts simulator, and the result is
// verified through the Artifacts binding, the catalog and the outbox.

import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  concatBytes,
  decodeText,
  encodePkt,
  FLUSH_PKT,
  PktReader,
} from "../src/pktline";
import { artifactsRepoName } from "../src/catalog/model";
import type { PushEvent } from "../src/events/push";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { gzip, pushBody, ZERO } from "./helpers/push";

async function lines(response: Response): Promise<string[]> {
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const out: string[] = [];
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    out.push(
      pkt.kind === "data"
        ? decodeText(pkt.payload).replace(/\n$/, "")
        : `<${pkt.kind}>`,
    );
  }
  return out;
}

// Strips side-band band 1 and returns the report lines; also returns the
// largest side-band packet seen, to check framing.
async function report(
  response: Response,
): Promise<{ lines: string[]; largestPacket: number }> {
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const inner: Uint8Array[] = [];
  let largestPacket = 0;
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind === "data") {
      largestPacket = Math.max(largestPacket, pkt.payload.byteLength + 4);
      if (pkt.payload[0] === 1) inner.push(pkt.payload.subarray(1));
    }
  }
  const innerReader = new PktReader(new Blob(inner).stream());
  const out: string[] = [];
  for (;;) {
    const pkt = await innerReader.next();
    if (pkt.kind === "eof" || pkt.kind === "flush") break;
    if (pkt.kind === "data")
      out.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return { lines: out, largestPacket };
}

async function reportLines(response: Response): Promise<string[]> {
  return (await report(response)).lines;
}

async function pushCommit(
  owner: string,
  repo: string,
  token: string,
  message = "first",
  parent?: string,
  ref = "refs/heads/main",
) {
  const change = await simpleCommit(
    "README.md",
    `# ${message}\n`,
    message,
    parent,
  );
  const body = await pushBody(
    [{ ref, oldOid: parent ?? ZERO, newOid: change.commitOid }],
    change.objects,
  );
  const response = await call(
    "POST",
    `/${owner}/${repo}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: body,
    },
  );
  return { response, commitOid: change.commitOid };
}

// Delivers whatever the repository's outbox holds to the queue now, rather
// than waiting for the alarm to fire on its own.
async function flushOutbox(owner: string, name: string): Promise<void> {
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

describe("git smart HTTP proxy", () => {
  it("challenges anonymous callers of private repositories and hides their existence", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const anonymous = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
    );
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe('Basic realm="ore"');
    const missing = await call(
      "GET",
      `/${owner.login}/does-not-exist.git/info/refs?service=git-upload-pack`,
    );
    expect(missing.status).toBe(401);
    const outsider = await createUser();
    const hidden = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: basic(outsider.token) } },
    );
    expect(hidden.status).toBe(404);
    expect(
      (
        await call("GET", `/${owner.login}/${name}.git/info/refs`, {
          headers: { authorization: basic(owner.token) },
        })
      ).status,
    ).toBe(404);
  });

  it("advertises refs for v1 and v2, serves ls-refs, and records the push through the outbox", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, unique("p"), { visibility: "public" });
    const empty = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
    );
    expect(empty.status).toBe(200);
    expect(empty.headers.get("content-type")).toBe(
      "application/x-git-upload-pack-advertisement",
    );
    expect(empty.headers.get("cache-control")).toContain("no-cache");
    expect((await lines(empty))[0]).toBe("# service=git-upload-pack");

    const { response, commitOid } = await pushCommit(
      owner.login,
      name,
      owner.token,
    );
    expect(response.status).toBe(200);
    expect(await reportLines(response)).toEqual([
      "unpack ok",
      "ok refs/heads/main",
    ]);

    const v2 = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
      { headers: { "git-protocol": "version=2" } },
    );
    expect((await lines(v2))[0]).toBe("version 2");

    const lsRefs = concatBytes([
      encodePkt("command=ls-refs\n"),
      encodePkt("agent=ore-test\n"),
      new TextEncoder().encode("0001"),
      encodePkt("ref-prefix refs/heads/\n"),
      FLUSH_PKT,
    ]);
    const refs = await call(
      "POST",
      `/${owner.login}/${name}.git/git-upload-pack`,
      {
        headers: {
          "git-protocol": "version=2",
          "content-type": "application/x-git-upload-pack-request",
        },
        rawBody: lsRefs,
      },
    );
    expect(refs.status).toBe(200);
    expect(await lines(refs)).toContain(`${commitOid} refs/heads/main`);

    // The object really is in Artifacts, readable through the binding.
    using repo = await env.ARTIFACTS.get(artifactsRepoName(owner.login, name));
    const file = await repo.readFile({ ref: "main", path: "README.md" });
    expect(await file?.text()).toBe("# first\n");

    // The event is durable in the outbox; once delivered, the consumer
    // records it in the history and lastPushAt.
    await flushOutbox(owner.login, name);
    const pushes = await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
          token: owner.token,
        })
      ).json()) as { pushes: { after: string }[] };
      return body.pushes.length > 0 ? body.pushes : undefined;
    });
    expect(pushes[0]?.after).toBe(commitOid);
    expect(
      await (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
        })
      ).json(),
    ).toMatchObject({ lastPushAt: expect.any(String) });
  });

  it("answers git's postBuffer probe with 200 for writers only", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const probe = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: FLUSH_PKT,
      },
    );
    expect(probe.status).toBe(200);
    expect(probe.headers.get("content-type")).toBe(
      "application/x-git-receive-pack-result",
    );
    expect((await probe.arrayBuffer()).byteLength).toBe(0);
    // The probe is still authenticated and authorised.
    expect(
      (
        await call("POST", `/${owner.login}/${name}.git/git-receive-pack`, {
          rawBody: FLUSH_PKT,
        })
      ).status,
    ).toBe(401);
    const reader = await createUser();
    expect(
      (
        await call("POST", `/${owner.login}/${name}.git/git-receive-pack`, {
          headers: { authorization: basic(reader.token) },
          rawBody: FLUSH_PKT,
        })
      ).status,
    ).toBe(404);
  });

  it("forwards a push body of unknown length (chunked, as git sends after a probe)", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const change = await simpleCommit(
      "big.bin",
      "x".repeat(2 * 1024 * 1024),
      "big",
    );
    const body = await pushBody(
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: change.commitOid }],
      change.objects,
    );
    // A stream with no declared length, delivered in small pieces.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < body.byteLength; offset += 16 * 1024)
          controller.enqueue(body.slice(offset, offset + 16 * 1024));
        controller.close();
      },
    });
    const response = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: stream,
      },
    );
    expect(response.status).toBe(200);
    expect(await reportLines(response)).toEqual([
      "unpack ok",
      "ok refs/heads/main",
    ]);
  });

  it("serves commits and file contents through the API after a push, never as active content", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await pushCommit(owner.login, name, owner.token, "first");
    const second = await pushCommit(
      owner.login,
      name,
      owner.token,
      "second",
      first.commitOid,
    );
    expect(await reportLines(second.response)).toEqual([
      "unpack ok",
      "ok refs/heads/main",
    ]);
    const commits = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/commits?limit=10`, {
        token: owner.token,
      })
    ).json()) as { commits: { message: string }[] };
    expect(commits.commits.map((commit) => commit.message)).toEqual([
      "second",
      "first",
    ]);
    const contents = await call(
      "GET",
      `/api/repos/${owner.login}/${name}/contents/README.md?ref=${first.commitOid}`,
      { token: owner.token },
    );
    expect(contents.status).toBe(200);
    expect(await contents.text()).toBe("# first\n");
    expect(contents.headers.get("content-disposition")).toBe("attachment");
    expect(contents.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(contents.headers.get("content-type")).toMatch(
      /^(text\/plain; charset=utf-8|application\/octet-stream)$/,
    );
    expect(
      (
        await call(
          "GET",
          `/api/repos/${owner.login}/${name}/contents/missing.txt`,
          { token: owner.token },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/api/repos/${owner.login}/${name}/contents/a%2F..%2Fb`,
          {
            token: owner.token,
          },
        )
      ).status,
    ).toBe(422);
  });

  it("refuses pushes by readers and anonymous callers before forwarding anything", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, unique("p"), { visibility: "public" });
    const change = await simpleCommit("a", "a", "a");
    const body = await pushBody(
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: change.commitOid }],
      change.objects,
    );
    expect(
      (
        await call("POST", `/${owner.login}/${name}.git/git-receive-pack`, {
          rawBody: body,
        })
      ).status,
    ).toBe(401);
    const reader = await createUser();
    expect(
      (
        await call("POST", `/${owner.login}/${name}.git/git-receive-pack`, {
          headers: { authorization: basic(reader.token) },
          rawBody: body,
        })
      ).status,
    ).toBe(403);
    const readToken = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "read" },
      })
    ).json()) as { token: string };
    expect(
      (
        await call("POST", `/${owner.login}/${name}.git/git-receive-pack`, {
          headers: { authorization: basic(readToken.token) },
          rawBody: body,
        })
      ).status,
    ).toBe(403);
    using repo = await env.ARTIFACTS.get(artifactsRepoName(owner.login, name));
    expect(await repo.readFile({ ref: "main", path: "a" })).toBeNull();
  });

  it("enforces branch rules with a status report git understands", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${path}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await call("PUT", `${path}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });

    const rejected = await pushCommit(owner.login, name, writer.token);
    expect(rejected.response.status).toBe(200);
    expect(await reportLines(rejected.response)).toEqual([
      "unpack ok",
      "ng refs/heads/main protected branch (main) requires admin access",
    ]);

    const allowed = await pushCommit(
      owner.login,
      name,
      writer.token,
      "topic",
      undefined,
      "refs/heads/topic",
    );
    expect(await reportLines(allowed.response)).toEqual([
      "unpack ok",
      "ok refs/heads/topic",
    ]);

    const deleteDefault = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: { authorization: basic(owner.token) },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: allowed.commitOid, newOid: ZERO }],
          [],
        ),
      },
    );
    expect(await reportLines(deleteDefault)).toEqual([
      "unpack ok",
      "ng refs/heads/main the default branch cannot be deleted",
    ]);

    const outsideNamespace = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: { authorization: basic(owner.token) },
        rawBody: await pushBody(
          [
            {
              ref: "refs/pull/1/head",
              oldOid: ZERO,
              newOid: allowed.commitOid,
            },
          ],
          [],
        ),
      },
    );
    expect((await reportLines(outsideNamespace))[1]).toMatch(
      /^ng refs\/pull\/1\/head only refs\/heads/,
    );
  });

  it("splits a large rejection report across side-band packets instead of failing", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const commands = Array.from({ length: 900 }, (_, index) => ({
      ref: `refs/heads/branch-with-a-fairly-long-name-${index}`,
      oldOid: ZERO,
      newOid: "a".repeat(40),
    }));
    commands.push({
      ref: "refs/remotes/origin/x",
      oldOid: ZERO,
      newOid: "a".repeat(40),
    });
    for (const capabilities of [
      "report-status side-band-64k",
      "report-status side-band",
    ]) {
      const response = await call(
        "POST",
        `/${owner.login}/${name}.git/git-receive-pack`,
        {
          headers: { authorization: basic(owner.token) },
          rawBody: await pushBody(commands, [], capabilities),
        },
      );
      expect(response.status).toBe(200);
      const parsed = await report(response);
      expect(parsed.lines).toHaveLength(902);
      expect(parsed.lines.at(-1)).toMatch(
        /^ng refs\/remotes\/origin\/x only refs\/heads/,
      );
      expect(parsed.largestPacket).toBeLessThanOrEqual(
        capabilities.endsWith("64k") ? 65520 : 1004,
      );
    }
  });

  it("accepts a gzip-encoded push body", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const change = await simpleCommit("z", "z", "gz");
    const body = await gzip(
      await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: change.commitOid }],
        change.objects,
      ),
    );
    const response = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-encoding": "gzip",
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: body,
      },
    );
    expect(response.status).toBe(200);
    expect(await reportLines(response)).toEqual([
      "unpack ok",
      "ok refs/heads/main",
    ]);
  });

  it("rejects malformed pushes with 400, signed pushes with 422 and oversized command lists with 413", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const at = `/${owner.login}/${name}.git/git-receive-pack`;
    const headers = { authorization: basic(owner.token) };
    expect(
      (
        await call("POST", at, {
          headers,
          rawBody: new TextEncoder().encode("not pkt-line at all"),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", at, {
          headers,
          rawBody: concatBytes([
            encodePkt("push-cert\0report-status\n"),
            FLUSH_PKT,
          ]),
        })
      ).status,
    ).toBe(422);
    const huge = concatBytes([
      ...Array.from({ length: 1300 }, (_, index) =>
        encodePkt(
          `${ZERO} ${"a".repeat(40)} refs/heads/${"x".repeat(900)}${index}\n`,
        ),
      ),
      FLUSH_PKT,
    ]);
    expect((await call("POST", at, { headers, rawBody: huge })).status).toBe(
      413,
    );
  });

  it("reports a non-fast-forward exactly as Artifacts does", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await pushCommit(owner.login, name, owner.token, "first");
    const stale = await pushCommit(owner.login, name, owner.token, "stale");
    expect(stale.response.status).toBe(200);
    const lines = await reportLines(stale.response);
    expect(lines[0]).toBe("unpack ok");
    expect(lines[1]).toMatch(/^ng refs\/heads\/main /);
    expect(first.commitOid).not.toBe(stale.commitOid);
    // Only the accepted push becomes an event.
    await flushOutbox(owner.login, name);
    const pushes = await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
          token: owner.token,
        })
      ).json()) as { pushes: { after: string }[] };
      return body.pushes.length > 0 ? body.pushes : undefined;
    });
    expect(pushes.map((push) => push.after)).toEqual([first.commitOid]);
  });

  it("maps missing repository storage to 502, not a crash", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    // The storage disappears behind ore's back (an orphaned catalog entry).
    await env.ARTIFACTS.delete(artifactsRepoName(owner.login, name));
    const response = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: basic(owner.token) } },
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: "upstream_error",
      reason: "repository storage is missing",
    });
  });
});

describe("push events", () => {
  function event(
    owner: string,
    repo: string,
    generation: string,
    after: string,
    at: string,
  ): PushEvent {
    return {
      type: "push",
      owner,
      repo,
      generation,
      by: owner,
      at,
      ref: "refs/heads/main",
      before: ZERO,
      after,
      kind: "update",
      requestId: "r",
    };
  }

  it("are recorded by the queue consumer newest first, and stale ones are dropped", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const generation = (await env.STRATADB.fetch(
      `https://stratadb/kv/${encodeURIComponent(`{ore:repo:${owner.login}/${name}}:meta`)}`,
      {
        headers: { authorization: `Bearer ${env.STRATADB_TOKEN}` },
      },
    ).then((response) => response.json())) as { generation: string };
    const batch = createMessageBatch("ore-push-events", [
      {
        id: "1",
        timestamp: new Date(),
        body: event(
          owner.login,
          name,
          generation.generation,
          "a".repeat(40),
          "2026-01-01T00:00:00Z",
        ),
        attempts: 1,
      },
      {
        id: "2",
        timestamp: new Date(),
        body: event(
          owner.login,
          name,
          generation.generation,
          "b".repeat(40),
          "2026-01-01T00:00:01Z",
        ),
        attempts: 1,
      },
      {
        id: "3",
        timestamp: new Date(),
        body: event(
          owner.login,
          name,
          "an-old-generation",
          "c".repeat(40),
          "2026-01-01T00:00:02Z",
        ),
        attempts: 1,
      },
      {
        id: "4",
        timestamp: new Date(),
        body: { type: "unknown" } as unknown as PushEvent,
        attempts: 1,
      },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect([...result.explicitAcks].sort()).toEqual(["1", "2", "3", "4"]);
    expect(result.retryMessages).toEqual([]);
    const pushes = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
        token: owner.token,
      })
    ).json()) as { pushes: { after: string }[] };
    expect(pushes.pushes.map((push) => push.after)).toEqual([
      "b".repeat(40),
      "a".repeat(40),
    ]);
  });

  it("are delivered from the outbox in queue-sized batches, however many there are", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const stub = env.REPO_OBJECT.getByName(
      artifactsRepoName(owner.login, name),
    );
    const many = Array.from({ length: 250 }, (_, index) => ({
      ...event(
        owner.login,
        name,
        "g",
        "d".repeat(40),
        new Date().toISOString(),
      ),
      ref: `refs/tags/v${index}`,
    }));
    await stub.enqueuePushEvents(many);
    expect(await stub.pendingPushEvents()).toBe(250);
    await flushOutbox(owner.login, name);
    // sendBatch refuses more than 100 messages; all 250 left the outbox.
    expect(await stub.pendingPushEvents()).toBe(0);
  });
});
