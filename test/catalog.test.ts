// Exercises the catalog against the fake stratadb through the real service
// binding, so the client's handling of versions, conditions and conflicts
// is what runs in production.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import type { RepoRecord, UserRecord } from "../src/catalog/model";
import { StrataClient, StrataConflict } from "../src/catalog/stratadb";
import { HttpError } from "../src/errors";

const client = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
const catalog = new Catalog(client);

function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function user(login: string, siteAdmin = false): UserRecord {
  return {
    login,
    name: login,
    email: `${login}@example.com`,
    createdAt: new Date().toISOString(),
    siteAdmin,
  };
}

function repo(
  owner: string,
  name: string,
  visibility: "public" | "private" = "private",
): RepoRecord {
  const now = new Date().toISOString();
  return {
    owner,
    name,
    description: "",
    visibility,
    defaultBranch: "main",
    artifactsName: `${owner}--${name}`,
    artifactsId: "id",
    artifactsRemote: "http://127.0.0.1/none",
    createdAt: now,
    updatedAt: now,
    lastPushAt: null,
  };
}

describe("stratadb client", () => {
  it("round-trips values with versions and honours conditions", async () => {
    const key = `{t:${unique("k")}}:v`;
    expect(await client.get(key)).toBeNull();
    const v1 = await client.put(key, "one", { create: true });
    await expect(
      client.put(key, "again", { create: true }),
    ).rejects.toBeInstanceOf(StrataConflict);
    const read = await client.get(key);
    expect(read).toEqual({ value: "one", version: v1 });
    await expect(
      client.put(key, "two", { ifMatch: "999" }),
    ).rejects.toBeInstanceOf(StrataConflict);
    const v2 = await client.put(key, "two", { ifMatch: v1 });
    expect(v2).not.toBe(v1);
    await client.delete(key);
    expect(await client.get(key)).toBeNull();
  });

  it("commits atomically with a validated read set", async () => {
    const tag = unique("tx");
    const a = `{${tag}}:a`;
    const b = `{${tag}}:b`;
    await client.commit(
      [{ key: a, version: null }],
      [
        { key: a, value: "1" },
        { key: b, value: "2" },
      ],
    );
    await expect(
      client.commit([{ key: a, version: null }], [{ key: a, value: "x" }]),
    ).rejects.toBeInstanceOf(StrataConflict);
    expect((await client.read([a, b])).items.map((item) => item.value)).toEqual(
      ["1", "2"],
    );
  });

  it("refuses oversized keys and values before sending them", async () => {
    await expect(client.put("k".repeat(600), "v")).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(client.put("k", "v".repeat(70_000))).rejects.toBeInstanceOf(
      HttpError,
    );
  });
});

describe("catalog", () => {
  it("creates users once and reserves their names against organisations", async () => {
    const login = unique("u");
    await catalog.createUser(user(login));
    await expect(catalog.createUser(user(login))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      catalog.createOrg({ name: login, createdAt: "", createdBy: login }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await catalog.getUser(login))?.login).toBe(login);
    expect(await catalog.getOwner(login)).toEqual({
      name: login,
      kind: "user",
    });
  });

  it("stores tokens under their user and removes them transactionally", async () => {
    const login = unique("u");
    await catalog.createUser(user(login));
    const base = {
      login,
      label: "",
      scope: "read" as const,
      hash: "h",
      createdAt: "",
      expiresAt: null,
    };
    await catalog.createPat({ ...base, id: "t1" + login });
    await catalog.createPat({ ...base, id: "t2" + login });
    await expect(
      catalog.createPat({ ...base, id: "t1" + login }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await catalog.listPats(login)).map((pat) => pat.id)).toEqual([
      "t1" + login,
      "t2" + login,
    ]);
    expect(await catalog.deletePat(login, "t1" + login)).toBe(true);
    expect(await catalog.deletePat(login, "t1" + login)).toBe(false);
    expect(await catalog.deletePat("someone-else", "t2" + login)).toBe(false);
    expect((await catalog.listPats(login)).map((pat) => pat.id)).toEqual([
      "t2" + login,
    ]);
  });

  it("lists repositories under their owner and resolves roles", async () => {
    const owner = unique("o");
    const other = unique("x");
    const reader = unique("r");
    await Promise.all([
      catalog.createUser(user(owner)),
      catalog.createUser(user(other)),
      catalog.createUser(user(reader)),
    ]);
    await catalog.createRepo(repo(owner, "priv"));
    await catalog.createRepo(repo(owner, "pub", "public"));
    await expect(catalog.createRepo(repo(owner, "pub"))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await catalog.listRepos(owner)).toEqual(["priv", "pub"]);

    const priv = (await catalog.getRepo(owner, "priv")) as RepoRecord;
    const pub = (await catalog.getRepo(owner, "pub")) as RepoRecord;
    expect(await catalog.resolveRole(priv, null)).toBe("none");
    expect(await catalog.resolveRole(pub, null)).toBe("read");
    expect(await catalog.resolveRole(priv, user(owner))).toBe("admin");
    expect(await catalog.resolveRole(priv, user(other))).toBe("none");
    expect(await catalog.resolveRole(priv, user(other, true))).toBe("admin");
    await catalog.setCollaborator(owner, "priv", {
      login: reader,
      role: "read",
    });
    expect(await catalog.resolveRole(priv, user(reader))).toBe("read");
    await catalog.removeCollaborator(owner, "priv", reader);
    expect(await catalog.resolveRole(priv, user(reader))).toBe("none");

    await catalog.deleteRepo(owner, "priv");
    expect(await catalog.listRepos(owner)).toEqual(["pub"]);
    expect(await catalog.getRepo(owner, "priv")).toBeNull();
  });

  it("gives organisation members write and admins admin", async () => {
    const org = unique("org");
    const admin = unique("a");
    const member = unique("m");
    await Promise.all([
      catalog.createUser(user(admin)),
      catalog.createUser(user(member)),
    ]);
    await catalog.createOrg({ name: org, createdAt: "", createdBy: admin });
    await catalog.createRepo(repo(org, "app"));
    const app = (await catalog.getRepo(org, "app")) as RepoRecord;
    expect(await catalog.resolveRole(app, user(admin))).toBe("admin");
    expect(await catalog.resolveRole(app, user(member))).toBe("none");
    await catalog.setMembership(org, member, "member");
    expect(await catalog.resolveRole(app, user(member))).toBe("write");
    await catalog.setCollaborator(org, "app", { login: member, role: "read" });
    expect(await catalog.resolveRole(app, user(member))).toBe("read");
    await catalog.removeMembership(org, member);
    expect(await catalog.resolveRole(app, user(member))).toBe("read");
  });

  it("keeps a bounded, newest-first push history", async () => {
    const owner = unique("p");
    await catalog.createUser(user(owner));
    await catalog.createRepo(repo(owner, "r"));
    const record = (n: number) => ({
      at: String(n),
      by: owner,
      ref: "refs/heads/main",
      before: "0",
      after: String(n),
      kind: "update" as const,
    });
    for (let n = 0; n < 60; n += 10) {
      await catalog.recordPushes(owner, "r", [
        record(n + 9),
        record(n + 8),
        record(n + 7),
        record(n + 6),
        record(n + 5),
        record(n + 4),
        record(n + 3),
        record(n + 2),
        record(n + 1),
        record(n),
      ]);
    }
    const pushes = await catalog.listPushes(owner, "r");
    expect(pushes).toHaveLength(50);
    expect(pushes[0]?.after).toBe("59");
    expect(pushes[49]?.after).toBe("10");
  });
});
