// @mentions notify the users they name (who can read the repository) and
// make them follow the thread; "#n" links redirect to the issue or pull
// request with that number.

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

interface Inbox {
  notifications: {
    number: number;
    action: string;
    by: string;
    reason: string;
  }[];
}

async function inbox(user: TestUser): Promise<Inbox> {
  const response = await call("GET", "/api/user/notifications", {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Inbox;
}

async function deliver(owner: string, name: string): Promise<void> {
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

async function inboxWhen(
  user: TestUser,
  ready: (box: Inbox) => boolean,
): Promise<Inbox> {
  return waitFor(async () => {
    const box = await inbox(user);
    return ready(box) ? box : undefined;
  });
}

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

describe("mentions", () => {
  it("notify readers they name, who then follow the thread", async () => {
    const [owner, writer, reader, outsider] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    for (const [user, role] of [
      [writer, "write"],
      [reader, "read"],
    ] as const)
      await call("PUT", `/api/repos/${repo}/collaborators/${user.login}`, {
        token: owner.token,
        body: { role },
      });
    const opened = await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: {
        title: "Help",
        body: `cc @${reader.login.toUpperCase()} @${outsider.login} @${unique("ghost")} \`@${owner.login}\``,
      },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };
    await deliver(owner.login, name);
    const box = await inboxWhen(reader, (b) => b.notifications.length > 0);
    expect(box.notifications[0]).toMatchObject({
      number,
      action: "opened",
      reason: "mention",
    });
    // The owner watches; a mention in code does not count.
    const owned = await inboxWhen(owner, (b) => b.notifications.length > 0);
    expect(owned.notifications[0]!.reason).toBe("watching");
    // Private: an outsider is never told.
    expect((await inbox(outsider)).notifications).toEqual([]);

    // The reader now follows the thread: a later comment reaches them
    // (still flagged as a mention until read).
    await call("POST", `/api/repos/${repo}/issues/${number}/comments`, {
      token: owner.token,
      body: { body: "On it" },
    });
    await deliver(owner.login, name);
    await inboxWhen(reader, (b) => b.notifications[0]?.action === "commented");
    await call("PUT", "/api/user/notifications", {
      token: reader.token,
      body: {},
    });

    // An edit that adds a mention tells only the user it adds.
    const late = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${late.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    expect(
      (
        await call("PATCH", `/api/repos/${repo}/issues/${number}`, {
          token: writer.token,
          body: { body: `cc @${reader.login} and now @${late.login}` },
        })
      ).status,
    ).toBe(200);
    await deliver(owner.login, name);
    const told = await inboxWhen(late, (b) => b.notifications.length > 0);
    expect(told.notifications[0]).toMatchObject({
      action: "edited",
      reason: "mention",
    });

    // So does an edit of a comment.
    const third = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${third.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const comment = (await (
      await call("POST", `/api/repos/${repo}/issues/${number}/comments`, {
        token: writer.token,
        body: { body: "first" },
      })
    ).json()) as { id: string };
    expect(
      (
        await call(
          "PATCH",
          `/api/repos/${repo}/issues/${number}/comments/${comment.id}`,
          { token: writer.token, body: { body: `first, @${third.login}` } },
        )
      ).status,
    ).toBe(200);
    await deliver(owner.login, name);
    const edited = await inboxWhen(third, (b) => b.notifications.length > 0);
    expect(edited.notifications[0]).toMatchObject({
      action: "comment_edited",
      reason: "mention",
    });
    // An edit that adds nobody queues nothing new for the owner.
    expect((await inbox(owner)).notifications[0]!.action).toBe("commented");
  });

  it("notify the members of a team of the repository's organisation", async () => {
    const [admin, member, other] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const org = unique("org");
    const elsewhere = unique("org");
    await call("POST", "/api/orgs", {
      token: admin.token,
      body: { name: org },
    });
    await call("POST", "/api/orgs", {
      token: other.token,
      body: { name: elsewhere },
    });
    await call("PUT", `/api/orgs/${org}/members/${member.login}`, {
      token: admin.token,
      body: { role: "member" },
    });
    for (const [owner, token, login] of [
      [org, admin.token, member.login],
      [elsewhere, other.token, other.login],
    ] as const) {
      await call("POST", `/api/orgs/${owner}/teams`, {
        token,
        body: { name: "core" },
      });
      await call("PUT", `/api/orgs/${owner}/teams/core/members/${login}`, {
        token,
      });
    }
    // Another organisation's team is not this repository's to call on.
    const name = await createRepo(admin, undefined, {
      owner: org,
      visibility: "public",
    });
    // Nor is it for someone outside the organisation.
    const outsider = await call("POST", `/api/repos/${org}/${name}/issues`, {
      token: other.token,
      body: { title: "Ping", body: `cc @${org}/core` },
    });
    expect(outsider.status).toBe(201);
    const opened = await call("POST", `/api/repos/${org}/${name}/issues`, {
      token: admin.token,
      body: { title: "Help", body: `cc @${org}/core and @${elsewhere}/core` },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };
    await deliver(org, name);
    const box = await inboxWhen(member, (b) => b.notifications.length > 0);
    expect(box.notifications).toHaveLength(1);
    expect(box.notifications[0]).toMatchObject({ reason: "mention", number });
    expect((await inbox(other)).notifications).toEqual([]);
  });

  it("redirect #n to a private pull request for a signed-in browser", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: owner.token,
      body: { title: "T", head: "topic" },
    });
    const { number } = (await opened.json()) as { number: number };
    const signedIn = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const link = await call("GET", `/${repo}/number/${number}`, {
      headers: { cookie },
    });
    expect(link.headers.get("location")).toBe(`/${repo}/pulls/${number}`);
    // Signed out, a private repository is not found: the issue page says so.
    const anonymous = await call("GET", `/${repo}/number/${number}`);
    expect(anonymous.headers.get("location")).toBe(`/${repo}/issues/${number}`);
  });

  it("are heard in a draft, which notifies nobody else", async () => {
    const [owner, author, named] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    await call("PUT", `/api/repos/${repo}/collaborators/${author.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const main = await push(owner, repo, "refs/heads/main");
    await push(author, repo, "refs/heads/topic", main);
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: author.token,
      body: {
        title: "WIP",
        head: "topic",
        draft: true,
        body: `@${named.login} early look?`,
      },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };
    await deliver(owner.login, name);
    const box = await inboxWhen(named, (b) => b.notifications.length > 0);
    expect(box.notifications[0]).toMatchObject({ number, reason: "mention" });
    // The watching owner hears nothing of a draft opening.
    expect((await inbox(owner)).notifications).toEqual([]);

    // "#n" finds the pull request; a number that is no pull request goes
    // to the issue page.
    const pullLink = await call("GET", `/${repo}/number/${number}`, {
      headers: {},
    });
    expect(pullLink.status).toBe(302);
    expect(pullLink.headers.get("location")).toBe(`/${repo}/pulls/${number}`);
    const other = await call("GET", `/${repo}/number/999`);
    expect(other.headers.get("location")).toBe(`/${repo}/issues/999`);
    // A repository the reader cannot see says nothing of the kind.
    const hidden = await call("GET", `/nobody-${unique("x")}/r/number/1`);
    expect(hidden.status).toBe(302);
    expect(hidden.headers.get("location")).toMatch(/\/issues\/1$/);
    expect((await call("GET", `/${repo}/number/0`)).status).toBe(404);
  });
});
