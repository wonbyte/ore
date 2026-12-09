import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hashPatSecret, mintPat, type PatRecord } from "../src/auth/pat";
import { Catalog } from "../src/catalog/catalog";
import { keys } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { call, createRepo, createUser, unique } from "./helpers/api";

describe("health and routing", () => {
  it("answers health without credentials and carries a request id", async () => {
    const response = await call("GET", "/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toMatch(/[0-9a-f-]{36}/);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("maps unknown routes and wrong methods to JSON errors", async () => {
    const missing = await call("GET", "/api/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "not_found" });
    const wrongMethod = await call("DELETE", "/health");
    expect(wrongMethod.status).toBe(400);
  });

  it("continues a well-formed caller request id", async () => {
    const response = await call("GET", "/health", {
      headers: { "x-request-id": "client-abc-123" },
    });
    expect(response.headers.get("x-request-id")).toBe("client-abc-123");
  });
});

describe("users and tokens", () => {
  it("creates users with the operator token only", async () => {
    expect(
      (await call("POST", "/admin/users", { body: { login: unique("u") } }))
        .status,
    ).toBe(401);
    expect(
      (
        await call("POST", "/admin/users", {
          token: "Bearer nope",
          body: { login: unique("u") },
        })
      ).status,
    ).toBe(401);
    const bad = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "Not Valid" },
    });
    expect(bad.status).toBe(422);
    const user = await createUser();
    const me = await call("GET", "/api/user", { token: user.token });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { login: user.login, siteAdmin: false },
      token: { scope: "admin", label: "initial" },
    });
    const again = await call("POST", "/admin/users", {
      admin: true,
      body: { login: user.login },
    });
    expect(again.status).toBe(409);
  });

  it("refuses malformed, unknown and tampered tokens", async () => {
    const user = await createUser();
    expect((await call("GET", "/api/user", { token: "garbage" })).status).toBe(
      401,
    );
    const tampered = `${user.token.slice(0, -1)}${user.token.endsWith("a") ? "b" : "a"}`;
    expect((await call("GET", "/api/user", { token: tampered })).status).toBe(
      401,
    );
    expect(
      (
        await call("GET", "/api/user", {
          token: `ore_${"a".repeat(16)}_${"b".repeat(40)}`,
        })
      ).status,
    ).toBe(401);
    expect((await call("GET", "/api/user")).status).toBe(401);
  });

  it("mints scoped tokens, lists and deletes them, and caps scope at admin tokens", async () => {
    const user = await createUser();
    const created = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { label: "ci", scope: "read", expiresInDays: 30 },
    });
    expect(created.status).toBe(201);
    const read = (await created.json()) as {
      token: string;
      id: string;
      expiresAt: string;
    };
    expect(read.expiresAt).toBeTypeOf("string");

    // A read token can identify itself but cannot mint or delete tokens.
    expect((await call("GET", "/api/user", { token: read.token })).status).toBe(
      200,
    );
    expect(
      (
        await call("POST", "/api/user/tokens", {
          token: read.token,
          body: { scope: "admin" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("DELETE", `/api/user/tokens/${read.id}`, {
          token: read.token,
        })
      ).status,
    ).toBe(403);

    const list = (await (
      await call("GET", "/api/user/tokens", { token: user.token })
    ).json()) as { tokens: { id: string }[] };
    expect(list.tokens.map((token) => token.id)).toContain(read.id);
    expect(
      (
        await call("DELETE", `/api/user/tokens/${read.id}`, {
          token: user.token,
        })
      ).status,
    ).toBe(204);
    expect((await call("GET", "/api/user", { token: read.token })).status).toBe(
      401,
    );
    expect(
      (
        await call("DELETE", `/api/user/tokens/${read.id}`, {
          token: user.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("POST", "/api/user/tokens", {
          token: user.token,
          body: { scope: "write", expiresInDays: 0 },
        })
      ).status,
    ).toBe(422);
  });
});

describe("token lifetimes", () => {
  it("never lets a token outlive the token that minted it", async () => {
    const user = await createUser();
    // A short-lived admin token, as one might hand to CI.
    const shortLived = (await (
      await call("POST", "/api/user/tokens", {
        token: user.token,
        body: { scope: "admin", expiresInDays: 1 },
      })
    ).json()) as { token: string; expiresAt: string };
    const parentExpiry = Date.parse(shortLived.expiresAt);

    const noExpiry = await call("POST", "/api/user/tokens", {
      token: shortLived.token,
      body: { scope: "admin" },
    });
    expect(noExpiry.status).toBe(201);
    const child = (await noExpiry.json()) as { expiresAt: string | null };
    expect(child.expiresAt).not.toBeNull();
    expect(Date.parse(child.expiresAt as string)).toBeLessThanOrEqual(
      parentExpiry,
    );

    const longer = (await (
      await call("POST", "/api/user/tokens", {
        token: shortLived.token,
        body: { scope: "read", expiresInDays: 365 },
      })
    ).json()) as { expiresAt: string };
    expect(Date.parse(longer.expiresAt)).toBeLessThanOrEqual(parentExpiry);

    // A non-expiring parent may still mint a non-expiring token.
    const permanent = (await (
      await call("POST", "/api/user/tokens", {
        token: user.token,
        body: { scope: "read" },
      })
    ).json()) as { expiresAt: string | null };
    expect(permanent.expiresAt).toBeNull();
  });
});

describe("repositories", () => {
  it("creates, reads, updates, lists and deletes a repository", async () => {
    const user = await createUser();
    const name = unique("r");
    const created = await call("POST", "/api/repos", {
      token: user.token,
      body: { name, description: "d", visibility: "public" },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      owner: user.login,
      name,
      visibility: "public",
      defaultBranch: "main",
      cloneUrl: `http://localhost:8787/${user.login}/${name}.git`,
      yourRole: "admin",
    });
    expect(
      (await call("POST", "/api/repos", { token: user.token, body: { name } }))
        .status,
    ).toBe(409);
    expect(
      (
        await call("POST", "/api/repos", {
          token: user.token,
          body: { name: "bad--name" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("POST", "/api/repos", {
          token: user.token,
          body: { name: "x", defaultBranch: "a..b" },
        })
      ).status,
    ).toBe(422);

    const patched = await call("PATCH", `/api/repos/${user.login}/${name}`, {
      token: user.token,
      body: { description: "e", visibility: "private" },
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      description: "e",
      visibility: "private",
    });

    const listed = (await (
      await call("GET", `/api/owners/${user.login}/repos`, {
        token: user.token,
      })
    ).json()) as { repos: { name: string }[] };
    expect(listed.repos.map((repo) => repo.name)).toEqual([name]);

    expect(
      (
        await call("DELETE", `/api/repos/${user.login}/${name}`, {
          token: user.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await call("GET", `/api/repos/${user.login}/${name}`, {
          token: user.token,
        })
      ).status,
    ).toBe(404);
    expect((await call("GET", `/api/repos/${user.login}/${name}`)).status).toBe(
      401,
    );
  });

  it("hides private repositories from outsiders and shows public ones to anyone", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const priv = await createRepo(owner);
    const pub = await createRepo(owner, unique("p"), { visibility: "public" });
    expect(
      (
        await call("GET", `/api/repos/${owner.login}/${priv}`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call("GET", `/api/repos/${owner.login}/${priv}`)).status,
    ).toBe(401);
    const anonymous = await call("GET", `/api/repos/${owner.login}/${pub}`);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({ yourRole: "read" });
    expect(
      (
        await call("PATCH", `/api/repos/${owner.login}/${pub}`, {
          token: outsider.token,
          body: { description: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${pub}`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(403);
    const listed = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: outsider.token,
      })
    ).json()) as { repos: { name: string }[] };
    expect(listed.repos.map((repo) => repo.name)).toEqual([pub]);
  });

  it("manages collaborators and branch rules", async () => {
    const owner = await createUser();
    const collaborator = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    expect(
      (
        await call("PUT", `${path}/collaborators/nobody`, {
          token: owner.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", `${path}/collaborators/${collaborator.login}`, {
          token: owner.token,
          body: { role: "write" },
        })
      ).status,
    ).toBe(200);
    const seen = await call("GET", path, { token: collaborator.token });
    expect(await seen.json()).toMatchObject({ yourRole: "write" });
    expect(
      (
        await call("PUT", `${path}/branch-rules`, {
          token: collaborator.token,
          body: { rules: [] },
        })
      ).status,
    ).toBe(403);

    const rules = {
      rules: [
        { pattern: "main", requiredRole: "admin" },
        { pattern: "release/*", allowDelete: true },
      ],
    };
    expect(
      (
        await call("PUT", `${path}/branch-rules`, {
          token: owner.token,
          body: rules,
        })
      ).status,
    ).toBe(200);
    expect(
      await (
        await call("GET", `${path}/branch-rules`, { token: collaborator.token })
      ).json(),
    ).toEqual(rules);
    expect(
      (
        await call("PUT", `${path}/branch-rules`, {
          token: owner.token,
          body: { rules: [{ pattern: "a*b" }] },
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await call("DELETE", `${path}/collaborators/${collaborator.login}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", path, { token: collaborator.token })).status,
    ).toBe(404);
  });

  it("lets organisation admins create repositories under the organisation", async () => {
    const founder = await createUser();
    const member = await createUser();
    const org = unique("org");
    expect(
      (
        await call("POST", "/api/orgs", {
          token: founder.token,
          body: { name: org },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/api/orgs", {
          token: founder.token,
          body: { name: org },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("POST", "/api/repos", {
          token: member.token,
          body: { owner: org, name: "app" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", "/api/repos", {
          token: founder.token,
          body: { owner: org, name: "app" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
          token: member.token,
          body: { role: "member" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
          token: founder.token,
          body: { role: "member" },
        })
      ).status,
    ).toBe(200);
    expect(
      await (
        await call("GET", `/api/repos/${org}/app`, { token: member.token })
      ).json(),
    ).toMatchObject({ yourRole: "write" });
    expect(
      (
        await call("DELETE", `/api/orgs/${org}/members/${founder.login}`, {
          token: founder.token,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("DELETE", `/api/orgs/${org}/members/${member.login}`, {
          token: founder.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", `/api/repos/${org}/app`, { token: member.token }))
        .status,
    ).toBe(404);
  });

  it("caps a user's role at the token's scope", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const readToken = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "read" },
      })
    ).json()) as { token: string };
    expect(
      await (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: readToken.token,
        })
      ).json(),
    ).toMatchObject({ yourRole: "read" });
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${name}`, {
          token: readToken.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", "/api/repos", {
          token: readToken.token,
          body: { name: "other" },
        })
      ).status,
    ).toBe(403);
  });
});

describe("repository lifecycle", () => {
  it("does not carry access, rules or history over to a re-created repository", async () => {
    const owner = await createUser();
    const friend = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${path}/collaborators/${friend.login}`, {
      token: owner.token,
      body: { role: "admin" },
    });
    await call("PUT", `${path}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    expect(
      await (await call("GET", path, { token: friend.token })).json(),
    ).toMatchObject({ yourRole: "admin" });

    expect((await call("DELETE", path, { token: owner.token })).status).toBe(
      204,
    );
    expect(
      (
        await call("POST", "/api/repos", {
          token: owner.token,
          body: { name, visibility: "private" },
        })
      ).status,
    ).toBe(201);

    expect((await call("GET", path, { token: friend.token })).status).toBe(404);
    expect(
      await (
        await call("GET", `${path}/branch-rules`, { token: owner.token })
      ).json(),
    ).toEqual({ rules: [] });
    expect(
      await (
        await call("GET", `${path}/collaborators`, { token: owner.token })
      ).json(),
    ).toEqual({ collaborators: [] });
  });

  it("lists organisation members to members only and keeps an admin", async () => {
    const founder = await createUser();
    const outsider = await createUser();
    const org = unique("org");
    await call("POST", "/api/orgs", {
      token: founder.token,
      body: { name: org },
    });
    const members = await call("GET", `/api/orgs/${org}/members`, {
      token: founder.token,
    });
    expect(await members.json()).toEqual({
      members: [{ login: founder.login, role: "admin", twoFactor: false }],
    });
    expect(
      (await call("GET", `/api/orgs/${org}/members`, { token: outsider.token }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${founder.login}`, {
          token: founder.token,
          body: { role: "member" },
        })
      ).status,
    ).toBe(422);
  });

  it("refuses a duplicate create and keeps a single listing", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    // A second create of the same name is refused and leaves one listing.
    expect(
      (await call("POST", "/api/repos", { token: owner.token, body: { name } }))
        .status,
    ).toBe(409);
    const listed = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: owner.token,
      })
    ).json()) as { repos: { name: string }[] };
    expect(listed.repos.map((repo) => repo.name)).toEqual([name]);
  });
});

describe("operator token recovery", () => {
  const db = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
  const catalog = new Catalog(db);

  // Writes a token straight into the catalog, to stage states the API
  // cannot produce on demand (a late mint, an old record).
  async function plantToken(
    login: string,
    fields: Partial<PatRecord>,
  ): Promise<{ token: string; id: string }> {
    const minted = mintPat();
    await catalog.createPat({
      id: minted.id,
      login,
      label: "planted",
      scope: "admin",
      hash: await hashPatSecret(env.PAT_PEPPER, minted.secret),
      createdAt: new Date().toISOString(),
      expiresAt: null,
      ...fields,
    });
    return { token: minted.token, id: minted.id };
  }

  function issue(login: string, body: unknown = {}): Promise<Response> {
    return call("POST", `/admin/users/${login}/tokens`, { admin: true, body });
  }

  async function status(token: string): Promise<number> {
    return (await call("GET", "/api/user", { token })).status;
  }

  it("is for the operator token only, and only for valid logins", async () => {
    const user = await createUser();
    const path = `/admin/users/${user.login}/tokens`;
    expect((await call("POST", path, { body: {} })).status).toBe(401);
    // A user's own admin-scoped token is not the operator token.
    expect(
      (await call("POST", path, { token: user.token, body: {} })).status,
    ).toBe(401);
    expect((await issue("nobody-at-all")).status).toBe(404);
    // A login that could alter a catalog key's hash tag names no user.
    expect(
      (
        await call("POST", "/admin/users/a%7D%3Aprofile/tokens", {
          admin: true,
          body: {},
        })
      ).status,
    ).toBe(404);
  });

  it("issues a working admin token by default and keeps existing tokens", async () => {
    const user = await createUser();
    const response = await issue(user.login);
    expect(response.status).toBe(201);
    const issued = (await response.json()) as {
      token: string;
      scope: string;
      expiresAt: string | null;
      label: string;
      revokedBefore: string | null;
    };
    expect(issued).toMatchObject({
      scope: "admin",
      expiresAt: null,
      label: "issued by operator",
      revokedBefore: null,
    });
    expect(await status(issued.token)).toBe(200);
    expect(
      (
        await call("POST", "/api/user/tokens", {
          token: issued.token,
          body: { scope: "read" },
        })
      ).status,
    ).toBe(201);
    expect(await status(user.token)).toBe(200);
  });

  it("honours scope, expiry and label", async () => {
    const user = await createUser();
    const issued = (await (
      await issue(user.login, {
        scope: "read",
        expiresInDays: 7,
        label: "laptop",
      })
    ).json()) as { scope: string; expiresAt: string; label: string };
    expect(issued.scope).toBe("read");
    expect(issued.label).toBe("laptop");
    const days = (Date.parse(issued.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
  });

  it("revokes every existing token and cleans up their records", async () => {
    const user = await createUser();
    const extra = (await (
      await call("POST", "/api/user/tokens", {
        token: user.token,
        body: { scope: "read" },
      })
    ).json()) as { token: string; id: string };
    const response = await issue(user.login, { revokeExisting: true });
    expect(response.status).toBe(201);
    const issued = (await response.json()) as {
      token: string;
      id: string;
      revokedBefore: string;
      removedTokenIds: string[];
      cleanupFailedTokenIds: string[];
    };
    expect(issued.revokedBefore).toEqual(expect.any(String));
    expect(issued.removedTokenIds).toHaveLength(2);
    expect(issued.removedTokenIds).toContain(extra.id);
    expect(issued.cleanupFailedTokenIds).toEqual([]);
    expect(await status(user.token)).toBe(401);
    expect(await status(extra.token)).toBe(401);
    expect(await status(issued.token)).toBe(200);
    const listed = (await (
      await call("GET", "/api/user/tokens", { token: issued.token })
    ).json()) as { tokens: { id: string }[] };
    expect(listed.tokens.map((token) => token.id)).toEqual([issued.id]);
  });

  it("revokes tokens a leaked token mints even after the revocation", async () => {
    const user = await createUser();
    const leaked = (await (
      await call("GET", "/api/user", { token: user.token })
    ).json()) as { token: { createdAt: string } };
    await issue(user.login, { revokeExisting: true });
    // A mint that authenticated before the cutoff but was written after it:
    // created later, yet its lineage is the leaked token's.
    const late = await plantToken(user.login, {
      createdAt: new Date().toISOString(),
      lineageAt: leaked.token.createdAt,
    });
    expect(await status(late.token)).toBe(401);
    expect(
      await (await call("GET", "/api/user", { token: late.token })).json(),
    ).toMatchObject({ reason: "revoked token" });
  });

  it("gives tokens minted by the recovered token the new lineage", async () => {
    const user = await createUser();
    const fresh = (await (
      await issue(user.login, { revokeExisting: true })
    ).json()) as { token: string };
    const child = (await (
      await call("POST", "/api/user/tokens", {
        token: fresh.token,
        body: { scope: "write" },
      })
    ).json()) as { token: string };
    expect(await status(child.token)).toBe(200);
  });

  it("treats records written before lineage existed by their creation time", async () => {
    const user = await createUser();
    const old = await plantToken(user.login, {
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await status(old.token)).toBe(200);
    await issue(user.login, { revokeExisting: true });
    expect(await status(old.token)).toBe(401);
  });

  it("hides revoked records the cleanup missed from the token list", async () => {
    const user = await createUser();
    const fresh = (await (
      await issue(user.login, { revokeExisting: true })
    ).json()) as { token: string; id: string };
    // A record that survived cleanup: it is invalid and must not be listed.
    await plantToken(user.login, { createdAt: "2026-01-01T00:00:00.000Z" });
    const listed = (await (
      await call("GET", "/api/user/tokens", { token: fresh.token })
    ).json()) as { tokens: { id: string }[] };
    expect(listed.tokens.map((token) => token.id)).toEqual([fresh.id]);
  });

  it("recovers a user at the token limit when revoking", async () => {
    const user = await createUser();
    // Fill the list to the limit with ids that have no record, as crashed
    // creations would leave behind.
    const current = await db.get(keys.userPats(user.login));
    const ids = JSON.parse(current?.value ?? "[]") as string[];
    const filler = Array.from(
      { length: 100 - ids.length },
      (_, index) => `dangling${index}`,
    );
    await db.put(
      keys.userPats(user.login),
      JSON.stringify([...ids, ...filler]),
      { ifMatch: current?.version ?? 0 },
    );

    expect((await issue(user.login)).status).toBe(422);
    const response = await issue(user.login, { revokeExisting: true });
    expect(response.status).toBe(201);
    const issued = (await response.json()) as { id: string; token: string };
    expect(
      JSON.parse((await db.get(keys.userPats(user.login)))?.value ?? "[]"),
    ).toEqual([issued.id]);
    expect(await status(issued.token)).toBe(200);
  });

  it("trims an id with no record when it is deleted", async () => {
    const user = await createUser();
    const current = await db.get(keys.userPats(user.login));
    const ids = JSON.parse(current?.value ?? "[]") as string[];
    await db.put(keys.userPats(user.login), JSON.stringify([...ids, "ghost"]), {
      ifMatch: current?.version ?? 0,
    });
    // Nothing to revoke, so 404, but the list no longer carries the ghost.
    expect(
      (await call("DELETE", "/api/user/tokens/ghost", { token: user.token }))
        .status,
    ).toBe(404);
    expect(
      JSON.parse((await db.get(keys.userPats(user.login)))?.value ?? "[]"),
    ).toEqual(ids);
  });

  it("refuses invalid logins on the other :login routes too", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    expect(
      (
        await call(
          "PUT",
          `/api/repos/${owner.login}/${name}/collaborators/Bad%7Dlogin`,
          { token: owner.token, body: { role: "read" } },
        )
      ).status,
    ).toBe(404);
  });

  it("validates its input", async () => {
    const user = await createUser();
    for (const body of [
      { scope: "root" },
      { expiresInDays: 0 },
      { expiresInDays: 400 },
      { expiresInDays: 1.5 },
      { revokeExisting: "yes" },
      { label: "x".repeat(101) },
    ]) {
      expect((await issue(user.login, body)).status, JSON.stringify(body)).toBe(
        422,
      );
    }
  });
});
