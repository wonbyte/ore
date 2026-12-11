// CI secrets: the admin-only API, per-step filters and secrets in the
// pipeline file, and which runs receive secrets. ore-ci is the fake in
// test/helpers/fake-ci.ts; what ore sent it is opened here with the test
// key to check the values arrive sealed for the right run.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import { parseCiConfig, stepsFor } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { open, runSecretsContext, seal } from "../src/ci/sealed";
import type { Catalog } from "../src/catalog/catalog";
import {
  catalogContext,
  sealRunSecrets,
  secretsAllowedFor,
} from "../src/ci/secrets";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO, type PushCommand } from "./helpers/push";

const PIPELINE = JSON.stringify({
  on: { branches: ["*"], tags: ["*"] },
  steps: [
    { name: "test", run: "npm test" },
    {
      name: "deploy",
      run: "npx wrangler deploy",
      on: { branches: ["main"], tags: ["release/*"] },
      secrets: ["DEPLOY_TOKEN"],
    },
  ],
});

async function commitWith(config: string, message: string) {
  const file = await blob(config);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  const root = await tree([{ mode: "40000", name: ".ore", oid: dir.oid }]);
  const head = await commit({ tree: root.oid, message });
  return { oid: head.oid, objects: [file, dir, root, head] as GitObject[] };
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
  if (!text.includes("unpack ok")) throw new Error(`push failed: ${text}`);
}

async function deliver(owner: string, name: string): Promise<void> {
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

interface RunView {
  id: string | null;
  ref: string;
  status: string;
  error?: string;
}

async function runsEventually(
  user: TestUser,
  owner: string,
  name: string,
  count: number,
): Promise<RunView[]> {
  return waitFor(async () => {
    const response = await call("GET", `/api/repos/${owner}/${name}/ci/runs`, {
      token: user.token,
    });
    const { runs } = (await response.json()) as { runs: RunView[] };
    return runs.length >= count ? runs : undefined;
  });
}

async function started(sha: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((request) => request.sha === sha);
}

function secretsApi(owner: string, name: string, secret = "") {
  return `/api/repos/${owner}/${name}/ci/secrets${secret === "" ? "" : `/${secret}`}`;
}

describe("the pipeline file's step filters and secrets", () => {
  it("parses step filters and secret names, and drops steps a ref skips", () => {
    const result = parseCiConfig(PIPELINE);
    if (!result.ok) throw new Error(result.error);
    expect(stepsFor(result.config, "refs/heads/topic")).toEqual([
      { name: "test", run: "npm test", timeoutMinutes: 15 },
    ]);
    expect(stepsFor(result.config, "refs/heads/main")).toEqual([
      { name: "test", run: "npm test", timeoutMinutes: 15 },
      {
        name: "deploy",
        run: "npx wrangler deploy",
        timeoutMinutes: 15,
        secrets: ["DEPLOY_TOKEN"],
      },
    ]);
    expect(
      stepsFor(result.config, "refs/tags/release/1").map((step) => step.name),
    ).toEqual(["test", "deploy"]);
    expect(
      stepsFor(result.config, "refs/tags/v1").map((step) => step.name),
    ).toEqual(["test"]);
  });

  it("refuses bad secret names and step filters", () => {
    for (const [secrets, reason] of [
      [["lower"], '"secrets" holds environment variable names'],
      [["PATH"], '"secrets" holds environment variable names'],
      [["ORE_X"], '"secrets" holds environment variable names'],
      [[], '"secrets" must be a list of 1 to 20 names'],
    ] as const) {
      const result = parseCiConfig(
        JSON.stringify({ steps: [{ name: "s", run: "x", secrets }] }),
      );
      expect(!result.ok && result.error).toContain(reason);
    }
    const fresh = parseCiConfig(
      JSON.stringify({ steps: [{ name: "s", run: "x", fresh: true }] }),
    );
    expect(fresh.ok && fresh.config.steps[0]).toMatchObject({ fresh: true });
    const notFresh = parseCiConfig(
      JSON.stringify({ steps: [{ name: "s", run: "x", fresh: false }] }),
    );
    expect(notFresh.ok && notFresh.config.steps[0]?.fresh).toBeUndefined();
    const badFresh = parseCiConfig(
      JSON.stringify({ steps: [{ name: "s", run: "x", fresh: "yes" }] }),
    );
    expect(!badFresh.ok && badFresh.error).toContain(
      '"fresh" must be true or false',
    );
    const needs = parseCiConfig(
      JSON.stringify({
        steps: [
          { name: "a", run: "x" },
          { name: "b", run: "x", needs: ["a"] },
          { name: "c", run: "x", needs: ["a"] },
          { name: "d", run: "x", needs: ["b", "c"] },
        ],
      }),
    );
    expect(needs.ok).toBe(true);
    for (const [steps, reason] of [
      [
        [
          { name: "a", run: "x", needs: ["b"] },
          { name: "b", run: "x" },
        ],
        '"needs" names "b", which is not an earlier step',
      ],
      [
        [{ name: "a", run: "x", needs: [] }],
        '"needs" must be a list of 1 to 5',
      ],
      [
        [{ name: "a", run: "x", needs: ["a"] }],
        '"needs" must be a list of 1 to 5',
      ],
      [
        [
          { name: "r", run: "x" },
          { name: "a", run: "x", needs: ["r"] },
          { name: "b", run: "x", needs: ["r"] },
          { name: "c", run: "x", needs: ["r"] },
          { name: "d", run: "x", needs: ["r"] },
        ],
        "at most 3 steps may run at once",
      ],
    ] as const) {
      const result = parseCiConfig(JSON.stringify({ steps }));
      expect(!result.ok && result.error).toContain(reason);
    }
    // A step that needs a step its ref skips stops waiting for it.
    const pruned = parseCiConfig(
      JSON.stringify({
        steps: [
          { name: "a", run: "x" },
          { name: "main-only", run: "x", on: { branches: ["main"] } },
          { name: "b", run: "x", needs: ["a", "main-only"] },
        ],
      }),
    );
    if (!pruned.ok) throw new Error(pruned.error);
    expect(stepsFor(pruned.config, "refs/heads/topic")).toEqual([
      { name: "a", run: "x", timeoutMinutes: 15 },
      { name: "b", run: "x", timeoutMinutes: 15, needs: ["a"] },
    ]);
    const emptyOn = parseCiConfig(
      JSON.stringify({ steps: [{ name: "s", run: "x", on: {} }] }),
    );
    expect(!emptyOn.ok && emptyOn.error).toContain(
      'step 1: "on" must name at least one branch or tag pattern',
    );
    const badOn = parseCiConfig(
      JSON.stringify({ steps: [{ name: "s", run: "x", on: { branch: [] } }] }),
    );
    expect(!badOn.ok && badOn.error).toContain('unknown field "branch"');
  });

  it("allows secrets only for refs an admin-only rule covers", () => {
    const rules = {
      rules: [
        { pattern: "main", requiredRole: "admin" as const },
        { pattern: "dev" },
      ],
      tagRules: [{ pattern: "release/*", requiredRole: "admin" as const }],
    };
    expect(secretsAllowedFor(rules, "refs/heads/main")).toBe(true);
    expect(secretsAllowedFor(rules, "refs/heads/dev")).toBe(false);
    expect(secretsAllowedFor(rules, "refs/heads/topic")).toBe(false);
    expect(secretsAllowedFor(rules, "refs/tags/release/1")).toBe(true);
    expect(secretsAllowedFor(rules, "refs/tags/v1")).toBe(false);
  });
});

describe("opening stored secrets for a run", () => {
  it("reports secrets sealed under another key instead of throwing", async () => {
    const repo = {
      owner: "greg",
      name: "hello",
      generation: "g1",
      artifactsName: "greg--hello",
    };
    const oldKey = "an-old-ci-secrets-key-0123456789abcdef";
    const sealed = await seal(
      oldKey,
      "catalog",
      "v",
      catalogContext(repo, "DEPLOY_TOKEN"),
    );
    const catalog = {
      getBranchRules: async () => ({
        rules: [{ pattern: "main", requiredRole: "admin" as const }],
      }),
      readCiSecrets: async () => new Map([["DEPLOY_TOKEN", sealed]]),
      getSecretHolds: async () => [],
    } as unknown as Catalog;
    const steps = [
      {
        name: "deploy",
        run: "x",
        timeoutMinutes: 5,
        secrets: ["DEPLOY_TOKEN"],
      },
    ];
    const result = await sealRunSecrets(
      catalog,
      env.CI_SECRETS_KEY,
      repo,
      steps,
      "refs/heads/main",
      "a".repeat(40),
    );
    expect(result).toEqual({
      ok: false,
      error:
        "secrets could not be decrypted (was CI_SECRETS_KEY changed?); set them again: DEPLOY_TOKEN",
    });
    // The same value under the right key opens.
    expect(
      (
        await sealRunSecrets(
          catalog,
          oldKey,
          repo,
          steps,
          "refs/heads/main",
          "a".repeat(40),
        )
      ).ok,
    ).toBe(true);
  });
});

describe("the secrets API", () => {
  it("lets admins set, list and delete secrets, never showing a value", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const set = await call(
      "PUT",
      secretsApi(owner.login, name, "DEPLOY_TOKEN"),
      {
        token: owner.token,
        body: { value: "s3cret-value" },
      },
    );
    expect(set.status).toBe(204);
    const list = await call("GET", secretsApi(owner.login, name), {
      token: owner.token,
    });
    const text = await list.text();
    expect(text).not.toContain("s3cret-value");
    const body = JSON.parse(text) as {
      secrets: { name: string; updatedBy: string; updatedAt: string }[];
    };
    expect(body.secrets).toMatchObject([
      { name: "DEPLOY_TOKEN", updatedBy: owner.login },
    ]);
    expect(
      (
        await call("DELETE", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await call("DELETE", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });

  it("refuses writers, bad names and oversized values", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
      {
        token: owner.token,
        body: { role: "write" },
      },
    );
    expect(
      (
        await call("GET", secretsApi(owner.login, name), {
          token: writer.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PUT", secretsApi(owner.login, name, "X"), {
          token: writer.token,
          body: { value: "v" },
        })
      ).status,
    ).toBe(403);
    for (const secret of ["lower", "PATH", "ORE_X"]) {
      expect(
        (
          await call("PUT", secretsApi(owner.login, name, secret), {
            token: owner.token,
            body: { value: "v" },
          })
        ).status,
      ).toBe(422);
    }
    expect(
      (
        await call("PUT", secretsApi(owner.login, name, "BIG"), {
          token: owner.token,
          body: { value: "x".repeat(16 * 1024 + 1) },
        })
      ).status,
    ).toBe(422);
  });
});

describe("secrets in runs", () => {
  it("leaves the secret step out where its filter excludes the ref", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(PIPELINE, "topic");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run?.status).toBe("queued");
    const [request] = await started(head.oid);
    expect(request?.steps.map((step) => step.name)).toEqual(["test"]);
    expect(request?.secrets).toBeUndefined();
  });

  it("does not start a run with secrets for a ref writers can push to", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "v" },
    });
    const head = await commitWith(PIPELINE, "unprotected");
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
        "steps use secrets (DEPLOY_TOKEN), which only runs for refs that a rule restricts to admins receive, or, from an environment, runs a reviewer approved",
    });
    expect(await started(head.oid)).toEqual([]);
  });

  it("does not start a run whose secrets are not set", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    const head = await commitWith(PIPELINE, "missing");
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
      error: "secrets not set for this repository: DEPLOY_TOKEN",
    });
  });

  it("seals the secrets for the run on an admin-only branch", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "t0p-s3cret" },
    });
    const head = await commitWith(PIPELINE, "deploy");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [run] = await runsEventually(owner, owner.login, name, 1);
    expect(run?.status).toBe("queued");
    const [request] = await started(head.oid);
    expect(request?.steps.map((step) => step.name)).toEqual(["test", "deploy"]);
    expect(JSON.stringify(request)).not.toContain("t0p-s3cret");
    const artifactsName = artifactsRepoName(owner.login, name);
    const opened = await open(
      env.CI_SECRETS_KEY,
      "run",
      request?.secrets as { iv: string; data: string },
      runSecretsContext(artifactsName, head.oid, "refs/heads/main"),
    );
    expect(JSON.parse(opened)).toEqual({ DEPLOY_TOKEN: "t0p-s3cret" });

    // Rotated, then re-run: a new run seals the current value, where a
    // restart would replay the old one.
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "n3w-s3cret" },
    });
    await env.CI.fetch(`http://ci/__test/runs/${run?.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "failed" }),
    });
    const again = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs/${run?.id}/rerun`,
      { token: owner.token },
    );
    expect(again.status).toBe(202);
    const rerun = (await again.json()) as { id: string };
    expect(rerun.id).not.toBe(run?.id);
    const requests = await started(head.oid);
    const latest = requests[requests.length - 1];
    expect(latest?.key).toMatch(/^rerun:/);
    const reopened = await open(
      env.CI_SECRETS_KEY,
      "run",
      latest?.secrets as { iv: string; data: string },
      runSecretsContext(artifactsName, head.oid, "refs/heads/main"),
    );
    expect(JSON.parse(reopened)).toEqual({ DEPLOY_TOKEN: "n3w-s3cret" });
  });

  it("lets only an admin re-run an older commit of an admin-only branch", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "t0p-s3cret" },
    });
    const old = await commitWith(PIPELINE, "old");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: old.oid }],
      old.objects,
    );
    await deliver(owner.login, name);
    const [oldRun] = await runsEventually(owner, owner.login, name, 1);
    const rerun = (id: string | null | undefined, token: string) =>
      call("POST", `/api/repos/${owner.login}/${name}/ci/runs/${id}/rerun`, {
        token,
      });
    // While it is the tip, a writer may run it again.
    expect((await rerun(oldRun?.id, writer.token)).status).toBe(202);

    const file = await blob(PIPELINE);
    const dir = await tree([
      { mode: "100644", name: "ci.json", oid: file.oid },
    ]);
    const root = await tree([{ mode: "40000", name: ".ore", oid: dir.oid }]);
    const next = await commit({
      tree: root.oid,
      message: "new",
      parents: [old.oid],
    });
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: old.oid, newOid: next.oid }],
      [next],
    );
    await deliver(owner.login, name);
    await runsEventually(owner, owner.login, name, 3);
    const refused = await rerun(oldRun?.id, writer.token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: "forbidden",
      reason: expect.stringMatching(/no longer the tip/),
    });
    expect((await rerun(oldRun?.id, owner.token)).status).toBe(202);
  });

  it("deploys from main a commit that already ran on a topic branch", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "v" },
    });
    const head = await commitWith(PIPELINE, "promote");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [topic] = await runsEventually(owner, owner.login, name, 1);
    // It ends, leaving the owner's place in CI to main's run.
    await env.CI.fetch(`http://ci/__test/runs/${topic?.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "passed" }),
    });
    // main now points at the same commit: its run has the deploy step.
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      [],
    );
    await deliver(owner.login, name);
    const runs = await runsEventually(owner, owner.login, name, 2);
    expect(runs.map((run) => run.ref)).toEqual([
      "refs/heads/main",
      "refs/heads/topic",
    ]);
    expect(runs[0]?.id).not.toBe(runs[1]?.id);
    const requests = await started(head.oid);
    expect(
      requests.map((request) => request.steps.map((step) => step.name)),
    ).toEqual([["test"], ["test", "deploy"]]);
  });

  it("holds back a commit a writer put on a ref before a rule restricted it to admins", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    await call("PUT", secretsApi(owner.login, name, "DEPLOY_TOKEN"), {
      token: owner.token,
      body: { value: "v" },
    });
    // The writer makes a release tag while no rule covers it, and the
    // owner pushes main.
    const theirs = await commitWith(PIPELINE, "writer's release");
    await push(
      writer,
      owner.login,
      name,
      [{ ref: "refs/tags/release/1", oldOid: ZERO, newOid: theirs.oid }],
      theirs.objects,
    );
    const mine = await commitWith(PIPELINE, "owner's main");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: mine.oid }],
      mine.objects,
    );
    await deliver(owner.login, name);
    await runsEventually(owner, owner.login, name, 2);
    // Then both become admin-only.
    expect(
      (
        await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
          token: owner.token,
          body: {
            rules: [{ pattern: "main", requiredRole: "admin" }],
            tagRules: [{ pattern: "release/*", requiredRole: "admin" }],
          },
        })
      ).status,
    ).toBe(200);
    // The writer's tag gets no secrets.
    const held = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs`,
      { token: writer.token, body: { ref: "release/1" } },
    );
    expect(held.status).toBe(422);
    expect(((await held.json()) as { reason: string }).reason).toMatch(
      /before a rule restricted it to admins/,
    );
    expect(
      (await started(theirs.oid)).filter((request) =>
        request.steps.some((step) => step.name === "deploy"),
      ),
    ).toEqual([]);
    // The owner's main, pushed by an admin, does.
    const deployed = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs`,
      { token: owner.token, body: { ref: "main" } },
    );
    expect(deployed.status).toBe(202);
    const requests = await started(mine.oid);
    expect(requests[requests.length - 1]?.secrets).toBeDefined();
  });

  it("answers 422 when no step runs on the requested ref", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(
      JSON.stringify({
        steps: [{ name: "deploy", run: "x", on: { branches: ["main"] } }],
      }),
      "only-main",
    );
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    const response = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs`,
      {
        token: owner.token,
        body: { ref: "topic" },
      },
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      reason: "no step of the pipeline runs on refs/heads/topic",
    });
  });
});
