// Code search: a literal text in the paths and lines of a repository's
// files at a ref.

import { describe, expect, it } from "vitest";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface Results {
  ref: string;
  query: string;
  results: {
    path: string;
    pathMatch: boolean;
    lines: { line: number; text: string }[];
    count: number;
  }[];
  truncated: boolean;
  skipped: number;
}

// main: README.md, src/app.ts, src/util/strings.ts, logo.bin (binary).
async function seed(user: TestUser, path: string): Promise<string> {
  const readme = await blob("# Hello\nSee src for the code.\n");
  const app = await blob(
    'import { shout } from "./util/strings";\nconsole.log(shout("hello"));\n// HELLO again\n',
  );
  const strings = await blob(
    "export function shout(text: string) {\n  return text.toUpperCase();\n}\n",
  );
  const logo = await blob("hello\0binary");
  const util = await tree([
    { mode: "100644", name: "strings.ts", oid: strings.oid },
  ]);
  const src = await tree([
    { mode: "100644", name: "app.ts", oid: app.oid },
    { mode: "40000", name: "util", oid: util.oid },
  ]);
  const root = await tree([
    { mode: "100644", name: "README.md", oid: readme.oid },
    { mode: "100644", name: "logo.bin", oid: logo.oid },
    { mode: "40000", name: "src", oid: src.oid },
  ]);
  const head = await commit({ tree: root.oid, message: "Seed" });
  const response = await call("POST", `/${path}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      [head, root, src, util, readme, app, strings, logo],
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  return head.oid;
}

describe("code search", () => {
  it("finds text in paths and lines, ignoring case by default", async () => {
    const [owner, stranger] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    const head = await seed(owner, repo);
    const find = async (query: string, user: TestUser = owner) => {
      const response = await call("GET", `/api/repos/${repo}/search?${query}`, {
        token: user.token,
      });
      return {
        status: response.status,
        body: (await response.json()) as Results,
      };
    };

    const hello = await find("q=hello");
    expect(hello.status).toBe(200);
    expect(hello.body.ref).toBe("main");
    // The binary file's bytes are not searched; tree order, name order.
    expect(hello.body.results.map((r) => r.path)).toEqual([
      "README.md",
      "src/app.ts",
    ]);
    expect(hello.body.results[1]).toEqual({
      path: "src/app.ts",
      pathMatch: false,
      lines: [
        { line: 2, text: 'console.log(shout("hello"));' },
        { line: 3, text: "// HELLO again" },
      ],
      count: 2,
      lineCount: 3,
    });

    const exact = await find("q=HELLO&case=sensitive");
    expect(exact.body.results.map((r) => r.path)).toEqual(["src/app.ts"]);
    expect(exact.body.results[0]?.lines).toEqual([
      { line: 3, text: "// HELLO again" },
    ]);

    // A path matches on its own, and `path` narrows the walk.
    const byPath = await find("q=strings&path=src/util");
    expect(byPath.body.results).toEqual([
      {
        path: "src/util/strings.ts",
        pathMatch: true,
        lines: [],
        count: 0,
        lineCount: 3,
      },
    ]);
    // The directory searched is not part of what a path must match.
    expect((await find("q=util&path=src/util")).body.results).toEqual([]);
    const atCommit = await find(`q=shout&ref=${head}`);
    expect(atCommit.body.results.map((r) => r.path)).toEqual([
      "src/app.ts",
      "src/util/strings.ts",
    ]);

    expect((await find("q=x")).status).toBe(422);
    expect((await find("q=hello&case=maybe")).status).toBe(422);
    expect((await find("q=hello&path=nope")).status).toBe(404);
    expect((await find("q=hello&ref=nope")).status).toBe(404);
    expect((await find("q=hello", stranger)).status).toBe(404);
  });

  it("says when it listed fewer files than matched", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    // Two files that do not match, then 101 that do: the last batch read
    // goes past the 100 listed.
    const other = await blob("nothing here\n");
    const hit = await blob("a match\n");
    const entries = [
      { mode: "100644" as const, name: "a0", oid: other.oid },
      { mode: "100644" as const, name: "a1", oid: other.oid },
      ...Array.from({ length: 101 }, (_, i) => ({
        mode: "100644" as const,
        name: `m${String(i).padStart(3, "0")}`,
        oid: hit.oid,
      })),
    ];
    const root = await tree(entries);
    const head = await commit({ tree: root.oid, message: "Many" });
    const pushed = await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
        [head, root, other, hit],
        "report-status",
      ),
    });
    expect(pushed.status).toBe(200);
    const body = (await (
      await call("GET", `/api/repos/${repo}/search?q=match`, {
        token: owner.token,
      })
    ).json()) as Results;
    expect(body.results).toHaveLength(100);
    expect(body.truncated).toBe(true);

    // A repository with nothing pushed has nothing to find.
    const empty = await createRepo(owner);
    const none = await call(
      "GET",
      `/api/repos/${owner.login}/${empty}/search?q=match`,
      { token: owner.token },
    );
    expect(none.status).toBe(200);
    expect(await none.json()).toMatchObject({ commit: null, results: [] });
  });
});
