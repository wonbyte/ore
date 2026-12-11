// Pull mirrors: the admin API, a run started by hand, and the hourly cron
// (src/ci/pullmirror.ts). ore-ci is the fake in test/helpers/fake-ci.ts;
// the sealed tokens are opened here with the test key to check what the
// run receives, and the minted ore token is used to check it works.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { type CiStartRequest, isValidSecretName } from "../src/ci/contract";
import { PULL_MIRROR_TOKEN } from "../src/ci/mirror-command";
import {
  PULL_MIRROR_TOKEN_LABEL,
  pullMirrorMinute,
  runPullMirrors,
} from "../src/ci/pullmirror";
import { open, runSecretsContext } from "../src/ci/sealed";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  finishRuns,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const REMOTE = "https://github.com/example/upstream.git";
const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const logger = requestLogger("test");

async function startedFor(artifactsName: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((request) => request.artifactsName === artifactsName);
}

async function withCommit(): Promise<{
  owner: TestUser;
  name: string;
  sha: string;
}> {
  const owner = await createUser();
  const name = await createRepo(owner);
  const head = await simpleCommit("f", "1", "first");
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.commitOid }],
        head.objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (!text.includes("unpack ok")) throw new Error(`push failed: ${text}`);
  return { owner, name, sha: head.commitOid };
}

describe("the pull mirror API", () => {
  it("lets admins set, read and remove a pull mirror", async () => {
    const { owner, name } = await withCommit();
    const base = `/api/repos/${owner.login}/${name}/pull-mirror`;
    expect((await call("GET", base, { token: owner.token })).status).toBe(404);
    const set = await call("PUT", base, {
      token: owner.token,
      body: { url: REMOTE, issues: true },
    });
    expect(set.status).toBe(200);
    const body = (await (
      await call("GET", base, { token: owner.token })
    ).json()) as { minute: number };
    expect(body).toMatchObject({
      url: REMOTE,
      tokenSecret: null,
      issues: true,
      by: owner.login,
    });
    expect(body.minute).toBeGreaterThanOrEqual(0);
    expect(body.minute).toBeLessThan(60);
    expect((await call("DELETE", base, { token: owner.token })).status).toBe(
      204,
    );
    expect((await call("GET", base, { token: owner.token })).status).toBe(404);
    expect((await call("DELETE", base, { token: owner.token })).status).toBe(
      404,
    );
  });

  it("refuses writers, bad URLs, missing secrets and issues from elsewhere", async () => {
    const { owner, name } = await withCommit();
    const writer = await createUser();
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    const base = `/api/repos/${owner.login}/${name}/pull-mirror`;
    const put = async (token: string, body: unknown) =>
      (await call("PUT", base, { token, body })).status;
    expect(await put(writer.token, { url: REMOTE })).toBe(403);
    expect(await put(owner.token, { url: "http://example.com/x.git" })).toBe(
      422,
    );
    expect(
      await put(owner.token, { url: REMOTE, tokenSecret: "NOT_SET" }),
    ).toBe(422);
    expect(
      await put(owner.token, { url: REMOTE, tokenSecret: PULL_MIRROR_TOKEN }),
    ).toBe(422);
    expect(
      await put(owner.token, {
        url: "https://gitlab.com/example/upstream.git",
        issues: true,
      }),
    ).toBe(422);
  });

  it("keeps the secret it reads with from being deleted", async () => {
    const { owner, name } = await withCommit();
    const secret = `/api/repos/${owner.login}/${name}/ci/secrets/UPSTREAM_TOKEN`;
    await call("PUT", secret, { token: owner.token, body: { value: "ghp_x" } });
    await call("PUT", `/api/repos/${owner.login}/${name}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE, tokenSecret: "UPSTREAM_TOKEN" },
    });
    expect((await call("DELETE", secret, { token: owner.token })).status).toBe(
      409,
    );
  });
});

describe("pull mirror runs", () => {
  it("run by hand with a token for ore and the remote's token, sealed", async () => {
    const { owner, name, sha } = await withCommit();
    const artifactsName = artifactsRepoName(owner.login, name);
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/ci/secrets/UPSTREAM_TOKEN`,
      { token: owner.token, body: { value: "ghp_upstream" } },
    );
    await call("PUT", `/api/repos/${owner.login}/${name}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE, tokenSecret: "UPSTREAM_TOKEN" },
    });
    const sync = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/pull-mirror/sync`,
      { token: owner.token },
    );
    expect(sync.status).toBe(202);

    const [request] = await startedFor(artifactsName);
    expect(request).toMatchObject({
      sha,
      ref: "refs/heads/main",
      by: owner.login,
    });
    expect(request?.key).toMatch(/^pull-mirror:/);
    const [step] = request?.steps ?? [];
    expect(step).toMatchObject({
      name: "pull-mirror",
      secrets: ["PULL_MIRROR_TOKEN", "UPSTREAM_TOKEN"],
    });
    // ore-ci refuses a start whose step secrets break its naming rule.
    expect((step?.secrets ?? []).every(isValidSecretName)).toBe(true);
    expect(step?.sourceControl).toBeUndefined();
    expect(step?.run).toContain(`clone --quiet --mirror '${REMOTE}'`);
    expect(step?.run).toContain(
      `push --porcelain '${env.PUBLIC_URL}/${owner.login}/${name}.git'`,
    );
    expect(JSON.stringify(request)).not.toContain("ghp_upstream");
    const opened = JSON.parse(
      await open(
        env.CI_SECRETS_KEY,
        "run",
        request?.secrets as { iv: string; data: string },
        runSecretsContext(artifactsName, sha, "refs/heads/main"),
      ),
    ) as Record<string, string>;
    expect(opened.UPSTREAM_TOKEN).toBe("ghp_upstream");
    // The minted token is the admin's, and works.
    const whoami = await call("GET", "/api/user", {
      token: opened[PULL_MIRROR_TOKEN] ?? "",
    });
    expect(whoami.status).toBe(200);
    expect(await whoami.json()).toMatchObject({
      user: { login: owner.login },
      token: { scope: "admin" },
    });

    const runs = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
        token: owner.token,
      })
    ).json()) as { runs: { trigger: string }[] };
    expect(runs.runs[0]).toMatchObject({ trigger: "pull-mirror" });
  });

  it("run each hour at the repository's minute, removing expired run tokens", async () => {
    const { owner, name } = await withCommit();
    const artifactsName = artifactsRepoName(owner.login, name);
    await call("PUT", `/api/repos/${owner.login}/${name}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    const repo = await catalog.getRepo(owner.login, name);
    const minute = pullMirrorMinute(repo?.generation ?? "");
    const at = (hour: number, extra = 0) =>
      new Date(Date.UTC(2026, 11, 8, hour, (minute + extra) % 60, 20));

    await runPullMirrors(env, catalog, logger, at(3, 1));
    expect(await startedFor(artifactsName)).toHaveLength(0);
    await runPullMirrors(env, catalog, logger, at(3));
    // It ends before the next hour, leaving a place in the owner's share free.
    await finishRuns(owner.token, `${owner.login}/${name}`);
    await runPullMirrors(env, catalog, logger, at(5));
    const keys = (await startedFor(artifactsName)).map((r) => r.key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);

    // The first run's token expired by the second run (both in 2026, two
    // hours apart) and was removed; only the newest is left.
    const tokens = (await catalog.listPats(owner.login)).filter(
      (pat) => pat.label === PULL_MIRROR_TOKEN_LABEL,
    );
    expect(tokens).toHaveLength(1);
  });

  it("run by hand as the admin who asks, not the one who set it", async () => {
    const { owner, name } = await withCommit();
    const admin = await createUser();
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${admin.login}`,
      { token: owner.token, body: { role: "admin" } },
    );
    await call("PUT", `/api/repos/${owner.login}/${name}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    const sync = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/pull-mirror/sync`,
      { token: admin.token },
    );
    expect(sync.status).toBe(202);
    const [request] = await startedFor(artifactsRepoName(owner.login, name));
    expect(request?.by).toBe(admin.login);
    const minted = (login: string) =>
      catalog
        .listPats(login)
        .then((pats) =>
          pats.filter((pat) => pat.label === PULL_MIRROR_TOKEN_LABEL),
        );
    expect(await minted(owner.login)).toHaveLength(0);
    expect(await minted(admin.login)).toHaveLength(1);
  });

  it("stop once the admin who set it is removed", async () => {
    const { owner, name } = await withCommit();
    const admin = await createUser();
    const base = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${base}/collaborators/${admin.login}`, {
      token: owner.token,
      body: { role: "admin" },
    });
    await call("PUT", `${base}/ci/secrets/UPSTREAM_TOKEN`, {
      token: owner.token,
      body: { value: "ghp_upstream" },
    });
    await call("PUT", `${base}/pull-mirror`, {
      token: admin.token,
      body: { url: REMOTE, tokenSecret: "UPSTREAM_TOKEN" },
    });
    await call("DELETE", `${base}/collaborators/${admin.login}`, {
      token: owner.token,
    });
    const repo = await catalog.getRepo(owner.login, name);
    const minute = pullMirrorMinute(repo?.generation ?? "");
    await runPullMirrors(
      env,
      catalog,
      logger,
      new Date(Date.UTC(2026, 11, 8, 6, minute, 0)),
    );
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);
    const { runs } = (await (
      await call("GET", `${base}/ci/runs`, { token: owner.token })
    ).json()) as { runs: { trigger: string; error?: string }[] };
    expect(runs[0]?.trigger).toBe("pull-mirror");
    expect(runs[0]?.error).toMatch(/no longer an admin/);
    expect(await catalog.listPats(admin.login)).toHaveLength(1);
  });

  it("stop, and their tokens with them, once the setter revokes all tokens", async () => {
    const { owner, name } = await withCommit();
    const artifactsName = artifactsRepoName(owner.login, name);
    const base = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${base}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    await call("POST", `${base}/pull-mirror/sync`, { token: owner.token });
    const [request] = await startedFor(artifactsName);
    const opened = JSON.parse(
      await open(
        env.CI_SECRETS_KEY,
        "run",
        request?.secrets as { iv: string; data: string },
        runSecretsContext(
          artifactsName,
          request?.sha ?? "",
          request?.ref ?? "",
        ),
      ),
    ) as Record<string, string>;
    const runToken = opened[PULL_MIRROR_TOKEN] ?? "";

    await catalog.revokeAllPats(owner.login);
    // The run's token goes with the token that set the mirror.
    expect((await call("GET", "/api/user", { token: runToken })).status).toBe(
      401,
    );
    const repo = await catalog.getRepo(owner.login, name);
    const minute = pullMirrorMinute(repo?.generation ?? "");
    await runPullMirrors(
      env,
      catalog,
      logger,
      new Date(Date.UTC(2026, 11, 8, 7, minute, 0)),
    );
    expect(await startedFor(artifactsName)).toHaveLength(1);
  });

  it("count against their owner's share of ore-ci's pool", async () => {
    const { owner, name } = await withCommit();
    const base = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${base}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    for (let index = 0; index < MAX_ACTIVE_CI_RUNS_PER_OWNER; index++) {
      const response = await env.CI.fetch("http://ci/runs", {
        method: "POST",
        body: JSON.stringify({
          artifactsName: artifactsRepoName(owner.login, `${name}-other`),
          owner: owner.login,
          name: `${name}-other`,
          sha: index.toString(16).padStart(40, "0"),
          ref: "refs/heads/other",
          by: owner.login,
          steps: [{ name: "test", run: "true", timeoutMinutes: 1 }],
        }),
      });
      const { id } = (await response.json()) as { id: string };
      await catalog.updateCiActive(owner.login, Date.now(), {
        added: { id, at: Date.now() },
      });
    }
    const sync = await call("POST", `${base}/pull-mirror/sync`, {
      token: owner.token,
    });
    // It waits in the owner's CI queue.
    expect(sync.status).toBe(202);
    expect(await sync.json()).toEqual({
      queued: expect.stringMatching(/^q-[0-9a-f]{32}$/),
    });
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);
    // No token is minted for it until it starts.
    expect(
      (await catalog.listPats(owner.login)).filter(
        (pat) => pat.label === PULL_MIRROR_TOKEN_LABEL,
      ),
    ).toHaveLength(0);
  });

  it("are not re-run, which would replay their tokens", async () => {
    const { owner, name } = await withCommit();
    const base = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${base}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    const { id } = (await (
      await call("POST", `${base}/pull-mirror/sync`, { token: owner.token })
    ).json()) as { id: string };
    const { runs } = (await (
      await call("GET", `${base}/ci/runs`, { token: owner.token })
    ).json()) as { runs: { id: string; sealed?: boolean }[] };
    expect(runs.find((run) => run.id === id)?.sealed).toBe(true);
    expect(
      (
        await call("POST", `${base}/ci/runs/${id}/rerun`, {
          token: owner.token,
        })
      ).status,
    ).toBe(422);
  });

  it("drop the mirror of a repository that is gone", async () => {
    const { owner, name } = await withCommit();
    await call("PUT", `/api/repos/${owner.login}/${name}/pull-mirror`, {
      token: owner.token,
      body: { url: REMOTE },
    });
    const repo = await catalog.getRepo(owner.login, name);
    const generation = repo?.generation ?? "";
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
        })
      ).status,
    ).toBeLessThan(300);
    const minute = pullMirrorMinute(generation);
    await runPullMirrors(
      env,
      catalog,
      logger,
      new Date(Date.UTC(2026, 11, 8, 4, minute, 0)),
    );
    expect(
      (await catalog.listPullMirrors()).some(
        (entry) => entry.generation === generation,
      ),
    ).toBe(false);
  });
});
