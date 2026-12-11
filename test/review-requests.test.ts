// Review requests: the author or a writer asks users who can read the
// repository to review a pull request; they are notified, listed, and
// taken off once they review.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
) {
  const c = await simpleCommit("README.md", `${ref}\n`, ref, parent);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: c.commitOid }],
      c.objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  return c.commitOid;
}

async function inbox(
  user: TestUser,
): Promise<{ notifications: { reason: string }[] }> {
  return (await (
    await call("GET", "/api/user/notifications", { token: user.token })
  ).json()) as { notifications: { reason: string }[] };
}

describe("review requests", () => {
  it("ask, notify, list and clear reviewers", async () => {
    const [owner, reviewer, stranger] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    expect(
      (
        await call("PUT", `${api}/collaborators/${reviewer.login}`, {
          token: owner.token,
          body: { role: "read" },
        })
      ).status,
    ).toBe(200);
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const path = `${api}/pulls/${pull.number}`;
    const ask = (reviewers: unknown, token = owner.token) =>
      call("PATCH", path, { token, body: { reviewers } });

    // Not the author, nor someone who cannot read it, nor a non-list.
    expect((await ask([owner.login])).status).toBe(422);
    expect((await ask([stranger.login])).status).toBe(422);
    expect((await ask("nope")).status).toBe(422);
    // Only the author or a writer asks.
    expect((await ask([owner.login], reviewer.token)).status).toBe(403);

    const asked = await ask([reviewer.login.toUpperCase()]);
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({ reviewers: [reviewer.login] });
    const listed = (await (
      await call("GET", `${api}/pulls?reviewer=${reviewer.login}`, {
        token: owner.token,
      })
    ).json()) as { pulls: { number: number }[] };
    expect(listed.pulls.map((each) => each.number)).toEqual([pull.number]);

    // The reviewer is told, and the timeline says so.
    const box = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
      );
      const inbox = (await (
        await call("GET", "/api/user/notifications", {
          token: reviewer.token,
        })
      ).json()) as { notifications: { reason: string; action: string }[] };
      return inbox.notifications.length > 0 ? inbox : undefined;
    });
    expect(box.notifications[0]).toMatchObject({
      reason: "review_requested",
      action: "review_requested",
    });
    const timeline = await waitFor(async () => {
      const { events } = (await (
        await call("GET", `${path}/timeline`, { token: owner.token })
      ).json()) as { events: { action: string; reviewers?: string[] }[] };
      return events.length > 0 ? events : undefined;
    });
    expect(timeline[0]).toMatchObject({
      action: "review_requested",
      reviewers: [reviewer.login],
    });

    // Reviewing takes them off.
    expect(
      (
        await call("POST", `${path}/reviews`, {
          token: reviewer.token,
          body: { verdict: "comment", body: "looks fine" },
        })
      ).status,
    ).toBe(201);
    const after = (await (
      await call("GET", path, { token: owner.token })
    ).json()) as { reviewers?: string[] };
    expect(after.reviewers).toBeUndefined();

    // The form asks again.
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = await call("POST", `/${repo}/pulls/${pull.number}/reviewers`, {
      headers: { cookie, "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({
        csrf,
        reviewers: `@${reviewer.login},`,
      }).toString(),
    });
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe(`/${repo}/pulls/${pull.number}`);
    const again = (await (
      await call("GET", path, { token: owner.token })
    ).json()) as { reviewers?: string[] };
    expect(again.reviewers).toEqual([reviewer.login]);
  });

  it("ask a team, notify its members, and clear it when one reviews", async () => {
    const [admin, first, second] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const org = unique("org");
    await call("POST", "/api/orgs", {
      token: admin.token,
      body: { name: org },
    });
    for (const user of [first, second])
      await call("PUT", `/api/orgs/${org}/members/${user.login}`, {
        token: admin.token,
        body: { role: "member" },
      });
    for (const team of ["core", "solo", "gone"])
      await call("POST", `/api/orgs/${org}/teams`, {
        token: admin.token,
        body: { name: team },
      });
    // The author is in core too, and alone in solo.
    for (const [team, user] of [
      ["core", first],
      ["core", second],
      ["core", admin],
      ["solo", admin],
      ["gone", second],
    ] as const)
      await call(
        "PUT",
        `/api/orgs/${org}/teams/${team}/members/${user.login}`,
        {
          token: admin.token,
        },
      );
    const name = await createRepo(admin, undefined, { owner: org });
    const repo = `${org}/${name}`;
    const api = `/api/repos/${repo}`;
    const main = await push(admin, repo, "refs/heads/main");
    await push(admin, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: admin.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const path = `${api}/pulls/${pull.number}`;
    const ask = (teamReviewers: unknown) =>
      call("PATCH", path, { token: admin.token, body: { teamReviewers } });
    expect((await ask(["nobody"])).status).toBe(422);
    expect((await ask("core")).status).toBe(422);
    // A team only the author could answer for cannot be asked.
    const solo = await ask(["solo"]);
    expect(solo.status).toBe(422);
    expect(await solo.text()).toContain("none of its members can read");
    const asked = await ask(["Core"]);
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({ teamReviewers: ["core"] });

    const inboxOf = (user: TestUser) =>
      waitFor(async () => {
        await runDurableObjectAlarm(
          env.REPO_OBJECT.getByName(artifactsRepoName(org, name)),
        );
        const inbox = (await (
          await call("GET", "/api/user/notifications", { token: user.token })
        ).json()) as { notifications: { reason: string }[] };
        return inbox.notifications.length > 0 ? inbox : undefined;
      });
    for (const user of [first, second])
      expect((await inboxOf(user)).notifications[0]).toMatchObject({
        reason: "review_requested",
      });
    // The author, though in the team, is not asked to review their own.
    expect(
      (await inbox(admin)).notifications.some(
        (each) => each.reason === "review_requested",
      ),
    ).toBe(false);
    // Members are asked through the team.
    expect(
      (
        (await (
          await call("GET", `${api}/pulls?reviewer=${second.login}`, {
            token: admin.token,
          })
        ).json()) as { pulls: { number: number }[] }
      ).pulls.map((each) => each.number),
    ).toEqual([pull.number]);
    const timeline = await waitFor(async () => {
      const { events } = (await (
        await call("GET", `${path}/timeline`, { token: admin.token })
      ).json()) as { events: { action: string; teams?: string[] }[] };
      return events.length > 0 ? events : undefined;
    });
    expect(timeline[0]).toMatchObject({
      action: "review_requested",
      teams: ["core"],
    });

    // A review by a member answers for the team.
    expect(
      (
        await call("POST", `${path}/reviews`, {
          token: first.token,
          body: { verdict: "comment", body: "on it" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        (await (await call("GET", path, { token: admin.token })).json()) as {
          teamReviewers?: string[];
        }
      ).teamReviewers,
    ).toBeUndefined();

    // The form takes org/team.
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: admin.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = await call("POST", `/${repo}/pulls/${pull.number}/reviewers`, {
      headers: { cookie, "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({
        csrf,
        reviewers: `@${org}/core ${second.login}`,
      }).toString(),
    });
    expect(form.headers.get("location")).toBe(`/${repo}/pulls/${pull.number}`);
    expect(
      await (await call("GET", path, { token: admin.token })).json(),
    ).toMatchObject({ reviewers: [second.login], teamReviewers: ["core"] });

    // A team asked and then deleted is no longer shown, and saving the
    // form with it still in the field drops it.
    expect((await ask(["core", "gone"])).status).toBe(200);
    await call("DELETE", `/api/orgs/${org}/teams/gone`, { token: admin.token });
    expect(
      await (await call("GET", path, { token: admin.token })).json(),
    ).toMatchObject({ teamReviewers: ["core"] });
    const resaved = await call(
      "POST",
      `/${repo}/pulls/${pull.number}/reviewers`,
      {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({
          csrf,
          reviewers: `${org}/core, ${org}/gone`,
        }).toString(),
      },
    );
    expect(resaved.headers.get("location")).toBe(
      `/${repo}/pulls/${pull.number}`,
    );
    const page = await (
      await call("GET", `/${repo}/pulls/${pull.number}`, {
        headers: { cookie },
      })
    ).text();
    expect(page).toContain(`href="/settings/orgs/${org}/teams/core"`);
  });

  it("keep an organisation's teams from callers who cannot see them", async () => {
    const [admin, first, outside] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const org = unique("org");
    await call("POST", "/api/orgs", {
      token: admin.token,
      body: { name: org },
    });
    await call("PUT", `/api/orgs/${org}/members/${first.login}`, {
      token: admin.token,
      body: { role: "member" },
    });
    for (const team of ["core", "empty"])
      await call("POST", `/api/orgs/${org}/teams`, {
        token: admin.token,
        body: { name: team },
      });
    await call("PUT", `/api/orgs/${org}/teams/core/members/${first.login}`, {
      token: admin.token,
    });
    const name = await createRepo(admin, undefined, {
      owner: org,
      visibility: "public",
    });
    const repo = `${org}/${name}`;
    const api = `/api/repos/${repo}`;
    const collaborator = (role: string) =>
      call("PUT", `${api}/collaborators/${outside.login}`, {
        token: admin.token,
        body: { role },
      });
    expect((await collaborator("write")).status).toBeLessThan(300);
    const main = await push(admin, repo, "refs/heads/main");
    await push(admin, repo, "refs/heads/topic", main);
    const opened = await call("POST", `${api}/pulls`, {
      token: outside.token,
      body: { title: "P", head: "topic" },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };
    const path = `${api}/pulls/${number}`;
    const ask = (user: TestUser, teamReviewers: string[]) =>
      call("PATCH", path, { token: user.token, body: { teamReviewers } });

    // A member is told which teams do not exist.
    expect(await (await ask(admin, ["nope"])).text()).toContain("no such team");
    // A writer from outside the organisation gets one answer for a team
    // that does not exist and one nobody could answer for.
    const answers = [];
    for (const slug of ["nope", "empty"]) {
      const response = await ask(outside, [slug]);
      expect(response.status).toBe(422);
      const { reason } = (await response.json()) as { reason: string };
      answers.push(reason.replace(slug, "<slug>"));
    }
    expect(answers[0]).toBe(answers[1]);
    expect(answers[0]).not.toContain("no such team");

    // The author with read access alone may not ask teams at all, but
    // keeps one a writer asked.
    expect((await collaborator("read")).status).toBeLessThan(300);
    for (const slug of ["core", "nope"])
      expect((await ask(outside, [slug])).status).toBe(403);
    expect((await ask(admin, ["core"])).status).toBe(200);
    expect((await ask(outside, ["core"])).status).toBe(200);

    // The reviewer filter follows a login's teams only for themself and
    // those who may see the organisation's teams.
    const asked = async (login: string, user?: TestUser) =>
      (
        (await (
          await call(
            "GET",
            `${api}/pulls?state=all&reviewer=${login}`,
            user === undefined ? {} : { token: user.token },
          )
        ).json()) as { pulls: { number: number }[] }
      ).pulls.map((each) => each.number);
    expect(await asked(first.login, first)).toEqual([number]);
    expect(await asked(first.login, admin)).toEqual([number]);
    expect(await asked(first.login, outside)).toEqual([]);
    expect(await asked(first.login)).toEqual([]);
  });

  it("refuse closed, locked and same-party requests", async () => {
    const [owner, reader] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    // An agent of the owner's, a writer here.
    const bot = `bot-${Math.random().toString(36).slice(2, 10)}`;
    expect(
      (
        await call("POST", "/admin/users", {
          admin: true,
          body: { login: bot, kind: "agent", owner: owner.login },
        })
      ).status,
    ).toBe(201);
    await call("PUT", `${api}/collaborators/${bot}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const path = `${api}/pulls/${pull.number}`;
    const ask = (reviewers: string[]) =>
      call("PATCH", path, { token: owner.token, body: { reviewers } });
    // The author's own agent is the same party.
    expect((await ask([bot])).status).toBe(422);
    // Locked: only writers may be asked.
    await call("PUT", `${path}/lock`, { token: owner.token });
    expect((await ask([reader.login])).status).toBe(422);
    await call("DELETE", `${path}/lock`, { token: owner.token });
    expect((await ask([reader.login])).status).toBe(200);
    // Closed: no more requests; closing and asking at once neither.
    expect(
      (
        await call("PATCH", path, {
          token: owner.token,
          body: { state: "closed", reviewers: [] },
        })
      ).status,
    ).toBe(422);
    await call("PATCH", path, {
      token: owner.token,
      body: { state: "closed" },
    });
    expect((await ask([])).status).toBe(422);
  });
});
