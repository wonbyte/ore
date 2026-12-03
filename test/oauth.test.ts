// Signing in with GitHub: only a linked account signs in, as its user; a
// flow is bound to the browser that started it; unlinking ends it.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BASE, call, createUser, type TestUser } from "./helpers/api";
import { fakeGithub } from "./helpers/fake-github";

beforeAll(() => {
  vi.stubGlobal("fetch", fakeGithub(globalThis.fetch.bind(globalThis)));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const FORM = "application/x-www-form-urlencoded";
let nextGithubId = 1000;

function cookiesOf(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";")[0] as string;
    const eq = pair.indexOf("=");
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

function header(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([, value]) => value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function sessionOf(user: TestUser): Promise<Record<string, string>> {
  const response = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  return cookiesOf(response);
}

interface Started {
  readonly cookies: Record<string, string>;
  readonly state: string;
  readonly challenge: string;
  readonly authorize: URL;
}

async function started(response: Response): Promise<Started> {
  expect([302, 303]).toContain(response.status);
  const authorize = new URL(response.headers.get("location") ?? "");
  expect(authorize.origin + authorize.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  return {
    cookies: cookiesOf(response),
    state: authorize.searchParams.get("state") ?? "",
    challenge: authorize.searchParams.get("code_challenge") ?? "",
    authorize,
  };
}

// GitHub's redirect back, with a code the fake accepts for this account.
async function callback(
  flow: Started,
  account: { id: number; login: string },
  extra: Record<string, string> = {},
  override: { code?: string; state?: string } = {},
): Promise<Response> {
  const search = new URLSearchParams({
    code: override.code ?? `${account.id}:${account.login}:${flow.challenge}`,
    state: override.state ?? flow.state,
  });
  return call("GET", `/login/oauth/callback?${search}`, {
    headers: { cookie: header({ ...extra, ...flow.cookies }) },
  });
}

async function link(user: TestUser, account: { id: number; login: string }) {
  const session = await sessionOf(user);
  const flow = await started(
    await call("POST", "/login/oauth/github/link", {
      headers: { origin: BASE, cookie: header(session) },
    }),
  );
  return callback(flow, account, session);
}

function account() {
  const id = nextGithubId++;
  return { id, login: `gh-user-${id}` };
}

describe("signing in with GitHub", () => {
  it("says it is on, and leaves for GitHub with state and PKCE", async () => {
    const providers = await call("GET", "/api/auth/providers");
    expect(await providers.json()).toEqual({ github: true });
    const flow = await started(
      await call("GET", "/login/oauth/github?next=%2Fsomewhere"),
    );
    expect(flow.authorize.searchParams.get("client_id")).toBe(
      "test-oauth-client",
    );
    expect(flow.authorize.searchParams.get("redirect_uri")).toBe(
      `${BASE}/login/oauth/callback`,
    );
    expect(flow.authorize.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(flow.state.length).toBeGreaterThan(20);
    expect(Object.keys(flow.cookies)).toEqual(["ore_oauth"]);
    // The sign-in page offers it.
    const page = await call("GET", "/login");
    expect(await page.text()).toContain('href="/login/oauth/github"');
  });

  it("refuses an account that no user has linked", async () => {
    const flow = await started(
      await call("GET", "/login/oauth/github?next=%2Fsomewhere"),
    );
    const response = await callback(flow, account());
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/login?error=github-unlinked&next=%2Fsomewhere",
    );
    // The flow cookie is cleared, and no session is set.
    expect(cookiesOf(response)).toEqual({ ore_oauth: "" });
  });

  it("links an account, then signs in with it as a reader", async () => {
    const user = await createUser();
    const github = account();
    const linked = await link(user, github);
    expect(linked.status).toBe(302);
    expect(linked.headers.get("location")).toBe("/settings?done=linked");
    const shown = await call("GET", "/api/user/github", { token: user.token });
    expect(await shown.json()).toMatchObject({
      available: true,
      account: { id: String(github.id), login: github.login },
    });

    const flow = await started(
      await call("GET", "/login/oauth/github?next=%2Fsettings"),
    );
    const signedIn = await callback(flow, github);
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe("/settings");
    const cookies = cookiesOf(signedIn);
    expect(cookies["ore_oauth"]).toBe("");
    expect(cookies["ore_session"]).toMatch(/^[a-z0-9]{16}\.[a-z0-9]{40}$/);
    const session = header(cookies);
    const me = await call("GET", "/api/user", { headers: { cookie: session } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { login: user.login },
      token: { scope: "read", label: "GitHub sign-in" },
    });
    // The settings page shows the link to its user.
    const page = await call("GET", "/settings", {
      headers: { cookie: session },
    });
    const html = await page.text();
    expect(html).toContain(github.login);
    expect(html).toContain('action="/login/oauth/github/unlink"');
    // A session reads; it never writes.
    const write = await call("POST", "/api/user/tokens", {
      headers: { cookie: session },
      body: { scope: "read" },
    });
    expect(write.status).toBe(401);

    // Unlinking (through the API) ends the GitHub session.
    expect(
      (await call("DELETE", "/api/user/github", { token: user.token })).status,
    ).toBe(204);
    const after = await call("GET", "/api/user", {
      headers: { cookie: session },
    });
    expect(after.status).toBe(401);
    expect(
      (await call("DELETE", "/api/user/github", { token: user.token })).status,
    ).toBe(404);
  });

  it("keeps an account to one user", async () => {
    const first = await createUser();
    const second = await createUser();
    const github = account();
    expect((await link(first, github)).headers.get("location")).toBe(
      "/settings?done=linked",
    );
    expect((await link(second, github)).headers.get("location")).toBe(
      "/settings?error=github-taken",
    );
    // Relinking another account releases the first.
    const other = account();
    expect((await link(first, other)).headers.get("location")).toBe(
      "/settings?done=linked",
    );
    expect((await link(second, github)).headers.get("location")).toBe(
      "/settings?done=linked",
    );
  });

  it("unlinks from the settings page's form", async () => {
    const user = await createUser();
    await link(user, account());
    const session = await sessionOf(user);
    const crossSite = await call("POST", "/login/oauth/github/unlink", {
      headers: { origin: "https://evil.test", cookie: header(session) },
    });
    expect(crossSite.status).toBe(403);
    const unlinked = await call("POST", "/login/oauth/github/unlink", {
      headers: { origin: BASE, cookie: header(session) },
    });
    expect(unlinked.status).toBe(303);
    expect(unlinked.headers.get("location")).toBe("/settings?done=unlinked");
    const shown = await call("GET", "/api/user/github", { token: user.token });
    expect(((await shown.json()) as { account: unknown }).account).toBeNull();
  });

  it("binds a flow to the browser that started it", async () => {
    const user = await createUser();
    const github = account();
    await link(user, github);
    const flow = await started(await call("GET", "/login/oauth/github"));
    // Another state, no cookie, or a forged cookie.
    const expired = "/login?error=github-expired";
    expect(
      (await callback(flow, github, {}, { state: "x" })).headers.get(
        "location",
      ),
    ).toBe(expired);
    const bare = await call(
      "GET",
      `/login/oauth/callback?code=1&state=${flow.state}`,
    );
    expect(bare.headers.get("location")).toBe(expired);
    const forged = {
      ...flow,
      cookies: { ore_oauth: `${flow.cookies["ore_oauth"]}x` },
    };
    expect((await callback(forged, github)).headers.get("location")).toBe(
      expired,
    );
    // A code GitHub refuses, and a person who declined.
    expect(
      (await callback(flow, github, {}, { code: "nope" })).headers.get(
        "location",
      ),
    ).toBe("/login?error=github-failed");
    const declined = await call(
      "GET",
      `/login/oauth/callback?error=access_denied&state=${flow.state}`,
      { headers: { cookie: header(flow.cookies) } },
    );
    expect(declined.headers.get("location")).toBe("/login?error=github-denied");
  });

  it("links only for the user still signed in", async () => {
    const user = await createUser();
    const session = await sessionOf(user);
    const flow = await started(
      await call("POST", "/login/oauth/github/link", {
        headers: { origin: BASE, cookie: header(session) },
      }),
    );
    // Back without the session (signed out meanwhile).
    const response = await callback(flow, account());
    expect(response.headers.get("location")).toBe(
      "/login?error=github-expired&next=%2Fsettings",
    );
    // Starting a link needs a session, from ore's own page.
    const anonymous = await call("POST", "/login/oauth/github/link", {
      headers: { origin: BASE },
    });
    expect(anonymous.headers.get("location")).toBe("/login?next=%2Fsettings");
    const crossSite = await call("POST", "/login/oauth/github/link", {
      headers: { origin: "https://evil.test", cookie: header(session) },
    });
    expect(crossSite.status).toBe(403);
  });
});
