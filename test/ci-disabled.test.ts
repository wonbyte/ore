/// <reference types="vite/client" />
// An install without ore-ci (no CI service binding): pushes record no
// runs, the CI routes answer ci_disabled, the web UI hides CI, the status
// page skips it, and branch rules and the merge queue do not wait on a
// check nothing will report. Each case runs the Worker with the suite's
// bindings less CI, beside the same case with them as a control.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blockers } from "../src/api/blockers";
import { describeBlocker } from "../src/api/blocker";
import { buildFormRouter, buildRouter, needsCi } from "../src/api/routes";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { ciBinding, ciEnabled } from "../src/ci/client";
import type { CiStartRequest } from "../src/ci/contract";
import { startRunsForPushes } from "../src/ci/trigger";
import type { PushEvent } from "../src/events/push";
import { mergeRequirements } from "../src/git/policy";
import { requestLogger } from "../src/log";
import { checkStatus } from "../src/status";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const { CI: _ci, ...bindings } = env;
// The suite's bindings without ore-ci.
const OFF = bindings as Env;

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

// A pipeline that runs only on a branch nobody pushes, so the suite's own
// queue consumer (which has CI) starts nothing for these pushes.
const ONLY = "ci-disabled-only";
const PIPELINE = JSON.stringify({
  on: { branches: [ONLY] },
  steps: [{ name: "test", run: "npm test" }],
});

async function commitWith(
  files: Record<string, string>,
  message: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const objects: GitObject[] = [];
  const pipeline = await blob(PIPELINE);
  const dir = await tree([
    { mode: "100644", name: "ci.json", oid: pipeline.oid },
  ]);
  objects.push(pipeline, dir);
  const entries: { mode: "100644" | "40000"; name: string; oid: string }[] = [
    { mode: "40000", name: ".ore", oid: dir.oid },
  ];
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
): Promise<string> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: made.oid }],
      made.objects,
      "report-status",
    ),
  });
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  return made.oid;
}

// A web UI session for `user`, as its cookie.
async function sessionOf(user: TestUser): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

async function ciDisabled(response: Response): Promise<void> {
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: "conflict",
    code: "ci_disabled",
    reason: expect.stringMatching(/not set up on this install/),
  });
}

describe("an install without ore-ci", () => {
  it("is told apart by its bindings alone", () => {
    expect(ciEnabled(env)).toBe(true);
    expect(ciEnabled(OFF)).toBe(false);
    expect(ciBinding(OFF)).toBeUndefined();
  });

  it("records no run for a push, where one with ore-ci starts one", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const sha = await push(
      owner,
      repo,
      "refs/heads/main",
      await commitWith({ "README.md": "hi\n" }, "first"),
    );
    const record = (await catalog.getRepo(owner.login, name))!;
    const event: PushEvent = {
      type: "push",
      owner: owner.login,
      repo: name,
      generation: record.generation,
      by: owner.login,
      at: new Date().toISOString(),
      ref: `refs/heads/${ONLY}`,
      before: ZERO,
      after: sha,
      kind: "create",
      requestId: "ci-disabled-test",
    };
    const artifactsName = artifactsRepoName(owner.login, name);
    await startRunsForPushes(OFF, catalog, requestLogger("test"), [event]);
    expect(await catalog.listCiRuns(record)).toEqual([]);
    expect(
      (await started()).filter((run) => run.artifactsName === artifactsName),
    ).toEqual([]);

    // The control: the same push with ore-ci starts its run.
    await startRunsForPushes(env, catalog, requestLogger("test"), [event]);
    const runs = await catalog.listCiRuns(record);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ ref: `refs/heads/${ONLY}`, sha });
  });

  it("answers ci_disabled on every CI route, for anyone, and nothing else", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const hidden = await createRepo(owner, undefined, {
      visibility: "private",
    });
    const repo = `/api/repos/${owner.login}/${name}`;
    const asOwner = { token: owner.token, env: OFF };
    for (const [method, path, body] of [
      ["GET", `${repo}/ci/runs`],
      ["POST", `${repo}/ci/runs`, { ref: "main" }],
      ["GET", `${repo}/ci/inputs`],
      ["GET", `${repo}/ci/bisects`],
      ["GET", `${repo}/ci/runs/ci-ore-${"0".repeat(48)}`],
      ["GET", `${repo}/ci/secrets`],
      ["PUT", `${repo}/ci/secrets/TOKEN`, { value: "x" }],
      ["GET", `${repo}/environments`],
      ["GET", `${repo}/deployments`],
      [
        "PUT",
        `${repo}/mirror`,
        { url: "https://example.com/a.git", tokenSecret: "TOKEN" },
      ],
      ["PUT", `${repo}/pull-mirror`, { url: "https://example.com/a.git" }],
      ["POST", `${repo}/pull-mirror/sync`],
      ["POST", `${repo}/pulls/1/preview`],
    ] as const)
      await ciDisabled(
        await call(method, path, {
          ...asOwner,
          ...(body !== undefined ? { body } : {}),
        }),
      );
    // Reading or removing a mirror still works (none is set).
    expect((await call("GET", `${repo}/mirror`, asOwner)).status).toBe(404);
    expect((await call("DELETE", `${repo}/mirror`, asOwner)).status).toBe(404);
    // A private or missing repository answers the same as a public one:
    // the refusal says nothing about it.
    for (const path of [
      `/api/repos/${owner.login}/${hidden}/ci/runs`,
      `/api/repos/${owner.login}/no-such-repo/ci/runs`,
    ])
      await ciDisabled(await call("GET", path, { env: OFF }));
    // The control: with ore-ci the runs list answers.
    expect(
      (await call("GET", `${repo}/ci/runs`, { token: owner.token })).status,
    ).toBe(200);
  });

  it("gates exactly the routes that need ore-ci", () => {
    const gated = [...buildRouter().routes(), ...buildFormRouter().routes()]
      .filter((route) => needsCi(route.method, route.pattern))
      .map((route) => `${route.method} ${route.pattern}`);
    expect(gated).toContain("GET /api/repos/:owner/:name/ci/runs");
    expect(gated).toContain("POST /:owner/:name/ci");
    expect(gated).toContain("POST /:owner/:name/mirror");
    expect(gated).toContain("POST /:owner/:name/secrets");
    expect(gated).not.toContain("GET /api/repos/:owner/:name/mirror");
    expect(gated).not.toContain("DELETE /api/repos/:owner/:name/mirror");
    expect(gated).not.toContain("POST /:owner/:name/mirror/remove");
    expect(gated).not.toContain("GET /api/repos/:owner/:name/pull-mirror");
    expect(gated.every((key) => !key.includes("/releases"))).toBe(true);
  });

  it("says so in the repository's JSON, and the web UI hides CI", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const api = `/api/repos/${owner.login}/${name}`;
    const off = (await (
      await call("GET", api, { token: owner.token, env: OFF })
    ).json()) as { ci: boolean };
    expect(off.ci).toBe(false);
    const on = (await (
      await call("GET", api, { token: owner.token })
    ).json()) as { ci: boolean };
    expect(on.ci).toBe(true);

    const headers = { cookie: await sessionOf(owner) };
    const page = async (path: string, bindings?: Env) => {
      const response = await call("GET", `/${owner.login}/${name}${path}`, {
        headers,
        ...(bindings !== undefined ? { env: bindings } : {}),
      });
      return { status: response.status, html: await response.text() };
    };
    const tab = `href="/${owner.login}/${name}/ci"`;
    const home = await page("", OFF);
    expect(home.status).toBe(200);
    expect(home.html).not.toContain(tab);
    expect((await page("")).html).toContain(tab);

    for (const path of ["/ci", "/ci/bisect", "/environments"])
      expect((await page(path, OFF)).html, path).toContain(
        "CI is not set up on this install",
      );
    const settings = (await page("/settings", OFF)).html;
    expect(settings).toContain("CI is not set up on this install");
    expect(settings).not.toContain("Save mirror");
    expect(settings).not.toContain("Save secret");
    // The control: an admin's settings with ore-ci offer both.
    const withCi = (await page("/settings")).html;
    expect(withCi).toContain("Save mirror");
    expect(withCi).toContain("Save secret");
  });

  it("leaves CI out of the status page", async () => {
    const ids = async (bindings: Env) =>
      (await checkStatus(bindings, catalog, requestLogger("test"))).parts.map(
        (part) => part.id,
      );
    expect(await ids(OFF)).not.toContain("ci");
    expect(await ids(env)).toContain("ci");
  });

  it("refuses a branch rule that requires ore/ci, and takes others", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const rules = `/api/repos/${owner.login}/${name}/branch-rules`;
    for (const rule of [
      { pattern: "main", requireCiPass: true },
      { pattern: "main", requiredChecks: ["ore/ci"] },
    ])
      await ciDisabled(
        await call("PUT", rules, {
          token: owner.token,
          env: OFF,
          body: { rules: [rule] },
        }),
      );
    const other = {
      pattern: "main",
      mergeQueue: true,
      requiredChecks: [`${owner.login}/lint`],
    };
    expect(
      (
        await call("PUT", rules, {
          token: owner.token,
          env: OFF,
          body: { rules: [other] },
        })
      ).status,
    ).toBe(200);
    // The control: with ore-ci the rule is taken.
    expect(
      (
        await call("PUT", rules, {
          token: owner.token,
          body: { rules: [{ pattern: "main", requireCiPass: true }] },
        })
      ).status,
    ).toBe(200);
  });

  it("says how to lift a kept rule's ore/ci requirement", () => {
    const requirements = mergeRequirements(
      { rules: [{ pattern: "main", requireCiPass: true }] },
      "refs/heads/main",
    );
    const input = {
      requirements,
      reviews: [],
      threads: [],
      head: "a".repeat(40),
      checks: new Map(),
    };
    const [on] = blockers(input);
    expect(on).toEqual({ kind: "check_missing", check: "ore/ci" });
    // Still blocked without ore-ci (a required check is never skipped),
    // with the reason.
    const [off] = blockers({ ...input, ciEnabled: false });
    expect(off).toMatchObject({ kind: "check_missing", check: "ore/ci" });
    expect(describeBlocker(off!)).toMatch(
      /not set up on this install; an admin removes ore\/ci/,
    );
  });

  it("lands through the merge queue untested, where ore-ci would test it", async () => {
    const [owner, author] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    await call("PUT", `/api/repos/${repo}/collaborators/${author.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const files = { "shared.txt": "one\n" };
    const main = await push(
      owner,
      repo,
      "refs/heads/main",
      await commitWith(files, "base"),
    );
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: { rules: [{ pattern: "main", mergeQueue: true }] },
        })
      ).status,
    ).toBe(200);
    const open = async (branch: string) => {
      await push(
        author,
        repo,
        `refs/heads/${branch}`,
        await commitWith({ ...files, [`${branch}.txt`]: "x\n" }, branch, main),
      );
      const opened = await call("POST", `/api/repos/${repo}/pulls`, {
        token: author.token,
        body: { title: branch, head: branch, base: "main" },
      });
      expect(opened.status).toBe(201);
      return ((await opened.json()) as { number: number }).number;
    };
    const enqueue = async (number: number, bindings: Env) => {
      const response = await call(
        "PUT",
        `/api/repos/${repo}/pulls/${number}/auto-merge`,
        { token: author.token, env: bindings, body: {} },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { merged: boolean }).merged;
    };

    // Without ore-ci it lands at once, as the queue does for a pipeline
    // with nothing to run.
    const untested = await open("untested");
    expect(await enqueue(untested, OFF)).toBe(true);
    const pull = (await (
      await call("GET", `/api/repos/${repo}/pulls/${untested}`, {
        token: owner.token,
      })
    ).json()) as { state: string };
    expect(pull.state).toBe("merged");

    // The control: with ore-ci the queue makes the merge and tests it.
    expect(await enqueue(await open("tested"), env)).toBe(false);
  });
});

// Every reader of the binding goes through ciBinding (src/ci/client.ts),
// so an install without it never reads it as present.
describe("the CI binding", () => {
  it("is read only through ciBinding", async () => {
    const sources = import.meta.glob("../src/**/*.ts", {
      query: "?raw",
      import: "default",
    });
    const readers: string[] = [];
    for (const [path, load] of Object.entries(sources)) {
      if (path === "../src/ci/client.ts") continue;
      const text = (await load()) as string;
      if (/\bCI\s*:\s*Fetcher|\.CI\b|\[\s*["']CI["']\s*\]/.test(text))
        readers.push(path);
    }
    expect(readers).toEqual([]);
  });
});
