// Force-push protection and tag rules, end to end inside workerd: real
// pushes into the Artifacts simulator, verified after the fact, reverted
// when they rewrite a protected branch.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  concatBytes,
  decodeText,
  encodePkt,
  FLUSH_PKT,
  PktReader,
} from "../src/pktline";
import { basic, call, createRepo, createUser } from "./helpers/api";
import { simpleCommit, type GitObject } from "./helpers/git-objects";
import {
  pushBody,
  withReportNamingNoRef,
  ZERO,
  type PushCommand,
} from "./helpers/push";

// Status-report lines, whether the server framed them in side-band
// packets (band 1 carries a pkt-line stream) or sent them plain.
async function reportLines(response: Response): Promise<string[]> {
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const payloads: Uint8Array[] = [];
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind === "data") payloads.push(pkt.payload);
  }
  const sideband = payloads.some(
    (payload) => payload[0] === 1 || payload[0] === 2 || payload[0] === 3,
  );
  if (!sideband)
    return payloads.map((payload) => decodeText(payload).replace(/\n$/, ""));
  const inner = new PktReader(
    new Blob(
      payloads
        .filter((payload) => payload[0] === 1)
        .map((payload) => payload.subarray(1)),
    ).stream(),
  );
  const out: string[] = [];
  for (;;) {
    const pkt = await inner.next();
    if (pkt.kind === "eof" || pkt.kind === "flush") break;
    if (pkt.kind === "data")
      out.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return out;
}

async function push(
  owner: string,
  name: string,
  token: string,
  commands: PushCommand[],
  objects: GitObject[],
  capabilities?: string,
) {
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(commands, objects, capabilities),
    },
  );
  return { status: response.status, lines: await reportLines(response) };
}

async function headOf(
  owner: string,
  name: string,
  ref: string,
): Promise<string | null> {
  using repo = await env.ARTIFACTS.get(artifactsRepoName(owner, name));
  const log = await repo.log({
    ref: ref.replace(/^refs\/(heads|tags)\//, ""),
    limit: 1,
  });
  return log[0]?.hash ?? null;
}

async function lsRefs(
  owner: string,
  name: string,
  token: string,
  prefix: string,
): Promise<string[]> {
  const body = concatBytes([
    encodePkt("command=ls-refs\n"),
    new TextEncoder().encode("0001"),
    encodePkt(`ref-prefix ${prefix}\n`),
    FLUSH_PKT,
  ]);
  const response = await call("POST", `/${owner}/${name}.git/git-upload-pack`, {
    headers: {
      authorization: basic(token),
      "git-protocol": "version=2",
      "content-type": "application/x-git-upload-pack-request",
    },
    rawBody: body,
  });
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const out: string[] = [];
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind === "data")
      out.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return out;
}

async function protectedRepo(rules: unknown) {
  const owner = await createUser();
  const name = await createRepo(owner);
  await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
    token: owner.token,
    body: rules,
  });
  const a = await simpleCommit("f", "1", "a");
  const b = await simpleCommit("f", "2", "b", a.commitOid);
  expect(
    (
      await push(
        owner.login,
        name,
        owner.token,
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: a.commitOid }],
        a.objects,
      )
    ).lines,
  ).toEqual(["unpack ok", "ok refs/heads/main"]);
  expect(
    (
      await push(
        owner.login,
        name,
        owner.token,
        [{ ref: "refs/heads/main", oldOid: a.commitOid, newOid: b.commitOid }],
        b.objects,
      )
    ).lines,
  ).toEqual(["unpack ok", "ok refs/heads/main"]);
  return { owner, name, a, b };
}

describe("force-push protection", () => {
  it("accepts fast-forwards and refuses a rewrite of a protected branch, restoring the tip", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const c = await simpleCommit("f", "3", "c", b.commitOid);
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            {
              ref: "refs/heads/main",
              oldOid: b.commitOid,
              newOid: c.commitOid,
            },
          ],
          c.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);

    // A new root replacing c: the old id is right (a true force push).
    const rewrite = await simpleCommit("g", "x", "rewrite");
    const result = await push(
      owner.login,
      name,
      owner.token,
      [
        {
          ref: "refs/heads/main",
          oldOid: c.commitOid,
          newOid: rewrite.commitOid,
        },
      ],
      rewrite.objects,
    );
    expect(result.status).toBe(200);
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main force push to protected branch (main) refused",
    ]);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      c.commitOid,
    );

    // A reset backwards is a force push too.
    const back = await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/main", oldOid: c.commitOid, newOid: b.commitOid }],
      [],
    );
    expect(back.lines[1]).toMatch(/^ng refs\/heads\/main force push/);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      c.commitOid,
    );

    // The same with side-band-64k, as git sends it.
    const again = await push(
      owner.login,
      name,
      owner.token,
      [
        {
          ref: "refs/heads/main",
          oldOid: c.commitOid,
          newOid: rewrite.commitOid,
        },
      ],
      rewrite.objects,
      "report-status side-band-64k",
    );
    expect(again.lines[1]).toMatch(/^ng refs\/heads\/main force push/);

    // Only fast-forward pushes made it into the history.
    const pushes = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
        token: owner.token,
      })
    ).json()) as { pushes: { after: string }[] };
    expect(pushes.pushes.map((p) => p.after)).not.toContain(rewrite.commitOid);
  });

  it("allows the rewrite when the rule permits force pushes, and on unprotected branches", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main", allowForcePush: true }],
    });
    const rewrite = await simpleCommit("g", "x", "rewrite");
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            {
              ref: "refs/heads/main",
              oldOid: b.commitOid,
              newOid: rewrite.commitOid,
            },
          ],
          rewrite.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      rewrite.commitOid,
    );

    const other = await protectedRepo({ rules: [{ pattern: "release/*" }] });
    const rewrite2 = await simpleCommit("g", "y", "rewrite2");
    expect(
      (
        await push(
          other.owner.login,
          other.name,
          other.owner.token,
          [
            {
              ref: "refs/heads/main",
              oldOid: other.b.commitOid,
              newOid: rewrite2.commitOid,
            },
          ],
          rewrite2.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);
  });

  it("reverts every ref of an atomic push when one is a force push", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const rewrite = await simpleCommit("g", "x", "rewrite");
    const topic = await simpleCommit("t", "t", "topic");
    const result = await push(
      owner.login,
      name,
      owner.token,
      [
        {
          ref: "refs/heads/main",
          oldOid: b.commitOid,
          newOid: rewrite.commitOid,
        },
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
      ],
      [...rewrite.objects, ...topic.objects],
      "report-status atomic",
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main force push to protected branch (main) refused",
      "ng refs/heads/topic reverted with the other refs of this atomic push",
    ]);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      b.commitOid,
    );
    expect(
      (await lsRefs(owner.login, name, owner.token, "refs/heads/")).some(
        (line) => line.endsWith("refs/heads/topic"),
      ),
    ).toBe(false);
  });

  it("keeps the other refs of a non-atomic push", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const rewrite = await simpleCommit("g", "x", "rewrite");
    const topic = await simpleCommit("t", "t", "topic");
    const result = await push(
      owner.login,
      name,
      owner.token,
      [
        {
          ref: "refs/heads/main",
          oldOid: b.commitOid,
          newOid: rewrite.commitOid,
        },
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
      ],
      [...rewrite.objects, ...topic.objects],
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main force push to protected branch (main) refused",
      "ok refs/heads/topic",
    ]);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      b.commitOid,
    );
    expect(await headOf(owner.login, name, "refs/heads/topic")).toBe(
      topic.commitOid,
    );
  });

  it("refuses a push that does not ask for a status report, before forwarding it", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const rewrite = await simpleCommit("g", "x", "rewrite");
    const response = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [
            {
              ref: "refs/heads/main",
              oldOid: b.commitOid,
              newOid: rewrite.commitOid,
            },
          ],
          rewrite.objects,
          "side-band-64k",
        ),
      },
    );
    expect(response.status).toBe(422);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      b.commitOid,
    );
    // report-status-v2 is as good as report-status.
    const c = await simpleCommit("f", "3", "c", b.commitOid);
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            {
              ref: "refs/heads/main",
              oldOid: b.commitOid,
              newOid: c.commitOid,
            },
          ],
          c.objects,
          "report-status-v2 side-band-64k",
        )
      ).status,
    ).toBe(200);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      c.commitOid,
    );
  });

  it("reverts a force push the storage's report does not name", async () => {
    const { owner, name, b } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const rewrite = await simpleCommit("g", "x", "rewrite");
    const result = await withReportNamingNoRef(() =>
      push(
        owner.login,
        name,
        owner.token,
        [
          {
            ref: "refs/heads/main",
            oldOid: b.commitOid,
            newOid: rewrite.commitOid,
          },
        ],
        rewrite.objects,
      ),
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main force push to protected branch (main) refused",
    ]);
    expect(await headOf(owner.login, name, "refs/heads/main")).toBe(
      b.commitOid,
    );
  });

  it("serialises guarded pushes with the repository lock", async () => {
    const { owner, name } = await protectedRepo({
      rules: [{ pattern: "main" }],
    });
    const stub = env.REPO_OBJECT.getByName(
      artifactsRepoName(owner.login, name),
    );
    const held = await stub.acquirePushLock(60_000);
    expect(held).not.toBeNull();
    expect(await stub.acquirePushLock(60_000)).toBeNull();
    await stub.releasePushLock("not-the-token");
    expect(await stub.acquirePushLock(60_000)).toBeNull();
    await stub.releasePushLock(held as string);
    const again = await stub.acquirePushLock(1);
    expect(again).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // An expired lock can be taken over.
    expect(await stub.acquirePushLock(60_000)).not.toBeNull();
  });
});

describe("tag rules", () => {
  it("lets writers create protected tags but not move or delete them", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [], tagRules: [{ pattern: "*" }] },
    });
    const a = await simpleCommit("f", "1", "a");
    const b = await simpleCommit("f", "2", "b", a.commitOid);
    expect(
      (
        await push(
          owner.login,
          name,
          writer.token,
          [{ ref: "refs/tags/v1", oldOid: ZERO, newOid: a.commitOid }],
          a.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/tags/v1"]);
    expect(
      (
        await push(
          owner.login,
          name,
          writer.token,
          [{ ref: "refs/tags/v1", oldOid: a.commitOid, newOid: b.commitOid }],
          b.objects,
        )
      ).lines,
    ).toEqual([
      "unpack ok",
      "ng refs/tags/v1 protected tag (*) cannot be moved",
    ]);
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/tags/v1", oldOid: a.commitOid, newOid: ZERO }],
          [],
        )
      ).lines,
    ).toEqual([
      "unpack ok",
      "ng refs/tags/v1 protected tag (*) cannot be deleted",
    ]);
    expect(await headOf(owner.login, name, "refs/tags/v1")).toBe(a.commitOid);
  });

  it("validates and stores tag rules and the force-push flag", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}/branch-rules`;
    const rules = {
      rules: [{ pattern: "main", allowForcePush: true }],
      tagRules: [
        { pattern: "release/*", allowUpdate: true, requiredRole: "admin" },
      ],
    };
    expect(
      (await call("PUT", path, { token: owner.token, body: rules })).status,
    ).toBe(200);
    expect(
      await (await call("GET", path, { token: owner.token })).json(),
    ).toEqual(rules);
    for (const body of [
      { rules: [{ pattern: "main", allowForcePush: "yes" }] },
      { rules: [], tagRules: [{ pattern: "a*b" }] },
      { rules: [], tagRules: [{ pattern: "v1", allowUpdate: 1 }] },
      { rules: [], tagRules: "none" },
      { tagRules: [] },
    ]) {
      expect(
        (await call("PUT", path, { token: owner.token, body })).status,
        JSON.stringify(body),
      ).toBe(422);
    }
    // Without tag rules the stored shape stays as before.
    expect(
      (
        await call("PUT", path, {
          token: owner.token,
          body: { rules: [{ pattern: "main" }] },
        })
      ).status,
    ).toBe(200);
    expect(
      await (await call("GET", path, { token: owner.token })).json(),
    ).toEqual({ rules: [{ pattern: "main" }] });
  });
});
