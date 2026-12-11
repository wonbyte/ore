// Waiting without polling (src/api/eventstream.ts): a repository's events
// as Server-Sent Events that resume from Last-Event-ID, with heartbeats
// and a bounded life; one feed across repositories that shows only what
// the caller may read, now; a cap on open streams per user; and the CI
// and review events agents wait on.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STREAM_LIMITS } from "../src/api/eventstream";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { reportRunFinished } from "../src/ci/callback";
import { requestLogger } from "../src/log";
import worker from "../src/index";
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

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const DEFAULTS = { ...STREAM_LIMITS };

beforeEach(() => {
  Object.assign(STREAM_LIMITS, DEFAULTS);
});
afterEach(() => {
  Object.assign(STREAM_LIMITS, DEFAULTS);
});

interface Frame {
  event: string | null;
  id: string | null;
  data: Record<string, unknown> | null;
  comment: string | null;
}

function parseFrame(text: string): Frame {
  const frame: Frame = { event: null, id: null, data: null, comment: null };
  for (const line of text.split("\n")) {
    if (line.startsWith(":")) frame.comment = line.slice(1).trim();
    else if (line.startsWith("event: ")) frame.event = line.slice(7);
    else if (line.startsWith("id: ")) frame.id = line.slice(4);
    else if (line.startsWith("data: "))
      frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
  }
  return frame;
}

// An open stream, read frame by frame.
class Stream {
  readonly frames: Frame[] = [];
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #ctx: ExecutionContext;
  readonly #decoder = new TextDecoder();
  #buffer = "";
  #done = false;

  constructor(response: Response, ctx: ExecutionContext) {
    this.#reader = response.body!.getReader();
    this.#ctx = ctx;
  }

  get done(): boolean {
    return this.#done;
  }

  get events(): Frame[] {
    return this.frames.filter(
      (frame) => frame.event === null && frame.comment === null,
    );
  }

  // Reads until `check` holds for the frames read so far, or the stream ends.
  async until(
    check: (frames: Frame[]) => boolean,
    timeoutMs = 20_000,
  ): Promise<Frame[]> {
    const deadline = Date.now() + timeoutMs;
    while (!check(this.frames)) {
      if (this.#done) throw new Error("the stream ended first");
      if (Date.now() > deadline) throw new Error("timed out reading");
      const { value, done } = await this.#reader.read();
      if (done) {
        this.#done = true;
        continue;
      }
      this.#buffer += this.#decoder.decode(value, { stream: true });
      for (;;) {
        const end = this.#buffer.indexOf("\n\n");
        if (end === -1) break;
        this.frames.push(parseFrame(this.#buffer.slice(0, end)));
        this.#buffer = this.#buffer.slice(end + 2);
      }
    }
    return this.frames;
  }

  async toEnd(): Promise<Frame[]> {
    try {
      await this.until(() => false, 30_000);
    } catch (error) {
      if (!this.#done) throw error;
    }
    await waitOnExecutionContext(this.#ctx);
    return this.frames;
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel().catch(() => undefined);
  }
}

async function open(
  path: string,
  user: TestUser,
  headers: Record<string, string> = {},
): Promise<{ response: Response; stream: Stream | null }> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, {
      headers: { authorization: `Bearer ${user.token}`, ...headers },
    }),
    env,
    ctx,
  );
  if (response.status !== 200) {
    await response.arrayBuffer();
    return { response, stream: null };
  }
  return { response, stream: new Stream(response, ctx) };
}

async function stream(
  path: string,
  user: TestUser,
  headers: Record<string, string> = {},
): Promise<Stream> {
  const { response, stream } = await open(path, user, headers);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return stream!;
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

// A new branch at main: one push event.
async function branch(user: TestUser, repo: string, name: string) {
  const response = await call("PUT", `/api/repos/${repo}/branches/${name}`, {
    token: user.token,
    body: { target: "main" },
  });
  expect(response.status).toBe(201);
}

async function feed(
  user: TestUser,
  query = "",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call("GET", `/api/events${query}`, {
    token: user.token,
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

function refsOf(body: Record<string, unknown>): string[] {
  return (body["events"] as { repo: string; ref?: string }[]).map(
    (event) => `${event.repo}:${event.ref ?? ""}`,
  );
}

async function mint(
  user: TestUser,
  body: Record<string, unknown>,
): Promise<TestUser & { id: string }> {
  const response = await call("POST", "/api/user/tokens", {
    token: user.token,
    body,
  });
  expect(response.status).toBe(201);
  const value = (await response.json()) as { token: string; id: string };
  return { login: user.login, token: value.token, id: value.id };
}

async function grant(owner: TestUser, repo: string, user: TestUser) {
  const response = await call(
    "PUT",
    `/api/repos/${repo}/collaborators/${user.login}`,
    { token: owner.token, body: { role: "read" } },
  );
  expect(response.status).toBe(200);
}

async function revoke(owner: TestUser, repo: string, user: TestUser) {
  const response = await call(
    "DELETE",
    `/api/repos/${repo}/collaborators/${user.login}`,
    { token: owner.token },
  );
  expect(response.status).toBe(204);
}

describe("a repository's event stream", () => {
  it("delivers events with their cursors and resumes from Last-Event-ID", async () => {
    STREAM_LIMITS.lifetimeMs = 20_000;
    const owner = await createUser();
    const outsider = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    const commit = await pushMain(owner, name);
    const path = `/api/repos/${repo}/events/stream`;

    // From the start of the feed: the push already there, then one made
    // while the stream is open.
    const first = await stream(`${path}?after=0`, owner);
    await first.until((frames) => frames.length >= 2);
    expect(first.frames[0]).toMatchObject({
      event: "ready",
      id: "0",
      data: { next: "0", repositories: [repo] },
    });
    expect(first.frames[1]).toMatchObject({
      event: null,
      id: "1",
      data: { seq: 1, type: "push", ref: "refs/heads/main", after: commit },
    });
    await branch(owner, repo, "topic");
    await first.until((frames) => frames.length >= 3);
    expect(first.frames[2]).toMatchObject({
      id: "2",
      data: { seq: 2, ref: "refs/heads/topic" },
    });
    await first.cancel();

    // Two events while nobody listens; the client comes back with the
    // last id it saw, which wins over the URL's after.
    await branch(owner, repo, "missed-a");
    await branch(owner, repo, "missed-b");
    const resumed = await stream(`${path}?after=0`, owner, {
      "last-event-id": "2",
    });
    await resumed.until((frames) => frames.length >= 3);
    expect(resumed.frames[0]).toMatchObject({ event: "ready", id: "2" });
    expect(resumed.events.map((frame) => frame.id)).toEqual(["3", "4"]);
    expect(resumed.events.map((frame) => frame.data?.["ref"])).toEqual([
      "refs/heads/missed-a",
      "refs/heads/missed-b",
    ]);
    await resumed.cancel();

    // With no cursor at all, only what happens from now on.
    const live = await stream(`${path}?types=push`, owner);
    await live.until((frames) => frames.length >= 1);
    expect(live.frames[0]).toMatchObject({ event: "ready", id: "4" });
    await branch(owner, repo, "later");
    await live.until((frames) => frames.length >= 2);
    expect(live.events.map((frame) => frame.id)).toEqual(["5"]);
    await live.cancel();

    // The JSON API's checks: unreadable answers 404, anonymous 401, a bad
    // cursor 422.
    expect((await open(path, outsider)).response.status).toBe(404);
    const anonymous = await worker.fetch(
      new Request(`${BASE}${path}`),
      env,
      createExecutionContext(),
    );
    expect(anonymous.status).toBe(401);
    expect(
      (await open(`${path}`, owner, { "last-event-id": "nope" })).response
        .status,
    ).toBe(422);
    expect((await open(`${path}?types=nope`, owner)).response.status).toBe(422);
  });

  it("sends a heartbeat comment while nothing happens", async () => {
    STREAM_LIMITS.heartbeatMs = 150;
    STREAM_LIMITS.lifetimeMs = 1_200;
    const owner = await createUser();
    const name = await createRepo(owner);
    const frames = await (
      await stream(`/api/repos/${owner.login}/${name}/events/stream`, owner)
    ).toEnd();
    const beats = frames.filter((frame) => frame.comment === "heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(3);
    expect(beats.length).toBeLessThanOrEqual(10);
  });

  it("closes cleanly after its lifetime", async () => {
    STREAM_LIMITS.lifetimeMs = 800;
    STREAM_LIMITS.perUser = 1;
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}/events/stream`;
    const started = Date.now();
    const frames = await (await stream(path, owner)).toEnd();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(750);
    expect(took).toBeLessThan(10_000);
    expect(frames[0]?.event).toBe("ready");
    expect(frames.at(-1)).toMatchObject({
      event: "close",
      id: null,
      data: { reason: "lifetime" },
    });
    // Its lease was given back: the user's one stream may open again.
    const again = await stream(path, owner);
    await again.cancel();
  });

  it("caps the streams a user holds open at once", async () => {
    STREAM_LIMITS.perUser = 2;
    STREAM_LIMITS.heartbeatMs = 100;
    STREAM_LIMITS.lifetimeMs = 30_000;
    const owner = await createUser();
    const other = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const path = `/api/repos/${owner.login}/${name}/events/stream`;
    const a = await stream(path, owner);
    // Another token of the same user counts too.
    const second = await mint(owner, { scope: "read" });
    const b = await stream(
      `/api/events/stream?repos=${owner.login}/${name}`,
      second,
    );
    const refused = await open(path, owner);
    expect(refused.response.status).toBe(429);
    expect(refused.response.headers.get("retry-after")).toBe("60");
    // Someone else's streams are their own.
    const theirs = await stream(path, other);
    await theirs.cancel();
    // A stream whose client went away gives its lease back (at its next
    // heartbeat).
    await a.cancel();
    const reopened = await waitFor(async () => {
      const { response, stream } = await open(path, owner);
      return response.status === 200 ? stream! : undefined;
    });
    await reopened.cancel();
    await b.cancel();
  });

  it("stops when the caller loses access mid-stream", async () => {
    STREAM_LIMITS.lifetimeMs = 20_000;
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    await pushMain(owner, name);
    await grant(owner, repo, reader);
    const live = await stream(`/api/repos/${repo}/events/stream`, reader);
    await live.until((frames) => frames.length >= 1);
    await branch(owner, repo, "seen");
    await live.until((frames) => frames.length >= 2);
    await revoke(owner, repo, reader);
    await branch(owner, repo, "secret");
    const frames = await live.toEnd();
    expect(frames.at(-1)).toMatchObject({
      event: "close",
      data: { reason: "access" },
    });
    expect(frames.map((frame) => frame.data?.["ref"])).not.toContain(
      "refs/heads/secret",
    );
  });

  it("stops when its token is deleted mid-stream", async () => {
    STREAM_LIMITS.lifetimeMs = 20_000;
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    await pushMain(owner, name);
    const agent = await mint(owner, { scope: "read" });
    const live = await stream(`/api/repos/${repo}/events/stream`, agent);
    await live.until((frames) => frames.length >= 1);
    const deleted = await call("DELETE", `/api/user/tokens/${agent.id}`, {
      token: owner.token,
    });
    expect(deleted.status).toBe(204);
    await branch(owner, repo, "after-revoke");
    const frames = await live.toEnd();
    expect(frames.at(-1)).toMatchObject({ data: { reason: "access" } });
    expect(frames.map((frame) => frame.data?.["ref"])).not.toContain(
      "refs/heads/after-revoke",
    );
  });
});

describe("the feed across repositories", () => {
  it("shows the caller's readable repositories, narrowed by repos and types", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const [a, b] = await Promise.all([
      createRepo(owner, undefined, { visibility: "private" }),
      createRepo(owner, undefined, { visibility: "private" }),
    ]);
    const theirs = await createRepo(stranger, undefined, {
      visibility: "private",
    });
    await pushMain(owner, a);
    await pushMain(owner, b);
    await pushMain(stranger, theirs);

    // By default, the caller's own repositories.
    const all = await feed(owner);
    expect(all.status).toBe(200);
    expect(new Set(all.body["repositories"] as string[])).toEqual(
      new Set([`${owner.login}/${a}`, `${owner.login}/${b}`]),
    );
    expect(new Set(refsOf(all.body))).toEqual(
      new Set([`${a}:refs/heads/main`, `${b}:refs/heads/main`]),
    );
    // A repository the caller cannot read answers as a missing one.
    expect(
      (await feed(owner, `?repos=${stranger.login}/${theirs}`)).status,
    ).toBe(404);
    expect(
      (
        await feed(
          owner,
          `?repos=${owner.login}/${a},${stranger.login}/${theirs}`,
        )
      ).status,
    ).toBe(404);
    expect((await feed(owner, `?repos=${owner.login}/nope`)).status).toBe(404);
    expect((await feed(owner, `?repos=bad`)).status).toBe(422);
    // A read collaborator may name it.
    await grant(stranger, `${stranger.login}/${theirs}`, owner);
    const shared = await feed(owner, `?repos=${stranger.login}/${theirs}`);
    expect(shared.status).toBe(200);
    expect(refsOf(shared.body)).toEqual([`${theirs}:refs/heads/main`]);

    // The cursor resumes each repository where it was, and a held read
    // wakes for any of them.
    const next = all.body["next"] as string;
    const waiting = feed(owner, `?after=${encodeURIComponent(next)}&wait=10`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await branch(owner, `${owner.login}/${b}`, "topic");
    const woke = await waiting;
    expect(refsOf(woke.body)).toEqual([`${b}:refs/heads/topic`]);
    const quiet = await feed(
      owner,
      `?after=${encodeURIComponent(woke.body["next"] as string)}`,
    );
    expect(quiet.body["events"]).toEqual([]);

    // types narrows it.
    expect(
      (await feed(owner, `?after=${encodeURIComponent(next)}&types=check`))
        .body["events"],
    ).toEqual([]);
    expect((await feed(owner, "?types=nope")).status).toBe(422);
    expect((await feed(owner, "?after=%7Bbad")).status).toBe(422);
    expect((await feed(owner, "?wait=3")).status).toBe(422);
  });

  it("follows only a fine-grained token's repositories", async () => {
    STREAM_LIMITS.lifetimeMs = 20_000;
    const owner = await createUser();
    const [a, b] = await Promise.all([
      createRepo(owner, undefined, { visibility: "private" }),
      createRepo(owner, undefined, { visibility: "private" }),
    ]);
    await pushMain(owner, a);
    await pushMain(owner, b);
    const agent = await mint(owner, {
      scope: "write",
      repositories: [`${owner.login}/${a}`],
    });
    const only = await feed(agent);
    expect(only.status).toBe(200);
    expect(only.body["repositories"]).toEqual([`${owner.login}/${a}`]);
    expect(refsOf(only.body)).toEqual([`${a}:refs/heads/main`]);
    // Naming the other one is refused as for a missing repository.
    expect((await feed(agent, `?repos=${owner.login}/${b}`)).status).toBe(404);
    expect(
      (await open(`/api/events/stream?repos=${owner.login}/${b}`, agent))
        .response.status,
    ).toBe(404);
    expect(
      (await open(`/api/repos/${owner.login}/${b}/events/stream`, agent))
        .response.status,
    ).toBe(404);

    // Its stream carries its repository's events and never the other's.
    const live = await stream("/api/events/stream", agent);
    await live.until((frames) => frames.length >= 1);
    expect(live.frames[0]?.data?.["repositories"]).toEqual([
      `${owner.login}/${a}`,
    ]);
    await branch(owner, `${owner.login}/${b}`, "hidden");
    await branch(owner, `${owner.login}/${a}`, "shown");
    await live.until((frames) => frames.length >= 2);
    expect(live.events.map((frame) => frame.data?.["ref"])).toEqual([
      "refs/heads/shown",
    ]);
    await live.cancel();
  });

  it("drops a private repository whose access is taken away, and resumes the rest", async () => {
    STREAM_LIMITS.lifetimeMs = 20_000;
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const mine = await createRepo(reader, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    const own = `${reader.login}/${mine}`;
    await pushMain(owner, name);
    await pushMain(reader, mine);
    await grant(owner, repo, reader);

    const live = await stream(
      `/api/events/stream?repos=${repo},${own}`,
      reader,
    );
    await live.until((frames) => frames.length >= 1);
    await branch(owner, repo, "seen");
    await live.until((frames) => frames.length >= 2);
    const seenAt = live.frames[1]!.id!;

    await revoke(owner, repo, reader);
    await branch(owner, repo, "secret");
    await branch(reader, own, "mine");
    await live.until((frames) =>
      frames.some((frame) => frame.data?.["ref"] === "refs/heads/mine"),
    );
    expect(live.events.map((frame) => frame.data?.["ref"])).toEqual([
      "refs/heads/seen",
      "refs/heads/mine",
    ]);
    await live.cancel();

    // Resuming from a cursor taken while it could read: still nothing of
    // that repository, by name or by default.
    expect(
      (
        await open(`/api/events/stream?repos=${repo},${own}`, reader, {
          "last-event-id": seenAt,
        })
      ).response.status,
    ).toBe(404);
    const resumed = await feed(reader, `?after=${encodeURIComponent(seenAt)}`);
    expect(resumed.body["repositories"]).toEqual([own]);
    expect(refsOf(resumed.body)).toEqual([`${mine}:refs/heads/mine`]);
  });
});

describe("events agents wait on", () => {
  it("carries a review's verdict and CI runs starting and finishing", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    await pushMain(owner, name);
    const pipeline = JSON.stringify({
      steps: [{ name: "test", run: "npm test" }],
    });
    const wrote = await call(
      "PUT",
      `/api/repos/${repo}/contents/.ore/ci.json`,
      {
        token: owner.token,
        body: { content: pipeline, message: "ci", branch: "main" },
      },
    );
    expect(wrote.status, await wrote.clone().text()).toBe(201);
    const started = await call("POST", `/api/repos/${repo}/ci/runs`, {
      token: owner.token,
      body: { ref: "main" },
    });
    expect([200, 202]).toContain(started.status);
    const run = (await started.json()) as { id: string; sha: string };

    const ci = await waitFor(async () => {
      const page = await feed(owner, `?repos=${repo}&types=check&limit=100`);
      const events = page.body["events"] as Record<string, unknown>[];
      return events.some((event) => event["action"] === "created")
        ? events
        : undefined;
    });
    expect(ci).toContainEqual(
      expect.objectContaining({
        type: "check",
        action: "created",
        check: "ore/ci",
        status: "in_progress",
        run: run.id,
        sha: run.sha,
      }),
    );
    const record = (await catalog.getRepo(owner.login, name))!;
    expect(
      await reportRunFinished(env, catalog, requestLogger("test"), {
        id: run.id,
        artifactsName: record.artifactsName,
        owner: owner.login,
        name,
        sha: run.sha,
        status: "failed",
      }),
    ).toBe(true);
    const finished = await feed(owner, `?repos=${repo}&types=check&limit=100`);
    expect(finished.body["events"]).toContainEqual(
      expect.objectContaining({
        action: "updated",
        check: "ore/ci",
        status: "completed",
        conclusion: "failure",
        run: run.id,
      }),
    );

    // A pull request and its approval.
    await branch(owner, repo, "feature");
    const changed = await call("PUT", `/api/repos/${repo}/contents/b.txt`, {
      token: owner.token,
      body: { content: "b\n", message: "b", branch: "feature" },
    });
    expect(changed.status, await changed.clone().text()).toBe(201);
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: owner.token,
      body: { title: "B", head: "feature", base: "main" },
    });
    expect(opened.status, await opened.clone().text()).toBe(201);
    const number = ((await opened.json()) as { number: number }).number;
    const reviewer = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reviewer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const reviewed = await call(
      "POST",
      `/api/repos/${repo}/pulls/${number}/reviews`,
      { token: reviewer.token, body: { verdict: "approve" } },
    );
    expect(reviewed.status, await reviewed.clone().text()).toBe(201);
    const pulls = await feed(
      owner,
      `?repos=${repo}&types=pull_request&limit=100`,
    );
    expect(pulls.body["events"]).toContainEqual(
      expect.objectContaining({
        type: "pull_request",
        action: "reviewed",
        number,
        review: "approve",
        by: reviewer.login,
      }),
    );
  });
});
