// Provenance and limits per agent (src/api/agents.ts, src/catalog/
// agents.ts): an agent's work names its owner and the session it gave
// (X-Ore-Session) wherever an author is shown and in the event feed; its
// owner sets quotas that ore enforces with stable 429s; and a page lists
// what it did, in the repositories the viewer may read.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  activityOrder,
  addActivity,
  charge,
  DAY_MS,
  HOUR_MS,
  isValidSession,
  MAX_ACTIVITY_PER_HOUR,
  usedIn,
  type ActivityBucket,
  type AgentActivityEntry,
} from "../src/catalog/agents";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { tokenRouteProblem } from "../src/api/tokenroutes";
import type { PatRecord } from "../src/catalog/model";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  finishRuns,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const FORM = "application/x-www-form-urlencoded";

async function makeAgent(owner: TestUser): Promise<TestUser> {
  const login = unique("bot");
  const response = await call("POST", "/admin/users", {
    admin: true,
    body: { login, kind: "agent", owner: owner.login },
  });
  if (response.status !== 201)
    throw new Error(`agent: ${response.status} ${await response.text()}`);
  const { token } = (await response.json()) as { token: string };
  return { login, token };
}

async function grant(
  owner: TestUser,
  repo: string,
  login: string,
): Promise<void> {
  const response = await call(
    "PUT",
    `/api/repos/${repo}/collaborators/${login}`,
    { token: owner.token, body: { role: "write" } },
  );
  expect(response.status).toBeLessThan(300);
}

async function commitFile(
  name: string,
  parent?: string,
  extra: { name: string; oid: string; mode: "40000" | "100644" }[] = [],
): Promise<{ oid: string; objects: GitObject[] }> {
  const file = await blob(`${name}\n`);
  const root = await tree([...extra, { mode: "100644", name, oid: file.oid }]);
  const head = await commit({
    tree: root.oid,
    message: name,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  return { oid: head.oid, objects: [file, root, head] };
}

async function push(
  token: string,
  repo: string,
  ref: string,
  made: { oid: string; objects: GitObject[] },
  old: string = ZERO,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(token),
      "content-type": "application/x-git-receive-pack-request",
      ...headers,
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: made.oid }],
      made.objects,
      "report-status",
    ),
  });
  return {
    status: response.status,
    text: new TextDecoder().decode(await response.arrayBuffer()),
  };
}

// A repository of a new owner's, with main, and an agent of theirs that
// writes to it.
async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner);
  const repo = `${owner.login}/${name}`;
  const base = await commitFile("base.txt");
  expect(
    (await push(owner.token, repo, "refs/heads/main", base)).text,
  ).toContain("unpack ok");
  const agent = await makeAgent(owner);
  await grant(owner, repo, agent.login);
  return { owner, repo, agent, main: base.oid };
}

function setQuotas(
  token: string | null,
  login: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return call("PATCH", `/api/users/${login}/quotas`, {
    ...(token === null ? { admin: true } : { token }),
    body,
  });
}

interface Activity {
  entries: (AgentActivityEntry & { owner: string; name: string })[];
  next: string | null;
  dropped: number;
}

async function activity(
  token: string,
  login: string,
  query = "",
): Promise<Activity> {
  const response = await call("GET", `/api/users/${login}/activity${query}`, {
    token,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Activity;
}

describe("the pure rules", () => {
  it("count in fixed windows and refuse at the limit", () => {
    const now = 10 * DAY_MS + 5 * HOUR_MS + 1234;
    let usage = {};
    for (let i = 0; i < 3; i++) {
      const charged = charge(usage, "pushesPerHour", 3, now);
      expect(charged.ok).toBe(true);
      if (charged.ok) usage = charged.usage;
    }
    expect(usedIn(usage, "pushesPerHour", now)).toBe(3);
    const refused = charge(usage, "pushesPerHour", 3, now);
    expect(refused).toEqual({
      ok: false,
      retryAfterSeconds: Math.ceil((HOUR_MS - 1234) / 1000),
    });
    // The next hour starts again from nothing.
    expect(usedIn(usage, "pushesPerHour", now + HOUR_MS)).toBe(0);
    expect(charge(usage, "pushesPerHour", 3, now + HOUR_MS).ok).toBe(true);
    // A limit of 0 refuses everything.
    expect(charge({}, "pullsPerDay", 0, now).ok).toBe(false);
  });

  it("keep an hour's log bounded, in order, without duplicates", () => {
    const entry = (n: number): AgentActivityEntry => ({
      id: `e${n}`,
      at: new Date(n * 1000).toISOString(),
      type: "issue",
      action: "opened",
      owner: "o",
      name: "r",
      generation: "g",
      number: n,
      provenance: { owner: "o" },
    });
    let bucket: ActivityBucket = { hour: 0, entries: [], dropped: 0 };
    bucket = addActivity(bucket, [entry(1), entry(2)]);
    bucket = addActivity(bucket, [entry(2), entry(3)]);
    expect(bucket.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
    bucket = addActivity(
      bucket,
      Array.from({ length: MAX_ACTIVITY_PER_HOUR }, (_, i) => entry(10 + i)),
    );
    expect(bucket.entries).toHaveLength(MAX_ACTIVITY_PER_HOUR);
    expect(bucket.dropped).toBe(3);
    // Keys count down: a later hour lists first.
    expect(activityOrder(11) < activityOrder(10)).toBe(true);
  });

  it("take bounded session references", () => {
    expect(isValidSession("run-42")).toBe(true);
    expect(isValidSession("ticket:ORE.7h_1")).toBe(true);
    expect(isValidSession("a".repeat(64))).toBe(true);
    expect(isValidSession("a".repeat(65))).toBe(false);
    expect(isValidSession("")).toBe(false);
    expect(isValidSession("-leading")).toBe(false);
    expect(isValidSession("has space")).toBe(false);
    expect(isValidSession("<script>")).toBe(false);
  });
});

describe("an agent's provenance", () => {
  it("is on its issues, comments, pull requests, reviews and the event feed", async () => {
    const f = await fixture();
    const session = { "x-ore-session": "run-7h" };
    // An issue and a comment, by the agent with a session.
    const issue = await call("POST", `/api/repos/${f.repo}/issues`, {
      token: f.agent.token,
      headers: session,
      body: { title: "From the agent" },
    });
    expect(issue.status).toBe(201);
    const issued = (await issue.json()) as { number: number };
    expect(issued).toMatchObject({
      author: f.agent.login,
      provenance: { owner: f.owner.login, session: "run-7h" },
    });
    const comment = await call(
      "POST",
      `/api/repos/${f.repo}/issues/${issued.number}/comments`,
      { token: f.agent.token, body: { body: "no session this time" } },
    );
    expect(comment.status).toBe(201);
    expect(await comment.json()).toMatchObject({
      provenance: { owner: f.owner.login },
    });
    // A person's work has none, whatever they send.
    const human = await call("POST", `/api/repos/${f.repo}/issues`, {
      token: f.owner.token,
      headers: { "x-ore-session": "not checked for people!" },
      body: { title: "From the owner" },
    });
    expect(human.status).toBe(201);
    expect(await human.json()).not.toHaveProperty("provenance");
    // A bad session is refused before anything is written.
    const bad = await call("POST", `/api/repos/${f.repo}/issues`, {
      token: f.agent.token,
      headers: { "x-ore-session": "has spaces" },
      body: { title: "Refused" },
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { reason: string }).reason).toContain(
      "x-ore-session",
    );

    // A branch pushed with git, then a pull request, a review, a thread
    // and a reply.
    const topic = await commitFile("topic.txt", f.main);
    const pushed = await push(
      f.agent.token,
      f.repo,
      "refs/heads/topic",
      topic,
      ZERO,
      session,
    );
    expect(pushed.text).toContain("unpack ok");
    const pull = await call("POST", `/api/repos/${f.repo}/pulls`, {
      token: f.agent.token,
      headers: session,
      body: { title: "Agent change", head: "topic" },
    });
    expect(pull.status).toBe(201);
    const opened = (await pull.json()) as { number: number };
    expect(opened).toMatchObject({
      provenance: { owner: f.owner.login, session: "run-7h" },
    });
    const reviewer = await makeAgent(await createUser());
    await grant(f.owner, f.repo, reviewer.login);
    const review = await call(
      "POST",
      `/api/repos/${f.repo}/pulls/${opened.number}/reviews`,
      {
        token: reviewer.token,
        body: {
          verdict: "comment",
          body: "looks fine",
          findings: [{ path: "topic.txt", line: 1, body: "a finding" }],
        },
      },
    );
    expect(review.status).toBe(201);
    const reviews = (await (
      await call("GET", `/api/repos/${f.repo}/pulls/${opened.number}/reviews`, {
        token: f.owner.token,
      })
    ).json()) as { reviews: { author: string; provenance?: unknown }[] };
    expect(
      reviews.reviews.find((entry) => entry.author === reviewer.login)
        ?.provenance,
    ).toMatchObject({ owner: expect.any(String) });
    const threads = (await (
      await call("GET", `/api/repos/${f.repo}/pulls/${opened.number}/threads`, {
        token: f.owner.token,
      })
    ).json()) as { threads: { id: string; provenance?: unknown }[] };
    expect(threads.threads[0]?.provenance).toBeDefined();
    const reply = await call(
      "POST",
      `/api/repos/${f.repo}/pulls/${opened.number}/threads/${threads.threads[0]!.id}/comments`,
      { token: f.agent.token, headers: session, body: { body: "fixed" } },
    );
    expect(reply.status).toBe(201);
    expect(await reply.json()).toMatchObject({
      provenance: { owner: f.owner.login, session: "run-7h" },
    });

    // The event feed carries it on the agent's events only.
    const events = await waitFor(async () => {
      const page = (await (
        await call("GET", `/api/repos/${f.repo}/events?limit=100`, {
          token: f.owner.token,
        })
      ).json()) as {
        events: {
          type: string;
          action?: string;
          by: string;
          provenance?: { owner: string; session?: string };
        }[];
      };
      return page.events.some(
        (event) => event.type === "pull_request" && event.action === "opened",
      )
        ? page.events
        : undefined;
    });
    const mine = events.filter((event) => event.by === f.agent.login);
    expect(mine.length).toBeGreaterThanOrEqual(4);
    for (const event of mine)
      expect(event.provenance?.owner).toBe(f.owner.login);
    expect(
      events.find(
        (event) => event.type === "push" && event.by === f.agent.login,
      )?.provenance,
    ).toEqual({ owner: f.owner.login, session: "run-7h" });
    for (const event of events.filter((e) => e.by === f.owner.login))
      expect(event.provenance).toBeUndefined();

    // A bad session refuses a git push too.
    const refused = await push(
      f.agent.token,
      f.repo,
      "refs/heads/other",
      topic,
      ZERO,
      { "x-ore-session": "a b" },
    );
    expect(refused.status).toBe(400);
  });

  it("shows for whom on the pages", async () => {
    const f = await fixture();
    const issue = (await (
      await call("POST", `/api/repos/${f.repo}/issues`, {
        token: f.agent.token,
        headers: { "x-ore-session": "page-session" },
        body: { title: "Shown" },
      })
    ).json()) as { number: number };
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: f.owner.token }).toString(),
    });
    const cookie = login.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const html = await (
      await call("GET", `/${f.repo}/issues/${issue.number}`, {
        headers: { cookie },
      })
    ).text();
    expect(html).toContain(`class="provenance muted"`);
    expect(html).toContain("page-session");
    // The agent's profile links its page.
    const profile = await (
      await call("GET", `/${f.agent.login}`, { headers: { cookie } })
    ).text();
    expect(profile).toContain(`/settings/agents/${f.agent.login}`);
  });
});

describe("an agent's quotas", () => {
  it("are read by its owner, a site administrator and itself, and set by the first two", async () => {
    const f = await fixture();
    const stranger = await createUser();
    const admin = await createUser(true);
    const read = async (token: string) =>
      call("GET", `/api/users/${f.agent.login}/quotas`, { token });
    for (const token of [f.owner.token, admin.token, f.agent.token])
      expect((await read(token)).status).toBe(200);
    expect((await read(stranger.token)).status).toBe(403);
    expect(
      (await call("GET", `/api/users/${f.agent.login}/quotas`)).status,
    ).toBe(401);
    expect(
      (
        await call("GET", `/api/users/${f.owner.login}/quotas`, {
          token: f.owner.token,
        })
      ).status,
    ).toBe(404);
    const initial = (await (await read(f.owner.token)).json()) as {
      quotas: Record<string, number | null>;
      usage: Record<string, { used: number } | null>;
      ciPlaces: number;
    };
    // Every quota is off until set.
    expect(Object.values(initial.quotas).every((v) => v === null)).toBe(true);
    expect(initial.ciPlaces).toBe(2);

    // The owner sets some.
    const set = await setQuotas(f.owner.token, f.agent.login, {
      pullsPerDay: 5,
      concurrentCiRuns: 1,
    });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({
      quotas: { pullsPerDay: 5, concurrentCiRuns: 1, pushesPerHour: null },
    });
    // A site administrator and the operator too; null turns one off.
    expect(
      (await setQuotas(admin.token, f.agent.login, { pullsPerDay: null }))
        .status,
    ).toBe(200);
    expect(
      (await setQuotas(null, f.agent.login, { commentsPerHour: 100 })).status,
    ).toBe(200);
    expect(
      (
        (await (await read(f.agent.token)).json()) as {
          quotas: Record<string, number | null>;
        }
      ).quotas,
    ).toMatchObject({
      pullsPerDay: null,
      concurrentCiRuns: 1,
      commentsPerHour: 100,
    });

    // Not the agent itself, nor a stranger.
    expect(
      (await setQuotas(f.agent.token, f.agent.login, { pullsPerDay: 1000 }))
        .status,
    ).toBe(403);
    expect(
      (await setQuotas(stranger.token, f.agent.login, { pullsPerDay: 1 }))
        .status,
    ).toBe(403);
    // The owner needs an admin-scoped token, and no restricted one.
    const writeToken = (await (
      await call("POST", "/api/user/tokens", {
        token: f.owner.token,
        body: { scope: "write", label: "w" },
      })
    ).json()) as { token: string };
    expect(
      (await setQuotas(writeToken.token, f.agent.login, { pullsPerDay: 9 }))
        .status,
    ).toBe(403);
    const restricted = (await (
      await call("POST", "/api/user/tokens", {
        token: f.owner.token,
        body: { scope: "admin", label: "r", repositories: [f.repo] },
      })
    ).json()) as { token: string };
    expect(
      (await setQuotas(restricted.token, f.agent.login, { pullsPerDay: 9 }))
        .status,
    ).toBe(403);
    // The agent's own restricted token reads its quotas, to pace itself.
    const agentRestricted = (await (
      await call("POST", "/api/user/tokens", {
        token: f.agent.token,
        body: { scope: "write", label: "r", repositories: [f.repo] },
      })
    ).json()) as { token: string };
    expect((await read(agentRestricted.token)).status).toBe(200);

    // Values are checked.
    for (const body of [
      { concurrentCiRuns: 3 },
      { pullsPerDay: -1 },
      { pushesPerHour: 1.5 },
      { pushesPerHour: "10" },
      { unknownQuota: 1 },
      {},
    ])
      expect((await setQuotas(f.owner.token, f.agent.login, body)).status).toBe(
        422,
      );
    // Agents only.
    expect(
      (await setQuotas(null, f.owner.login, { pullsPerDay: 1 })).status,
    ).toBe(404);
  });

  it("refuse pull requests, comments and pushes past them with a stable 429", async () => {
    const f = await fixture();
    expect(
      (
        await setQuotas(f.owner.token, f.agent.login, {
          pullsPerDay: 1,
          commentsPerHour: 2,
          pushesPerHour: 2,
        })
      ).status,
    ).toBe(200);
    // Pushes: one with git, one through the refs API, then refused.
    const a = await commitFile("a.txt", f.main);
    expect(
      (await push(f.agent.token, f.repo, "refs/heads/a", a)).text,
    ).toContain("unpack ok");
    expect(
      (
        await call("PUT", `/api/repos/${f.repo}/branches/b`, {
          token: f.agent.token,
          body: { target: f.main },
        })
      ).status,
    ).toBeLessThan(300);
    const c = await commitFile("c.txt", f.main);
    const refusedPush = await push(f.agent.token, f.repo, "refs/heads/c", c);
    expect(refusedPush.text).toContain("agent quota pushesPerHour reached");
    expect(refusedPush.text).not.toContain("ok refs/heads/c");
    const refusedRef = await call("PUT", `/api/repos/${f.repo}/branches/d`, {
      token: f.agent.token,
      body: { target: f.main },
    });
    expect(refusedRef.status).toBe(429);
    expect(refusedRef.headers.get("x-ore-quota")).toBe("pushesPerHour");
    // The owner's own pushes are not the agent's.
    expect(
      (await push(f.owner.token, f.repo, "refs/heads/c", c)).text,
    ).toContain("unpack ok");

    // Pull requests: one a day.
    const first = await call("POST", `/api/repos/${f.repo}/pulls`, {
      token: f.agent.token,
      body: { title: "first", head: "a" },
    });
    expect(first.status).toBe(201);
    const second = await call("POST", `/api/repos/${f.repo}/pulls`, {
      token: f.agent.token,
      body: { title: "second", head: "c" },
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(second.headers.get("x-ore-quota")).toBe("pullsPerDay");
    expect(await second.json()).toMatchObject({
      error: "rate_limited",
      quota: "pullsPerDay",
      limit: 1,
      retryAfter: expect.any(Number),
    });
    // Comments: an issue comment and a thread reply count alike.
    const number = ((await first.json()) as { number: number }).number;
    const issue = (await (
      await call("POST", `/api/repos/${f.repo}/issues`, {
        token: f.owner.token,
        body: { title: "talk" },
      })
    ).json()) as { number: number };
    const comment = () =>
      call("POST", `/api/repos/${f.repo}/issues/${issue.number}/comments`, {
        token: f.agent.token,
        body: { body: "hi" },
      });
    expect((await comment()).status).toBe(201);
    expect(
      (
        await call("POST", `/api/repos/${f.repo}/pulls/${number}/threads`, {
          token: f.agent.token,
          body: { body: "a thread" },
        })
      ).status,
    ).toBe(201);
    const third = await comment();
    expect(third.status).toBe(429);
    expect(third.headers.get("x-ore-quota")).toBe("commentsPerHour");
    // The use shows on the quotas.
    const quotas = (await (
      await call("GET", `/api/users/${f.agent.login}/quotas`, {
        token: f.owner.token,
      })
    ).json()) as { usage: Record<string, { used: number }> };
    expect(quotas.usage["pullsPerDay"]?.used).toBe(1);
    expect(quotas.usage["commentsPerHour"]?.used).toBe(2);
    expect(quotas.usage["pushesPerHour"]?.used).toBe(2);
    // Raised by the owner, the agent goes on.
    await setQuotas(f.owner.token, f.agent.login, { pullsPerDay: null });
    expect(
      (
        await call("POST", `/api/repos/${f.repo}/pulls`, {
          token: f.agent.token,
          body: { title: "second", head: "c" },
        })
      ).status,
    ).toBe(201);
  });

  it("hold CI runs to a day's count and to runs at once", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const pipeline = await blob(
      JSON.stringify({
        on: { branches: ["never"] },
        steps: [{ name: "test", run: "npm test" }],
      }),
    );
    const ore = await tree([
      { mode: "100644", name: "ci.json", oid: pipeline.oid },
    ]);
    const extra = [{ mode: "40000" as const, name: ".ore", oid: ore.oid }];
    const tips: Record<string, string> = {};
    for (const branch of ["a", "b", "c", "d", "e"]) {
      const made = await commitFile(`${branch}.txt`, undefined, extra);
      expect(
        (
          await push(owner.token, repo, `refs/heads/${branch}`, {
            oid: made.oid,
            objects: [pipeline, ore, ...made.objects],
          })
        ).text,
      ).toContain("unpack ok");
      tips[branch] = made.oid;
    }
    const agent = await makeAgent(owner);
    await grant(owner, repo, agent.login);
    const start = (ref: string, token = agent.token) =>
      call("POST", `/api/repos/${repo}/ci/runs`, {
        token,
        headers: { "x-ore-session": "ci-1" },
        body: { ref },
      });

    // One at a time: a second while the first runs is refused.
    await setQuotas(owner.token, agent.login, { concurrentCiRuns: 1 });
    const first = await start("a");
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({
      by: agent.login,
      provenance: { owner: owner.login, session: "ci-1" },
    });
    const second = await start("b");
    expect(second.status).toBe(429);
    expect(second.headers.get("x-ore-quota")).toBe("concurrentCiRuns");
    // The owner's own start is not held to the agent's quota.
    expect((await start("b", owner.token)).status).toBe(202);
    // Once the agent's run finished, it may start another.
    await finishRuns(owner.token, repo);
    expect((await start("c")).status).toBe(202);
    await finishRuns(owner.token, repo);

    // One a day, counted from when the quota is set.
    await setQuotas(owner.token, agent.login, {
      concurrentCiRuns: null,
      ciRunsPerDay: 1,
    });
    expect((await start("d")).status).toBe(202);
    await finishRuns(owner.token, repo);
    const refused = await start("e");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("x-ore-quota")).toBe("ciRunsPerDay");
    // The refusal is in the run history, saying why.
    const runs = (await (
      await call("GET", `/api/repos/${repo}/ci/runs`, { token: owner.token })
    ).json()) as { runs: { by: string; error?: string }[] };
    expect(
      runs.runs.some(
        (run) =>
          run.by === agent.login &&
          run.error?.startsWith("agent quota ciRunsPerDay reached"),
      ),
    ).toBe(true);
  });
});

describe("an agent's activity", () => {
  it("lists what it did for its owner, the agent and site administrators", async () => {
    const f = await fixture();
    const issue = await call("POST", `/api/repos/${f.repo}/issues`, {
      token: f.agent.token,
      headers: { "x-ore-session": "act-1" },
      body: { title: "logged" },
    });
    expect(issue.status).toBe(201);
    const topic = await commitFile("t.txt", f.main);
    expect(
      (await push(f.agent.token, f.repo, "refs/heads/t", topic)).text,
    ).toContain("unpack ok");
    // The owner's own work is not in it.
    await call("POST", `/api/repos/${f.repo}/issues`, {
      token: f.owner.token,
      body: { title: "not logged" },
    });
    const page = await waitFor(async () => {
      const read = await activity(f.owner.token, f.agent.login);
      return read.entries.length >= 2 ? read : undefined;
    });
    const [repoOwner, repoName] = f.repo.split("/");
    expect(page.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "issue",
          action: "opened",
          owner: repoOwner,
          name: repoName,
          provenance: { owner: f.owner.login, session: "act-1" },
        }),
        expect.objectContaining({
          type: "push",
          action: "create",
          ref: "refs/heads/t",
          sha: topic.oid,
        }),
      ]),
    );
    expect(page.entries).toHaveLength(2);
    expect(page.next).toBeNull();
    // Newest first.
    expect(page.entries[0]!.at >= page.entries[1]!.at).toBe(true);
    // The agent and a site administrator read it; nobody else.
    expect((await activity(f.agent.token, f.agent.login)).entries).toHaveLength(
      2,
    );
    const admin = await createUser(true);
    expect((await activity(admin.token, f.agent.login)).entries).toHaveLength(
      2,
    );
    const stranger = await createUser();
    expect(
      (
        await call("GET", `/api/users/${f.agent.login}/activity`, {
          token: stranger.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("GET", `/api/users/${f.agent.login}/activity?before=nope`, {
          token: f.owner.token,
        })
      ).status,
    ).toBe(422);
  });

  it("leaves out repositories the viewer cannot read", async () => {
    const owner = await createUser();
    const agent = await makeAgent(owner);
    // A private repository of someone else's that the agent writes to,
    // which its owner cannot read.
    const other = await createUser();
    const hidden = `${other.login}/${await createRepo(other, unique("r"), { visibility: "private" })}`;
    await grant(other, hidden, agent.login);
    const mine = `${owner.login}/${await createRepo(owner)}`;
    await grant(owner, mine, agent.login);
    for (const repo of [hidden, mine])
      expect(
        (
          await call("POST", `/api/repos/${repo}/issues`, {
            token: agent.token,
            body: { title: "work" },
          })
        ).status,
      ).toBe(201);
    // The agent sees both, once logged.
    await waitFor(async () => {
      const read = await activity(agent.token, agent.login);
      return read.entries.length === 2 ? read : undefined;
    });
    // Its owner sees only their own repository's.
    const forOwner = await activity(owner.token, agent.login);
    expect(forOwner.entries.map((e) => `${e.owner}/${e.name}`)).toEqual([mine]);
    // A token of the agent's restricted to one repository sees that one.
    const restricted = (await (
      await call("POST", "/api/user/tokens", {
        token: agent.token,
        body: { scope: "read", label: "r", repositories: [mine] },
      })
    ).json()) as { token: string };
    expect(
      (await activity(restricted.token, agent.login)).entries.map(
        (e) => `${e.owner}/${e.name}`,
      ),
    ).toEqual([mine]);
    // A repository deleted since is left out for everyone.
    expect(
      (await call("DELETE", `/api/repos/${hidden}`, { token: other.token }))
        .status,
    ).toBeLessThan(300);
    expect(
      (await activity(agent.token, agent.login)).entries.map(
        (e) => `${e.owner}/${e.name}`,
      ),
    ).toEqual([mine]);
  });

  it("pages through many hours, newest first", async () => {
    const owner = await createUser();
    const agent = await makeAgent(owner);
    const name = await createRepo(owner);
    const repo = (await catalog.getRepo(owner.login, name))!;
    // 130 entries over three hours of today.
    const now = Date.now();
    const entries: AgentActivityEntry[] = Array.from(
      { length: 130 },
      (_, i) => ({
        id: `id${i}`,
        at: new Date(now - (130 - i) * 60_000).toISOString(),
        type: "issue",
        action: "commented",
        owner: repo.owner,
        name: repo.name,
        generation: repo.generation,
        number: i + 1,
        provenance: { owner: owner.login },
      }),
    );
    await catalog.appendAgentActivity(agent.login, entries);
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Activity = await activity(
        owner.token,
        agent.login,
        cursor === null ? "" : `?before=${cursor}`,
      );
      expect(page.entries.length).toBeLessThanOrEqual(50);
      seen.push(...page.entries.map((e) => e.number ?? 0));
      cursor = page.next;
      pages++;
    } while (cursor !== null && pages < 10);
    // Each kept once, newest first, none twice (an hour keeps at most
    // MAX_ACTIVITY_PER_HOUR; the rest are counted as dropped).
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);
    expect(seen[0]).toBe(130);
    expect(pages).toBeGreaterThanOrEqual(2);
  });
});

describe("restricted tokens and quota routes", () => {
  it("read quotas and activity but never set quotas", () => {
    const pat = {
      id: "x",
      hash: "h",
      label: "l",
      scope: "admin",
      createdAt: "",
      expiresAt: null,
      repositories: [{ name: "a/b", generation: "g" }],
    } as unknown as PatRecord;
    expect(
      tokenRouteProblem(pat, "GET", "/api/users/:login/quotas"),
    ).toBeNull();
    expect(
      tokenRouteProblem(pat, "GET", "/api/users/:login/activity"),
    ).toBeNull();
    expect(
      tokenRouteProblem(pat, "PATCH", "/api/users/:login/quotas"),
    ).not.toBeNull();
  });
});

describe("the agent page", () => {
  it("shows quotas and activity, and lets the owner set quotas", async () => {
    const f = await fixture();
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: f.owner.token }).toString(),
    });
    const cookie = login.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const page = await call("GET", `/settings/agents/${f.agent.login}`, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Pull requests opened a day");
    expect(html).toContain(`/settings/agents/${f.agent.login}/quotas`);
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const posted = await call(
      "POST",
      `/settings/agents/${f.agent.login}/quotas`,
      {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({
          csrf,
          pullsPerDay: "3",
          pushesPerHour: "",
          commentsPerHour: "",
          ciRunsPerDay: "",
          concurrentCiRuns: "",
        }).toString(),
      },
    );
    expect(posted.headers.get("location")).toBe(
      `/settings/agents/${f.agent.login}?done=quotas`,
    );
    expect(
      (
        (await (
          await call("GET", `/api/users/${f.agent.login}/quotas`, {
            token: f.owner.token,
          })
        ).json()) as { quotas: Record<string, number | null> }
      ).quotas.pullsPerDay,
    ).toBe(3);
  });
});
