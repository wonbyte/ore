// Each user's share of ore-ci's pool and their CI queue (src/ci/active.ts,
// src/ci/queue.ts): MAX_ACTIVE_CI_RUNS_PER_OWNER runs in ore-ci at once,
// charged across the user's repositories and the organisations they
// created; more wait, in order, and start as places come free. ore-ci is the fake in
// test/helpers/fake-ci.ts behind the CI binding.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  CI_ACTIVE_TTL_MS,
  CI_START_CLAIM_MS,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
  MAX_QUEUED_CI_RUNS_PER_USER,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { chargedUser, newQueuedId } from "../src/ci/active";
import { reportRunFinished } from "../src/ci/callback";
import type { CiStartRequest } from "../src/ci/contract";
import { sweepCiQueues } from "../src/ci/queue";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const logger = requestLogger("test");

// Runs only when asked for through the API: pushes start nothing, so the
// tests decide what starts when.
const PIPELINE = JSON.stringify({
  on: { branches: ["never"] },
  steps: [{ name: "test", run: "npm test" }],
});

interface RunView {
  id: string | null;
  ref: string;
  sha: string;
  status: string;
  queued?: string;
  error?: string;
}

// Branches whose runs fill a user's share of CI, one per place.
const FILL = Array.from(
  { length: MAX_ACTIVE_CI_RUNS_PER_OWNER },
  (_, index) => `fill-${index}`,
);
const FILL_REFS = FILL.map((branch) => `refs/heads/${branch}`);

// A repository of `owner`'s (a user's or an organisation's, pushed by
// `user`) with the FILL branches and a, b, c and d, each at its own
// commit.
async function repoWithBranches(
  user: TestUser,
  owner: string = user.login,
): Promise<{ owner: string; name: string; tips: Record<string, string> }> {
  const name =
    owner === user.login
      ? await createRepo(user)
      : await createRepo(user, unique("r"), { owner });
  const objects: GitObject[] = [];
  const tips: Record<string, string> = {};
  const file = await blob(PIPELINE);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  objects.push(file, dir);
  for (const branch of [...FILL, "a", "b", "c", "d"]) {
    const readme = await blob(`readme ${branch}\n`);
    const root = await tree([
      { mode: "40000", name: ".ore", oid: dir.oid },
      { mode: "100644", name: "README", oid: readme.oid },
    ]);
    const head = await commit({ tree: root.oid, message: branch });
    objects.push(readme, root, head);
    tips[branch] = head.oid;
  }
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        Object.entries(tips).map(([branch, oid]) => ({
          ref: `refs/heads/${branch}`,
          oldOid: ZERO,
          newOid: oid,
        })),
        objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  return { owner, name, tips };
}

// Asks for a run of `ref` through the API.
async function start(
  user: TestUser,
  repo: { owner: string; name: string },
  ref: string,
): Promise<{ status: number; body: RunView & { error?: string } }> {
  const response = await call(
    "POST",
    `/api/repos/${repo.owner}/${repo.name}/ci/runs`,
    { token: user.token, body: { ref } },
  );
  return {
    status: response.status,
    body: (await response.json()) as RunView & { error?: string },
  };
}

async function runs(
  user: TestUser,
  repo: { owner: string; name: string },
): Promise<RunView[]> {
  const response = await call(
    "GET",
    `/api/repos/${repo.owner}/${repo.name}/ci/runs`,
    { token: user.token },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { runs: RunView[] }).runs;
}

// The run of `ref` the history shows.
async function runOf(
  user: TestUser,
  repo: { owner: string; name: string },
  ref: string,
): Promise<RunView | undefined> {
  return (await runs(user, repo)).find(
    (run) => run.ref === `refs/heads/${ref}`,
  );
}

async function startedFor(artifactsName: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((request) => request.artifactsName === artifactsName);
}

// ore-ci ends a run and tells ore, as its callback does.
async function finish(
  repo: { owner: string; name: string },
  run: RunView,
  callback = true,
): Promise<void> {
  await env.CI.fetch(`http://ci/__test/runs/${run.id}`, {
    method: "POST",
    body: JSON.stringify({ status: "passed" }),
  });
  if (callback)
    expect(
      await reportRunFinished(env, catalog, logger, {
        id: run.id!,
        artifactsName: artifactsRepoName(repo.owner, repo.name),
        owner: repo.owner,
        name: repo.name,
        sha: run.sha,
        status: "passed",
      }),
    ).toBe(true);
}

// Starts a run of each FILL branch of `repo`, each taking a place: the
// user's share is then full.
async function fill(
  user: TestUser,
  repo: { owner: string; name: string },
): Promise<RunView[]> {
  const started: RunView[] = [];
  for (const branch of FILL) {
    const run = await start(user, repo, branch);
    expect(run.status).toBe(202);
    expect(run.body.id).toMatch(/^ci-/);
    started.push(run.body);
  }
  return started;
}

describe("a user's share of CI", () => {
  it("runs up to the cap at once, and queues the rest instead of refusing them", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    const running = await fill(user, repo);
    const next = await start(user, repo, "a");
    expect(next.status).toBe(202);
    expect(next.body).toMatchObject({ id: null });
    expect(next.body.queued).toMatch(/^q-[0-9a-f]{32}$/);
    // Only the first runs reached ore-ci; the next shows as queued.
    expect(
      (await startedFor(artifactsRepoName(repo.owner, repo.name))).map(
        (request) => request.ref,
      ),
    ).toEqual(FILL_REFS);
    expect(await runOf(user, repo, "a")).toMatchObject({
      id: null,
      status: "queued",
    });
    expect(
      (await catalog.getCiPool(user.login, Date.now())).active
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(running.map((run) => run.id).sort());
  });

  it("counts the organisations a user created, and only those, with their own repositories", async () => {
    const user = await createUser();
    const admin = await createUser();
    const org = unique("o");
    expect(
      (
        await call("POST", "/api/orgs", {
          token: user.token,
          body: { name: org },
        })
      ).status,
    ).toBe(201);
    // Another admin of it is not charged for it.
    expect(
      (
        await call("PUT", `/api/orgs/${org}/members/${admin.login}`, {
          token: user.token,
          body: { role: "admin" },
        })
      ).status,
    ).toBe(200);
    expect(await chargedUser(catalog, org)).toBe(user.login);
    const own = await repoWithBranches(user);
    const theirs = await repoWithBranches(user, org);
    const adminsOwn = await repoWithBranches(admin);
    await fill(user, own);
    // The organisation's run waits behind the user's own.
    const queued = await start(user, theirs, "a");
    expect(queued.body).toMatchObject({ id: null });
    expect(queued.body.queued).toBeDefined();
    // The other admin's own repositories have a share of their own.
    expect((await start(admin, adminsOwn, "a")).body.id).toMatch(/^ci-/);
    expect(await runOf(user, theirs, "a")).toMatchObject({ status: "queued" });
  });

  it("starts a queued run when a run ends, oldest first", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    const artifactsName = artifactsRepoName(repo.owner, repo.name);
    const [first] = await fill(user, repo);
    expect((await start(user, repo, "a")).body.queued).toBeDefined();
    expect((await start(user, repo, "b")).body.queued).toBeDefined();
    expect((await start(user, repo, "c")).body.queued).toBeDefined();
    await finish(repo, first!);
    // a, the oldest, started; b and c still wait.
    expect((await startedFor(artifactsName)).map((r) => r.ref)).toEqual([
      ...FILL_REFS,
      "refs/heads/a",
    ]);
    const second = (await runOf(user, repo, "a"))!;
    expect(second).toMatchObject({ status: "queued" });
    expect(second.id).toMatch(/^ci-/);
    expect(second.queued).toBeUndefined();
    expect(await runOf(user, repo, "b")).toMatchObject({ id: null });
    await finish(repo, second);
    const third = (await runOf(user, repo, "b"))!;
    expect(third.id).toMatch(/^ci-/);
    expect(await runOf(user, repo, "c")).toMatchObject({
      id: null,
      status: "queued",
    });
    expect((await startedFor(artifactsName)).map((r) => r.ref)).toEqual([
      ...FILL_REFS,
      "refs/heads/a",
      "refs/heads/b",
    ]);
  });

  it("refuses a run once the queue is full, saying why", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    await fill(user, repo);
    const record = (await catalog.getRepo(repo.owner, repo.name))!;
    // The queue filled by other starts.
    for (let index = 0; index < MAX_QUEUED_CI_RUNS_PER_USER; index++) {
      const id = newQueuedId();
      const admitted = await catalog.admitCiRun(
        user.login,
        Date.now(),
        [],
        id,
        {
          id,
          at: Date.now(),
          owner: repo.owner,
          name: repo.name,
          generation: record.generation,
          kind: "restart",
        },
        { kind: "restart", id: `ci-ore-${"0".repeat(48)}` },
      );
      expect(admitted).toEqual({ kind: "queued", id });
    }
    const refused = await start(user, repo, "b");
    expect(refused.status).toBe(422);
    expect((refused.body as { reason?: string }).reason).toMatch(
      new RegExp(`${MAX_QUEUED_CI_RUNS_PER_USER} CI runs already wait`),
    );
    expect(await runOf(user, repo, "b")).toMatchObject({
      id: null,
      status: "not_started",
    });
  });

  it("cancels a queued run, which then never starts", async () => {
    const user = await createUser();
    const reader = await createUser();
    const repo = await repoWithBranches(user);
    const [first] = await fill(user, repo);
    const queued = (await start(user, repo, "b")).body.queued!;
    const cancel = (as: TestUser) =>
      call(
        "POST",
        `/api/repos/${repo.owner}/${repo.name}/ci/runs/${queued}/cancel`,
        { token: as.token },
      );
    // Writers only, as for any run.
    expect([403, 404]).toContain((await cancel(reader)).status);
    const cancelled = await cancel(user);
    expect(cancelled.status).toBe(202);
    expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    expect(await runOf(user, repo, "b")).toMatchObject({
      id: null,
      status: "cancelled",
      error: `cancelled by ${user.login} before it started`,
    });
    expect((await cancel(user)).status).toBe(404);
    expect((await catalog.getCiPool(user.login, Date.now())).queued).toEqual(
      [],
    );
    await finish(repo, first!);
    expect(
      (await startedFor(artifactsRepoName(repo.owner, repo.name))).map(
        (r) => r.ref,
      ),
    ).toEqual(FILL_REFS);
  });

  it("frees the place of a run that died or ran out, without its callback", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    const artifactsName = artifactsRepoName(repo.owner, repo.name);
    const [first] = await fill(user, repo);
    expect((await start(user, repo, "b")).body.queued).toBeDefined();
    // ore-ci says it failed, but its callback never came: the minute's
    // sweep asks ore-ci, and the queued run starts.
    await env.CI.fetch(`http://ci/__test/runs/${first!.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "failed" }),
    });
    await sweepCiQueues(env, catalog, logger);
    const second = (await runOf(user, repo, "b"))!;
    expect(second.id).toMatch(/^ci-/);
    // A run ore-ci still calls running, but older than any run can take,
    // holds no place either.
    await catalog.updateCiActive(user.login, Date.now(), {
      done: [second.id!],
    });
    await catalog.updateCiActive(user.login, Date.now(), {
      added: { id: second.id!, at: Date.now() - CI_ACTIVE_TTL_MS - 1 },
    });
    expect((await start(user, repo, "c")).body.id).toMatch(/^ci-/);
    expect((await startedFor(artifactsName)).map((r) => r.ref)).toEqual([
      ...FILL_REFS,
      "refs/heads/b",
      "refs/heads/c",
    ]);
  });

  it("starts a queued run again when the start that claimed it stopped half way", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    const [first] = await fill(user, repo);
    expect((await start(user, repo, "b")).body.queued).toBeDefined();
    await env.CI.fetch(`http://ci/__test/runs/${first!.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "passed" }),
    });
    // A drain claims it, then its Worker stops before asking ore-ci.
    const now = Date.now();
    const claim = await catalog.claimCiQueued(user.login, now, [first!.id!]);
    expect(claim?.start).toMatchObject({ kind: "run" });
    await sweepCiQueues(env, catalog, logger);
    expect(await runOf(user, repo, "b")).toMatchObject({ id: null });
    // Once the claim has run out, the sweep starts it.
    const pool = await catalog.getCiPool(
      user.login,
      now + CI_START_CLAIM_MS + 1,
    );
    expect(pool.queued[0]?.claimed).toBeUndefined();
    await catalog.updateCiActive(user.login, now + CI_START_CLAIM_MS + 1, {});
    await sweepCiQueues(env, catalog, logger);
    expect((await runOf(user, repo, "b"))?.id).toMatch(/^ci-/);
  });

  it("keeps a queued user marked for the minute's sweep", async () => {
    const user = await createUser();
    const repo = await repoWithBranches(user);
    const [first] = await fill(user, repo);
    expect((await start(user, repo, "b")).body.queued).toBeDefined();
    const marked = async () =>
      (await catalog.listCiQueueMarks()).find(
        (mark) => mark.login === user.login,
      );
    expect(await marked()).toBeDefined();
    await sweepCiQueues(env, catalog, logger);
    expect(await marked()).toBeDefined();
    await finish(repo, first!);
    expect((await runOf(user, repo, "b"))?.id).toMatch(/^ci-/);
  });
});
