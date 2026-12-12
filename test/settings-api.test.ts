// Settings that were only forms, now JSON routes (docs/api.md): one
// branch rule at a time, and release files posted as a form would post
// them. Each takes the form's own checks, and fine-grained tokens are held
// to the action table (src/api/tokenroutes.ts).

import { describe, expect, it } from "vitest";
import { rulesDigest } from "../src/ui/digest";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function setup() {
  const [owner, writer] = await Promise.all([createUser(), createUser()]);
  const name = await createRepo(owner);
  const repo = `${owner.login}/${name}`;
  await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
    token: owner.token,
    body: { role: "write" },
  });
  return { owner, writer, repo };
}

// With a main branch to make releases on.
async function setupWithCommit() {
  const made = await setup();
  const commit = await simpleCommit("a.txt", "a\n", "first");
  const pushed = await call("POST", `/${made.repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(made.owner.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: commit.commitOid }],
      commit.objects,
      "report-status",
    ),
  });
  expect(pushed.status).toBe(200);
  return made;
}

async function mint(
  user: TestUser,
  body: Record<string, unknown>,
): Promise<string> {
  const response = await call("POST", "/api/user/tokens", {
    token: user.token,
    body,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

async function rules(repo: string, token: string) {
  return (await (
    await call("GET", `/api/repos/${repo}/branch-rules`, { token })
  ).json()) as {
    rules: Record<string, unknown>[];
    tagRules?: Record<string, unknown>[];
  };
}

describe("one branch rule by JSON", () => {
  it("adds, replaces and removes a rule, leaving the others and the tag rules", async () => {
    const { owner, repo } = await setup();
    const token = owner.token;
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token,
          body: {
            rules: [{ pattern: "main", requiredRole: "admin" }],
            tagRules: [{ pattern: "v/*", requiredRole: "admin" }],
          },
        })
      ).status,
    ).toBe(200);
    const added = await call(
      "PUT",
      `/api/repos/${repo}/branch-rules/release/*`,
      { token, body: { allowDelete: true } },
    );
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({
      rules: [
        { pattern: "main", requiredRole: "admin" },
        { pattern: "release/*", allowDelete: true },
      ],
      tagRules: [{ pattern: "v/*", requiredRole: "admin" }],
    });
    // Replaced in place, from the digest of what the caller read.
    const shown = rulesDigest(await rules(repo, token));
    const replaced = await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
      token,
      body: { shown, requiredRole: "admin", allowForcePush: true },
    });
    expect(replaced.status).toBe(200);
    expect((await rules(repo, token)).rules).toEqual([
      { pattern: "main", requiredRole: "admin", allowForcePush: true },
      { pattern: "release/*", allowDelete: true },
    ]);
    // A stale digest is refused, with its stable code.
    const stale = await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
      token,
      body: { shown, requiredRole: "write" },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: "conflict",
      code: "rules_changed",
    });
    // The form's own checks: a rule the API refuses is refused here too.
    const invalid = await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
      token,
      body: { requiredRole: "owner" },
    });
    expect(invalid.status).toBe(422);
    const mismatch = await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
      token,
      body: { pattern: "dev" },
    });
    expect(mismatch.status).toBe(422);

    expect(
      (
        await call("DELETE", `/api/repos/${repo}/branch-rules/release/*`, {
          token,
        })
      ).status,
    ).toBe(204);
    // Already gone is what was asked.
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/branch-rules/release/*`, {
          token,
        })
      ).status,
    ).toBe(204);
    expect(await rules(repo, token)).toEqual({
      rules: [{ pattern: "main", requiredRole: "admin", allowForcePush: true }],
      tagRules: [{ pattern: "v/*", requiredRole: "admin" }],
    });
    const staleDelete = await call(
      "DELETE",
      `/api/repos/${repo}/branch-rules/main?shown=${shown}`,
      { token },
    );
    expect(staleDelete.status).toBe(409);
  });

  it("is for admins, and refused to a token limited to actions", async () => {
    const { owner, writer, repo } = await setup();
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
          token: writer.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    const acting = await mint(owner, {
      scope: "write",
      actions: ["contents:write", "pulls:write", "issues:write", "ci:write"],
    });
    const refused = await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
      token: acting,
      body: {},
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "token_restricted" });
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/branch-rules/main`, {
          token: acting,
        })
      ).status,
    ).toBe(403);
    // A token limited to this repository alone, with no actions, is the
    // admin's.
    const listed = await mint(owner, { scope: "admin", repositories: [repo] });
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules/main`, {
          token: listed,
          body: {},
        })
      ).status,
    ).toBe(200);
  });
});

async function release(repo: string, token: string): Promise<string> {
  const response = await call("POST", `/api/repos/${repo}/releases`, {
    token,
    body: { tag: "v1", target: "main", draft: true },
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

// A multipart body with its length, as a client sends it.
async function multipart(
  form: FormData,
): Promise<{ headers: Record<string, string>; rawBody: ArrayBuffer }> {
  const encoded = new Response(form);
  const rawBody = await encoded.arrayBuffer();
  return {
    headers: {
      "content-type": encoded.headers.get("content-type") ?? "",
      "content-length": String(rawBody.byteLength),
    },
    rawBody,
  };
}

describe("release files by POST", () => {
  it("takes a multipart file or raw bytes, as the upload form does", async () => {
    const { writer, repo } = await setupWithCommit();
    const id = await release(repo, writer.token);
    const at = `/api/repos/${repo}/releases/${id}/assets`;
    const form = new FormData();
    form.append(
      "file",
      new File(["hello"], "hello.txt", { type: "text/plain" }),
    );
    const posted = await call("POST", at, {
      token: writer.token,
      ...(await multipart(form)),
    });
    expect(posted.status).toBe(201);
    expect(await posted.json()).toMatchObject({
      name: "hello.txt",
      size: 5,
      contentType: "text/plain",
    });
    const raw = await call("POST", `${at}?name=raw.bin`, {
      token: writer.token,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "3",
      },
      rawBody: new Uint8Array([1, 2, 3]),
    });
    expect(raw.status).toBe(201);
    const download = await call("GET", `${at}/hello.txt`, {
      token: writer.token,
    });
    expect(await download.text()).toBe("hello");
    // The asset name's own checks.
    const badName = await call("POST", `${at}?name=a/b`, {
      token: writer.token,
      headers: { "content-length": "1" },
      rawBody: new Uint8Array([1]),
    });
    expect(badName.status).toBe(422);
    // Deleted by JSON as before.
    expect(
      (await call("DELETE", `${at}/raw.bin`, { token: writer.token })).status,
    ).toBe(204);
  });

  it("refuses more than the form's 25 MiB before reading, and tokens limited to actions", async () => {
    const { owner, repo } = await setupWithCommit();
    const id = await release(repo, owner.token);
    const at = `/api/repos/${repo}/releases/${id}/assets`;
    const tooLarge = await call("POST", `${at}?name=big.bin`, {
      token: owner.token,
      headers: { "content-length": String(25 * 1024 * 1024 + 1) },
      rawBody: new Uint8Array(1),
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ code: "body_too_large" });
    const acting = await mint(owner, {
      scope: "write",
      actions: ["contents:write", "pulls:write", "issues:write", "ci:write"],
    });
    const refused = await call("POST", `${at}?name=x.bin`, {
      token: acting,
      headers: { "content-length": "1" },
      rawBody: new Uint8Array([1]),
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "token_restricted" });
  });
});
