// Watching and notifications: issue and pull request events reach the
// inboxes of watchers and participants through the queue consumer.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  type NotificationEntry,
  type RepoRecord,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { merge } from "../src/events/notify";
import {
  BASE,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";
const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

interface Inbox {
  unread: number;
  notifications: {
    id: string;
    kind: string;
    number: number;
    title: string;
    action: string;
    by: string;
    reason: string;
    unread: boolean;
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

// Waits until the user's inbox satisfies `ready`.
async function inboxWhen(
  user: TestUser,
  ready: (box: Inbox) => boolean,
): Promise<Inbox> {
  return waitFor(async () => {
    const box = await inbox(user);
    return ready(box) ? box : undefined;
  });
}

async function setup() {
  const [owner, writer, outsider] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(owner);
  await call(
    "PUT",
    `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
    { token: owner.token, body: { role: "write" } },
  );
  return { owner, writer, outsider, name, repo: `${owner.login}/${name}` };
}

describe("watching", () => {
  it("is on for a repository's creator, and toggles for readers", async () => {
    const { owner, writer, outsider, repo } = await setup();
    const status = async (user: TestUser) =>
      call("GET", `/api/repos/${repo}/subscription`, { token: user.token });
    expect(await (await status(owner)).json()).toEqual({
      watching: true,
      watchers: 1,
    });
    expect(await (await status(writer)).json()).toEqual({
      watching: false,
      watchers: 1,
    });
    expect(
      (
        await call("PUT", `/api/repos/${repo}/subscription`, {
          token: writer.token,
        })
      ).status,
    ).toBe(204);
    expect(await (await status(writer)).json()).toEqual({
      watching: true,
      watchers: 2,
    });
    // No access, no watching; a read-only token cannot watch.
    expect(
      (
        await call("PUT", `/api/repos/${repo}/subscription`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(404);
    const minted = (await (
      await call("POST", "/api/user/tokens", {
        token: writer.token,
        body: { label: "r", scope: "read", expiresInDays: 1 },
      })
    ).json()) as { token: string };
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/subscription`, {
          token: minted.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (await call("GET", "/api/user/notifications", { token: minted.token }))
        .status,
    ).toBe(200);
    // Losing access still lets a watcher stop watching.
    await call("DELETE", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/subscription`, {
          token: writer.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/subscription`, {
          token: writer.token,
        })
      ).status,
    ).toBe(404);
  });
});

describe("notifications", () => {
  it("reach watchers and participants, not the actor, and are marked read", async () => {
    const { owner, writer, repo, name } = await setup();
    const opened = await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: { title: "Broken build", body: "" },
    });
    expect(opened.status).toBe(201);
    await deliver(owner.login, name);
    const first = await inboxWhen(owner, (box) => box.unread === 1);
    expect(first.notifications).toMatchObject([
      {
        id: `${repo}/issue/1`,
        kind: "issue",
        number: 1,
        title: "Broken build",
        action: "opened",
        by: writer.login,
        reason: "watching",
        unread: true,
      },
    ]);
    // The actor hears nothing of their own action.
    expect((await inbox(writer)).notifications).toEqual([]);
    // The owner comments: the author, a participant, hears of it.
    await call("POST", `/api/repos/${repo}/issues/1/comments`, {
      token: owner.token,
      body: { body: "Looking" },
    });
    await deliver(owner.login, name);
    const authors = await inboxWhen(writer, (box) => box.unread === 1);
    expect(authors.notifications[0]).toMatchObject({
      action: "commented",
      by: owner.login,
      reason: "participating",
    });
    // The owner's own comment leaves their entry as it was.
    expect((await inbox(owner)).notifications[0]).toMatchObject({
      action: "opened",
    });
    // Marking one read, then all.
    expect(
      (
        await call("PUT", "/api/user/notifications", {
          token: owner.token,
          body: { ids: [`${repo}/issue/1`] },
        })
      ).status,
    ).toBe(204);
    expect((await inbox(owner)).unread).toBe(0);
    expect(
      (
        await call("PUT", "/api/user/notifications", {
          token: writer.token,
          body: { ids: "all" },
        })
      ).status,
    ).toBe(422);
    await call("PUT", "/api/user/notifications", {
      token: writer.token,
      body: {},
    });
    expect((await inbox(writer)).unread).toBe(0);
  });

  it("hide a private repository's entries once access is gone, and drop a deleted one's", async () => {
    const { owner, writer, repo, name } = await setup();
    await call("PUT", `/api/repos/${repo}/subscription`, {
      token: writer.token,
    });
    await call("POST", `/api/repos/${repo}/issues`, {
      token: owner.token,
      body: { title: "One", body: "" },
    });
    await deliver(owner.login, name);
    await inboxWhen(writer, (box) => box.unread === 1);
    await call("DELETE", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    expect(await inbox(writer)).toEqual({ unread: 0, notifications: [] });
    // Not notified while unable to read, though still watching.
    await call("POST", `/api/repos/${repo}/issues`, {
      token: owner.token,
      body: { title: "Two", body: "" },
    });
    await deliver(owner.login, name);
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    // Back with access: the first entry shows again, the second never came.
    const back = await inboxWhen(writer, (box) => box.unread === 1);
    expect(back.notifications.map((n) => n.number)).toEqual([1]);
    expect(
      (await call("DELETE", `/api/repos/${repo}`, { token: owner.token }))
        .status,
    ).toBe(204);
    expect(await inbox(writer)).toEqual({ unread: 0, notifications: [] });
  });

  it("render on the notifications page, with watch and read forms", async () => {
    const { owner, writer, repo, name } = await setup();
    await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: { title: "Shown <here>", body: "" },
    });
    await deliver(owner.login, name);
    await inboxWhen(owner, (box) => box.unread === 1);
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: writer.token }).toString(),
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
    const repoPage = await (
      await call("GET", `/${repo}`, { headers: { cookie } })
    ).text();
    expect(repoPage).toContain(`action="/${repo}/watch"`);
    const watched = await post(`/${repo}/watch`, {});
    expect(watched.status).toBe(303);
    expect(watched.headers.get("location")).toBe(`/${repo}`);
    expect(
      await (await call("GET", `/${repo}`, { headers: { cookie } })).text(),
    ).toContain(`action="/${repo}/unwatch"`);
    // The owner's page lists the issue, and marks it read.
    const ownerLogin = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const ownerCookie = (ownerLogin.headers.get("set-cookie") ?? "").split(
      ";",
    )[0]!;
    const page = await (
      await call("GET", "/settings/notifications", {
        headers: { cookie: ownerCookie },
      })
    ).text();
    expect(page).toContain("Shown &lt;here&gt;");
    expect(page).toContain(`href="/${repo}/issues/1"`);
    expect(page).toContain("1 unread");
    expect(page).toContain("Mark all as read");
    const ownerCsrf = (
      (await (
        await call("GET", "/api/session", { headers: { cookie: ownerCookie } })
      ).json()) as { csrf: string }
    ).csrf;
    const read = await call("POST", "/settings/notifications/read", {
      headers: { "content-type": FORM, origin: BASE, cookie: ownerCookie },
      rawBody: new URLSearchParams({
        csrf: ownerCsrf,
        id: `${repo}/issue/1`,
      }).toString(),
    });
    expect(read.status).toBe(303);
    expect((await inbox(owner)).unread).toBe(0);
  });
});

describe("merging into an inbox", () => {
  const entry = (at: string, unread = true): NotificationEntry => ({
    id: "o/r/issue/1",
    owner: "o",
    name: "r",
    generation: "g",
    kind: "issue",
    number: 1,
    title: "t",
    action: "commented",
    by: "b",
    at,
    reason: "watching",
    unread,
  });

  it("keeps one entry per thread, the newest, and ignores a repeat", () => {
    const read = entry("2026-01-01T00:00:01Z", false);
    // A retried, older or equal event leaves a read entry read.
    expect(merge([read], [entry("2026-01-01T00:00:01Z")])).toEqual([read]);
    expect(merge([read], [entry("2026-01-01T00:00:00Z")])).toEqual([read]);
    expect(merge([read], [entry("2026-01-01T00:00:02Z")])).toEqual([
      entry("2026-01-01T00:00:02Z"),
    ]);
    // Another action at the same instant (one request that assigned and
    // closed) is newer news.
    const closed = { ...entry("2026-01-01T00:00:01Z"), action: "closed" };
    expect(merge([read], [closed])).toEqual([closed]);
  });
});

describe("watching a repository that is not ready", () => {
  it("can be stopped, but not started", async () => {
    const owner = await createUser();
    const name = unique("imp");
    const now = new Date().toISOString();
    const repo: RepoRecord = {
      owner: owner.login,
      name,
      generation: crypto.randomUUID(),
      state: "import_failed",
      description: "",
      visibility: "private",
      defaultBranch: "main",
      artifactsName: artifactsRepoName(owner.login, name),
      artifactsId: "pending",
      artifactsRemote: "http://127.0.0.1/pending",
      createdAt: now,
      updatedAt: now,
      lastPushAt: null,
      importSource: {
        url: "https://example.com/x.git",
        branch: null,
        depth: null,
        startedAt: now,
      },
    };
    await catalog.reserveRepoName(owner.login, name);
    await catalog.createRepoRecord(repo);
    await catalog.setWatch(repo, owner.login, true);
    const path = `/api/repos/${owner.login}/${name}/subscription`;
    expect((await call("PUT", path, { token: owner.token })).status).toBe(409);
    expect((await call("DELETE", path, { token: owner.token })).status).toBe(
      204,
    );
    expect(await catalog.getWatchers(repo)).toEqual([]);
  });
});
