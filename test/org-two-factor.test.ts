// An organisation that requires two-factor sign-in (src/api/orgtwofactor.ts):
// members and collaborators without it keep their membership but get no
// access from it until they turn it on.

import { describe, expect, it } from "vitest";
import { base32Decode, hotp, timeStep } from "../src/auth/totp";
import { BASE, call, createUser, unique, type TestUser } from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

// Sets up an authenticator app and turns two-factor sign-in on.
async function turnOnTwoFactor(user: TestUser): Promise<void> {
  const setup = await call("GET", "/api/user/totp/setup", {
    token: user.token,
  });
  const started = (await setup.json()) as { secret: string; setup: string };
  const added = await call("POST", "/api/user/totp", {
    token: user.token,
    body: {
      setup: started.setup,
      code: await hotp(base32Decode(started.secret)!, timeStep()),
    },
  });
  expect(added.status).toBe(201);
  const on = await call("PUT", "/api/user/two-factor", {
    token: user.token,
    body: { required: true },
  });
  expect(on.status).toBe(200);
}

async function fixture() {
  const admin = await createUser();
  const member = await createUser();
  const outsider = await createUser();
  const org = unique("o");
  expect(
    (
      await call("POST", "/api/orgs", {
        token: admin.token,
        body: { name: org },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
        token: admin.token,
        body: { role: "member" },
      })
    ).status,
  ).toBe(200);
  const repo = "app";
  expect(
    (
      await call("POST", "/api/repos", {
        token: admin.token,
        body: { owner: org, name: repo, visibility: "private" },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await call(
        "PUT",
        `/api/repos/${org}/${repo}/collaborators/${outsider.login}`,
        { token: admin.token, body: { role: "write" } },
      )
    ).status,
  ).toBeLessThan(300);
  return { admin, member, outsider, org, repo };
}

const require2fa = (org: string, admin: TestUser, required: boolean) =>
  call("PUT", `/api/orgs/${org}/two-factor`, {
    token: admin.token,
    body: { required },
  });

describe("organisations requiring two-factor sign-in", () => {
  it("hold back the access of members and collaborators without it", async () => {
    const { admin, member, outsider, org, repo } = await fixture();
    const repoPath = `/api/repos/${org}/${repo}`;
    expect((await call("GET", repoPath, { token: member.token })).status).toBe(
      200,
    );

    // The admin must have it first.
    let response = await require2fa(org, admin, true);
    expect(response.status).toBe(422);
    await turnOnTwoFactor(admin);
    response = await require2fa(org, admin, "yes" as unknown as boolean);
    expect(response.status).toBe(422);
    response = await require2fa(org, admin, true);
    expect(response.status).toBe(200);

    // The member keeps the membership but nothing else.
    response = await call("GET", `/api/orgs/${org}`, { token: member.token });
    expect(await response.json()).toMatchObject({
      yourRole: "member",
      mayManage: false,
      twoFactorRequired: true,
      twoFactorBlocked: true,
    });
    expect((await call("GET", repoPath, { token: member.token })).status).toBe(
      404,
    );
    expect(
      (await call("GET", repoPath, { token: outsider.token })).status,
    ).toBe(404);
    response = await call("GET", `/api/orgs/${org}/members`, {
      token: member.token,
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { reason: string }).reason).toMatch(
      /requires two-factor sign-in/,
    );
    expect(
      (await call("GET", `/api/orgs/${org}/teams`, { token: member.token }))
        .status,
    ).toBe(403);

    // Admins see who has it.
    response = await call("GET", `/api/orgs/${org}/members`, {
      token: admin.token,
    });
    const { members } = (await response.json()) as {
      members: { login: string; twoFactor?: boolean }[];
    };
    expect(
      Object.fromEntries(members.map((each) => [each.login, each.twoFactor])),
    ).toEqual({ [admin.login]: true, [member.login]: false });
    expect((await call("GET", repoPath, { token: admin.token })).status).toBe(
      200,
    );

    // Turning it on gives the access back.
    await turnOnTwoFactor(member);
    expect((await call("GET", repoPath, { token: member.token })).status).toBe(
      200,
    );

    // The audit log records both changes.
    expect((await require2fa(org, admin, false)).status).toBe(200);
    expect(
      (await call("GET", repoPath, { token: outsider.token })).status,
    ).toBe(200);
    response = await call("GET", `/api/orgs/${org}/audit`, {
      token: admin.token,
    });
    const log = (await response.json()) as { entries: { action: string }[] };
    expect(log.entries.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        "org.two_factor_required",
        "org.two_factor_optional",
      ]),
    );
  });

  it("hold back an admin without it from managing the organisation", async () => {
    const { admin, org } = await fixture();
    const second = await createUser();
    await turnOnTwoFactor(admin);
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${second.login}`, {
          token: admin.token,
          body: { role: "admin" },
        })
      ).status,
    ).toBe(200);
    expect((await require2fa(org, admin, true)).status).toBe(200);
    // The second admin has no two-factor: no managing, not even to lift
    // the rule.
    expect((await require2fa(org, second, false)).status).toBe(403);
    expect(
      (
        await call("POST", "/api/repos", {
          token: second.token,
          body: { owner: org, name: "more" },
        })
      ).status,
    ).toBe(403);
  });

  it("are set from the members page's form", async () => {
    const { admin, org } = await fixture();
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: admin.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (required: string) =>
      call("POST", `/settings/orgs/${org}/two-factor`, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, required }).toString(),
      });
    let response = await post("true");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/settings/orgs/${org}?error=two-factor-yourself`,
    );
    await turnOnTwoFactor(admin);
    response = await post("true");
    expect(response.headers.get("location")).toBe(
      `/settings/orgs/${org}?done=two-factor-on`,
    );
  });
});
