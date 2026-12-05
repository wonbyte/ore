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

// A submodule entry names a commit in another repository, which the push
// need not carry.
function head0(): string {
  return "1".repeat(40);
}

async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const readme = await blob("# Hello <b>world</b>\n\nSome *text*.\n");
  const code = await blob("const a = 1 < 2;\n");
  const link = await blob("src/index.ts");
  const src = await tree([{ mode: "100644", name: "index.ts", oid: code.oid }]);
  const root = await tree([
    { mode: "100644", name: "README.md", oid: readme.oid },
    { mode: "120000", name: "latest", oid: link.oid },
    { mode: "40000", name: "src", oid: src.oid },
    { mode: "160000", name: "vendor", oid: head0() },
  ]);
  const head = await commit({ tree: root.oid, message: "first" });
  const objects: GitObject[] = [head, root, src, readme, code, link];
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
    expect(csp).toContain("style-src-attr 'unsafe-inline'");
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
    // A submodule is named, not linked to a file page.
    expect(html).toContain("vendor (submodule)");
    expect(html).not.toContain("path=vendor");
  });

  it("shows an empty repository's push instructions to its owner", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const cookie = await sessionOf(owner);
    const tree = await call("GET", `/api/repos/${owner.login}/${name}/tree`, {
      token: owner.token,
    });
    expect(tree.status).toBe(200);
    expect(await tree.json()).toMatchObject({ commit: null, entries: [] });
    const { status, html } = await page(`/${owner.login}/${name}`, cookie);
    expect(status).toBe(200);
    expect(html).toContain("This repository is empty.");
    expect(html).toContain("git push -u origin main");
  });

  it("answers 404 for an owner or repository that does not exist", async () => {
    const missing = await page("/nobody-at-all-here");
    expect(missing.status).toBe(404);
    expect(missing.html).toContain("No such owner, or it is private.");
    // Signed in: an anonymous read of a missing repository is asked to
    // sign in, as the API does, so nothing is revealed.
    const owner = await createUser();
    const cookie = await sessionOf(owner);
    expect((await page(`/${owner.login}/nothing`, cookie)).status).toBe(404);
    expect(
      (await call("GET", "/favicon.ico")).headers.get("content-type"),
    ).toContain("application/json");
  });

  it("shows a symbolic link's target", async () => {
    const { owner, name, cookie } = await fixture();
    const { html } = await page(
      `/${owner.login}/${name}/blob?path=latest`,
      cookie,
    );
    expect(html).toMatch(/Symbolic link to <code[^>]*>src\/index\.ts<\/code>/);
  });

  it("pages a long issue list back with Older and Newest", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    for (let index = 1; index <= 31; index++)
      expect(
        (
          await call("POST", `/api/repos/${owner.login}/${name}/issues`, {
            token: owner.token,
            body: { title: `Issue ${index}` },
          })
        ).status,
      ).toBe(201);
    const cookie = await sessionOf(owner);
    const first = await page(`/${owner.login}/${name}/issues`, cookie);
    expect(first.html).toContain("Issue 31");
    expect(first.html).not.toContain("Issue 1<");
    expect(first.html).toContain(
      `href="/${owner.login}/${name}/issues?before=2"`,
    );
    const older = await page(`/${owner.login}/${name}/issues?before=2`, cookie);
    expect(older.html).toContain("Issue 1<");
    expect(older.html).toContain(`href="/${owner.login}/${name}/issues"`);
  });

  it("lists a repository's activity newest first, by type and page", async () => {
    const { owner, name, cookie } = await fixture();
    const issues = `/api/repos/${owner.login}/${name}/issues`;
    for (let index = 1; index <= 55; index++)
      expect(
        (
          await call("POST", issues, {
            token: owner.token,
            body: { title: `Issue ${index}` },
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await call("POST", `${issues}/55/comments`, {
          token: owner.token,
          body: { body: "Noted." },
        })
      ).status,
    ).toBe(201);
    const base = `/${owner.login}/${name}/activity`;
    // 57 events: the push, 55 issues opened and a comment.
    const newest = await page(base, cookie);
    expect(newest.status).toBe(200);
    expect(newest.html).toContain(`href="${base}" class="tab active"`);
    expect(newest.html).toMatch(
      /commented on issue <a href="[^"]*\/issues\/55">#55<\/a>/,
    );
    expect(newest.html.indexOf("commented on")).toBeLessThan(
      newest.html.indexOf('issues/55">#55</a>'),
    );
    expect(newest.html).not.toContain("pushed to");
    expect(newest.html).not.toContain('issues/6">#6<');
    expect(newest.html).toContain(`href="${base}?before=8"`);
    const older = await page(`${base}?before=8`, cookie);
    expect(older.html).toContain("created branch ");
    expect(older.html).toContain('issues/6">#6<');
    expect(older.html).not.toContain('issues/7">#7<');
    expect(older.html).toContain(`href="${base}"`);
    // The push is the repository's earliest event: nothing is older.
    expect(older.html).not.toContain(">Older<");
    const past = await page(`${base}?before=500`, cookie);
    expect(past.html).toContain("This page is past the newest activity.");
    expect(past.html).not.toContain("no longer kept");
    // Narrowed to pushes, the newest page's numbers hold none.
    const pushes = await page(`${base}?type=push`, cookie);
    expect(pushes.html).toContain(
      "None of the newest activity is of this type.",
    );
    expect(pushes.html).toContain(`href="${base}?before=8&amp;type=push"`);
    const pushesOlder = await page(`${base}?before=8&type=push`, cookie);
    expect(pushesOlder.html).toContain("created branch ");
    expect(pushesOlder.html).not.toContain("opened issue");
    // A signed-out viewer sees none of a private repository's activity.
    const signedOut = await page(base);
    expect(signedOut.html).not.toContain("opened issue");
    expect(signedOut.html).toContain("Sign in to see");
  });

  it("filters the issue list by label, assignee and author", async () => {
    const owner = await createUser();
    const other = await createUser();
    const name = await createRepo(owner);
    const api = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${api}/collaborators/${other.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await call("POST", `${api}/labels`, {
      token: owner.token,
      body: { name: "bug", color: "d73a4a" },
    });
    const open = async (user: TestUser, title: string, body = {}) =>
      (
        (await (
          await call("POST", `${api}/issues`, {
            token: user.token,
            body: { title, ...body },
          })
        ).json()) as { number: number }
      ).number;
    const crash = await open(owner, "Crash on start");
    await call("PATCH", `${api}/issues/${crash}`, {
      token: owner.token,
      body: { labels: ["bug"], assignees: [other.login] },
    });
    await open(other, "Docs typo");
    const cookie = await sessionOf(owner);
    const base = `/${owner.login}/${name}/issues`;
    const all = await page(base, cookie);
    expect(all.html).toContain("Crash on start");
    expect(all.html).toContain("Docs typo");
    // Labels and authors link to the list filtered by them.
    expect(all.html).toMatch(
      new RegExp(`<a href="${base}\\?labels=bug"[^>]*class="label"`),
    );
    expect(all.html).toContain(`href="${base}?author=${other.login}"`);
    const bugs = await page(`${base}?labels=bug`, cookie);
    expect(bugs.html).toContain("Crash on start");
    expect(bugs.html).not.toContain("Docs typo");
    expect(bugs.html).toContain('value="bug"');
    expect(bugs.html).toContain(`href="${base}">Clear filters</a>`);
    const theirs = await page(`${base}?author=${other.login}`, cookie);
    expect(theirs.html).toContain("Docs typo");
    expect(theirs.html).not.toContain("Crash on start");
    const assigned = await page(
      `${base}?assignee=${other.login}&state=all`,
      cookie,
    );
    expect(assigned.html).toContain("Crash on start");
    expect(assigned.html).not.toContain("Docs typo");
    // Switching state keeps the filters.
    expect(assigned.html).toContain(`href="${base}?assignee=${other.login}"`);
    // Logins match whatever their case.
    const shouted = await page(
      `${base}?author=${other.login.toUpperCase()}`,
      cookie,
    );
    expect(shouted.html).toContain("Docs typo");
    expect(shouted.html).not.toContain("Crash on start");
    // A label already filtered by keeps the link where it is.
    expect(bugs.html).toMatch(
      new RegExp(`<a href="${base}\\?labels=bug"[^>]*class="label"`),
    );
    expect((await page(`${base}?labels=,%20,`, cookie)).html).not.toContain(
      "Clear filters",
    );
    const none = await page(`${base}?labels=nope`, cookie);
    expect(none.html).toContain("No open issues match these filters.");
    // Empty fields from the form are no filter.
    const empty = await page(`${base}?labels=&assignee=&author=`, cookie);
    expect(empty.html).toContain("Docs typo");
    expect(empty.html).not.toContain("Clear filters");
  });

  it("hides a private repository from a signed-out viewer", async () => {
    const { owner, name } = await fixture();
    const { html } = await page(`/${owner.login}/${name}`);
    expect(html).not.toContain("README.md");
    expect(html).toContain("Sign in to see this path.");
    // Signing in from there comes back to the repository.
    expect(html).toContain(
      `href="/login?next=${encodeURIComponent(`/${owner.login}/${name}`)}"`,
    );
  });

  it("marks the targets of keyboard shortcuts", async () => {
    const { owner, name, cookie } = await fixture();
    const base = `/${owner.login}/${name}`;
    const { html } = await page(`${base}/issues`, cookie);
    for (const [hotkey, href] of [
      ["g h", "/"],
      ["g e", "/explore"],
      ["g w", "/work"],
      ["g c", base],
      ["g p", `${base}/pulls`],
      ["g i", `${base}/issues`],
      ["g a", `${base}/ci`],
      ["g y", `${base}/activity`],
    ])
      expect(html).toMatch(
        new RegExp(`href="${href}"[^>]*data-hotkey="${hotkey}"`),
      );
    expect(html).toContain(`data-search-href="${base}/search"`);
    expect(html).toContain('<summary data-hotkey="c">New issue</summary>');
    // The settings tab has no shortcut, and no empty attribute either.
    expect(html).not.toContain('data-hotkey="undefined"');
    // The help dialog lists them, closed until "?".
    expect(html).toContain('<dialog class="shortcuts" id="shortcuts"');
    expect(html).toContain("<kbd>g</kbd> then <kbd>i</kbd>");
    expect((await page(`${base}/search`, cookie)).html).toMatch(
      /id="search-q"[^>]*data-hotkey="\/"/,
    );
  });

  it("renders a file's text escaped", async () => {
    const { owner, name, cookie } = await fixture();
    const { status, html } = await page(
      `/${owner.login}/${name}/blob?path=src%2Findex.ts`,
      cookie,
    );
    expect(status).toBe(200);
    // Highlighted: escaped inside the tokens' spans.
    expect(html).toContain('<span class="tok-keyword">const</span>');
    expect(html).toContain(
      '<span class="tok-number">1</span> &lt; <span class="tok-number">2</span>;',
    );
    expect(html).not.toContain("1 < 2");
    // Each line links to itself, for search results and blame to point at.
    expect(html).toContain('id="L1"');
    expect(html).toContain('href="#L1"');
    expect(html).toContain(`/${owner.login}/${name}/blame?path=src%2Findex.ts`);
  });

  it("links lines from search and blame, up to 5,000 lines", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const small = await blob("a\nfind me\n");
    const big = await blob(`a\nb\nfind me\n${"x\n".repeat(5000)}`);
    const code = await blob('x = "find me"  # note\n');
    const root = await tree([
      { mode: "100644", name: "a.py", oid: code.oid },
      { mode: "100644", name: "big.txt", oid: big.oid },
      { mode: "100644", name: "small.txt", oid: small.oid },
    ]);
    const head = await commit({ tree: root.oid, message: "lines" });
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
          [head, root, code, small, big],
          "report-status",
        ),
      },
    );
    expect(pushed.status).toBe(200);
    const cookie = await sessionOf(owner);
    const base = `/${owner.login}/${name}`;

    const search = (await page(`${base}/search?q=find`, cookie)).html;
    expect(search).toContain(
      `${base}/blob?ref=${head.oid}&amp;path=small.txt#L2"`,
    );
    // The long file's page has no line anchors: its link has none either.
    expect(search).toContain(`${base}/blob?ref=${head.oid}&amp;path=big.txt"`);
    expect(search).not.toContain("path=big.txt#L");
    // Matched lines are highlighted for their file's language.
    expect(search).toContain('<span class="tok-string">"find me"</span>');

    expect(
      (await page(`${base}/blob?path=big.txt`, cookie)).html,
    ).not.toContain('id="L1"');
    const blame = (await page(`${base}/blame?path=small.txt`, cookie)).html;
    expect(blame).toContain(
      `${base}/blob?ref=${head.oid}&amp;path=small.txt#L2"`,
    );
    expect((await page(`${base}/blame?path=a.py`, cookie)).html).toContain(
      '<span class="tok-comment"># note</span>',
    );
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
