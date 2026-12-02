// Non-atomic pushes with some refs refused by policy: the allowed refs are
// forwarded (with the command section rewritten) and the refused ones are
// reported, as a plain git server would.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import { decodeText, PktReader } from "../src/pktline";
import { basic, call, createRepo, createUser, waitFor } from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import {
  gzip,
  pushBody,
  ZERO,
  type PushBodyOptions,
  type PushCommand,
} from "./helpers/push";
import type { GitObject } from "./helpers/git-objects";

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

async function tipOf(
  owner: string,
  name: string,
  branch: string,
): Promise<string | null> {
  using repo = await env.ARTIFACTS.get(artifactsRepoName(owner, name));
  return (await repo.log({ ref: branch, limit: 1 }))[0]?.hash ?? null;
}

async function setup() {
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
    body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
  });
  return { owner, writer, name };
}

async function push(
  owner: string,
  name: string,
  token: string,
  commands: PushCommand[],
  objects: GitObject[],
  options: {
    capabilities?: string;
    gzipped?: boolean;
    body?: PushBodyOptions;
  } = {},
) {
  let body = await pushBody(
    commands,
    objects,
    options.capabilities,
    options.body,
  );
  const headers: Record<string, string> = {
    authorization: basic(token),
    "content-type": "application/x-git-receive-pack-request",
  };
  if (options.gzipped === true) {
    body = await gzip(body);
    headers["content-encoding"] = "gzip";
  }
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    { headers, rawBody: body },
  );
  return { status: response.status, lines: await reportLines(response) };
}

describe("partial pushes", () => {
  it("forwards the allowed refs and reports the refused one, refused first", async () => {
    const { owner, writer, name } = await setup();
    const main = await simpleCommit("m", "1", "main");
    const topic = await simpleCommit("t", "1", "topic");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
      ],
      [...main.objects, ...topic.objects],
    );
    expect(result.status).toBe(200);
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main protected branch (main) requires admin access",
      "ok refs/heads/topic",
    ]);
    expect(await tipOf(owner.login, name, "topic")).toBe(topic.commitOid);
    expect(await tipOf(owner.login, name, "main")).toBeNull();
    // Only the forwarded ref became an event.
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    const pushes = await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
          token: owner.token,
        })
      ).json()) as { pushes: { ref: string }[] };
      return body.pushes.length > 0 ? body.pushes : undefined;
    });
    expect(pushes.map((push) => push.ref)).toEqual(["refs/heads/topic"]);
  });

  it("works when the refused ref is not the first, and with a gzip body", async () => {
    const { owner, writer, name } = await setup();
    const main = await simpleCommit("m", "1", "main");
    const topic = await simpleCommit("t", "1", "topic");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
      ],
      [...main.objects, ...topic.objects],
      { gzipped: true },
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ok refs/heads/topic",
      "ng refs/heads/main protected branch (main) requires admin access",
    ]);
    expect(await tipOf(owner.login, name, "topic")).toBe(topic.commitOid);
  });

  // Push options are not covered here: Artifacts does not advertise
  // push-options, so a client never sends them; the re-encoding of the
  // options section is covered by the round-trip test in receive.test.ts.
  it("re-emits shallow lines ahead of the rewritten command section", async () => {
    const { owner, writer, name } = await setup();
    const main = await simpleCommit("m", "1", "main");
    const topic = await simpleCommit("t", "1", "topic");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
      ],
      [...main.objects, ...topic.objects],
      // A shallow boundary of the client's clone, which is not one of the
      // pushed commits (git refuses a ref that points at a shallow commit).
      { body: { shallow: ["c".repeat(40)] } },
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main protected branch (main) requires admin access",
      "ok refs/heads/topic",
    ]);
    expect(await tipOf(owner.login, name, "topic")).toBe(topic.commitOid);
  });

  it("forwards no packfile when every allowed ref is a delete", async () => {
    const { owner, writer, name } = await setup();
    const topic = await simpleCommit("t", "1", "topic");
    expect(
      (
        await push(
          owner.login,
          name,
          writer.token,
          [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid }],
          topic.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/topic"]);
    const main = await simpleCommit("m", "1", "main");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
        { ref: "refs/heads/topic", oldOid: topic.commitOid, newOid: ZERO },
      ],
      main.objects,
      { capabilities: "report-status side-band-64k delete-refs" },
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main protected branch (main) requires admin access",
      "ok refs/heads/topic",
    ]);
    expect(await tipOf(owner.login, name, "topic")).toBeNull();
  });

  it("keeps an atomic push all or nothing", async () => {
    const { owner, writer, name } = await setup();
    const main = await simpleCommit("m", "1", "main");
    const topic = await simpleCommit("t", "1", "topic");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: topic.commitOid },
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
      ],
      [...main.objects, ...topic.objects],
      { capabilities: "report-status atomic" },
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/topic rejected with the other refs of this push",
      "ng refs/heads/main protected branch (main) requires admin access",
    ]);
    expect(await tipOf(owner.login, name, "topic")).toBeNull();
  });

  it("combines a refused ref with a fast-forward check on another", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main" }], tagRules: [{ pattern: "*" }] },
    });
    const a = await simpleCommit("f", "1", "a");
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            { ref: "refs/heads/main", oldOid: ZERO, newOid: a.commitOid },
            { ref: "refs/tags/v1", oldOid: ZERO, newOid: a.commitOid },
          ],
          a.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main", "ok refs/tags/v1"]);
    const b = await simpleCommit("f", "2", "b", a.commitOid);
    // main fast-forwards (verified after apply); moving the protected tag is refused before.
    const result = await push(
      owner.login,
      name,
      owner.token,
      [
        { ref: "refs/heads/main", oldOid: a.commitOid, newOid: b.commitOid },
        { ref: "refs/tags/v1", oldOid: a.commitOid, newOid: b.commitOid },
      ],
      b.objects,
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ok refs/heads/main",
      "ng refs/tags/v1 protected tag (*) cannot be moved",
    ]);
    expect(await tipOf(owner.login, name, "main")).toBe(b.commitOid);
    expect(await tipOf(owner.login, name, "v1")).toBe(a.commitOid);
  });

  it("still refuses everything when every ref is refused", async () => {
    const { owner, writer, name } = await setup();
    const main = await simpleCommit("m", "1", "main");
    const result = await push(
      owner.login,
      name,
      writer.token,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: main.commitOid },
        { ref: "refs/pull/1/head", oldOid: ZERO, newOid: main.commitOid },
      ],
      main.objects,
    );
    expect(result.lines).toEqual([
      "unpack ok",
      "ng refs/heads/main protected branch (main) requires admin access",
      "ng refs/pull/1/head only refs/heads, refs/tags and refs/notes may be pushed",
    ]);
    expect(await tipOf(owner.login, name, "main")).toBeNull();
  });
});
