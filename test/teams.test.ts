// Teams: an organisation's named groups of members, their access to the
// organisation's repositories, and who may see and change them.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { keys } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { call, createUser, unique, type TestUser } from "./helpers/api";

async function setup(): Promise<{
  org: string;
  admin: TestUser;
  member: TestUser;
  outsider: TestUser;
}> {
  const admin = await createUser();
  const member = await createUser();
  const outsider = await createUser();
  const org = unique("org");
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
  expect(
    (
      await call("POST", "/api/repos", {
        token: admin.token,
        body: { owner: org, name: "app" },
      })
    ).status,
  ).toBe(201);
  return { org, admin, member, outsider };
}

async function role(org: string, user: TestUser): Promise<unknown> {
  const response = await call("GET", `/api/repos/${org}/app`, {
    token: user.token,
  });
  if (response.status === 404) return null;
  return ((await response.json()) as { yourRole: unknown }).yourRole;
}

describe("teams", () => {
  it("lets organisation admins manage teams that members can see", async () => {
    const { org, admin, member, outsider } = await setup();
    const create = (token: string, body: unknown) =>
      call("POST", `/api/orgs/${org}/teams`, { token, body });
    expect((await create(member.token, { name: "Core" })).status).toBe(403);
    expect((await create(admin.token, { name: "  " })).status).toBe(422);
    expect((await create(admin.token, { name: "!!!" })).status).toBe(422);
    const made = await create(admin.token, {
      name: "Core Team",
      description: "Keeps the lights on",
    });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({
      slug: "core-team",
      name: "Core Team",
      members: 0,
      createdBy: admin.login,
    });
    expect((await create(admin.token, { name: "core team" })).status).toBe(409);

    const list = await call("GET", `/api/orgs/${org}/teams`, {
      token: member.token,
    });
    expect(await list.json()).toMatchObject({
      teams: [{ slug: "core-team", description: "Keeps the lights on" }],
    });
    // Outsiders learn nothing of its teams.
    expect(
      (await call("GET", `/api/orgs/${org}/teams`, { token: outsider.token }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("GET", `/api/orgs/${org}/teams/core-team`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(404);

    const path = `/api/orgs/${org}/teams/core-team`;
    // Only members of the organisation can join.
    expect(
      (
        await call("PUT", `${path}/members/${outsider.login}`, {
          token: admin.token,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PUT", `${path}/members/${member.login}`, {
          token: member.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PUT", `${path}/members/${member.login}`, {
          token: admin.token,
        })
      ).status,
    ).toBe(200);
    // Adding again changes nothing.
    await call("PUT", `${path}/members/${member.login}`, {
      token: admin.token,
    });
    expect(
      await (await call("GET", path, { token: member.token })).json(),
    ).toMatchObject({
      members: 1,
      memberLogins: [member.login],
      mayManage: false,
    });

    const renamed = await call("PATCH", path, {
      token: admin.token,
      body: { name: "Core", description: "" },
    });
    expect(await renamed.json()).toMatchObject({
      slug: "core-team",
      name: "Core",
      description: "",
      members: 1,
    });
    expect(
      (await call("PATCH", path, { token: member.token, body: { name: "x" } }))
        .status,
    ).toBe(403);

    expect(
      (
        await call("DELETE", `${path}/members/${member.login}`, {
          token: admin.token,
        })
      ).status,
    ).toBe(204);
    expect(
      await (await call("GET", path, { token: admin.token })).json(),
    ).toMatchObject({ members: 0, memberLogins: [], mayManage: true });
    expect((await call("DELETE", path, { token: admin.token })).status).toBe(
      204,
    );
    expect((await call("GET", path, { token: admin.token })).status).toBe(404);
    expect((await call("DELETE", path, { token: admin.token })).status).toBe(
      404,
    );
  });

  it("grants a repository's access to a team's members", async () => {
    const { org, admin, member, outsider } = await setup();
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "readers" },
    });
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "admins" },
    });
    await call(
      "PUT",
      `/api/orgs/${org}/teams/readers/members/${member.login}`,
      {
        token: admin.token,
      },
    );
    const teams = `/api/repos/${org}/app/teams`;
    expect(await role(org, member)).toBe("write");

    // A grant overrides the member default, downwards too.
    expect(
      (
        await call("PUT", `${teams}/readers`, {
          token: member.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PUT", `${teams}/readers`, {
          token: admin.token,
          body: { role: "owner" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PUT", `${teams}/nobody`, {
          token: admin.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", `${teams}/readers`, {
          token: admin.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(200);
    expect(await role(org, member)).toBe("read");

    // The strongest grant wins, across teams and collaborator roles.
    await call("PUT", `/api/orgs/${org}/teams/admins/members/${member.login}`, {
      token: admin.token,
    });
    await call("PUT", `${teams}/admins`, {
      token: admin.token,
      body: { role: "admin" },
    });
    expect(await role(org, member)).toBe("admin");
    expect(
      await (await call("GET", teams, { token: admin.token })).json(),
    ).toMatchObject({
      teams: [
        { slug: "readers", role: "read" },
        { slug: "admins", role: "admin" },
      ],
    });
    expect(
      (await call("DELETE", `${teams}/admins`, { token: admin.token })).status,
    ).toBe(204);
    await call("PUT", `/api/repos/${org}/app/collaborators/${member.login}`, {
      token: admin.token,
      body: { role: "write" },
    });
    expect(await role(org, member)).toBe("write");
    await call(
      "DELETE",
      `/api/repos/${org}/app/collaborators/${member.login}`,
      {
        token: admin.token,
      },
    );
    expect(await role(org, member)).toBe("read");

    // A deleted team's grant is gone with it.
    await call("DELETE", `/api/orgs/${org}/teams/readers`, {
      token: admin.token,
    });
    expect(await role(org, member)).toBe("write");
    expect(
      await (await call("GET", teams, { token: admin.token })).json(),
    ).toMatchObject({ org: true, teams: [], available: [{ slug: "admins" }] });
    expect(await role(org, outsider)).toBe(null);
  });

  it("drops a departed member's team access and membership", async () => {
    const { org, admin, member } = await setup();
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "core" },
    });
    await call("PUT", `/api/orgs/${org}/teams/core/members/${member.login}`, {
      token: admin.token,
    });
    await call("PUT", `/api/repos/${org}/app/teams/core`, {
      token: admin.token,
      body: { role: "admin" },
    });
    expect(await role(org, member)).toBe("admin");
    await call("DELETE", `/api/orgs/${org}/members/${member.login}`, {
      token: admin.token,
    });
    expect(await role(org, member)).toBe(null);
    expect(
      await (
        await call("GET", `/api/orgs/${org}/teams/core`, { token: admin.token })
      ).json(),
    ).toMatchObject({ members: 0, memberLogins: [] });
  });

  it("drops a repository's team grants when it changes owner", async () => {
    const { org, admin, member } = await setup();
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "core" },
    });
    await call("PUT", `/api/orgs/${org}/teams/core/members/${member.login}`, {
      token: admin.token,
    });
    await call("PUT", `/api/repos/${org}/app/teams/core`, {
      token: admin.token,
      body: { role: "read" },
    });
    expect(await role(org, member)).toBe("read");
    const other = unique("org");
    await call("POST", "/api/orgs", {
      token: admin.token,
      body: { name: other },
    });
    const away = await call("POST", `/api/repos/${org}/app/transfer`, {
      token: admin.token,
      body: { owner: other },
    });
    expect(away.status).toBe(200);
    const back = await call("POST", `/api/repos/${other}/app/transfer`, {
      token: admin.token,
      body: { owner: org },
    });
    expect(back.status).toBe(200);
    // Back with its first owner, it grants the team nothing until asked
    // again: the member has the member default.
    expect(await role(org, member)).toBe("write");
    expect(
      await (
        await call("GET", `/api/repos/${org}/app/teams`, { token: admin.token })
      ).json(),
    ).toMatchObject({ teams: [] });
  });

  it("starts someone who joins again in no team", async () => {
    const { org, admin, member } = await setup();
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "core" },
    });
    await call("PUT", `/api/repos/${org}/app/teams/core`, {
      token: admin.token,
      body: { role: "admin" },
    });
    await call("DELETE", `/api/orgs/${org}/members/${member.login}`, {
      token: admin.token,
    });
    // An entry left behind while they were out (a team add that raced
    // their removal) grants nothing, and is gone once they join again.
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    await catalog.setTeamMember(org, "core", member.login, true);
    expect(await role(org, member)).toBe(null);
    await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
      token: admin.token,
      body: { role: "member" },
    });
    expect(await role(org, member)).toBe("write");
    expect((await catalog.getTeam(org, "core"))?.members).toEqual([]);
  });

  it("drops grants to deleted teams when granting again", async () => {
    const { org, admin } = await setup();
    for (const name of ["old", "new"])
      await call("POST", `/api/orgs/${org}/teams`, {
        token: admin.token,
        body: { name },
      });
    await call("PUT", `/api/repos/${org}/app/teams/old`, {
      token: admin.token,
      body: { role: "read" },
    });
    await call("DELETE", `/api/orgs/${org}/teams/old`, { token: admin.token });
    await call("PUT", `/api/repos/${org}/app/teams/new`, {
      token: admin.token,
      body: { role: "write" },
    });
    const db = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
    const catalog = new Catalog(db);
    const repo = await catalog.getRepo(org, "app");
    const stored = JSON.parse((await db.get(keys.repoTeams(repo!)))!.value) as {
      grants: Record<string, string>;
    };
    expect(Object.values(stored.grants)).toEqual(["write"]);
  });

  it("shows an outside repository admin only the granted teams", async () => {
    const { org, admin, outsider } = await setup();
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "core" },
    });
    await call("POST", `/api/orgs/${org}/teams`, {
      token: admin.token,
      body: { name: "secret" },
    });
    await call("PUT", `/api/repos/${org}/app/teams/core`, {
      token: admin.token,
      body: { role: "read" },
    });
    await call("PUT", `/api/repos/${org}/app/collaborators/${outsider.login}`, {
      token: admin.token,
      body: { role: "admin" },
    });
    const teams = `/api/repos/${org}/app/teams`;
    expect(
      await (await call("GET", teams, { token: outsider.token })).json(),
    ).toMatchObject({
      org: true,
      teams: [{ slug: "core" }],
      available: [],
      mayGrant: false,
    });
    expect(
      (
        await call("PUT", `${teams}/secret`, {
          token: outsider.token,
          body: { role: "admin" },
        })
      ).status,
    ).toBe(403);
    // Taking access away is a repository admin's to do.
    expect(
      (await call("DELETE", `${teams}/core`, { token: outsider.token })).status,
    ).toBe(204);
    expect(
      await (await call("GET", teams, { token: admin.token })).json(),
    ).toMatchObject({ teams: [], available: [{}, {}], mayGrant: true });
  });

  it("grants teams only on an organisation's repositories", async () => {
    const user = await createUser();
    await call("POST", "/api/repos", {
      token: user.token,
      body: { name: "solo" },
    });
    expect(
      (
        await call("PUT", `/api/repos/${user.login}/solo/teams/core`, {
          token: user.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(422);
  });
});
