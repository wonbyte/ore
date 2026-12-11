// Pull requests end to end: commits pushed through the proxy into the
// Artifacts simulator, pull requests opened, compared and merged through
// the API. The simulator runs real git, so a merge commit or squash that
// ore writes badly is refused there, not just in these assertions.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  commit,
  gitObject,
  tree,
  TREE_MODE,
  type GitObject,
} from "../src/git/objects";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { pushBody, ZERO } from "./helpers/push";

const encoder = new TextEncoder();

interface Repo {
  owner: TestUser;
  writer: TestUser;
  reader: TestUser;
  name: string;
  // Each branch's tip, as these tests pushed it.
  tips: Map<string, string>;
  // Each commit's files, so a commit can build on its parent.
  files: Map<string, Record<string, string>>;
  time: number;
}

// The objects of a commit holding `files` (path -> text).
async function snapshot(
  files: Record<string, string>,
  parents: string[],
  message: string,
  at: number,
): Promise<{ objects: GitObject[]; oid: string }> {
  const objects: GitObject[] = [];
  const root: Record<string, unknown> = {};
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1))
      node = (node[part] ??= {}) as Record<string, unknown>;
    node[parts[parts.length - 1] as string] = content;
  }
  const write = async (node: Record<string, unknown>): Promise<string> => {
    const entries = [];
    for (const [name, value] of Object.entries(node)) {
      if (typeof value === "string") {
        const blob = await gitObject("blob", encoder.encode(value));
        objects.push(blob);
        entries.push({ name, mode: "100644", oid: blob.oid });
      } else {
        entries.push({
          name,
          mode: TREE_MODE,
          oid: await write(value as Record<string, unknown>),
        });
      }
    }
    const object = await tree(entries);
    objects.push(object);
    return object.oid;
  };
  const rootOid = await write(root);
  const identity = { name: "Test", email: "test@example.com", at };
  const head = await commit({
    tree: rootOid,
    parents,
    author: identity,
    committer: identity,
    message,
  });
  return { objects: [head, ...objects], oid: head.oid };
}

async function push(
  repo: Repo,
  branch: string,
  objects: GitObject[],
  newOid: string,
  as: TestUser = repo.owner,
) {
  const ref = `refs/heads/${branch}`;
  const response = await call(
    "POST",
    `/${repo.owner.login}/${repo.name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(as.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref, oldOid: repo.tips.get(branch) ?? ZERO, newOid }],
        objects,
        "report-status",
      ),
    },
  );
  const report = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !report.includes(`ok ${ref}`))
    throw new Error(`push failed: ${response.status} ${report}`);
  repo.tips.set(branch, newOid);
}

// A commit on `branch` (started from `from` when the branch is new) that
// changes `changes` (path -> text, null to delete).
async function commitOn(
  repo: Repo,
  branch: string,
  changes: Record<string, string | null>,
  message: string,
  from = "main",
  as?: TestUser,
): Promise<string> {
  const parent = repo.tips.get(branch) ?? (repo.tips.get(from) as string);
  const files = { ...(repo.files.get(parent) ?? {}) };
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  repo.time += 60;
  const made = await snapshot(files, [parent], message, repo.time);
  repo.files.set(made.oid, files);
  await push(repo, branch, made.objects, made.oid, as);
  return made.oid;
}

async function fixture(): Promise<Repo> {
  const owner = await createUser();
  const writer = await createUser();
  const reader = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  for (const [user, role] of [
    [writer, "write"],
    [reader, "read"],
  ] as const)
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${user.login}`,
      {
        token: owner.token,
        body: { role },
      },
    );
  const repo: Repo = {
    owner,
    writer,
    reader,
    name,
    tips: new Map(),
    files: new Map(),
    time: 1_700_000_000,
  };
  const files = {
    "a.txt": "a1\n",
    "shared.txt": "s1\n",
    "src/x.ts": "x1\n",
    "src/y.ts": "y1\n",
  };
  const first = await snapshot(files, [], "first", repo.time);
  repo.files.set(first.oid, files);
  await push(repo, "main", first.objects, first.oid);
  return repo;
}

async function api(
  method: string,
  repo: Repo,
  path: string,
  user: TestUser,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call(
    method,
    `/api/repos/${repo.owner.login}/${repo.name}${path}`,
    {
      token: user.token,
      ...(body !== undefined ? { body } : {}),
    },
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

async function fileAt(
  repo: Repo,
  oid: string,
  path: string,
): Promise<string | null> {
  using artifacts = await env.ARTIFACTS.get(
    artifactsRepoName(repo.owner.login, repo.name),
  );
  const file = await artifacts.readFile({ ref: oid, path });
  return file === null ? null : await file.text();
}

async function readCommit(repo: Repo, oid: string) {
  using artifacts = await env.ARTIFACTS.get(
    artifactsRepoName(repo.owner.login, repo.name),
  );
  return artifacts.readCommit(oid);
}

async function mainTip(repo: Repo): Promise<string> {
  const branch = await api("GET", repo, "/branches/main", repo.owner);
  return branch.body["oid"] as string;
}

describe("pull requests", () => {
  it("open, compare and list", async () => {
    const repo = await fixture();
    const head = await commitOn(
      repo,
      "topic",
      { "b.txt": "b\n", "src/x.ts": "x2\n" },
      "add b",
      "main",
    );

    const opened = await api("POST", repo, "/pulls", repo.writer, {
      title: "Add b",
      body: "Adds b.",
      head: "topic",
    });
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({
      number: 1,
      state: "open",
      author: repo.writer.login,
      base: "main",
      head: "topic",
      headSha: head,
      commits: 1,
      behindBy: 0,
      mergeable: { state: "clean", fastForward: true },
    });

    const again = await api("POST", repo, "/pulls", repo.writer, {
      title: "Again",
      head: "topic",
    });
    expect(again.status).toBe(409);
    expect(
      (
        await api("POST", repo, "/pulls", repo.reader, {
          title: "x",
          head: "topic",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("POST", repo, "/pulls", repo.writer, {
          title: "x",
          head: "main",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await api("POST", repo, "/pulls", repo.writer, {
          title: "x",
          head: "nope",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await api("POST", repo, "/pulls", repo.writer, {
          title: "",
          head: "topic",
        })
      ).status,
    ).toBe(422);
    await commitOn(repo, "same", { "a.txt": "a1\n" }, "no change", "main");
    // A branch whose only commit is in main proposes nothing once main has it.
    await push(repo, "main", [], repo.tips.get("same") as string);
    expect(
      (
        await api("POST", repo, "/pulls", repo.writer, {
          title: "x",
          head: "same",
        })
      ).status,
    ).toBe(422);

    const list = await api("GET", repo, "/pulls", repo.reader);
    expect(list.body).toMatchObject({
      pulls: [{ number: 1, title: "Add b" }],
      next: null,
    });

    const commits = await api("GET", repo, "/pulls/1/commits", repo.reader);
    expect(commits.body).toMatchObject({
      commits: [{ hash: head, message: "add b" }],
      truncated: false,
    });

    const files = await api("GET", repo, "/pulls/1/files", repo.reader);
    expect(files.body["files"]).toEqual([
      expect.objectContaining({
        path: "b.txt",
        status: "added",
        additions: 1,
        patch: "@@ -0,0 +1 @@\n+b\n",
      }),
      expect.objectContaining({
        path: "src/x.ts",
        status: "modified",
        patch: "@@ -1 +1 @@\n-x1\n+x2\n",
      }),
    ]);
    expect((await api("GET", repo, "/pulls/2", repo.reader)).status).toBe(404);
    expect((await api("GET", repo, "/pulls/abc", repo.reader)).status).toBe(
      404,
    );
  });

  it("merge with a merge commit when both branches moved", async () => {
    const repo = await fixture();
    const head = await commitOn(
      repo,
      "topic",
      { "b.txt": "b\n", "src/x.ts": "x2\n" },
      "topic work",
    );
    const base = await commitOn(
      repo,
      "main",
      { "a.txt": "a2\n", "src/y.ts": "y2\n" },
      "main work",
    );
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Topic",
      head: "topic",
    });

    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({
      behindBy: 1,
      mergeable: { state: "clean", fastForward: false },
    });
    const ff = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
    });
    expect(ff.status).toBe(409);
    const stale = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      sha: base,
    });
    expect(stale.status).toBe(409);

    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      sha: head,
    });
    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({
      state: "merged",
      merge: { by: repo.writer.login, method: "merge", head, base },
    });
    const mergeOid = (merged.body["merge"] as { commit: string }).commit;
    expect(await mainTip(repo)).toBe(mergeOid);
    const mergeCommit = await readCommit(repo, mergeOid);
    expect(mergeCommit?.parents).toEqual([base, head]);
    expect(mergeCommit?.message).toBe(
      `Merge pull request #1 from topic\n\nTopic`,
    );
    expect(await fileAt(repo, mergeOid, "a.txt")).toBe("a2\n");
    expect(await fileAt(repo, mergeOid, "src/x.ts")).toBe("x2\n");
    expect(await fileAt(repo, mergeOid, "src/y.ts")).toBe("y2\n");
    expect(await fileAt(repo, mergeOid, "b.txt")).toBe("b\n");

    // Merged once: refused the second time; its commits are still listed.
    expect(
      (await api("PUT", repo, "/pulls/1/merge", repo.writer, {})).status,
    ).toBe(422);
    const commits = await api("GET", repo, "/pulls/1/commits", repo.reader);
    expect(commits.body).toMatchObject({ commits: [{ hash: head }] });

    // The merge is a push of main by the merger.
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(repo.owner.login, repo.name)),
    );
    const pushed = await waitFor(async () => {
      const body = (await api("GET", repo, "/pushes", repo.owner)).body as {
        pushes: { ref: string; after: string; by: string }[];
      };
      return body.pushes.find((entry) => entry.after === mergeOid);
    });
    expect(pushed).toMatchObject({
      ref: "refs/heads/main",
      by: repo.writer.login,
    });
  });

  it("report files changed on both branches as conflicts", async () => {
    const repo = await fixture();
    await commitOn(
      repo,
      "topic",
      { "shared.txt": "topic\n", "src/x.ts": "x2\n" },
      "topic",
    );
    await commitOn(repo, "main", { "shared.txt": "main\n" }, "main");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Clash",
      head: "topic",
    });
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body["mergeable"]).toEqual({
      state: "conflict",
      conflicts: ["shared.txt"],
    });
    const before = await mainTip(repo);
    const refused = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: "conflict",
      conflicts: ["shared.txt"],
    });
    expect(await mainTip(repo)).toBe(before);
  });

  it("squash a branch into one commit by its author", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b1\n" }, "first step");
    await commitOn(
      repo,
      "topic",
      { "b.txt": "b2\n", "src/x.ts": "x2\n" },
      "second step",
    );
    const base = await commitOn(
      repo,
      "main",
      { "src/y.ts": "y2\n" },
      "main moved",
    );
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Steps",
      body: "Two steps.",
      head: "topic",
    });
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.owner, {
      method: "squash",
    });
    expect(merged.status).toBe(200);
    const oid = (merged.body["merge"] as { commit: string }).commit;
    const squashed = await readCommit(repo, oid);
    expect(squashed?.parents).toEqual([base]);
    expect(squashed?.author.name).toBe(repo.writer.login);
    // Another person's account email never goes into the history.
    expect(squashed?.author.email).toMatch(
      new RegExp(`^${repo.writer.login}@users\\.noreply\\.`),
    );
    expect(squashed?.committer.name).toBe(repo.owner.login);
    expect(squashed?.message).toBe(
      "Steps (#1)\n\nTwo steps.\n\n* first step\n* second step",
    );
    expect(await fileAt(repo, oid, "b.txt")).toBe("b2\n");
    expect(await fileAt(repo, oid, "src/x.ts")).toBe("x2\n");
    expect(await fileAt(repo, oid, "src/y.ts")).toBe("y2\n");
  });

  it("fast-forward and delete the head branch", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "FF",
      head: "topic",
    });
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
      deleteHeadBranch: true,
    });
    expect(merged.body).toMatchObject({
      state: "merged",
      merge: { commit: head },
      headBranchDeleted: true,
    });
    expect(await mainTip(repo)).toBe(head);
    expect((await api("GET", repo, "/branches/topic", repo.owner)).status).toBe(
      404,
    );
  });

  it("notice a pull request merged outside ore", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Elsewhere",
      head: "topic",
    });
    await push(repo, "main", [], head);
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({
      state: "merged",
      merge: { method: "external", by: null, head },
    });
    expect(
      (await api("GET", repo, "/pulls?state=open", repo.reader)).body,
    ).toMatchObject({ pulls: [] });
    expect(
      (await api("GET", repo, "/pulls?state=merged", repo.reader)).body,
    ).toMatchObject({
      pulls: [{ number: 1 }],
    });
  });

  it("keep a pull request open when its head is reset to a commit the base has", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Reset",
      head: "topic",
    });
    // Force the head branch back to main's tip, as `git reset` would.
    const response = await call(
      "POST",
      `/${repo.owner.login}/${repo.name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(repo.owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [
            {
              ref: "refs/heads/topic",
              oldOid: repo.tips.get("topic") as string,
              newOid: repo.tips.get("main") as string,
            },
          ],
          [],
          "report-status",
        ),
      },
    );
    expect(response.status).toBe(200);
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({ state: "open", commits: 0 });
    const merge = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(merge.status).toBe(409);
    expect(merge.body["reason"]).toMatch(/nothing to merge/);
    expect(
      (await api("GET", repo, "/pulls/1", repo.reader)).body,
    ).toMatchObject({ state: "open" });
  });

  it("list large files without reading them into a patch", async () => {
    const repo = await fixture();
    const big = `${"x".repeat(99)}\n`.repeat(6000);
    await commitOn(
      repo,
      "topic",
      { "big.txt": big, "small.txt": "s\n" },
      "big",
    );
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Big",
      head: "topic",
    });
    const files = await api("GET", repo, "/pulls/1/files", repo.reader);
    expect(files.body["files"]).toEqual([
      expect.objectContaining({
        path: "big.txt",
        status: "added",
        patchOmitted: "too_large",
      }),
      expect.objectContaining({
        path: "small.txt",
        patch: "@@ -0,0 +1 @@\n+s\n",
      }),
    ]);
  });

  it("refuse retargeting onto a base another open pull request uses", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await commitOn(repo, "release", { "r.txt": "r\n" }, "release", "main");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Into main",
      head: "topic",
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Into release",
      head: "topic",
      base: "release",
    });
    const clash = await api("PATCH", repo, "/pulls/2", repo.writer, {
      base: "main",
    });
    expect(clash.status).toBe(409);
    expect(clash.body["reason"]).toMatch(/#1 already proposes topic into main/);
    // Once #1 is closed, #2 may take main.
    await api("PATCH", repo, "/pulls/1", repo.writer, { state: "closed" });
    expect(
      (await api("PATCH", repo, "/pulls/2", repo.writer, { base: "main" }))
        .body,
    ).toMatchObject({ base: "main" });
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.writer, { state: "open" }))
        .status,
    ).toBe(409);
    expect(
      (await api("GET", repo, "/pulls?limit=1", repo.reader)).body,
    ).toMatchObject({
      pulls: [{ number: 2 }],
      next: null,
    });
  });

  it("close, reopen and retarget, by the author or a writer only", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await commitOn(repo, "release", { "r.txt": "r\n" }, "release", "main");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "T",
      head: "topic",
    });
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.reader, { state: "closed" }))
        .status,
    ).toBe(403);
    const closed = await api("PATCH", repo, "/pulls/1", repo.writer, {
      state: "closed",
    });
    expect(closed.body).toMatchObject({
      state: "closed",
      closedBy: repo.writer.login,
    });
    expect(
      (await api("GET", repo, "/pulls?state=closed", repo.reader)).body,
    ).toMatchObject({
      pulls: [{ number: 1 }],
    });
    expect(
      (await api("PUT", repo, "/pulls/1/merge", repo.writer, {})).status,
    ).toBe(422);
    const reopened = await api("PATCH", repo, "/pulls/1", repo.writer, {
      state: "open",
      title: "T2",
    });
    expect(reopened.body).toMatchObject({ state: "open", title: "T2" });
    expect(reopened.body["closedAt"]).toBeUndefined();
    // An approval given against main does not follow it to release.
    expect(
      (
        await api("POST", repo, "/pulls/1/reviews", repo.owner, {
          verdict: "approve",
        })
      ).status,
    ).toBe(201);
    const retargeted = await api("PATCH", repo, "/pulls/1", repo.writer, {
      base: "release",
    });
    expect(retargeted.body).toMatchObject({ base: "release", behindBy: 1 });
    expect(
      (await api("GET", repo, "/pulls/1/reviews", repo.reader)).body,
    ).toMatchObject({ reviews: [{ verdict: "approve", dismissed: true }] });
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.writer, { base: "topic" }))
        .status,
    ).toBe(422);
    expect(
      (await api("GET", repo, "/pulls?state=all&limit=1", repo.reader)).body,
    ).toMatchObject({
      pulls: [{ number: 1 }],
    });
  });

  it("open as a draft, refuse its merge, and mark it ready", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    expect(
      (
        await api("POST", repo, "/pulls", repo.writer, {
          title: "D",
          head: "topic",
          draft: "yes",
        })
      ).status,
    ).toBe(422);
    const opened = await api("POST", repo, "/pulls", repo.writer, {
      title: "D",
      head: "topic",
      draft: true,
    });
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ draft: true, state: "open" });
    expect(opened.body["blockers"]).toContainEqual({ kind: "draft" });
    // A draft opens quietly: the owner, who watches, hears nothing yet.
    const deliver = () =>
      runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(
          artifactsRepoName(repo.owner.login, repo.name),
        ),
      );
    const inbox = async () =>
      (await (
        await call("GET", "/api/user/notifications", {
          token: repo.owner.token,
        })
      ).json()) as { notifications: { action: string }[] };
    await deliver();
    expect((await api("GET", repo, "/pulls", repo.reader)).body).toMatchObject({
      pulls: [{ number: 1, draft: true }],
    });

    const refused = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(refused.status).toBe(409);
    expect(refused.body["reason"]).toContain("draft");
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.reader, { draft: false }))
        .status,
    ).toBe(403);
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.writer, { draft: 1 })).status,
    ).toBe(422);

    const ready = await api("PATCH", repo, "/pulls/1", repo.writer, {
      draft: false,
    });
    expect(ready.status).toBe(200);
    expect(ready.body["draft"]).toBeUndefined();
    expect(ready.body["blockers"]).toEqual([]);
    await deliver();
    expect(
      await waitFor(async () => {
        const box = await inbox();
        return box.notifications.length > 0 ? box : undefined;
      }),
    ).toMatchObject({ notifications: [{ action: "ready_for_review" }] });
    const again = await api("PATCH", repo, "/pulls/1", repo.writer, {
      draft: true,
    });
    expect(again.body).toMatchObject({ draft: true });
    await api("PATCH", repo, "/pulls/1", repo.writer, { draft: false });

    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
    });
    expect(merged.body).toMatchObject({ state: "merged" });
    expect(await mainTip(repo)).toBe(head);
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.writer, { draft: true }))
        .status,
    ).toBe(422);
  });

  it("change a draft only while open, and drop it when merged outside ore", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "D",
      head: "topic",
      draft: true,
    });
    await api("PATCH", repo, "/pulls/1", repo.writer, { state: "closed" });
    expect(
      (await api("PATCH", repo, "/pulls/1", repo.writer, { draft: false }))
        .status,
    ).toBe(422);
    // Reopening in the same request is fine.
    expect(
      (
        await api("PATCH", repo, "/pulls/1", repo.writer, {
          state: "open",
          draft: true,
        })
      ).body,
    ).toMatchObject({ state: "open", draft: true });
    await push(repo, "main", [], head);
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({ state: "merged" });
    expect(view.body["draft"]).toBeUndefined();
  });

  it("hold a merge until CI passes when a rule demands it", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    const rules = await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requireCiPass: true }],
    });
    expect(rules.body).toEqual({
      rules: [{ pattern: "main", requireCiPass: true }],
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "T",
      head: "topic",
    });
    const refused = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(refused.status).toBe(409);
    expect(refused.body["reason"]).toMatch(/check ore\/ci has not reported/);
  });

  it("refuse a merge the base branch's rules refuse", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "b");
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredRole: "admin" }],
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "T",
      head: "topic",
    });
    const refused = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(refused.status).toBe(403);
    expect(
      (await api("PUT", repo, "/pulls/1/merge", repo.owner, {})).body,
    ).toMatchObject({ state: "merged" });
  });
});

// An agent user, owned by `owner`, with write access to the repository.
async function agentFor(repo: Repo): Promise<TestUser> {
  const login = `bot-${Math.random().toString(36).slice(2, 10)}`;
  const response = await call("POST", "/admin/users", {
    admin: true,
    body: { login, kind: "agent", owner: repo.owner.login },
  });
  if (response.status !== 201)
    throw new Error(`agent: ${response.status} ${await response.text()}`);
  const { token } = (await response.json()) as { token: string };
  await call(
    "PUT",
    `/api/repos/${repo.owner.login}/${repo.name}/collaborators/${login}`,
    { token: repo.owner.token, body: { role: "write" } },
  );
  return { login, token };
}

describe("pull request reviews", () => {
  it("create agent users that belong to a human", async () => {
    const owner = await createUser();
    const refused = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "bot-orphan-x", kind: "agent" },
    });
    expect(refused.status).toBe(422);
    const admin = await call("POST", "/admin/users", {
      admin: true,
      body: {
        login: "bot-admin-x",
        kind: "agent",
        owner: owner.login,
        siteAdmin: true,
      },
    });
    expect(admin.status).toBe(422);
    const made = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "bot-made-x", kind: "agent", owner: owner.login },
    });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({
      user: { login: "bot-made-x", kind: "agent", owner: owner.login },
    });
  });

  it("hold a merge until the rules' reviews are in", async () => {
    const repo = await fixture();
    const agent = await agentFor(repo);
    await commitOn(repo, "topic", { "b.txt": "b1\nb2\nb3\n" }, "add b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Add b",
      head: "topic",
    });
    const rules = await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [
        {
          pattern: "main",
          requiredApprovals: { humans: 1, agents: 1 },
          requireResolvedThreads: true,
        },
      ],
    });
    expect(rules.status).toBe(200);

    const opened = await api("GET", repo, "/pulls/1", repo.reader);
    expect(opened.body).toMatchObject({
      reviewDecision: "review_required",
      blockers: [
        {
          kind: "approvals_missing",
          humans: { required: 1, have: 0 },
          agents: { required: 1, have: 0 },
        },
      ],
    });

    // The author cannot approve, a reader cannot approve but may comment.
    const own = await api("POST", repo, "/pulls/1/reviews", repo.writer, {
      verdict: "approve",
    });
    expect(own.status).toBe(403);
    const reader = await api("POST", repo, "/pulls/1/reviews", repo.reader, {
      verdict: "approve",
    });
    expect(reader.status).toBe(403);

    // A finding must point at a line the file has.
    const badLine = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "request_changes",
      findings: [{ path: "b.txt", line: 9, body: "no such line" }],
    });
    expect(badLine.status).toBe(422);
    const badPath = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "request_changes",
      findings: [{ path: "nope.txt", line: 1, body: "no such file" }],
    });
    expect(badPath.status).toBe(422);

    // The agent asks for a change with a structured finding.
    const asked = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "request_changes",
      body: "One problem.",
      findings: [
        {
          path: "b.txt",
          line: 2,
          severity: "error",
          category: "correctness",
          suggestion: "b2 fixed",
          body: "b2 is wrong",
        },
      ],
    });
    expect(asked.status).toBe(201);
    const findings = asked.body["findings"] as { id: string }[];
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      path: "b.txt",
      line: 2,
      side: "new",
      severity: "error",
      resolved: false,
      authorKind: "agent",
    });
    const threadId = (findings[0] as { id: string }).id;

    const blocked = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body["blockers"]).toEqual([
      { kind: "changes_requested", by: [agent.login] },
      {
        kind: "approvals_missing",
        humans: { required: 1, have: 0 },
        agents: { required: 1, have: 0 },
      },
      { kind: "threads_unresolved", count: 1 },
    ]);

    // The author replies and pushes a fix; the reader may reply too.
    const reply = await api(
      "POST",
      repo,
      `/pulls/1/threads/${threadId}/comments`,
      repo.writer,
      { body: "Fixed." },
    );
    expect(reply.status).toBe(201);
    const readerReply = await api(
      "POST",
      repo,
      `/pulls/1/threads/${threadId}/comments`,
      repo.reader,
      { body: "Looks right." },
    );
    expect(readerReply.status).toBe(201);
    const edited = await api(
      "PATCH",
      repo,
      `/pulls/1/threads/${threadId}/comments/${reply.body["id"] as string}`,
      repo.reader,
      { body: "not mine" },
    );
    expect(edited.status).toBe(403);
    // A reader who neither wrote the thread nor the pull request cannot
    // resolve it.
    const readerResolve = await api(
      "PATCH",
      repo,
      `/pulls/1/threads/${threadId}`,
      repo.reader,
      { resolved: true },
    );
    expect(readerResolve.status).toBe(403);

    const fixed = await commitOn(
      repo,
      "topic",
      { "b.txt": "b1\nb2 fixed\nb3\n" },
      "fix b",
      "main",
      repo.writer,
    );
    const resolved = await api(
      "PATCH",
      repo,
      `/pulls/1/threads/${threadId}`,
      repo.writer,
      { resolved: true },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({
      resolved: true,
      resolvedBy: repo.writer.login,
    });
    const thread = await api(
      "GET",
      repo,
      `/pulls/1/threads/${threadId}`,
      repo.reader,
    );
    expect(
      (thread.body["replies"] as { body: string }[]).map((r) => r.body),
    ).toEqual(["Fixed.", "Looks right."]);

    // A review of a commit that is no longer the head is refused.
    const stale = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "approve",
      commit: repo.tips.get("main"),
    });
    expect(stale.status).toBe(409);

    const agentApproves = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "approve",
    });
    expect(agentApproves.status).toBe(201);
    expect(agentApproves.body["commit"]).toBe(fixed);
    const humanApproves = await api(
      "POST",
      repo,
      "/pulls/1/reviews",
      repo.owner,
      { verdict: "approve" },
    );
    expect(humanApproves.status).toBe(201);

    const ready = await api("GET", repo, "/pulls/1", repo.reader);
    expect(ready.body).toMatchObject({
      reviewDecision: "approved",
      approvals: { humans: 1, agents: 1 },
      blockers: [],
    });

    // A new push makes both approvals stale.
    await commitOn(
      repo,
      "topic",
      { "c.txt": "c\n" },
      "add c",
      "main",
      repo.writer,
    );
    const moved = await api("GET", repo, "/pulls/1", repo.reader);
    expect(moved.body).toMatchObject({
      reviewDecision: "review_required",
      staleApprovals: 2,
    });

    // Approved again, it merges.
    for (const user of [agent, repo.owner])
      expect(
        (
          await api("POST", repo, "/pulls/1/reviews", user, {
            verdict: "approve",
          })
        ).status,
      ).toBe(201);
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {});
    expect(merged.status).toBe(200);
    expect(merged.body["state"]).toBe("merged");

    // Nothing more is reviewed on a merged pull request.
    const late = await api("POST", repo, "/pulls/1/reviews", repo.owner, {
      verdict: "comment",
      body: "late",
    });
    expect(late.status).toBe(422);

    const listed = await api("GET", repo, "/pulls/1/reviews", repo.reader);
    expect(
      (listed.body["reviews"] as { verdict: string }[]).map((r) => r.verdict),
    ).toEqual(["request_changes", "approve", "approve", "approve", "approve"]);
  });

  it("let an admin dismiss a review that blocks", async () => {
    const repo = await fixture();
    const agent = await agentFor(repo);
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Add b",
      head: "topic",
    });
    const asked = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "request_changes",
      body: "I object.",
    });
    const id = asked.body["id"] as string;
    const notAdmin = await api(
      "PUT",
      repo,
      `/pulls/1/reviews/${id}/dismiss`,
      repo.writer,
      { reason: "wrong" },
    );
    expect(notAdmin.status).toBe(403);
    const noReason = await api(
      "PUT",
      repo,
      `/pulls/1/reviews/${id}/dismiss`,
      repo.owner,
      {},
    );
    expect(noReason.status).toBe(422);
    const dismissed = await api(
      "PUT",
      repo,
      `/pulls/1/reviews/${id}/dismiss`,
      repo.owner,
      { reason: "the agent misread the diff" },
    );
    expect(dismissed.status).toBe(200);
    expect(dismissed.body).toMatchObject({
      dismissed: true,
      dismissal: { by: repo.owner.login, reason: "the agent misread the diff" },
    });
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({ blockers: [], reviewDecision: "none" });
    const again = await api(
      "PUT",
      repo,
      `/pulls/1/reviews/${id}/dismiss`,
      repo.owner,
      { reason: "again" },
    );
    expect(again.status).toBe(409);
  });

  it("open threads on their own and filter them", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "a.txt": "a2\n" }, "change a");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Change a",
      head: "topic",
    });
    const general = await api("POST", repo, "/pulls/1/threads", repo.reader, {
      body: "Why?",
    });
    expect(general.status).toBe(201);
    expect(general.body).not.toHaveProperty("path");
    // The old side is the merge base, which has a1.
    const old = await api("POST", repo, "/pulls/1/threads", repo.reader, {
      path: "a.txt",
      line: 1,
      side: "old",
      body: "a1 was fine",
    });
    expect(old.status).toBe(201);
    const noPath = await api("POST", repo, "/pulls/1/threads", repo.reader, {
      line: 1,
      body: "where?",
    });
    expect(noPath.status).toBe(422);
    const escape = await api("POST", repo, "/pulls/1/threads", repo.reader, {
      path: "../a.txt",
      body: "where?",
    });
    expect(escape.status).toBe(422);
    await api(
      "PATCH",
      repo,
      `/pulls/1/threads/${general.body["id"] as string}`,
      repo.reader,
      { resolved: true },
    );
    const open = await api(
      "GET",
      repo,
      "/pulls/1/threads?resolved=false",
      repo.reader,
    );
    expect((open.body["threads"] as { id: string }[]).map((t) => t.id)).toEqual(
      [old.body["id"]],
    );
    const all = await api("GET", repo, "/pulls/1/threads", repo.reader);
    expect(all.body["threads"]).toHaveLength(2);
  });

  it("refuse approvals between an agent and its owner", async () => {
    const repo = await fixture();
    // The repository owner's agent; the owner opens the pull request.
    const agent = await agentFor(repo);
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.owner, {
      title: "Add b",
      head: "topic",
    });
    const own = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "approve",
    });
    expect(own.status).toBe(403);
    // The agent opens one; its owner cannot approve it either.
    await commitOn(repo, "agent-topic", { "c.txt": "c\n" }, "add c");
    const opened = await api("POST", repo, "/pulls", agent, {
      title: "Add c",
      head: "agent-topic",
    });
    expect(opened.status).toBe(201);
    const owner = await api("POST", repo, "/pulls/2/reviews", repo.owner, {
      verdict: "approve",
    });
    expect(owner.status).toBe(403);
    // Another agent of the same owner is the same party.
    const sibling = await agentFor(repo);
    const twin = await api("POST", repo, "/pulls/2/reviews", sibling, {
      verdict: "approve",
    });
    expect(twin.status).toBe(403);
    // Anyone else may.
    const other = await api("POST", repo, "/pulls/2/reviews", repo.writer, {
      verdict: "approve",
    });
    expect(other.status).toBe(201);
  });

  it("refuse approvals from whoever pushed commits to the pull request", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.owner, {
      title: "Add b",
      head: "topic",
    });
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredApprovals: { humans: 1 } }],
    });
    // The writer approves, then pushes their own commit: the approval no
    // longer counts, and a new one is refused.
    const early = await api("POST", repo, "/pulls/1/reviews", repo.writer, {
      verdict: "approve",
    });
    expect(early.status).toBe(201);
    await commitOn(
      repo,
      "topic",
      { "c.txt": "c\n" },
      "add c",
      "main",
      repo.writer,
    );
    expect((await api("GET", repo, "/pulls/1", repo.owner)).body).toMatchObject(
      {
        reviewDecision: "review_required",
        approvals: { humans: 0, agents: 0 },
      },
    );
    const late = await api("POST", repo, "/pulls/1/reviews", repo.writer, {
      verdict: "approve",
    });
    expect(late.status).toBe(403);
    expect(late.body["reason"]).toMatch(/pushed commits/);
    // A comment or a request for changes is still theirs to give.
    expect(
      (
        await api("POST", repo, "/pulls/1/reviews", repo.writer, {
          verdict: "request_changes",
          body: "hm",
        })
      ).status,
    ).toBe(201);

    // An agent's push binds its owner too.
    await commitOn(repo, "other", { "d.txt": "d\n" }, "add d");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Add d",
      head: "other",
    });
    const agent = await agentFor(repo);
    await commitOn(repo, "other", { "e.txt": "e\n" }, "add e", "main", agent);
    const owner = await api("POST", repo, "/pulls/2/reviews", repo.owner, {
      verdict: "approve",
    });
    expect(owner.status).toBe(403);
  });

  it("stop counting approvals from reviewers who lost write access", async () => {
    const repo = await fixture();
    await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.owner, {
      title: "Add b",
      head: "topic",
    });
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredApprovals: { humans: 1 } }],
    });
    const approved = await api("POST", repo, "/pulls/1/reviews", repo.writer, {
      verdict: "approve",
    });
    expect(approved.status).toBe(201);
    expect(
      (await api("GET", repo, "/pulls/1", repo.owner)).body["blockers"],
    ).toEqual([]);
    await call(
      "PUT",
      `/api/repos/${repo.owner.login}/${repo.name}/collaborators/${repo.writer.login}`,
      { token: repo.owner.token, body: { role: "read" } },
    );
    const view = await api("GET", repo, "/pulls/1", repo.owner);
    expect(view.body).toMatchObject({
      reviewDecision: "review_required",
      approvals: { humans: 0, agents: 0 },
    });
  });

  it("reconcile a pull request merged outside ore despite its blockers", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Add b",
      head: "topic",
    });
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredApprovals: { humans: 2 } }],
    });
    // Fast-forward main to the head with a plain push.
    await push(repo, "main", [], head);
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.owner, {});
    expect(merged.status).toBe(409);
    expect(merged.body["reason"]).toMatch(/is now merged/);
    expect(merged.body).not.toHaveProperty("blockers");
  });
});

describe("checks", () => {
  it("keep room for a required check on a commit others filled", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [
        { pattern: "main", requiredChecks: [`${repo.owner.login}/build`] },
      ],
    });
    // One writer fills the commit with throwaway checks.
    for (let i = 0; i < 50; i++)
      expect(
        (
          await api(
            "PUT",
            repo,
            `/commits/${head}/checks/junk-${i}`,
            repo.writer,
            { status: "queued" },
          )
        ).status,
      ).toBe(201);
    const more = await api(
      "PUT",
      repo,
      `/commits/${head}/checks/junk-50`,
      repo.writer,
      { status: "queued" },
    );
    expect(more.status).toBe(422);
    // The required one still gets on.
    const required = await api(
      "PUT",
      repo,
      `/commits/${head}/checks/build`,
      repo.owner,
      { conclusion: "success" },
    );
    expect(required.status).toBe(201);
  });

  it("are posted by their author and gate a merge when required", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.owner, {
      title: "Add b",
      head: "topic",
    });
    const id = `${repo.writer.login}/lint`;
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredChecks: [id] }],
    });
    const path = `/commits/${head}/checks/lint`;

    expect(
      (await api("PUT", repo, path, repo.reader, { status: "queued" })).status,
    ).toBe(403);
    expect(
      (await api("PUT", repo, path, repo.writer, { status: "completed" }))
        .status,
    ).toBe(422);
    expect(
      (
        await api(
          "PUT",
          repo,
          `/commits/${"0".repeat(39)}1/checks/lint`,
          repo.writer,
          {
            status: "queued",
          },
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await api("PUT", repo, path, repo.writer, {
          detailsUrl: "http://example.com",
        })
      ).status,
    ).toBe(422);

    const started = await api("PUT", repo, path, repo.writer, {
      title: "Lint",
    });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({
      id,
      status: "in_progress",
      by: repo.writer.login,
    });
    expect(
      (await api("GET", repo, "/pulls/1", repo.reader)).body["blockers"],
    ).toEqual([{ kind: "check_pending", check: id, status: "in_progress" }]);

    const failed = await api("PUT", repo, path, repo.writer, {
      conclusion: "failure",
      summary: "1 problem",
      annotations: [
        { path: "b.txt", line: 1, level: "warning", message: "b is short" },
      ],
    });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({
      status: "completed",
      conclusion: "failure",
      title: "Lint",
    });
    const refused = await api("PUT", repo, "/pulls/1/merge", repo.owner, {});
    expect(refused.status).toBe(409);
    expect(refused.body["blockers"]).toEqual([
      { kind: "check_failed", check: id, conclusion: "failure" },
    ]);

    const fetched = await api(
      "GET",
      repo,
      `/commits/${head}/checks/${repo.writer.login}/lint`,
      repo.reader,
    );
    expect(fetched.body["annotations"]).toEqual([
      { path: "b.txt", line: 1, level: "warning", message: "b is short" },
    ]);

    await api("PUT", repo, path, repo.writer, {
      conclusion: "success",
      annotations: [],
    });
    // Details alone keep the status and conclusion.
    const detailed = await api("PUT", repo, path, repo.writer, {
      summary: "all clear",
    });
    expect(detailed.body).toMatchObject({
      status: "completed",
      conclusion: "success",
      summary: "all clear",
    });
    const listed = await api(
      "GET",
      repo,
      `/commits/${head}/checks`,
      repo.reader,
    );
    expect(listed.body["checks"]).toEqual([
      expect.objectContaining({
        id,
        status: "completed",
        conclusion: "success",
      }),
    ]);
    const view = await api("GET", repo, "/pulls/1", repo.reader);
    expect(view.body).toMatchObject({ blockers: [] });
    expect(view.body["checks"]).toEqual([
      expect.objectContaining({ id, conclusion: "success" }),
    ]);
    expect(
      (await api("PUT", repo, "/pulls/1/merge", repo.owner, {})).status,
    ).toBe(200);
  });

  it("cannot be posted as ore", async () => {
    const repo = await fixture();
    const head = repo.tips.get("main") as string;
    const response = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "ore" },
    });
    expect(response.status).toBe(201);
    const { token } = (await response.json()) as { token: string };
    await call(
      "PUT",
      `/api/repos/${repo.owner.login}/${repo.name}/collaborators/ore`,
      { token: repo.owner.token, body: { role: "write" } },
    );
    const posted = await api(
      "PUT",
      repo,
      `/commits/${head}/checks/ci`,
      { login: "ore", token },
      { conclusion: "success" },
    );
    expect(posted.status).toBe(403);
  });
});

describe("suggestions", () => {
  it("apply as one commit on the head branch and resolve their threads", async () => {
    const repo = await fixture();
    const agent = await agentFor(repo);
    await commitOn(
      repo,
      "topic",
      { "b.txt": "b1\nb2\nb3\n", "src/x.ts": "x2\n" },
      "add b",
    );
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Add b",
      head: "topic",
    });
    const review = await api("POST", repo, "/pulls/1/reviews", agent, {
      verdict: "request_changes",
      findings: [
        { path: "b.txt", line: 2, suggestion: "b2 fixed", body: "fix b2" },
        { path: "src/x.ts", line: 1, suggestion: "x3\nx4", body: "split x" },
        { path: "a.txt", line: 1, suggestion: "a2", body: "later" },
        { path: "b.txt", line: 3, body: "no suggestion" },
      ],
    });
    const [onB, onX, onA, plain] = (
      review.body["findings"] as { id: string }[]
    ).map((thread) => thread.id) as [string, string, string, string];
    const before = repo.tips.get("topic") as string;

    expect(
      (
        await api("POST", repo, "/pulls/1/suggestions", repo.reader, {
          threads: [onB],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("POST", repo, "/pulls/1/suggestions", repo.writer, {
          threads: [plain],
        })
      ).status,
    ).toBe(422);

    const applied = await api(
      "POST",
      repo,
      "/pulls/1/suggestions",
      repo.writer,
      {
        threads: [onB, onX],
      },
    );
    expect(applied.status).toBe(201);
    const commitId = applied.body["commit"] as string;
    expect(await fileAt(repo, commitId, "b.txt")).toBe("b1\nb2 fixed\nb3\n");
    expect(await fileAt(repo, commitId, "src/x.ts")).toBe("x3\nx4\n");
    expect(await fileAt(repo, commitId, "a.txt")).toBe("a1\n");
    const made = await readCommit(repo, commitId);
    expect(made?.parents).toEqual([before]);
    expect(made?.message).toMatch(/^Apply 2 suggestions/);
    expect(
      (await api("GET", repo, "/branches/topic", repo.reader)).body["oid"],
    ).toBe(commitId);
    expect(applied.body["threads"]).toEqual([
      expect.objectContaining({
        id: onB,
        resolved: true,
        applied: expect.objectContaining({ commit: commitId }),
      }),
      expect.objectContaining({ id: onX, resolved: true }),
    ]);
    repo.tips.set("topic", commitId);
    repo.files.set(commitId, {
      ...(repo.files.get(before) as Record<string, string>),
      "b.txt": "b1\nb2 fixed\nb3\n",
      "src/x.ts": "x3\nx4\n",
    });

    const again = await api("POST", repo, "/pulls/1/suggestions", repo.writer, {
      threads: [onB],
    });
    expect(again.status).toBe(409);

    // a.txt is unchanged since the review, so its suggestion still applies
    // after the head moved; one on a file changed since is outdated.
    const late = await api("POST", repo, "/pulls/1/threads", agent, {
      path: "b.txt",
      line: 1,
      suggestion: "b0",
      body: "b0",
    });
    await commitOn(repo, "topic", { "b.txt": "b1\nb2 fixed\nb3\nb4\n" }, "b4");
    const outdated = await api(
      "POST",
      repo,
      "/pulls/1/suggestions",
      repo.writer,
      {
        threads: [late.body["id"]],
      },
    );
    expect(outdated.status).toBe(409);
    expect(outdated.body["reason"]).toMatch(/outdated/);
    const stillGood = await api(
      "POST",
      repo,
      "/pulls/1/suggestions",
      repo.owner,
      {
        threads: [onA],
      },
    );
    expect(stillGood.status).toBe(201);
    expect(
      await fileAt(repo, stillGood.body["commit"] as string, "a.txt"),
    ).toBe("a2\n");
  });
});

describe("checks after their poster loses access", () => {
  it("stop meeting a required check", async () => {
    const repo = await fixture();
    const head = await commitOn(repo, "topic", { "b.txt": "b\n" }, "add b");
    await api("POST", repo, "/pulls", repo.owner, {
      title: "Add b",
      head: "topic",
    });
    const id = `${repo.writer.login}/scan`;
    await api("PUT", repo, "/branch-rules", repo.owner, {
      rules: [{ pattern: "main", requiredChecks: [id] }],
    });
    await api("PUT", repo, `/commits/${head}/checks/scan`, repo.writer, {
      conclusion: "success",
    });
    expect(
      (await api("GET", repo, "/pulls/1", repo.owner)).body["blockers"],
    ).toEqual([]);
    await call(
      "PUT",
      `/api/repos/${repo.owner.login}/${repo.name}/collaborators/${repo.writer.login}`,
      { token: repo.owner.token, body: { role: "read" } },
    );
    expect(
      (await api("GET", repo, "/pulls/1", repo.owner)).body["blockers"],
    ).toEqual([{ kind: "check_missing", check: id }]);
    const ci = await api(
      "GET",
      repo,
      `/commits/${head}/checks/ore/ci`,
      repo.owner,
    );
    expect(ci.status).toBe(404);
    expect(ci.body["reason"]).toMatch(/no CI run/);
  });
});

describe("stacked pull requests", () => {
  it("show their stack and move onto the base when the one below merges", async () => {
    const repo = await fixture();
    await commitOn(repo, "step-1", { "a.txt": "a\n" }, "step 1");
    await commitOn(repo, "step-2", { "b.txt": "b\n" }, "step 2", "step-1");
    await commitOn(repo, "step-3", { "c.txt": "c\n" }, "step 3", "step-2");
    for (const [title, head, base, draft] of [
      ["Step one", "step-1", "main", false],
      ["Step two", "step-2", "step-1", false],
      ["Step three", "step-3", "step-2", true],
    ] as const)
      expect(
        (
          await api("POST", repo, "/pulls", repo.writer, {
            title,
            head,
            base,
            ...(draft ? { draft } : {}),
          })
        ).status,
      ).toBe(201);

    // The middle one sees what it is stacked on and what is stacked on it.
    expect(
      (await api("GET", repo, "/pulls/2", repo.reader)).body,
    ).toMatchObject({
      stack: {
        below: [{ number: 1, title: "Step one", base: "main" }],
        above: [{ number: 3, title: "Step three", draft: true }],
      },
    });
    // The bottom sees the whole way up only one step: those on its head.
    expect(
      (await api("GET", repo, "/pulls/1", repo.reader)).body["stack"],
    ).toEqual({
      below: [],
      above: [{ number: 2, title: "Step two", base: "step-1" }],
    });
    expect(
      (await api("GET", repo, "/pulls/3", repo.reader)).body["stack"],
    ).toMatchObject({ below: [{ number: 1 }, { number: 2 }], above: [] });

    // The page draws it, top first, the one viewed marked.
    const response = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: repo.reader.token }).toString(),
    });
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const html = await (
      await call("GET", `/${repo.owner.login}/${repo.name}/pulls/2`, {
        headers: { cookie },
      })
    ).text();
    expect(html).toContain("Stack · 3 pull requests");
    expect(html.indexOf("Step three")).toBeLessThan(
      html.indexOf('class="stack-current"'),
    );
    expect(html).toContain(`/${repo.owner.login}/${repo.name}/pulls/1"`);

    // Merged with its branch deleted, the bottom one hands its base on.
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
      deleteHeadBranch: true,
    });
    expect(merged.body).toMatchObject({
      headBranchDeleted: true,
      retargeted: [2],
    });
    const second = await api("GET", repo, "/pulls/2", repo.reader);
    expect(second.body).toMatchObject({
      state: "open",
      base: "main",
      commits: 1,
      stack: { below: [], above: [{ number: 3 }] },
    });
    expect(
      (await api("GET", repo, "/pulls/3", repo.reader)).body,
    ).toMatchObject({ base: "step-2" });

    // Merged keeping its branch, nothing moves: the branch is still there.
    const kept = await api("PUT", repo, "/pulls/2/merge", repo.writer, {
      method: "merge",
    });
    expect(kept.status).toBe(200);
    expect(kept.body["retargeted"]).toBeUndefined();
    const third = await api("GET", repo, "/pulls/3", repo.reader);
    expect(third.body).toMatchObject({ state: "open", base: "step-2" });
    expect(third.body["stack"]).toBeUndefined();
  });

  it("do not stack on the default branch, nor move when the branch stays", async () => {
    const repo = await fixture();
    await push(repo, "release", [], await mainTip(repo));
    await commitOn(repo, "main", { "a.txt": "a\n" }, "on main");
    await commitOn(repo, "feature", { "f.txt": "f\n" }, "feature");
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Release",
      head: "main",
      base: "release",
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Feature",
      head: "feature",
    });
    // A pull request from main is not one those into main are stacked on.
    expect(
      (await api("GET", repo, "/pulls/1", repo.reader)).body["stack"],
    ).toBeUndefined();
    expect(
      (await api("GET", repo, "/pulls/2", repo.reader)).body["stack"],
    ).toBeUndefined();
    // Merged asking to delete main: the deletion is refused, and the pull
    // request into main stays there.
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
      deleteHeadBranch: true,
    });
    expect(merged.body).toMatchObject({
      state: "merged",
      headBranchDeleted: false,
    });
    expect(merged.body["retargeted"]).toBeUndefined();
    expect(
      (await api("GET", repo, "/pulls/2", repo.reader)).body,
    ).toMatchObject({ state: "open", base: "main" });
  });

  it("leave a stacked pull request where it is when the move is refused", async () => {
    const repo = await fixture();
    await commitOn(repo, "lower", { "a.txt": "a\n" }, "lower");
    await commitOn(repo, "upper", { "b.txt": "b\n" }, "upper", "lower");
    // `upper` is proposed into main already, and into `lower`.
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Lower",
      head: "lower",
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Upper",
      head: "upper",
    });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Upper on lower",
      head: "upper",
      base: "lower",
    });
    const merged = await api("PUT", repo, "/pulls/1/merge", repo.writer, {
      method: "fast-forward",
      deleteHeadBranch: true,
    });
    // The duplicate is not made; the merge and the deletion go on.
    expect(merged.body).toMatchObject({
      state: "merged",
      headBranchDeleted: true,
    });
    expect(merged.body["retargeted"]).toBeUndefined();
    expect(
      (await api("GET", repo, "/pulls/3", repo.reader)).body,
    ).toMatchObject({ base: "lower" });
  });
});
