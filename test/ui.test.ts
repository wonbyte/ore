// The web UI's server render: each page's first HTML holds what its viewer
// may see, read through the API in-process with the viewer's session.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function sessionOf(user: TestUser): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

async function page(
  path: string,
  cookie?: string,
): Promise<{ status: number; html: string; response: Response }> {
  const response = await call(
    "GET",
    path,
    cookie === undefined ? {} : { headers: { cookie } },
  );
  return { status: response.status, html: await response.text(), response };
}

async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const readme = await blob("# Hello <b>world</b>\n\nSome *text*.\n");
  const code = await blob("const a = 1 < 2;\n");
  const src = await tree([{ mode: "100644", name: "index.ts", oid: code.oid }]);
  const root = await tree([
    { mode: "100644", name: "README.md", oid: readme.oid },
    { mode: "40000", name: "src", oid: src.oid },
  ]);
  const head = await commit({ tree: root.oid, message: "first" });
  const objects: GitObject[] = [head, root, src, readme, code];
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
        objects,
        "report-status",
      ),
    },
  );
  expect(new TextDecoder().decode(await response.arrayBuffer())).toContain(
    "ok refs/heads/main",
  );
  return { owner, name, cookie: await sessionOf(owner) };
}

describe("web UI", () => {
  it("renders the signed-out home page with its shell", async () => {
    const { status, html, response } = await page("/");
    expect(status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(html).toContain('<script type="module" src="/ui/client.js">');
    expect(html).toContain('<script type="application/json" id="state">');
    expect(html).toContain("<title");
    expect(html).toContain('href="/login');
  });

  it("serves the sign-in form without echoing arbitrary text", async () => {
    const invalid = await page("/login?error=invalid&next=%2F%22%3E");
    expect(invalid.status).toBe(200);
    expect(invalid.html).toContain('action="/login"');
    expect(invalid.html).toContain("not accepted");
    // The redirect target is only ever an escaped attribute value.
    expect(invalid.html).toContain('name="next" value="/&quot;&gt;"');
    // An unknown code shows nothing (the state block holds the route, as
    // data, but the page shows none of it).
    const other = await page("/login?error=Call+this+number");
    const shown = other.html.slice(
      other.html.indexOf('<div id="app">'),
      other.html.indexOf('<script type="application/json"'),
    );
    expect(shown).toContain('action="/login"');
    expect(shown).not.toContain("Call this number");
  });

  it("renders a private repository's files and README for its owner", async () => {
    const { owner, name, cookie } = await fixture();
    const { status, html } = await page(`/${owner.login}/${name}`, cookie);
    expect(status).toBe(200);
    expect(html).toContain(owner.login);
    expect(html).toContain("README.md");
    expect(html).toContain("src/");
    // The README is Markdown, without its raw HTML.
    expect(html).toMatch(/<h1[^>]*>Hello/);
    expect(html).toMatch(/<em[^>]*>text<\/em>/);
    expect(html).not.toContain("<b>world</b>");
    expect(html).toContain("Sign out");
  });

  it("hides a private repository from a signed-out viewer", async () => {
    const { owner, name } = await fixture();
    const { html } = await page(`/${owner.login}/${name}`);
    expect(html).not.toContain("README.md");
    expect(html).toContain("Sign in to see this path.");
  });

  it("renders a file's text escaped", async () => {
    const { owner, name, cookie } = await fixture();
    const { status, html } = await page(
      `/${owner.login}/${name}/blob?path=src%2Findex.ts`,
      cookie,
    );
    expect(status).toBe(200);
    expect(html).toContain("const a = 1 &lt; 2;");
  });

  it("renders issues and an issue's comments", async () => {
    const { owner, name, cookie } = await fixture();
    const created = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/issues`,
      {
        token: owner.token,
        body: { title: "Broken <thing>", body: "It **fails**." },
      },
    );
    expect(created.status).toBe(201);
    const { number } = (await created.json()) as { number: number };
    expect(
      (
        await call(
          "POST",
          `/api/repos/${owner.login}/${name}/issues/${number}/comments`,
          { token: owner.token, body: { body: "Same here." } },
        )
      ).status,
    ).toBe(201);
    const list = await page(`/${owner.login}/${name}/issues`, cookie);
    expect(list.html).toContain("Broken &lt;thing&gt;");
    const one = await page(`/${owner.login}/${name}/issues/${number}`, cookie);
    expect(one.status).toBe(200);
    expect(one.html).toMatch(/<strong[^>]*>fails<\/strong>/);
    expect(one.html).toContain("Same here.");
  });

  it("answers unknown pages with 404 and cleans bad search values", async () => {
    expect((await page("/a/b/c/d/e")).status).toBe(404);
    const bad = await call("GET", "/someone/repo/pulls?state=bogus");
    expect(bad.status).toBe(302);
    expect(bad.headers.get("location")).toBe("/someone/repo/pulls");
  });

  it("leaves the API, admin and health routes to the API", async () => {
    const api = await call("GET", "/api/nothing-here");
    expect(api.status).toBe(404);
    expect(api.headers.get("content-type")).toContain("application/json");
    expect((await call("GET", "/health")).status).toBe(200);
  });
});
