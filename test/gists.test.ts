// Gists: a user's snippets, public or secret, with their recent versions,
// changed only by their owner.

import { describe, expect, it } from "vitest";
import { GIST_ID, isGistFileName, parseFiles } from "../src/api/gists";
import {
  GIST_REVISIONS,
  MAX_GIST_BYTES,
  MAX_GIST_FILES,
} from "../src/catalog/limits";
import { clipJson, GIST_ENTRY_TEXT_BYTES } from "../src/catalog/catalog";
import { byteLength } from "../src/catalog/stratadb";
import { isHttpError } from "../src/errors";
import { draftKey } from "../src/ui/pages/Gists";
import { BASE, call, createUser, type TestUser } from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

interface Gist {
  id: string;
  owner: string;
  description: string;
  public: boolean;
  files: { name: string; content: string; size: number }[];
  version: number;
  latest: number;
  history: {
    version: number;
    added: number;
    changed: number;
    removed: number;
  }[];
}

interface Entry {
  id: string;
  owner: string;
  description: string;
  public: boolean;
  file: string;
  files: number;
}

const auth = (user: TestUser | null) =>
  user === null ? {} : { token: user.token };

const create = (user: TestUser, body: Record<string, unknown>) =>
  call("POST", "/api/gists", { token: user.token, body });
const get = (user: TestUser | null, path: string) =>
  call("GET", `/api/gists/${path}`, auth(user));
const update = (user: TestUser, path: string, body: Record<string, unknown>) =>
  call("PATCH", `/api/gists/${path}`, { token: user.token, body });

async function body<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (isHttpError(error)) return error.message;
    throw error;
  }
  return "accepted";
}

describe("gist files", () => {
  it("checks names", () => {
    expect(isGistFileName("hello.ts")).toBe(true);
    expect(isGistFileName("notes with spaces.md")).toBe(true);
    for (const bad of [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      " pad",
      "x\ny",
      "x".repeat(101),
    ])
      expect(isGistFileName(bad)).toBe(false);
  });

  it("refuses empty, duplicate, blank and oversized files", () => {
    expect(refusal(() => parseFiles([]))).toContain("at least one file");
    expect(
      refusal(() =>
        parseFiles([
          { name: "A.txt", content: "a" },
          { name: "a.txt", content: "b" },
        ]),
      ),
    ).toContain("two files");
    expect(
      refusal(() => parseFiles([{ name: "a", content: "  \n" }])),
    ).toContain("no text");
    expect(
      refusal(() =>
        parseFiles(
          Array.from({ length: MAX_GIST_FILES + 1 }, (_, i) => ({
            name: `f${i}`,
            content: "x",
          })),
        ),
      ),
    ).toContain("at most");
    expect(
      refusal(() =>
        parseFiles([{ name: "big", content: "x".repeat(MAX_GIST_BYTES + 1) }]),
      ),
    ).toContain("KiB");
    // Small as typed, but large once escaped for storage.
    expect(
      refusal(() =>
        parseFiles([
          { name: "ctl", content: "\u0001".repeat(MAX_GIST_BYTES / 4) },
        ]),
      ),
    ).toContain("KiB");
    expect(parseFiles([{ name: " a.txt ", content: "one\r\ntwo" }])).toEqual([
      { name: "a.txt", content: "one\ntwo" },
    ]);
  });
});

describe("gist editor drafts", () => {
  it("are kept per account", () => {
    // Another account signed in later in the same tab is not offered
    // the first one's unsaved gist.
    expect(draftKey("alice", null)).not.toBe(draftKey("bob", null));
    expect(draftKey("alice", "abc")).not.toBe(draftKey("bob", "abc"));
    expect(draftKey("alice", null)).not.toBe(draftKey("alice", "abc"));
  });
});

describe("gist list entries", () => {
  it("cut text to a stored size, never inside a character", () => {
    expect(clipJson("short", 240)).toBe("short");
    const emoji = "😀".repeat(100);
    const cut = clipJson(emoji, GIST_ENTRY_TEXT_BYTES);
    expect(byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(
      GIST_ENTRY_TEXT_BYTES,
    );
    expect(cut.endsWith("…")).toBe(true);
    expect([...cut.slice(0, -1)].every((c) => c === "😀")).toBe(true);
    const quotes = clipJson('"'.repeat(200), 240);
    expect(byteLength(JSON.stringify(quotes))).toBeLessThanOrEqual(240);
  });
});

describe("gists API", () => {
  it("makes, lists, reads and keeps versions", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const made = await create(owner, {
      description: "Snippets",
      public: true,
      files: [
        { name: "hello.ts", content: "console.log('hi')\n" },
        { name: "README.md", content: "# Hi" },
      ],
    });
    expect(made.status).toBe(201);
    const gist = await body<Gist>(made);
    expect(gist.id).toMatch(GIST_ID);
    expect(gist).toMatchObject({
      owner: owner.login,
      public: true,
      version: 1,
      latest: 1,
    });
    expect(gist.files.map((f) => [f.name, f.size])).toEqual([
      ["hello.ts", 18],
      ["README.md", 4],
    ]);
    const secret = await body<Gist>(
      await create(owner, { files: [{ name: "s.txt", content: "shh" }] }),
    );
    expect(secret.public).toBe(false);

    // Lists: everyone sees public ones, the owner sees both.
    const theirs = await body<{ gists: Entry[] }>(
      await call("GET", `/api/users/${owner.login}/gists`, auth(other)),
    );
    expect(theirs.gists.map((g) => g.id)).toEqual([gist.id]);
    expect(theirs.gists[0]).toMatchObject({ file: "hello.ts", files: 2 });
    const mine = await body<{ gists: Entry[] }>(
      await call("GET", "/api/user/gists", auth(owner)),
    );
    expect(mine.gists.map((g) => g.id)).toEqual([secret.id, gist.id]);
    expect(
      (
        await body<{ gists: Entry[] }>(
          await call("GET", `/api/users/${owner.login}/gists`, auth(owner)),
        )
      ).gists,
    ).toHaveLength(2);
    expect((await call("GET", "/api/users/nobody-here/gists")).status).toBe(
      404,
    );

    // A secret gist is read by anyone with its address.
    expect((await get(null, `${owner.login}/${secret.id}`)).status).toBe(200);
    expect((await get(null, `${other.login}/${secret.id}`)).status).toBe(404);
    expect((await get(null, `${owner.login}/nothex`)).status).toBe(404);

    // Saves make versions; the earlier ones read back.
    const saved = await body<Gist>(
      await update(owner, `${owner.login}/${gist.id}`, {
        version: 1,
        files: [
          { name: "hello.ts", content: "console.log('hello')\n" },
          { name: "new.txt", content: "new" },
        ],
      }),
    );
    expect(saved.version).toBe(2);
    expect(saved.history[0]).toEqual(
      expect.objectContaining({ version: 2, added: 1, changed: 1, removed: 1 }),
    );
    const first = await body<Gist>(
      await get(null, `${owner.login}/${gist.id}?version=1`),
    );
    expect(first).toMatchObject({ version: 1, latest: 2 });
    expect(first.files.map((f) => f.name)).toEqual(["hello.ts", "README.md"]);
    expect(
      (await get(null, `${owner.login}/${gist.id}?version=3`)).status,
    ).toBe(404);
    // A save from an older version is refused.
    expect(
      (
        await update(owner, `${owner.login}/${gist.id}`, {
          version: 1,
          description: "late",
        })
      ).status,
    ).toBe(409);

    // Raw text, never a page.
    const raw = await get(null, `${owner.login}/${gist.id}/raw/hello.ts`);
    expect(raw.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(raw.headers.get("content-security-policy")).toContain("sandbox");
    expect(await raw.text()).toBe("console.log('hello')\n");
    expect(
      await (
        await get(null, `${owner.login}/${gist.id}/raw/README.md?version=1`)
      ).text(),
    ).toBe("# Hi");
    expect(
      (await get(null, `${owner.login}/${gist.id}/raw/README.md`)).status,
    ).toBe(404);
  });

  it("lets only the owner, with a token that writes, change or delete", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const gist = await body<Gist>(
      await create(owner, {
        public: true,
        files: [{ name: "a.txt", content: "a" }],
      }),
    );
    const path = `${owner.login}/${gist.id}`;
    expect((await update(other, path, { description: "mine" })).status).toBe(
      403,
    );
    expect(
      (await call("DELETE", `/api/gists/${path}`, auth(other))).status,
    ).toBe(403);
    expect(
      (await call("POST", "/api/gists", { body: { files: [] } })).status,
    ).toBe(401);
    // Visibility changes either way.
    expect(
      (await body<Gist>(await update(owner, path, { public: false }))).public,
    ).toBe(false);
    expect(
      (
        await body<{ gists: Entry[] }>(
          await call("GET", `/api/users/${owner.login}/gists`),
        )
      ).gists,
    ).toEqual([]);
    expect(
      (await call("DELETE", `/api/gists/${path}`, auth(owner))).status,
    ).toBe(204);
    expect((await get(null, path)).status).toBe(404);
    expect(
      (
        await body<{ gists: Entry[] }>(
          await call("GET", "/api/user/gists", auth(owner)),
        )
      ).gists,
    ).toEqual([]);
  });

  it("keeps the last versions' files and forgets older ones", async () => {
    const owner = await createUser();
    const gist = await body<Gist>(
      await create(owner, { files: [{ name: "n", content: "0" }] }),
    );
    const path = `${owner.login}/${gist.id}`;
    for (let i = 1; i <= GIST_REVISIONS; i++)
      await update(owner, path, { files: [{ name: "n", content: String(i) }] });
    const latest = await body<Gist>(await get(null, path));
    expect(latest.version).toBe(GIST_REVISIONS + 1);
    expect(latest.history).toHaveLength(GIST_REVISIONS);
    expect((await get(null, `${path}?version=1`)).status).toBe(404);
    expect(
      (await body<Gist>(await get(null, `${path}?version=2`))).files[0]
        ?.content,
    ).toBe("1");
  });
});

describe("gist forms", () => {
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

  it("makes, saves and deletes a gist", async () => {
    const owner = await createUser();
    const browser = await signIn(owner);
    const post = (path: string, fields: [string, string][]) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
        rawBody: new URLSearchParams([
          ["csrf", browser.csrf],
          ...fields,
        ]).toString(),
      });
    const refused = await post("/gists", [
      ["name", ""],
      ["content", ""],
    ]);
    expect(refused.headers.get("location")).toBe("/gists/new?error=invalid");
    const made = await post("/gists", [
      ["description", "Two files"],
      ["visibility", "public"],
      ["name", "a.txt"],
      ["content", "one\r\ntwo"],
      ["name", ""],
      ["content", ""],
      ["name", "b.txt"],
      ["content", "b"],
    ]);
    expect(made.status).toBe(303);
    const location = made.headers.get("location") ?? "";
    expect(location).toMatch(
      new RegExp(`^/gists/${owner.login}/[0-9a-f]{20}$`),
    );
    const id = location.split("/").at(-1)!;
    const gist = await body<Gist>(await get(null, `${owner.login}/${id}`));
    expect(gist).toMatchObject({ description: "Two files", public: true });
    expect(gist.files.map((f) => [f.name, f.content])).toEqual([
      ["a.txt", "one\ntwo"],
      ["b.txt", "b"],
    ]);

    const unversioned = await post(`/gists/${owner.login}/${id}`, [
      ["name", "a.txt"],
      ["content", "x"],
    ]);
    expect(unversioned.headers.get("location")).toBe(
      `/gists/${owner.login}/${id}/edit?error=invalid`,
    );
    const stale = await post(`/gists/${owner.login}/${id}`, [
      ["version", "0"],
      ["name", "a.txt"],
      ["content", "x"],
    ]);
    expect(stale.headers.get("location")).toBe(
      `/gists/${owner.login}/${id}/edit?error=gist-stale`,
    );
    const saved = await post(`/gists/${owner.login}/${id}`, [
      ["version", "1"],
      ["description", "One file"],
      ["name", "a.txt"],
      ["content", "x"],
    ]);
    expect(saved.headers.get("location")).toBe(`/gists/${owner.login}/${id}`);
    const after = await body<Gist>(await get(null, `${owner.login}/${id}`));
    expect(after).toMatchObject({ version: 2, public: false });
    expect(after.files.map((f) => f.name)).toEqual(["a.txt"]);

    expect(
      (await post(`/gists/${owner.login}/${id}/delete`, [])).headers.get(
        "location",
      ),
    ).toBe(`/gists/${owner.login}?done=deleted`);
    expect((await get(null, `${owner.login}/${id}`)).status).toBe(404);
    expect((await post(`/gists/${owner.login}/zz/delete`, [])).status).toBe(
      404,
    );
  });
});

describe("gist pages", () => {
  it("renders a user's gists and a gist, and 404 for a missing one", async () => {
    const owner = await createUser();
    const gist = await body<Gist>(
      await create(owner, {
        description: "Deploy notes",
        public: true,
        files: [
          { name: "deploy.sh", content: "npm run deploy\n" },
          { name: "NOTES.md", content: "Use **wrangler**." },
        ],
      }),
    );
    const list = await call("GET", `/gists/${owner.login}`);
    expect(list.status).toBe(200);
    const listed = await list.text();
    expect(listed).toContain(`href="/gists/${owner.login}/${gist.id}"`);
    expect(listed).toContain("Deploy notes");
    const page = await call("GET", `/gists/${owner.login}/${gist.id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("deploy.sh");
    // Each file's anchor is unique by its place.
    expect(html).toContain('id="file-1-deploy-sh"');
    expect(html).toContain('id="file-2-notes-md"');
    expect(html).toContain('id="file-1-deploy-sh-L1"');
    expect(html).toContain("<strong>wrangler</strong>");
    expect(html).toContain(
      `/api/gists/${owner.login}/${gist.id}/raw/deploy.sh`,
    );
    expect(
      (await call("GET", `/gists/${owner.login}/${"0".repeat(20)}`)).status,
    ).toBe(404);
    expect((await call("GET", "/gists")).status).toBe(200);
    expect(
      (await call("GET", `/gists/${owner.login}/${gist.id}/revisions`)).status,
    ).toBe(200);
  });
});

describe("gist review fixes", () => {
  it("keeps fields sent as null, and fits a full list of wide entries", async () => {
    const owner = await createUser();
    const wide = "😀".repeat(100);
    const first = await body<Gist>(
      await create(owner, {
        description: wide,
        public: true,
        files: [{ name: wide, content: "x" }],
      }),
    );
    const path = `${owner.login}/${first.id}`;
    const kept = await body<Gist>(
      await update(owner, path, {
        public: null,
        description: null,
        files: [{ name: "b.txt", content: "y" }],
      }),
    );
    expect(kept).toMatchObject({ public: true, description: wide });
    // A user's whole allowance of gists fits, whatever their names.
    for (let i = 1; i < 100; i++)
      expect(
        (
          await create(owner, {
            description: `${wide.slice(0, -4)}${String(i).padStart(2, "0")}`,
            files: [
              {
                name: `${wide.slice(0, -4)}${String(i).padStart(2, "0")}`,
                content: "x",
              },
            ],
          })
        ).status,
      ).toBe(201);
    const over = await create(owner, {
      files: [{ name: "one-more", content: "x" }],
    });
    expect(over.status).toBe(422);
    expect(await over.text()).toContain("at most 100 gists");
  }, 60_000);
});
