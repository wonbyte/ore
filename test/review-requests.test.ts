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
});
