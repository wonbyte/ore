// The browser workspace: several text files edited, created and deleted
// as one commit, from the API and the workspace page's form, each change
// checked against the version it was made to.

import { describe, expect, it } from "vitest";
import { changesFrom, commitList, normalPath } from "../src/ui/pages/Workspace";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function repoWithReadme(owner: TestUser): Promise<string> {
  const name = await createRepo(owner);
  const first = await simpleCommit("README.md", "hi\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  return `${owner.login}/${name}`;
}

async function cookieOf(token: string): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

async function shaOf(user: TestUser, repo: string, path: string) {
  const blob = await call(
    "GET",
    `/api/repos/${repo}/blob?path=${encodeURIComponent(path)}`,
    { token: user.token },
  );
  return ((await blob.json()) as { oid: string }).oid;
}

async function textOf(user: TestUser, repo: string, path: string) {
  const file = await call("GET", `/api/repos/${repo}/contents/${path}`, {
    token: user.token,
  });
  return file.status === 200 ? file.text() : null;
}

describe("browser workspace", () => {
  it("commits several changes as one commit from the API", async () => {
    const owner = await createUser();
    const repo = await repoWithReadme(owner);
    const commit = (body: unknown, user = owner) =>
      call("POST", `/api/repos/${repo}/commits`, { token: user.token, body });
    const readme = await shaOf(owner, repo, "README.md");

    const made = await commit({
      changes: [
        { path: "README.md", content: "hello\n", sha: readme },
        { path: "src/a.ts", content: "export const a = 1;\n" },
        { path: "docs/guide.md", content: "# Guide\n" },
      ],
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const answer = (await made.json()) as { commit: string; paths: string[] };
    expect(answer.paths).toEqual(["README.md", "src/a.ts", "docs/guide.md"]);
    expect(await textOf(owner, repo, "README.md")).toBe("hello\n");
    expect(await textOf(owner, repo, "src/a.ts")).toBe("export const a = 1;\n");
    // One commit, with a message saying how many.
    const log = (await (
      await call("GET", `/api/repos/${repo}/commits`, { token: owner.token })
    ).json()) as { commits?: { message: string }[] } | { message: string }[];
    const commits = Array.isArray(log) ? log : (log.commits ?? []);
    expect(commits[0]!.message.trim()).toBe("Update 3 files");
    expect(commits).toHaveLength(2);

    // A rename (a delete and a new file) and an edit, together.
    const guide = await shaOf(owner, repo, "docs/guide.md");
    const renamed = await commit({
      message: "Move the guide",
      changes: [
        { path: "docs/guide.md", sha: guide },
        { path: "GUIDE.md", content: "# Guide\n" },
      ],
    });
    expect(renamed.status).toBe(201);
    expect(await textOf(owner, repo, "docs/guide.md")).toBeNull();
    expect(await textOf(owner, repo, "GUIDE.md")).toBe("# Guide\n");

    // A change made to an older version lands nowhere: nothing commits.
    const stale = await commit({
      changes: [
        { path: "README.md", content: "again\n", sha: readme },
        { path: "new.txt", content: "x\n" },
      ],
    });
    expect(stale.status).toBe(409);
    expect(await textOf(owner, repo, "new.txt")).toBeNull();
    // A new file whose path exists already, too.
    expect(
      (await commit({ changes: [{ path: "GUIDE.md", content: "y\n" }] }))
        .status,
    ).toBe(409);

    // Refused outright.
    for (const changes of [
      [],
      [
        { path: "a", content: "1" },
        { path: "a", content: "2" },
      ],
      [
        { path: "x", content: "1" },
        { path: "x/y", content: "2" },
      ],
      [{ path: ".git/config", content: "1" }],
      [{ path: "/abs", content: "1" }],
      [{ path: "gone.txt" }],
      [{ path: "nul.txt", content: "a\u0000b" }],
    ])
      expect((await commit({ changes })).status).toBe(422);
    expect(
      (
        await commit({
          changes: [
            {
              path: "GUIDE.md",
              content: "# Guide\n",
              sha: await shaOf(owner, repo, "GUIDE.md"),
            },
          ],
        })
      ).status,
    ).toBe(422);

    // A directory whose every file goes may become a file of its name;
    // one that keeps a file may not.
    const kept = await commit({
      changes: [
        { path: "src/a.ts", sha: await shaOf(owner, repo, "src/a.ts") },
        { path: "src", content: "now a file\n" },
      ],
    });
    expect(kept.status, await kept.clone().text()).toBe(201);
    expect(await textOf(owner, repo, "src")).toBe("now a file\n");
    expect(
      (await commit({ changes: [{ path: "docs", content: "x\n" }] })).status,
    ).toBe(201);
    await commit({
      changes: [
        { path: "lib/one.ts", content: "1\n" },
        { path: "lib/two.ts", content: "2\n" },
      ],
    });
    expect(
      (
        await commit({
          changes: [
            { path: "lib/one.ts", sha: await shaOf(owner, repo, "lib/one.ts") },
            { path: "lib", content: "x\n" },
          ],
        })
      ).status,
    ).toBe(422);

    // A credential is refused, as from any editor, and nothing commits.
    const aws = ["AK", "IA", "QW3ER5TY7UI2OP4A"].join("");
    const leaked = await commit({
      changes: [
        { path: "ok.txt", content: "fine\n" },
        { path: "config.env", content: `KEY=${aws}\n` },
      ],
    });
    expect(leaked.status).toBe(422);
    expect(((await leaked.json()) as { reason: string }).reason).toMatch(
      /^secret found: AWS access key in config\.env:1/,
    );
    expect(await textOf(owner, repo, "ok.txt")).toBeNull();

    // The branch's rules hold: a writer cannot commit to an admin's branch.
    const writer = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    expect(
      (await commit({ changes: [{ path: "w.txt", content: "w" }] }, writer))
        .status,
    ).toBe(403);

    // Readers do not write.
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    expect(
      (await commit({ changes: [{ path: "r.txt", content: "r" }] }, reader))
        .status,
    ).toBe(403);
  });

  it("commits from the workspace page's form", async () => {
    const owner = await createUser();
    const repo = await repoWithReadme(owner);
    const cookie = await cookieOf(owner.token);
    const page = await (
      await call("GET", `/${repo}/workspace?path=README.md`, {
        headers: { cookie },
      })
    ).text();
    expect(page).toContain("Commit to main");
    expect(page).toContain("hi\n");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
    expect(csrf).not.toBe("");
    // The tree and a file link to it.
    const tree = await (
      await call("GET", `/${repo}/tree`, { headers: { cookie } })
    ).text();
    expect(tree).toContain(`href="/${repo}/workspace"`);
    const blob = await (
      await call("GET", `/${repo}/blob?path=README.md`, { headers: { cookie } })
    ).text();
    expect(blob).toContain("Open in workspace");

    const readme = await shaOf(owner, repo, "README.md");
    const post = (changes: string) =>
      call("POST", `/${repo}/workspace`, {
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        rawBody: new URLSearchParams({
          csrf,
          branch: "main",
          message: "",
          changes,
        }).toString(),
      });
    const changes = JSON.stringify(
      commitList({
        "README.md": { sha: readme, text: "one\ntwo\n", crlf: true },
        "notes.md": { text: "new\n", crlf: false },
      }),
    );
    const posted = await post(changes);
    expect(posted.status).toBe(303);
    const location = posted.headers.get("location")!;
    expect(location).toMatch(
      new RegExp(`^/${repo}/workspace\\?ref=main&done=[0-9a-f]{40}$`),
    );
    // The file had CRLF, and keeps it.
    expect(await textOf(owner, repo, "README.md")).toBe("one\r\ntwo\r\n");
    expect(await textOf(owner, repo, "notes.md")).toBe("new\n");
    const done = await (
      await call("GET", location, { headers: { cookie } })
    ).text();
    expect(done).toContain("Committed");

    // The same again: made to an older version, so refused, back to the
    // workspace, where the changes are kept in the tab.
    const refused = await post(changes);
    expect(refused.headers.get("location")).toBe(
      `/${repo}/workspace?ref=main&error=files-changed`,
    );
    expect((await post("not json")).headers.get("location")).toBe(
      `/${repo}/workspace?ref=main&error=invalid`,
    );
  });

  it("reads back only the changes it writes", () => {
    expect(changesFrom("{}")).toEqual({});
    expect(
      changesFrom(JSON.stringify({ a: { sha: "x", crlf: false } })),
    ).toEqual({ a: { sha: "x", crlf: false } });
    for (const bad of ["[]", "null", "{", '{"a":{"crlf":false}}', '{"a":1}'])
      expect(changesFrom(bad)).toBeNull();
    // More than a commit takes is kept, so some can be reverted.
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [
        `f${i}`,
        { text: "", crlf: false },
      ]),
    );
    expect(Object.keys(changesFrom(JSON.stringify(many))!)).toHaveLength(150);
    expect(normalPath("  /docs//notes.md/ ")).toBe("docs/notes.md");
    expect(
      commitList({
        b: { text: "x\n", crlf: true, sha: "s" },
        a: { sha: "t", crlf: false },
      }),
    ).toEqual([
      { path: "a", sha: "t" },
      { path: "b", content: "x\r\n", sha: "s" },
    ]);
  });
});
