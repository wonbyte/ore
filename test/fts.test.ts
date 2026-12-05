// The full-text index of issues and pull requests: the queue writes each
// record's document as it changes, and GET /api/search reads them, best
// match first, showing only what the caller may read.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { matchQuery, putDoc, searchDocs } from "../src/search/fts";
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
): Promise<{ scope: string; items: Hit[]; next: number | null }> {
  const response = await call(
    "GET",
    `/api/search?type=issues&q=${encodeURIComponent(q)}${extra}`,
    token === undefined ? {} : { token },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    scope: string;
    items: Hit[];
    next: number | null;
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

describe("full-text index", () => {
  it("quotes words as prefixes", () => {
    expect(matchQuery(["merge", 'say "hi"'])).toBe('"merge"* "say ""hi"""*');
    expect(matchQuery(["", "  "])).toBeNull();
    expect(matchQuery(["a\u0002b"])).toBe('"a b"*');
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
    expect(first.next).toBe(30);
    const second = await search(word, owner.token, "&offset=30");
    expect(second.items).toHaveLength(5);
    expect(second.next).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((hit) => hit.number)).size,
    ).toBe(35);
    expect(
      (await call("GET", `/api/search?type=issues&q=${word}&offset=x`)).status,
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
});
