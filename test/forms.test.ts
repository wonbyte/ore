// Writes from the web UI: form posts from ore's own pages, with a live
// session and its CSRF token, run the API's own handlers as the session's
// user and answer with redirects.

import { describe, expect, it } from "vitest";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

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

  it("leaves reserved paths alone", async () => {
    const response = await call("POST", "/api/whatever/issues", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: "",
    });
    expect(response.status).toBe(404);
  });
});
