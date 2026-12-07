// Writes from the web UI: form posts from ore's own pages, with a live
// session and its CSRF token, run the API's own handlers as the session's
// user and answer with redirects.

import { describe, expect, it } from "vitest";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { rulesDigest } from "../src/ui/digest";
import {
  blob,
  commit,
  simpleCommit,
  tree,
  type GitObject,
  type TreeEntry,
} from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";

interface Browser {
  readonly cookie: string;
  readonly csrf: string;
}

async function signIn(user: TestUser): Promise<Browser> {
  const response = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
  const info = await call("GET", "/api/session", { headers: { cookie } });
  expect(info.status).toBe(200);
  const { csrf } = (await info.json()) as { csrf: string };
  return { cookie, csrf };
}

async function post(
  browser: Browser | null,
  path: string,
  fields: Record<string, string>,
  origin = BASE,
): Promise<Response> {
  return call("POST", path, {
    headers: {
      "content-type": FORM,
      origin,
      ...(browser === null ? {} : { cookie: browser.cookie }),
    },
    rawBody: new URLSearchParams(fields).toString(),
  });
}

async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  return { owner, name, repo: `${owner.login}/${name}` };
}

// A repository with main and a feature branch one commit ahead, a pull
// request from it, and a collaborator who may write.
async function pullFixture() {
  const { owner, name, repo } = await fixture();
  const base = await simpleCommit("README.md", "hello\n", "first");
  const head = await simpleCommit(
    "README.md",
    "hello again\n",
    "second",
    base.commitOid,
  );
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [
          { ref: "refs/heads/main", oldOid: ZERO, newOid: base.commitOid },
          { ref: "refs/heads/feature", oldOid: ZERO, newOid: head.commitOid },
        ],
        [...base.objects, ...head.objects],
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  const opened = await call("POST", `/api/repos/${repo}/pulls`, {
    token: owner.token,
    body: { title: "A change", head: "feature", base: "main" },
  });
  expect(opened.status).toBe(201);
  const writer = await createUser();
  await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
    token: owner.token,
    body: { role: "write" },
  });
  return {
    owner,
    writer,
    name,
    repo,
    baseSha: base.commitOid,
    headSha: head.commitOid,
  };
}

describe("web UI forms", () => {
  it("hands a signed-in browser its CSRF token, and no one else", async () => {
    expect((await call("GET", "/api/session")).status).toBe(401);
    const user = await createUser();
    const browser = await signIn(user);
    expect(browser.csrf).toMatch(/^[0-9a-f]{64}$/);
    const again = await call("GET", "/api/session", {
      headers: { cookie: browser.cookie },
    });
    expect(again.headers.get("cache-control")).toBe("no-store");
    expect(again.headers.get("access-control-allow-origin")).toBeNull();
    // Another session has another token.
    expect((await signIn(user)).csrf).not.toBe(browser.csrf);
  });

  it("opens, comments on, closes and reopens an issue", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const opened = await post(browser, `/${repo}/issues`, {
      csrf: browser.csrf,
      title: "From the browser",
      body: "Line one\r\nLine two",
    });
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toBe(`/${repo}/issues/1`);
    const issue = await call("GET", `/api/repos/${repo}/issues/1`, {
      token: owner.token,
    });
    expect(await issue.json()).toMatchObject({
      title: "From the browser",
      body: "Line one\nLine two",
      author: owner.login,
    });

    const commented = await post(browser, `/${repo}/issues/1/comments`, {
      csrf: browser.csrf,
      body: "A comment",
    });
    expect(commented.status).toBe(303);
    expect(commented.headers.get("location")).toMatch(
      new RegExp(`^/${repo}/issues/1#comment-.+`),
    );

    const closed = await post(browser, `/${repo}/issues/1/state`, {
      csrf: browser.csrf,
      state: "closed",
      reason: "not_planned",
    });
    expect(closed.headers.get("location")).toBe(`/${repo}/issues/1`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/issues/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "closed", closeReason: "not_planned" });
    await post(browser, `/${repo}/issues/1/state`, {
      csrf: browser.csrf,
      state: "open",
    });
    expect(
      await (
        await call("GET", `/api/repos/${repo}/issues/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "open" });

    // The issue page shows the forms, with the token, to its user only.
    const page = await call("GET", `/${repo}/issues/1`, {
      headers: { cookie: browser.cookie },
    });
    const html = await page.text();
    expect(html).toContain(`action="/${repo}/issues/1/comments"`);
    expect(html).toContain(`value="${browser.csrf}"`);
    expect(html).toContain("A comment");
    expect(html).toContain("Close as completed");
    // The close buttons submit the comment box to the state route.
    expect(html).toContain(`formaction="/${repo}/issues/1/state"`);
    expect(html).toContain('form="new-comment"');

    // Closing beside a typed comment posts it first; an empty box adds
    // nothing.
    const before = (
      (await (
        await call("GET", `/api/repos/${repo}/issues/1/comments`, {
          token: owner.token,
        })
      ).json()) as { comments: unknown[] }
    ).comments.length;
    const both = await post(browser, `/${repo}/issues/1/state`, {
      csrf: browser.csrf,
      body: "Fixed in main",
      reason: "completed",
    });
    expect(both.headers.get("location")).toBe(`/${repo}/issues/1`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/issues/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "closed", closeReason: "completed" });
    await post(browser, `/${repo}/issues/1/state`, {
      csrf: browser.csrf,
      body: "  ",
      state: "open",
    });
    const comments = (
      (await (
        await call("GET", `/api/repos/${repo}/issues/1/comments`, {
          token: owner.token,
        })
      ).json()) as { comments: { body: string }[] }
    ).comments;
    expect(comments.length).toBe(before + 1);
    expect(comments.at(-1)?.body).toBe("Fixed in main");
  });

  it("refuses a form without the session's token, or from elsewhere", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const other = await signIn(owner);
    for (const csrf of ["", "0".repeat(64), other.csrf]) {
      const response = await post(browser, `/${repo}/issues`, {
        csrf,
        title: "Forged",
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(
        `/${repo}/issues?error=expired`,
      );
    }
    const crossSite = await post(
      browser,
      `/${repo}/issues`,
      { csrf: browser.csrf, title: "Forged" },
      "https://evil.test",
    );
    expect(crossSite.status).toBe(403);
    const listed = await call("GET", `/api/repos/${repo}/issues`, {
      token: owner.token,
    });
    expect(((await listed.json()) as { issues: unknown[] }).issues).toEqual([]);
  });

  it("sends a signed-out browser to sign in", async () => {
    const { repo } = await fixture();
    const response = await post(null, `/${repo}/issues/3/comments`, {
      csrf: "x",
      body: "hi",
    });
    expect(response.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent(`/${repo}/issues/3`)}`,
    );
  });

  it("applies the API's rules and reports them by code", async () => {
    const { owner, repo } = await fixture();
    // A stranger cannot see the private repository.
    const stranger = await signIn(await createUser());
    expect(
      (
        await post(stranger, `/${repo}/issues`, {
          csrf: stranger.csrf,
          title: "Hi",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues?error=missing`);
    // A session started with a read-scoped token cannot write.
    const created = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "read" },
    });
    const reader = await signIn({
      login: owner.login,
      token: ((await created.json()) as { token: string }).token,
    });
    expect(
      (
        await post(reader, `/${repo}/issues`, {
          csrf: reader.csrf,
          title: "Hi",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues?error=forbidden`);
    // Fields the API refuses.
    const browser = await signIn(owner);
    expect(
      (
        await post(browser, `/${repo}/issues`, {
          csrf: browser.csrf,
          title: "x".repeat(300),
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues?error=invalid`);
    // The page shows the code's message, and only known codes.
    const page = await call("GET", `/${repo}/issues?error=invalid`, {
      headers: { cookie: browser.cookie },
    });
    expect(await page.text()).toContain("That was not accepted");
  });

  it("leaves reserved paths, other methods and odd numbers alone", async () => {
    const response = await call("POST", "/api/whatever/issues", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: "",
    });
    expect(response.status).toBe(404);
    // A form pattern does not turn another method's 404 into a mismatch.
    expect((await call("DELETE", "/someone/repo/issues/1/state")).status).toBe(
      404,
    );
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    for (const number of ["1%0D%0Ax", "1%23x", "0", "abc"]) {
      const odd = await post(browser, `/${repo}/issues/${number}/comments`, {
        csrf: browser.csrf,
        body: "hi",
      });
      expect(odd.status).toBe(404);
    }
  });

  it("shows only the forms the API would accept", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    await call("POST", `/api/repos/${repo}/issues`, {
      token: owner.token,
      body: { title: "Owner's issue" },
    });
    // A reader of the public repository may comment, not close.
    const reader = await signIn(await createUser());
    const html = await (
      await call("GET", `/${repo}/issues/1`, {
        headers: { cookie: reader.cookie },
      })
    ).text();
    expect(html).toContain(`action="/${repo}/issues/1/comments"`);
    expect(html).not.toContain("Close as completed");
    // A read-scoped session sees no form at all.
    const created = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "read" },
    });
    const readOnly = await signIn({
      login: owner.login,
      token: ((await created.json()) as { token: string }).token,
    });
    const page = await (
      await call("GET", `/${repo}/issues/1`, {
        headers: { cookie: readOnly.cookie },
      })
    ).text();
    expect(page).not.toContain('class="write"');
  });

  it("reviews, discusses, closes, reopens and merges a pull request", async () => {
    const { owner, writer, repo, headSha } = await pullFixture();
    const author = await signIn(owner);
    const reviewer = await signIn(writer);
    const pull = `/${repo}/pulls/1`;

    // The author may not approve their own pull request; the writer may.
    expect(
      (
        await post(author, `${pull}/reviews`, {
          csrf: author.csrf,
          verdict: "approve",
        })
      ).headers.get("location"),
    ).toBe(`${pull}?error=forbidden`);
    // An approval names the commit the page showed: another is refused.
    expect(
      (
        await post(reviewer, `${pull}/reviews`, {
          csrf: reviewer.csrf,
          verdict: "approve",
          commit: "0".repeat(40),
        })
      ).headers.get("location"),
    ).toBe(`${pull}?error=conflict`);
    const approved = await post(reviewer, `${pull}/reviews`, {
      csrf: reviewer.csrf,
      verdict: "approve",
      commit: headSha,
      body: "Looks good",
    });
    expect(approved.headers.get("location")).toBe(pull);
    const reviews = (await (
      await call("GET", `/api/repos/${repo}/pulls/1/reviews`, {
        token: owner.token,
      })
    ).json()) as { reviews: { author: string; verdict: string }[] };
    expect(reviews.reviews).toMatchObject([
      { author: writer.login, verdict: "approve" },
    ]);

    // A thread, a reply from the browser, and resolving it.
    const thread = (await (
      await call("POST", `/api/repos/${repo}/pulls/1/threads`, {
        token: writer.token,
        body: { body: "Why this line?" },
      })
    ).json()) as { id: string };
    const replied = await post(
      author,
      `${pull}/threads/${thread.id}/comments`,
      { csrf: author.csrf, body: "Because\r\nof this" },
    );
    expect(replied.headers.get("location")).toBe(`${pull}#thread-${thread.id}`);
    const resolved = await post(
      author,
      `${pull}/threads/${thread.id}/resolve`,
      {
        csrf: author.csrf,
        resolved: "true",
      },
    );
    // Only true or false: anything else is refused, not a reopen.
    expect(
      (
        await post(author, `${pull}/threads/${thread.id}/resolve`, {
          csrf: author.csrf,
          resolved: "yes",
        })
      ).headers.get("location"),
    ).toBe(`${pull}?error=invalid`);
    expect(resolved.headers.get("location")).toBe(
      `${pull}#thread-${thread.id}`,
    );
    const threads = (await (
      await call("GET", `/api/repos/${repo}/pulls/1/threads?replies=true`, {
        token: owner.token,
      })
    ).json()) as {
      threads: { resolved: boolean; replies: { body: string }[] }[];
    };
    expect(threads.threads).toMatchObject([
      {
        resolved: true,
        replies: [{ body: "Because\nof this" }],
        repliesOmitted: 0,
      },
    ]);
    expect(
      (
        await call("GET", `/api/repos/${repo}/pulls/1/threads?replies=yes`, {
          token: owner.token,
        })
      ).status,
    ).toBe(422);

    // The page shows the review, the thread with its reply, and the forms.
    const html = await (
      await call("GET", pull, { headers: { cookie: reviewer.cookie } })
    ).text();
    expect(html).toContain("Looks good");
    expect(html).toContain(`id="thread-${thread.id}"`);
    expect(html).toContain("of this");
    expect(html).toContain(`action="${pull}/merge"`);
    expect(html).toContain(`value="${headSha}"`);
    expect(html).toContain("Request changes");

    // Close and reopen.
    await post(author, `${pull}/state`, { csrf: author.csrf, state: "closed" });
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "closed" });
    await post(author, `${pull}/state`, { csrf: author.csrf, state: "open" });

    // A merge names the head the page showed: another is refused.
    const stale = await post(reviewer, `${pull}/merge`, {
      csrf: reviewer.csrf,
      method: "merge",
      sha: "0".repeat(40),
    });
    expect(stale.headers.get("location")).toBe(`${pull}?error=cannot-merge`);
    const page = await call("GET", `${pull}?error=cannot-merge`, {
      headers: { cookie: reviewer.cookie },
    });
    expect(await page.text()).toContain("This cannot merge now");
    const merged = await post(reviewer, `${pull}/merge`, {
      csrf: reviewer.csrf,
      method: "squash",
      sha: headSha,
      deleteHeadBranch: "on",
    });
    expect(merged.headers.get("location")).toBe(pull);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "merged" });
    expect(
      (
        await call("GET", `/api/repos/${repo}/branches/feature`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });

  it("shows a pull request's forms only to who may use them", async () => {
    const { owner, repo } = await pullFixture();
    const author = await signIn(owner);
    const html = await (
      await call("GET", `/${repo}/pulls/1`, {
        headers: { cookie: author.cookie },
      })
    ).text();
    // The owner writes, and may merge or close, but not approve their own.
    expect(html).toContain(`action="/${repo}/pulls/1/merge"`);
    expect(html).toContain("Close pull request");
    expect(html).not.toContain("Request changes");
    // Signed out: no forms.
    const anonymous = await (await call("GET", `/${repo}/pulls/1`)).text();
    expect(anonymous).not.toContain('class="write"');
    // Odd thread ids are no route.
    expect(
      (
        await post(author, `/${repo}/pulls/1/threads/NOT-HEX/comments`, {
          csrf: author.csrf,
          body: "hi",
        })
      ).status,
    ).toBe(404);
  });

  it("shows a pull request's commits and changed files", async () => {
    const { owner, repo, headSha } = await pullFixture();
    const browser = await signIn(owner);
    const get = async (path: string) => {
      const response = await call("GET", path, {
        headers: { cookie: browser.cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const commits = await get(`/${repo}/pulls/1/commits`);
    expect(commits).toContain("second");
    expect(commits).toContain(headSha.slice(0, 7));
    expect(commits).toContain(`href="/${repo}/commit/${headSha}"`);
    // Names only: no author's email address.
    expect(commits).not.toContain("@example");
    expect(commits).toContain('aria-current="page">Commits</a>');
    expect(commits).toContain(" UTC</time>");
    const files = await get(`/${repo}/pulls/1/files`);
    expect(files).toContain("README.md");
    expect(files).toContain('<span class="code">-hello</span>');
    expect(files).toContain('<span class="code">+hello again</span>');
    expect(files).toContain("1 file(s) changed, +1 −1");
    // The conversation links to both.
    const conversation = await get(`/${repo}/pulls/1`);
    expect(conversation).toContain(`href="/${repo}/pulls/1/files"`);
    // Signed out, a private repository's changes stay hidden.
    const hidden = await (await call("GET", `/${repo}/pulls/1/files`)).text();
    expect(hidden).toContain("Sign in to see this pull request.");
    expect(hidden).not.toContain("hello again");
    // A pull request that does not exist is a 404.
    expect(
      (
        await call("GET", `/${repo}/pulls/9/commits`, {
          headers: { cookie: browser.cookie },
        })
      ).status,
    ).toBe(404);
  });

  it("starts a review thread on a line of the diff", async () => {
    const { owner, repo, headSha } = await pullFixture();
    const browser = await signIn(owner);
    const get = async (path: string) => {
      const response = await call("GET", path, {
        headers: { cookie: browser.cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    // Each line links to the form for it.
    const files = await get(`/${repo}/pulls/1/files`);
    expect(files).toContain(
      `href="/${repo}/pulls/1/files?path=README.md&amp;line=1&amp;side=new#line-new-1-README.md"`,
    );
    expect(files).toContain(
      `href="/${repo}/pulls/1/files?path=README.md&amp;line=1&amp;side=old#line-old-1-README.md"`,
    );
    const writing = await get(
      `/${repo}/pulls/1/files?path=README.md&line=1&side=new`,
    );
    expect(writing).toContain(`action="/${repo}/pulls/1/threads"`);
    expect(writing).toContain("Comment on line 1 (Markdown)");
    const comment = (fields: Record<string, string>) =>
      post(browser, `/${repo}/pulls/1/threads`, {
        csrf: browser.csrf,
        ...fields,
      });
    const posted = await comment({
      path: "README.md",
      line: "1",
      side: "new",
      body: "Say **more**.",
    });
    expect(posted.status).toBe(303);
    const location = posted.headers.get("location") ?? "";
    expect(location).toMatch(
      new RegExp(`^/${repo}/pulls/1/files#thread-[0-9a-z]+$`),
    );
    const thread = location.split("#")[1] ?? "";
    // The thread shows beneath its line, and in the conversation.
    const after = await get(`/${repo}/pulls/1/files`);
    expect(after).toContain(`id="${thread}"`);
    expect(after).toContain("<strong>more</strong>");
    expect(after).toContain(`href="/${repo}/pulls/1#${thread}"`);
    const conversation = await get(`/${repo}/pulls/1`);
    expect(conversation).toContain("on README.md:1");
    const threads = (await (
      await call("GET", `/api/repos/${repo}/pulls/1/threads`, {
        headers: { cookie: browser.cookie },
      })
    ).json()) as { threads: Array<{ commit: string; side: string }> };
    expect(threads.threads[0]).toMatchObject({ commit: headSha, side: "new" });
    // A removed line takes a thread on the old side.
    const removed = await comment({
      path: "README.md",
      line: "1",
      side: "old",
      body: "Why drop this?",
    });
    expect(removed.status).toBe(303);
    const both = await get(`/${repo}/pulls/1/files`);
    expect(both.indexOf("Why drop this?")).toBeGreaterThan(-1);
    expect(both.indexOf("Why drop this?")).toBeLessThan(
      both.indexOf("<strong>more</strong>"),
    );
    // A line past the end of the file is refused, back at that line
    // with its form open.
    const outside = await comment({
      path: "README.md",
      line: "99",
      side: "new",
      body: "nowhere",
    });
    expect(outside.status).toBe(303);
    expect(outside.headers.get("location")).toBe(
      `/${repo}/pulls/1/files?path=README.md&line=99&side=new&error=invalid`,
    );
    // Anything but a line number is refused, not a whole-file thread.
    const garbled = await comment({
      path: "README.md",
      line: "abc",
      side: "new",
      body: "where?",
    });
    expect(garbled.headers.get("location")).toBe(
      `/${repo}/pulls/1/files?error=invalid`,
    );
    // A form drawn from an older head is a conflict, not a thread on a
    // line that moved.
    const stale = await comment({
      path: "README.md",
      line: "1",
      side: "new",
      commit: "0".repeat(40),
      body: "late",
    });
    expect(stale.headers.get("location")).toBe(
      `/${repo}/pulls/1/files?path=README.md&line=1&side=new&error=conflict`,
    );
    const writingNow = await get(
      `/${repo}/pulls/1/files?path=README.md&line=1&side=new`,
    );
    expect(writingNow).toContain(`name="commit" value="${headSha}"`);
    const listed = (await (
      await call("GET", `/api/repos/${repo}/pulls/1/threads`, {
        headers: { cookie: browser.cookie },
      })
    ).json()) as { threads: unknown[] };
    expect(listed.threads).toHaveLength(2);
    // A closed pull request takes no new threads, so offers no form.
    expect(
      (
        await post(browser, `/${repo}/pulls/1/state`, {
          csrf: browser.csrf,
          state: "closed",
        })
      ).status,
    ).toBe(303);
    const closed = await get(
      `/${repo}/pulls/1/files?path=README.md&line=1&side=new`,
    );
    expect(closed).not.toContain(`action="/${repo}/pulls/1/threads"`);
    expect(closed).not.toContain("Select a line number");
    expect(closed).toContain("Why drop this?");
  });

  it("shows a repository's history, branches and tags", async () => {
    const { owner, repo, baseSha, headSha } = await pullFixture();
    const browser = await signIn(owner);
    const get = async (path: string) => {
      const response = await call("GET", path, {
        headers: { cookie: browser.cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    // The default branch: only its own commit.
    const main = await get(`/${repo}/commits`);
    expect(main).toContain(baseSha.slice(0, 7));
    expect(main).not.toContain(headSha.slice(0, 7));
    expect(main).not.toContain(">Older<");
    // Another ref, newest first, with a way back to the default branch.
    const feature = await get(`/${repo}/commits?ref=feature`);
    expect(feature.indexOf(headSha.slice(0, 7))).toBeGreaterThan(-1);
    expect(feature.indexOf(headSha.slice(0, 7))).toBeLessThan(
      feature.indexOf(baseSha.slice(0, 7)),
    );
    expect(feature).toContain(`href="/${repo}/commits">Default branch</a>`);
    expect(feature).not.toContain("@example");
    const branches = await get(`/${repo}/branches`);
    expect(branches).toContain(`href="/${repo}/tree?ref=feature"`);
    expect(branches).toContain(`href="/${repo}/commits?ref=main"`);
    expect(branches).toContain(">default</span>");
    expect(branches).toContain("No tags.");
    // The code view links to both.
    const code = await get(`/${repo}`);
    expect(code).toContain(`href="/${repo}/commits?ref=main"`);
    expect(code).toContain(`href="/${repo}/branches"`);
    // A long branch pages on from the last listed commit's parent.
    let parent = headSha;
    const objects = [];
    const chain: string[] = [];
    for (let i = 0; i < 31; i++) {
      const next = await simpleCommit("n.txt", `${i}\n`, `step ${i}`, parent);
      objects.push(...next.objects);
      chain.push(next.commitOid);
      parent = next.commitOid;
    }
    const pushed = await call(
      "POST",
      `/${owner.login}/${repo.split("/")[1]}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [
            { ref: "refs/heads/long", oldOid: ZERO, newOid: parent },
            // A tag and a branch of the same name, on other commits.
            { ref: "refs/tags/v1", oldOid: ZERO, newOid: baseSha },
            { ref: "refs/heads/v1", oldOid: ZERO, newOid: headSha },
          ],
          objects,
          "report-status",
        ),
      },
    );
    await pushed.arrayBuffer();
    expect(pushed.status).toBe(200);
    const long = await get(`/${repo}/commits?ref=long`);
    // Thirty shown: the newest down to step 1; step 0 is the next page.
    expect(long).toContain("step 30");
    expect(long).toContain("step 1<");
    expect(long).not.toContain("step 0<");
    expect(long).toContain(
      `href="/${repo}/commits?ref=${chain[0]}&amp;from=long">Older</a>`,
    );
    const next = await get(`/${repo}/commits?ref=${chain[0]}&from=long`);
    expect(next).toContain("step 0<");
    expect(next).toContain("second");
    // It still names where it started, and links back there.
    expect(next).toContain('History of <span class="badge">long</span>');
    expect(next).toContain(`href="/${repo}/commits?ref=long">Newest</a>`);
    // A tag links by its commit, not by a name a branch also has.
    const refs = await get(`/${repo}/branches`);
    expect(refs).toContain(`href="/${repo}/tree?ref=${baseSha}">v1</a>`);
    // An empty ref is the default branch.
    expect(await get(`/${repo}/commits?ref=`)).toContain(baseSha.slice(0, 7));
    // A ref with no history lists nothing.
    expect(await get(`/${repo}/commits?ref=nope`)).toContain("No commits.");
  });

  it("edits issues, comments and pull requests by who may", async () => {
    const { owner, writer, repo } = await pullFixture();
    const author = await signIn(owner);
    const other = await signIn(writer);
    const stranger = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${stranger.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const reader = await signIn(stranger);
    const get = async (browser: Browser, path: string) => {
      const response = await call("GET", path, {
        headers: { cookie: browser.cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    // An issue with a comment, both the owner's.
    // Issues and pull requests share numbers: the pull request is #1.
    const opened = await post(author, `/${repo}/issues`, {
      csrf: author.csrf,
      title: "Typo",
      body: "Old body",
    });
    expect(opened.headers.get("location")).toBe(`/${repo}/issues/2`);
    await post(author, `/${repo}/issues/2/comments`, {
      csrf: author.csrf,
      body: "First take",
    });
    const comments = (await (
      await call("GET", `/api/repos/${repo}/issues/2/comments`, {
        token: owner.token,
      })
    ).json()) as { comments: { id: string }[] };
    const id = comments.comments[0]!.id;
    // The single-comment read.
    const one = await call(
      "GET",
      `/api/repos/${repo}/issues/2/comments/${id}`,
      {
        token: stranger.token,
      },
    );
    expect(await one.json()).toMatchObject({ id, body: "First take" });
    expect(
      (
        await call(
          "GET",
          `/api/repos/${repo}/issues/2/comments/zzzzzzzzz00000000`,
          {
            token: stranger.token,
          },
        )
      ).status,
    ).toBe(404);
    const page = await get(author, `/${repo}/issues/2`);
    expect(page).toContain(`href="/${repo}/issues/2/edit"`);
    expect(page).toContain(`href="/${repo}/issues/2/comments/${id}/edit"`);
    // The edit page shows the saved text.
    const editing = await get(author, `/${repo}/issues/2/edit`);
    expect(editing).toContain('value="Typo"');
    expect(editing).toContain(">Old body</textarea>");
    expect(
      (
        await post(author, `/${repo}/issues/2/edit`, {
          csrf: author.csrf,
          title: "Typo fixed",
          body: "New\r\nbody",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/2`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/issues/2`, { token: owner.token })
      ).json(),
    ).toMatchObject({ title: "Typo fixed", body: "New\nbody" });
    // An empty title is refused, back to the edit page.
    expect(
      (
        await post(author, `/${repo}/issues/2/edit`, {
          csrf: author.csrf,
          title: "",
          body: "x",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/2/edit?error=invalid`);
    // The comment: its author edits; a writer may not.
    expect(
      (
        await post(author, `/${repo}/issues/2/comments/${id}/edit`, {
          csrf: author.csrf,
          body: "Second take",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/2#comment-${id}`);
    expect(
      (
        await post(other, `/${repo}/issues/2/comments/${id}/edit`, {
          csrf: other.csrf,
          body: "Hijack",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/2/comments/${id}/edit?error=forbidden`);
    expect(await get(other, `/${repo}/issues/2/comments/${id}/edit`)).toContain(
      "Only its author can edit this comment.",
    );
    expect(await get(other, `/${repo}/issues/2`)).not.toContain(
      `/comments/${id}/edit`,
    );
    // A writer edits someone else's issue; a reader does not see Edit.
    expect(await get(other, `/${repo}/issues/2`)).toContain(
      `href="/${repo}/issues/2/edit"`,
    );
    expect(await get(reader, `/${repo}/issues/2`)).not.toContain(
      `/issues/2/edit"`,
    );
    expect(await get(reader, `/${repo}/issues/2/edit`)).toContain(
      "Only its author or a writer can edit this issue.",
    );
    // The pull request.
    expect(await get(author, `/${repo}/pulls/1`)).toContain(
      `href="/${repo}/pulls/1/edit"`,
    );
    expect(
      (
        await post(other, `/${repo}/pulls/1/edit`, {
          csrf: other.csrf,
          title: "A better change",
          body: "Why",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/pulls/1`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ title: "A better change", body: "Why" });
    // A save built on text someone changed since is refused.
    const shownOf = (html: string) =>
      /name="shown" value="([0-9a-f]{16})"/.exec(html)?.[1] ?? "";
    const stale = shownOf(await get(author, `/${repo}/pulls/1/edit`));
    expect(stale).not.toBe("");
    await post(other, `/${repo}/pulls/1/edit`, {
      csrf: other.csrf,
      title: "Changed meanwhile",
      body: "Why",
      shown: shownOf(await get(other, `/${repo}/pulls/1/edit`)),
    });
    expect(
      (
        await post(author, `/${repo}/pulls/1/edit`, {
          csrf: author.csrf,
          title: "From a stale tab",
          body: "Why",
          shown: stale,
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/pulls/1/edit?error=conflict`);
    // Other activity is no conflict: a comment leaves the text alone.
    const fresh = shownOf(await get(author, `/${repo}/issues/2/edit`));
    await post(other, `/${repo}/issues/2/comments`, {
      csrf: other.csrf,
      body: "Meanwhile",
    });
    expect(
      (
        await post(author, `/${repo}/issues/2/edit`, {
          csrf: author.csrf,
          title: "Typo fixed",
          body: "Newer",
          shown: fresh,
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/2`);
    // A read-only token edits nothing, even its author's pull request.
    const readToken = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { label: "ro", scope: "read" },
      })
    ).json()) as { token: string };
    expect(
      (
        await call("PATCH", `/api/repos/${repo}/pulls/1`, {
          token: readToken.token,
          body: { title: "Read-only" },
        })
      ).status,
    ).toBe(403);
    // Signed out: asked to sign in.
    const signedOut = await (
      await call("GET", `/${repo}/issues/2/edit`)
    ).text();
    expect(signedOut).not.toContain('name="shown"');
    // A comment id the route does not take is no route.
    expect(
      (
        await post(author, `/${repo}/issues/2/comments/NOPE/edit`, {
          csrf: author.csrf,
          body: "x",
        })
      ).status,
    ).toBe(404);
  });

  it("creates and deletes branches from the branches page", async () => {
    const { owner, repo, baseSha } = await pullFixture();
    const browser = await signIn(owner);
    const page = `/${repo}/branches`;
    const location = async (path: string, fields: Record<string, string>) =>
      (
        await post(browser, path, { csrf: browser.csrf, ...fields })
      ).headers.get("location");
    const html = await (
      await call("GET", page, { headers: { cookie: browser.cookie } })
    ).text();
    expect(html).toContain(`action="/${repo}/branches"`);
    expect(html).toContain('aria-label="Delete feature"');
    // No delete button for the default branch.
    expect(html).not.toContain('aria-label="Delete main"');
    expect(
      await location(`/${repo}/branches`, { name: "topic/x", target: "main" }),
    ).toBe(`${page}?done=created`);
    const listed = (await (
      await call("GET", `/api/repos/${repo}/branches`, { token: owner.token })
    ).json()) as { branches: { name: string; oid: string }[] };
    expect(listed.branches.find((b) => b.name === "topic/x")?.oid).toBe(
      baseSha,
    );
    expect(
      await location(`/${repo}/branches`, { name: "topic/x", target: "main" }),
    ).toBe(`${page}?error=branch-exists`);
    expect(
      await location(`/${repo}/branches`, {
        name: "bad..name",
        target: "main",
      }),
    ).toBe(`${page}?error=invalid`);
    expect(
      await location(`/${repo}/branches/delete`, { name: "topic/x" }),
    ).toBe(`${page}?done=deleted`);
    expect(
      await location(`/${repo}/branches/delete`, { name: "topic/x" }),
    ).toBe(`${page}?done=deleted`);
    expect(await location(`/${repo}/branches/delete`, { name: "main" })).toBe(
      `${page}?error=ref-refused`,
    );
    // A name no branch could have is refused, not reported deleted.
    expect(
      await location(`/${repo}/branches/delete`, { name: "bad..name" }),
    ).toBe(`${page}?error=invalid`);
    expect(await location(`/${repo}/branches/delete`, { name: "" })).toBe(
      `${page}?error=invalid`,
    );
    // A reader sees no forms.
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const readerHtml = await (
      await call("GET", page, {
        headers: { cookie: (await signIn(reader)).cookie },
      })
    ).text();
    expect(readerHtml).not.toContain('class="write"');
    // Lacking write access is not blamed on a branch rule.
    const readerBrowser = await signIn(reader);
    expect(
      (
        await post(readerBrowser, `/${repo}/branches/delete`, {
          csrf: readerBrowser.csrf,
          name: "feature",
        })
      ).headers.get("location"),
    ).toBe(`${page}?error=forbidden`);
  });

  it("creates and deletes tags from the branches page", async () => {
    const { owner, repo, headSha } = await pullFixture();
    const browser = await signIn(owner);
    const page = `/${repo}/branches`;
    const location = async (path: string, fields: Record<string, string>) =>
      (
        await post(browser, path, { csrf: browser.csrf, ...fields })
      ).headers.get("location");
    const html = await (
      await call("GET", page, { headers: { cookie: browser.cookie } })
    ).text();
    expect(html).toContain(`action="/${repo}/tags"`);
    expect(
      await location(`/${repo}/tags`, { name: "v1.0", target: "feature" }),
    ).toBe(`${page}?done=tag-created`);
    const listed = (await (
      await call("GET", `/api/repos/${repo}/tags`, { token: owner.token })
    ).json()) as { tags: { name: string; target: string }[] };
    expect(listed.tags.find((t) => t.name === "v1.0")?.target).toBe(headSha);
    const after = await (
      await call("GET", `${page}?done=tag-created`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(after).toContain("Tag created.");
    expect(after).toContain('aria-label="Delete tag v1.0"');
    expect(
      await location(`/${repo}/tags`, { name: "v1.0", target: "main" }),
    ).toBe(`${page}?error=tag-exists`);
    expect(
      await location(`/${repo}/tags`, { name: "bad..tag", target: "main" }),
    ).toBe(`${page}?error=invalid`);
    expect(
      await location(`/${repo}/tags`, { name: "v2", target: "nowhere" }),
    ).toBe(`${page}?error=invalid`);
    // A tag rule keeps a protected tag.
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: { rules: [], tagRules: [{ pattern: "v1.0" }] },
        })
      ).status,
    ).toBe(200);
    // Its Delete is not offered, and a post anyway is refused.
    const kept = await (
      await call("GET", page, { headers: { cookie: browser.cookie } })
    ).text();
    expect(kept).toContain(">v1.0</a>");
    expect(kept).not.toContain('aria-label="Delete tag v1.0"');
    expect(kept).toContain('aria-label="Delete feature"');
    expect(await location(`/${repo}/tags/delete`, { name: "v1.0" })).toBe(
      `${page}?error=ref-refused`,
    );
    await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: { rules: [] },
    });
    expect(await location(`/${repo}/tags/delete`, { name: "v1.0" })).toBe(
      `${page}?done=tag-deleted`,
    );
    // Already gone is what was asked; a name no tag could have is not.
    expect(await location(`/${repo}/tags/delete`, { name: "v1.0" })).toBe(
      `${page}?done=tag-deleted`,
    );
    expect(await location(`/${repo}/tags/delete`, { name: "bad..tag" })).toBe(
      `${page}?error=invalid`,
    );
  });

  it("deletes a repository once its name is typed", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const settings = await (
      await call("GET", `/${repo}/settings`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(settings).toContain(`href="/${repo}/delete"`);
    const page = await (
      await call("GET", `/${repo}/delete`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain(`action="/${repo}/delete"`);
    expect(page).toContain(`Type ${repo} to confirm`);
    const remove = (confirm: string, who = browser) =>
      post(who, `/${repo}/delete`, { csrf: who.csrf, confirm });
    // The wrong name keeps it.
    const wrong = await remove("someone/else");
    expect(wrong.headers.get("location")).toBe(
      `/${repo}/delete?error=not-confirmed`,
    );
    expect(
      (await call("GET", `/api/repos/${repo}`, { token: owner.token })).status,
    ).toBe(200);
    // A writer may not, even typing the name.
    const writer = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const writerBrowser = await signIn(writer);
    // Refused for who they are, not asked to retype the name.
    expect((await remove("x", writerBrowser)).headers.get("location")).toBe(
      `/${repo}/delete?error=forbidden`,
    );
    const done = await remove(repo);
    expect(done.headers.get("location")).toBe("/?done=repo-deleted");
    expect(
      (await call("GET", `/api/repos/${repo}`, { token: owner.token })).status,
    ).toBe(404);
    const home = await (
      await call("GET", "/?done=repo-deleted", {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(home).toContain("Repository deleted.");
  });

  it("creates an organization and manages its members", async () => {
    const admin = await createUser();
    const browser = await signIn(admin);
    const org = `o${admin.login.slice(0, 20)}`;
    const settings = await (
      await call("GET", "/settings", { headers: { cookie: browser.cookie } })
    ).text();
    expect(settings).toContain('action="/settings/orgs"');
    const created = await post(browser, "/settings/orgs", {
      csrf: browser.csrf,
      name: org,
    });
    expect(created.headers.get("location")).toBe(
      `/settings/orgs/${org}?done=created`,
    );
    expect(
      (
        await post(browser, "/settings/orgs", { csrf: browser.csrf, name: org })
      ).headers.get("location"),
    ).toBe("/settings?error=org-exists");
    const page = async (who: Browser, path = `/settings/orgs/${org}`) => {
      const response = await call("GET", path, {
        headers: { cookie: who.cookie },
      });
      return { status: response.status, html: await response.text() };
    };
    const first = await page(browser, `/settings/orgs/${org}?done=created`);
    expect(first.html).toContain("Organization created.");
    expect(first.html).toContain(`<strong>${admin.login}</strong>`);
    expect(first.html).toContain(`action="/settings/orgs/${org}/members"`);
    // The owner page says it is an organization and links its members.
    const owner = await page(browser, `/${org}`);
    expect(owner.status).toBe(200);
    expect(owner.html).toContain(">Organization</p>");
    expect(owner.html).toContain(`href="/settings/orgs/${org}"`);
    // A user's own page is still a page, not a 404.
    const userPage = await page(browser, `/${admin.login}`);
    expect(userPage.status).toBe(200);
    expect(userPage.html).toContain(">User</p>");
    expect(owner.html).not.toContain(">User</p>");
    // The front page lists the viewer's repositories without a second
    // profile card under its greeting.
    const home = await page(browser, "/");
    expect(home.html).toContain("Welcome back, ");
    expect(home.html).toContain("Your repositories");
    expect(home.html).not.toContain("profile-card");
    // Add a member, then make them an admin.
    const other = await createUser();
    const add = (fields: Record<string, string>) =>
      post(browser, `/settings/orgs/${org}/members`, {
        csrf: browser.csrf,
        ...fields,
      });
    expect(
      (await add({ login: other.login, role: "member" })).headers.get(
        "location",
      ),
    ).toBe(`/settings/orgs/${org}?done=members`);
    expect(
      (await add({ login: "nobody-here", role: "member" })).headers.get(
        "location",
      ),
    ).toBe(`/settings/orgs/${org}?error=missing`);
    // Adding someone who already belongs is refused, not a role change.
    expect(
      (await add({ login: admin.login, role: "member", add: "1" })).headers.get(
        "location",
      ),
    ).toBe(`/settings/orgs/${org}?error=member-exists`);
    // A member sees the list but no forms.
    const otherBrowser = await signIn(other);
    const asMember = await page(otherBrowser);
    expect(asMember.html).toContain(`<strong>${admin.login}</strong>`);
    expect(asMember.html).not.toContain('class="write"');
    // The last admin cannot step down.
    expect(
      (await add({ login: admin.login, role: "member" })).headers.get(
        "location",
      ),
    ).toBe(`/settings/orgs/${org}?error=last-admin`);
    expect(
      (
        await post(
          browser,
          `/settings/orgs/${org}/members/${admin.login}/remove`,
          { csrf: browser.csrf },
        )
      ).headers.get("location"),
    ).toBe(`/settings/orgs/${org}?error=last-admin`);
    // A member may not manage.
    expect(
      (
        await post(otherBrowser, `/settings/orgs/${org}/members`, {
          csrf: otherBrowser.csrf,
          login: other.login,
          role: "admin",
        })
      ).headers.get("location"),
    ).toBe(`/settings/orgs/${org}?error=forbidden`);
    await add({ login: other.login, role: "admin" });
    // A repository for the organization, its name as typed.
    expect(
      (
        await post(browser, "/new", {
          csrf: browser.csrf,
          owner: ` ${org.toUpperCase()} `,
          name: "shared",
          visibility: "private",
        })
      ).headers.get("location"),
    ).toBe(`/${org}/shared`);
    // Leaving lands on the home page.
    expect(
      (
        await post(
          browser,
          `/settings/orgs/${org}/members/${admin.login}/remove`,
          { csrf: browser.csrf },
        )
      ).headers.get("location"),
    ).toBe("/");
    // Outsiders see no members.
    expect((await page(browser)).status).toBe(404);
    // A missing organization is a 404, signed out too.
    expect((await call("GET", "/settings/orgs/no-such-org")).status).toBe(404);
    // An organization name no route takes is no route.
    expect(
      (
        await post(browser, `/settings/orgs/NOPE!/members`, {
          csrf: browser.csrf,
        })
      ).status,
    ).toBe(404);
  });

  it("creates teams, manages their members and grants them a repository", async () => {
    const admin = await createUser();
    const member = await createUser();
    const browser = await signIn(admin);
    const org = `t${admin.login.slice(0, 20)}`;
    await post(browser, "/settings/orgs", { csrf: browser.csrf, name: org });
    await post(browser, `/settings/orgs/${org}/members`, {
      csrf: browser.csrf,
      login: member.login,
      role: "member",
      add: "1",
    });
    await post(browser, "/new", {
      csrf: browser.csrf,
      owner: org,
      name: "app",
      visibility: "private",
    });
    const page = async (who: Browser, path: string) => {
      const response = await call("GET", path, {
        headers: { cookie: who.cookie },
      });
      return { status: response.status, html: await response.text() };
    };
    const orgPage = await page(browser, `/settings/orgs/${org}`);
    expect(orgPage.html).toContain("No teams yet.");
    expect(orgPage.html).toContain(`action="/settings/orgs/${org}/teams"`);

    const created = await post(browser, `/settings/orgs/${org}/teams`, {
      csrf: browser.csrf,
      name: "Platform Core",
      description: "Runs the platform",
    });
    const team = `/settings/orgs/${org}/teams/platform-core`;
    expect(created.headers.get("location")).toBe(`${team}?done=created`);
    expect(
      (
        await post(browser, `/settings/orgs/${org}/teams`, {
          csrf: browser.csrf,
          name: "platform core",
        })
      ).headers.get("location"),
    ).toBe(`/settings/orgs/${org}?error=team-exists`);
    // A name too long is invalid, not a limit on teams.
    expect(
      (
        await post(browser, `/settings/orgs/${org}/teams`, {
          csrf: browser.csrf,
          name: "x".repeat(81),
        })
      ).headers.get("location"),
    ).toBe(`/settings/orgs/${org}?error=invalid`);
    const listed = await page(browser, `/settings/orgs/${org}`);
    expect(listed.html).toContain(`href="${team}"`);
    expect(listed.html).toContain(`@${org}/platform-core`);

    const add = (login: string) =>
      post(browser, `${team}/members`, { csrf: browser.csrf, login });
    expect(
      (await add(`@${member.login.toUpperCase()}`)).headers.get("location"),
    ).toBe(`${team}?done=members`);
    const outsider = await createUser();
    expect((await add(outsider.login)).headers.get("location")).toBe(
      `${team}?error=not-org-member`,
    );
    const shown = await page(browser, `${team}?done=created`);
    expect(shown.html).toContain("Team created.");
    expect(shown.html).toContain(`<strong>${member.login}</strong>`);
    expect(shown.html).toContain(`action="${team}/delete"`);
    // A member sees the team, without its forms.
    const memberBrowser = await signIn(member);
    const asMember = await page(memberBrowser, team);
    expect(asMember.html).toContain(`<strong>${member.login}</strong>`);
    expect(asMember.html).not.toContain('class="write"');
    // Outsiders see nothing.
    expect((await page(await signIn(outsider), team)).status).toBe(404);

    expect(
      (
        await post(browser, team, {
          csrf: browser.csrf,
          name: "Platform",
          description: "",
        })
      ).headers.get("location"),
    ).toBe(`${team}?done=updated`);
    expect((await page(browser, team)).html).toContain(
      `<a href="/settings/orgs/${org}">${org}</a> · Platform`,
    );

    // The repository's settings grant the team a role.
    const settings = `/${org}/app/settings`;
    const before = await page(browser, settings);
    expect(before.html).toContain(">Teams</h2>");
    expect(before.html).toContain(
      '<option value="platform-core">Platform</option>',
    );
    expect(
      (
        await post(browser, `/${org}/app/teams`, {
          csrf: browser.csrf,
          team: "platform-core",
          role: "read",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=teams`);
    expect(
      await (
        await call("GET", `/api/repos/${org}/app`, { token: member.token })
      ).json(),
    ).toMatchObject({ yourRole: "read" });
    const after = await page(browser, `${settings}?done=teams`);
    expect(after.html).toContain("Team access updated.");
    expect(after.html).toContain(
      `action="/${org}/app/teams/platform-core/remove"`,
    );
    expect(
      (
        await post(browser, `/${org}/app/teams/platform-core/remove`, {
          csrf: browser.csrf,
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=teams`);

    expect(
      (
        await post(browser, `${team}/members/${member.login}/remove`, {
          csrf: browser.csrf,
        })
      ).headers.get("location"),
    ).toBe(`${team}?done=members`);
    expect(
      (
        await post(browser, `${team}/delete`, { csrf: browser.csrf })
      ).headers.get("location"),
    ).toBe(`/settings/orgs/${org}?done=team-deleted`);
    expect(
      (await page(browser, `/settings/orgs/${org}?done=team-deleted`)).html,
    ).toContain("Team deleted.");
    // A slug no team could have is no route.
    expect(
      (
        await post(browser, `/settings/orgs/${org}/teams/-x-/delete`, {
          csrf: browser.csrf,
        })
      ).status,
    ).toBe(404);
    // A user's repository has no teams section.
    const own = await createRepo(admin);
    expect(
      (await page(browser, `/${admin.login}/${own}/settings`)).html,
    ).not.toContain(">Teams</h2>");
  });

  it("dismisses a review from the pull request page", async () => {
    const { owner, writer, repo, headSha } = await pullFixture();
    const admin = await signIn(owner);
    const reviewer = await signIn(writer);
    const pull = `/${repo}/pulls/1`;
    await post(reviewer, `${pull}/reviews`, {
      csrf: reviewer.csrf,
      verdict: "request_changes",
      commit: headSha,
      body: "Not like this",
    });
    await post(reviewer, `${pull}/reviews`, {
      csrf: reviewer.csrf,
      verdict: "comment",
      body: "Just a note",
    });
    const { reviews } = (await (
      await call("GET", `/api/repos/${repo}/pulls/1/reviews`, {
        token: owner.token,
      })
    ).json()) as { reviews: { id: string; verdict: string }[] };
    const blocking = reviews.find((r) => r.verdict === "request_changes")!;
    const note = reviews.find((r) => r.verdict === "comment")!;
    const page = async (who: Browser) =>
      (await call("GET", pull, { headers: { cookie: who.cookie } })).text();
    // Only the admin is offered it, and only for a verdict that counts.
    const adminView = await page(admin);
    expect(adminView).toContain(
      `action="${pull}/reviews/${blocking.id}/dismiss"`,
    );
    expect(adminView).not.toContain(`${note.id}/dismiss`);
    expect(await page(reviewer)).not.toContain("/dismiss");
    // A writer posting anyway is refused.
    expect(
      (
        await post(reviewer, `${pull}/reviews/${blocking.id}/dismiss`, {
          csrf: reviewer.csrf,
          reason: "mine",
        })
      ).headers.get("location"),
    ).toBe(`${pull}?error=forbidden`);
    const dismissed = await post(
      admin,
      `${pull}/reviews/${blocking.id}/dismiss`,
      { csrf: admin.csrf, reason: "Addressed in chat" },
    );
    expect(dismissed.headers.get("location")).toBe(
      `${pull}#review-${blocking.id}`,
    );
    const after = await page(admin);
    expect(after).toContain(">dismissed</span>");
    expect(after).toContain(`Dismissed by ${owner.login} on`);
    expect(after).toContain(": Addressed in chat");
    expect(after).not.toContain(`${blocking.id}/dismiss`);
    // Dismissed already is what was asked.
    expect(
      (
        await post(admin, `${pull}/reviews/${blocking.id}/dismiss`, {
          csrf: admin.csrf,
          reason: "again",
        })
      ).headers.get("location"),
    ).toBe(`${pull}#review-${blocking.id}`);
    // A review its author has since replaced is not offered.
    await post(reviewer, `${pull}/reviews`, {
      csrf: reviewer.csrf,
      verdict: "approve",
      commit: headSha,
    });
    await post(reviewer, `${pull}/reviews`, {
      csrf: reviewer.csrf,
      verdict: "request_changes",
      commit: headSha,
      body: "Changed my mind",
    });
    const replaced = await page(admin);
    expect(replaced.match(/\/dismiss"/g)).toHaveLength(1);
    // A closed pull request offers none.
    await post(admin, `${pull}/state`, { csrf: admin.csrf, state: "closed" });
    expect(await page(admin)).not.toContain('/dismiss"');
    // A review id the route does not take is no route.
    expect(
      (
        await post(admin, `${pull}/reviews/NOPE/dismiss`, {
          csrf: admin.csrf,
          reason: "x",
        })
      ).status,
    ).toBe(404);
  });

  it("edits and deletes labels from the labels page", async () => {
    const { owner, writer, repo } = await fixture().then(async (f) => {
      const writer = await createUser();
      await call("PUT", `/api/repos/${f.repo}/collaborators/${writer.login}`, {
        token: f.owner.token,
        body: { role: "write" },
      });
      return { ...f, writer };
    });
    await call("POST", `/api/repos/${repo}/labels`, {
      token: owner.token,
      body: { name: "needs review", color: "d73a4a", description: "old" },
    });
    const browser = await signIn(writer);
    const page = `/${repo}/labels`;
    const html = await (
      await call("GET", page, { headers: { cookie: browser.cookie } })
    ).text();
    expect(html).toContain(">needs review</span>");
    expect(html).toContain(`action="/${repo}/labels/edit"`);
    const issues = await (
      await call("GET", `/${repo}/issues`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(issues).toContain(`href="/${repo}/labels"`);
    const location = async (path: string, fields: Record<string, string>) =>
      (
        await post(browser, path, { csrf: browser.csrf, ...fields })
      ).headers.get("location");
    expect(
      await location(`/${repo}/labels/edit`, {
        name: "needs review",
        shownColor: "#d73a4a",
        shownDescription: "old",
        color: "#00ff00",
        description: "new",
      }),
    ).toBe(`${page}?done=saved`);
    const { labels } = (await (
      await call("GET", `/api/repos/${repo}/labels`, { token: owner.token })
    ).json()) as {
      labels: { name: string; color: string; description: string }[];
    };
    expect(labels).toMatchObject([
      { name: "needs review", color: "00ff00", description: "new" },
    ]);
    // Another writer's change stands: only what this form changed goes.
    await call("PATCH", `/api/repos/${repo}/labels/needs%20review`, {
      token: owner.token,
      body: { color: "0000ff" },
    });
    await location(`/${repo}/labels/edit`, {
      name: "needs review",
      shownColor: "#00ff00",
      shownDescription: "new",
      color: "#00ff00",
      description: "newer",
    });
    const after = (await (
      await call("GET", `/api/repos/${repo}/labels`, { token: owner.token })
    ).json()) as { labels: { color: string; description: string }[] };
    expect(after.labels[0]).toMatchObject({
      color: "0000ff",
      description: "newer",
    });
    expect(
      await location(`/${repo}/labels/edit`, {
        name: "needs review",
        shownColor: "#0000ff",
        color: "green",
        description: "",
      }),
    ).toBe(`${page}?error=invalid`);
    expect(
      await location(`/${repo}/labels/edit`, {
        name: "nope",
        color: "#000000",
        description: "",
      }),
    ).toBe(`${page}?error=missing`);
    expect(
      await location(`/${repo}/labels/delete`, { name: "needs review" }),
    ).toBe(`${page}?done=deleted`);
    expect(
      await location(`/${repo}/labels/delete`, { name: "needs review" }),
    ).toBe(`${page}?done=deleted`);
    expect(await location(`/${repo}/labels/delete`, { name: "" })).toBe(
      `${page}?error=invalid`,
    );
    // A reader sees labels but no forms.
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    await call("POST", `/api/repos/${repo}/labels`, {
      token: owner.token,
      body: { name: "bug", color: "d73a4a" },
    });
    const readerHtml = await (
      await call("GET", page, {
        headers: { cookie: (await signIn(reader)).cookie },
      })
    ).text();
    expect(readerHtml).toContain(">bug</span>");
    expect(readerHtml).not.toContain('class="write"');
  });

  it("shows a pull request's checks and a check's page", async () => {
    const { owner, writer, repo, headSha } = await pullFixture();
    const author = await signIn(owner);
    const lint = `${writer.login}/lint`;
    const scan = `${writer.login}/scan`;
    await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredChecks: [lint, scan] }] },
    });
    const posted = await call(
      "PUT",
      `/api/repos/${repo}/commits/${headSha}/checks/lint`,
      {
        token: writer.token,
        body: {
          conclusion: "failure",
          title: "2 problems",
          summary: "Found **bad** code",
          detailsUrl: "https://ci.example/run/1",
          annotations: [
            {
              path: "README.md",
              line: 1,
              level: "failure",
              message: "Avoid <greetings>",
            },
          ],
        },
      },
    );
    expect(posted.status).toBeLessThan(300);
    const page = await (
      await call("GET", `/${repo}/pulls/1`, {
        headers: { cookie: author.cookie },
      })
    ).text();
    const detail = `/${repo}/commits/${headSha}/checks/${lint}`;
    expect(page).toContain(`<h3>Checks</h3>`);
    expect(page).toContain(`check-failure">failure</span>`);
    expect(page).toContain(`href="${detail}">${lint}</a>`);
    expect(page).toContain(" · required");
    expect(page).toContain(`<code>${scan}</code>`);
    expect(page).toContain("required, not posted yet");
    const check = await call("GET", detail, {
      headers: { cookie: author.cookie },
    });
    expect(check.status).toBe(200);
    const html = await check.text();
    expect(html).toContain("<h3>2 problems</h3>");
    expect(html).toMatch(/<strong[^>]*>bad<\/strong>/);
    expect(html).toContain('href="https://ci.example/run/1"');
    expect(html).toContain("Avoid &lt;greetings&gt;");
    expect(html).toContain(`<code>README.md:1</code>`);
    // Once its poster cannot write, a required check no longer counts.
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const demoted = await (
      await call("GET", `/${repo}/pulls/1`, {
        headers: { cookie: author.cookie },
      })
    ).text();
    expect(demoted).toContain("required, but does not count");
    // A closed pull request still lists its head's checks.
    await call("PATCH", `/api/repos/${repo}/pulls/1`, {
      token: owner.token,
      body: { state: "closed" },
    });
    const closed = await (
      await call("GET", `/${repo}/pulls/1`, {
        headers: { cookie: author.cookie },
      })
    ).text();
    expect(closed).toContain(`href="${detail}">${lint}</a>`);
    expect(closed).not.toContain("required");
    // A check that was never posted is a 404 page.
    expect(
      (
        await call("GET", `/${repo}/commits/${headSha}/checks/${scan}`, {
          headers: { cookie: author.cookie },
        })
      ).status,
    ).toBe(404);
  });

  it("edits a review thread's comment and replies, their authors only", async () => {
    const { owner, writer, repo } = await pullFixture();
    const author = await signIn(writer);
    const other = await signIn(owner);
    const pull = `/${repo}/pulls/1`;
    const get = async (browser: Browser, path: string) =>
      (await call("GET", path, { headers: { cookie: browser.cookie } })).text();
    const { id } = (await (
      await call("POST", `/api/repos/${repo}/pulls/1/threads`, {
        token: writer.token,
        body: { body: "Frist note" },
      })
    ).json()) as { id: string };
    const reply = (await (
      await call("POST", `/api/repos/${repo}/pulls/1/threads/${id}/comments`, {
        token: writer.token,
        body: { body: "Also tihs" },
      })
    ).json()) as { id: string };
    const threadEdit = `${pull}/threads/${id}/edit`;
    const replyEdit = `${pull}/threads/${id}/comments/${reply.id}/edit`;
    const page = await get(author, pull);
    expect(page).toContain(`href="${threadEdit}"`);
    expect(page).toContain(`href="${replyEdit}"`);
    expect(await get(other, pull)).not.toContain(`href="${threadEdit}"`);
    // The edit pages show the saved text and what it was filled with.
    const editing = await get(author, threadEdit);
    expect(editing).toContain(">Frist note</textarea>");
    const shown = /name="shown" value="([0-9a-f]{16})"/.exec(editing)?.[1];
    expect(shown).toBeDefined();
    expect(await get(author, replyEdit)).toContain(">Also tihs</textarea>");
    // Cancel goes back to the thread.
    expect(editing).toContain(`href="${pull}#thread-${id}">Cancel</a>`);
    // The reply's own read.
    const one = await call(
      "GET",
      `/api/repos/${repo}/pulls/1/threads/${id}/comments/${reply.id}`,
      { token: owner.token },
    );
    expect(await one.json()).toMatchObject({
      id: reply.id,
      body: "Also tihs",
    });
    expect(
      (
        await call(
          "GET",
          `/api/repos/${repo}/pulls/1/threads/${id}/comments/000000000000`,
          { token: owner.token },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(author, threadEdit, {
          csrf: author.csrf,
          body: "First note",
          shown: shown ?? "",
        })
      ).headers.get("location"),
    ).toBe(`${pull}#thread-${id}`);
    // A second save from the same page would overwrite the first.
    expect(
      (
        await post(author, threadEdit, {
          csrf: author.csrf,
          body: "Stale",
          shown: shown ?? "",
        })
      ).headers.get("location"),
    ).toBe(`${threadEdit}?error=conflict`);
    expect(
      (
        await post(author, replyEdit, { csrf: author.csrf, body: "Also this" })
      ).headers.get("location"),
    ).toBe(`${pull}#thread-${id}`);
    const after = await get(author, pull);
    expect(after).toContain("First note");
    expect(after).toContain("Also this");
    // Someone else, even the repository's owner, may not.
    expect(
      (
        await post(other, replyEdit, { csrf: other.csrf, body: "Hijack" })
      ).headers.get("location"),
    ).toBe(`${replyEdit}?error=forbidden`);
    expect(await get(other, replyEdit)).toContain(
      "Only its author can edit this comment.",
    );
    // A reply that is not in the thread is missing.
    expect(
      (
        await post(author, `${pull}/threads/${id}/comments/000000000000/edit`, {
          csrf: author.csrf,
          body: "x",
        })
      ).headers.get("location"),
    ).toContain("error=missing");
  });

  it("shows a commit with its diff, parents and checks", async () => {
    const { owner, writer, repo, baseSha, headSha } = await pullFixture();
    const author = await signIn(owner);
    const read = async (sha: string) =>
      call("GET", `/api/repos/${repo}/commits/${sha}`, { token: owner.token });
    const head = (await (await read(headSha)).json()) as {
      commit: {
        hash: string;
        parents: string[];
        message: string;
        treeHash: string;
      };
      files: { path: string; status: string; patch?: string }[];
      truncated: boolean;
    };
    expect(head.commit.hash).toBe(headSha);
    expect(head.commit.parents).toEqual([baseSha]);
    expect(head.files).toHaveLength(1);
    expect(head.files[0]).toMatchObject({ path: "README.md" });
    expect(head.files[0]?.patch).toContain("+hello again");
    // A root commit's files are all added.
    const root = (await (await read(baseSha)).json()) as {
      files: { status: string }[];
    };
    expect(root.files.map((file) => file.status)).toEqual(["added"]);
    expect((await read("not-a-sha")).status).toBe(404);
    expect((await read("1".repeat(40))).status).toBe(404);
    // A tree's id is no commit.
    expect((await read(head.commit.treeHash)).status).toBe(404);
    await call("PUT", `/api/repos/${repo}/commits/${headSha}/checks/lint`, {
      token: writer.token,
      body: { conclusion: "success" },
    });
    const page = await call("GET", `/${repo}/commit/${headSha}`, {
      headers: { cookie: author.cookie },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<h2>second</h2>");
    expect(html).toContain(`href="/${repo}/commit/${baseSha}"`);
    expect(html).toContain("+hello again");
    expect(html).toContain(`>${writer.login}/lint</a>`);
    expect(html).toContain(
      `href="/${repo}/tree?ref=${headSha}">Browse files</a>`,
    );
    // History links to it.
    const history = await (
      await call("GET", `/${repo}/commits?ref=feature`, {
        headers: { cookie: author.cookie },
      })
    ).text();
    expect(history).toContain(`href="/${repo}/commit/${headSha}"`);
    expect(
      (
        await call("GET", `/${repo}/commit/${"1".repeat(40)}`, {
          headers: { cookie: author.cookie },
        })
      ).status,
    ).toBe(404);
  });

  it("edits and creates files on a branch from the API and the web", async () => {
    const { owner, writer, repo } = await pullFixture();
    const api = `/api/repos/${repo}/contents`;
    const blob = async (path: string, ref = "feature") =>
      (await (
        await call(
          "GET",
          `/api/repos/${repo}/blob?ref=${ref}&path=${encodeURIComponent(path)}`,
          { token: owner.token },
        )
      ).json()) as { oid: string; text?: string; commit: string };
    const before = await blob("README.md");
    // An edit names the version it changed.
    const updated = await call("PUT", `${api}/README.md`, {
      token: writer.token,
      body: { branch: "feature", content: "edited\n", sha: before.oid },
    });
    expect(updated.status).toBe(200);
    const done = (await updated.json()) as { commit: string; sha: string };
    const after = await blob("README.md");
    expect(after.text).toBe("edited\n");
    expect(after.commit).toBe(done.commit);
    // The same stale version is refused, and so is no version at all.
    for (const sha of [before.oid, undefined])
      expect(
        (
          await call("PUT", `${api}/README.md`, {
            token: writer.token,
            body: {
              branch: "feature",
              content: "again\n",
              ...(sha === undefined ? {} : { sha }),
            },
          })
        ).status,
      ).toBe(409);
    // A new file, in a new directory.
    const created = await call("PUT", `${api}/docs/notes.md`, {
      token: writer.token,
      body: { branch: "feature", content: "# Notes\n", message: "Add notes" },
    });
    expect(created.status).toBe(201);
    expect((await blob("docs/notes.md")).text).toBe("# Notes\n");
    const history = (await (
      await call("GET", `/api/repos/${repo}/commits?ref=feature`, {
        token: owner.token,
      })
    ).json()) as { commits: { message: string }[] };
    expect(history.commits[0]?.message.trim()).toBe("Add notes");
    // Nothing changed, a path into git's own directory, a missing branch.
    expect(
      (
        await call("PUT", `${api}/docs/notes.md`, {
          token: writer.token,
          body: {
            branch: "feature",
            content: "# Notes\n",
            sha: (await blob("docs/notes.md")).oid,
          },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PUT", `${api}/.git/config`, {
          token: writer.token,
          body: { branch: "feature", content: "x" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PUT", `${api}/x.txt`, {
          token: writer.token,
          body: { branch: "nope", content: "x" },
        })
      ).status,
    ).toBe(404);
    // Git's own directory under the names git refuses to check out.
    for (const path of ["GIT~1/hooks/x", ".git./config", ".Git /x"])
      expect(
        (
          await call(
            "PUT",
            `${api}/${encodeURIComponent(path).replace(/%2F/g, "/")}`,
            {
              token: writer.token,
              body: { branch: "feature", content: "x" },
            },
          )
        ).status,
      ).toBe(422);
    // Files up to a megabyte, not the API's usual body limit.
    const large = "x".repeat(200 * 1024) + "\n";
    expect(
      (
        await call("PUT", `${api}/large.txt`, {
          token: writer.token,
          body: { branch: "feature", content: large },
        })
      ).status,
    ).toBe(201);
    // A file where a directory would go.
    expect(
      (
        await call("PUT", `${api}/README.md/inner.txt`, {
          token: writer.token,
          body: { branch: "feature", content: "x" },
        })
      ).status,
    ).toBe(422);
    // Branch rules apply as to any push.
    await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    expect(
      (
        await call("PUT", `${api}/new.txt`, {
          token: writer.token,
          body: { branch: "main", content: "x" },
        })
      ).status,
    ).toBe(403);

    // The web editor: an Edit link for writers, the form, the commit.
    const browser = await signIn(writer);
    const page = async (path: string) =>
      (await call("GET", path, { headers: { cookie: browser.cookie } })).text();
    const blobPage = await page(`/${repo}/blob?ref=feature&path=README.md`);
    expect(blobPage).toContain(
      `href="/${repo}/edit?ref=feature&amp;path=README.md">Edit</a>`,
    );
    const editor = await page(`/${repo}/edit?ref=feature&path=README.md`);
    expect(editor).toContain("Commit to feature");
    const current = await blob("README.md");
    expect(editor).toContain(`name="sha" value="${current.oid}"`);
    expect(
      (
        await post(browser, `/${repo}/files`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "README.md",
          sha: current.oid,
          content: "from the web\r\nline two\r\n",
          message: "",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/blob?ref=feature&path=README.md`);
    // Line breaks as the browser sent them become LF.
    expect((await blob("README.md")).text).toBe("from the web\nline two\n");
    // A stale form comes back to the editor.
    expect(
      (
        await post(browser, `/${repo}/files`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "README.md",
          sha: current.oid,
          content: "late",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/edit?ref=feature&path=README.md&error=conflict`);
    // A large file saves from the form too.
    const largeBlob = await blob("large.txt");
    expect(
      (
        await post(browser, `/${repo}/files`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "large.txt",
          sha: largeBlob.oid,
          content: "y".repeat(300 * 1024),
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/blob?ref=feature&path=large.txt`);
    // Only branches: a tag's file has no Edit link, nor its tree New file.
    await call("PUT", `/api/repos/${repo}/tags/v1`, {
      token: owner.token,
      body: { target: "feature" },
    });
    expect(await page(`/${repo}/blob?ref=v1&path=README.md`)).not.toContain(
      ">Edit</a>",
    );
    expect(await page(`/${repo}/tree?ref=v1`)).not.toContain(">New file</a>");
    expect(await page(`/${repo}/edit?ref=v1&path=README.md`)).toContain(
      "Files can be edited only on a branch.",
    );
    // An editor without a file says so.
    expect(await page(`/${repo}/edit?ref=feature`)).toContain("No file named.");
    // Mixed line endings cannot be kept, so such a file is not edited.
    await call("PUT", `${api}/mixed.txt`, {
      token: writer.token,
      body: { branch: "feature", content: "a\r\nb\n" },
    });
    expect(await page(`/${repo}/edit?ref=feature&path=mixed.txt`)).toContain(
      "mixes line endings",
    );
    expect(
      await page(`/${repo}/blob?ref=feature&path=mixed.txt`),
    ).not.toContain(">Edit</a>");
    // A new file from the tree's New file link.
    const tree = await page(`/${repo}/tree?ref=feature&path=docs`);
    expect(tree).toContain(
      `href="/${repo}/new?ref=feature&amp;dir=docs">New file</a>`,
    );
    expect(await page(`/${repo}/new?ref=feature&dir=docs`)).toContain(
      'value="docs/"',
    );
    expect(
      (
        await post(browser, `/${repo}/files`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "docs/more.md",
          content: "more",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/blob?ref=feature&path=docs%2Fmore.md`);
    // A reader gets neither link.
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const readerBrowser = await signIn(reader);
    const readerBlob = await (
      await call("GET", `/${repo}/blob?ref=feature&path=README.md`, {
        headers: { cookie: readerBrowser.cookie },
      })
    ).text();
    expect(readerBlob).not.toContain(">Edit</a>");
  });

  it("deletes files on a branch from the API and the web", async () => {
    const { owner, writer, repo } = await pullFixture();
    const api = `/api/repos/${repo}/contents`;
    const blob = async (path: string) =>
      call(
        "GET",
        `/api/repos/${repo}/blob?ref=feature&path=${encodeURIComponent(path)}`,
        { token: owner.token },
      );
    const oid = async (path: string) =>
      ((await (await blob(path)).json()) as { oid: string }).oid;
    for (const path of ["docs/a.md", "docs/b.md"])
      await call("PUT", `${api}/${path}`, {
        token: writer.token,
        body: { branch: "feature", content: path },
      });
    const remove = (path: string, body: Record<string, unknown>) =>
      call("DELETE", `${api}/${path}`, {
        token: writer.token,
        body: { branch: "feature", ...body },
      });
    // The version deleted must be named, and be the current one.
    expect((await remove("docs/a.md", {})).status).toBe(422);
    expect(
      (await remove("docs/a.md", { sha: await oid("docs/b.md") })).status,
    ).toBe(409);
    const done = await remove("docs/a.md", { sha: await oid("docs/a.md") });
    expect(done.status).toBe(200);
    // docs/b.md is still there, so docs is too.
    expect(await done.json()).toMatchObject({ sha: null, dir: "docs" });
    expect((await blob("docs/a.md")).status).toBe(404);
    const history = (await (
      await call("GET", `/api/repos/${repo}/commits?ref=feature`, {
        token: owner.token,
      })
    ).json()) as { commits: { message: string }[] };
    expect(history.commits[0]?.message.trim()).toBe("Delete docs/a.md");
    // Gone already: refused as changed.
    expect(
      (await remove("docs/a.md", { sha: await oid("docs/b.md") })).status,
    ).toBe(409);

    // From the file's page: the last file of a directory takes it along.
    const browser = await signIn(writer);
    const page = await (
      await call("GET", `/${repo}/blob?ref=feature&path=docs/b.md`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain(`action="/${repo}/files/delete"`);
    expect(page).toContain("Delete from feature");
    expect(
      (
        await post(browser, `/${repo}/files/delete`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "docs/b.md",
          sha: await oid("docs/b.md"),
          message: "",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/tree?ref=feature`);
    expect(
      (
        await call("GET", `/api/repos/${repo}/tree?ref=feature&path=docs`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
    // A stale form comes back to the file with the error.
    expect(
      (
        await post(browser, `/${repo}/files/delete`, {
          csrf: browser.csrf,
          branch: "feature",
          path: "README.md",
          sha: "0".repeat(40),
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/blob?ref=feature&path=README.md&error=conflict`);
    // Signed out, the sign-in comes back to the tree.
    expect(
      (
        await post(null, `/${repo}/files/delete`, {
          path: "README.md",
        })
      ).headers.get("location"),
    ).toBe(`/login?next=${encodeURIComponent(`/${repo}/tree`)}`);
  });

  it("compares two refs and opens a pull request from the comparison", async () => {
    const { owner, writer, repo, baseSha, headSha } = await pullFixture();
    const read = async (query: string) =>
      call("GET", `/api/repos/${repo}/compare${query}`, { token: owner.token });
    const answer = (await (await read("?base=main&head=feature")).json()) as {
      baseRef: string | null;
      headRef: string | null;
      baseSha: string;
      headSha: string;
      mergeBase: string | null;
      aheadBy: number;
      behindBy: number;
      commits: { hash: string }[];
      files: { path: string; patch?: string }[];
    };
    expect(answer).toMatchObject({
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature",
      baseSha,
      headSha,
      mergeBase: baseSha,
      aheadBy: 1,
      behindBy: 0,
    });
    expect(answer.commits.map((commit) => commit.hash)).toEqual([headSha]);
    expect(answer.files[0]?.patch).toContain("+hello again");
    // A commit id is a side too; the reverse adds nothing.
    const back = (await (
      await read(`?base=${headSha}&head=${baseSha}`)
    ).json()) as { baseRef: unknown; aheadBy: number; behindBy: number };
    expect(back).toMatchObject({ baseRef: null, aheadBy: 0, behindBy: 1 });
    expect((await read("?base=main&head=nope")).status).toBe(404);
    expect((await read("?base=main")).status).toBe(422);
    // The page, with the default branch as the base.
    const browser = await signIn(writer);
    const page = await (
      await call("GET", `/${repo}/compare?head=feature`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain('value="main"');
    expect(page).toContain(`href="/${repo}/commit/${headSha}"`);
    expect(page).toContain("+hello again");
    expect(page).toContain("1 commit(s) ahead of and 0 behind");
    // A writer may open a pull request from it (the API refuses one
    // that an open pull request already proposes).
    expect(page).toContain("Open a pull request");
    expect(page).toContain(
      'name="title" required maxlength="256" value="second"',
    );
    // Refused there, it comes back to the comparison.
    expect(
      (
        await post(browser, `/${repo}/pulls`, {
          csrf: browser.csrf,
          from: "compare",
          head: "feature",
          base: "main",
          title: "Again",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/compare?base=main&head=feature&error=pull-exists`);
    // An id pasted in capitals still names its commit.
    expect(
      (await read(`?base=main&head=${headSha.toUpperCase()}`)).status,
    ).toBe(200);
    // A tag on a tree names no side to compare.
    const loose = await simpleCommit("x.txt", "x\n", "loose");
    const tagged = await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [
          {
            ref: "refs/tags/treetag",
            oldOid: ZERO,
            newOid: loose.objects[1]!.oid,
          },
        ],
        loose.objects,
        "report-status",
      ),
    });
    await tagged.arrayBuffer();
    expect(
      (
        await call("GET", `/api/repos/${repo}/tags/treetag`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    expect((await read("?base=main&head=treetag")).status).toBe(404);
    // No such repository is the page's answer, not a wait.
    const missing = await (
      await call("GET", `/${owner.login}/nope/compare?head=feature`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(missing).toContain("No such repository, or it is private.");
    // The branches page links to it.
    const branches = await (
      await call("GET", `/${repo}/branches`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(branches).toContain(`href="/${repo}/compare?head=feature"`);
  });

  it("filters the pull request list by author and base", async () => {
    const { owner, writer, repo } = await pullFixture();
    const viewer = await signIn(owner);
    // A second pull request, by the writer, into another base.
    const made = await call("PUT", `/api/repos/${repo}/branches/release`, {
      token: owner.token,
      body: { target: "main" },
    });
    expect(made.status).toBeLessThan(300);
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: writer.token,
      body: { title: "Into release", head: "feature", base: "release" },
    });
    expect(opened.status).toBe(201);
    const page = async (query: string) =>
      (
        await call("GET", `/${repo}/pulls${query}`, {
          headers: { cookie: viewer.cookie },
        })
      ).text();
    const base = `/${repo}/pulls`;
    const all = await page("");
    expect(all).toContain("A change");
    expect(all).toContain("Into release");
    expect(all).toContain(`href="${base}?author=${writer.login}"`);
    expect(all).toContain(`href="${base}?base=release"`);
    const theirs = await page(`?author=${writer.login.toUpperCase()}`);
    expect(theirs).toContain("Into release");
    expect(theirs).not.toContain("A change");
    expect(theirs).toContain(`href="${base}">Clear filters</a>`);
    const intoMain = await page("?base=main&state=all");
    expect(intoMain).toContain("A change");
    expect(intoMain).not.toContain("Into release");
    // Switching state keeps the filters.
    expect(intoMain).toContain(`href="${base}?base=main"`);
    expect(await page("?base=nope")).toContain(
      "No open pull requests match these filters.",
    );
    const empty = await page("?author=&base=");
    expect(empty).toContain("Into release");
    expect(empty).not.toContain("Clear filters");
    const api = (await (
      await call("GET", `/api/repos/${repo}/pulls?base=release`, {
        token: owner.token,
      })
    ).json()) as { pulls: { title: string }[] };
    expect(api.pulls.map((pull) => pull.title)).toEqual(["Into release"]);
  });

  it("applies checked suggestions from the pull request page", async () => {
    const { owner, writer, repo, headSha } = await pullFixture();
    const author = await signIn(owner);
    const pull = `/${repo}/pulls/1`;
    const thread = async (suggestion: string) =>
      (
        (await (
          await call("POST", `/api/repos/${repo}/pulls/1/threads`, {
            token: writer.token,
            body: { body: "Try this", path: "README.md", line: 1, suggestion },
          })
        ).json()) as { id: string }
      ).id;
    const first = await thread("hello, world");
    const second = await thread("hi there");
    const page = await (
      await call("GET", pull, { headers: { cookie: author.cookie } })
    ).text();
    expect(page).toContain(`action="${pull}/suggestions"`);
    expect(page).toContain(
      `name="threads" value="${first}" form="apply-suggestions"`,
    );
    const apply = (fields: Record<string, string>, threads: string[]) => {
      const body = new URLSearchParams({ csrf: author.csrf, ...fields });
      for (const id of threads) body.append("threads", id);
      return call("POST", `${pull}/suggestions`, {
        headers: {
          "content-type": FORM,
          origin: BASE,
          cookie: author.cookie,
        },
        rawBody: body.toString(),
      });
    };
    expect((await apply({}, [])).headers.get("location")).toBe(
      `${pull}?error=none-checked`,
    );
    const applied = await apply({ message: "Apply the greeting" }, [first]);
    expect(applied.headers.get("location")).toBe(`${pull}#threads`);
    const branch = (await (
      await call("GET", `/api/repos/${repo}/branches/feature`, {
        token: owner.token,
      })
    ).json()) as { oid: string };
    expect(branch.oid).not.toBe(headSha);
    const after = await (
      await call("GET", pull, { headers: { cookie: author.cookie } })
    ).text();
    expect(after).toContain(
      `Suggestion applied in <code>${branch.oid.slice(0, 7)}</code>`,
    );
    expect(after).not.toContain(`value="${first}" form=`);
    // The other, written against the old head, says so beside its box.
    expect(after).toContain(
      `(written against <code>${headSha.slice(0, 7)}</code>)`,
    );
    // One made before its file changed is outdated.
    expect((await apply({}, [second])).headers.get("location")).toBe(
      `${pull}?error=suggestion-outdated`,
    );
    expect(
      (
        await apply(
          {},
          Array.from({ length: 51 }, (_, i) => i.toString(16)),
        )
      ).headers.get("location"),
    ).toBe(`${pull}?error=too-many-suggestions`);
    // A resolved thread's suggestion may still be applied.
    const third = await thread("hey");
    await call("PATCH", `/api/repos/${repo}/pulls/1/threads/${third}`, {
      token: writer.token,
      body: { resolved: true },
    });
    expect(
      await (
        await call("GET", pull, { headers: { cookie: author.cookie } })
      ).text(),
    ).toContain(`value="${third}" form="apply-suggestions"`);
  });

  it("counts a head already merged outside ore as merged", async () => {
    const { owner, writer, name, repo, baseSha, headSha } = await pullFixture();
    // main moves to the head commit without ore's merge.
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: baseSha, newOid: headSha }],
          [],
          "report-status",
        ),
      },
    );
    await pushed.arrayBuffer();
    const reviewer = await signIn(writer);
    const merged = await post(reviewer, `/${repo}/pulls/1/merge`, {
      csrf: reviewer.csrf,
      method: "merge",
      sha: headSha,
    });
    expect(merged.headers.get("location")).toBe(`/${repo}/pulls/1`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ state: "merged" });
  });

  it("creates a repository from the home page", async () => {
    const owner = await createUser();
    const browser = await signIn(owner);
    const name = `web-${Date.now().toString(36)}`;
    const created = await post(browser, "/new", {
      csrf: browser.csrf,
      name,
      description: "Made in the browser",
      visibility: "public",
    });
    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe(`/${owner.login}/${name}`);
    expect(
      await (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
        })
      ).json(),
    ).toMatchObject({
      description: "Made in the browser",
      visibility: "public",
    });
    // A name the API refuses comes back to the home page.
    expect(
      (
        await post(browser, "/new", { csrf: browser.csrf, name: "bad--name" })
      ).headers.get("location"),
    ).toBe("/?error=invalid");
    const home = await (
      await call("GET", "/?error=invalid", {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(home).toContain('action="/new"');
    expect(home).toContain("That was not accepted");
  });

  it("creates a token once and revokes it from settings", async () => {
    const owner = await createUser();
    const browser = await signIn(owner);
    const made = await post(browser, "/settings/tokens", {
      csrf: browser.csrf,
      label: "laptop",
      scope: "read",
      expiresInDays: "7",
    });
    // The secret goes to the page that shows it in a cookie sealed to the
    // session, never in the URL.
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe("/settings/new-token");
    const flash = (made.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(flash).toMatch(/^ore_new_token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(made.headers.get("set-cookie")).toContain(
      "Path=/settings/new-token",
    );
    expect(flash.slice("ore_new_token=".length)).not.toMatch(
      /ore_[a-z0-9]{16}_/,
    );
    const shown = await call("GET", "/settings/new-token", {
      headers: { cookie: `${browser.cookie}; ${flash}` },
    });
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(shown.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shown.headers.get("set-cookie")).toContain("Max-Age=0");
    const page = await shown.text();
    const token = /value="(ore_[a-z0-9]+_[a-z0-9]+)"/.exec(page)?.[1];
    expect(token).toBeDefined();
    // Another session cannot open it, and it is shown only once (the
    // browser drops the cleared cookie).
    const other = await signIn(owner);
    const elsewhere = await (
      await call("GET", "/settings/new-token", {
        headers: { cookie: `${other.cookie}; ${flash}` },
      })
    ).text();
    expect(elsewhere).not.toContain(token!);
    const again = await (
      await call("GET", "/settings/new-token", {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(again).toContain("already shown");
    const me = await call("GET", "/api/user", { token: token! });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      token: { scope: "read", label: "laptop" },
    });

    // The settings page lists it, never its secret, with a revoke form.
    const { tokens } = (await (
      await call("GET", "/api/user/tokens", { token: owner.token })
    ).json()) as { tokens: { id: string; label: string }[] };
    const id = tokens.find((t) => t.label === "laptop")!.id;
    const settings = await (
      await call("GET", "/settings", { headers: { cookie: browser.cookie } })
    ).text();
    expect(settings).toContain("laptop");
    expect(settings).toContain(`action="/settings/tokens/${id}/revoke"`);
    expect(settings).not.toContain(token!);
    // The session's own token is marked and has no revoke form.
    expect(settings).toContain("this session's token");

    const revoked = await post(browser, `/settings/tokens/${id}/revoke`, {
      csrf: browser.csrf,
    });
    expect(revoked.headers.get("location")).toBe("/settings?done=revoked");
    expect((await call("GET", "/api/user", { token: token! })).status).toBe(
      401,
    );
    // Odd ids are no route; unknown ones are missing.
    expect(
      (
        await post(browser, "/settings/tokens/NOT-AN-ID/revoke", {
          csrf: browser.csrf,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await post(browser, `/settings/tokens/${id}/revoke`, {
          csrf: browser.csrf,
        })
      ).headers.get("location"),
    ).toBe("/settings?error=missing");
  });

  it("leaves tokens to admin-scoped sessions", async () => {
    const owner = await createUser();
    const created = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "write" },
    });
    const writer = await signIn({
      login: owner.login,
      token: ((await created.json()) as { token: string }).token,
    });
    expect(
      (
        await post(writer, "/settings/tokens", {
          csrf: writer.csrf,
          scope: "read",
        })
      ).headers.get("location"),
    ).toBe("/settings?error=forbidden");
    const settings = await (
      await call("GET", "/settings", { headers: { cookie: writer.cookie } })
    ).text();
    expect(settings).not.toContain('action="/settings/tokens"');
    expect(settings).toContain(
      "needs a session started with an admin-scoped token",
    );
  });

  it("opens a pull request from the list page", async () => {
    const { owner, writer, repo } = await pullFixture();
    const browser = await signIn(writer);
    // The list page offers the form, with the branches to choose from.
    const html = await (
      await call("GET", `/${repo}/pulls`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(html).toContain(`action="/${repo}/pulls"`);
    expect(html).toContain("New pull request");
    expect(html).toContain('<option value="feature" selected');
    // The fixture's pull request already proposes feature into main.
    expect(
      (
        await post(browser, `/${repo}/pulls`, {
          csrf: browser.csrf,
          title: "Again",
          head: "feature",
          base: "main",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/pulls?error=pull-exists`);
    await call("PATCH", `/api/repos/${repo}/pulls/1`, {
      token: owner.token,
      body: { state: "closed" },
    });
    const opened = await post(browser, `/${repo}/pulls`, {
      csrf: browser.csrf,
      title: "From the browser",
      body: "Why\r\nand how",
      head: "feature",
      base: "main",
    });
    expect(opened.headers.get("location")).toBe(`/${repo}/pulls/2`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/2`, { token: owner.token })
      ).json(),
    ).toMatchObject({
      title: "From the browser",
      body: "Why\nand how",
      author: writer.login,
      head: "feature",
      base: "main",
    });
    // A reader sees no form.
    const readerUser = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${readerUser.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const reader = await signIn(readerUser);
    const readerPage = await call("GET", `/${repo}/pulls`, {
      headers: { cookie: reader.cookie },
    });
    const readerHtml = await readerPage.text();
    expect(readerHtml).toContain("From the browser");
    expect(readerHtml).not.toContain("New pull request");
  });

  it("opens a draft and marks it ready from the pull request page", async () => {
    const { owner, writer, repo } = await pullFixture();
    const browser = await signIn(writer);
    expect(
      await (
        await call("GET", `/${repo}/pulls`, {
          headers: { cookie: browser.cookie },
        })
      ).text(),
    ).toContain('name="draft"');
    await call("PATCH", `/api/repos/${repo}/pulls/1`, {
      token: owner.token,
      body: { state: "closed" },
    });
    const opened = await post(browser, `/${repo}/pulls`, {
      csrf: browser.csrf,
      title: "Not yet",
      head: "feature",
      base: "main",
      draft: "on",
    });
    expect(opened.headers.get("location")).toBe(`/${repo}/pulls/2`);
    const page = async () =>
      (
        await call("GET", `/${repo}/pulls/2`, {
          headers: { cookie: browser.cookie },
        })
      ).text();
    let html = await page();
    expect(html).toContain("state-draft");
    expect(html).toContain("Ready for review");
    expect(html).toContain("it is a draft");
    const ready = await post(browser, `/${repo}/pulls/2/draft`, {
      csrf: browser.csrf,
      draft: "false",
    });
    expect(ready.headers.get("location")).toBe(`/${repo}/pulls/2`);
    html = await page();
    expect(html).not.toContain("state-draft");
    expect(html).toContain("Convert to draft");
    await post(browser, `/${repo}/pulls/2/draft`, {
      csrf: browser.csrf,
      draft: "true",
    });
    expect(
      await (
        await call("GET", `/api/repos/${repo}/pulls/2`, { token: owner.token })
      ).json(),
    ).toMatchObject({ draft: true });
  });

  it("creates labels and sets an issue's labels and assignees", async () => {
    const { owner, repo } = await fixture();
    const helper = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${helper.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await call("POST", `/api/repos/${repo}/issues`, {
      token: owner.token,
      body: { title: "Triage me" },
    });
    const browser = await signIn(owner);
    for (const [labelName, color] of [
      ["bug", "#d73a4a"],
      ["good first issue", "#7057ff"],
    ] as const) {
      const made = await post(browser, `/${repo}/labels`, {
        csrf: browser.csrf,
        name: labelName,
        color,
        description: "",
      });
      expect(made.headers.get("location")).toBe(`/${repo}/issues`);
    }
    expect(
      (
        await post(browser, `/${repo}/labels`, {
          csrf: browser.csrf,
          name: "bad",
          color: "red",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues?error=invalid`);
    // Names are compared without case.
    expect(
      (
        await post(browser, `/${repo}/labels`, {
          csrf: browser.csrf,
          name: "BUG",
          color: "#000000",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues?error=label-exists`);

    // The issue page lists the labels to tick.
    const page = await (
      await call("GET", `/${repo}/issues/1`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain(`action="/${repo}/issues/1/labels"`);
    expect(page).toContain('value="good first issue"');

    const params = new URLSearchParams({ csrf: browser.csrf });
    params.append("label", "bug");
    params.append("label", "good first issue");
    params.append("shownAssignees", "");
    params.append(
      "assignees",
      `${owner.login.toUpperCase()}, @${helper.login}`,
    );
    const set = await call("POST", `/${repo}/issues/1/labels`, {
      headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
      rawBody: params.toString(),
    });
    expect(set.headers.get("location")).toBe(`/${repo}/issues/1`);
    const issue = (await (
      await call("GET", `/api/repos/${repo}/issues/1`, { token: owner.token })
    ).json()) as { labels: { name: string }[]; assignees: string[] };
    expect(issue.labels.map((label) => label.name).sort()).toEqual([
      "bug",
      "good first issue",
    ]);
    expect(issue.assignees.sort()).toEqual([owner.login, helper.login].sort());

    // A page loaded before those changes changes nothing it did not show.
    await post(browser, `/${repo}/issues/1/labels`, {
      csrf: browser.csrf,
      shownAssignees: "",
      assignees: "",
    });
    expect(
      (
        (await (
          await call("GET", `/api/repos/${repo}/issues/1`, {
            token: owner.token,
          })
        ).json()) as { assignees: string[] }
      ).assignees.length,
    ).toBe(2);
    // Unticking every box shown clears them; an unknown login is refused.
    const clear = new URLSearchParams({ csrf: browser.csrf });
    clear.append("shownLabel", "bug");
    clear.append("shownLabel", "good first issue");
    clear.append("shownAssignees", `${owner.login}, ${helper.login}`);
    clear.append("assignees", "");
    await call("POST", `/${repo}/issues/1/labels`, {
      headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
      rawBody: clear.toString(),
    });
    expect(
      await (
        await call("GET", `/api/repos/${repo}/issues/1`, { token: owner.token })
      ).json(),
    ).toMatchObject({ labels: [], assignees: [] });
    expect(
      (
        await post(browser, `/${repo}/issues/1/labels`, {
          csrf: browser.csrf,
          shownAssignees: "",
          assignees: "nobody-at-all-here",
        })
      ).headers.get("location"),
    ).toMatch(new RegExp(`^/${repo}/issues/1\\?error=`));
  });

  it("leaves labels and assignees to writers", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    await call("POST", `/api/repos/${repo}/issues`, {
      token: owner.token,
      body: { title: "Owner's issue" },
    });
    const reader = await signIn(await createUser());
    const page = await (
      await call("GET", `/${repo}/issues/1`, {
        headers: { cookie: reader.cookie },
      })
    ).text();
    expect(page).not.toContain(`/issues/1/labels`);
    const list = await (
      await call("GET", `/${repo}/issues`, {
        headers: { cookie: reader.cookie },
      })
    ).text();
    expect(list).not.toContain(`action="/${repo}/labels"`);
    expect(
      (
        await post(reader, `/${repo}/issues/1/labels`, {
          csrf: reader.csrf,
          label: "bug",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/1?error=forbidden`);
  });

  it("changes a repository's settings, collaborators and rules", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const settings = `/${repo}/settings`;
    const page = await (
      await call("GET", settings, { headers: { cookie: browser.cookie } })
    ).text();
    expect(page).toContain(`action="/${repo}/settings"`);
    expect(page).toContain(`action="/${repo}/branch-rules"`);

    expect(
      (
        await post(browser, settings, {
          csrf: browser.csrf,
          description: "Now described",
          visibility: "public",
          defaultBranch: "trunk",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=saved`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}`, { token: owner.token })
      ).json(),
    ).toMatchObject({
      description: "Now described",
      visibility: "public",
      defaultBranch: "trunk",
    });

    const friend = await createUser();
    expect(
      (
        await post(browser, `/${repo}/collaborators`, {
          csrf: browser.csrf,
          login: `@${friend.login.toUpperCase()}`,
          role: "write",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=collaborators`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/collaborators`, {
          token: owner.token,
        })
      ).json(),
    ).toEqual({ collaborators: [{ login: friend.login, role: "write" }] });
    expect(
      (
        await post(browser, `/${repo}/collaborators`, {
          csrf: browser.csrf,
          login: "no-such-user-here",
          role: "read",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=missing`);
    await post(browser, `/${repo}/collaborators/${friend.login}/remove`, {
      csrf: browser.csrf,
    });
    expect(
      await (
        await call("GET", `/api/repos/${repo}/collaborators`, {
          token: owner.token,
        })
      ).json(),
    ).toEqual({ collaborators: [] });

    const rules = {
      rules: [{ pattern: "trunk", requiredRole: "admin" }],
    };
    expect(
      (
        await post(browser, `/${repo}/branch-rules`, {
          csrf: browser.csrf,
          rules: JSON.stringify(rules),
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=rules`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
        })
      ).json(),
    ).toEqual(rules);
    expect(
      (
        await post(browser, `/${repo}/branch-rules`, {
          csrf: browser.csrf,
          rules: "{ not json",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=invalid`);
    // The page shows the rules saved, for editing.
    // No mirror is an answer, not a missing page.
    const afterResponse = await call("GET", settings, {
      headers: { cookie: browser.cookie },
    });
    expect(afterResponse.status).toBe(200);
    const after = await afterResponse.text();
    expect(after).toContain("requiredRole");
  });

  it("adds, changes and removes branch rules one at a time", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const settings = `/${repo}/settings`;
    const read = async () =>
      (await (
        await call("GET", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
        })
      ).json()) as { rules: unknown[]; tagRules?: unknown[] };
    // Tag rules set through the JSON stay as they are.
    const seeded = await call("PUT", `/api/repos/${repo}/branch-rules`, {
      token: owner.token,
      body: {
        rules: [{ pattern: "*", allowDelete: true }],
        tagRules: [{ pattern: "v/*" }],
      },
    });
    expect(seeded.status).toBe(200);
    const save = async (fields: Record<string, string>) =>
      (
        await post(browser, `/${repo}/branch-rules/rule`, {
          csrf: browser.csrf,
          shown: rulesDigest(await read()),
          ...fields,
        })
      ).headers.get("location");
    expect(
      await save({
        pattern: "main",
        requiredRole: "admin",
        humans: "2",
        agents: "",
        requiredChecks: "ore/ci, lint/check",
        requireResolvedThreads: "on",
      }),
    ).toBe(`${settings}?done=rules`);
    expect(await read()).toEqual({
      rules: [
        { pattern: "*", allowDelete: true },
        {
          pattern: "main",
          requiredRole: "admin",
          requiredChecks: ["ore/ci", "lint/check"],
          requiredApprovals: { humans: 2 },
          requireResolvedThreads: true,
        },
      ],
      tagRules: [{ pattern: "v/*" }],
    });
    const page = await (
      await call("GET", settings, { headers: { cookie: browser.cookie } })
    ).text();
    expect(page).toContain(
      "Admins push; no force pushes; not deleted; merging needs 2 human approval(s), checks ore/ci, lint/check, resolved threads",
    );
    expect(page).toContain(`action="/${repo}/branch-rules/remove"`);
    expect(page).toContain(`value="${rulesDigest(await read())}"`);
    // The same pattern replaces its rule where it stands.
    expect(
      await save({
        pattern: "main",
        requiredRole: "write",
        allowForcePush: "on",
        keepStaleApprovals: "on",
      }),
    ).toBe(`${settings}?done=rules`);
    expect((await read()).rules).toEqual([
      { pattern: "*", allowDelete: true },
      { pattern: "main", allowForcePush: true, dismissStaleApprovals: false },
    ]);
    // A form showing older rules is refused.
    expect(
      (
        await post(browser, `/${repo}/branch-rules/rule`, {
          csrf: browser.csrf,
          shown: "0".repeat(16),
          pattern: "dev",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=conflict`);
    // The API still checks what the fields say.
    expect(await save({ pattern: "main", requiredChecks: "Not A Check" })).toBe(
      `${settings}?error=invalid`,
    );
    // A count that is no count is refused, not dropped.
    expect(await save({ pattern: "main", humans: "abc" })).toBe(
      `${settings}?error=invalid`,
    );
    // A form that does not say what it showed is refused.
    expect(
      (
        await post(browser, `/${repo}/branch-rules/rule`, {
          csrf: browser.csrf,
          pattern: "dev",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=invalid`);
    // Only admins, whatever the rules.
    const writer = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const writerBrowser = await signIn(writer);
    expect(
      (
        await post(writerBrowser, `/${repo}/branch-rules/remove`, {
          csrf: writerBrowser.csrf,
          shown: "0".repeat(16),
          pattern: "gone",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=forbidden`);
    // The API refuses two rules for one pattern, and a stale digest.
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: { rules: [{ pattern: "x" }, { pattern: "x" }] },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: { rules: [], shown: "0".repeat(16) },
        })
      ).status,
    ).toBe(409);
    const remove = async (pattern: string) =>
      (
        await post(browser, `/${repo}/branch-rules/remove`, {
          csrf: browser.csrf,
          shown: rulesDigest(await read()),
          pattern,
        })
      ).headers.get("location");
    expect(await remove("main")).toBe(`${settings}?done=rules`);
    // Removing a rule that is gone is done already.
    expect(await remove("main")).toBe(`${settings}?done=rules`);
    expect(await read()).toEqual({
      rules: [{ pattern: "*", allowDelete: true }],
      tagRules: [{ pattern: "v/*" }],
    });
  });

  it("sets CI secrets and a mirror from settings, never showing a value", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const settings = `/${repo}/settings`;
    const value = "s3cr3t-value-\r\nline-two";
    const saved = await post(browser, `/${repo}/secrets`, {
      csrf: browser.csrf,
      name: "DEPLOY_TOKEN",
      value,
    });
    expect(saved.headers.get("location")).toBe(`${settings}?done=secrets`);
    // A bad name comes back refused.
    expect(
      (
        await post(browser, `/${repo}/secrets`, {
          csrf: browser.csrf,
          name: "lower",
          value: "x",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=invalid`);
    // A mirror needs a secret that exists.
    expect(
      (
        await post(browser, `/${repo}/mirror`, {
          csrf: browser.csrf,
          url: "https://example.com/mirror.git",
          tokenSecret: "OTHER",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=invalid`);
    expect(
      (
        await post(browser, `/${repo}/mirror`, {
          csrf: browser.csrf,
          url: "https://example.com/mirror.git",
          tokenSecret: "DEPLOY_TOKEN",
        })
      ).headers.get("location"),
    ).toBe(`${settings}?done=mirror`);
    const html = await (
      await call("GET", settings, { headers: { cookie: browser.cookie } })
    ).text();
    expect(html).toContain("<code>DEPLOY_TOKEN</code>");
    expect(html).not.toContain("s3cr3t");
    expect(html).toContain("<code>https://example.com/mirror.git</code>");
    expect(html).toContain(`action="/${repo}/secrets/DEPLOY_TOKEN/delete"`);
    expect(html).toContain(`action="/${repo}/mirror/remove"`);
    expect(html).toContain(">mirror token</span>");
    // The mirror's token cannot go while the mirror uses it.
    expect(
      (
        await post(browser, `/${repo}/secrets/DEPLOY_TOKEN/delete`, {
          csrf: browser.csrf,
        })
      ).headers.get("location"),
    ).toBe(`${settings}?error=secret-in-use`);
    // Remove both; removing again is what was asked too.
    for (const path of [
      `/${repo}/mirror/remove`,
      `/${repo}/mirror/remove`,
      `/${repo}/secrets/DEPLOY_TOKEN/delete`,
      `/${repo}/secrets/DEPLOY_TOKEN/delete`,
    ])
      expect(
        (await post(browser, path, { csrf: browser.csrf })).headers.get(
          "location",
        ),
      ).toMatch(/\?done=(mirror|secrets)$/);
    // No mirror is an answer, not a missing page.
    const afterResponse = await call("GET", settings, {
      headers: { cookie: browser.cookie },
    });
    expect(afterResponse.status).toBe(200);
    const after = await afterResponse.text();
    expect(after).toContain("No secrets.");
    expect(after).toContain("No mirror.");
    // A name the route does not take is no route.
    expect(
      (
        await post(browser, `/${repo}/secrets/bad-name/delete`, {
          csrf: browser.csrf,
        })
      ).status,
    ).toBe(404);
  });

  it("leaves a repository's settings to its admins", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const writerUser = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${writerUser.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const writer = await signIn(writerUser);
    const page = await (
      await call("GET", `/${repo}/settings`, {
        headers: { cookie: writer.cookie },
      })
    ).text();
    expect(page).not.toContain('class="write"');
    expect(page).toContain("Only an admin");
    // No Settings tab for a writer; one for the owner.
    const code = await (
      await call("GET", `/${repo}`, { headers: { cookie: writer.cookie } })
    ).text();
    expect(code).not.toContain(`href="/${repo}/settings"`);
    const owned = await (
      await call("GET", `/${repo}`, {
        headers: { cookie: (await signIn(owner)).cookie },
      })
    ).text();
    expect(owned).toContain(`href="/${repo}/settings"`);
    expect(
      (
        await post(writer, `/${repo}/settings`, {
          csrf: writer.csrf,
          description: "mine now",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/settings?error=forbidden`);
    expect(
      (
        await post(writer, `/${repo}/collaborators/Not!A!Login/remove`, {
          csrf: writer.csrf,
        })
      ).status,
    ).toBe(404);
  });

  it("forks a repository through the API and the fork form", async () => {
    const { owner, writer, name, repo, baseSha, headSha } = await pullFixture();
    const fork = (token: string, body: Record<string, unknown>) =>
      call("POST", `/api/repos/${repo}/forks`, { token, body });
    const ready = async (full: string, token: string) => {
      for (let i = 0; i < 100; i++) {
        const view = (await (
          await call("GET", `/api/repos/${full}`, { token })
        ).json()) as Record<string, unknown>;
        if (view["state"] !== "importing") return view;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("fork did not finish");
    };
    const branches = async (full: string, token: string) =>
      (
        (await (
          await call("GET", `/api/repos/${full}/branches`, { token })
        ).json()) as { branches: { name: string; oid: string }[] }
      ).branches
        .map((b) => `${b.name}=${b.oid}`)
        .sort();

    // The source is private: its fork may not be public.
    expect((await fork(writer.token, { visibility: "public" })).status).toBe(
      422,
    );
    expect(
      (await fork(writer.token, { defaultBranchOnly: "yes" })).status,
    ).toBe(422);
    // Someone who cannot read it does not see it.
    const stranger = await createUser();
    expect((await fork(stranger.token, {})).status).toBe(404);

    const made = await fork(writer.token, {});
    expect([201, 202]).toContain(made.status);
    expect(await made.json()).toMatchObject({
      owner: writer.login,
      name,
      visibility: "private",
      forkedFrom: repo,
      yourRole: "admin",
    });
    const copy = `${writer.login}/${name}`;
    expect(await ready(copy, writer.token)).toMatchObject({
      state: "active",
      defaultBranch: "main",
      forkedFrom: repo,
    });
    expect(await branches(copy, writer.token)).toEqual(
      [`feature=${headSha}`, `main=${baseSha}`].sort(),
    );
    // The name is now taken.
    expect((await fork(writer.token, {})).status).toBe(409);

    // From the form: another name, the default branch only.
    const browser = await signIn(writer);
    const page = await (
      await call("GET", `/${repo}/fork`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain(`action="/${repo}/fork"`);
    expect(page).toContain("Copy only the main branch");
    expect(page).toContain("The fork of a private repository is private.");
    const repoPage = await (
      await call("GET", `/${repo}`, { headers: { cookie: browser.cookie } })
    ).text();
    expect(repoPage).toContain(`href="/${repo}/fork"`);
    const posted = await post(browser, `/${repo}/fork`, {
      csrf: browser.csrf,
      name: " slim ",
      description: "",
      visibility: "private",
      defaultBranchOnly: "1",
    });
    expect(posted.headers.get("location")).toBe(`/${writer.login}/slim`);
    expect(await ready(`${writer.login}/slim`, writer.token)).toMatchObject({
      state: "active",
      description: "",
      forkedFrom: repo,
    });
    expect(await branches(`${writer.login}/slim`, writer.token)).toEqual([
      `main=${baseSha}`,
    ]);
    const forkPage = await (
      await call("GET", `/${writer.login}/slim`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(forkPage).toContain("Forked from");
    // A name already taken comes back with its own error.
    expect(
      (
        await post(browser, `/${repo}/fork`, {
          csrf: browser.csrf,
          name: "slim",
          visibility: "private",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/fork?error=repo-exists`);
    expect(
      (
        await post(browser, `/${repo}/fork`, {
          csrf: browser.csrf,
          name: "open",
          visibility: "public",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/fork?error=fork-private`);
    // The fork of a private repository cannot be made public later.
    expect(
      (
        await call("PATCH", `/api/repos/${copy}`, {
          token: writer.token,
          body: { visibility: "public" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post(browser, `/${copy}/settings`, {
          csrf: browser.csrf,
          visibility: "public",
        })
      ).headers.get("location"),
    ).toBe(`/${copy}/settings?error=fork-private`);
    // Someone who reads the fork but not the source is not told its name.
    await call("PUT", `/api/repos/${copy}/collaborators/${stranger.login}`, {
      token: writer.token,
      body: { role: "read" },
    });
    const seen = (await (
      await call("GET", `/api/repos/${copy}`, { token: stranger.token })
    ).json()) as Record<string, unknown>;
    expect(seen["name"]).toBe(name);
    expect(seen["forkedFrom"]).toBeUndefined();
    // The source's owner is untouched.
    expect(await branches(repo, owner.token)).toEqual(
      [`feature=${headSha}`, `main=${baseSha}`].sort(),
    );
  });

  it("stars and unstars a repository through the API and the page", async () => {
    const { owner, writer, name, repo } = await pullFixture();
    const gazers = async (token: string) =>
      (await (
        await call("GET", `/api/repos/${repo}/stargazers`, { token })
      ).json()) as {
        count: number;
        starred: boolean;
        stargazers: string[];
        next?: string | null;
      };
    const starred = async (user: TestUser, before?: string) =>
      (await (
        await call(
          "GET",
          `/api/user/starred${before === undefined ? "" : `?before=${before}`}`,
          { token: user.token },
        )
      ).json()) as { repos: { fullName: string }[]; next: string | null };

    expect(await gazers(owner.token)).toEqual({
      count: 0,
      starred: false,
      stargazers: [],
      next: null,
    });
    // Someone who cannot read it cannot star it.
    const stranger = await createUser();
    expect(
      (await call("PUT", `/api/repos/${repo}/star`, { token: stranger.token }))
        .status,
    ).toBe(404);
    // Starring twice is one star.
    for (const user of [writer, writer, owner])
      expect(
        (await call("PUT", `/api/repos/${repo}/star`, { token: user.token }))
          .status,
      ).toBe(204);
    // Newest first (two stars in one millisecond fall back to login order).
    const both = await gazers(writer.token);
    expect(both).toMatchObject({ count: 2, starred: true, next: null });
    expect([...both.stargazers].sort()).toEqual(
      [owner.login, writer.login].sort(),
    );
    expect((await starred(writer)).repos.map((r) => r.fullName)).toEqual([
      repo,
    ]);
    // A read-only token stars nothing.
    const readOnly = (await (
      await call("POST", "/api/user/tokens", {
        token: writer.token,
        body: { label: "ro", scope: "read" },
      })
    ).json()) as { token: string };
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/star`, {
          token: readOnly.token,
        })
      ).status,
    ).toBe(403);

    // Losing access hides the star from the list, without dropping it.
    await call("DELETE", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    expect((await starred(writer)).repos).toEqual([]);
    // They can still take the star back, but not give it again, and
    // someone who never starred it learns nothing.
    expect(
      (await call("DELETE", `/api/repos/${repo}/star`, { token: writer.token }))
        .status,
    ).toBe(204);
    expect((await gazers(owner.token)).stargazers).toEqual([owner.login]);
    expect(
      (await call("PUT", `/api/repos/${repo}/star`, { token: writer.token }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/star`, {
          token: stranger.token,
        })
      ).status,
    ).toBe(404);
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    expect((await starred(writer)).repos).toEqual([]);
    expect(
      (await call("PUT", `/api/repos/${repo}/star`, { token: writer.token }))
        .status,
    ).toBe(204);
    expect((await starred(writer)).repos).toHaveLength(1);

    // From the page.
    const browser = await signIn(owner);
    const page = await (
      await call("GET", `/${repo}`, { headers: { cookie: browser.cookie } })
    ).text();
    expect(page).toContain(`action="/${repo}/unstar"`);
    expect(page).toContain('aria-label="2 stars"');
    expect(
      (
        await post(browser, `/${repo}/unstar`, { csrf: browser.csrf })
      ).headers.get("location"),
    ).toBe(`/${repo}`);
    expect((await gazers(owner.token)).stargazers).toEqual([writer.login]);
    const after = await (
      await call("GET", `/${repo}`, { headers: { cookie: browser.cookie } })
    ).text();
    expect(after).toContain(`action="/${repo}/star"`);
    expect(after).toContain('aria-label="1 star"');
    const list = await (
      await call("GET", `/${repo}/stargazers`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(list).toContain("1 stargazer");
    expect(list).toContain(`href="/${writer.login}"`);
    // The viewer's own list.
    const mine = await (
      await call("GET", "/settings/stars", {
        headers: { cookie: (await signIn(writer)).cookie },
      })
    ).text();
    expect(mine).toContain(`href="/${repo}"`);

    // A deleted repository drops out of its stargazers' lists for good.
    await call("DELETE", `/api/repos/${repo}`, { token: owner.token });
    expect((await starred(writer)).repos).toEqual([]);
    await createRepo(owner, name);
    expect((await starred(writer)).repos).toEqual([]);
  });

  it("plans issues with milestones through the API and the pages", async () => {
    const { owner, writer, repo } = await pullFixture();
    const api = (method: string, path: string, token: string, body?: unknown) =>
      call(method, `/api/repos/${repo}${path}`, {
        token,
        ...(body === undefined ? {} : { body }),
      });
    const list = async (state = "all") =>
      (
        (await (
          await api("GET", `/milestones?state=${state}`, owner.token)
        ).json()) as {
          milestones: {
            id: string;
            title: string;
            state: string;
            dueOn: string | null;
            open: number;
            closed: number;
          }[];
        }
      ).milestones;

    // Writers only, valid fields, titles unique without case.
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    expect(
      (await api("POST", "/milestones", reader.token, { title: "v1" })).status,
    ).toBe(403);
    expect(
      (
        await api("POST", "/milestones", writer.token, {
          title: "v1",
          dueOn: "2027-02-30",
        })
      ).status,
    ).toBe(422);
    for (const bad of [
      { title: "v1", dueOn: "2027-13-01" },
      { title: "v1", dueOn: "2027-00-10" },
      { title: "v1", description: "two\nlines" },
      { title: "" },
    ])
      expect((await api("POST", "/milestones", writer.token, bad)).status).toBe(
        422,
      );
    expect(
      (
        await call("POST", `/api/repos/${repo}/milestones`, {
          token: writer.token,
          rawBody: "null",
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(422);
    const made = await api("POST", "/milestones", writer.token, {
      title: "v1",
      dueOn: "2027-03-01",
      description: "First release",
    });
    expect(made.status).toBe(201);
    const v1 = (await made.json()) as { id: string };
    expect(
      (await api("POST", "/milestones", writer.token, { title: "V1" })).status,
    ).toBe(409);
    await api("POST", "/milestones", writer.token, { title: "later" });

    // Issues join it; the counts follow their states.
    const open = async (title: string, body: Record<string, unknown> = {}) =>
      (await (
        await api("POST", "/issues", writer.token, { title, ...body })
      ).json()) as { number: number; milestone: { title: string } | null };
    const a = await open("a", { milestone: "v1" });
    expect(a.milestone).toMatchObject({ id: v1.id, title: "v1" });
    const b = await open("b");
    expect(b.milestone).toBeNull();
    // Setting one is a writer's: the reader's issue cannot.
    expect(
      (
        await api("POST", "/issues", reader.token, {
          title: "c",
          milestone: "v1",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("PATCH", `/issues/${b.number}`, writer.token, {
          milestone: "nope",
        })
      ).status,
    ).toBe(422);
    await api("PATCH", `/issues/${b.number}`, writer.token, {
      milestone: "V1",
    });
    await api("PATCH", `/issues/${a.number}`, writer.token, {
      state: "closed",
    });
    expect((await list()).find((m) => m.title === "v1")).toMatchObject({
      open: 1,
      closed: 1,
    });
    // Moving an issue moves its count.
    await api("PATCH", `/issues/${b.number}`, writer.token, {
      milestone: "later",
    });
    expect((await list()).map((m) => [m.title, m.open, m.closed])).toEqual([
      ["v1", 0, 1],
      ["later", 1, 0],
    ]);
    // The filter finds its issues.
    const filtered = (await (
      await api("GET", `/issues?state=all&milestone=v1`, owner.token)
    ).json()) as { issues: { number: number }[] };
    expect(filtered.issues.map((i) => i.number)).toEqual([a.number]);
    // Clearing takes it out.
    await api("PATCH", `/issues/${b.number}`, writer.token, {
      milestone: null,
    });
    expect((await list()).find((m) => m.title === "later")).toMatchObject({
      open: 0,
      closed: 0,
    });

    // From the pages.
    const browser = await signIn(writer);
    const page = await (
      await call("GET", `/${repo}/milestones`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain("Due 2027-03-01");
    expect(page).toContain("100% complete");
    expect(page).toContain(`action="/${repo}/milestones/edit"`);
    const base = `/${repo}/milestones`;
    expect(
      (
        await post(browser, base, {
          csrf: browser.csrf,
          title: "LATER",
          dueOn: "",
          description: "",
        })
      ).headers.get("location"),
    ).toBe(`${base}?error=milestone-exists`);
    expect(
      (
        await post(browser, `${base}/edit`, {
          csrf: browser.csrf,
          id: v1.id,
          shownTitle: "v1",
          shownDueOn: "2027-03-01",
          shownDescription: "First release",
          title: "v1.0",
          dueOn: "",
          description: "First release",
        })
      ).headers.get("location"),
    ).toBe(`${base}?done=saved`);
    expect((await list()).find((m) => m.id === v1.id)).toMatchObject({
      title: "v1.0",
      dueOn: null,
    });
    expect(
      (
        await post(browser, `${base}/state`, {
          csrf: browser.csrf,
          id: v1.id,
          state: "closed",
        })
      ).headers.get("location"),
    ).toBe(`${base}?done=closed`);
    expect((await list("closed")).map((m) => m.title)).toEqual(["v1.0"]);
    // The issue page offers its milestone, closed as it is, and the triage
    // form sets another.
    const issuePage = await (
      await call("GET", `/${repo}/issues/${a.number}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(issuePage).toContain("<h3>Milestone</h3>");
    expect(issuePage).toContain("(closed)");
    expect(issuePage).toContain('name="shownMilestone" value="v1.0"');
    expect(
      (
        await post(browser, `/${repo}/issues/${a.number}/labels`, {
          csrf: browser.csrf,
          shownAssignees: "",
          assignees: "",
          shownMilestone: "v1.0",
          milestone: "later",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/issues/${a.number}`);
    expect((await list()).map((m) => [m.title, m.open, m.closed])).toEqual([
      ["v1.0", 0, 0],
      ["later", 0, 1],
    ]);
    // Deleting leaves its issues without one; deleting again is done.
    const later = (await list()).find((m) => m.title === "later")!;
    for (let i = 0; i < 2; i++)
      expect(
        (
          await post(browser, `${base}/delete`, {
            csrf: browser.csrf,
            id: later.id,
          })
        ).headers.get("location"),
      ).toBe(`${base}?done=deleted`);
    const after = (await (
      await api("GET", `/issues/${a.number}`, owner.token)
    ).json()) as { milestone: unknown };
    expect(after.milestone).toBeNull();
  });

  it("lists the commits that changed a file or directory", async () => {
    const { owner, name, repo } = await fixture();
    const objects: GitObject[] = [];
    const keep = async (object: Promise<GitObject>) => {
      const made = await object;
      objects.push(made);
      return made;
    };
    const docs = async (text: string) =>
      keep(
        tree([
          {
            mode: "100644",
            name: "x.md",
            oid: (await keep(blob(text))).oid,
          },
        ]),
      );
    const snapshot = async (a: string | null, doc: string) => {
      const entries: TreeEntry[] = [];
      if (a !== null)
        entries.push({
          mode: "100644",
          name: "a.txt",
          oid: (await keep(blob(a))).oid,
        });
      entries.push({ mode: "40000", name: "docs", oid: (await docs(doc)).oid });
      return keep(tree(entries));
    };
    const shas: string[] = [];
    for (const [i, [a, doc]] of (
      [
        ["1", "x"],
        ["2", "x"],
        ["2", "y"],
        ["3", "y"],
        [null, "y"],
      ] as const
    ).entries()) {
      const made = await keep(
        commit({
          tree: (await snapshot(a, doc)).oid,
          parents: shas.length === 0 ? [] : [shas[shas.length - 1]!],
          message: `c${i + 1}`,
          timestamp: 1_700_000_000 + i,
        }),
      );
      shas.push(made.oid);
    }
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: shas[4]! }],
          objects,
          "report-status",
        ),
      },
    );
    await pushed.arrayBuffer();
    expect(pushed.status).toBe(200);
    const history = async (query: string) =>
      (await (
        await call("GET", `/api/repos/${repo}/commits?${query}`, {
          token: owner.token,
        })
      ).json()) as { commits: { hash: string }[]; next: string | null };
    const [c1, c2, c3, c4, c5] = shas;
    // A file: changed, and deleted at the tip.
    const first = await history("ref=main&path=a.txt&limit=2");
    expect(first.commits.map((c) => c.hash)).toEqual([c5, c4]);
    expect(first.next).toBe(c3);
    const second = await history(`ref=${c3}&path=a.txt&limit=2`);
    expect(second.commits.map((c) => c.hash)).toEqual([c2, c1]);
    expect(second.next).toBeNull();
    // A directory, and a path that never existed.
    expect(
      (await history("ref=main&path=docs")).commits.map((c) => c.hash),
    ).toEqual([c3, c1]);
    expect((await history("ref=main&path=nope")).commits).toEqual([]);
    expect(
      (
        await call("GET", `/api/repos/${repo}/commits?ref=main&path=../x`, {
          token: owner.token,
        })
      ).status,
    ).toBe(422);
    // The page: a file's History link, and its list.
    const browser = await signIn(owner);
    const blobPage = await (
      await call("GET", `/${repo}/blob?path=docs/x.md`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(blobPage).toContain(`href="/${repo}/commits?path=docs%2Fx.md"`);
    const page = await (
      await call("GET", `/${repo}/commits?ref=main&path=docs`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain("History of <code>docs</code>");
    expect(page).toContain(c3!.slice(0, 7));
    expect(page).not.toContain(`/commit/${c2}"`);
  });

  it("pages a long path history across scan and read limits", async () => {
    const { owner, name, repo } = await fixture();
    const objects: GitObject[] = [];
    const keep = async (object: Promise<GitObject>) => {
      const made = await object;
      objects.push(made);
      return made;
    };
    const shas: string[] = [];
    let a = "";
    for (let i = 0; i < 230; i++) {
      if (i === 0 || i === 100 || i === 210)
        a = (await keep(blob(`a${i}`))).oid;
      const root = await keep(
        tree([
          { mode: "100644", name: "a.txt", oid: a },
          {
            mode: "100644",
            name: "b.txt",
            oid: (await keep(blob(`b${i}`))).oid,
          },
        ]),
      );
      const made = await keep(
        commit({
          tree: root.oid,
          parents: i === 0 ? [] : [shas[i - 1]!],
          message: `c${i}`,
          timestamp: 1_700_000_000 + i,
        }),
      );
      shas.push(made.oid);
    }
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: shas[229]! }],
          objects,
          "report-status",
        ),
      },
    );
    await pushed.arrayBuffer();
    expect(pushed.status).toBe(200);
    const found: string[] = [];
    let ref: string | null = "main";
    let pages = 0;
    while (ref !== null && pages < 20) {
      const page = (await (
        await call(
          "GET",
          `/api/repos/${repo}/commits?ref=${ref}&path=a.txt&limit=100`,
          { token: owner.token },
        )
      ).json()) as { commits: { hash: string }[]; next: string | null };
      found.push(...page.commits.map((c) => c.hash));
      ref = page.next;
      pages += 1;
    }
    expect(found).toEqual([shas[210], shas[100], shas[0]]);
    expect(pages).toBeGreaterThan(2);
    // Too deep a path, and a path that is only slashes.
    const deep = Array.from({ length: 33 }, () => "d").join("/");
    expect(
      (
        await call("GET", `/api/repos/${repo}/commits?path=${deep}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(422);
    const browser = await signIn(owner);
    const page = await (
      await call("GET", `/${repo}/commits?path=%2F`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain('History of <span class="badge">');
    expect(page).toContain("Older");
  });
  it("allows, revokes and turns off secret scanning from the Security page", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const fingerprint = "0123456789abcdef0123";
    const page = `/${repo}/security`;
    const html = await (
      await call("GET", `${page}?allow=${fingerprint}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(html).toContain(`<code>${fingerprint}</code>`);
    expect(html).toContain(`action="/${repo}/security/allow"`);
    expect(html).toContain(`href="${page}"`);
    const location = async (path: string, fields: Record<string, string>) =>
      (
        await post(browser, path, { csrf: browser.csrf, ...fields })
      ).headers.get("location");
    // A reason is required: back to the same finding.
    expect(
      await location(`/${repo}/security/allow`, { fingerprint, reason: "" }),
    ).toBe(`${page}?allow=${fingerprint}&error=invalid`);
    expect(
      await location(`/${repo}/security/allow`, {
        fingerprint,
        reason: "a fixture",
        kind: "aws_access_key",
        path: "",
      }),
    ).toBe(`${page}?done=allowed`);
    const listed = await (
      await call("GET", page, { headers: { cookie: browser.cookie } })
    ).text();
    expect(listed).toContain("a fixture");
    expect(listed).toContain("AWS access key");
    expect(await location(`/${repo}/security/revoke`, { fingerprint })).toBe(
      `${page}?done=revoked`,
    );
    // Gone already is what was asked.
    expect(await location(`/${repo}/security/revoke`, { fingerprint })).toBe(
      `${page}?done=revoked`,
    );
    expect(
      await location(`/${repo}/security/scanning`, { enabled: "false" }),
    ).toBe(`${page}?done=off`);
    expect(
      await (
        await call("GET", `/api/repos/${repo}/secret-scanning`, {
          token: owner.token,
        })
      ).json(),
    ).toMatchObject({ enabled: false, allowed: [] });
  });

  it("brings a refused edit's fingerprint back to the editor", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const first = await simpleCommit("README.md", "hello\n", "first");
    await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    });
    // Assembled, so no file holds a key in a scanner's shape.
    const key = ["AK", "IA", "QW3ER5TY7UI2OP4A"].join("");
    const location = (
      await post(browser, `/${repo}/files`, {
        csrf: browser.csrf,
        branch: "main",
        path: "config.env",
        content: `KEY=${key}\n`,
      })
    ).headers.get("location");
    expect(location).toMatch(/[?&]error=secret-found-[0-9a-f]{20}$/);
    const fingerprint = /secret-found-([0-9a-f]{20})/.exec(location ?? "")?.[1];
    const page = await (
      await call("GET", location ?? "", { headers: { cookie: browser.cookie } })
    ).text();
    expect(page).toContain(`Its fingerprint is ${fingerprint}.`);
  });
});
