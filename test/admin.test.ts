// Administration: site administrators list users, make and unmake
// administrators, suspend (revoking everything) and restore (with a new
// token); nobody changes their own standing; others are refused.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { BASE, call, createUser, type TestUser } from "./helpers/api";

const strata = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
const catalog = new Catalog(strata);

const FORM = "application/x-www-form-urlencoded";

async function allUsers(
  admin: TestUser,
): Promise<{ id: string; login: string }[]> {
  const out: { id: string; login: string }[] = [];
  let after: string | null = null;
  do {
    const response = await call(
      "GET",
      `/api/admin/users${after === null ? "" : `?after=${after}`}`,
      { token: admin.token },
    );
    expect(response.status).toBe(200);
    const page = (await response.json()) as {
      users: { id: string; login: string }[];
      next: string | null;
    };
    out.push(...page.users);
    after = page.next;
  } while (after !== null);
  return out;
}

describe("administration", () => {
  it("is for site administrators with an admin-scoped token", async () => {
    const user = await createUser();
    const admin = await createUser(true);
    expect(
      (await call("GET", "/api/admin/status", { token: user.token })).status,
    ).toBe(403);
    const write = (await (
      await call("POST", "/api/user/tokens", {
        token: admin.token,
        body: { label: "w", scope: "write", expiresInDays: 1 },
      })
    ).json()) as { token: string };
    expect(
      (await call("GET", "/api/admin/status", { token: write.token })).status,
    ).toBe(403);
    const status = await call("GET", "/api/admin/status", {
      token: admin.token,
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      github: true,
      signup: false,
      email: null,
    });
    // The operator too.
    expect(
      (await call("GET", "/api/admin/status", { admin: true })).status,
    ).toBe(200);
  });

  it("lists every user made", async () => {
    const admin = await createUser(true);
    const made = await createUser();
    const ids = (await allUsers(admin)).map((user) => user.id);
    expect(ids).toContain(made.login);
    expect(ids).toContain(admin.login);
    // In order of the accounts' ids (logins), which renames keep.
    expect([...ids].sort()).toEqual(ids);
  });

  it("lists an account from before the directory on its next request", async () => {
    const admin = await createUser(true);
    const old = await createUser();
    // As it was before the directory: no entry, no mark.
    await catalog.updateUser(old.login, (current) => {
      const { listed: _listed, ...rest } = current;
      return rest;
    });
    await strata.delete(`{ore:directory}:user:${old.login}`);
    expect((await allUsers(admin)).map((user) => user.login)).not.toContain(
      old.login,
    );
    expect((await call("GET", "/api/user", { token: old.token })).status).toBe(
      200,
    );
    expect((await allUsers(admin)).map((user) => user.login)).toContain(
      old.login,
    );
    expect((await catalog.getUser(old.login))?.listed).toBe(true);
  });

  it("makes and unmakes administrators, never oneself", async () => {
    const admin = await createUser(true);
    const user = await createUser();
    const promoted = await call("PATCH", `/api/admin/users/${user.login}`, {
      token: admin.token,
      body: { siteAdmin: true },
    });
    expect(await promoted.json()).toMatchObject({ siteAdmin: true });
    expect(
      (await call("GET", "/api/admin/status", { token: user.token })).status,
    ).toBe(200);
    expect(
      (
        await call("PATCH", `/api/admin/users/${admin.login}`, {
          token: admin.token,
          body: { siteAdmin: false },
        })
      ).status,
    ).toBe(409);
    await call("PATCH", `/api/admin/users/${user.login}`, {
      token: admin.token,
      body: { siteAdmin: false },
    });
    expect(
      (await call("GET", "/api/admin/status", { token: user.token })).status,
    ).toBe(403);
  });

  it("suspends, revoking everything, and restores with a new token", async () => {
    const admin = await createUser(true);
    const user = await createUser();
    // An address set and verified before the suspension (perhaps by an
    // intruder the suspension cuts off).
    await catalog.updateEmailSettings(user.login, (current) => ({
      ...current,
      address: "someone@example.test",
      verifiedAt: new Date().toISOString(),
    }));
    const suspended = await call(
      "POST",
      `/api/admin/users/${user.login}/suspend`,
      { token: admin.token },
    );
    expect(await suspended.json()).toMatchObject({
      suspended: { by: admin.login },
    });
    expect((await call("GET", "/api/user", { token: user.token })).status).toBe(
      401,
    );
    // Nothing made since works while suspended: not even the operator's
    // token route.
    expect(
      (
        await call("POST", `/admin/users/${user.login}/tokens`, {
          admin: true,
          body: {},
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("POST", `/api/admin/users/${admin.login}/suspend`, {
          token: admin.token,
        })
      ).status,
    ).toBe(409);
    const restored = await call(
      "POST",
      `/api/admin/users/${user.login}/restore`,
      { token: admin.token },
    );
    const body = (await restored.json()) as {
      token: string;
      user: { suspended: unknown };
    };
    expect(body.user.suspended).toBeNull();
    // The old token stays revoked; the new one works.
    expect((await call("GET", "/api/user", { token: user.token })).status).toBe(
      401,
    );
    expect((await call("GET", "/api/user", { token: body.token })).status).toBe(
      200,
    );
    // The address from before is gone: mail waits for one verified again.
    expect(
      await (
        await call("GET", "/api/user/email", { token: body.token })
      ).json(),
    ).toMatchObject({ address: null, verifiedAt: null });
    expect(
      (
        await call("POST", `/api/admin/users/${user.login}/restore`, {
          token: admin.token,
        })
      ).status,
    ).toBe(409);
  });

  it("works from the admin page's forms", async () => {
    const admin = await createUser(true);
    const user = await createUser();
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: admin.token }).toString(),
    });
    const cookie = login.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const page = await call("GET", "/settings/admin", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Administration");
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: Record<string, string> = {}) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    expect(
      (await post(`/settings/admin/users/${user.login}/suspend`)).headers.get(
        "location",
      ),
    ).toBe("/settings/admin?done=suspended");
    const restored = await post(`/settings/admin/users/${user.login}/restore`);
    expect(restored.headers.get("location")).toBe("/settings/new-token");
    const flash = restored.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const shown = await call("GET", "/settings/new-token", {
      headers: { cookie: `${cookie}; ${flash}` },
    });
    const text = await shown.text();
    expect(text).toContain(`Token for ${user.login}`);
    const token = /value="(ore_[^"]+)"/.exec(text)?.[1] ?? "";
    expect((await call("GET", "/api/user", { token })).status).toBe(200);
  });
});
