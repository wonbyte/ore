// The refs API: listing, reading, creating and deleting branches and tags
// through the API, under the same policy as a push.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import { isValidTagName } from "../src/git/refs";
import { applyRefCommand, isStaleRefRefusal } from "../src/git/upstream";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { gitObject, simpleCommit, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO, type PushCommand } from "./helpers/push";

async function push(
  owner: string,
  name: string,
  token: string,
  commands: PushCommand[],
  objects: GitObject[],
): Promise<void> {
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(commands, objects, "report-status"),
    },
  );
  if (response.status !== 200)
    throw new Error(`push failed: ${response.status}`);
}

// An annotated tag object pointing at `commitOid`.
async function annotatedTag(
  commitOid: string,
  tag: string,
): Promise<GitObject> {
  const text = `object ${commitOid}\ntype commit\ntag ${tag}\ntagger T <t@example.com> 1700000000 +0000\n\nrelease\n`;
  return gitObject("tag", new TextEncoder().encode(text));
}

interface Fixture {
  owner: TestUser;
  writer: TestUser;
  reader: TestUser;
  name: string;
  base: string;
  next: string;
  tagObject: string;
  treeOid: string;
  blobOid: string;
}

// A repository with main (two commits), topic (one), a lightweight tag v1
// at the first commit and an annotated tag v2 at the second.
async function fixture(): Promise<Fixture> {
  const owner = await createUser();
  const writer = await createUser();
  const reader = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  for (const [user, role] of [
    [writer, "write"],
    [reader, "read"],
  ] as const) {
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${user.login}`,
      { token: owner.token, body: { role } },
    );
  }
  const first = await simpleCommit("f", "1", "first");
  const second = await simpleCommit("f", "2", "second", first.commitOid);
  const tag = await annotatedTag(second.commitOid, "v2");
  const treeOid = (first.objects[1] as GitObject).oid;
  const blobOid = (first.objects[2] as GitObject).oid;
  await push(
    owner.login,
    name,
    owner.token,
    [
      { ref: "refs/heads/main", oldOid: ZERO, newOid: second.commitOid },
      { ref: "refs/heads/topic", oldOid: ZERO, newOid: first.commitOid },
      { ref: "refs/tags/v1", oldOid: ZERO, newOid: first.commitOid },
      { ref: "refs/tags/v2", oldOid: ZERO, newOid: tag.oid },
      { ref: "refs/tags/tree-tag", oldOid: ZERO, newOid: treeOid },
    ],
    [...first.objects, ...second.objects, tag],
  );
  return {
    owner,
    writer,
    reader,
    name,
    base: first.commitOid,
    next: second.commitOid,
    tagObject: tag.oid,
    treeOid,
    blobOid,
  };
}

async function api(
  method: string,
  f: Fixture,
  path: string,
  token: string | undefined,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call(
    method,
    `/api/repos/${f.owner.login}/${f.name}${path}`,
    {
      ...(token !== undefined ? { token } : {}),
      ...(body !== undefined ? { body } : {}),
    },
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe("tag names", () => {
  it("follow check-ref-format", () => {
    expect(isValidTagName("v1.0")).toBe(true);
    expect(isValidTagName("release/2026.1")).toBe(true);
    expect(isValidTagName("")).toBe(false);
    expect(isValidTagName("v1..2")).toBe(false);
    expect(isValidTagName("refs/tags/v1")).toBe(false);
    expect(isValidTagName("a b")).toBe(false);
  });
});

describe("reading refs", () => {
  it("lists branches with the default marked, sorted by name", async () => {
    const f = await fixture();
    const { status, body } = await api("GET", f, "/branches", f.reader.token);
    expect(status).toBe(200);
    expect(body).toEqual({
      defaultBranch: "main",
      branches: [
        { name: "main", oid: f.next, default: true },
        { name: "topic", oid: f.base, default: false },
      ],
    });
  });

  it("lists tags with annotated ones peeled", async () => {
    const f = await fixture();
    const { body } = await api("GET", f, "/tags", f.reader.token);
    expect(body).toEqual({
      tags: [
        {
          name: "tree-tag",
          oid: f.treeOid,
          target: f.treeOid,
          annotated: false,
        },
        { name: "v1", oid: f.base, target: f.base, annotated: false },
        { name: "v2", oid: f.tagObject, target: f.next, annotated: true },
      ],
    });
  });

  it("shows one branch or tag with its commit", async () => {
    const f = await fixture();
    const branch = await api("GET", f, "/branches/topic", f.reader.token);
    expect(branch.status).toBe(200);
    expect(branch.body).toMatchObject({
      name: "topic",
      oid: f.base,
      default: false,
      commit: { hash: f.base, message: "first" },
    });
    const tag = await api("GET", f, "/tags/v2", f.reader.token);
    expect(tag.body).toMatchObject({
      name: "v2",
      annotated: true,
      target: f.next,
      commit: { hash: f.next, message: "second" },
    });
  });

  it("answers 404 for a missing, prefix-sharing or invalid name", async () => {
    const f = await fixture();
    expect((await api("GET", f, "/branches/nope", f.reader.token)).status).toBe(
      404,
    );
    // ls-refs matches prefixes; "mai" must not find "main".
    expect((await api("GET", f, "/branches/mai", f.reader.token)).status).toBe(
      404,
    );
    expect(
      (await api("GET", f, "/branches/bad..name", f.reader.token)).status,
    ).toBe(404);
  });

  it("hides a private repository from outsiders", async () => {
    const f = await fixture();
    const outsider = await createUser();
    expect((await api("GET", f, "/branches", undefined)).status).toBe(401);
    expect((await api("GET", f, "/branches", outsider.token)).status).toBe(404);
  });

  it("lists nothing for an empty repository", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const response = await call(
      "GET",
      `/api/repos/${owner.login}/${name}/branches`,
      { token: owner.token },
    );
    expect(await response.json()).toEqual({
      defaultBranch: "main",
      branches: [],
    });
  });
});

describe("creating and deleting refs", () => {
  it("creates a branch at a commit id and records a push event", async () => {
    const f = await fixture();
    const created = await api("PUT", f, "/branches/feature/x", f.writer.token, {
      target: f.base,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "feature/x",
      oid: f.base,
      default: false,
      commit: { hash: f.base },
    });
    const shown = await api("GET", f, "/branches/feature/x", f.reader.token);
    expect(shown.body).toMatchObject({ oid: f.base });

    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(f.owner.login, f.name)),
    );
    const pushes = await waitFor(async () => {
      const body = (await api("GET", f, "/pushes", f.owner.token)).body as {
        pushes: { ref: string; kind: string; by: string }[];
      };
      const mine = body.pushes.filter(
        (entry) => entry.ref === "refs/heads/feature/x",
      );
      return mine.length > 0 ? mine : undefined;
    });
    expect(pushes[0]).toMatchObject({ kind: "create", by: f.writer.login });
  });

  it("creates a branch from a branch or tag name", async () => {
    const f = await fixture();
    const fromBranch = await api("PUT", f, "/branches/a", f.writer.token, {
      target: "topic",
    });
    expect(fromBranch.body).toMatchObject({ oid: f.base });
    // An annotated tag resolves to the commit it names.
    const fromTag = await api("PUT", f, "/branches/b", f.writer.token, {
      target: "v2",
    });
    expect(fromTag.body).toMatchObject({ oid: f.next });
  });

  it("creates and deletes a lightweight tag", async () => {
    const f = await fixture();
    const created = await api("PUT", f, "/tags/v3", f.writer.token, {
      target: f.next,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "v3",
      oid: f.next,
      target: f.next,
      annotated: false,
    });
    expect((await api("DELETE", f, "/tags/v3", f.writer.token)).status).toBe(
      204,
    );
    expect((await api("GET", f, "/tags/v3", f.reader.token)).status).toBe(404);
  });

  it("refuses bad targets with 422", async () => {
    const f = await fixture();
    const unknownCommit = await api("PUT", f, "/branches/x", f.writer.token, {
      target: "f".repeat(40),
    });
    expect(unknownCommit.status).toBe(422);
    expect(unknownCommit.body).toMatchObject({ error: "unprocessable" });
    expect(
      (
        await api("PUT", f, "/branches/x", f.writer.token, {
          target: "no-such-ref",
        })
      ).status,
    ).toBe(422);
    expect(
      (await api("PUT", f, "/branches/x", f.writer.token, { target: 5 }))
        .status,
    ).toBe(422);
    expect(
      (await api("PUT", f, "/branches/x", f.writer.token, { target: f.base }))
        .status,
    ).toBe(201);
  });

  it("answers 409 when the ref already exists", async () => {
    const f = await fixture();
    const result = await api("PUT", f, "/branches/topic", f.writer.token, {
      target: f.next,
    });
    expect(result.status).toBe(409);
    expect(
      (await api("GET", f, "/branches/topic", f.reader.token)).body,
    ).toMatchObject({ oid: f.base });
  });

  it("deletes a branch and answers 404 for a second delete", async () => {
    const f = await fixture();
    expect(
      (await api("DELETE", f, "/branches/topic", f.writer.token)).status,
    ).toBe(204);
    expect(
      (await api("DELETE", f, "/branches/topic", f.writer.token)).status,
    ).toBe(404);
    expect(
      (await api("GET", f, "/branches", f.reader.token)).body,
    ).toMatchObject({ branches: [{ name: "main" }] });
  });

  it("applies the push policy: default branch, rules and roles", async () => {
    const f = await fixture();
    const main = await api("DELETE", f, "/branches/main", f.owner.token);
    expect(main.status).toBe(403);
    expect(main.body).toMatchObject({
      reason: "the default branch cannot be deleted",
    });

    const rules = await api("PUT", f, "/branch-rules", f.owner.token, {
      rules: [{ pattern: "release/*", requiredRole: "admin" }],
      tagRules: [{ pattern: "*" }],
    });
    expect(rules.status).toBe(200);
    const byWriter = await api(
      "PUT",
      f,
      "/branches/release/1",
      f.writer.token,
      {
        target: f.next,
      },
    );
    expect(byWriter.status).toBe(403);
    expect(byWriter.body).toMatchObject({
      reason: "protected branch (release/*) requires admin access",
    });
    expect(
      (
        await api("PUT", f, "/branches/release/1", f.owner.token, {
          target: f.next,
        })
      ).status,
    ).toBe(201);
    const tagDelete = await api("DELETE", f, "/tags/v1", f.owner.token);
    expect(tagDelete.status).toBe(403);
    expect(tagDelete.body).toMatchObject({
      reason: "protected tag (*) cannot be deleted",
    });

    // Readers may look but not touch; outsiders learn nothing.
    expect(
      (await api("DELETE", f, "/branches/topic", f.reader.token)).status,
    ).toBe(403);
    const outsider = await createUser();
    expect(
      (await api("DELETE", f, "/branches/topic", outsider.token)).status,
    ).toBe(404);
  });
});

describe("targets and refusals that are not policy", () => {
  it("shows a tag that names a tree with a null commit", async () => {
    const f = await fixture();
    const tag = await api("GET", f, "/tags/tree-tag", f.reader.token);
    expect(tag.status).toBe(200);
    expect(tag.body).toMatchObject({
      name: "tree-tag",
      target: f.treeOid,
      commit: null,
    });
  });

  it("refuses blob, tree and tree-tag targets with 422", async () => {
    const f = await fixture();
    for (const target of [f.blobOid, f.treeOid, "tree-tag"]) {
      const result = await api("PUT", f, "/branches/x", f.writer.token, {
        target,
      });
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({
        reason: "target is not a commit in this repository",
      });
    }
  });

  it("answers 422 for an invalid name on create, 404 on read", async () => {
    const f = await fixture();
    const created = await api("PUT", f, "/branches/bad..name", f.writer.token, {
      target: f.base,
    });
    expect(created.status).toBe(422);
    expect(created.body).toMatchObject({ reason: "invalid branch name" });
    expect(
      (await api("GET", f, "/tags/bad..name", f.reader.token)).status,
    ).toBe(404);
  });

  it("reports a stale old id from storage as a conflict", async () => {
    const f = await fixture();
    // What the API does after a concurrent change: a delete whose old id
    // no longer matches. Artifacts refuses it with the stale-ref reason.
    using repo = await env.ARTIFACTS.get(
      artifactsRepoName(f.owner.login, f.name),
    );
    const info = await repo.info();
    const token = (await repo.createToken("write", 60)).plaintext;
    const result = await applyRefCommand(
      {
        artifactsRemote: info.remote,
        artifactsName: artifactsRepoName(f.owner.login, f.name),
      } as never,
      token,
      {
        ref: "refs/heads/topic",
        oldOid: f.next,
        newOid: ZERO,
        kind: "delete",
      },
      {
        env,
        ctx: { waitUntil() {}, passThroughOnException() {} } as never,
        logger: requestLogger("test"),
      },
    );
    // git 2.43 says "failed to update ref", 2.56 "incorrect old value
    // provided"; either is a conflict for the API.
    expect(result.ok).toBe(false);
    expect(!result.ok && isStaleRefRefusal(result.reason)).toBe(true);
    expect(isStaleRefRefusal("missing necessary objects")).toBe(false);
  });

  it("waits for the push lock on refs a branch rule covers", async () => {
    const f = await fixture();
    await api("PUT", f, "/branch-rules", f.owner.token, {
      rules: [{ pattern: "topic", allowDelete: true }],
    });
    const object = env.REPO_OBJECT.getByName(
      artifactsRepoName(f.owner.login, f.name),
    );
    const held = await object.acquirePushLock(60_000);
    expect(held).not.toBeNull();
    const busy = await api("DELETE", f, "/branches/topic", f.writer.token);
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({
      reason: "another push to a protected branch is in progress; retry",
    });
    // A ref no rule covers does not wait.
    expect(
      (
        await api("PUT", f, "/branches/free", f.writer.token, {
          target: f.base,
        })
      ).status,
    ).toBe(201);
    await object.releasePushLock(held as string);
    expect(
      (await api("DELETE", f, "/branches/topic", f.writer.token)).status,
    ).toBe(204);
  });
});
