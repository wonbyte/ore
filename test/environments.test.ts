// Deployment environments: a step's "environment", the refs an environment
// takes, approvals that hold a run until a reviewer decides, secrets of the
// environment's own, and the deployment history. ore-ci is the fake in
// test/helpers/fake-ci.ts.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  type CiRunRecord,
  type DeploymentRecord,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { reportRunFinished } from "../src/ci/callback";
import { parseCiConfig, queueSteps, stepsFor } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { gate, refAllowed } from "../src/ci/environments";
import { open, runSecretsContext } from "../src/ci/sealed";
import { requestLogger } from "../src/log";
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
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

describe("a step's environment", () => {
  it("is parsed, and left out of merge queue runs", () => {
    const parsed = parseCiConfig(
      JSON.stringify({
        steps: [
          { name: "test", run: "npm test" },
          { name: "deploy", run: "make deploy", environment: "production" },
        ],
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const steps = stepsFor(parsed.config, "refs/heads/main");
    expect(steps[1]?.environment).toBe("production");
    expect(queueSteps(steps).map((step) => step.name)).toEqual(["test"]);
    for (const environment of ["a/b", "", "-x", 1, "x".repeat(41)])
      expect(
        parseCiConfig(
          JSON.stringify({ steps: [{ name: "d", run: "x", environment }] }),
        ).ok,
        JSON.stringify(environment),
      ).toBe(false);
  });

  it("takes the refs its patterns name", () => {
    expect(refAllowed([], "refs/heads/topic")).toBe(true);
    expect(refAllowed(["main"], "refs/heads/main")).toBe(true);
    expect(refAllowed(["main"], "refs/heads/topic")).toBe(false);
    expect(refAllowed(["release/*"], "refs/heads/release/1")).toBe(true);
    expect(refAllowed(["tags/v*"], "refs/tags/v1")).toBe(false);
    expect(refAllowed(["tags/*"], "refs/tags/v1")).toBe(true);
    expect(refAllowed(["main"], "refs/tags/main")).toBe(false);
  });
});

async function commitWith(config: string, message: string) {
  const readme = await blob(`readme ${message}\n`);
  const file = await blob(config);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  const root = await tree([
    { mode: "40000", name: ".ore", oid: dir.oid },
    { mode: "100644", name: "README", oid: readme.oid },
  ]);
  const head = await commit({ tree: root.oid, message });
  const objects: GitObject[] = [readme, file, dir, root, head];
  return { oid: head.oid, objects };
}

async function push(
  user: TestUser,
  owner: string,
  name: string,
  ref: string,
  next: { oid: string; objects: GitObject[] },
) {
  const response = await call(
    "POST",
    `/${owner}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref, oldOid: ZERO, newOid: next.oid }],
        next.objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

async function started(sha: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((entry) => entry.sha === sha);
}

async function deployments(
  user: TestUser,
  owner: string,
  name: string,
): Promise<DeploymentRecord[]> {
  const response = await call(
    "GET",
    `/api/repos/${owner}/${name}/deployments`,
    { token: user.token },
  );
  return ((await response.json()) as { deployments: DeploymentRecord[] })
    .deployments;
}

async function runs(owner: string, name: string): Promise<CiRunRecord[]> {
  const repo = (await catalog.getRepo(owner, name))!;
  return catalog.listCiRuns(repo);
}

// A repository with an owner, a writer who pushes and a reviewer who only
// reads, and an environment "production" the reviewer approves for.
async function setUp(rules: Record<string, unknown>) {
  const owner = await createUser();
  const writer = await createUser();
  const reviewer = await createUser();
  const name = await createRepo(owner);
  const path = `/api/repos/${owner.login}/${name}`;
  for (const [user, role] of [
    [writer, "write"],
    [reviewer, "read"],
  ] as const)
    expect(
      (
        await call("PUT", `${path}/collaborators/${user.login}`, {
          token: owner.token,
          body: { role },
        })
      ).status,
    ).toBe(200);
  const set = await call("PUT", `${path}/environments/production`, {
    token: owner.token,
    body: { reviewers: [reviewer.login], ...rules },
  });
  expect(set.status).toBe(200);
  return { owner, writer, reviewer, name, path };
}

const DEPLOYING = (message: string, secrets?: string[]) =>
  commitWith(
    JSON.stringify({
      steps: [
        { name: "test", run: "npm test" },
        {
          name: "deploy",
          run: "make deploy",
          environment: "production",
          ...(secrets !== undefined ? { secrets } : {}),
        },
      ],
    }),
    message,
  );

describe("deployments", () => {
  it("wait for a reviewer, then start and follow the run", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({
      refs: ["main"],
    });
    const head = await DEPLOYING("approved deploy");
    await push(writer, owner.login, name, "refs/heads/main", head);

    // Held: nothing reached ore-ci; the run and the deployment wait.
    const [held] = await waitFor(async () => {
      const list = await deployments(writer, owner.login, name);
      return list.length > 0 ? list : undefined;
    });
    expect(held).toMatchObject({
      environment: "production",
      state: "waiting",
      sha: head.oid,
      by: writer.login,
    });
    expect(await started(head.oid)).toEqual([]);
    expect((await runs(owner.login, name))[0]).toMatchObject({
      id: null,
      waiting: held!.group,
    });

    // Only a reviewer approves, and not twice.
    const approve = (user: TestUser) =>
      call("POST", `${path}/deployments/${held!.id}/approve`, {
        token: user.token,
      });
    expect((await approve(writer)).status).toBe(403);
    expect((await approve(owner)).status).toBe(403);
    const approved = await approve(reviewer);
    expect(approved.status).toBe(200);
    const body = (await approved.json()) as {
      deployment: DeploymentRecord;
      run: CiRunRecord;
    };
    expect(body.deployment.state).toBe("approved");
    expect(body.run.id).toMatch(/^ci-/);
    expect((await approve(reviewer)).status).toBe(409);

    // Started as the writer's run, in the waiting entry's place.
    const [request] = await started(head.oid);
    expect(request?.by).toBe(writer.login);
    expect(request?.steps[1]?.environment).toBe("production");
    const recorded = await runs(owner.login, name);
    expect(recorded.filter((entry) => entry.sha === head.oid)).toEqual([
      expect.objectContaining({ id: body.run.id }),
    ]);
    const [deployment] = await deployments(reviewer, owner.login, name);
    expect(deployment).toMatchObject({
      state: "started",
      run: body.run.id,
      reviewedBy: reviewer.login,
    });

    // ore-ci's callback: the deployment follows the run.
    expect(
      await reportRunFinished(env, catalog, requestLogger("test"), {
        id: body.run.id!,
        artifactsName: artifactsRepoName(owner.login, name),
        owner: owner.login,
        name,
        sha: head.oid,
        status: "passed",
      }),
    ).toBe(true);
    expect((await deployments(reviewer, owner.login, name))[0]?.state).toBe(
      "success",
    );

    // The environment lists it as its latest.
    const listed = (await (
      await call("GET", `${path}/environments`, { token: reviewer.token })
    ).json()) as {
      environments: {
        name: string;
        reviewers: string[];
        latest?: DeploymentRecord;
        secrets?: unknown;
      }[];
    };
    expect(listed.environments[0]).toMatchObject({
      name: "production",
      reviewers: [reviewer.login.toLowerCase()],
      latest: { state: "success" },
    });
    // Secret names are for admins.
    expect(listed.environments[0]?.secrets).toBeUndefined();
  });

  it("are refused from a ref the environment does not take", async () => {
    const { owner, writer, name } = await setUp({ refs: ["main"] });
    const head = await DEPLOYING("topic deploy");
    await push(writer, owner.login, name, "refs/heads/topic", head);
    const run = await waitFor(async () =>
      (await runs(owner.login, name)).find((entry) => entry.sha === head.oid),
    );
    expect(run.error).toBe(
      "the environment production takes deployments only from main",
    );
    // The attempt is in the history, not started.
    expect(await deployments(owner, owner.login, name)).toEqual([
      expect.objectContaining({
        state: "error",
        error: "the environment production takes deployments only from main",
      }),
    ]);
    expect(await started(head.oid)).toEqual([]);
  });

  it("never start once rejected", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    const head = await DEPLOYING("rejected deploy");
    await push(writer, owner.login, name, "refs/heads/topic", head);
    const [held] = await waitFor(async () => {
      const list = await deployments(writer, owner.login, name);
      return list.length > 0 ? list : undefined;
    });
    const rejected = await call(
      "POST",
      `${path}/deployments/${held!.id}/reject`,
      { token: reviewer.token },
    );
    expect(rejected.status).toBe(200);
    expect((await deployments(owner, owner.login, name))[0]).toMatchObject({
      state: "rejected",
      reviewedBy: reviewer.login,
    });
    expect(
      (await runs(owner.login, name)).find((entry) => entry.sha === head.oid),
    ).toMatchObject({
      id: null,
      error: `the deployment to production was rejected by ${reviewer.login}`,
    });
    expect(await started(head.oid)).toEqual([]);
    expect(
      (
        await call("POST", `${path}/deployments/${held!.id}/approve`, {
          token: reviewer.token,
        })
      ).status,
    ).toBe(409);
  });

  it("can't be approved by whoever started them, when the environment says so", async () => {
    const { owner, reviewer, name, path } = await setUp({
      preventSelfReview: true,
    });
    const head = await DEPLOYING("self review");
    await push(owner, owner.login, name, "refs/heads/main", head);
    // The reviewer pushes too: as a reader they can't, so the owner adds
    // themself as a reviewer and pushes.
    await call("PUT", `${path}/environments/production`, {
      token: owner.token,
      body: {
        reviewers: [reviewer.login, owner.login],
        preventSelfReview: true,
      },
    });
    const [held] = await waitFor(async () => {
      const list = await deployments(owner, owner.login, name);
      return list.length > 0 ? list : undefined;
    });
    const self = await call("POST", `${path}/deployments/${held!.id}/approve`, {
      token: owner.token,
    });
    expect(self.status).toBe(403);
    // Nor by an agent of theirs, which counts as them.
    const bot = `bot-${Math.random().toString(36).slice(2, 10)}`;
    const made = await call("POST", "/admin/users", {
      admin: true,
      body: { login: bot, kind: "agent", owner: owner.login },
    });
    expect(made.status).toBe(201);
    const { token: botToken } = (await made.json()) as { token: string };
    await call("PUT", `${path}/collaborators/${bot}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await call("PUT", `${path}/environments/production`, {
      token: owner.token,
      body: {
        reviewers: [reviewer.login, owner.login, bot],
        preventSelfReview: true,
      },
    });
    expect(
      (
        await call("POST", `${path}/deployments/${held!.id}/approve`, {
          token: botToken,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `${path}/deployments/${held!.id}/approve`, {
          token: reviewer.token,
        })
      ).status,
    ).toBe(200);
  });

  it("get the environment's own secrets once approved, on any ref it takes", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    expect(
      (
        await call(
          "PUT",
          `${path}/environments/production/secrets/DEPLOY_TOKEN`,
          { token: owner.token, body: { value: "pr0d-t0ken" } },
        )
      ).status,
    ).toBe(204);
    // Not by a writer, and never shown.
    expect(
      (
        await call(
          "PUT",
          `${path}/environments/production/secrets/DEPLOY_TOKEN`,
          { token: writer.token, body: { value: "x" } },
        )
      ).status,
    ).toBe(403);
    const listed = await (
      await call("GET", `${path}/environments`, { token: owner.token })
    ).text();
    expect(listed).toContain("DEPLOY_TOKEN");
    expect(listed).not.toContain("pr0d-t0ken");

    // A topic branch no rule protects: the reviewer's approval is what
    // lets this commit's code have the environment's secret.
    const head = await DEPLOYING("secret deploy", ["DEPLOY_TOKEN"]);
    await push(writer, owner.login, name, "refs/heads/topic", head);
    const [held] = await waitFor(async () => {
      const list = await deployments(writer, owner.login, name);
      return list.length > 0 ? list : undefined;
    });
    const approved = await call(
      "POST",
      `${path}/deployments/${held!.id}/approve`,
      { token: reviewer.token },
    );
    expect(approved.status).toBe(200);
    const [request] = await started(head.oid);
    const opened = await open(
      env.CI_SECRETS_KEY,
      "run",
      request!.secrets!,
      runSecretsContext(
        artifactsRepoName(owner.login, name),
        head.oid,
        "refs/heads/topic",
      ),
    );
    expect(JSON.parse(opened)).toEqual({
      "production/DEPLOY_TOKEN": "pr0d-t0ken",
    });
  });

  it("without approval still need a protected ref for secrets", async () => {
    const { owner, writer, name, path } = await setUp({});
    // No reviewers: the environment's secrets follow the repository's rule.
    await call("PUT", `${path}/environments/production`, {
      token: owner.token,
      body: {},
    });
    await call("PUT", `${path}/environments/production/secrets/DEPLOY_TOKEN`, {
      token: owner.token,
      body: { value: "v" },
    });
    const head = await DEPLOYING("unreviewed secret", ["DEPLOY_TOKEN"]);
    await push(writer, owner.login, name, "refs/heads/topic", head);
    const run = await waitFor(async () =>
      (await runs(owner.login, name)).find((entry) => entry.sha === head.oid),
    );
    expect(run.error).toMatch(/^steps use secrets \(DEPLOY_TOKEN\)/);
    expect(await started(head.oid)).toEqual([]);
    expect((await deployments(owner, owner.login, name))[0]).toMatchObject({
      state: "error",
    });
  });

  it("are set up by admins with known reviewers and valid refs", async () => {
    const { owner, writer, path } = await setUp({});
    const put = (user: TestUser, environment: string, body: unknown) =>
      call("PUT", `${path}/environments/${environment}`, {
        token: user.token,
        body,
      });
    expect((await put(writer, "staging", {})).status).toBe(403);
    for (const body of [
      { reviewers: ["no-such-user-x1"] },
      { refs: ["bad pattern"] },
      { refs: "main" },
      { preventSelfReview: "yes" },
      { reviewers: ["a", "b", "c", "d", "e", "f", "g"] },
    ])
      expect(
        (await put(owner, "staging", body)).status,
        JSON.stringify(body),
      ).toBe(422);
    expect((await put(owner, "a%2Fb", {})).status).toBe(422);
    expect(
      (
        await call("DELETE", `${path}/environments/production`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await call("DELETE", `${path}/environments/production`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });
});

describe("the environments page's forms", () => {
  it("set up an environment and approve a deployment", async () => {
    const { owner, writer, reviewer, name } = await setUp({});
    const FORM = "application/x-www-form-urlencoded";
    const signIn = async (user: TestUser) => {
      const login = await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: user.token }).toString(),
      });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf } = (await (
        await call("GET", "/api/session", { headers: { cookie } })
      ).json()) as { csrf: string };
      return (path: string, fields: Record<string, string>) =>
        call("POST", `/${owner.login}/${name}${path}`, {
          headers: { "content-type": FORM, origin: BASE, cookie },
          rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
        });
    };
    const asOwner = await signIn(owner);
    const set = await asOwner("/environments", {
      name: "staging",
      refs: "main, tags/release/*",
      reviewers: reviewer.login,
      preventSelfReview: "1",
    });
    expect(set.status).toBe(303);
    expect(set.headers.get("location")).toBe(
      `/${owner.login}/${name}/environments?done=environment`,
    );
    const listed = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/environments`, {
        token: owner.token,
      })
    ).json()) as {
      environments: {
        name: string;
        refs: string[];
        preventSelfReview: boolean;
      }[];
    };
    expect(listed.environments.find((e) => e.name === "staging")).toMatchObject(
      {
        refs: ["main", "tags/release/*"],
        preventSelfReview: true,
      },
    );
    const secret = await asOwner("/environments/staging/secrets", {
      name: "TOKEN",
      value: "s3cret\n",
    });
    expect(secret.headers.get("location")).toContain("done=secrets");

    const head = await DEPLOYING("form deploy");
    await push(writer, owner.login, name, "refs/heads/main", head);
    const [held] = await waitFor(async () => {
      const list = await deployments(writer, owner.login, name);
      return list.length > 0 ? list : undefined;
    });
    // A writer who is no reviewer is refused, on the page.
    const asWriter = await signIn(writer);
    const refused = await asWriter(`/deployments/${held!.id}/approve`, {});
    expect(refused.headers.get("location")).toContain("error=");
    const asReviewer = await signIn(reviewer);
    const approved = await asReviewer(`/deployments/${held!.id}/approve`, {});
    expect(approved.headers.get("location")).toBe(
      `/${owner.login}/${name}/environments?done=approved`,
    );
    expect((await started(head.oid)).length).toBe(1);
  });
});

describe("deployments, guarded", () => {
  const held = async (user: TestUser, owner: string, name: string) =>
    (
      await waitFor(async () => {
        const list = await deployments(user, owner, name);
        return list.length > 0 ? list : undefined;
      })
    )[0]!;

  it("never come from a fork pull request's head", async () => {
    const { owner, name } = await setUp({});
    const repo = (await catalog.getRepo(owner.login, name))!;
    const steps = [
      {
        name: "deploy",
        run: "x",
        timeoutMinutes: 5,
        environment: "production",
      },
    ];
    expect(await gate(catalog, repo, steps, "refs/pull/3/head", true)).toEqual({
      kind: "refused",
      error:
        "only branches and tags deploy to environments (production), not refs/pull/3/head",
    });
  });

  it("may be named like an object's own members", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await commitWith(
      JSON.stringify({
        steps: [{ name: "deploy", run: "x", environment: "constructor" }],
      }),
      "constructor",
    );
    await push(owner, owner.login, name, "refs/heads/main", head);
    await waitFor(async () => (await started(head.oid))[0]);
    // Recorded once the run has started, a moment after ore-ci saw it.
    const [recorded] = await waitFor(async () => {
      const found = await deployments(owner, owner.login, name);
      return found.length > 0 ? found : undefined;
    });
    expect(recorded).toMatchObject({
      environment: "constructor",
      state: "started",
    });
  });

  it("are not approved with a read-only token, nor re-run once started", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    const head = await DEPLOYING("read token");
    await push(writer, owner.login, name, "refs/heads/main", head);
    const deployment = await held(writer, owner.login, name);
    const minted = await call("POST", "/api/user/tokens", {
      token: reviewer.token,
      body: { label: "dash", scope: "read", expiresInDays: 30 },
    });
    const { token } = (await minted.json()) as { token: string };
    expect(
      (
        await call("POST", `${path}/deployments/${deployment.id}/approve`, {
          token,
        })
      ).status,
    ).toBe(403);
    const approved = (await (
      await call("POST", `${path}/deployments/${deployment.id}/approve`, {
        token: reviewer.token,
      })
    ).json()) as { run: CiRunRecord };
    const rerun = await call(
      "POST",
      `${path}/ci/runs/${approved.run.id}/rerun`,
      { token: writer.token },
    );
    expect(rerun.status).toBe(422);
  });

  it("can be rejected by an admin who reviews nothing", async () => {
    const { owner, writer, name, path } = await setUp({});
    const head = await DEPLOYING("admin reject");
    await push(writer, owner.login, name, "refs/heads/main", head);
    const deployment = await held(writer, owner.login, name);
    expect(
      (
        await call("POST", `${path}/deployments/${deployment.id}/approve`, {
          token: owner.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `${path}/deployments/${deployment.id}/reject`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
  });

  it("don't ask a reviewer when the run's secrets would refuse it", async () => {
    const { owner, writer, name } = await setUp({});
    // An env-less step with a repository secret, on an unprotected branch.
    const head = await commitWith(
      JSON.stringify({
        steps: [
          { name: "publish", run: "x", secrets: ["NPM_TOKEN"] },
          { name: "deploy", run: "y", environment: "production" },
        ],
      }),
      "secret precheck",
    );
    await push(writer, owner.login, name, "refs/heads/topic", head);
    const deployment = await held(writer, owner.login, name);
    expect(deployment.state).toBe("error");
    expect(deployment.error).toMatch(/^steps use secrets \(NPM_TOKEN\)/);
  });

  it("wait for at most ten runs at once, never trimmed", async () => {
    const { owner, writer, name, path } = await setUp({});
    const head = await DEPLOYING("many waiting");
    await push(writer, owner.login, name, "refs/heads/main", head);
    await held(writer, owner.login, name);
    for (let i = 0; i < 9; i++)
      expect(
        (
          await call("POST", `${path}/ci/runs`, {
            token: writer.token,
            body: { ref: "main" },
          })
        ).status,
      ).toBe(202);
    const full = await call("POST", `${path}/ci/runs`, {
      token: writer.token,
      body: { ref: "main" },
    });
    expect(full.status).toBe(422);
    expect(((await full.json()) as { reason: string }).reason).toMatch(
      /^10 runs already wait/,
    );
    const list = await deployments(writer, owner.login, name);
    expect(list.filter((entry) => entry.state === "waiting").length).toBe(10);
  });
  it("are not approved by a reviewer whose role on a public repository was removed", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    expect(
      (
        await call("PATCH", path, {
          token: owner.token,
          body: { visibility: "public" },
        })
      ).status,
    ).toBe(200);
    const head = await DEPLOYING("removed reviewer");
    await push(writer, owner.login, name, "refs/heads/main", head);
    const deployment = await held(writer, owner.login, name);
    await call("DELETE", `${path}/collaborators/${reviewer.login}`, {
      token: owner.token,
    });
    const refused = await call(
      "POST",
      `${path}/deployments/${deployment.id}/approve`,
      { token: reviewer.token },
    );
    expect(refused.status).toBe(403);
    expect(await started(head.oid)).toEqual([]);
  });

  it("don't count an approval whose reviewer has since lost their role", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    const second = await createUser();
    await call("PUT", `${path}/collaborators/${second.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    await call("PUT", `${path}/environments/staging`, {
      token: owner.token,
      body: { reviewers: [second.login] },
    });
    const head = await commitWith(
      JSON.stringify({
        steps: [
          { name: "stage", run: "a", environment: "staging" },
          { name: "deploy", run: "b", environment: "production" },
        ],
      }),
      "two environments",
    );
    await push(writer, owner.login, name, "refs/heads/main", head);
    const group = await waitFor(async () => {
      const list = await deployments(writer, owner.login, name);
      return list.length === 2 ? list : undefined;
    });
    const entry = (environment: string) =>
      group.find((each) => each.environment === environment)!;
    const first = await call(
      "POST",
      `${path}/deployments/${entry("production").id}/approve`,
      { token: reviewer.token },
    );
    expect(first.status).toBe(200);
    await call("DELETE", `${path}/collaborators/${reviewer.login}`, {
      token: owner.token,
    });
    const last = await call(
      "POST",
      `${path}/deployments/${entry("staging").id}/approve`,
      { token: second.token },
    );
    expect(last.status).toBe(200);
    expect(await last.json()).not.toHaveProperty("run");
    expect(await started(head.oid)).toEqual([]);
  });

  it("never start once whoever started them can no longer write", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    const head = await DEPLOYING("removed starter");
    await push(writer, owner.login, name, "refs/heads/main", head);
    const deployment = await held(writer, owner.login, name);
    await call("DELETE", `${path}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    const approved = await call(
      "POST",
      `${path}/deployments/${deployment.id}/approve`,
      { token: reviewer.token },
    );
    expect(approved.status).toBe(409);
    const reason = `whoever started the run (${writer.login}) can no longer write to the repository`;
    expect(await approved.json()).toMatchObject({ reason });
    expect(await started(head.oid)).toEqual([]);
    expect((await deployments(owner, owner.login, name))[0]).toMatchObject({
      state: "error",
      error: reason,
    });
    expect(
      (await runs(owner.login, name)).find((entry) => entry.sha === head.oid),
    ).toMatchObject({ id: null, error: reason });
  });

  it("start without an admin's say once their starter is no longer an admin", async () => {
    const { owner, writer, reviewer, name, path } = await setUp({});
    const admin = await createUser();
    await call("PUT", `${path}/collaborators/${admin.login}`, {
      token: owner.token,
      body: { role: "admin" },
    });
    const head = await commitWith(
      JSON.stringify({
        inputs: { target: { options: ["staging", "production"] } },
        steps: [
          {
            name: "deploy",
            run: "make deploy",
            environment: "production",
            secrets: ["TOKEN"],
          },
        ],
      }),
      "admin inputs",
    );
    await push(writer, owner.login, name, "refs/heads/main", head);
    await call("PUT", `${path}/environments/production/secrets/TOKEN`, {
      token: owner.token,
      body: { value: "t" },
    });
    // The admin's run with inputs set by hand is held for approval.
    const asked = await call("POST", `${path}/ci/runs`, {
      token: admin.token,
      body: { ref: "main", inputs: { target: "production" } },
    });
    expect(asked.status).toBe(202);
    const deployment = (await deployments(owner, owner.login, name)).find(
      (entry) => entry.by === admin.login,
    )!;
    expect(deployment.state).toBe("waiting");
    // Demoted to writer before the approval: the inputs need an admin.
    await call("PUT", `${path}/collaborators/${admin.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const approved = await call(
      "POST",
      `${path}/deployments/${deployment.id}/approve`,
      { token: reviewer.token },
    );
    expect(approved.status).toBe(409);
    expect(((await approved.json()) as { reason: string }).reason).toMatch(
      /only an admin may set them/,
    );
    expect(
      (await started(head.oid)).filter((request) => request.by === admin.login),
    ).toEqual([]);
  });
});
