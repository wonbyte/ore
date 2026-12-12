// CI for an agent fixing its own failures (roadmap 7g): step logs a page at
// a time, masked like the page; a run's failed test cases; a `reproduce`
// on every step; a failure summary on the run; and re-running only the
// failed steps. ore-ci is the fake in test/helpers/fake-ci.ts.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  firstError,
  MAX_LINE_CHARS,
  MAX_PAGE_BYTES,
  MAX_RUN_FAILED_CASES,
  MAX_STACK_LINES,
  pageLog,
  PageError,
} from "../src/ci/failures";
import {
  CI_NODE_VERSION,
  CI_RUNNER_IMAGE,
  runsVitest,
  vitestNarrow,
} from "../src/ci/reproduce";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";
import { base64, gzip, tar } from "./helpers/tar";

const VITEST_RUN = "npx vitest run --reporter=junit --outputFile=junit.xml";

const PIPELINE = JSON.stringify({
  on: { branches: ["*"] },
  steps: [
    { name: "install", run: "npm ci", cache: ["package-lock.json"] },
    { name: "test", run: VITEST_RUN, reports: ["junit.xml"] },
    { name: "node", run: "node --version", matrix: { v: ["20"] } },
    {
      name: "deploy",
      run: "npx wrangler deploy",
      on: { branches: ["main"] },
      secrets: ["DEPLOY_TOKEN"],
    },
  ],
});

const SECRET = "t0p-s3cret-value-42";

async function setup(ref: "refs/heads/main" | "refs/heads/topic") {
  const owner = await createUser();
  const reader = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const api = `/api/repos/${owner.login}/${name}`;
  await call("PUT", `${api}/collaborators/${reader.login}`, {
    token: owner.token,
    body: { role: "read" },
  });
  await call("PUT", `${api}/branch-rules`, {
    token: owner.token,
    body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
  });
  await call("PUT", `${api}/ci/secrets/DEPLOY_TOKEN`, {
    token: owner.token,
    body: { value: SECRET },
  });
  const file = await blob(PIPELINE);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  const root = await tree([{ mode: "40000", name: ".ore", oid: dir.oid }]);
  const head = await commit({ tree: root.oid, message: "agents" });
  const objects: GitObject[] = [file, dir, root, head];
  await push(owner, owner.login, name, ref, head.oid, objects);
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
  );
  const run = await waitFor(async () => {
    const response = await call("GET", `${api}/ci/runs`, {
      token: owner.token,
    });
    const { runs } = (await response.json()) as {
      runs: { id: string | null }[];
    };
    return runs[0]?.id ?? undefined;
  });
  return { owner, reader, name, api, sha: head.oid, run };
}

async function push(
  user: TestUser,
  owner: string,
  name: string,
  ref: string,
  oid: string,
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
      rawBody: await pushBody(
        [{ ref, oldOid: ZERO, newOid: oid }],
        objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (!text.includes("unpack ok")) throw new Error(`push failed: ${text}`);
}

async function control(id: string, body: unknown): Promise<void> {
  await env.CI.fetch(`http://ci/__test/runs/${id}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const step = (
  name: string,
  status: "passed" | "failed",
  extra: Record<string, unknown> = {},
) => ({
  name,
  status,
  startedAt: "2026-12-11T00:00:00.000Z",
  durationMs: 1000,
  ...extra,
});

async function packed(xml: string): Promise<string> {
  return base64(await gzip(tar({ "junit.xml": xml })));
}

const STACK = Array.from(
  { length: 40 },
  (_, i) => `    at frame${i} (test/math.test.ts:${i + 1}:5)`,
).join("\n");

const REPORT = `<testsuite name="test/math.test.ts">
  <testcase classname="test/math.test.ts" name="adds"/>
  <testcase classname="test/math.test.ts" name="math &gt; divides (by) zero">
    <failure message="expected 2 to be 3">AssertionError: expected 2 to be 3
${STACK}</failure>
  </testcase>
  <testcase classname="Widget" name="renders">
    <error message="boom">Error: boom</error>
  </testcase>
</testsuite>`;

const LOG = [
  "=== stdout ===",
  "> vitest run",
  "",
  " ✓ test/ok.test.ts (3 tests)",
  " FAIL  test/math.test.ts > math > divides (by) zero",
  "AssertionError: expected 2 to be 3",
  " ❯ test/math.test.ts:9:5",
  "",
  "Error: a later error",
  "=== stderr ===",
  "",
].join("\n");

describe("paging a log", () => {
  const log = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join(
    "\n",
  );

  it("serves lines from the start or back from the end, within bounds", () => {
    expect(pageLog(log, null, "3")).toEqual({
      text: "line 2498\nline 2499\nline 2500\n",
      total: 2500,
      start: 2498,
      end: 2500,
    });
    expect(pageLog(log, "1", "2").text).toBe("line 1\nline 2\n");
    expect(pageLog(log, "-2", null)).toMatchObject({ start: 2499, end: 2500 });
    expect(pageLog(log, "2400", null)).toMatchObject({
      start: 2400,
      end: 2500,
    });
    expect(pageLog(log, "3000", "5")).toEqual({
      text: "",
      total: 2500,
      start: 3000,
      end: 2999,
    });
    // The default page is 200 lines.
    expect(pageLog(log, null, null)).toMatchObject({ start: 2301, end: 2500 });
    for (const [start, lines] of [
      [null, "1001"],
      [null, "0"],
      ["0", null],
      ["x", null],
      [null, "1e3"],
    ] as const)
      expect(() => pageLog(log, start, lines)).toThrow(PageError);
  });

  it("cuts long lines and stops at the page's byte cap", () => {
    const long = pageLog("x".repeat(MAX_LINE_CHARS * 3), null, null);
    expect(long.text).toBe(`${"x".repeat(MAX_LINE_CHARS)}…\n`);
    const wide = Array.from({ length: 1000 }, () => "y".repeat(1000)).join(
      "\n",
    );
    const page = pageLog(wide, "1", "1000");
    expect(new TextEncoder().encode(page.text).byteLength).toBeLessThanOrEqual(
      MAX_PAGE_BYTES,
    );
    expect(page.end).toBe(65);
    expect(pageLog(wide, String(page.end + 1), "1000").start).toBe(66);
  });

  it("pages a step's log through the API, inline, for readers", async () => {
    const { owner, reader, api, run } = await setup("refs/heads/topic");
    await control(run, {
      status: "failed",
      steps: [step("install", "failed")],
      logs: { install: `${log}\n` },
    });
    const base = `${api}/ci/runs/${run}/steps/install/log`;
    const page = await call("GET", `${base}?start=-2`, { token: reader.token });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("line 2499\nline 2500\n");
    expect(page.headers.get("content-disposition")).toBe("inline");
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(page.headers.get("x-ore-log-lines")).toBe("2500");
    expect(page.headers.get("x-ore-log-start")).toBe("2499");
    expect(page.headers.get("x-ore-log-end")).toBe("2500");
    const first = await call("GET", `${base}?start=1&lines=2`, {
      token: owner.token,
    });
    expect(await first.text()).toBe("line 1\nline 2\n");
    // Without paging: the whole log, as a download, as before.
    const whole = await call("GET", base, { token: owner.token });
    expect(whole.headers.get("content-disposition")).toBe("attachment");
    expect(whole.headers.get("x-ore-log-lines")).toBeNull();
    expect((await whole.text()).length).toBe(log.length + 1);
    const bad = await call("GET", `${base}?lines=5000`, {
      token: owner.token,
    });
    expect(bad.status).toBe(400);
    expect((await call("GET", `${base}?lines=2`)).status).toBe(401);
  });
});

describe("masking a run's secrets", () => {
  it("never serves a secret a step printed, in logs, pages, failures or reports", async () => {
    const { owner, api, run } = await setup("refs/heads/main");
    // "test" names no secret, so ore-ci's own redaction does not cover a
    // value it prints that "deploy" left behind.
    const leaked = `token=${SECRET}`;
    await control(run, {
      status: "failed",
      error: `test failed with exit code 1 ${leaked}`,
      steps: [
        step("install", "passed"),
        step("test", "failed", {
          error: `test failed with exit code 1\n=== stdout ===\n${leaked}`,
          report: { bytes: 100 },
        }),
      ],
      logs: {
        test: `${Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n")}\nError: ${leaked}\n`,
      },
      reports: {
        test: await packed(
          `<testsuite name="s"><testcase classname="test/a.test.ts" name="uses ${SECRET}"><failure message="${leaked}">${leaked}</failure></testcase></testsuite>`,
        ),
      },
    });
    const read = async (path: string) => {
      const response = await call("GET", path, { token: owner.token });
      expect(response.status).toBe(200);
      return response.text();
    };
    const served = [
      await read(`${api}/ci/runs/${run}/steps/test/log`),
      await read(`${api}/ci/runs/${run}/steps/test/log?lines=1`),
      await read(`${api}/ci/runs/${run}/steps/test/log?start=-1&lines=1`),
      await read(`${api}/ci/runs/${run}`),
      await read(`${api}/ci/runs`),
      await read(`${api}/ci/runs/${run}/failures`),
      await read(`${api}/ci/runs/${run}/steps/test/report`),
    ];
    for (const text of served) {
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[REDACTED]");
    }
  });
});

describe("a run's failed test cases", () => {
  it("lists them across steps, trimmed, with what each step's reports held", async () => {
    const { owner, reader, api, run } = await setup("refs/heads/topic");
    const many = Array.from(
      { length: MAX_RUN_FAILED_CASES + 10 },
      (_, i) => `<testcase name="t${i}"><failure message="m${i}"/></testcase>`,
    ).join("");
    await control(run, {
      status: "failed",
      steps: [
        step("install", "passed"),
        step("test", "failed", { report: { bytes: 1 } }),
        step("lint", "failed"),
        step("more", "failed", { report: { bytes: 1 } }),
        step("broken", "failed", { report: { bytes: 1 } }),
      ],
      reports: {
        test: await packed(REPORT),
        more: await packed(`<testsuite name="m">${many}</testsuite>`),
        broken: base64(new TextEncoder().encode("not gzip")),
      },
    });
    const response = await call("GET", `${api}/ci/runs/${run}/failures`, {
      token: reader.token,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      total: number;
      truncated: boolean;
      cases: Record<string, unknown>[];
      steps: Record<string, unknown>[];
    };
    expect(body.total).toBe(2 + MAX_RUN_FAILED_CASES + 10);
    expect(body.truncated).toBe(true);
    expect(body.cases).toHaveLength(MAX_RUN_FAILED_CASES);
    const [divides, renders] = body.cases;
    expect(divides).toMatchObject({
      step: "test",
      name: "math > divides (by) zero",
      file: "test/math.test.ts",
      kind: "failure",
      message: "expected 2 to be 3",
    });
    const stack = divides?.["stack"] as string;
    expect(stack.split("\n")).toHaveLength(MAX_STACK_LINES + 1);
    expect(stack.startsWith("AssertionError: expected 2 to be 3\n")).toBe(true);
    expect(stack.endsWith("\n…")).toBe(true);
    // A class that is not a file is not taken for one.
    expect(renders).toMatchObject({ step: "test", name: "renders" });
    expect(renders).not.toHaveProperty("file");
    expect(body.cases[2]).toMatchObject({ step: "more", name: "t0" });
    expect(body.steps).toEqual([
      {
        step: "test",
        status: "failed",
        report: true,
        tests: 3,
        passed: 1,
        failures: 1,
        errors: 1,
        skipped: 0,
        truncated: false,
      },
      { step: "lint", status: "failed", report: false },
      expect.objectContaining({ step: "more", truncated: true }),
      {
        step: "broken",
        status: "failed",
        report: true,
        unreadable: "the test reports are not a gzip archive",
      },
    ]);
    expect((await call("GET", `${api}/ci/runs/${run}/failures`)).status).toBe(
      401,
    );
    expect(
      (
        await call("GET", `${api}/ci/runs/ci-nope/failures`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });
});

describe("reproducing a step", () => {
  it("knows a vitest command only when it is plainly one", () => {
    expect(runsVitest(VITEST_RUN)).toBe(true);
    expect(runsVitest("vitest")).toBe(true);
    expect(runsVitest("npx vitest --shard=1/3")).toBe(true);
    for (const run of [
      "npm test",
      "npx vitest run --config other.ts",
      "npx vitest run test/a.test.ts",
      "npm ci && npx vitest run",
      "npx vitest run --shard=$MATRIX_SHARD/3",
      "npx jest",
    ])
      expect(runsVitest(run), run).toBe(false);
    expect(
      vitestNarrow(VITEST_RUN, [
        { name: "a > it's (odd)", classname: "test/a.test.ts" },
        { name: "no file", classname: "Widget" },
        { name: "x", file: "/etc/passwd" },
      ]),
    ).toEqual([`npx vitest run 'test/a.test.ts' -t 'it'\\''s \\(odd\\)'`]);
    expect(vitestNarrow("npm test", [{ name: "a", file: "a.test.ts" }])).toBe(
      undefined,
    );
  });

  it("gives every step its commands, names its secrets and never their values", async () => {
    const { owner, api, run, sha } = await setup("refs/heads/main");
    await control(run, {
      status: "failed",
      steps: [
        step("install", "passed"),
        step("test", "failed", { report: { bytes: 1 } }),
        step("node-20", "passed"),
        step("deploy", "passed"),
      ],
      reports: { test: await packed(REPORT) },
    });
    const view = (await (
      await call("GET", `${api}/ci/runs/${run}`, { token: owner.token })
    ).json()) as {
      steps: { name: string; reproduce?: Record<string, unknown> }[];
    };
    const byName = new Map(view.steps.map((each) => [each.name, each]));
    expect(byName.get("install")?.reproduce).toEqual({
      commit: sha,
      workdir: ".",
      image: CI_RUNNER_IMAGE,
      node: CI_NODE_VERSION,
      env: {},
      secrets: [],
      after: [],
      script: expect.stringContaining(`git checkout --detach ${sha}\n`),
    });
    expect(byName.get("node-20")?.reproduce).toMatchObject({
      env: { MATRIX_V: "20" },
      after: ["install", "test"],
    });
    expect(byName.get("node-20")?.reproduce?.["script"]).toContain(
      "export MATRIX_V='20'\nnode --version\n",
    );
    const deploy = byName.get("deploy")?.reproduce;
    expect(deploy).toMatchObject({
      secrets: ["DEPLOY_TOKEN"],
      after: ["install", "test", "node-20"],
    });
    const script = deploy?.["script"] as string;
    expect(script).toContain(
      ': "${DEPLOY_TOKEN:?set the secret DEPLOY_TOKEN to run this step}"',
    );
    // The steps it starts after run first, in order, then it.
    expect(script.indexOf("(npm ci\n) || exit")).toBeLessThan(
      script.indexOf(VITEST_RUN),
    );
    expect(script.trimEnd().endsWith("npx wrangler deploy")).toBe(true);
    expect(JSON.stringify(view)).not.toContain(SECRET);
    // A failed vitest step with failed cases also says how to run just
    // them; a passed step does not.
    expect(byName.get("test")?.reproduce?.["narrow"]).toEqual([
      "npx vitest run 'test/math.test.ts' -t 'divides \\(by\\) zero'",
    ]);
    expect(byName.get("install")?.reproduce).not.toHaveProperty("narrow");
  });
});

describe("a run's failure summary", () => {
  it("names the failed step, its exit code, first error, cases and reproduction", async () => {
    const { owner, api, run } = await setup("refs/heads/topic");
    await control(run, {
      status: "failed",
      error: "test failed with exit code 1",
      steps: [
        step("install", "passed"),
        step("test", "failed", {
          error: "test failed with exit code 1\n=== stdout ===\n...",
          report: { bytes: 1 },
        }),
      ],
      logs: { test: LOG },
      reports: { test: await packed(REPORT) },
    });
    const view = (await (
      await call("GET", `${api}/ci/runs/${run}`, { token: owner.token })
    ).json()) as { failure: Record<string, unknown> };
    expect(view.failure).toEqual({
      error: "test failed with exit code 1",
      step: "test",
      exitCode: 1,
      firstError: {
        line: 5,
        text: [
          " FAIL  test/math.test.ts > math > divides (by) zero",
          "AssertionError: expected 2 to be 3",
          " ❯ test/math.test.ts:9:5",
        ].join("\n"),
      },
      failedCases: [
        expect.objectContaining({ name: "math > divides (by) zero" }),
        expect.objectContaining({ name: "renders" }),
      ],
      failedCasesTotal: 2,
      reproduce: expect.objectContaining({
        after: ["install"],
        narrow: [
          "npx vitest run 'test/math.test.ts' -t 'divides \\(by\\) zero'",
        ],
      }),
    });
    // A passed run has none.
    await control(run, { status: "passed", error: undefined, steps: [] });
    expect(
      await (
        await call("GET", `${api}/ci/runs/${run}`, { token: owner.token })
      ).json(),
    ).not.toHaveProperty("failure");
  });

  it("finds the first error line conservatively, with a little context", () => {
    expect(firstError("ok\nall good\n0 errors\n")).toBeUndefined();
    expect(
      firstError("building\nsrc/a.ts(3,5): error TS2322: no\nnext\n"),
    ).toEqual({
      line: 2,
      text: "src/a.ts(3,5): error TS2322: no\nnext",
    });
    expect(firstError("x\nnpm ERR! code 1\n")?.line).toBe(2);
    expect(firstError("TypeError: x is not a function\n")?.line).toBe(1);
    expect(firstError("Traceback (most recent call last):\n  a\n")?.line).toBe(
      1,
    );
    expect(firstError(`Error: ${"z".repeat(5000)}`)?.text.length).toBe(301);
  });
});

describe("re-running only the failed steps", () => {
  it("asks ore-ci to replay the passes and says which", async () => {
    const { owner, reader, api, run } = await setup("refs/heads/topic");
    await control(run, {
      status: "failed",
      steps: [step("install", "passed"), step("test", "failed")],
    });
    const base = `${api}/ci/runs/${run}/rerun`;
    expect(
      (await call("POST", `${base}?failed=true`, { token: reader.token }))
        .status,
    ).toBe(403);
    expect(
      (await call("POST", `${base}?failed=yes`, { token: owner.token })).status,
    ).toBe(400);
    const response = await call("POST", `${base}?failed=true`, {
      token: owner.token,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      id: run,
      status: "queued",
      carried: ["install"],
    });
    const restarts = async () =>
      (await (
        await env.CI.fetch(`http://ci/__test/restarts/${run}`)
      ).json()) as {
        count: number;
        last?: { failedOnly: boolean };
      };
    expect(await restarts()).toEqual({ count: 1, last: { failedOnly: true } });
    // A plain re-run runs every step.
    await control(run, { status: "failed" });
    const whole = await call("POST", base, { token: owner.token });
    expect(await whole.json()).not.toHaveProperty("carried");
    expect(await restarts()).toEqual({ count: 2, last: { failedOnly: false } });
  });

  it("starts a run that received secrets afresh, carrying nothing", async () => {
    const { owner, api, run } = await setup("refs/heads/main");
    await control(run, {
      status: "failed",
      steps: [step("install", "passed"), step("test", "failed")],
    });
    const response = await call(
      "POST",
      `${api}/ci/runs/${run}/rerun?failed=true`,
      { token: owner.token },
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string; carried: string[] };
    expect(body.id).not.toBe(run);
    expect(body.carried).toEqual([]);
  });
});
