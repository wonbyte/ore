// The event feed: the repository's Durable Object numbers every event it
// takes, and the events route pages through them, waits for new ones and
// hides another incarnation's.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PushEvent } from "../src/events/push";
import { artifactsRepoName } from "../src/catalog/model";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";
import { FEED_RETAIN } from "../src/artifacts/repo-object";

function pushEvent(n: number, generation = "g1"): PushEvent {
  return {
    type: "push",
    owner: "o",
    repo: "r",
    generation,
    by: "u",
    at: new Date(0).toISOString(),
    ref: `refs/heads/b${n}`,
    before: ZERO,
    after: "1".repeat(40),
    kind: "create",
    requestId: `req${n}`,
  };
}

async function events(
  user: TestUser | null,
  owner: string,
  name: string,
  query = "",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call(
    "GET",
    `/api/repos/${owner}/${name}/events${query}`,
    user === null ? {} : { token: user.token },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function pushMain(owner: TestUser, name: string): Promise<string> {
  const made = await simpleCommit("README.md", "hello\n", "first");
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: made.commitOid }],
        made.objects,
        "report-status",
      ),
    },
  );
  await response.arrayBuffer();
  expect(response.status).toBe(200);
  return made.commitOid;
}

describe("the event feed in the repository object", () => {
  it("numbers events and pages through them", async () => {
    const stub = env.REPO_OBJECT.getByName(`feed${Date.now().toString(36)}`);
    await stub.enqueuePushEvents([pushEvent(1), pushEvent(2), pushEvent(3)]);
    const newest = await stub.readFeed(null, 2, 0);
    expect(newest.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(newest.next).toBe(3);
    const all = await stub.readFeed(0, 10, 0);
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(all.gap).toBe(false);
    const none = await stub.readFeed(3, 10, 0);
    expect(none).toEqual({ events: [], next: 3, gap: false });
    // A cursor past the end starts over, at once even with a wait.
    const started = Date.now();
    expect(await stub.readFeed(9, 10, 10_000)).toEqual({
      events: [],
      next: 3,
      gap: true,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("prunes back to the newest events after a large append", async () => {
    const stub = env.REPO_OBJECT.getByName(`prune${Date.now().toString(36)}`);
    const count = FEED_RETAIN + 300;
    await stub.enqueuePushEvents(
      Array.from({ length: count }, (_, index) => pushEvent(index + 1)),
    );
    await runInDurableObject(stub, async (_, state) => {
      const kept = await state.storage.list({ prefix: "feed:" });
      expect(kept.size).toBe(FEED_RETAIN);
    });
    const page = await stub.readFeed(0, 1, 0);
    expect(page.events[0]?.seq).toBe(301);
    expect(page.gap).toBe(true);
  });

  it("reports pruned events as a gap", async () => {
    const stub = env.REPO_OBJECT.getByName(`gap${Date.now().toString(36)}`);
    await stub.enqueuePushEvents([pushEvent(1), pushEvent(2)]);
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.delete(`feed:${"1".padStart(15, "0")}`);
    });
    const page = await stub.readFeed(0, 10, 0);
    expect(page.events.map((event) => event.seq)).toEqual([2]);
    expect(page.gap).toBe(true);
  });

  it("wakes a waiting reader when an event arrives", async () => {
    const stub = env.REPO_OBJECT.getByName(`wait${Date.now().toString(36)}`);
    await stub.enqueuePushEvents([pushEvent(1)]);
    const started = Date.now();
    const waiting = stub.readFeed(1, 10, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await stub.enqueuePushEvents([pushEvent(2)]);
    const page = await waiting;
    expect(page.events.map((event) => event.seq)).toEqual([2]);
    expect(Date.now() - started).toBeLessThan(5_000);
    // With nothing new, a short wait ends empty.
    expect((await stub.readFeed(2, 10, 50)).events).toEqual([]);
  });

  it("finds a generation's earliest kept event", async () => {
    const stub = env.REPO_OBJECT.getByName(`first${Date.now().toString(36)}`);
    expect(await stub.feedEarliest("g1")).toBeNull();
    await stub.enqueuePushEvents([pushEvent(1), pushEvent(2)]);
    await stub.enqueuePushEvents([pushEvent(3, "g2"), pushEvent(4, "g2")]);
    expect(await stub.feedEarliest("g1")).toBe(1);
    expect(await stub.feedEarliest("g2")).toBe(3);
    // Remembered once found.
    expect(await stub.feedEarliest("g2")).toBe(3);
    expect(await stub.feedEarliest("g3")).toBeNull();
    await stub.clearFeed();
    expect(await stub.feedEarliest("g2")).toBeNull();
    await stub.enqueuePushEvents([pushEvent(5, "g2")]);
    expect(await stub.feedEarliest("g2")).toBe(5);
  });

  it("is cleared on request and keeps numbering after it", async () => {
    const stub = env.REPO_OBJECT.getByName(`clear${Date.now().toString(36)}`);
    await stub.enqueuePushEvents([pushEvent(1)]);
    await stub.clearFeed();
    expect(await stub.readFeed(null, 10, 0)).toEqual({
      events: [],
      next: 1,
      gap: false,
    });
    await stub.enqueuePushEvents([pushEvent(2)]);
    expect(
      (await stub.readFeed(1, 10, 0)).events.map((event) => event.seq),
    ).toEqual([2]);
  });
});

describe("the events route", () => {
  it("lists a repository's events to its readers", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const commit = await pushMain(owner, name);

    const first = await events(owner, owner.login, name);
    expect(first.status).toBe(200);
    expect(first.body["events"]).toEqual([
      expect.objectContaining({
        seq: 1,
        type: "push",
        ref: "refs/heads/main",
        after: commit,
        by: owner.login,
      }),
    ]);
    expect(first.body["next"]).toBe(1);
    expect((await events(outsider, owner.login, name)).status).toBe(404);

    // A held read returns when the next event arrives.
    const waiting = events(owner, owner.login, name, "?after=1&wait=10");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const created = await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/branches/topic`,
      { token: owner.token, body: { target: "main" } },
    );
    expect(created.status).toBe(201);
    const next = await waiting;
    expect(next.body["events"]).toEqual([
      expect.objectContaining({
        seq: 2,
        ref: "refs/heads/topic",
        kind: "create",
      }),
    ]);

    const filtered = await events(
      owner,
      owner.login,
      name,
      "?after=0&types=check",
    );
    expect(filtered.body).toMatchObject({ events: [], next: 2 });
    expect((await events(owner, owner.login, name, "?types=nope")).status).toBe(
      422,
    );
    expect((await events(owner, owner.login, name, "?types=,")).status).toBe(
      422,
    );
    expect(
      (await events(owner, owner.login, name, "?after=9007199254740991"))
        .status,
    ).toBe(200);

    // A filtered held read waits past events the filter drops, for its
    // whole wait. Three seconds, timed from the read's start: the dropped
    // event (the branch write below) lands well inside them even on a slow
    // machine, and a read that returned as that event arrived would end
    // seconds early.
    const startedHeld = Date.now();
    const held = events(
      owner,
      owner.login,
      name,
      "?after=2&types=check&wait=3",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const other = await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/branches/other`,
      { token: owner.token, body: { target: "main" } },
    );
    expect(other.status).toBe(201);
    expect((await held).body).toMatchObject({ events: [], next: 3 });
    expect(Date.now() - startedHeld).toBeGreaterThanOrEqual(2950);
    expect((await events(owner, owner.login, name, "?wait=5")).status).toBe(
      422,
    );
    expect(
      (await events(owner, owner.login, name, "?after=0&limit=500")).status,
    ).toBe(422);
  });

  it("starts empty for a repository made again under the same name", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await pushMain(owner, name);
    expect(
      ((await events(owner, owner.login, name)).body["events"] as unknown[])
        .length,
    ).toBe(1);
    const deleted = await call("DELETE", `/api/repos/${owner.login}/${name}`, {
      token: owner.token,
    });
    expect(deleted.status).toBe(204);
    await createRepo(owner, name);
    const fresh = await events(owner, owner.login, name, "?after=1");
    expect(fresh.body).toMatchObject({
      events: [],
      next: 1,
      gap: false,
      earliest: null,
    });
    // Another incarnation's events are hidden even if they were left.
    await env.REPO_OBJECT.getByName(
      artifactsRepoName(owner.login, name),
    ).enqueuePushEvents([pushEvent(9, "old-generation")]);
    const hidden = await events(owner, owner.login, name);
    expect(hidden.body["events"]).toEqual([]);
    expect(hidden.body["earliest"]).toBeNull();
    // The new incarnation's first event is where paging back stops.
    await pushMain(owner, name);
    expect((await events(owner, owner.login, name)).body["earliest"]).toBe(3);
  });
});
