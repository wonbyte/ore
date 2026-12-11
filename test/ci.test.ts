// ore-native CI from ore's side: the pipeline file, runs started from the
// push queue, and the API over runs. ore-ci is the fake in
// test/helpers/fake-ci.ts behind the CI binding.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { base64, gzip, tar } from "./helpers/tar";
import { ciRunsOn, parseCiConfig } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { supersededCandidates } from "../src/ci/supersede";
import { drainCiQueue } from "../src/ci/queue";
import { requestLogger } from "../src/log";
import type { CiRunRecord } from "../src/catalog/model";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO, type PushCommand } from "./helpers/push";

const PIPELINE = JSON.stringify({
  on: { branches: ["main", "release/*"], tags: ["v1.0", "stable/*"] },
  steps: [
    { name: "install", run: "npm ci", cache: ["package-lock.json"] },
    { name: "test", run: "npm test", timeoutMinutes: 20 },
  ],
});

// A commit whose tree holds README and, when given, .ore/ci.json.
async function commitWith(
  config: string | null,
  message: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const readme = await blob(`readme ${message}\n`);
  const objects: GitObject[] = [readme];
  const entries: { mode: "100644" | "40000"; name: string; oid: string }[] = [];
  if (config !== null) {
    const file = await blob(config);
    const dir = await tree([
      { mode: "100644", name: "ci.json", oid: file.oid },
    ]);
    objects.push(file, dir);
    entries.push({ mode: "40000", name: ".ore", oid: dir.oid });
  }
  entries.push({ mode: "100644", name: "README", oid: readme.oid });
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
  owner: string,
  name: string,
  commands: PushCommand[],
  objects: GitObject[],
): Promise<void> {
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(commands, objects, "report-status"),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
}

// Delivers the repository's outbox to the queue, whose consumer records
// the pushes and starts runs.
async function deliver(owner: string, name: string): Promise<void> {
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

interface RunView {
  id: string | null;
  ref: string;
  sha: string;
  by: string;
  trigger: string;
  status: string;
  error?: string;
  failure?: string;
  queued?: string;
}

async function runs(user: TestUser, owner: string, name: string) {
  const response = await call("GET", `/api/repos/${owner}/${name}/ci/runs`, {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { runs: RunView[] }).runs;
}

async function runsEventually(
  user: TestUser,
  owner: string,
  name: string,
  count: number,
): Promise<RunView[]> {
  return waitFor(async () => {
    const found = await runs(user, owner, name);
    return found.length >= count ? found : undefined;
  });
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

async function control(path: string, body: unknown): Promise<void> {
  await env.CI.fetch(`http://ci/__test/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("the pipeline file", () => {
  it("parses steps with defaults and filters", () => {
    const result = parseCiConfig(PIPELINE);
    expect(result).toEqual({
      ok: true,
      config: {
        branches: ["main", "release/*"],
        tags: ["v1.0", "stable/*"],
        schedule: [],
        pipelineSchedule: [],
        inputs: [],
        steps: [
          {
            name: "install",
            run: "npm ci",
            timeoutMinutes: 15,
            cache: ["package-lock.json"],
          },
          { name: "test", run: "npm test", timeoutMinutes: 20 },
        ],
      },
    });
    const built = parseCiConfig(
      '{"steps":[{"name":"b","run":"make","outputs":["dist","out/*.zip","dist"]}]}',
    );
    expect(built.ok && built.config.steps[0]?.outputs).toEqual([
      "dist",
      "out/*.zip",
    ]);
    const minimal = parseCiConfig('{"steps":[{"name":"t","run":"true"}]}');
    expect(minimal.ok && minimal.config.branches).toEqual(["*"]);
    expect(minimal.ok && minimal.config.tags).toEqual([]);
  });

  it("says what is wrong with an invalid file", () => {
    const cases: [string, string][] = [
      ["{", "not valid JSON"],
      ["[]", "the file must be an object"],
      ['{"steps":[]}', '"steps" must be a list of 1 to 20 steps'],
      ['{"step":[]}', 'unknown field "step" in the file'],
      [
        '{"steps":[{"name":"t","run":"x","timeout":5}]}',
        'unknown field "timeout" in step 1',
      ],
      ['{"steps":[{"name":"T","run":"x"}]}', 'step 1: "name" must be'],
      [
        '{"steps":[{"name":"t","run":"x"},{"name":"t","run":"y"}]}',
        'step 2: duplicate name "t"',
      ],
      ['{"steps":[{"name":"t","run":" "}]}', 'step 1: "run" must be a command'],
      [
        '{"steps":[{"name":"t","run":"x","timeoutMinutes":61}]}',
        '"timeoutMinutes" must be',
      ],
      [
        '{"steps":[{"name":"t","run":"x","cache":["../x"]}]}',
        '"cache" paths are relative',
      ],
      [
        '{"steps":[{"name":"t","run":"x","outputs":["dist"],"cache":["a"]}]}',
        'a step with "outputs" cannot have "cache"',
      ],
      [
        '{"steps":[{"name":"t","run":"x","outputs":["dist; rm -rf /"]}]}',
        '"outputs" must be a list of 1 to 10 relative paths',
      ],
      [
        '{"steps":[{"name":"t","run":"x","outputs":["d"],"secrets":["K"]}]}',
        'a step with "outputs" cannot have "secrets"',
      ],
      [
        '{"steps":[{"name":"t","run":"x","outputs":[".*"]}]}',
        '"outputs" must be a list',
      ],
      [
        '{"steps":[{"name":"t","run":"x","outputs":["../up"]}]}',
        '"outputs" must be a list',
      ],
      [
        '{"on":{"branches":["a b"]},"steps":[{"name":"t","run":"x"}]}',
        '"on.branches" patterns',
      ],
      [
        `{"steps":[{"name":"t","run":"${"x".repeat(70_000)}"}]}`,
        "larger than 65536 bytes",
      ],
    ];
    for (const [text, reason] of cases) {
      const result = parseCiConfig(text);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain(reason);
      expect(!result.ok && result.error.startsWith(".ore/ci.json: ")).toBe(
        true,
      );
    }
  });

  it("matches refs against the filters", () => {
    const result = parseCiConfig(PIPELINE);
    if (!result.ok) throw new Error(result.error);
    expect(ciRunsOn(result.config, "refs/heads/main")).toBe(true);
    expect(ciRunsOn(result.config, "refs/heads/release/1.2")).toBe(true);
    expect(ciRunsOn(result.config, "refs/heads/topic")).toBe(false);
    expect(ciRunsOn(result.config, "refs/tags/v1.0")).toBe(true);
    expect(ciRunsOn(result.config, "refs/tags/stable/2")).toBe(true);
    expect(ciRunsOn(result.config, "refs/tags/x1")).toBe(false);
    expect(ciRunsOn(result.config, "refs/notes/commits")).toBe(false);
  });
});

describe("runs started by pushes", () => {
  it("starts the pipeline for a push to a branch it names", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run).toMatchObject({
      ref: "refs/heads/main",
      sha: head.oid,
      by: owner.login,
      trigger: "push",
      status: "queued",
    });
    expect(run?.id).toMatch(/^ci-ore-[0-9a-f]{48}$/);
    const request = (await started()).find((entry) => entry.sha === head.oid);
    expect(request).toEqual({
      artifactsName: artifactsRepoName(owner.login, name),
      owner: owner.login,
      name,
      sha: head.oid,
      ref: "refs/heads/main",
      by: owner.login,
      steps: [
        {
          name: "install",
          run: "npm ci",
          timeoutMinutes: 15,
          cache: ["package-lock.json"],
        },
        { name: "test", run: "npm test", timeoutMinutes: 20 },
      ],
    });
  });

  it("starts nothing without a pipeline, for other branches, or for deletes", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const bare = await commitWith(null, "bare");
    const piped = await commitWith(PIPELINE, "piped", bare.oid);
    await push(
      owner,
      owner.login,
      name,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: bare.oid },
        // Not in "on.branches".
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: piped.oid },
      ],
      [...bare.objects, ...piped.objects],
    );
    await deliver(owner.login, name);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: piped.oid, newOid: ZERO }],
      [],
    );
    await deliver(owner.login, name);
    // The pushes are recorded; no run was.
    await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
          token: owner.token,
        })
      ).json()) as { pushes: unknown[] };
      return body.pushes.length >= 3 ? true : undefined;
    });
    expect(await runs(owner, owner.login, name)).toEqual([]);
    expect((await started()).some((entry) => entry.sha === piped.oid)).toBe(
      false,
    );
  });

  it("runs a tag the pipeline names", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "tagged");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/tags/v1.0", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run).toMatchObject({ ref: "refs/tags/v1.0", sha: head.oid });
  });

  it("runs a commit once when it is pushed to two refs", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "twice");
    await push(
      owner,
      owner.login,
      name,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid },
        { ref: "refs/heads/release/1", oldOid: ZERO, newOid: head.oid },
      ],
      head.objects,
    );
    await deliver(owner.login, name);
    await runsEventually(owner, owner.login, name, 1);
    // A later push of the same commit finds the same run.
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/release/2", oldOid: ZERO, newOid: head.oid }],
      [],
    );
    await deliver(owner.login, name);
    await waitFor(async () =>
      (await started()).filter((entry) => entry.sha === head.oid).length >= 2
        ? true
        : undefined,
    );
    expect(await runs(owner, owner.login, name)).toHaveLength(1);
  });

  it("runs a tag pushed on a commit that already ran on a branch", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "release");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    await runsEventually(owner, owner.login, name, 1);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/tags/v1.0", oldOid: ZERO, newOid: head.oid }],
      [],
    );
    await deliver(owner.login, name);
    const found = await runsEventually(owner, owner.login, name, 2);
    expect(found.map((run) => run.ref)).toEqual([
      "refs/tags/v1.0",
      "refs/heads/main",
    ]);
    expect(found[0]?.id).not.toBe(found[1]?.id);
  });

  it("refuses a pipeline file over the cap without reading it", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(" ".repeat(70_000), "huge");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run).toMatchObject({
      status: "not_started",
      error: ".ore/ci.json: larger than 65536 bytes",
    });
  });

  it("records an invalid pipeline as a run that did not start", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith('{"steps":[{"name":"x"}]}', "broken");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run).toMatchObject({
      id: null,
      status: "not_started",
      error:
        '.ore/ci.json: step 1: "run" must be a command of at most 8192 characters',
    });
  });

  it("holds one owner to a share of ore-ci's pool; the rest wait", async () => {
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const owner = await createUser();
    const name = await createRepo(owner);
    // Runs the owner's repositories already have queued.
    const ids: string[] = [];
    for (let index = 0; index < MAX_ACTIVE_CI_RUNS_PER_OWNER; index++) {
      const sha = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const response = await env.CI.fetch("http://ci/runs", {
        method: "POST",
        body: JSON.stringify({
          artifactsName: artifactsRepoName(owner.login, name),
          owner: owner.login,
          name,
          sha,
          ref: "refs/heads/other",
          by: owner.login,
          steps: [{ name: "test", run: "true", timeoutMinutes: 1 }],
        }),
      });
      const { id } = (await response.json()) as { id: string };
      ids.push(id);
      await catalog.updateCiActive(owner.login, Date.now(), {
        added: { id, at: Date.now() },
      });
    }
    const first = await commitWith(PIPELINE, "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.oid }],
      first.objects,
    );
    await deliver(owner.login, name);
    // The push's run waits in the owner's CI queue instead of failing.
    const [waiting] = await runsEventually(owner, owner.login, name, 1);
    expect(waiting).toMatchObject({ id: null, status: "queued" });
    expect(waiting?.queued).toMatch(/^q-[0-9a-f]{32}$/);
    // Once one finishes, the waiting run starts.
    await control(`runs/${ids[0]}`, { status: "passed" });
    await drainCiQueue(env, catalog, requestLogger("test"), owner.login);
    const [started] = await runs(owner, owner.login, name);
    expect(started).toMatchObject({ sha: first.oid, status: "queued" });
    expect(started?.id).toMatch(/./);
    expect(
      (await catalog.getCiActive(owner.login, Date.now())).map((e) => e.id),
    ).not.toContain(ids[0]);
  });

  it("records a run that could not start while ore-ci is down", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "outage");
    const artifactsName = artifactsRepoName(owner.login, name);
    await control("outage", { down: true, artifactsName });
    try {
      await push(
        owner,
        owner.login,
        name,
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
        head.objects,
      );
      await deliver(owner.login, name);
      const [run] = await runsEventually(owner, owner.login, name, 1);
      expect(run).toMatchObject({
        id: null,
        status: "not_started",
        error: "CI could not be reached; start the run again through the API",
      });
    } finally {
      await control("outage", { down: false, artifactsName });
    }
    // Starting it again through the API works once ore-ci is back.
    const response = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs`,
      { token: owner.token, body: { ref: "main" } },
    );
    expect(response.status).toBe(202);
    expect(await runs(owner, owner.login, name)).toHaveLength(2);
  });
});

describe("superseded runs", () => {
  const record = (
    over: Partial<CiRunRecord> & { id: string | null },
  ): CiRunRecord => ({
    at: "2026-12-10T10:00:00.000Z",
    by: "u",
    ref: "refs/heads/feature",
    sha: "a".repeat(40),
    trigger: "push",
    ...over,
  });

  it("picks only older push runs of a non-default branch that moved", () => {
    const heads = new Map([
      ["refs/heads/feature", "b".repeat(40)],
      ["refs/heads/main", "b".repeat(40)],
    ]);
    const runs = [
      record({ id: "moved" }),
      record({ id: "moved" }),
      record({ id: "current", sha: "b".repeat(40) }),
      record({ id: "default", ref: "refs/heads/main" }),
      record({ id: "other-branch", ref: "refs/heads/other" }),
      record({ id: "queue", trigger: "queue" }),
      record({ id: "mirror", trigger: "mirror" }),
      record({ id: "new", at: "2026-12-10T12:00:00.000Z" }),
      record({ id: null }),
    ];
    expect(
      supersededCandidates(runs, heads, "main", "2026-12-10T11:00:00.000Z").map(
        (run) => run.id,
      ),
    ).toEqual(["moved"]);
  });

  it("cancels a branch's older run when the branch moves on", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    // Each push waits for its run, so the queue takes it as its own batch.
    const runOf = (sha: string) =>
      waitFor(async () =>
        (await runs(owner, owner.login, name)).find((run) => run.sha === sha),
      );
    const first = await commitWith(PIPELINE, "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.oid }],
      first.objects,
    );
    await deliver(owner.login, name);
    await runOf(first.oid);
    const second = await commitWith(PIPELINE, "second", first.oid);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/release/1", oldOid: ZERO, newOid: second.oid }],
      second.objects,
    );
    await deliver(owner.login, name);
    await runOf(second.oid);
    const third = await commitWith(PIPELINE, "third", second.oid);
    await push(
      owner,
      owner.login,
      name,
      [
        {
          ref: "refs/heads/release/1",
          oldOid: second.oid,
          newOid: third.oid,
        },
        { ref: "refs/heads/main", oldOid: first.oid, newOid: third.oid },
      ],
      third.objects,
    );
    await deliver(owner.login, name);
    await runOf(third.oid);
    // release/1's replaced commit is cancelled; main's replaced commit is
    // not (the default branch's runs deploy), and the newest run waits.
    const found = await waitFor(async () => {
      const list = await runs(owner, owner.login, name);
      const bySha = new Map(list.map((run) => [run.sha, run.status]));
      return bySha.get(second.oid) === "cancelled" ? bySha : undefined;
    });
    expect(found.get(first.oid)).toBe("queued");
    expect(found.get(third.oid)).toBe("queued");
  });

  it("keeps a run whose commit another branch still points at", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await commitWith(PIPELINE, "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/release/1", oldOid: ZERO, newOid: first.oid }],
      first.objects,
    );
    await deliver(owner.login, name);
    await runsEventually(owner, owner.login, name, 1);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/release/2", oldOid: ZERO, newOid: first.oid }],
      [],
    );
    await deliver(owner.login, name);
    await waitFor(async () =>
      (await started()).filter((entry) => entry.sha === first.oid).length >= 2
        ? true
        : undefined,
    );
    const second = await commitWith(PIPELINE, "second", first.oid);
    await push(
      owner,
      owner.login,
      name,
      [
        {
          ref: "refs/heads/release/1",
          oldOid: first.oid,
          newOid: second.oid,
        },
      ],
      second.objects,
    );
    await deliver(owner.login, name);
    const found = await waitFor(async () => {
      const list = await runs(owner, owner.login, name);
      return list.some((run) => run.sha === second.oid) ? list : undefined;
    });
    expect(found.find((run) => run.sha === first.oid)?.status).toBe("queued");
  });
});

describe("the runs API", () => {
  async function repoWithRun() {
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${reader.login}`,
      { token: owner.token, body: { role: "read" } },
    );
    const head = await commitWith(PIPELINE, "api");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    return { owner, reader, name, head, id: run?.id as string };
  }

  it("shows a run with its steps, its failure and a step log", async () => {
    const { owner, reader, name, id } = await repoWithRun();
    await control(`runs/${id}`, {
      status: "failed",
      error: "test failed with exit code 1",
      steps: [
        {
          name: "install",
          status: "passed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1000,
          cacheHit: true,
        },
        {
          name: "test",
          status: "failed",
          startedAt: "2026-12-02T00:00:01.000Z",
          durationMs: 2000,
          cacheHit: false,
          error: "test failed with exit code 1",
        },
      ],
      logs: { test: "=== stdout ===\n<script>x</script>\n" },
    });
    const base = `/api/repos/${owner.login}/${name}/ci/runs`;
    const list = await runs(reader, owner.login, name);
    expect(list[0]).toMatchObject({
      id,
      status: "failed",
      failure: "test failed with exit code 1",
    });
    const view = await call("GET", `${base}/${id}`, { token: reader.token });
    expect(await view.json()).toMatchObject({
      id,
      status: "failed",
      failure: {
        error: "test failed with exit code 1",
        step: "test",
        exitCode: 1,
      },
      steps: [{ name: "install" }, { name: "test", status: "failed" }],
    });
    const log = await call("GET", `${base}/${id}/steps/test/log`, {
      token: reader.token,
    });
    expect(log.status).toBe(200);
    expect(log.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(log.headers.get("content-disposition")).toBe("attachment");
    expect(log.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(await log.text()).toContain("<script>x</script>");
    expect(
      (
        await call("GET", `${base}/${id}/steps/lint/log`, {
          token: reader.token,
        })
      ).status,
    ).toBe(404);
  });

  it("serves a step's outputs as a download named for the commit", async () => {
    const { owner, name, id } = await repoWithRun();
    await control(`runs/${id}`, {
      status: "passed",
      steps: [
        {
          name: "build",
          status: "passed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1000,
          output: { bytes: 6 },
        },
      ],
      outputs: { build: "packed" },
    });
    const base = `/api/repos/${owner.login}/${name}/ci/runs/${id}`;
    const view = await call("GET", base, { token: owner.token });
    expect(await view.json()).toMatchObject({
      steps: [{ name: "build", output: { bytes: 6 } }],
    });
    const output = await call("GET", `${base}/steps/build/output`, {
      token: owner.token,
    });
    expect(output.status).toBe(200);
    expect(output.headers.get("content-type")).toBe("application/gzip");
    expect(output.headers.get("content-disposition")).toMatch(
      new RegExp(
        `^attachment; filename="${name}-build-[0-9a-f]{7}\\.tar\\.gz"$`,
      ),
    );
    expect(output.headers.get("content-length")).toBe("6");
    expect(await output.text()).toBe("packed");
    expect(
      (await call("GET", `${base}/steps/test/output`, { token: owner.token }))
        .status,
    ).toBe(404);
    // Private repositories' outputs are as private as their code.
    expect((await call("GET", `${base}/steps/build/output`)).status).toBe(401);
  });

  it("summarises a step's test reports for readers only", async () => {
    const { owner, reader, name, id } = await repoWithRun();
    const xml = `<testsuite name="s"><testcase name="ok"/><testcase name="bad"><failure message="no">trace</failure></testcase></testsuite>`;
    await control(`runs/${id}`, {
      status: "failed",
      steps: [
        {
          name: "test",
          status: "failed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1000,
          report: { bytes: 100 },
        },
        {
          name: "lint",
          status: "failed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1000,
          report: { bytes: 8 },
        },
      ],
      reports: {
        test: base64(await gzip(tar({ "junit.xml": xml }))),
        lint: base64(new TextEncoder().encode("not gzip")),
        big: base64(new Uint8Array(2 * 1024 * 1024 + 1)),
      },
    });
    const base = `/api/repos/${owner.login}/${name}/ci/runs/${id}`;
    expect(
      await (await call("GET", base, { token: owner.token })).json(),
    ).toMatchObject({ steps: [{ name: "test", report: { bytes: 100 } }, {}] });
    const report = await call("GET", `${base}/steps/test/report`, {
      token: reader.token,
    });
    expect(report.status).toBe(200);
    expect(await report.json()).toMatchObject({
      step: "test",
      tests: 2,
      passed: 1,
      failures: 1,
      failed: [{ name: "bad", message: "no", detail: "trace" }],
    });
    const broken = await call("GET", `${base}/steps/lint/report`, {
      token: owner.token,
    });
    expect(broken.status).toBe(422);
    // Larger than the runner packs (written straight to the URL): not read.
    expect(
      (await call("GET", `${base}/steps/big/report`, { token: owner.token }))
        .status,
    ).toBe(422);
    expect(
      (await call("GET", `${base}/steps/build/report`, { token: owner.token }))
        .status,
    ).toBe(404);
    expect((await call("GET", `${base}/steps/test/report`)).status).toBe(401);
  });

  it("shows each branch tip's run in the refs API", async () => {
    const { owner, name, id } = await repoWithRun();
    await control(`runs/${id}`, { status: "passed" });
    const list = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/branches`, {
        token: owner.token,
      })
    ).json()) as { branches: { name: string; ci?: unknown }[] };
    expect(list.branches.find((branch) => branch.name === "main")?.ci).toEqual({
      id,
      status: "passed",
    });
    const one = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/branches/main`, {
        token: owner.token,
      })
    ).json()) as { ci?: unknown };
    expect(one.ci).toEqual({ id, status: "passed" });
  });

  it("only looks a run up under the repository that owns it", async () => {
    const first = await repoWithRun();
    const other = await createUser();
    const otherName = await createRepo(other);
    const response = await call(
      "GET",
      `/api/repos/${other.login}/${otherName}/ci/runs/${first.id}`,
      { token: other.token },
    );
    expect(response.status).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/api/repos/${first.owner.login}/${first.name}/ci/runs/not-a-run`,
          { token: first.owner.token },
        )
      ).status,
    ).toBe(404);
    // Outsiders do not learn the private repository exists.
    expect(
      (
        await call(
          "GET",
          `/api/repos/${first.owner.login}/${first.name}/ci/runs`,
          { token: other.token },
        )
      ).status,
    ).toBe(404);
  });

  it("starts a run for a ref, once per commit, writers only", async () => {
    const { owner, reader, name, head } = await repoWithRun();
    const base = `/api/repos/${owner.login}/${name}/ci/runs`;
    // main's commit already ran (from the push): the same run comes back.
    const again = await call("POST", base, {
      token: owner.token,
      body: { ref: "main" },
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      sha: head.oid,
      trigger: "push",
    });

    const bare = await commitWith(null, "bare", head.oid);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/bare", oldOid: ZERO, newOid: bare.oid }],
      bare.objects,
    );
    const noPipeline = await call("POST", base, {
      token: owner.token,
      body: { ref: "bare" },
    });
    expect(noPipeline.status).toBe(422);
    expect(await noPipeline.json()).toMatchObject({
      reason: "there is no .ore/ci.json at refs/heads/bare",
    });
    expect(
      (await call("POST", base, { token: owner.token, body: { ref: "nope" } }))
        .status,
    ).toBe(422);
    expect(
      (await call("POST", base, { token: reader.token, body: { ref: "main" } }))
        .status,
    ).toBe(403);
  });

  it("re-runs a finished run, and refuses while it is running", async () => {
    const { owner, reader, name, id } = await repoWithRun();
    const base = `/api/repos/${owner.login}/${name}/ci/runs/${id}`;
    expect(
      (await call("POST", `${base}/rerun`, { token: reader.token })).status,
    ).toBe(403);
    const busy = await call("POST", `${base}/rerun`, { token: owner.token });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({
      reason: "the run has not finished; re-run it once it has",
    });
    await control(`runs/${id}`, { status: "failed" });
    const response = await call("POST", `${base}/rerun`, {
      token: owner.token,
    });
    expect(response.status).toBe(202);
    const count = (await (
      await env.CI.fetch(`http://ci/__test/restarts/${id}`)
    ).json()) as { count: number };
    expect(count.count).toBe(1);
  });

  it("cancels a run that has not finished, for writers only", async () => {
    const { owner, reader, name, id } = await repoWithRun();
    const base = `/api/repos/${owner.login}/${name}/ci/runs/${id}`;
    expect(
      (await call("POST", `${base}/cancel`, { token: reader.token })).status,
    ).toBe(403);
    const response = await call("POST", `${base}/cancel`, {
      token: owner.token,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ id, status: "cancelled" });
    const run = (await (
      await call("GET", base, { token: owner.token })
    ).json()) as { status: string };
    expect(run.status).toBe("cancelled");
    const again = await call("POST", `${base}/cancel`, { token: owner.token });
    expect(again.status).toBe(409);
  });

  it("still lists runs, as unknown, while ore-ci cannot answer", async () => {
    const { owner, name } = await repoWithRun();
    const artifactsName = artifactsRepoName(owner.login, name);
    await control("outage", { down: true, artifactsName });
    try {
      const [run] = await runs(owner, owner.login, name);
      expect(run?.status).toBe("unknown");
      expect(
        (
          await call(
            "GET",
            `/api/repos/${owner.login}/${name}/ci/runs/${run?.id}`,
            {
              token: owner.token,
            },
          )
        ).status,
      ).toBe(502);
    } finally {
      await control("outage", { down: false, artifactsName });
    }
  });
});

describe("the CI pages", () => {
  const FORM = "application/x-www-form-urlencoded";

  async function signIn(user: TestUser) {
    const response = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: user.token }).toString(),
    });
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const info = await call("GET", "/api/session", { headers: { cookie } });
    const { csrf } = (await info.json()) as { csrf: string };
    return { cookie, csrf };
  }

  function post(
    browser: { cookie: string },
    path: string,
    fields: Record<string, string>,
  ) {
    return call("POST", path, {
      headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
      rawBody: new URLSearchParams(fields).toString(),
    });
  }

  async function page(browser: { cookie: string }, path: string) {
    const response = await call("GET", path, {
      headers: { cookie: browser.cookie },
    });
    expect(response.status).toBe(200);
    return response.text();
  }

  it("lists runs, shows a run's steps and re-runs it", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${reader.login}`,
      { token: owner.token, body: { role: "read" } },
    );
    const repo = `${owner.login}/${name}`;
    const browser = await signIn(owner);
    // No runs yet; a writer may start one once a branch exists.
    expect(await page(browser, `/${repo}/ci`)).toContain("No runs yet.");
    const head = await commitWith(PIPELINE, "pages");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    const id = run?.id as string;
    await control(`runs/${id}`, {
      status: "failed",
      error: "test failed <b>",
      steps: [
        {
          name: "install",
          status: "passed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1500,
          cacheHit: true,
        },
        {
          name: "test",
          status: "failed",
          startedAt: "2026-12-02T00:00:01.000Z",
          durationMs: 200,
          error: "exit code 1",
        },
      ],
    });
    const list = await page(browser, `/${repo}/ci`);
    expect(list).toContain(`href="/${repo}/ci/${id}">main</a>`);
    expect(list).toContain('class="badge ci-failed"');
    expect(list).toContain("test failed &lt;b&gt;");
    expect(list).toContain(`action="/${repo}/ci"`);
    const detail = await page(browser, `/${repo}/ci/${id}`);
    expect(detail).toContain("<strong>install</strong>");
    expect(detail).toContain("1.5 s · cache hit");
    expect(detail).toContain("200 ms");
    expect(detail).toContain(
      `href="/api/repos/${repo}/ci/runs/${id}/steps/test/log"`,
    );
    expect(detail).toContain(`action="/${repo}/ci/${id}/rerun"`);
    // A reader sees the run, without the forms.
    const readerBrowser = await signIn(reader);
    expect(await page(readerBrowser, `/${repo}/ci`)).not.toContain(
      'class="write"',
    );
    expect(await page(readerBrowser, `/${repo}/ci/${id}`)).not.toContain(
      "rerun",
    );
    // Re-run, back to the run.
    const rerun = await post(browser, `/${repo}/ci/${id}/rerun`, {
      csrf: browser.csrf,
    });
    expect(rerun.status).toBe(303);
    expect(rerun.headers.get("location")).toBe(`/${repo}/ci/${id}`);
    // Starting at main finds the run its commit already has.
    const started = await post(browser, `/${repo}/ci`, {
      csrf: browser.csrf,
      ref: "main",
    });
    expect(started.headers.get("location")).toBe(`/${repo}/ci/${id}`);
    // A run id the route does not take is no route; an unknown one is a
    // 404 page.
    expect(
      (
        await post(browser, `/${repo}/ci/NOT_AN_ID/rerun`, {
          csrf: browser.csrf,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("GET", `/${repo}/ci/ci-nope`, {
          headers: { cookie: browser.cookie },
        })
      ).status,
    ).toBe(404);
  });

  it("says when a ref has nothing to run", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const head = await commitWith(null, "bare");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    const browser = await signIn(owner);
    const repo = `${owner.login}/${name}`;
    const refused = await post(browser, `/${repo}/ci`, {
      csrf: browser.csrf,
      ref: "main",
    });
    expect(refused.headers.get("location")).toBe(
      `/${repo}/ci?error=no-pipeline`,
    );
    const bad = await post(browser, `/${repo}/ci`, {
      csrf: browser.csrf,
      ref: "nope",
    });
    expect(bad.headers.get("location")).toBe(`/${repo}/ci?error=invalid`);
    expect(await page(browser, `/${repo}/ci?error=no-pipeline`)).toContain(
      "Nothing to run there",
    );
    // A step whose secrets this ref may not have is about secrets.
    const secret = await commitWith(
      JSON.stringify({
        steps: [{ name: "deploy", run: "true", secrets: ["DEPLOY_TOKEN"] }],
      }),
      "secret",
      head.oid,
    );
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: head.oid, newOid: secret.oid }],
      secret.objects,
    );
    const secrets = await post(browser, `/${repo}/ci`, {
      csrf: browser.csrf,
      ref: "main",
    });
    expect(secrets.headers.get("location")).toBe(
      `/${repo}/ci?error=ci-secrets`,
    );
  });
});
