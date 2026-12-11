// The full-text index of issues and pull requests: the queue writes each
// record's document as it changes, and GET /api/search reads them, best
// match first, showing only what the caller may read.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { search as searchHandler } from "../src/api/sitesearch";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { requestLogger } from "../src/log";
import {
  indexable,
  matchQuery,
  putDoc,
  searchDocs,
  type SearchDoc,
} from "../src/search/fts";
import {
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";

interface Hit {
  owner: string;
  name: string;
  kind: string;
  number: number;
  title: string;
  state: string;
  snippet: string[];
}

async function search(
  q: string,
  token?: string,
  extra = "",
): Promise<{ scope: string; items: Hit[]; next: string | null }> {
  const response = await call(
    "GET",
    `/api/search?type=issues&q=${encodeURIComponent(q)}${extra}`,
    token === undefined ? {} : { token },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    scope: string;
    items: Hit[];
    next: string | null;
  };
}

// Waits until a search finds `count` hits.
async function found(q: string, token: string | undefined, count: number) {
  return waitFor(async () => {
    const result = await search(q, token);
    return result.items.length === count ? result : undefined;
  });
}

async function issue(user: TestUser, repo: string, body: object) {
  const response = await call(
    "POST",
    `/api/repos/${user.login}/${repo}/issues`,
    { token: user.token, body },
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { number: number }).number;
}

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

// Calls the search handler directly with another SEARCH binding: none, or
// one that fails.
async function searchWith(
  binding: D1Database | undefined,
  query: string,
  token: string,
) {
  const url = new URL(`http://ore.test/api/search?type=issues&${query}`);
  const ctx = createExecutionContext();
  const response = await searchHandler({
    request: new Request(url, {
      headers: { authorization: `Bearer ${token}` },
    }),
    env: { ...env, SEARCH: binding } as Env,
    ctx,
    catalog,
    logger: requestLogger("test"),
    params: {},
    url,
  });
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    scope: string;
    items: Hit[];
    next: number | null;
  };
}

const broken = {
  prepare: () => {
    throw new Error("D1 is down");
  },
  batch: () => Promise.reject(new Error("D1 is down")),
} as unknown as D1Database;

describe("full-text index", () => {
  it("quotes words as prefixes", () => {
    expect(matchQuery(["merge", 'say "hi"'])).toBe('"merge"* "say ""hi"""*');
    expect(matchQuery(["", "  "])).toBeNull();
    expect(matchQuery(["a\u0002b"])).toBe('"a b"*');
    // Punctuation alone matches nothing in the index: left out.
    expect(matchQuery(["->", "fix"])).toBe('"fix"*');
    expect(matchQuery(["&&"])).toBeNull();
    expect(indexable("->")).toBe(false);
    expect(indexable("é")).toBe(true);
  });

  it("indexes titles, bodies and comments, and follows edits", async () => {
    const user = await createUser();
    const repo = await createRepo(user);
    const word = unique("zebra");
    const number = await issue(user, repo, {
      title: `Crash in ${word} parser`,
      body: "It fails on startup.",
    });
    const hit = (await found(word, user.token, 1)).items[0]!;
    expect(hit).toMatchObject({
      owner: user.login,
      name: repo,
      kind: "issue",
      number,
      state: "open",
    });

    // A comment's words find it too, with the passage marked.
    const comment = unique("giraffe");
    const posted = await call(
      "POST",
      `/api/repos/${user.login}/${repo}/issues/${number}/comments`,
      { token: user.token, body: { body: `Seen again near the ${comment}.` } },
    );
    expect(posted.status).toBe(201);
    const { id } = (await posted.json()) as { id: string };
    const byComment = await found(comment, user.token, 1);
    expect(byComment.scope).toBe("index");
    const marked = byComment.items[0]!.snippet;
    expect(marked.filter((_, i) => i % 2 === 1)).toEqual([comment]);
    expect(marked.join("")).toContain(`near the ${comment}.`);

    // An edit that mentions no one sends no event; it is indexed anyway.
    const edited = unique("okapi");
    expect(
      (
        await call(
          "PATCH",
          `/api/repos/${user.login}/${repo}/issues/${number}/comments/${id}`,
          { token: user.token, body: { body: `Now near the ${edited}.` } },
        )
      ).status,
    ).toBe(200);
    await found(edited, user.token, 1);
    await found(comment, user.token, 0);

    // State filters, and prefixes.
    await call("PATCH", `/api/repos/${user.login}/${repo}/issues/${number}`, {
      token: user.token,
      body: { state: "closed" },
    });
    await waitFor(async () =>
      (await search(`${word} is:closed`, user.token)).items.length === 1
        ? true
        : undefined,
    );
    expect((await search(`${word} is:open`, user.token)).items).toEqual([]);
    expect((await search(`${word} is:pr`, user.token)).items).toEqual([]);
    expect(
      (await search(word.slice(0, -2), user.token)).items.map((h) => h.number),
    ).toEqual([number]);
    // repo: narrows to one repository.
    const scoped = await search(
      `${word} repo:${user.login}/${repo}`,
      user.token,
    );
    expect(scoped.scope).toBe("repository-index");
    expect(scoped.items).toHaveLength(1);
  });

  it("shows only what the caller may read", async () => {
    const owner = await createUser();
    const secret = await createRepo(owner, undefined, {
      visibility: "private",
    });
    const open = await createRepo(owner, undefined, { visibility: "public" });
    const word = unique("narwhal");
    await issue(owner, secret, { title: `${word} in private`, body: "" });
    await issue(owner, open, { title: `${word} in public`, body: "" });
    await found(word, owner.token, 2);
    const stranger = await createUser();
    expect(
      (await search(word, stranger.token)).items.map((hit) => hit.name),
    ).toEqual([open]);
    expect((await search(word)).items.map((hit) => hit.name)).toEqual([open]);
    expect(
      (
        await call(
          "GET",
          `/api/search?type=issues&q=${word}+repo:${owner.login}/${secret}`,
          { token: stranger.token },
        )
      ).status,
    ).toBe(404);
    // A deleted repository's hits go.
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${open}`, {
          token: owner.token,
        })
      ).status,
    ).toBeLessThan(300);
    await found(word, owner.token, 1);
  });

  it("pages by offset, best match first", async () => {
    const db = env.SEARCH!;
    const owner = await createUser();
    const repo = await createRepo(owner);
    const word = unique("quokka");
    await issue(owner, repo, { title: "first", body: word });
    await found(word, owner.token, 1);
    // The generation as the index has it.
    const { generation } = (await searchDocs(db, [word], {}, 0, 1))[0]!;
    for (let n = 1; n <= 35; n++)
      await putDoc(db, {
        readAt: Date.now(),
        generation,
        owner: owner.login,
        name: repo,
        kind: "issue",
        number: n,
        title: n === 7 ? `${word} ${word}` : `issue ${n}`,
        body: `${word} body ${n}`,
        state: "open",
        draft: false,
        author: owner.login,
        at: new Date(Date.UTC(2026, 0, n)).toISOString(),
      });
    const rows = await searchDocs(db, [word], { generation }, 0, 3);
    // The title match first.
    expect(rows[0]!.number).toBe(7);
    const first = await search(word, owner.token);
    expect(first.items).toHaveLength(30);
    // The next page starts from a cursor bound to this search and caller,
    // sealed: the offset it stands for counts rows the caller may not
    // read, so it is not shown.
    expect(first.next).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.next).not.toContain("30");
    const second = await search(word, owner.token, `&offset=${first.next}`);
    expect(second.items).toHaveLength(5);
    expect(second.next).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((hit) => hit.number)).size,
    ).toBe(35);
    expect(
      (await call("GET", `/api/search?type=issues&q=${word}&offset=x`)).status,
    ).toBe(422);
    // An offset of the client's own, or another caller's cursor, is refused:
    // the rows an offset counts include those the caller may not read.
    expect(
      (await call("GET", `/api/search?type=issues&q=${word}&offset=30`)).status,
    ).toBe(422);
    expect(
      (
        await call(
          "GET",
          `/api/search?type=issues&q=${word}&offset=${first.next}`,
        )
      ).status,
    ).toBe(422);
  });

  it("is backfilled by the operator", async () => {
    const user = await createUser();
    const repo = await createRepo(user);
    const word = unique("wombat");
    const number = await issue(user, repo, { title: word, body: "" });
    await found(word, user.token, 1);
    const reindex = (body: unknown, admin = true) =>
      call("POST", "/admin/search/reindex", { admin, body });
    expect(
      (await reindex({ owner: user.login, name: repo }, false)).status,
    ).toBe(401);
    expect((await reindex({ owner: user.login })).status).toBe(422);
    expect((await reindex({ owner: user.login, name: "nope" })).status).toBe(
      404,
    );
    const done = await reindex({ owner: user.login, name: repo });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ indexed: 1, next: null });
    expect((await search(word, user.token)).items[0]!.number).toBe(number);
  });

  it("lists an owner's repositories for the operator only", async () => {
    const user = await createUser();
    const first = await createRepo(user);
    const second = await createRepo(user);
    const path = `/admin/owners/${user.login}/repos`;
    expect((await call("GET", path)).status).toBe(401);
    expect((await call("GET", path, { token: user.token })).status).toBe(401);
    expect(
      (await call("GET", "/admin/owners/nobody-here/repos", { admin: true }))
        .status,
    ).toBe(404);
    expect(
      (await call("GET", "/admin/owners/x%7D/repos", { admin: true })).status,
    ).toBe(404);
    const listed = await call("GET", path, { admin: true });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      owner: user.login,
      kind: "user",
      repos: [first, second].sort(),
    });
  });
  it("keeps the newer of two racing writes", async () => {
    const db = env.SEARCH!;
    const word = unique("tapir");
    const base: SearchDoc = {
      readAt: 2_000,
      generation: unique("g"),
      owner: "o",
      name: "n",
      kind: "issue",
      number: 1,
      title: "t",
      body: `newer ${word}`,
      state: "open",
      draft: false,
      author: "o",
      at: "2026-01-01T00:00:00.000Z",
    };
    await putDoc(db, base);
    // Read earlier, written later: left out.
    await putDoc(db, { ...base, readAt: 1_000, body: `older ${word}x` });
    const rows = await searchDocs(
      db,
      [word],
      { generation: base.generation },
      0,
      5,
    );
    expect(rows.map((row) => row.snippet.join(""))).toEqual([`newer ${word}`]);
    expect(await searchDocs(db, [`${word}x`], {}, 0, 5)).toEqual([]);
    await putDoc(db, { ...base, readAt: 3_000, body: `newest ${word}` });
    expect(
      (await searchDocs(db, [word], { generation: base.generation }, 0, 5)).map(
        (row) => row.snippet.join(""),
      ),
    ).toEqual([`newest ${word}`]);
  });

  it("falls back to the scan without the index, or when it fails", async () => {
    const user = await createUser();
    const repo = await createRepo(user);
    const word = unique("dugong");
    const number = await issue(user, repo, { title: `Slow ${word}`, body: "" });
    await found(word, user.token, 1);
    for (const binding of [undefined, broken]) {
      const scanned = await searchWith(
        binding,
        `q=${encodeURIComponent(`repo:${user.login}/${repo} ${word}`)}`,
        user.token,
      );
      expect(scanned.scope).toBe("repository");
      expect(scanned.items.map((hit) => hit.number)).toEqual([number]);
      // Older ones by cursor, as before the index (with an index bound,
      // even a failing one, a search with words takes offset instead).
      if (binding === undefined) {
        const older = await searchWith(
          binding,
          `q=${encodeURIComponent(`repo:${user.login}/${repo} ${word}`)}&before=${number}`,
          user.token,
        );
        expect(older.items).toEqual([]);
      }
      const yours = await searchWith(
        binding,
        `q=${encodeURIComponent(word)}`,
        user.token,
      );
      expect(yours.scope).toBe("yours");
      expect(yours.items.map((hit) => hit.number)).toEqual([number]);
    }
    // Punctuation alone is searched by the scan too.
    const arrows = await issue(user, repo, { title: "a -> b", body: "" });
    const punct = await search(`repo:${user.login}/${repo} ->`, user.token);
    expect(punct.scope).toBe("repository");
    expect(punct.items.map((hit) => hit.number)).toEqual([arrows]);
    // With words, the index pages by offset only.
    expect(
      (
        await call("GET", `/api/search?type=issues&q=${word}&before=5`, {
          token: user.token,
        })
      ).status,
    ).toBe(422);
  });

  it("narrows to an owner's repositories in the index", async () => {
    const [alice, bob] = await Promise.all([createUser(), createUser()]);
    const [mine, theirs] = await Promise.all([
      createRepo(alice, undefined, { visibility: "public" }),
      createRepo(bob, undefined, { visibility: "public" }),
    ]);
    const word = unique("ibex");
    await issue(alice, mine, { title: word, body: "" });
    await issue(bob, theirs, { title: word, body: "" });
    await found(word, alice.token, 2);
    const narrowed = await search(`${word} owner:${bob.login}`, alice.token);
    expect(narrowed.items.map((hit) => hit.owner)).toEqual([bob.login]);
    expect(narrowed.next).toBeNull();
  });

  it("offers more results only when there are more", async () => {
    const db = env.SEARCH!;
    const owner = await createUser();
    const repo = await createRepo(owner);
    const word = unique("serow");
    await issue(owner, repo, { title: "first", body: word });
    await found(word, owner.token, 1);
    const { generation } = (await searchDocs(db, [word], {}, 0, 1))[0]!;
    for (let n = 2; n <= 30; n++)
      await putDoc(db, {
        readAt: Date.now(),
        generation,
        owner: owner.login,
        name: repo,
        kind: "issue",
        number: n,
        title: `issue ${n}`,
        body: word,
        state: "open",
        draft: false,
        author: owner.login,
        at: "2026-01-01T00:00:00.000Z",
      });
    const page = await search(word, owner.token);
    expect(page.items).toHaveLength(30);
    expect(page.next).toBeNull();
  });

  it("offers more results only when the caller may read them", async () => {
    const db = env.SEARCH!;
    const owner = await createUser();
    const [open, secret] = await Promise.all([
      createRepo(owner, undefined, { visibility: "public" }),
      createRepo(owner, undefined, { visibility: "private" }),
    ]);
    const word = unique("takin");
    const [openRepo, secretRepo] = await Promise.all([
      catalog.getRepo(owner.login, open),
      catalog.getRepo(owner.login, secret),
    ]);
    const doc = (repo: string, generation: string, n: number, title: string) =>
      putDoc(db, {
        readAt: Date.now(),
        generation,
        owner: owner.login,
        name: repo,
        kind: "issue",
        number: n,
        title,
        body: `${word} and more words that make this a longer body ${n}`,
        state: "open",
        draft: false,
        author: owner.login,
        at: "2026-01-01T00:00:00.000Z",
      });
    // A full page of public hits, and private ones that rank below them.
    for (let n = 1; n <= 30; n++)
      await doc(open, openRepo!.generation, n, `${word} ${word} ${n}`);
    for (let n = 1; n <= 3; n++)
      await doc(secret, secretRepo!.generation, n, `private ${n}`);
    const own = await search(word, owner.token);
    expect(own.items).toHaveLength(30);
    expect(own.next).not.toBeNull();
    // A stranger sees the same full page, and no sign that more match.
    const stranger = await createUser();
    const theirs = await search(word, stranger.token);
    expect(theirs.items).toHaveLength(30);
    expect(theirs.items.every((hit) => hit.name === open)).toBe(true);
    expect(theirs.next).toBeNull();
    expect((await search(word)).next).toBeNull();
  });

  it("narrows to an owner's readable repositories without counting private ones", async () => {
    const owner = await createUser();
    const open = await createRepo(owner, undefined, { visibility: "public" });
    await createRepo(owner, undefined, { visibility: "private" });
    // More names than an owner search reads: their records stand for
    // private repositories, which a stranger may not read either.
    for (let n = 0; n < 125; n++)
      await catalog.reserveRepoName(owner.login, unique("hidden"));
    const word = unique("dhole");
    await issue(owner, open, { title: word, body: "" });
    await found(word, owner.token, 1);
    const stranger = await createUser();
    const response = await call(
      "GET",
      `/api/search?type=issues&q=${encodeURIComponent(`${word} owner:${owner.login}`)}`,
      { token: stranger.token },
    );
    expect(response.status).toBe(200);
    const narrowed = (await response.json()) as {
      items: Hit[];
      complete: boolean;
    };
    expect(narrowed.items.map((hit) => hit.name)).toEqual([open]);
    expect(narrowed.complete).toBe(true);
  });
});
