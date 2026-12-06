// A repository's wiki: pages, versions, history, and who may edit.

import { describe, expect, it } from "vitest";
import { wikiSlug } from "../src/api/wiki";
import {
  MAX_WIKI_BODY_BYTES,
  MAX_WIKI_BODY_STORED_BYTES,
  WIKI_REVISIONS,
} from "../src/catalog/limits";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

interface Page {
  slug: string;
  title: string;
  body: string;
  version: number;
  updatedBy: string;
}

async function fixture(visibility: "public" | "private" = "private") {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility });
  return { owner, repo: `${owner.login}/${name}` };
}

function api(repo: string) {
  const base = `/api/repos/${repo}/wiki`;
  return {
    list: (user: TestUser | null) =>
      call("GET", base, user === null ? {} : { token: user.token }),
    get: (user: TestUser | null, slug: string, query = "") =>
      call(
        "GET",
        `${base}/${slug}${query}`,
        user === null ? {} : { token: user.token },
      ),
    history: (user: TestUser, slug: string) =>
      call("GET", `${base}/${slug}/history`, { token: user.token }),
    create: (token: string, body: Record<string, unknown>) =>
      call("POST", base, { token, body }),
    save: (token: string, slug: string, body: Record<string, unknown>) =>
      call("PUT", `${base}/${slug}`, { token, body }),
    remove: (token: string, slug: string, query = "") =>
      call("DELETE", `${base}/${slug}${query}`, { token }),
  };
}

describe("wikiSlug", () => {
  it("names a page by its title", () => {
    expect(wikiSlug("Getting started")).toBe("getting-started");
    expect(wikiSlug("  Café   & Crème!! ")).toBe("cafe-creme");
    expect(wikiSlug("API v2.1")).toBe("api-v2-1");
    // Other scripts keep their letters and marks.
    expect(wikiSlug("日本語ガイド")).toBe("日本語ガイド");
    expect(wikiSlug("Руководство Пользователя")).toBe(
      "руководство-пользователя",
    );
    expect(wikiSlug("हिन्दी पृष्ठ")).toBe("हिन्दी-पृष्ठ");
    expect(wikiSlug("Straße")).toBe("straße");
    // C++ and C# are different pages.
    expect(wikiSlug("C++")).toBe("c-plus-plus");
    expect(wikiSlug("C#")).toBe("c-sharp");
    expect(wikiSlug("!!!")).toBeNull();
    // "new" is the page that makes pages.
    expect(wikiSlug("New")).toBe("new-page");
    // Cut at a word break, at most 60 characters.
    const long = wikiSlug("word ".repeat(40))!;
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("-")).toBe(false);
    expect(wikiSlug("x".repeat(80))).toBe("x".repeat(60));
    // Never cut inside a character.
    expect(wikiSlug(`${"x".repeat(59)}𠀀`)).toBe("x".repeat(59));
  });
});

describe("wiki API", () => {
  it("creates, reads, saves with a version guard, and lists pages", async () => {
    const { owner, repo } = await fixture();
    const wiki = api(repo);
    expect(await (await wiki.list(owner)).json()).toEqual({ pages: [] });

    const created = await wiki.create(owner.token, {
      title: "Getting started",
      body: "Hello\r\nworld",
      message: "First",
    });
    expect(created.status).toBe(201);
    const page = (await created.json()) as Page;
    expect(page).toMatchObject({
      slug: "getting-started",
      title: "Getting started",
      body: "Hello\nworld",
      version: 1,
      updatedBy: owner.login,
    });
    // The same slug again is a conflict, whatever the title's case.
    expect(
      (await wiki.create(owner.token, { title: "getting STARTED" })).status,
    ).toBe(409);

    // A save names the version it was made from.
    expect(
      (await wiki.save(owner.token, "getting-started", { title: "x" })).status,
    ).toBe(422);
    const saved = await wiki.save(owner.token, "getting-started", {
      title: "Start here",
      body: "Hello again",
      version: 1,
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      slug: "getting-started",
      title: "Start here",
      version: 2,
    });
    // One made from version 1 now is stale.
    const stale = await wiki.save(owner.token, "getting-started", {
      title: "Lost",
      body: "lost",
      version: 1,
    });
    expect(stale.status).toBe(409);
    expect(
      ((await (await wiki.get(owner, "getting-started")).json()) as Page).body,
    ).toBe("Hello again");

    // Earlier versions read back; the list keeps the slug, shows the title.
    expect(
      await (await wiki.get(owner, "getting-started", "?version=1")).json(),
    ).toMatchObject({
      title: "Getting started",
      body: "Hello\nworld",
      version: 1,
      current: false,
    });
    expect(
      await (
        await wiki.get(owner, "getting-started", "?version=3")
      ).status,
    ).toBe(404);
    await wiki.create(owner.token, { title: "Another page" });
    const { pages } = (await (await wiki.list(owner)).json()) as {
      pages: { slug: string; title: string }[];
    };
    expect(pages.map((p) => [p.slug, p.title])).toEqual([
      ["another-page", "Another page"],
      ["getting-started", "Start here"],
    ]);

    const history = await (await wiki.history(owner, "getting-started")).json();
    expect(history).toMatchObject({
      version: 2,
      deleted: false,
      history: [
        { version: 2, title: "Start here", message: "", by: owner.login },
        { version: 1, title: "Getting started", message: "First" },
      ],
    });
    // A slug that cannot be one is simply not found.
    expect((await wiki.get(owner, "Not_A_Slug")).status).toBe(404);
    expect((await wiki.get(owner, "Getting-Started")).status).toBe(404);

    // A title in another script names its page in that script.
    const russian = await wiki.create(owner.token, { title: "Руководство" });
    expect(russian.status).toBe(201);
    expect(((await russian.json()) as Page).slug).toBe("руководство");
    const read = await wiki.get(owner, encodeURIComponent("руководство"));
    expect(read.status).toBe(200);
  });

  it("deletes a page, keeps its history and numbers on when remade", async () => {
    const { owner, repo } = await fixture();
    const wiki = api(repo);
    await wiki.create(owner.token, { title: "Notes", body: "one" });
    // A delete from a stale version is refused.
    expect((await wiki.remove(owner.token, "notes", "?version=7")).status).toBe(
      409,
    );
    expect((await wiki.remove(owner.token, "notes", "?version=1")).status).toBe(
      204,
    );
    expect((await wiki.get(owner, "notes")).status).toBe(404);
    expect((await wiki.remove(owner.token, "notes")).status).toBe(404);
    expect(await (await wiki.list(owner)).json()).toEqual({ pages: [] });
    expect(await (await wiki.history(owner, "notes")).json()).toMatchObject({
      deleted: true,
      version: 2,
      history: [{ version: 2, deleted: true }, { version: 1 }],
    });
    const again = await wiki.create(owner.token, { title: "Notes", body: "2" });
    expect(again.status).toBe(201);
    expect(((await again.json()) as Page).version).toBe(3);
    // The first version's text is still kept.
    expect(
      ((await (await wiki.get(owner, "notes", "?version=1")).json()) as Page)
        .body,
    ).toBe("one");
  });

  it("keeps only the last revisions", async () => {
    const { owner, repo } = await fixture();
    const wiki = api(repo);
    await wiki.create(owner.token, { title: "Busy", body: "v1" });
    for (let version = 1; version <= WIKI_REVISIONS; version++) {
      const saved = await wiki.save(owner.token, "busy", {
        title: "Busy",
        body: `v${version + 1}`,
        version,
      });
      expect(saved.status).toBe(200);
    }
    // Version 31 is current: version 1 is gone, version 2 kept.
    expect((await wiki.get(owner, "busy", "?version=1")).status).toBe(404);
    expect(
      ((await (await wiki.get(owner, "busy", "?version=2")).json()) as Page)
        .body,
    ).toBe("v2");
    const history = (await (await wiki.history(owner, "busy")).json()) as {
      history: unknown[];
    };
    expect(history.history).toHaveLength(WIKI_REVISIONS);
  });

  it("checks titles, text and sizes", async () => {
    const { owner, repo } = await fixture();
    const wiki = api(repo);
    expect((await wiki.create(owner.token, { title: "" })).status).toBe(422);
    expect((await wiki.create(owner.token, { title: "a\nb" })).status).toBe(
      422,
    );
    expect((await wiki.create(owner.token, { title: "!!!" })).status).toBe(422);
    expect(
      (
        await wiki.create(owner.token, {
          title: "Big",
          body: "x".repeat(MAX_WIKI_BODY_BYTES + 1),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await wiki.create(owner.token, {
          title: "Just fits",
          body: "é".repeat(MAX_WIKI_BODY_BYTES / 2),
        })
      ).status,
    ).toBe(201);
    // Text that takes more room stored (quotes, backslashes, control
    // characters) is refused up front, never by the store.
    const escaped = '"\\'.repeat(MAX_WIKI_BODY_STORED_BYTES / 4 + 1);
    expect(escaped.length).toBeLessThan(MAX_WIKI_BODY_BYTES);
    const refused = await wiki.create(owner.token, {
      title: "Quoted",
      body: escaped,
    });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("quotes");
    const ansi = "\u001b".repeat(MAX_WIKI_BODY_BYTES / 3);
    expect(
      (await wiki.create(owner.token, { title: "Log", body: ansi })).status,
    ).toBe(422);
    const fits = '"'.repeat(MAX_WIKI_BODY_STORED_BYTES / 2 - 64);
    expect(
      (await wiki.create(owner.token, { title: "Fits", body: fits })).status,
    ).toBe(201);
    expect(
      (
        await wiki.save(owner.token, "fits", {
          title: "Fits",
          body: fits,
          version: 1,
        })
      ).status,
    ).toBe(200);
  });

  it("lets readers read and only writers edit", async () => {
    const { owner, repo } = await fixture("public");
    const wiki = api(repo);
    const reader = await createUser();
    await wiki.create(owner.token, { title: "Home", body: "Welcome" });
    expect((await wiki.get(reader, "home")).status).toBe(200);
    expect((await wiki.get(null, "home")).status).toBe(200);
    expect(
      (await wiki.save(reader.token, "home", { title: "x", version: 1 }))
        .status,
    ).toBe(403);
    expect((await wiki.create(reader.token, { title: "Mine" })).status).toBe(
      403,
    );
    // A read-only token of a writer cannot edit either.
    const minted = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "read", label: "read" },
    });
    const { token: readOnly } = (await minted.json()) as { token: string };
    expect((await wiki.create(readOnly, { title: "Nope" })).status).toBe(403);
    // A private repository's wiki is hidden from others.
    const hidden = await fixture("private");
    expect((await api(hidden.repo).list(reader)).status).toBe(404);
    // An archived repository's wiki reads but takes no edits.
    expect(
      (await call("PUT", `/api/repos/${repo}/archive`, { token: owner.token }))
        .status,
    ).toBeLessThan(300);
    expect((await wiki.get(reader, "home")).status).toBe(200);
    expect(
      (await wiki.save(owner.token, "home", { title: "x", version: 1 })).status,
    ).toBe(403);
  });
});

describe("wiki pages", () => {
  it("renders an empty wiki as a page, and a missing page as not found", async () => {
    const { owner, repo } = await fixture("public");
    const render = (path: string) => call("GET", `/${repo}${path}`);
    // No home page yet: the wiki's home is still a page, saying how to
    // begin; so is its list of pages.
    for (const path of ["/wiki/home", "/wiki"]) {
      const empty = await render(path);
      expect(empty.status).toBe(200);
      expect(await empty.text()).toContain("Welcome to the wiki");
    }
    expect((await render("/wiki/nothing-here")).status).toBe(404);
    expect((await render("/wiki/home?version=3")).status).toBe(404);
    // Pages but no home: home lists them.
    await api(repo).create(owner.token, { title: "Setup", body: "Steps" });
    const listed = await render("/wiki/home");
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain(`href="/${repo}/wiki/setup"`);
    await api(repo).create(owner.token, { title: "Home", body: "Hi there" });
    const home = await render("/wiki/home");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Hi there");
    // The repository's tabs open the wiki at its home page, where its
    // relative links name the pages beside it.
    expect(await (await render("")).text()).toContain(
      `href="/${repo}/wiki/home"`,
    );
  });
});

describe("wiki forms", () => {
  async function signIn(user: TestUser) {
    const response = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: user.token }).toString(),
    });
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const info = await call("GET", "/api/session", { headers: { cookie } });
    const { csrf } = (await info.json()) as { csrf: string };
    return { cookie, csrf };
  }

  it("creates, saves, refuses a stale save and deletes", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", `/${repo}${path}`, {
        headers: {
          "content-type": FORM,
          origin: BASE,
          cookie: browser.cookie,
        },
        rawBody: new URLSearchParams({
          csrf: browser.csrf,
          ...fields,
        }).toString(),
      });
    const made = await post("/wiki", {
      title: "Team notes",
      body: "line one\r\nline two",
      message: "",
    });
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe(`/${repo}/wiki/team-notes`);
    // The same title again comes back to the editor, with that title.
    const twice = await post("/wiki", { title: "Team Notes", body: "" });
    expect(twice.headers.get("location")).toBe(
      `/${repo}/wiki/new?title=Team%20Notes&error=wiki-exists`,
    );

    const saved = await post("/wiki/team-notes", {
      title: "Team notes",
      body: "changed",
      version: "1",
    });
    expect(saved.headers.get("location")).toBe(`/${repo}/wiki/team-notes`);
    const stale = await post("/wiki/team-notes", {
      title: "Team notes",
      body: "older",
      version: "1",
    });
    expect(stale.headers.get("location")).toBe(
      `/${repo}/wiki/team-notes/edit?error=wiki-stale`,
    );
    const page = (await (
      await call("GET", `/api/repos/${repo}/wiki/team-notes`, {
        token: owner.token,
      })
    ).json()) as Page;
    expect(page).toMatchObject({ body: "changed", version: 2 });

    // A page name that cannot be a slug is no route.
    expect((await post("/wiki/Bad_Name", { title: "x" })).status).toBe(404);

    // A delete from an older version is refused, said as a delete.
    const staleDelete = await post("/wiki/team-notes/delete", {
      version: "1",
    });
    expect(staleDelete.headers.get("location")).toBe(
      `/${repo}/wiki/team-notes?error=wiki-stale-delete`,
    );
    // A page named in another script comes back to its own address.
    const russian = await post("/wiki", { title: "Заметки", body: "x" });
    expect(russian.headers.get("location")).toBe(
      `/${repo}/wiki/${encodeURIComponent("заметки")}`,
    );
    const deleted = await post("/wiki/team-notes/delete", { version: "2" });
    expect(deleted.headers.get("location")).toBe(`/${repo}/wiki?done=deleted`);
    expect(
      (
        await call("GET", `/api/repos/${repo}/wiki/team-notes`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });
});
