// Exercises the catalog against the fake stratadb through the real service
// binding, so the client's handling of versions, conditions and conflicts
// is what runs in production.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { keys, type RepoRecord, type UserRecord } from "../src/catalog/model";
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
    generation: crypto.randomUUID(),
    state: "active",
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

async function createRepo(record: RepoRecord): Promise<RepoRecord> {
  await catalog.reserveRepoName(record.owner, record.name);
  await catalog.createRepoRecord(record);
  return record;
}

describe("stratadb client", () => {
  it("round-trips values with numeric versions and honours conditions", async () => {
    const key = `{t:${unique("k")}}:v`;
    expect(await client.get(key)).toBeNull();
    const v1 = await client.put(key, "one", { create: true });
    expect(typeof v1).toBe("number");
    await expect(
      client.put(key, "again", { create: true }),
    ).rejects.toBeInstanceOf(StrataConflict);
    expect(await client.get(key)).toEqual({ value: "one", version: v1 });
    await expect(
      client.put(key, "two", { ifMatch: v1 + 1000 }),
    ).rejects.toBeInstanceOf(StrataConflict);
    const v2 = await client.put(key, "two", { ifMatch: v1 });
    expect(v2).toBeGreaterThan(v1);
    await expect(client.delete(key, { ifMatch: v1 })).rejects.toBeInstanceOf(
      StrataConflict,
    );
    await client.delete(key, { ifMatch: v2 });
    expect(await client.get(key)).toBeNull();
  });

  it("commits atomically with numeric read versions, as stratadb requires", async () => {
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
    const current = await client.get(a);
    await client.commit(
      [{ key: a, version: current?.version ?? null }],
      [{ key: b, delete: true }],
    );
    expect(await client.get(b)).toBeNull();
  });

  it("refuses what stratadb would refuse before sending it", async () => {
    await expect(client.put("k".repeat(600), "v")).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(client.put("k", "v".repeat(70_000))).rejects.toMatchObject({
      status: 422,
    });
    const tag = unique("lim");
    const writes = Array.from({ length: 17 }, (_, index) => ({
      key: `{${tag}}:${index}`,
      value: "v",
    }));
    await expect(client.commit([], writes)).rejects.toMatchObject({
      code: "internal",
    });
  });

  it("keeps upstream messages out of client-facing errors", async () => {
    const broken = new StrataClient(
      {
        fetch: async () =>
          Response.json(
            { error: "x", reason: "shard-7 at 10.0.0.3 is sad" },
            { status: 500 },
          ),
      },
      "t",
    );
    const error = (await broken
      .get("{x}:y")
      .catch((caught: unknown) => caught)) as HttpError;
    expect(error.message).not.toMatch(/shard-7/);
    expect(error.detail).toMatch(/shard-7/);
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

  it("stores ore's keys under an ore: hash tag", () => {
    expect(keys.userProfile("greg")).toBe("{ore:user:greg}:profile");
    expect(keys.repoRules({ owner: "o", name: "n", generation: "g" })).toBe(
      "{ore:repo:o/n}:g:rules",
    );
  });

  it("stores tokens under their user and removes them", async () => {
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
    await catalog.createPat({ ...base, id: `t1${login}` });
    await catalog.createPat({ ...base, id: `t2${login}` });
    await expect(
      catalog.createPat({ ...base, id: `t1${login}` }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await catalog.listPats(login)).map((pat) => pat.id)).toEqual([
      `t1${login}`,
      `t2${login}`,
    ]);
    expect(await catalog.deletePat(login, `t1${login}`)).toBe(true);
    expect(await catalog.deletePat(login, `t1${login}`)).toBe(false);
    expect(await catalog.deletePat("someone-else", `t2${login}`)).toBe(false);
    expect((await catalog.listPats(login)).map((pat) => pat.id)).toEqual([
      `t2${login}`,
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
    const priv = await createRepo(repo(owner, "priv"));
    const pub = await createRepo(repo(owner, "pub", "public"));
    await expect(
      catalog.createRepoRecord(repo(owner, "pub")),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await catalog.listRepos(owner)).toEqual(["priv", "pub"]);

    expect(await catalog.resolveRole(priv, null)).toBe("none");
    expect(await catalog.resolveRole(pub, null)).toBe("read");
    expect(await catalog.resolveRole(priv, user(owner))).toBe("admin");
    expect(await catalog.resolveRole(priv, user(other))).toBe("none");
    expect(await catalog.resolveRole(priv, user(other, true))).toBe("admin");
    expect(
      await catalog.resolveRole({ ...pub, state: "deleting" }, user(owner)),
    ).toBe("none");
    await catalog.setCollaborator(priv, reader, "read");
    expect(await catalog.resolveRole(priv, user(reader))).toBe("read");
    await catalog.setCollaborator(priv, reader, null);
    expect(await catalog.resolveRole(priv, user(reader))).toBe("none");

    await catalog.removeRepo(priv);
    expect(await catalog.listRepos(owner)).toEqual(["pub"]);
    expect(await catalog.getRepo(owner, "priv")).toBeNull();
  });

  it("starts a re-created repository with no collaborators, rules or history", async () => {
    const owner = unique("o");
    const friend = unique("f");
    await Promise.all([
      catalog.createUser(user(owner)),
      catalog.createUser(user(friend)),
    ]);
    const first = await createRepo(repo(owner, "same"));
    await catalog.setCollaborator(first, friend, "admin");
    await catalog.setBranchRules(first, {
      rules: [{ pattern: "main", requiredRole: "admin" }],
    });
    await catalog.recordPushes(first, [
      {
        at: "1",
        by: owner,
        ref: "refs/heads/main",
        before: "0",
        after: "1",
        kind: "update",
      },
    ]);
    await catalog.removeRepo(first);

    const second = await createRepo(repo(owner, "same"));
    expect(await catalog.resolveRole(second, user(friend))).toBe("none");
    expect(await catalog.getBranchRules(second)).toEqual({ rules: [] });
    expect(await catalog.listPushes(second)).toEqual([]);
    // A late event for the first incarnation is stale and writes nothing.
    expect(
      await catalog.recordPushes(first, [
        {
          at: "2",
          by: owner,
          ref: "refs/heads/main",
          before: "1",
          after: "2",
          kind: "update",
        },
      ]),
    ).toBe("stale");
    expect(await catalog.listPushes(second)).toEqual([]);
  });

  it("keeps at least one admin in every organisation, atomically", async () => {
    const org = unique("org");
    const admin = unique("a");
    const member = unique("m");
    await Promise.all([
      catalog.createUser(user(admin)),
      catalog.createUser(user(member)),
    ]);
    await catalog.createOrg({ name: org, createdAt: "", createdBy: admin });
    await expect(
      catalog.setMembership(org, admin, "member"),
    ).rejects.toMatchObject({ status: 422 });
    await expect(catalog.setMembership(org, admin, null)).rejects.toMatchObject(
      { status: 422 },
    );
    await catalog.setMembership(org, member, "admin");
    // Two admins demoting each other at once: one of the two must fail.
    const results = await Promise.allSettled([
      catalog.setMembership(org, admin, "member"),
      catalog.setMembership(org, member, "member"),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(Object.values(await catalog.getMembers(org))).toContain("admin");
  });

  it("gives organisation members write and admins admin, collaborators override", async () => {
    const org = unique("org");
    const admin = unique("a");
    const member = unique("m");
    await Promise.all([
      catalog.createUser(user(admin)),
      catalog.createUser(user(member)),
    ]);
    await catalog.createOrg({ name: org, createdAt: "", createdBy: admin });
    const app = await createRepo(repo(org, "app"));
    expect(await catalog.resolveRole(app, user(admin))).toBe("admin");
    expect(await catalog.resolveRole(app, user(member))).toBe("none");
    await catalog.setMembership(org, member, "member");
    expect(await catalog.resolveRole(app, user(member))).toBe("write");
    await catalog.setCollaborator(app, member, "read");
    expect(await catalog.resolveRole(app, user(member))).toBe("read");
    await catalog.setMembership(org, member, null);
    expect(await catalog.resolveRole(app, user(member))).toBe("read");
  });

  it("records pushes and lastPushAt together, bounded by count and size", async () => {
    const owner = unique("p");
    await catalog.createUser(user(owner));
    const r = await createRepo(repo(owner, "r"));
    const record = (n: number, ref = "refs/heads/main") => ({
      at: String(n).padStart(4, "0"),
      by: owner,
      ref,
      before: "0",
      after: String(n),
      kind: "update" as const,
    });
    for (let n = 0; n < 60; n += 10) {
      await catalog.recordPushes(
        r,
        Array.from({ length: 10 }, (_, index) => record(n + 9 - index)),
      );
    }
    const pushes = await catalog.listPushes(r);
    expect(pushes).toHaveLength(50);
    expect(pushes[0]?.after).toBe("59");
    expect((await catalog.getRepo(owner, "r"))?.lastPushAt).toBe("0059");
    // Very long ref names: trimmed by size, never over the value cap.
    const longRef = `refs/heads/${"x".repeat(1500)}`;
    await catalog.recordPushes(
      r,
      Array.from({ length: 50 }, (_, index) =>
        record(100 + index, `${longRef}${index}`),
      ),
    );
    const trimmed = await catalog.listPushes(r);
    expect(
      new TextEncoder().encode(JSON.stringify(trimmed)).byteLength,
    ).toBeLessThanOrEqual(60_000);
    expect(trimmed.length).toBeLessThan(50);
  });

  it("reserves names idempotently and enforces the owner limit before creating anything", async () => {
    const owner = unique("l");
    await catalog.reserveRepoName(owner, "a");
    await catalog.reserveRepoName(owner, "a");
    expect(await catalog.listRepos(owner)).toEqual(["a"]);
    await catalog.releaseRepoName(owner, "a");
    expect(await catalog.listRepos(owner)).toEqual([]);
    // Fill the list directly to the limit, then the next reservation fails.
    const full = `${owner}-full`;
    const names = Array.from({ length: 900 }, (_, index) => `n${index}`);
    await client.put(keys.ownerRepos(full), JSON.stringify(names), {
      create: true,
    });
    await expect(
      catalog.reserveRepoName(full, "one-more"),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("keeps one key per star, newest first, with a count", async () => {
    const owner = unique("o");
    await catalog.createUser(user(owner));
    const target = await createRepo(repo(owner, "target"));
    const [a, b, c] = [unique("a"), unique("b"), unique("c")];
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    await catalog.setStar(target, b, true, at(1));
    await catalog.setStar(target, a, true, at(2));
    await catalog.setStar(target, a, true, at(3));
    await catalog.setStar(target, c, true, at(4));
    expect(await catalog.countStars(target)).toBe(3);
    const first = await catalog.listStargazers(target, null, 2);
    expect(first.logins).toEqual([c, a]);
    expect(first.next).not.toBeNull();
    const second = await catalog.listStargazers(target, first.next, 2);
    expect(second).toEqual({ logins: [b], next: null });
    expect(await catalog.isStarred(target, a)).toBe(true);

    await catalog.setStar(target, a, false);
    await catalog.setStar(target, a, false);
    expect(await catalog.isStarred(target, a)).toBe(false);
    expect(await catalog.countStars(target)).toBe(2);
    expect((await catalog.listStargazers(target, null, 10)).logins).toEqual([
      c,
      b,
    ]);
    // Each user's index follows, newest first, with no cap.
    const indexed = await catalog.listUserStars(c, null, 10);
    expect(indexed.entries.map((entry) => entry.generation)).toEqual([
      target.generation,
    ]);
    expect((await catalog.listUserStars(a, null, 10)).entries).toEqual([]);

    // Deleting the repository deletes every key of its stars.
    await catalog.removeRepo(target);
    expect(
      (await client.list(keys.repoStarPrefix(target), { values: false })).items,
    ).toEqual([]);
    expect(
      (await client.list(keys.repoStarOrder(target), { values: false })).items,
    ).toEqual([]);
    expect(await client.get(keys.repoStarCount(target))).toBeNull();
  });

  it("moves the lists stars used to share to their own keys", async () => {
    const owner = unique("o");
    await catalog.createUser(user(owner));
    const target = await createRepo(repo(owner, "target"));
    const logins = Array.from({ length: 20 }, (_, i) => unique(`g${i}`));
    await client.put(keys.repoStars(target), JSON.stringify(logins));
    // Oldest first in the list: newest first in the listing.
    expect(await catalog.countStars(target)).toBe(20);
    expect(await client.get(keys.repoStars(target))).toBeNull();
    const all: string[] = [];
    let before: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof catalog.listStargazers>> =
        await catalog.listStargazers(target, before, 7);
      all.push(...page.logins);
      before = page.next;
    } while (before !== null);
    expect(all).toEqual([...logins].reverse());
    // A new star counts on from there.
    await catalog.setStar(target, unique("late"), true);
    expect(await catalog.countStars(target)).toBe(21);

    // A user's list of more than the old cap of 250.
    const fan = unique("fan");
    const old = Array.from({ length: 260 }, (_, i) => ({
      owner,
      name: `gone${i}`,
      generation: crypto.randomUUID(),
      at: new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString(),
    }));
    await client.put(keys.userStars(fan), JSON.stringify(old));
    await catalog.setStar(target, fan, true);
    expect(await client.get(keys.userStars(fan))).toBeNull();
    const page = await catalog.listUserStars(fan, null, 3);
    expect(page.entries.map((entry) => entry.name)).toEqual([
      "target",
      "gone259",
      "gone258",
    ]);

    // Pruning drops exactly the entries seen; a star given again since
    // has a new entry, which stays.
    const [, stale] = page.entries;
    await catalog.pruneUserStars(fan, [stale!]);
    expect(
      (await catalog.listUserStars(fan, null, 2)).entries.map((e) => e.name),
    ).toEqual(["target", "gone258"]);
    const [mine] = page.entries;
    await catalog.setStar(target, fan, false);
    await catalog.setStar(target, fan, true, new Date(Date.now() + 1000));
    await catalog.pruneUserStars(fan, [mine!]);
    const now = await catalog.listUserStars(fan, null, 1);
    expect(now.entries.map((e) => e.name)).toEqual(["target"]);
    expect(now.entries[0]!.cursor).not.toBe(mine!.cursor);
  });

  it("keeps milestone indexes right when syncs run late or a milestone is gone", async () => {
    const owner = unique("o");
    await catalog.createUser(user(owner));
    const record = await createRepo(repo(owner, "plans"));
    const at = new Date().toISOString();
    const milestone = (id: string) => ({
      id,
      title: id,
      description: "",
      dueOn: null,
      state: "open" as const,
      createdAt: at,
    });
    await catalog.updateMilestones(record, () => [
      milestone("a"),
      milestone("b"),
      milestone("c"),
    ]);
    const issue = await catalog.createIssue(record, {
      title: "t",
      body: "",
      state: "open",
      author: owner,
      labels: [],
      assignees: [],
      comments: 0,
      createdAt: at,
      updatedAt: at,
      milestone: "a",
    });
    await catalog.syncMilestoneIssue(record, issue.number, undefined);
    const move = (to: string) =>
      catalog.updateIssue(record, issue.number, (current) => ({
        ...current,
        milestone: to,
      }));
    const counts = async () =>
      Promise.all(
        ["a", "b", "c"].map(
          async (id) =>
            (await catalog.getMilestoneIssues(record, id)).map((e) => e.n)
              .length,
        ),
      );
    // a -> b -> c, the second write's sync first, the first one's late.
    await move("b");
    await move("c");
    await catalog.syncMilestoneIssue(record, issue.number, "b");
    await catalog.syncMilestoneIssue(record, issue.number, "a");
    expect(await counts()).toEqual([0, 0, 1]);
    // A deleted milestone's index is not made again.
    await catalog.updateMilestones(record, (current) =>
      current.filter((each) => each.id !== "c"),
    );
    await catalog.deleteMilestoneIssues(record, "c");
    await catalog.updateIssue(record, issue.number, (current) => ({
      ...current,
      state: "closed",
    }));
    await catalog.syncMilestoneIssue(record, issue.number, "c");
    expect(await client.get(keys.milestoneIssues(record, "c"))).toBeNull();
  });
});

describe("forks lists", () => {
  const fork = (at: number) => ({
    ref: { ...repo(unique("f"), "x"), createdAt: new Date(at).toISOString() },
  });

  it("lists any number of forks, newest first, page by page", async () => {
    const source = await createRepo(repo(unique("o"), unique("r")));
    const start = Date.parse("2026-01-01T00:00:00Z");
    // More than the old list could hold.
    const forks = Array.from({ length: 260 }, (_, i) => fork(start + i * 1000));
    for (const { ref } of forks)
      await catalog.addFork(source, ref, ref.createdAt);
    // Adding again changes nothing.
    await catalog.addFork(source, forks[0]!.ref, forks[0]!.ref.createdAt);

    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof catalog.listForks>> =
        await catalog.listForks(source, before, 100);
      seen.push(...page.entries.map((entry) => entry.generation));
      before = page.next;
    } while (before !== null);
    expect(seen).toEqual(forks.map(({ ref }) => ref.generation).reverse());

    expect(await catalog.isForkListed(source, forks[5]!.ref)).toBe(true);
    expect(await catalog.isForkListed(source, fork(start).ref)).toBe(false);

    const first = await catalog.listForks(source, null, 2);
    await catalog.pruneForks(source, first.entries);
    const after = await catalog.listForks(source, null, 1);
    expect(after.entries[0]?.generation).toBe(forks[257]!.ref.generation);
  });

  it("moves a list from before forks had their own keys", async () => {
    const source = await createRepo(repo(unique("o"), unique("r")));
    const old = [
      fork(Date.parse("2025-05-01T00:00:00Z")),
      fork(Date.parse("2025-06-01T00:00:00Z")),
    ];
    await client.put(
      keys.repoForks(source),
      JSON.stringify(
        old.map(({ ref }) => ({
          owner: ref.owner,
          name: ref.name,
          generation: ref.generation,
          // Listed a moment after the fork was made.
          at: new Date(Date.parse(ref.createdAt) + 7).toISOString(),
        })),
      ),
    );
    expect(await catalog.isForkListed(source, old[0]!.ref)).toBe(true);
    expect(await client.get(keys.repoForks(source))).toBeNull();
    const page = await catalog.listForks(source, null, 10);
    expect(page.entries.map((entry) => entry.generation)).toEqual([
      old[1]!.ref.generation,
      old[0]!.ref.generation,
    ]);

    await catalog.removeRepo(source);
    expect((await catalog.listForks(source, null, 10)).entries).toEqual([]);
  });
});
