// An organisation's audit log: changes to its members, teams and
// repositories are recorded, newest first, for its admins to read and
// filter; a user's repositories have no log.

import { describe, expect, it } from "vitest";
import { BASE, call, createUser, unique, type TestUser } from "./helpers/api";

interface Entry {
  actor: string;
  action: string;
  subject: string;
  detail?: string;
}

async function ok(response: Response, status = 200): Promise<void> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
}

async function log(
  org: string,
  user: TestUser,
  search = "",
): Promise<{ entries: Entry[]; next: string | null }> {
  const response = await call("GET", `/api/orgs/${org}/audit${search}`, {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { entries: Entry[]; next: string | null };
}

describe("organisation audit log", () => {
  it("records member, team and repository changes for admins", async () => {
    const admin = await createUser();
    const member = await createUser();
    const outsider = await createUser();
    const org = unique("org");
    const as = admin.token;
    await ok(
      await call("POST", "/api/orgs", { token: as, body: { name: org } }),
      201,
    );
    await ok(
      await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
        token: as,
        body: { role: "member" },
      }),
    );
    await ok(
      await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
        token: as,
        body: { role: "admin" },
      }),
    );
    // Setting the role someone already has records nothing.
    await ok(
      await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
        token: as,
        body: { role: "admin" },
      }),
    );
    await ok(
      await call("POST", `/api/orgs/${org}/teams`, {
        token: as,
        body: { name: "Core" },
      }),
      201,
    );
    await ok(
      await call("PUT", `/api/orgs/${org}/teams/core/members/${member.login}`, {
        token: as,
      }),
    );
    await ok(
      await call("POST", "/api/repos", {
        token: as,
        body: { owner: org, name: "app" },
      }),
      201,
    );
    await ok(
      await call("PATCH", `/api/repos/${org}/app`, {
        token: as,
        body: { visibility: "public" },
      }),
    );
    await ok(
      await call("PUT", `/api/repos/${org}/app/teams/core`, {
        token: as,
        body: { role: "write" },
      }),
    );
    await ok(
      await call(
        "PUT",
        `/api/repos/${org}/app/collaborators/${outsider.login}`,
        {
          token: as,
          body: { role: "read" },
        },
      ),
    );
    // Changes that change nothing record nothing.
    await ok(
      await call(
        "PUT",
        `/api/repos/${org}/app/collaborators/${outsider.login}`,
        {
          token: as,
          body: { role: "read" },
        },
      ),
    );
    await ok(
      await call(
        "DELETE",
        `/api/repos/${org}/app/collaborators/${member.login}`,
        {
          token: as,
        },
      ),
      204,
    );
    await ok(
      await call("PATCH", `/api/repos/${org}/app`, {
        token: as,
        body: { visibility: "public" },
      }),
    );
    await ok(
      await call("POST", `/api/repos/${org}/app/rename`, {
        token: as,
        body: { name: "web" },
      }),
    );
    await ok(await call("PUT", `/api/repos/${org}/web/archive`, { token: as }));
    // Changes that change nothing record nothing.
    await ok(await call("PUT", `/api/repos/${org}/web/archive`, { token: as }));
    await ok(
      await call("PUT", `/api/orgs/${org}/teams/core/members/${member.login}`, {
        token: as,
      }),
    );
    await ok(
      await call("PATCH", `/api/orgs/${org}/teams/core`, {
        token: as,
        body: { name: "Core" },
      }),
    );
    // A new name is named.
    await ok(
      await call("PATCH", `/api/orgs/${org}/teams/core`, {
        token: as,
        body: { name: "Platform" },
      }),
    );
    await ok(
      await call("DELETE", `/api/orgs/${org}/members/${member.login}`, {
        token: as,
      }),
      204,
    );

    const { entries, next } = await log(org, admin);
    expect(next).toBeNull();
    expect(
      entries.map((e) => [e.actor, e.action, e.subject, e.detail ?? ""]),
    ).toEqual([
      [admin.login, "member.removed", member.login, "admin"],
      [
        admin.login,
        "team.updated",
        "core",
        'renamed from "Core" to "Platform"',
      ],
      [admin.login, "repo.archived", "web", ""],
      [admin.login, "repo.renamed", "web", "app"],
      [admin.login, "repo.collaborator_set", "app", `${outsider.login}: read`],
      [admin.login, "repo.team_set", "app", "core: write"],
      [admin.login, "repo.visibility_changed", "app", "public"],
      [admin.login, "repo.created", "app", "private"],
      [admin.login, "team.member_added", "core", member.login],
      [admin.login, "team.created", "core", ""],
      [admin.login, "member.role_changed", member.login, "admin"],
      [admin.login, "member.added", member.login, "member"],
      [admin.login, "org.created", org, ""],
    ]);

    // Filters: a group of actions, one action, and who did it.
    expect(
      (await log(org, admin, "?action=member")).entries.map((e) => e.action),
    ).toEqual(["member.removed", "member.role_changed", "member.added"]);
    expect(
      (await log(org, admin, "?action=repo.renamed")).entries,
    ).toHaveLength(1);
    expect(
      (await log(org, admin, `?actor=${outsider.login}`)).entries,
    ).toHaveLength(0);
    expect(
      (await call("GET", `/api/orgs/${org}/audit?action=nope`, { token: as }))
        .status,
    ).toBe(422);
    expect(
      (await call("GET", `/api/orgs/${org}/audit?before=x`, { token: as }))
        .status,
    ).toBe(422);

    // Only admins read it: a member is refused, others told nothing.
    const reader = await createUser();
    await ok(
      await call("PUT", `/api/orgs/${org}/members/${reader.login}`, {
        token: as,
        body: { role: "member" },
      }),
    );
    expect(
      (await call("GET", `/api/orgs/${org}/audit`, { token: reader.token }))
        .status,
    ).toBe(403);
    expect(
      (await call("GET", `/api/orgs/${org}/audit`, { token: outsider.token }))
        .status,
    ).toBe(404);
    expect((await call("GET", `/api/orgs/${org}/audit`)).status).toBe(401);
    // Signed out, the page asks to sign in.
    const signedOut = await (
      await call("GET", `/settings/orgs/${org}/audit`)
    ).text();
    expect(signedOut).toContain("to see this organization's audit log");

    // The page shows it.
    const cookie = await cookieOf(admin.token);
    const html = await (
      await call("GET", `/settings/orgs/${org}/audit`, { headers: { cookie } })
    ).text();
    expect(html).toContain(`renamed ${org}/app to ${org}/web`);
    expect(html).toContain(`gave the team core write access to ${org}/app`);
    const members = await (
      await call("GET", `/settings/orgs/${org}`, { headers: { cookie } })
    ).text();
    expect(members).toContain(`/settings/orgs/${org}/audit`);
  });

  it("pages through a long log", async () => {
    const admin = await createUser();
    const org = unique("org");
    await ok(
      await call("POST", "/api/orgs", {
        token: admin.token,
        body: { name: org },
      }),
      201,
    );
    // 30 teams (at most 50 may exist), then 25 changes to one.
    for (let i = 0; i < 55; i++)
      await ok(
        i < 30
          ? await call("POST", `/api/orgs/${org}/teams`, {
              token: admin.token,
              body: { name: `team ${i}` },
            })
          : await call("PATCH", `/api/orgs/${org}/teams/team-0`, {
              token: admin.token,
              body: { description: `change ${i}` },
            }),
        i < 30 ? 201 : 200,
      );
    const first = await log(org, admin);
    expect(first.entries).toHaveLength(50);
    expect(first.entries[0]).toMatchObject({
      action: "team.updated",
      subject: "team-0",
    });
    expect(first.next).not.toBeNull();
    const second = await log(org, admin, `?before=${first.next}`);
    expect(second.entries.map((e) => e.subject)).toEqual([
      "team-4",
      "team-3",
      "team-2",
      "team-1",
      "team-0",
      org,
    ]);
    expect(second.next).toBeNull();
  });

  it("keeps no log for a user's repositories", async () => {
    const user = await createUser();
    await ok(
      await call("POST", "/api/repos", {
        token: user.token,
        body: { name: unique("r") },
      }),
      201,
    );
    expect(
      (
        await call("GET", `/api/orgs/${user.login}/audit`, {
          token: user.token,
        })
      ).status,
    ).toBe(404);
  });
});

async function cookieOf(token: string): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}
