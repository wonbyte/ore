// The merge queue: on a branch whose rule turns it on, pull requests with
// auto-merge on land one at a time, each tested by CI on top of the branch
// as it is, and the branch moves to exactly the commit that passed.

import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { requesterContext, sweepAutoMerges } from "../src/api/automerge";
import { queueStep } from "../src/api/queue";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { reportRunFinished } from "../src/ci/callback";
import { queueSteps } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { drainCiQueue } from "../src/ci/queue";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  finishRuns,
  waitFor,
  type TestUser,
} from "./helpers/api";
import {
  blob,
  commit,
  tree,
  type GitObject,
  type TreeEntry,
} from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

// Tests, and a deploy that holds a secret and runs only on main: the
// queue's runs leave the deploy out.
const PIPELINE = JSON.stringify({
  steps: [
    { name: "test", run: "npm test" },
    {
      name: "deploy",
      run: "npm run deploy",
      secrets: ["DEPLOY_TOKEN"],
      on: { branches: ["main"] },
    },
  ],
});

// A commit whose tree holds `files` (and .ore/ci.json when `pipeline`).
async function commitFiles(
  files: Record<string, string>,
  message: string,
  parent: string | undefined,
  // true: PIPELINE; a string: that text as the pipeline file.
  pipeline: boolean | string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const objects: GitObject[] = [];
  const entries: TreeEntry[] = [];
  if (pipeline !== false) {
    const file = await blob(pipeline === true ? PIPELINE : pipeline);
    const dir = await tree([
      { mode: "100644", name: "ci.json", oid: file.oid },
    ]);
    objects.push(file, dir);
    entries.push({ mode: "40000", name: ".ore", oid: dir.oid });
  }
  for (const [name, text] of Object.entries(files)) {
    const file = await blob(text);
    objects.push(file);
    entries.push({ mode: "100644", name, oid: file.oid });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  const root = await tree(entries);
  const head = await commit({
    tree: root.oid,
    message,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  objects.push(root, head);
  return { oid: head.oid, objects };
}

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  made: { oid: string; objects: GitObject[] },
  old: string = ZERO,
): Promise<string> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: made.oid }],
      made.objects,
      "report-status",
    ),
  });
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  // The push's own runs end, so the queue's test has a place in the owner's share
  // in CI.
  await finishRuns(user.token, repo, "push");
  return made.oid;
}

interface Pull {
  state: string;
  autoMerge?: { queuedAt?: string; queue?: { commit: string; ci: boolean } };
  merge?: { commit: string; method: string };
  mergeQueue?: { position?: number; testing?: boolean };
}

interface Queue {
  enabled: boolean;
  entries: {
    number: number;
    state: string;
    commit?: string;
    tested?: string;
  }[];
}

// A repository whose main merges through a queue, with the base commit,
// `files` on main, and a writer who opens pull requests.
async function fixture(pipeline = true, batch?: number) {
  const [owner, author] = await Promise.all([createUser(), createUser()]);
  const name = await createRepo(owner);
  const repo = `${owner.login}/${name}`;
  await call("PUT", `/api/repos/${repo}/collaborators/${author.login}`, {
    token: owner.token,
    body: { role: "write" },
  });
  const files = { "shared.txt": "one\ntwo\nthree\n" };
  const main = await push(
    owner,
    repo,
    "refs/heads/main",
    await commitFiles(files, "base", undefined, pipeline),
  );
  expect(
    (
      await call("PUT", `/api/repos/${repo}/branch-rules`, {
        token: owner.token,
        body: {
          rules: [
            {
              pattern: "main",
              mergeQueue: true,
              ...(batch !== undefined ? { mergeQueueBatch: batch } : {}),
            },
          ],
        },
      })
    ).status,
  ).toBe(200);
  const record = (await catalog.getRepo(owner.login, name))!;
  return { owner, author, name, repo, main, files, record, pipeline };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// A pull request from a new branch that adds `file`.
async function open(
  f: Fixture,
  branch: string,
  file: string,
  text = `${branch}\n`,
): Promise<{ number: number; head: string }> {
  const head = await push(
    f.author,
    f.repo,
    `refs/heads/${branch}`,
    await commitFiles({ ...f.files, [file]: text }, branch, f.main, f.pipeline),
  );
  const opened = await call("POST", `/api/repos/${f.repo}/pulls`, {
    token: f.author.token,
    body: { title: branch, head: branch, base: "main" },
  });
  expect(opened.status).toBe(201);
  const { number } = (await opened.json()) as { number: number };
  return { number, head };
}

async function view(f: Fixture, number: number): Promise<Pull> {
  return (await (
    await call("GET", `/api/repos/${f.repo}/pulls/${number}`, {
      token: f.owner.token,
    })
  ).json()) as Pull;
}

async function queue(f: Fixture): Promise<Queue> {
  return (await (
    await call("GET", `/api/repos/${f.repo}/merge-queue?branch=main`, {
      token: f.owner.token,
    })
  ).json()) as Queue;
}

async function enqueue(f: Fixture, number: number, body: unknown = {}) {
  return call("PUT", `/api/repos/${f.repo}/pulls/${number}/auto-merge`, {
    token: f.author.token,
    body,
  });
}

async function mainTip(f: Fixture): Promise<string> {
  const response = await call("GET", `/api/repos/${f.repo}/branches`, {
    token: f.owner.token,
  });
  const { branches } = (await response.json()) as {
    branches: { name: string; oid: string }[];
  };
  return branches.find((branch) => branch.name === "main")!.oid;
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

// The queue's run for `commit`, as the repository recorded it. Runs of
// main's pushes (the queue landing a commit starts one) end first, and the
// owner's CI queue moves on, so the test has a place in the owner's share of CI.
async function queueRun(f: Fixture, commit: string): Promise<string> {
  return waitFor(async () => {
    await finishRuns(f.owner.token, f.repo, "push");
    await drainCiQueue(env, catalog, requestLogger("test"), f.owner.login);
    const response = await call("GET", `/api/repos/${f.repo}/ci/runs`, {
      token: f.owner.token,
    });
    const { runs } = (await response.json()) as {
      runs: { id: string | null; sha: string; trigger: string }[];
    };
    return (
      runs.find((run) => run.sha === commit && run.trigger === "queue")?.id ??
      undefined
    );
  });
}

// ore-ci finishing a run: its status, then the callback, then the
// repository's outbox delivered to the queue consumer.
async function finish(
  f: Fixture,
  commit: string,
  status: "passed" | "failed",
): Promise<void> {
  const id = await queueRun(f, commit);
  await env.CI.fetch(`http://ci/__test/runs/${id}`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
  expect(
    await reportRunFinished(env, catalog, requestLogger("test"), {
      id,
      artifactsName: f.record.artifactsName,
      owner: f.owner.login,
      name: f.name,
      sha: commit,
      status,
    }),
  ).toBe(true);
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(f.owner.login, f.name)),
  );
}

async function sweep(): Promise<void> {
  const ctx = createExecutionContext();
  await sweepAutoMerges(env, catalog, requestLogger("test"), ctx);
  await waitOnExecutionContext(ctx);
}

// The commit the queue tests for `number`, once its run has started.
async function testing(f: Fixture, number: number): Promise<string> {
  const commit = await waitFor(
    async () => (await view(f, number)).autoMerge?.queue?.commit,
  );
  await queueRun(f, commit);
  return commit;
}

describe("the merge queue", () => {
  it("tests each pull request on top of the branch, then lands exactly that commit", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");

    // The merge button is refused: the queue is the way in.
    const direct = await call(
      "PUT",
      `/api/repos/${f.repo}/pulls/${a.number}/merge`,
      {
        token: f.author.token,
        body: {},
      },
    );
    expect(direct.status).toBe(422);
    expect(((await direct.json()) as { reason: string }).reason).toMatch(
      /merge queue/,
    );

    const enabled = await enqueue(f, a.number);
    expect(enabled.status).toBe(200);
    expect(((await enabled.json()) as { merged: boolean }).merged).toBe(false);
    expect((await enqueue(f, b.number)).status).toBe(200);

    const first = await testing(f, a.number);
    expect(first).not.toBe(a.head);
    // Its run is for main, without the deploy that holds a secret.
    const run = (await started()).find((entry) => entry.sha === first)!;
    expect(run.ref).toBe("refs/heads/main");
    expect(run.steps.map((step) => step.name)).toEqual(["test"]);
    expect(await queue(f)).toMatchObject({
      enabled: true,
      entries: [
        { number: a.number, state: "testing", commit: first },
        { number: b.number, state: "waiting" },
      ],
    });
    expect((await view(f, b.number)).mergeQueue).toEqual({ position: 2 });
    expect((await view(f, a.number)).mergeQueue).toEqual({
      position: 1,
      testing: true,
    });
    expect(await mainTip(f)).toBe(f.main);

    await finish(f, first, "passed");
    const merged = await waitFor(async () => {
      const pull = await view(f, a.number);
      return pull.state === "merged" ? pull : undefined;
    });
    expect(merged.merge?.commit).toBe(first);
    expect(await mainTip(f)).toBe(first);

    // The next one is tested on top of the new tip, and lands too.
    const second = await testing(f, b.number);
    const secondRun = (await started()).find((entry) => entry.sha === second)!;
    expect(secondRun.ref).toBe("refs/heads/main");
    await finish(f, second, "passed");
    await waitFor(async () =>
      (await view(f, b.number)).state === "merged" ? true : undefined,
    );
    expect(await mainTip(f)).toBe(second);
    expect((await queue(f)).entries).toEqual([]);
  });

  it("takes a pull request out when its test fails, with the reason", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    await enqueue(f, a.number);
    await enqueue(f, b.number);
    const first = await testing(f, a.number);
    await finish(f, first, "failed");
    await waitFor(async () =>
      (await view(f, a.number)).autoMerge === undefined ? true : undefined,
    );
    expect((await view(f, a.number)).state).toBe("open");
    expect(await mainTip(f)).toBe(f.main);
    // The event reaches the timeline through the outbox.
    const entry = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(f.owner.login, f.name)),
      );
      const timeline = (await (
        await call("GET", `/api/repos/${f.repo}/pulls/${a.number}/timeline`, {
          token: f.owner.token,
        })
      ).json()) as {
        events: { action: string; by: string; reason?: string }[];
      };
      return timeline.events.find((event) => event.action === "dequeued");
    });
    expect(entry).toMatchObject({
      by: "",
      reason: "the merge queue's CI run failed",
    });
    // The next in line goes ahead.
    expect(await testing(f, b.number)).not.toBe(first);
  });

  it("tests again when the branch moves under the test", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    await enqueue(f, a.number);
    const first = await testing(f, a.number);
    // Someone pushes to main meanwhile.
    const moved = await push(
      f.owner,
      f.repo,
      "refs/heads/main",
      await commitFiles(
        { ...f.files, "other.txt": "other\n" },
        "direct",
        f.main,
        true,
      ),
      f.main,
    );
    // The old test passing does not land it on a branch it was not
    // tested on.
    await finish(f, first, "passed");
    await sweep();
    const second = await testing(f, a.number);
    expect(second).not.toBe(first);
    expect(await mainTip(f)).toBe(moved);
    expect((await view(f, a.number)).state).toBe("open");
    await finish(f, second, "passed");
    await waitFor(async () =>
      (await view(f, a.number)).state === "merged" ? true : undefined,
    );
    expect(await mainTip(f)).toBe(second);
  });

  it("takes out a pull request that conflicts with the branch", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "shared.txt", "one\nTWO\nthree\n");
    // main changes the same line first.
    await push(
      f.owner,
      f.repo,
      "refs/heads/main",
      await commitFiles(
        { "shared.txt": "one\n2\nthree\n" },
        "direct",
        f.main,
        true,
      ),
      f.main,
    );
    await enqueue(f, a.number);
    await waitFor(async () =>
      (await view(f, a.number)).autoMerge === undefined ? true : undefined,
    );
    expect((await view(f, a.number)).state).toBe("open");
  });

  it("ends when new commits reach the head, and the next goes ahead", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    await enqueue(f, a.number);
    await enqueue(f, b.number);
    const first = await testing(f, a.number);
    await push(
      f.author,
      f.repo,
      "refs/heads/topic-a",
      await commitFiles(
        { ...f.files, "a.txt": "changed\n" },
        "more",
        a.head,
        true,
      ),
      a.head,
    );
    await sweep();
    await waitFor(async () =>
      (await view(f, a.number)).autoMerge === undefined ? true : undefined,
    );
    // a's test runs on in ore-ci, holding the owner's place until it ends.
    await env.CI.fetch(`http://ci/__test/runs/${await queueRun(f, first)}`, {
      method: "POST",
      body: JSON.stringify({ status: "passed" }),
    });
    await testing(f, b.number);
  });

  it("tests and lands only the head agreed to, read once", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    await enqueue(f, a.number);
    await testing(f, a.number);
    // An attempt that checked the head just before this push lands.
    const agreed = (await catalog.getPull(f.record, a.number))!;
    await push(
      f.author,
      f.repo,
      "refs/heads/topic-a",
      await commitFiles(
        { ...f.files, "a.txt": "unseen\n" },
        "unseen",
        a.head,
        true,
      ),
      a.head,
    );
    const ctx = createExecutionContext();
    const asked = await requesterContext(
      env,
      catalog,
      requestLogger("test"),
      ctx,
      f.record,
      agreed,
    );
    if (!("context" in asked)) throw new Error(asked.reason);
    expect(await queueStep(asked.context, f.record, agreed)).toEqual({
      outcome: "dropped",
      status: 409,
      reason: "new commits were pushed to the head branch",
    });
    await waitOnExecutionContext(ctx);
  });

  it("keeps a pull request's place when auto-merge is asked for again", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    await enqueue(f, a.number);
    await enqueue(f, b.number);
    const first = await testing(f, a.number);
    // Asked again with the same method: still first, same test.
    expect((await enqueue(f, a.number)).status).toBe(200);
    expect(await queue(f)).toMatchObject({
      entries: [
        { number: a.number, state: "testing", commit: first },
        { number: b.number, state: "waiting" },
      ],
    });
  });

  it("starts the next at once when the first is removed", async () => {
    const f = await fixture();
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    await enqueue(f, a.number);
    await enqueue(f, b.number);
    const first = await testing(f, a.number);
    const removed = await call(
      "DELETE",
      `/api/repos/${f.repo}/pulls/${a.number}/auto-merge`,
      { token: f.author.token },
    );
    expect(removed.status).toBe(200);
    // No sweep: the removal itself moves the queue on.
    const second = (await view(f, b.number)).autoMerge?.queue?.commit;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect((await queue(f)).entries).toMatchObject([
      { number: b.number, state: "testing" },
    ]);
  });

  it("says why when its pipeline cannot run, on the attempt that joined it", async () => {
    const f = await fixture();
    // The pull request breaks the pipeline file.
    const head = await push(
      f.author,
      f.repo,
      "refs/heads/topic-a",
      await commitFiles({ ...f.files, "a.txt": "a\n" }, "topic-a", f.main, "{"),
    );
    void head;
    const opened = await call("POST", `/api/repos/${f.repo}/pulls`, {
      token: f.author.token,
      body: { title: "topic-a", head: "topic-a", base: "main" },
    });
    const { number } = (await opened.json()) as { number: number };
    const enabled = await enqueue(f, number);
    expect(enabled.status).toBe(422);
    expect(((await enabled.json()) as { reason: string }).reason).toMatch(
      /merge queue's CI run could not start/,
    );
    const entry = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(f.owner.login, f.name)),
      );
      const timeline = (await (
        await call("GET", `/api/repos/${f.repo}/pulls/${number}/timeline`, {
          token: f.owner.token,
        })
      ).json()) as { events: { action: string; reason?: string }[] };
      return timeline.events.find((event) => event.action === "dequeued");
    });
    expect(entry?.reason).toMatch(/could not start/);
  });

  it("lands at once when the pipeline runs nothing for it", async () => {
    const f = await fixture(false);
    const a = await open(f, "topic-a", "a.txt");
    const enabled = await enqueue(f, a.number);
    expect(enabled.status).toBe(200);
    expect(((await enabled.json()) as { merged: boolean }).merged).toBe(true);
    const pull = await view(f, a.number);
    expect(pull.state).toBe("merged");
    expect(await mainTip(f)).toBe(pull.merge?.commit);
  });

  it("is a branch rule, shown in the settings", async () => {
    const f = await fixture(false);
    const rules = (await (
      await call("GET", `/api/repos/${f.repo}/branch-rules`, {
        token: f.owner.token,
      })
    ).json()) as { rules: { pattern: string; mergeQueue?: boolean }[] };
    expect(rules.rules).toEqual([{ pattern: "main", mergeQueue: true }]);
    expect(
      (
        await call("PUT", `/api/repos/${f.repo}/branch-rules`, {
          token: f.owner.token,
          body: { rules: [{ pattern: "main", mergeQueue: "yes" }] },
        })
      ).status,
    ).toBe(422);
    // Another branch has no queue.
    const other = (await (
      await call("GET", `/api/repos/${f.repo}/merge-queue?branch=dev`, {
        token: f.owner.token,
      })
    ).json()) as Queue;
    expect(other).toMatchObject({ enabled: false, entries: [] });
  });
});

// The commit the queue tests once exactly `numbers` are under test.
async function batchTested(f: Fixture, numbers: number[]): Promise<string> {
  const tested = await waitFor(async () => {
    const testing = (await queue(f)).entries.filter(
      (entry) => entry.state === "testing",
    );
    return testing.map((entry) => entry.number).join() === numbers.join()
      ? testing[0]!.tested
      : undefined;
  });
  await queueRun(f, tested);
  return tested;
}

async function merged(f: Fixture, number: number): Promise<Pull> {
  return waitFor(async () => {
    const pull = await view(f, number);
    return pull.state === "merged" ? pull : undefined;
  });
}

async function dequeued(f: Fixture, number: number): Promise<void> {
  await waitFor(async () =>
    (await view(f, number)).autoMerge === undefined ? true : undefined,
  );
}

describe("a batched merge queue", () => {
  it("tests the next in line together and lands them with one move", async () => {
    const f = await fixture(true, 3);
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    const c = await open(f, "topic-c", "c.txt");
    const d = await open(f, "topic-d", "d.txt");
    // a is alone in line when it joins: tested alone.
    await enqueue(f, a.number);
    const first = await batchTested(f, [a.number]);
    for (const pull of [b, c, d]) await enqueue(f, pull.number);
    await finish(f, first, "passed");
    await merged(f, a.number);

    // The next three go together, each merged on top of the one before.
    const tested = await batchTested(f, [b.number, c.number, d.number]);
    const entries = (await queue(f)).entries;
    expect(entries.map((entry) => entry.tested)).toEqual([
      tested,
      tested,
      tested,
    ]);
    expect(entries[2]!.commit).toBe(tested);
    expect(new Set(entries.map((entry) => entry.commit)).size).toBe(3);
    // One run, for the last commit of the batch.
    const runs = (await started()).filter((run) =>
      entries.some((entry) => entry.commit === run.sha),
    );
    expect(runs.map((run) => run.sha)).toEqual([tested]);
    expect((await view(f, c.number)).mergeQueue).toEqual({
      position: 2,
      testing: true,
    });
    expect(await mainTip(f)).toBe(first);

    await finish(f, tested, "passed");
    const landed = await Promise.all(
      [b, c, d].map((pull) => merged(f, pull.number)),
    );
    expect(landed.map((pull) => pull.merge?.commit)).toEqual(
      entries.map((entry) => entry.commit),
    );
    expect(await mainTip(f)).toBe(tested);
    expect((await queue(f)).entries).toEqual([]);
  });

  it("halves a failed batch: a half that passes lands, the failing one leaves alone", async () => {
    const f = await fixture(true, 3);
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    const c = await open(f, "topic-c", "c.txt");
    const d = await open(f, "topic-d", "d.txt");
    await enqueue(f, a.number);
    const first = await batchTested(f, [a.number]);
    for (const pull of [b, c, d]) await enqueue(f, pull.number);
    await finish(f, first, "passed");
    await merged(f, a.number);

    // c breaks the build: the batch fails, b alone passes and lands.
    const all = await batchTested(f, [b.number, c.number, d.number]);
    await finish(f, all, "failed");
    const half = await batchTested(f, [b.number]);
    expect(half).not.toBe(all);
    await finish(f, half, "passed");
    expect((await merged(f, b.number)).merge?.commit).toBe(half);
    expect(await mainTip(f)).toBe(half);

    // c and d again on the new tip; failing, c is tested alone and leaves.
    const rest = await batchTested(f, [c.number, d.number]);
    await finish(f, rest, "failed");
    const alone = await batchTested(f, [c.number]);
    await finish(f, alone, "failed");
    await dequeued(f, c.number);
    expect((await view(f, c.number)).state).toBe("open");

    // d goes on alone and lands.
    const last = await batchTested(f, [d.number]);
    await finish(f, last, "passed");
    await merged(f, d.number);
    expect(await mainTip(f)).toBe(last);
  });

  it("makes the test again without a pull request that changed", async () => {
    const f = await fixture(true, 3);
    const a = await open(f, "topic-a", "a.txt");
    const b = await open(f, "topic-b", "b.txt");
    const c = await open(f, "topic-c", "c.txt");
    const d = await open(f, "topic-d", "d.txt");
    await enqueue(f, a.number);
    const first = await batchTested(f, [a.number]);
    for (const pull of [b, c, d]) await enqueue(f, pull.number);
    await finish(f, first, "passed");
    await merged(f, a.number);
    const all = await batchTested(f, [b.number, c.number, d.number]);

    // New commits on c end its auto-merge; the batch is made again
    // without it, and its old test passing lands nothing.
    await push(
      f.author,
      f.repo,
      "refs/heads/topic-c",
      await commitFiles(
        { ...f.files, "c.txt": "changed\n" },
        "more",
        c.head,
        true,
      ),
      c.head,
    );
    await sweep();
    await dequeued(f, c.number);
    await finish(f, all, "passed");
    await sweep();
    const again = await batchTested(f, [b.number, d.number]);
    expect(again).not.toBe(all);
    expect(await mainTip(f)).toBe(first);
    await finish(f, again, "passed");
    await merged(f, b.number);
    await merged(f, d.number);
    expect(await mainTip(f)).toBe(again);
    expect((await view(f, c.number)).state).toBe("open");
  });

  it("is a size on the rule, from 1 to 10", async () => {
    const f = await fixture();
    const save = (batch: unknown) =>
      call("PUT", `/api/repos/${f.repo}/branch-rules`, {
        token: f.owner.token,
        body: {
          rules: [
            { pattern: "main", mergeQueue: true, mergeQueueBatch: batch },
          ],
        },
      });
    expect((await save(11)).status).toBe(422);
    expect((await save(0)).status).toBe(422);
    expect((await save(2.5)).status).toBe(422);
    expect((await save(4)).status).toBe(200);
    const rules = async () =>
      (
        (await (
          await call("GET", `/api/repos/${f.repo}/branch-rules`, {
            token: f.owner.token,
          })
        ).json()) as { rules: { mergeQueueBatch?: number }[] }
      ).rules;
    expect((await rules())[0]!.mergeQueueBatch).toBe(4);
    // 1 is no batches: not stored.
    expect((await save(1)).status).toBe(200);
    expect((await rules())[0]!.mergeQueueBatch).toBeUndefined();
  });
});

describe("a merge queue run's steps", () => {
  it("leave out those holding credentials, and needs on them", () => {
    expect(
      queueSteps([
        { name: "build", run: "make", timeoutMinutes: 5 },
        {
          name: "publish",
          run: "npm publish",
          timeoutMinutes: 5,
          secrets: ["NPM_TOKEN"],
          needs: ["build"],
        },
        {
          name: "tag",
          run: "git push --tags",
          timeoutMinutes: 5,
          sourceControl: true,
        },
        {
          name: "check",
          run: "make check",
          timeoutMinutes: 5,
          needs: ["build", "publish"],
        },
        {
          name: "after",
          run: "true",
          timeoutMinutes: 5,
          needs: ["publish"],
        },
      ]),
    ).toEqual([
      { name: "build", run: "make", timeoutMinutes: 5 },
      { name: "check", run: "make check", timeoutMinutes: 5, needs: ["build"] },
      { name: "after", run: "true", timeoutMinutes: 5 },
    ]);
  });
});
