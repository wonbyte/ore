// Renaming and transferring repositories: records stay at the home, the
// new name answers through an alias, earlier names keep answering.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  artifactsRepoName,
  keys,
  MAX_REPOS_PER_OWNER,
  type NotificationEntry,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { merge } from "../src/events/notify";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface RepoView {
  owner: string;
  name: string;
  fullName: string;
  lastPushAt: string | null;
}

async function push(user: TestUser, path: string, ref: string) {
  const made = await simpleCommit("a.txt", `${ref}\n`, "commit");
  const response = await call("POST", `/${path}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: made.commitOid }],
      made.objects,
      "report-status",
    ),
  });
  await response.arrayBuffer();
  expect(response.status).toBe(200);
}

const view = async (user: TestUser, path: string) => {
  const response = await call("GET", `/api/repos/${path}`, {
    token: user.token,
  });
  return {
    status: response.status,
    body: (response.status === 200
      ? await response.json()
      : null) as RepoView | null,
  };
};

describe("renaming a repository", () => {
  it("keeps its records, and answers by every earlier name", async () => {
    const [owner, writer] = await Promise.all([createUser(), createUser()]);
    const first = await createRepo(owner);
    const from = `${owner.login}/${first}`;
    await call("PUT", `/api/repos/${from}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await push(owner, from, "refs/heads/main");
    const issue = await call("POST", `/api/repos/${from}/issues`, {
      token: writer.token,
      body: { title: "Before the rename" },
    });
    expect(issue.status).toBe(201);
    const rename = (path: string, body: unknown, user = owner) =>
      call("POST", `/api/repos/${path}/rename`, { token: user.token, body });
    // Only admins, and only to a valid, different name.
    expect((await rename(from, { name: "x" }, writer)).status).toBe(403);
    expect((await rename(from, { name: "bad name" })).status).toBe(422);
    expect((await rename(from, { name: first })).status).toBe(422);
    const taken = await createRepo(owner);
    expect((await rename(from, { name: taken })).status).toBe(409);

    const second = unique("r");
    const renamed = await rename(from, { name: second });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      fullName: `${owner.login}/${second}`,
    });
    const to = `${owner.login}/${second}`;
    // The new name and the old one answer for it; its records came along.
    expect((await view(writer, to)).body?.fullName).toBe(to);
    expect((await view(writer, from)).body?.fullName).toBe(to);
    const issues = (await (
      await call("GET", `/api/repos/${to}/issues/1`, { token: writer.token })
    ).json()) as { title: string };
    expect(issues.title).toBe("Before the rename");
    // The owner's list names it once, by its new name.
    const listed = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: owner.token,
      })
    ).json()) as { repos: { name: string }[] };
    const names = listed.repos.map((r) => r.name);
    expect(names).toContain(second);
    expect(names).not.toContain(first);

    // A push by the old URL lands in the same repository, and is recorded.
    await push(writer, from, "refs/heads/after");
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, first)),
    );
    const branches = await waitFor(async () => {
      const response = await call("GET", `/api/repos/${to}/events`, {
        token: writer.token,
      });
      const text = await response.text();
      return text.includes("refs/heads/after") ? text : undefined;
    });
    expect(branches).toContain("refs/heads/after");

    // The name it was created under holds its records: not for others.
    expect(
      (
        await call("POST", "/api/repos", {
          token: owner.token,
          body: { name: first },
        })
      ).status,
    ).toBe(409);
    // Renamed again, the middle name is free for a new repository, and
    // the first still answers for the moved one.
    const third = unique("r");
    expect((await rename(to, { name: third })).status).toBe(200);
    expect(
      (
        await call("POST", "/api/repos", {
          token: owner.token,
          body: { name: second },
        })
      ).status,
    ).toBe(201);
    expect((await view(owner, to)).body?.fullName).toBe(to);
    expect((await view(owner, from)).body?.fullName).toBe(
      `${owner.login}/${third}`,
    );
    // Back to its first name: no alias needed.
    expect(
      (await rename(`${owner.login}/${third}`, { name: first })).status,
    ).toBe(200);
    expect((await view(owner, from)).body?.fullName).toBe(from);
    expect((await view(owner, `${owner.login}/${third}`)).body?.fullName).toBe(
      from,
    );
  });
});

describe("transferring a repository", () => {
  it("moves it to an organisation its admin administers", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const from = `${owner.login}/${name}`;
    const org = unique("org");
    expect(
      (
        await call("POST", "/api/orgs", {
          token: owner.token,
          body: { name: org },
        })
      ).status,
    ).toBe(201);
    const transfer = (body: unknown, user = owner) =>
      call("POST", `/api/repos/${from}/transfer`, { token: user.token, body });
    // Not to another user, nor to an owner that does not exist.
    expect((await transfer({ owner: other.login })).status).toBe(403);
    expect((await transfer({ owner: unique("nobody") })).status).toBe(404);
    expect((await transfer({ owner: org }, other)).status).toBe(404);
    const moved = await transfer({ owner: org });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ fullName: `${org}/${name}` });
    expect((await view(owner, `${org}/${name}`)).body?.fullName).toBe(
      `${org}/${name}`,
    );
    expect((await view(owner, from)).body?.fullName).toBe(`${org}/${name}`);
    // Deleting it frees its names.
    expect(
      (
        await call("DELETE", `/api/repos/${org}/${name}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect((await view(owner, from)).status).toBe(404);
    expect((await view(owner, `${org}/${name}`)).status).toBe(404);
  });
});

describe("the rename and transfer forms", () => {
  it("move the repository and send its old pages to the new name", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const FORM = "application/x-www-form-urlencoded";
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const settings = await call("GET", `/${owner.login}/${name}/settings`, {
      headers: { cookie },
    });
    const page = await settings.text();
    expect(page).toContain(`action="/${owner.login}/${name}/rename"`);
    expect(page).toContain(`action="/${owner.login}/${name}/transfer"`);
    expect(
      (await post(`/${owner.login}/${name}/rename`, { name })).headers.get(
        "location",
      ),
    ).toBe(`/${owner.login}/${name}/settings?error=same-name`);
    const other = await createRepo(owner);
    expect(
      (
        await post(`/${owner.login}/${name}/rename`, { name: other })
      ).headers.get("location"),
    ).toBe(`/${owner.login}/${name}/settings?error=name-taken`);
    const next = unique("r");
    expect(
      (
        await post(`/${owner.login}/${name}/rename`, { name: next })
      ).headers.get("location"),
    ).toBe(`/${owner.login}/${next}/settings?done=moved`);
    const old = await call(
      "GET",
      `/${owner.login}/${name}/issues?state=closed`,
      {
        headers: { cookie },
      },
    );
    expect(old.status).toBe(302);
    expect(old.headers.get("location")).toBe(
      `/${owner.login}/${next}/issues?state=closed`,
    );
    const org = unique("org");
    await call("POST", "/api/orgs", {
      token: owner.token,
      body: { name: org },
    });
    expect(
      (
        await post(`/${owner.login}/${next}/transfer`, { owner: org, name: "" })
      ).headers.get("location"),
    ).toBe(`/${org}/${next}/settings?done=moved`);
  });
});

describe("moves, with the review's cases", () => {
  it("let an admin collaborator rename but not transfer", async () => {
    const [owner, admin] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${admin.login}`,
      { token: owner.token, body: { role: "admin" } },
    );
    const taken = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/transfer`,
      { token: admin.token, body: { owner: admin.login } },
    );
    expect(taken.status).toBe(403);
    expect(await taken.text()).toContain("owner can transfer");
    const next = unique("r");
    expect(
      (
        await call("POST", `/api/repos/${owner.login}/${name}/rename`, {
          token: admin.token,
          body: { name: next },
        })
      ).status,
    ).toBe(200);
  });

  it("rename within a full owner, whose count does not change", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const db = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
    const fillers = Array.from(
      { length: MAX_REPOS_PER_OWNER - 1 },
      (_, i) => `f${i}`,
    );
    const key = keys.ownerRepos(owner.login);
    const current = await db.get(key);
    await db.put(key, JSON.stringify([name, ...fillers]), {
      ifMatch: current!.version,
    });
    expect(
      (
        await call("POST", `/api/repos/${owner.login}/${name}/rename`, {
          token: owner.token,
          body: { name: unique("r") },
        })
      ).status,
    ).toBe(200);
  });

  it("keep a star when another repository takes the starred name", async () => {
    const [owner, fan] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, unique("r"), {
      visibility: "public",
    });
    const middle = unique("r");
    await call("POST", `/api/repos/${owner.login}/${name}/rename`, {
      token: owner.token,
      body: { name: middle },
    });
    // Starred by its middle name, then moved on, and the name reused.
    const last = unique("r");
    expect(
      (
        await call("PUT", `/api/repos/${owner.login}/${middle}/star`, {
          token: fan.token,
        })
      ).status,
    ).toBe(204);
    await call("POST", `/api/repos/${owner.login}/${middle}/rename`, {
      token: owner.token,
      body: { name: last },
    });
    expect(
      (
        await call("POST", "/api/repos", {
          token: owner.token,
          body: { name: middle, visibility: "public" },
        })
      ).status,
    ).toBe(201);
    const starred = (await (
      await call("GET", "/api/user/starred", { token: fan.token })
    ).json()) as { repos: { fullName: string }[] };
    expect(starred.repos.map((r) => r.fullName)).toEqual([
      `${owner.login}/${last}`,
    ]);
  });

  it("keep one notification per thread across a rename", () => {
    const entry = (id: string, at: string): NotificationEntry => ({
      id,
      owner: "o",
      name: id.split("/")[1]!,
      generation: "g",
      kind: "issue",
      number: 1,
      title: "t",
      action: "commented",
      by: "x",
      at,
      reason: "watching",
      unread: true,
    });
    const merged = merge(
      [entry("o/a/issue/1", "2026-01-01T00:00:00Z")],
      [entry("o/b/issue/1", "2026-01-02T00:00:00Z")],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.name).toBe("b");
  });
});
