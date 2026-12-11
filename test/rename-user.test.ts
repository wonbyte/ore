// Renaming a user: the account keeps its login as its id (every record
// names it by that), goes by the new name, and its repositories move
// there; the names it went by keep finding it.

import { describe, expect, it } from "vitest";
import { basic, call, createRepo, createUser, unique } from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const rename = (login: string, to: string, token?: string) =>
  call("POST", `/api/admin/users/${login}/rename`, {
    ...(token === undefined ? { admin: true } : { token }),
    body: { login: to },
  });

async function push(token: string, path: string, ref: string) {
  const made = await simpleCommit("a.txt", `${ref}\n`, "commit");
  const response = await call("POST", `/${path}.git/git-receive-pack`, {
    headers: {
      authorization: basic(token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: made.commitOid }],
      made.objects,
      "report-status",
    ),
  });
  await response.arrayBuffer();
  return response.status;
}

describe("renaming a user", () => {
  it("moves the account's repositories and shows the new name", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner);
    const handle = unique("h");
    const renamed = await rename(owner.login, handle);
    expect(renamed.status).toBe(200);
    const body = (await renamed.json()) as {
      user: { id: string; login: string };
      moved: string[];
      failed: string[];
    };
    expect(body.user).toMatchObject({ id: owner.login, login: handle });
    expect(body.moved).toEqual([repo]);
    expect(body.failed).toEqual([]);

    // The same token, now for the new name.
    const me = await call("GET", "/api/user", { token: owner.token });
    expect(((await me.json()) as { user: { login: string } }).user.login).toBe(
      handle,
    );
    const moved = await call("GET", `/api/repos/${handle}/${repo}`, {
      token: owner.token,
    });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ owner: handle, name: repo });
    // The old path answers for it still, and pushes go through by both.
    const old = await call("GET", `/api/repos/${owner.login}/${repo}`, {
      token: owner.token,
    });
    expect(old.status).toBe(200);
    expect(await old.json()).toMatchObject({ owner: handle });
    expect(
      await push(owner.token, `${handle}/${repo}`, "refs/heads/main"),
    ).toBe(200);
    expect(
      await push(owner.token, `${owner.login}/${repo}`, "refs/heads/b"),
    ).toBe(200);

    // Listed under the new name, also when asked by the old one.
    for (const name of [handle, owner.login]) {
      const listed = await call("GET", `/api/owners/${name}/repos`, {
        token: owner.token,
      });
      expect(listed.status).toBe(200);
      const repos = (await listed.json()) as { repos: { owner: string }[] };
      expect(repos.repos.map((entry) => entry.owner)).toEqual([handle]);
    }

    // A new repository for "yourself", by either name, goes under the new.
    for (const asked of [undefined, owner.login]) {
      const name = unique("r");
      const created = await call("POST", "/api/repos", {
        token: owner.token,
        body: { name, ...(asked === undefined ? {} : { owner: asked }) },
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ owner: handle });
    }
  });

  it("keeps what others recorded under the account, by any of its names", async () => {
    const [owner, writer] = await Promise.all([createUser(), createUser()]);
    const repo = await createRepo(owner, unique("r"), {
      visibility: "private",
    });
    const path = `${owner.login}/${repo}`;
    const granted = await call(
      "PUT",
      `/api/repos/${path}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    expect(granted.status).toBeLessThan(300);
    const issue = await call("POST", `/api/repos/${path}/issues`, {
      token: writer.token,
      body: { title: "Before the rename" },
    });
    expect(issue.status).toBe(201);
    const { number } = (await issue.json()) as { number: number };

    const handle = unique("h");
    expect((await rename(writer.login, handle)).status).toBe(200);

    // Still a collaborator, and still the issue's author, under the new name.
    expect(await push(writer.token, path, "refs/heads/main")).toBe(200);
    const read = await call("GET", `/api/repos/${path}/issues/${number}`, {
      token: writer.token,
    });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ author: handle });
    const collaborators = await call(
      "GET",
      `/api/repos/${path}/collaborators`,
      {
        token: owner.token,
      },
    );
    expect(JSON.stringify(await collaborators.json())).toContain(handle);

    // Assigning by the new name assigns the account.
    const assigned = await call(
      "PATCH",
      `/api/repos/${path}/issues/${number}`,
      {
        token: owner.token,
        body: { assignees: [handle] },
      },
    );
    expect(assigned.status).toBe(200);
    expect(await assigned.json()).toMatchObject({ assignees: [handle] });

    // A collaborator added by the new name gets in.
    const other = await createRepo(owner, unique("r"), {
      visibility: "private",
    });
    const byHandle = await call(
      "PUT",
      `/api/repos/${owner.login}/${other}/collaborators/${handle}`,
      { token: owner.token, body: { role: "write" } },
    );
    expect(byHandle.status).toBeLessThan(300);
    expect(
      await push(writer.token, `${owner.login}/${other}`, "refs/heads/main"),
    ).toBe(200);
  });

  it("keeps every name the account went by for it", async () => {
    const [user, other] = await Promise.all([createUser(), createUser()]);
    const repo = await createRepo(user, unique("r"), { visibility: "private" });
    const first = unique("h");
    const second = unique("h");
    expect((await rename(user.login, first)).status).toBe(200);
    expect((await rename(first, second)).status).toBe(200);
    // Its repository followed it, and answers by all three names.
    for (const name of [user.login, first, second]) {
      const found = await call("GET", `/api/repos/${name}/${repo}`, {
        token: user.token,
      });
      expect(found.status).toBe(200);
      expect(await found.json()).toMatchObject({
        owner: second,
        yourRole: "admin",
      });
    }
    // Each earlier name finds the account; no one else can take them.
    for (const name of [user.login, first]) {
      const found = await call("GET", `/api/users/${name}/contributions`);
      expect(found.status).toBe(200);
      expect(await found.json()).toMatchObject({ login: second });
      const taken = await call("POST", "/admin/users", {
        admin: true,
        body: { login: name },
      });
      expect(taken.status).toBe(409);
      expect((await rename(other.login, name)).status).toBe(409);
    }
    // Another owner's name, or a reserved one, is refused.
    expect((await rename(user.login, other.login)).status).toBe(409);
    expect((await rename(user.login, "settings")).status).toBe(422);
    expect((await rename(user.login, "Upper")).status).toBe(422);
    // Back to its first login, or to a name it went by, is its own.
    expect((await rename(second, first)).status).toBe(200);
    const back = await rename(first, user.login);
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ user: { login: user.login } });
  });

  it("is for site administrators", async () => {
    const [admin, user] = await Promise.all([createUser(true), createUser()]);
    expect((await rename(user.login, unique("h"), user.token)).status).toBe(
      403,
    );
    expect((await rename(user.login, unique("h"), admin.token)).status).toBe(
      200,
    );
    expect((await rename(unique("nobody"), unique("h"))).status).toBe(404);
    // An administrator making a repository for the old name makes it under
    // the name the account goes by now.
    const later = await call("GET", "/api/user", { token: user.token });
    const handle = ((await later.json()) as { user: { login: string } }).user
      .login;
    const name = unique("r");
    const made = await call("POST", "/api/repos", {
      token: admin.token,
      body: { name, owner: user.login },
    });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ owner: handle });
  });
});
