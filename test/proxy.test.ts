// The git proxy end to end inside workerd: real pkt-line requests go
// through the Worker to the Artifacts simulator, and the result is
// verified through the Artifacts binding.

import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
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
import { basic, call, createRepo, createUser, unique } from "./helpers/api";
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

async function reportLines(response: Response): Promise<string[]> {
  // The simulator answers with side-band-64k when asked; strip band 1.
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const inner: Uint8Array[] = [];
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind === "data" && pkt.payload[0] === 1)
      inner.push(pkt.payload.subarray(1));
  }
  const innerReader = new PktReader(new Blob(inner).stream());
  const out: string[] = [];
  for (;;) {
    const pkt = await innerReader.next();
    if (pkt.kind === "eof" || pkt.kind === "flush") break;
    if (pkt.kind === "data")
      out.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return out;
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

  it("advertises refs for v1 and v2 and serves ls-refs after a push", async () => {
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

    // And the catalog saw the push.
    const view = await (
      await call("GET", `/api/repos/${owner.login}/${name}`, {
        token: owner.token,
      })
    ).json();
    expect(view).toMatchObject({ lastPushAt: expect.any(String) });
  });

  it("serves commits and file contents through the API after a push", async () => {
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
    ).json()) as { commits: { hash: string; message: string }[] };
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
    expect(
      (
        await call(
          "GET",
          `/api/repos/${owner.login}/${name}/contents/missing.txt`,
          { token: owner.token },
        )
      ).status,
    ).toBe(404);
  });

  it("refuses pushes by readers and anonymous callers before forwarding anything", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, unique("p"), { visibility: "public" });
    const change = await simpleCommit("a", "a", "a");
    const body = await pushBody(
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: change.commitOid }],
      change.objects,
    );
    const anonymous = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      { rawBody: body },
    );
    expect(anonymous.status).toBe(401);
    const reader = await createUser();
    const denied = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      { headers: { authorization: basic(reader.token) }, rawBody: body },
    );
    expect(denied.status).toBe(403);
    const readToken = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "read" },
      })
    ).json()) as { token: string };
    const scoped = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      { headers: { authorization: basic(readToken.token) }, rawBody: body },
    );
    expect(scoped.status).toBe(403);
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

  it("rejects malformed pushes with 400 and signed pushes with 422", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const malformed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: { authorization: basic(owner.token) },
        rawBody: new TextEncoder().encode("not pkt-line at all"),
      },
    );
    expect(malformed.status).toBe(400);
    const signed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: { authorization: basic(owner.token) },
        rawBody: concatBytes([encodePkt("push-cert\n"), FLUSH_PKT]),
      },
    );
    expect(signed.status).toBe(422);
  });

  it("reports a non-fast-forward exactly as Artifacts does", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await pushCommit(owner.login, name, owner.token, "first");
    // A second root commit claiming the branch is still unborn: the
    // upstream refuses it, and the proxy relays that refusal untouched.
    const stale = await pushCommit(owner.login, name, owner.token, "stale");
    expect(stale.response.status).toBe(200);
    const report = await reportLines(stale.response);
    expect(report[0]).toBe("unpack ok");
    expect(report[1]).toMatch(/^ng refs\/heads\/main /);
    const pushes = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
        token: owner.token,
      })
    ).json()) as { pushes: { after: string }[] };
    expect(pushes.pushes.map((push) => push.after)).not.toContain(
      stale.commitOid,
    );
    expect(first.commitOid).not.toBe(stale.commitOid);
  });
});

describe("push events", () => {
  it("are recorded by the queue consumer, newest first", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const event = (after: string, at: string): PushEvent => ({
      type: "push",
      owner: owner.login,
      repo: name,
      by: owner.login,
      at,
      ref: "refs/heads/main",
      before: ZERO,
      after,
      kind: "update",
      requestId: "r",
    });
    const batch = createMessageBatch("ore-push-events", [
      {
        id: "1",
        timestamp: new Date(),
        body: event("a".repeat(40), "2026-01-01T00:00:00Z"),
        attempts: 1,
      },
      {
        id: "2",
        timestamp: new Date(),
        body: event("b".repeat(40), "2026-01-01T00:00:01Z"),
        attempts: 1,
      },
      {
        id: "3",
        timestamp: new Date(),
        body: { type: "unknown" } as unknown as PushEvent,
        attempts: 1,
      },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["1", "2", "3"]);
    expect(result.retryMessages).toEqual([]);
    const pushes = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
        token: owner.token,
      })
    ).json()) as { pushes: { after: string }[] };
    expect(pushes.pushes.slice(0, 2).map((push) => push.after)).toEqual([
      "b".repeat(40),
      "a".repeat(40),
    ]);
  });
});
