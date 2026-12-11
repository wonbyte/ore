// CODEOWNERS: the parser and matcher, the owners a pull request's files
// list shows, and the merge blocker under requireCodeOwnerReview.

import { describe, expect, it } from "vitest";
import {
  MAX_CODEOWNERS_BYTES,
  ownersOf,
  parseCodeOwners,
  patternRegExp,
  unapprovedFiles,
} from "../src/git/codeowners";
import { describeBlocker } from "../src/api/blocker";
import { ownerHref } from "../src/ui/pages/PullChanges";
import {
  codeOwnerGaps,
  MAX_OWNER_LOOKUPS,
  readCodeOwners,
} from "../src/api/codeowners";
import type { Catalog } from "../src/catalog/catalog";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

function matches(pattern: string, path: string): boolean {
  const regex = patternRegExp(pattern);
  if (typeof regex === "string") throw new Error(regex);
  return regex.test(path);
}

describe("CODEOWNERS patterns", () => {
  it("match in linear time, however many wildcards a pattern has", () => {
    const hostile = `${"**a".repeat(150)}**b`;
    const path = `${"a".repeat(4000)}c`;
    const started = Date.now();
    expect(matches(hostile, path)).toBe(false);
    expect(matches(`${"*a".repeat(200)}*b`, path)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("match as gitignore patterns do", () => {
    // No slash: any depth, the file or everything under a directory.
    expect(matches("*.ts", "a.ts")).toBe(true);
    expect(matches("*.ts", "src/deep/a.ts")).toBe(true);
    expect(matches("*.ts", "a.tsx")).toBe(false);
    expect(matches("docs", "docs/a.md")).toBe(true);
    expect(matches("docs", "src/docs/a.md")).toBe(true);
    expect(matches("*", "any/thing")).toBe(true);
    // A leading or middle slash anchors at the root.
    expect(matches("/docs", "src/docs/a.md")).toBe(false);
    expect(matches("/docs", "docs/a.md")).toBe(true);
    expect(matches("src/api", "src/api/pulls.ts")).toBe(true);
    expect(matches("src/api", "lib/src/api/pulls.ts")).toBe(false);
    // A trailing slash: only what is under a directory.
    expect(matches("build/", "build")).toBe(false);
    expect(matches("build/", "app/build/out.js")).toBe(true);
    // * stays within a segment; ** crosses them; ? is one character.
    expect(matches("src/*.ts", "src/a.ts")).toBe(true);
    expect(matches("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(matches("src/**/db/", "src/db/schema.sql")).toBe(true);
    expect(matches("src/**/db/", "src/a/b/db/schema.sql")).toBe(true);
    expect(matches("**/test", "x/test/a.ts")).toBe(true);
    expect(matches("lib/**", "lib/a/b.c")).toBe(true);
    expect(matches("lib/**", "lib")).toBe(false);
    expect(matches("a?c.md", "abc.md")).toBe(true);
    expect(matches("a?c.md", "a/c.md")).toBe(false);
    // Regular expression characters are literal.
    expect(matches("a+b.(c)", "a+b.(c)")).toBe(true);
    expect(matches("a+b.(c)", "aab.xc")).toBe(false);
    expect(matches("\\#notes", "#notes")).toBe(true);
    // A wildcard in the last segment names files there, not beneath.
    expect(matches("docs/*", "docs/a.md")).toBe(true);
    expect(matches("docs/*", "docs/build-app/x.md")).toBe(false);
    expect(matches("/docs/*.md", "docs/a/b.md")).toBe(false);
    expect(matches("*.js", "lib/a.js")).toBe(true);
    // Backslash escapes: a space, a literal star; "/" alone is the root.
    expect(matches("my\\ file.md", "docs/my file.md")).toBe(true);
    expect(matches("a\\*b", "a*b")).toBe(true);
    expect(matches("a\\*b", "axb")).toBe(false);
    expect(matches("a\\*", "a*/b")).toBe(true);
    expect(matches("/", "any/thing")).toBe(true);
    expect(typeof patternRegExp("\\[x\\]")).toBe("object");
  });

  it("refuses what GitHub does not support", () => {
    expect(patternRegExp("!keep.ts")).toMatch(/negated/);
    expect(patternRegExp("[ab].ts")).toMatch(/ranges/);
    expect(patternRegExp("x".repeat(600))).toMatch(/longer/);
  });
});

describe("parseCodeOwners", () => {
  it("reads rules, comments and errors; the last match wins", () => {
    const parsed = parseCodeOwners(
      [
        "# Owners",
        "*            @Alice  @alice # twice is once",
        "/docs/       @docs-org",
        "/docs/drafts/",
        "*.go         @team/backend",
        "*.rs         someone@example.com",
        "!x           @bob",
        "\\#weird     @bob",
        "",
      ].join("\r\n"),
    );
    expect(parsed.rules.map((rule) => [rule.line, rule.owners])).toEqual([
      [2, ["alice"]],
      [3, ["docs-org"]],
      [4, []],
      [5, ["team/backend"]],
      [8, ["bob"]],
    ]);
    expect(parsed.errors.map((error) => error.line)).toEqual([6, 7]);
    expect(parsed.errors[0]!.message).toMatch(/@org\/team of a team/);
    // A team slug is lower-case letters, digits and inner hyphens.
    expect(parseCodeOwners("* @acme/-bad\n").errors).toHaveLength(1);
    expect(parseCodeOwners("* @acme/a/b\n").errors).toHaveLength(1);
    expect(ownersOf(parsed, "src/a.ts")).toEqual(["alice"]);
    expect(ownersOf(parsed, "docs/guide.md")).toEqual(["docs-org"]);
    // A later line with no owners leaves its files unowned.
    expect(ownersOf(parsed, "docs/drafts/x.md")).toEqual([]);
    expect(ownersOf(parseCodeOwners(""), "a")).toEqual([]);
    // An escaped space stays in the pattern.
    const spaced = parseCodeOwners("docs/my\\ file.md @alice\n");
    expect(spaced.errors).toEqual([]);
    expect(ownersOf(spaced, "docs/my file.md")).toEqual(["alice"]);
  });

  it("finds the files no owner approved", () => {
    const files = [
      { path: "a", owners: ["alice"] },
      { path: "b", owners: ["org", "carol"] },
      { path: "c", owners: [] },
    ];
    const members = new Map([["org", new Set(["dave"])]]);
    expect(unapprovedFiles(files, new Set(), members)).toEqual(
      files.slice(0, 2),
    );
    expect(unapprovedFiles(files, new Set(["alice"]), members)).toEqual([
      files[1],
    ]);
    // An organisation approves through any member.
    expect(unapprovedFiles(files, new Set(["alice", "dave"]), members)).toEqual(
      [],
    );
  });

  it("links each owner to its page", () => {
    expect(ownerHref("alice")).toBe("/alice");
    expect(ownerHref("acme/core")).toBe("/settings/orgs/acme/teams/core");
  });

  it("describes its blockers", () => {
    expect(
      describeBlocker({
        kind: "code_owners_missing",
        files: [{ path: "src/a.ts", owners: ["alice", "org"] }],
        count: 3,
      }),
    ).toBe(
      "3 file(s) need a code owner's approval, such as src/a.ts (@alice, @org)",
    );
    expect(
      describeBlocker({ kind: "code_owners_unchecked", reason: "why" }),
    ).toBe("code owner review cannot be checked: why");
  });
});

describe("readCodeOwners", () => {
  function storage(files: Record<string, string | "huge">) {
    return {
      readFile: async ({ path }: { path: string }) => {
        const text = files[path];
        if (text === undefined) return null;
        if (text === "huge")
          throw Object.assign(new Error("too big"), {
            name: "ArtifactsError",
            code: "MEMORY_LIMIT",
          });
        return new Blob([text]);
      },
    } as unknown as ArtifactsRepo;
  }

  it("reads GitHub's places in GitHub's order", async () => {
    const found = await readCodeOwners(
      storage({
        CODEOWNERS: "* @old\n",
        ".github/CODEOWNERS": "* @new\n",
        "docs/CODEOWNERS": "* @docs\n",
      }),
      "c",
    );
    expect(found.kind === "found" && found.path).toBe(".github/CODEOWNERS");
    const own = await readCodeOwners(
      storage({ ".ore/CODEOWNERS": "", ".github/CODEOWNERS": "" }),
      "c",
    );
    expect(own.kind === "found" && own.path).toBe(".ore/CODEOWNERS");
    expect(await readCodeOwners(storage({}), "c")).toEqual({ kind: "none" });
  });

  it("reports a file too large to read instead of failing", async () => {
    expect(
      await readCodeOwners(storage({ ".github/CODEOWNERS": "huge" }), "c"),
    ).toEqual({ kind: "too_large", path: ".github/CODEOWNERS" });
    expect(
      await readCodeOwners(
        storage({ CODEOWNERS: "#".repeat(MAX_CODEOWNERS_BYTES + 1) }),
        "c",
      ),
    ).toEqual({ kind: "too_large", path: "CODEOWNERS" });
  });
});

describe("codeOwnerGaps", () => {
  const catalog = {
    getMembers: async (name: string) =>
      name === "org" ? { dave: "member" } : {},
    findUser: async () => null,
  } as unknown as Catalog;
  const found = {
    kind: "found" as const,
    path: "CODEOWNERS",
    codeOwners: parseCodeOwners("* @org\n"),
  };
  const changes = [{ path: "a", owners: ["org"] }];

  it("says when it cannot tell", async () => {
    expect(
      await codeOwnerGaps(
        catalog,
        { kind: "too_large", path: "CODEOWNERS" },
        [],
        [],
      ),
    ).toEqual({ unchecked: expect.stringMatching(/larger than/) });
    expect(await codeOwnerGaps(catalog, found, null, [])).toEqual({
      unchecked: "too many files changed to check their owners",
    });
    const many = [
      {
        path: "a",
        owners: Array.from(
          { length: MAX_OWNER_LOOKUPS + 1 },
          (_, i) => `o${i}`,
        ),
      },
    ];
    expect(await codeOwnerGaps(catalog, found, many, ["x"])).toEqual({
      unchecked: expect.stringMatching(/more than/),
    });
  });

  it("asks nothing without a CODEOWNERS file", async () => {
    expect(await codeOwnerGaps(catalog, { kind: "none" }, [], [])).toEqual({
      unapproved: [],
    });
  });

  it("counts members' approvals for their organisation", async () => {
    expect(await codeOwnerGaps(catalog, found, changes, [])).toEqual({
      unapproved: changes,
    });
    expect(await codeOwnerGaps(catalog, found, changes, ["eve"])).toEqual({
      unapproved: changes,
    });
    expect(await codeOwnerGaps(catalog, found, changes, ["dave"])).toEqual({
      unapproved: [],
    });
  });

  it("counts a team's members who are still in its organisation", async () => {
    const teams = {
      getMembers: async (name: string) =>
        name === "org" ? { dave: "member", erin: "admin" } : {},
      getTeam: async (org: string, slug: string) =>
        org === "org" && slug === "core"
          ? { team: { slug }, members: ["dave", "gone"] }
          : null,
    } as unknown as Catalog;
    const owned = {
      kind: "found" as const,
      path: "CODEOWNERS",
      codeOwners: parseCodeOwners("* @org/core\n"),
    };
    const files = [{ path: "a", owners: ["org/core"] }];
    expect(await codeOwnerGaps(teams, owned, files, ["dave"])).toEqual({
      unapproved: [],
    });
    // An organisation member outside the team, and a team member who left
    // the organisation, approve nothing for it.
    for (const login of ["erin", "gone"])
      expect(await codeOwnerGaps(teams, owned, files, [login])).toEqual({
        unapproved: files,
      });
    const missing = [{ path: "a", owners: ["org/none"] }];
    expect(await codeOwnerGaps(teams, owned, missing, ["dave"])).toEqual({
      unapproved: missing,
    });
  });
});

// ---- through the API ---------------------------------------------------------

type Files = Record<string, string>;

// The trees and blobs of a set of files, and the root tree's id.
async function buildTree(files: Files, objects: GitObject[]): Promise<string> {
  const here = new Map<string, string>();
  const below = new Map<string, Files>();
  for (const [path, text] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash === -1) here.set(path, text);
    else {
      const dir = path.slice(0, slash);
      below.set(dir, { ...below.get(dir), [path.slice(slash + 1)]: text });
    }
  }
  const entries: { mode: "100644" | "40000"; name: string; oid: string }[] = [];
  for (const [name, text] of here) {
    const object = await blob(text);
    objects.push(object);
    entries.push({ mode: "100644", name, oid: object.oid });
  }
  for (const [name, sub] of below)
    entries.push({ mode: "40000", name, oid: await buildTree(sub, objects) });
  // Git's order: a tree sorts as if its name ended in "/".
  const key = (entry: (typeof entries)[number]) =>
    entry.mode === "40000" ? `${entry.name}/` : entry.name;
  entries.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const object = await tree(entries);
  objects.push(object);
  return object.oid;
}

async function pushFiles(
  user: TestUser,
  repo: string,
  ref: string,
  files: Files,
  parent?: string,
  old: string = ZERO,
): Promise<string> {
  const objects: GitObject[] = [];
  const root = await buildTree(files, objects);
  const made = await commit({
    tree: root,
    parents: parent === undefined ? [] : [parent],
    message: ref,
  });
  objects.push(made);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: made.oid }],
      objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  const text = new TextDecoder().decode(await response.arrayBuffer());
  expect(text).toContain(`ok ${ref}`);
  return made.oid;
}

interface PullView {
  reviewDecision: string;
  blockers: { kind: string; files?: unknown; count?: number }[];
  requirements: { codeOwners: boolean };
}

describe("code owner review", () => {
  it("shows owners and blocks the merge until an owner approves", async () => {
    const owner = await createUser();
    const alice = await createUser();
    const dave = await createUser();
    const author = await createUser();
    const org = unique("org");
    expect(
      (
        await call("POST", "/api/orgs", {
          token: owner.token,
          body: { name: org },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${dave.login}`, {
          token: owner.token,
          body: { role: "member" },
        })
      ).status,
    ).toBe(200);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    for (const user of [alice, dave, author])
      expect(
        (
          await call("PUT", `/api/repos/${repo}/collaborators/${user.login}`, {
            token: owner.token,
            body: { role: "write" },
          })
        ).status,
      ).toBeLessThan(300);
    const base: Files = {
      ".github/CODEOWNERS": `*.ts @${alice.login}\n/docs/ @${org}\nbad bob@example.com\n`,
      "src/a.ts": "a\n",
      "docs/guide.md": "guide\n",
      "README.md": "hi\n",
    };
    const main = await pushFiles(owner, repo, "refs/heads/main", base);
    await pushFiles(
      author,
      repo,
      "refs/heads/topic",
      {
        ...base,
        "src/a.ts": "a2\n",
        "docs/guide.md": "guide2\n",
        "README.md": "hi2\n",
      },
      main,
    );
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: author.token,
      body: { title: "Change", head: "topic", base: "main" },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };

    // The files list names each file's owners, and the file's problems.
    const files = (await (
      await call("GET", `/api/repos/${repo}/pulls/${number}/files`, {
        token: author.token,
      })
    ).json()) as {
      files: { path: string; owners: string[] }[];
      codeOwners: { path: string; errors: { line: number }[] };
    };
    expect(
      Object.fromEntries(files.files.map((file) => [file.path, file.owners])),
    ).toEqual({
      "README.md": [],
      "docs/guide.md": [org],
      "src/a.ts": [alice.login],
    });
    expect(files.codeOwners.path).toBe(".github/CODEOWNERS");
    expect(files.codeOwners.errors.map((error) => error.line)).toEqual([3]);

    // Without the rule, owners are shown but not required.
    const view = async () =>
      (await (
        await call("GET", `/api/repos/${repo}/pulls/${number}`, {
          token: author.token,
        })
      ).json()) as PullView;
    expect((await view()).blockers).toEqual([]);

    const rules = await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requireCodeOwnerReview: true }] },
    });
    expect(rules.status).toBe(200);
    expect((await rules.json()) as unknown).toEqual({
      rules: [{ pattern: "main", requireCodeOwnerReview: true }],
    });
    let pull = await view();
    expect(pull.requirements.codeOwners).toBe(true);
    expect(pull.blockers).toEqual([
      {
        kind: "code_owners_missing",
        files: [
          { path: "docs/guide.md", owners: [org] },
          { path: "src/a.ts", owners: [alice.login] },
        ],
        count: 2,
      },
    ]);

    const merge = () =>
      call("PUT", `/api/repos/${repo}/pulls/${number}/merge`, {
        token: owner.token,
        body: { method: "merge" },
      });
    const refused = await merge();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { reason: string }).reason).toMatch(
      /need a code owner's approval/,
    );

    const approve = async (user: TestUser) =>
      expect(
        (
          await call("POST", `/api/repos/${repo}/pulls/${number}/reviews`, {
            token: user.token,
            body: { verdict: "approve" },
          })
        ).status,
      ).toBe(201);
    await approve(alice);
    pull = await view();
    // An approval leaves review required while owners are still waiting.
    expect(pull.reviewDecision).toBe("review_required");
    expect(pull.blockers).toEqual([
      {
        kind: "code_owners_missing",
        files: [{ path: "docs/guide.md", owners: [org] }],
        count: 1,
      },
    ]);
    // An organisation's member approves for it.
    await approve(dave);
    pull = await view();
    expect(pull.blockers).toEqual([]);
    expect(pull.reviewDecision).toBe("approved");
    expect((await merge()).status).toBe(200);
  });
});
