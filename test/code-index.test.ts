// The code index: pushes to the default branch keep it in step (through
// the queue), repository code search answers from it once it has the
// branch's head, and GET /api/search?type=code searches it across ore,
// showing only what the caller may read.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { dropCodeRepo, getCodeState, literalQuery } from "../src/search/code";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const text = (value: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(value)));

interface RepoSearch {
  commit: string;
  indexed: boolean;
  truncated: boolean;
  results: {
    path: string;
    pathMatch: boolean;
    count: number;
    lines: { line: number; text: string }[];
  }[];
}

async function makeRepo(
  owner: TestUser,
  visibility: "public" | "private",
): Promise<string> {
  const name = await createRepo(owner, undefined, { visibility });
  const first = await simpleCommit("README.md", "hello\n", "first");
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
  return name;
}

async function upload(
  owner: TestUser,
  repo: string,
  files: { path: string; content: string }[],
): Promise<string> {
  const response = await call("POST", `/api/repos/${repo}/upload`, {
    token: owner.token,
    body: {
      files: files.map((f) => ({ path: f.path, content: text(f.content) })),
    },
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { commit: string }).commit;
}

async function repoSearch(
  token: string,
  repo: string,
  q: string,
  extra = "",
): Promise<RepoSearch> {
  const response = await call(
    "GET",
    `/api/repos/${repo}/search?q=${encodeURIComponent(q)}${extra}`,
    { token },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as RepoSearch;
}

// The search once the index has `commit`.
function indexedAt(token: string, repo: string, q: string, commit: string) {
  return waitFor(async () => {
    const found = await repoSearch(token, repo, q);
    return found.indexed && found.commit === commit ? found : undefined;
  }, 30_000);
}

describe("literal queries", () => {
  it("quotes a literal and needs three characters", () => {
    expect(literalQuery("ab")).toBeNull();
    expect(literalQuery('say "hi"')).toBe('"say ""hi"""');
    expect(literalQuery("->b")).toBe('"->b"');
  });
});

describe("the code index", () => {
  it("follows the default branch and answers repository search", async () => {
    const owner = await createUser();
    const name = await makeRepo(owner, "private");
    const repo = `${owner.login}/${name}`;
    const marker = unique("zq");
    const commit = await upload(owner, repo, [
      {
        path: "src/deep/nested/util.ts",
        content: `export const ${marker}Total = 1;\nconst other = 2;\n`,
      },
      { path: `docs/${marker}-guide.md`, content: "# Guide\n" },
      { path: "src/data.bin", content: `\u0000${marker}` },
    ]);

    const found = await indexedAt(owner.token, repo, marker, commit);
    // A binary file is found by its path alone.
    expect(found.results.map((r) => r.path)).toEqual([
      `docs/${marker}-guide.md`,
      "src/deep/nested/util.ts",
    ]);
    const util = found.results.find((r) => r.path.endsWith("util.ts"))!;
    expect(util.lines).toEqual([
      { line: 1, text: `export const ${marker}Total = 1;` },
    ]);
    // Punctuation, under a directory, and case.
    expect(
      (await repoSearch(owner.token, repo, `${marker}Total = 1`)).results,
    ).toHaveLength(1);
    expect(
      (await repoSearch(owner.token, repo, marker, "&path=docs")).results.map(
        (r) => r.path,
      ),
    ).toEqual([`docs/${marker}-guide.md`]);
    expect(
      (
        await repoSearch(
          owner.token,
          repo,
          `${marker.toUpperCase()}TOTAL`,
          "&case=sensitive",
        )
      ).results,
    ).toEqual([]);

    // A change: the old text goes, the new one comes, a removed file goes.
    const changed = await upload(owner, repo, [
      {
        path: "src/deep/nested/util.ts",
        content: `export const ${marker}Count = 1;\n`,
      },
    ]);
    const after = await indexedAt(owner.token, repo, `${marker}Count`, changed);
    expect(after.results.map((r) => r.path)).toEqual([
      "src/deep/nested/util.ts",
    ]);
    expect(
      (await repoSearch(owner.token, repo, `${marker}Total`)).results,
    ).toEqual([]);
    const state = await getCodeState(
      env.SEARCH!,
      await repoGeneration(owner, name),
    );
    expect(state?.files).toBe(4);

    // Other refs, and short queries, are searched by reading files.
    const short = await repoSearch(owner.token, repo, "zq");
    expect(short.indexed).toBe(false);
    const atCommit = await repoSearch(
      owner.token,
      repo,
      marker,
      `&ref=${commit}`,
    );
    expect(atCommit.indexed).toBe(false);
    expect(atCommit.results.map((r) => r.path)).toContain(
      "src/deep/nested/util.ts",
    );
  });

  it("is rebuilt when it is lost", async () => {
    const owner = await createUser();
    const name = await makeRepo(owner, "public");
    const repo = `${owner.login}/${name}`;
    const marker = unique("zr");
    const commit = await upload(owner, repo, [
      { path: "a.txt", content: `${marker}\n` },
    ]);
    await indexedAt(owner.token, repo, marker, commit);
    await dropCodeRepo(env.SEARCH!, await repoGeneration(owner, name));
    // The first search reads files and asks the index to catch up.
    expect((await repoSearch(owner.token, repo, marker)).indexed).toBe(false);
    const again = await indexedAt(owner.token, repo, marker, commit);
    expect(again.results.map((r) => r.path)).toEqual(["a.txt"]);
  });

  it("searches code across ore, readable repositories only", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const marker = unique("zs");
    const open = await makeRepo(owner, "public");
    const hidden = await makeRepo(owner, "private");
    const openCommit = await upload(owner, `${owner.login}/${open}`, [
      { path: "lib/open.ts", content: `// ${marker} open\n` },
    ]);
    const hiddenCommit = await upload(owner, `${owner.login}/${hidden}`, [
      { path: "lib/hidden.ts", content: `// ${marker} hidden\n` },
    ]);
    await indexedAt(owner.token, `${owner.login}/${open}`, marker, openCommit);
    await indexedAt(
      owner.token,
      `${owner.login}/${hidden}`,
      marker,
      hiddenCommit,
    );
    const site = async (token: string | undefined, q: string) => {
      const response = await call(
        "GET",
        `/api/search?type=code&q=${encodeURIComponent(q)}`,
        token === undefined ? {} : { token },
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as {
        type: string;
        files: {
          owner: string;
          name: string;
          path: string;
          lines: unknown[];
        }[];
      };
    };
    expect(
      (await site(owner.token, marker)).files.map((i) => i.path).sort(),
    ).toEqual(["lib/hidden.ts", "lib/open.ts"]);
    expect(
      (await site(stranger.token, marker)).files.map((i) => i.path),
    ).toEqual(["lib/open.ts"]);
    expect((await site(undefined, marker)).files).toEqual([
      {
        owner: owner.login,
        name: open,
        path: "lib/open.ts",
        pathMatch: false,
        lines: [{ line: 1, text: `// ${marker} open` }],
        count: 1,
      },
    ]);
    // One repository; and a phrase of words.
    expect(
      (
        await site(
          owner.token,
          `${marker} hidden repo:${owner.login}/${hidden}`,
        )
      ).files.map((i) => i.path),
    ).toEqual(["lib/hidden.ts"]);
    const tooShort = await call("GET", `/api/search?type=code&q=ab`);
    await tooShort.arrayBuffer();
    expect(tooShort.status).toBe(422);
  });
});

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function repoGeneration(owner: TestUser, name: string): Promise<string> {
  const repo = await catalog.getRepo(owner.login, name);
  if (repo === null) throw new Error("no such repository");
  return repo.generation;
}
