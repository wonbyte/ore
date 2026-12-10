// The code index: pushes to the default branch keep it in step (through
// the queue), repository code search answers from it once it has the
// branch's head, and GET /api/search?type=code searches it across ore,
// showing only what the caller may read.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import {
  addPending,
  claimLease,
  codeIndexChanging,
  dropCodeRepo,
  getCodeState,
  LeaseLost,
  literalQuery,
  releaseLease,
  takePending,
  updateCodeState,
  type CodeState,
} from "../src/search/code";
import { indexServes } from "../src/api/search";
import { codeText } from "../src/ui/codequery";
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

describe("code queries", () => {
  it("keeps the text's own spacing and drops qualifiers", () => {
    expect(codeText("x  = 1 repo:a/b")).toBe("x  = 1");
    expect(codeText("owner:me foo\tbar is:open")).toBe("foo\tbar");
    // An is: word that is no qualifier is text.
    expect(codeText("is:foo bar")).toBe("is:foo bar");
  });

  it("serves only a build that matches its commit", () => {
    const state: CodeState = {
      generation: "g",
      owner: "o",
      name: "n",
      build: "b1",
      commit: "c1",
      writing: "b1",
      target: "c1",
      files: 1,
      truncated: false,
      writingTruncated: false,
      leaseUntil: 0,
      updatedAt: 0,
    };
    expect(indexServes(state, "c1")).toBe(true);
    expect(indexServes(state, "c2")).toBe(false);
    // Being changed in place toward another commit, or with its plan cut
    // short: not served, even for the commit it last reflected.
    expect(indexServes({ ...state, target: "c2" }, "c1")).toBe(false);
    expect(indexServes({ ...state, target: null }, "c1")).toBe(false);
    // A new build being written beside it leaves it served.
    expect(indexServes({ ...state, writing: "b2", target: null }, "c1")).toBe(
      true,
    );
  });
});

describe("the code index's lease", () => {
  it("lets only its holder change the index", async () => {
    const db = env.SEARCH!;
    const repo = { generation: unique("gen"), owner: "o", name: "n" };
    const now = Date.now();
    const first = await claimLease(db, repo, now, now + 1_000);
    expect(first).not.toBeNull();
    expect(await claimLease(db, repo, now + 500, now + 2_000)).toBeNull();
    await updateCodeState(db, first!, { target: "c1" }, now);
    // The first writer's lease runs out and another takes it.
    const second = await claimLease(db, repo, now + 1_000, now + 5_000);
    expect(second).not.toBeNull();
    // The first writer's changes no longer land.
    await expect(
      updateCodeState(db, first!, { target: "c2" }, now + 1_100),
    ).rejects.toBeInstanceOf(LeaseLost);
    await expect(
      addPending(db, first!, "b1", [{ path: "a.txt", oid: "1".repeat(40) }]),
    ).rejects.toBeInstanceOf(LeaseLost);
    expect(await takePending(db, repo.generation, "b1", 10)).toEqual([]);
    expect((await getCodeState(db, repo.generation))?.target).toBe("c1");
    // Nor does its release free the second writer's lease.
    await releaseLease(db, first!, now + 1_200);
    expect(await claimLease(db, repo, now + 1_300, now + 6_000)).toBeNull();
    // The holder's do.
    await addPending(db, second!, "b1", [
      { path: "a.txt", oid: "2".repeat(40) },
    ]);
    expect(await takePending(db, repo.generation, "b1", 10)).toEqual([
      { path: "a.txt", oid: "2".repeat(40) },
    ]);
    await releaseLease(db, second!, now + 1_400);
    expect(await claimLease(db, repo, now + 1_500, now + 7_000)).not.toBeNull();
    await dropCodeRepo(db, repo.generation);
  });

  it("tells a dropped index from a lease another took", async () => {
    const db = env.SEARCH!;
    const repo = { generation: unique("gen"), owner: "o", name: "n" };
    const now = Date.now();
    const lease = await claimLease(db, repo, now, now + 1_000);
    const taken = await updateCodeState(
      db,
      { ...lease!, until: lease!.until + 1 },
      { target: "c1" },
      now,
    ).catch((error) => error);
    expect(taken).toBeInstanceOf(LeaseLost);
    expect(taken.gone).toBe(false);
    await dropCodeRepo(db, repo.generation);
    for (const write of [
      updateCodeState(db, lease!, { target: "c1" }, now),
      addPending(db, lease!, "b1", [{ path: "a.txt", oid: "1".repeat(40) }]),
    ]) {
      const error = await write.catch((error) => error);
      expect(error).toBeInstanceOf(LeaseLost);
      expect(error.gone).toBe(true);
    }
  });

  it("says when a repository's index is being changed in place", async () => {
    const db = env.SEARCH!;
    const repo = { generation: unique("gen"), owner: unique("o"), name: "n" };
    const now = Date.now();
    const lease = await claimLease(db, repo, now, now + 1_000);
    const scope = { generation: repo.generation };
    await updateCodeState(db, lease!, { build: "b1", commit: "c1" }, now);
    expect((await codeIndexChanging(db, scope)).length > 0).toBe(false);
    // A new build beside the served one leaves it searchable.
    await updateCodeState(db, lease!, { writing: "b2", target: "c2" }, now);
    expect((await codeIndexChanging(db, scope)).length > 0).toBe(false);
    // The served build changed in place is not.
    await updateCodeState(
      db,
      lease!,
      { writing: "b1", target: "c2", commit: null },
      now,
    );
    expect((await codeIndexChanging(db, scope)).length > 0).toBe(true);
    expect((await codeIndexChanging(db, { owner: repo.owner })).length).toBe(1);
    expect(await codeIndexChanging(db, { owner: unique("o") })).toEqual([]);
    await dropCodeRepo(db, repo.generation);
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

    // A directory that is not there.
    const missing = await call(
      "GET",
      `/api/repos/${repo}/search?q=${marker}&path=no/such`,
      { token: owner.token },
    );
    await missing.arrayBuffer();
    expect(missing.status).toBe(404);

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

    // A plan cut short (no target) is not served; once stale, a search
    // asks again and the index is planned anew.
    const generation = await repoGeneration(owner, name);
    await env
      .SEARCH!.prepare(
        `UPDATE code_repos SET target = NULL, updated_at = ?2
         WHERE generation = ?1`,
      )
      .bind(generation, Date.now() - 120_000)
      .run();
    expect((await repoSearch(owner.token, repo, marker)).indexed).toBe(false);
    await indexedAt(owner.token, repo, marker, commit);
  });

  it("is not searched while its build is changed in place", async () => {
    const owner = await createUser();
    const name = await makeRepo(owner, "public");
    const repo = `${owner.login}/${name}`;
    const marker = unique("zp");
    const commit = await upload(owner, repo, [
      { path: "a.txt", content: `${marker}\n` },
    ]);
    await indexedAt(owner.token, repo, marker, commit);
    const site = async () => {
      const response = await call(
        "GET",
        `/api/search?type=code&q=${encodeURIComponent(marker)}`,
        { token: owner.token },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { files: { path: string }[] }).files;
    };
    expect((await site()).map((f) => f.path)).toEqual(["a.txt"]);
    // A sync has begun changing the served build in place: its commit is
    // cleared and its target is the next one.
    const db = env.SEARCH!;
    const generation = await repoGeneration(owner, name);
    const set = (sql: string) =>
      db
        .prepare(`UPDATE code_repos SET ${sql} WHERE generation = ?1`)
        .bind(generation)
        .run();
    await set(`commit_oid = NULL, target = 'next', updated_at = ${Date.now()}`);
    expect((await repoSearch(owner.token, repo, marker)).indexed).toBe(false);
    expect(await site()).toEqual([]);
    // Written by code from before the commit was cleared: the target moved
    // on, the commit not. Still not searched.
    await set(`commit_oid = '${commit}'`);
    expect((await repoSearch(owner.token, repo, marker)).indexed).toBe(false);
    expect(await site()).toEqual([]);
    // Complete again.
    await set(`target = '${commit}'`);
    expect((await repoSearch(owner.token, repo, marker)).indexed).toBe(true);
    expect((await site()).map((f) => f.path)).toEqual(["a.txt"]);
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
        lineCount: 1,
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
    // The text keeps its spacing; each file says how long it is.
    const aligned = await upload(owner, `${owner.login}/${open}`, [
      { path: "lib/aligned.ts", content: `const ${marker}  = 1;\n` },
    ]);
    await indexedAt(owner.token, `${owner.login}/${open}`, marker, aligned);
    const spaced = await site(owner.token, `${marker}  = 1`);
    expect(spaced.files).toMatchObject([
      { path: "lib/aligned.ts", lineCount: 1 },
    ]);
    expect((await site(owner.token, `${marker} = 1`)).files).toEqual([]);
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
