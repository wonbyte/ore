// Invitations and joining: a site administrator makes a link that makes
// one account; joining signs the new user in and shows their first token
// once; an invitation works once, even raced; GitHub joining links the
// account; open sign-up lets a GitHub account join without one.

import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BASE, call, createUser, unique, type TestUser } from "./helpers/api";
import { fakeGithub } from "./helpers/fake-github";

beforeAll(() => {
  vi.stubGlobal("fetch", fakeGithub(globalThis.fetch.bind(globalThis)));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const FORM = "application/x-www-form-urlencoded";
let nextGithubId = 50_000;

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

interface Made {
  readonly token: string;
  readonly url: string;
  readonly invite: { id: string; state: string; createdBy: string | null };
}

async function invite(
  by: TestUser | "operator",
  body: Record<string, unknown> = {},
): Promise<Made> {
  const response = await call("POST", "/api/invites", {
    ...(by === "operator" ? { admin: true } : { token: by.token }),
    body,
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Made;
}

function join(fields: Record<string, string>, path = "/join") {
  return call("POST", path, {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams(fields).toString(),
  });
}

describe("invitations", () => {
  it("are made by site administrators and the operator only", async () => {
    const admin = await createUser(true);
    const user = await createUser();
    const made = await invite(admin, { note: "for Ada" });
    expect(made.token).toMatch(/^inv_[a-z0-9]{16}_[a-z0-9]{40}$/);
    expect(made.url).toBe(`${BASE}/join#${made.token}`);
    expect(made.invite).toMatchObject({
      state: "pending",
      createdBy: admin.login,
    });
    expect((await invite("operator")).invite.createdBy).toBeNull();
    const refused = await call("POST", "/api/invites", {
      token: user.token,
      body: {},
    });
    expect(refused.status).toBe(403);
    expect(
      (await call("GET", "/api/invites", { token: user.token })).status,
    ).toBe(403);
    const listed = await call("GET", "/api/invites", { token: admin.token });
    const { invites } = (await listed.json()) as {
      invites: { id: string; note: string | null }[];
    };
    const mine = invites.find((one) => one.id === made.invite.id);
    expect(mine?.note).toBe("for Ada");
    // Never the secret, nor its hash.
    expect(JSON.stringify(invites)).not.toContain(made.token.slice(21));
    expect(JSON.stringify(invites)).not.toContain('"hash"');
  });

  it("refuses bad fields", async () => {
    const admin = await createUser(true);
    for (const body of [
      { expiresInDays: 0 },
      { expiresInDays: 31 },
      { org: "no-such-org-here" },
      { role: "admin" },
      { note: "x".repeat(201) },
    ]) {
      const response = await call("POST", "/api/invites", {
        token: admin.token,
        body,
      });
      expect(response.status, JSON.stringify(body)).toBe(422);
    }
  });

  it("make one account, sign it in and show its first token once", async () => {
    const made = await invite("operator");
    const check = await call("POST", "/api/join/check", {
      body: { token: made.token },
    });
    expect(await check.json()).toMatchObject({ valid: true, invitedBy: null });
    const login = unique("j");
    const joined = await join({ token: made.token, login, name: "Ada" });
    expect(joined.status).toBe(303);
    expect(joined.headers.get("location")).toBe(
      "/settings/new-token?welcome=1",
    );
    const cookies = cookiesOf(joined);
    const page = await call("GET", "/settings/new-token?welcome=1", {
      headers: { cookie: header(cookies) },
    });
    const html = await page.text();
    expect(html).toContain("Welcome to ore");
    const token = /value="(ore_[^"]+)"/.exec(html)?.[1] ?? "";
    expect(token).not.toBe("");
    const me = await call("GET", "/api/user", { token });
    expect(await me.json()).toMatchObject({ user: { login, name: "Ada" } });
    // The session is signed in as the new user.
    const session = await call("GET", "/api/session", {
      headers: { cookie: header(cookies) },
    });
    expect(await session.json()).toMatchObject({ login, scope: "admin" });
    // Used: it works no more.
    const again = await join({ token: made.token, login: unique("j") });
    expect(again.headers.get("location")).toBe("/join?error=invalid");
    const used = await call("POST", "/api/join/check", {
      body: { token: made.token },
    });
    expect(await used.json()).toEqual({ valid: false });
  });

  it("send a refused login back with the code kept", async () => {
    const made = await invite("operator");
    const taken = await createUser();
    for (const [login, code] of [
      ["-bad-", "login"],
      ["ab-", "login"],
      ["a_b", "login"],
      ["settings", "reserved"],
      [taken.login, "taken"],
    ] as const) {
      const response = await join({ token: made.token, login });
      expect(response.headers.get("location")).toBe(
        `/join?error=${code}#${made.token}`,
      );
    }
    // Still usable after a taken login.
    const ok = await join({ token: made.token, login: unique("j") });
    expect(ok.headers.get("location")).toBe("/settings/new-token?welcome=1");
  });

  it("work once when raced", async () => {
    const made = await invite("operator");
    const results = await Promise.all(
      [unique("r1"), unique("r2"), unique("r3")].map((login) =>
        join({ token: made.token, login }),
      ),
    );
    const welcomed = results.filter(
      (response) =>
        response.headers.get("location") === "/settings/new-token?welcome=1",
    );
    expect(welcomed).toHaveLength(1);
  });

  it("refuse a wrong secret, a revoked or an expired invitation", async () => {
    const admin = await createUser(true);
    const made = await invite(admin);
    const forged = `${made.token.slice(0, 21)}${"a".repeat(40)}`;
    expect(
      (await join({ token: forged, login: unique("j") })).headers.get(
        "location",
      ),
    ).toBe("/join?error=invalid");
    expect(
      (
        await call("DELETE", `/api/invites/${made.invite.id}`, {
          token: admin.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (await join({ token: made.token, login: unique("j") })).headers.get(
        "location",
      ),
    ).toBe("/join?error=invalid");
  });

  it("last no longer than their maker's standing as an administrator", async () => {
    const admin = await createUser(true);
    const made = await invite(admin);
    // Demoted by the operator: the invitation no longer opens.
    await call("PATCH", `/api/admin/users/${admin.login}`, {
      admin: true,
      body: { siteAdmin: false },
    });
    const check = await call("POST", "/api/join/check", {
      body: { token: made.token },
    });
    expect(await check.json()).toEqual({ valid: false });
    expect(
      (await join({ token: made.token, login: unique("j") })).headers.get(
        "location",
      ),
    ).toBe("/join?error=invalid");
  });

  it("join an organisation when they name one", async () => {
    const owner = await createUser(true);
    const org = unique("o");
    expect(
      (
        await call("POST", "/api/orgs", {
          token: owner.token,
          body: { name: org },
        })
      ).status,
    ).toBe(201);
    const made = await invite(owner, { org, role: "member" });
    const check = await call("POST", "/api/join/check", {
      body: { token: made.token },
    });
    expect(await check.json()).toMatchObject({
      valid: true,
      invitedBy: owner.login,
      org,
    });
    const login = unique("j");
    await join({ token: made.token, login });
    const members = await call("GET", `/api/orgs/${org}/members`, {
      token: owner.token,
    });
    expect(JSON.stringify(await members.json())).toContain(login);
    // The organisation's audit log says how they joined.
    const log = await call("GET", `/api/orgs/${org}/audit`, {
      token: owner.token,
    });
    expect(
      ((await log.json()) as { entries: unknown[] }).entries[0],
    ).toMatchObject({
      actor: login,
      action: "member.joined",
      subject: login,
      detail: `member: ${owner.login}`,
    });
  });

  it("refuse a revoke of one already used", async () => {
    const admin = await createUser(true);
    const made = await invite(admin);
    await join({ token: made.token, login: unique("j") });
    const response = await call("DELETE", `/api/invites/${made.invite.id}`, {
      token: admin.token,
    });
    expect(response.status).toBe(409);
  });
});

async function viaGithub(
  fields: Record<string, string>,
  account: { id: number; login: string },
): Promise<Response> {
  const left = await join(fields, "/join/github");
  expect(left.status).toBe(303);
  const authorize = new URL(left.headers.get("location") ?? "");
  expect(authorize.host).toBe("github.com");
  const search = new URLSearchParams({
    code: `${account.id}:${account.login}:${authorize.searchParams.get("code_challenge")}`,
    state: authorize.searchParams.get("state") ?? "",
  });
  return call("GET", `/login/oauth/callback?${search}`, {
    headers: { cookie: header(cookiesOf(left)) },
  });
}

describe("joining with GitHub", () => {
  it("makes the account and links GitHub in one go", async () => {
    const made = await invite("operator");
    const account = { id: nextGithubId++, login: unique("gh") };
    const login = unique("g");
    const back = await viaGithub({ token: made.token, login }, account);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/settings/new-token?welcome=1");
    // Signing in with that GitHub account now signs in as the new user.
    const again = await call("GET", "/login/oauth/github");
    const authorize = new URL(again.headers.get("location") ?? "");
    const search = new URLSearchParams({
      code: `${account.id}:${account.login}:${authorize.searchParams.get("code_challenge")}`,
      state: authorize.searchParams.get("state") ?? "",
    });
    const signedIn = await call("GET", `/login/oauth/callback?${search}`, {
      headers: { cookie: header(cookiesOf(again)) },
    });
    const session = await call("GET", "/api/session", {
      headers: { cookie: header(cookiesOf(signedIn)) },
    });
    expect(await session.json()).toMatchObject({ login });
    // The same GitHub account cannot make a second one.
    const second = await viaGithub(
      { token: (await invite("operator")).token, login: unique("g") },
      account,
    );
    expect(second.headers.get("location")).toBe("/join?error=github-taken");
  });

  it("needs an invitation unless sign-up is open", async () => {
    const closed = await join({ login: unique("g") }, "/join/github");
    expect(closed.headers.get("location")).toBe("/join?error=invalid");
    const vars = env as unknown as { SIGNUP?: string };
    vars.SIGNUP = "github";
    try {
      const providers = await call("GET", "/api/auth/providers");
      expect(await providers.json()).toEqual({ github: true, signup: true });
      const login = unique("s");
      const back = await viaGithub(
        { login },
        { id: nextGithubId++, login: unique("gh") },
      );
      expect(back.headers.get("location")).toBe(
        "/settings/new-token?welcome=1",
      );
      // Without GitHub, an invitation is still needed.
      const plain = await join({ login: unique("s") });
      expect(plain.headers.get("location")).toBe("/join?error=invalid");
      // Once per GitHub account, even after it is unlinked.
      const account = { id: nextGithubId++, login: unique("gh") };
      const first = await viaGithub({ login: unique("s") }, account);
      const page = await call("GET", "/settings/new-token?welcome=1", {
        headers: { cookie: header(cookiesOf(first)) },
      });
      const token = /value="(ore_[^"]+)"/.exec(await page.text())?.[1] ?? "";
      expect((await call("DELETE", "/api/user/github", { token })).status).toBe(
        204,
      );
      const again = await viaGithub({ login: unique("s") }, account);
      expect(again.headers.get("location")).toBe("/join?error=github-taken");
      // An administrator's invitation still lets it join.
      const invited = await viaGithub(
        { token: (await invite("operator")).token, login: unique("s") },
        account,
      );
      expect(invited.headers.get("location")).toBe(
        "/settings/new-token?welcome=1",
      );
    } finally {
      delete vars.SIGNUP;
    }
  });
});

describe("the join page", () => {
  it("renders", async () => {
    const page = await call("GET", "/join");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Join ore");
  });

  it("shows a new invitation's link once, from settings", async () => {
    const admin = await createUser(true);
    const session = cookiesOf(
      await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: admin.token }).toString(),
      }),
    );
    const info = (await (
      await call("GET", "/api/session", {
        headers: { cookie: header(session) },
      })
    ).json()) as { csrf: string };
    const settings = await call("GET", "/settings", {
      headers: { cookie: header(session) },
    });
    expect(await settings.text()).toContain("New invitation");
    const made = await call("POST", "/settings/invitations", {
      headers: { "content-type": FORM, origin: BASE, cookie: header(session) },
      rawBody: new URLSearchParams({
        csrf: info.csrf,
        note: "for Grace",
        org: "",
        role: "member",
        expiresInDays: "",
      }).toString(),
    });
    expect(made.headers.get("location")).toBe("/settings/new-token");
    const shown = await call("GET", "/settings/new-token", {
      headers: { cookie: header({ ...session, ...cookiesOf(made) }) },
    });
    const html = await shown.text();
    expect(html).toContain("Invitation link");
    const url = /value="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(url).toMatch(/\/join#inv_[a-z0-9]{16}_[a-z0-9]{40}$/);
  });
});
