// Mirroring pushes to another remote: the admin API, and the mirror run
// ore asks ore-ci for after each batch of pushes. ore-ci is the fake in
// test/helpers/fake-ci.ts; the sealed token is opened here with the test
// key to check it reaches the run.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import type { CiStartRequest } from "../src/ci/contract";
import { open, runSecretsContext } from "../src/ci/sealed";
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
  simpleCommit,
  tree,
  type GitObject,
} from "./helpers/git-objects";
import { pushBody, ZERO, type PushCommand } from "./helpers/push";

const MIRROR = "https://github.com/example/mirror.git";
const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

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

async function startedFor(artifactsName: string): Promise<CiStartRequest[]> {
  const all = (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
  return all.filter((request) => request.artifactsName === artifactsName);
}

async function withMirror(): Promise<{ owner: TestUser; name: string }> {
  const owner = await createUser();
  const name = await createRepo(owner);
  await call(
    "PUT",
    `/api/repos/${owner.login}/${name}/ci/secrets/GITHUB_MIRROR_TOKEN`,
    {
      token: owner.token,
      body: { value: "ghp_mirror_token" },
    },
  );
  const set = await call("PUT", `/api/repos/${owner.login}/${name}/mirror`, {
    token: owner.token,
    body: { url: MIRROR, tokenSecret: "GITHUB_MIRROR_TOKEN" },
  });
  expect(set.status).toBe(200);
  return { owner, name };
}

describe("the mirror API", () => {
  it("lets admins set, read and remove a mirror", async () => {
    const { owner, name } = await withMirror();
    const base = `/api/repos/${owner.login}/${name}/mirror`;
    expect(
      await (await call("GET", base, { token: owner.token })).json(),
    ).toMatchObject({
      url: MIRROR,
      tokenSecret: "GITHUB_MIRROR_TOKEN",
      updatedBy: owner.login,
    });
    expect((await call("DELETE", base, { token: owner.token })).status).toBe(
      204,
    );
    expect((await call("GET", base, { token: owner.token })).status).toBe(404);
    expect((await call("DELETE", base, { token: owner.token })).status).toBe(
      404,
    );
  });

  it("refuses writers, bad URLs and a token secret that is not set", async () => {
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
    const base = `/api/repos/${owner.login}/${name}/mirror`;
    expect(
      (
        await call("PUT", base, {
          token: writer.token,
          body: { url: MIRROR, tokenSecret: "T" },
        })
      ).status,
    ).toBe(403);
    for (const url of [
      "http://github.com/x.git",
      "https://u:p@github.com/x.git",
      "https://github.com/x.git?q=1",
    ]) {
      expect(
        (
          await call("PUT", base, {
            token: owner.token,
            body: { url, tokenSecret: "T" },
          })
        ).status,
      ).toBe(422);
    }
    const missing = await call("PUT", base, {
      token: owner.token,
      body: { url: MIRROR, tokenSecret: "NOT_SET" },
    });
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      reason: "set the secret NOT_SET before the mirror that uses it",
    });
  });
});

describe("mirror runs", () => {
  it("copies each push, with the token sealed for the run", async () => {
    const { owner, name } = await withMirror();
    const artifactsName = artifactsRepoName(owner.login, name);
    const head = await simpleCommit("f", "1", "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.commitOid }],
      head.objects,
    );
    await deliver(owner.login, name);
    const [request] = await waitFor(async () => {
      const found = await startedFor(artifactsName);
      return found.length > 0 ? found : undefined;
    });
    expect(request).toMatchObject({
      sha: head.commitOid,
      ref: "refs/heads/main",
      by: owner.login,
    });
    expect(request?.key).toMatch(/^mirror:[A-Za-z0-9._:-]+$/);
    const [step] = request?.steps ?? [];
    expect(step).toMatchObject({
      name: "mirror",
      secrets: ["GITHUB_MIRROR_TOKEN"],
      sourceControl: true,
    });
    expect(step?.run).toContain(`push --porcelain '${MIRROR}'`);
    // Never forced: commits made on the mirror are not overwritten.
    expect(step?.run).not.toContain("'+refs/");
    expect(step?.run).not.toMatch(/--force(?!-with-lease)/);
    expect(JSON.stringify(request)).not.toContain("ghp_mirror_token");
    const opened = await open(
      env.CI_SECRETS_KEY,
      "run",
      request?.secrets as { iv: string; data: string },
      runSecretsContext(artifactsName, head.commitOid, "refs/heads/main"),
    );
    expect(JSON.parse(opened)).toEqual({
      GITHUB_MIRROR_TOKEN: "ghp_mirror_token",
    });

    const runs = await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
          token: owner.token,
        })
      ).json()) as { runs: { trigger: string }[] };
      return body.runs.length > 0 ? body.runs : undefined;
    });
    expect(runs[0]).toMatchObject({ trigger: "mirror" });
  });

  it("deletes on the mirror what a push deleted", async () => {
    const { owner, name } = await withMirror();
    const artifactsName = artifactsRepoName(owner.login, name);
    const head = await simpleCommit("f", "1", "first");
    await push(
      owner,
      owner.login,
      name,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: head.commitOid },
        { ref: "refs/heads/topic", oldOid: ZERO, newOid: head.commitOid },
      ],
      head.objects,
    );
    await deliver(owner.login, name);
    await waitFor(async () =>
      (await startedFor(artifactsName)).length >= 1 ? true : undefined,
    );
    // It ends, so the next has a place in the owner's share of CI.
    await finishRuns(owner.token, `${owner.login}/${name}`);
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: head.commitOid, newOid: ZERO }],
      [],
    );
    await deliver(owner.login, name);
    const requests = await waitFor(async () => {
      const found = await startedFor(artifactsName);
      return found.length >= 2 ? found : undefined;
    });
    const deleteRun = requests[1];
    // A delete-only push starts from the default branch's tip.
    expect(deleteRun).toMatchObject({
      sha: head.commitOid,
      ref: "refs/heads/main",
    });
    expect(deleteRun?.steps[0]?.run).toContain(`':refs/heads/topic'`);
    // Deleted there only while it is where ore had it.
    expect(deleteRun?.steps[0]?.run).toContain(
      `'--force-with-lease=refs/heads/topic:${head.commitOid}'`,
    );
    expect(deleteRun?.key).not.toBe(requests[0]?.key);
  });

  it("starts nothing without a mirror", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const head = await simpleCommit("f", "1", "first");
    await push(
      owner,
      owner.login,
      name,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.commitOid }],
      head.objects,
    );
    await deliver(owner.login, name);
    await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/pushes`, {
          token: owner.token,
        })
      ).json()) as { pushes: unknown[] };
      return body.pushes.length > 0 ? true : undefined;
    });
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);
  });
});

interface RunView {
  id: string | null;
  trigger: string;
  status: string;
  sealed?: boolean;
  error?: string;
}

async function runsOf(
  user: TestUser,
  owner: string,
  name: string,
  count: number,
): Promise<RunView[]> {
  return waitFor(async () => {
    const body = (await (
      await call("GET", `/api/repos/${owner}/${name}/ci/runs`, {
        token: user.token,
      })
    ).json()) as { runs: RunView[] };
    return body.runs.length >= count ? body.runs : undefined;
  });
}

// A repository whose mirror a second admin set, and a writer who pushes.
async function mirrorSetByAdmin() {
  const owner = await createUser();
  const admin = await createUser();
  const writer = await createUser();
  const name = await createRepo(owner);
  for (const [user, role] of [
    [admin, "admin"],
    [writer, "write"],
  ] as const)
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${user.login}`,
      { token: owner.token, body: { role } },
    );
  await call(
    "PUT",
    `/api/repos/${owner.login}/${name}/ci/secrets/GITHUB_MIRROR_TOKEN`,
    { token: admin.token, body: { value: "ghp_mirror_token" } },
  );
  const set = await call("PUT", `/api/repos/${owner.login}/${name}/mirror`, {
    token: admin.token,
    body: { url: MIRROR, tokenSecret: "GITHUB_MIRROR_TOKEN" },
  });
  expect(set.status).toBe(200);
  return { owner, admin, writer, name };
}

async function pushOne(user: TestUser, owner: string, name: string) {
  const head = await simpleCommit("f", "1", "first");
  await push(
    user,
    owner,
    name,
    [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.commitOid }],
    head.objects,
  );
  await deliver(owner, name);
}

describe("a mirror's setter", () => {
  it("must still be an admin of the repository for it to copy", async () => {
    const { owner, admin, writer, name } = await mirrorSetByAdmin();
    await call(
      "DELETE",
      `/api/repos/${owner.login}/${name}/collaborators/${admin.login}`,
      { token: owner.token },
    );
    await pushOne(writer, owner.login, name);
    const [run] = await runsOf(owner, owner.login, name, 1);
    expect(run).toMatchObject({ trigger: "mirror", id: null });
    expect(run?.error).toMatch(/no longer an admin/);
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);

    // Set again by a current admin, it copies again, for them.
    await call("PUT", `/api/repos/${owner.login}/${name}/mirror`, {
      token: owner.token,
      body: { url: MIRROR, tokenSecret: "GITHUB_MIRROR_TOKEN" },
    });
    const next = await simpleCommit("f", "2", "second");
    await push(
      writer,
      owner.login,
      name,
      [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: next.commitOid }],
      next.objects,
    );
    await deliver(owner.login, name);
    const runs = await runsOf(owner, owner.login, name, 2);
    expect(runs[0]).toMatchObject({ trigger: "mirror", sealed: true });
    expect(runs[0]?.id).not.toBeNull();
  });

  it("must not have revoked their tokens since setting it", async () => {
    const { owner, admin, writer, name } = await mirrorSetByAdmin();
    await catalog.revokeAllPats(admin.login);
    await pushOne(writer, owner.login, name);
    const [run] = await runsOf(owner, owner.login, name, 1);
    expect(run).toMatchObject({ trigger: "mirror", id: null });
    expect(run?.error).toMatch(/revoked their tokens/);
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);
  });
});

describe("a mirror run", () => {
  it("is not re-run, which would replay its remote and token", async () => {
    const { owner, name } = await withMirror();
    await pushOne(owner, owner.login, name);
    const [run] = await runsOf(owner, owner.login, name, 1);
    expect(run).toMatchObject({ trigger: "mirror", sealed: true });
    const rerun = await call(
      "POST",
      `/api/repos/${owner.login}/${name}/ci/runs/${run?.id}/rerun`,
      { token: owner.token },
    );
    expect(rerun.status).toBe(422);
    expect(await startedFor(artifactsRepoName(owner.login, name))).toHaveLength(
      1,
    );
  });

  it("counts against its owner's share of ore-ci's pool", async () => {
    const { owner, name } = await withMirror();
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
    await pushOne(owner, owner.login, name);
    const [run] = await runsOf(owner, owner.login, name, 1);
    // It waits in the owner's CI queue rather than failing.
    expect(run).toMatchObject({
      trigger: "mirror",
      id: null,
      status: "queued",
    });
    expect(run?.error).toBeUndefined();
    expect(await startedFor(artifactsRepoName(owner.login, name))).toEqual([]);
  });
});

describe("runs for one batch of pushes", () => {
  it("start one per ref, so a branch and a tag on one commit both run", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const pipeline = JSON.stringify({
      on: { branches: ["*"], tags: ["*"] },
      steps: [{ name: "test", run: "true" }],
    });
    const file = await blob(pipeline);
    const dir = await tree([
      { mode: "100644", name: "ci.json", oid: file.oid },
    ]);
    const root = await tree([{ mode: "40000", name: ".ore", oid: dir.oid }]);
    const head = await commit({ tree: root.oid, message: "both" });
    await push(
      owner,
      owner.login,
      name,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid },
        { ref: "refs/tags/v1", oldOid: ZERO, newOid: head.oid },
      ],
      [file, dir, root, head],
    );
    await deliver(owner.login, name);
    const runs = await waitFor(async () => {
      const body = (await (
        await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
          token: owner.token,
        })
      ).json()) as { runs: { ref: string; id: string }[] };
      return body.runs.length >= 2 ? body.runs : undefined;
    });
    expect(runs.map((run) => run.ref).sort()).toEqual([
      "refs/heads/main",
      "refs/tags/v1",
    ]);
  });
});
