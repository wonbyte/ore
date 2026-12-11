// Releases from tags: a passed tag run's release steps attach their
// outputs to the tag's release, made when the tag has none.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { reportRunFinished } from "../src/ci/callback";
import { parseCiConfig, releaseSteps } from "../src/ci/config";
import { releaseFileName } from "../src/ci/release";
import { requestLogger } from "../src/log";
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

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

const PIPELINE = JSON.stringify({
  on: { branches: ["main"], tags: ["*"] },
  steps: [
    { name: "test", run: "npm test" },
    {
      name: "build",
      run: "npm run build",
      outputs: ["dist"],
      release: true,
      on: { tags: ["*"] },
    },
  ],
});

async function commitWith(
  message: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const file = await blob(PIPELINE);
  const dir = await tree([{ mode: "100644", name: "ci.json", oid: file.oid }]);
  const readme = await blob(`readme ${message}\n`);
  const root = await tree([
    { mode: "40000", name: ".ore", oid: dir.oid },
    { mode: "100644", name: "README", oid: readme.oid },
  ]);
  const head = await commit({
    tree: root.oid,
    message,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  return { oid: head.oid, objects: [file, dir, readme, root, head] };
}

async function push(
  user: TestUser,
  repo: string,
  commands: PushCommand[],
  objects: GitObject[],
): Promise<void> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(commands, objects, "report-status"),
  });
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
}

interface Release {
  id: string;
  tag: string;
  body: string;
  prerelease: boolean;
  assets: { name: string; run?: string; size: number }[];
}

async function releases(user: TestUser, repo: string): Promise<Release[]> {
  const response = await call("GET", `/api/repos/${repo}/releases`, {
    token: user.token,
  });
  expect(response.status).toBe(200);
  const list = ((await response.json()) as { releases: { id: string }[] })
    .releases;
  return Promise.all(
    list.map(
      async (entry) =>
        (await (
          await call("GET", `/api/repos/${repo}/releases/${entry.id}`, {
            token: user.token,
          })
        ).json()) as Release,
    ),
  );
}

describe("releases from tags", () => {
  it("names files a download can fetch, one per step", () => {
    expect(releaseFileName("ore", "build", 'v1"beta/x')).toBe(
      "ore-build-v1-beta-x.tar.gz",
    );
    const long = "v".repeat(200);
    const linux = releaseFileName("ore", "linux", long);
    expect(linux.length).toBeLessThanOrEqual(128);
    expect(linux).not.toBe(releaseFileName("ore", "mac", long));
  });

  it("parses release steps", () => {
    const ok = parseCiConfig(PIPELINE);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(releaseSteps(ok.config, "refs/tags/v1")).toEqual(["build"]);
    expect(releaseSteps(ok.config, "refs/heads/main")).toEqual([]);
    const refused = (step: object, on?: object) =>
      parseCiConfig(
        JSON.stringify({
          ...(on !== undefined ? { on } : {}),
          steps: [{ name: "b", run: "x", ...step }],
        }),
      );
    expect(refused({ release: true }, { tags: ["*"] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('needs "outputs"'),
    });
    expect(
      refused({ release: "yes", outputs: ["d"] }, { tags: ["*"] }),
    ).toMatchObject({ ok: false });
    // No tag pattern anywhere: the step would never release.
    expect(refused({ release: true, outputs: ["d"] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("only for tags"),
    });
    expect(
      refused(
        { release: true, outputs: ["d"], matrix: { node: ["20", "22"] } },
        { tags: ["*"] },
      ),
    ).toMatchObject({ ok: false });
    // A tag pattern on the pipeline is enough.
    expect(
      refused({ release: true, outputs: ["d"] }, { tags: ["*"] }),
    ).toMatchObject({ ok: true });
  });

  it("attaches a passed tag run's outputs to a new release", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const first = await commitWith("first change [x]");
    const second = await commitWith("second change", first.oid);
    await push(
      owner,
      repo,
      [
        { ref: "refs/heads/main", oldOid: ZERO, newOid: second.oid },
        { ref: "refs/tags/v1.0.0-rc.1", oldOid: ZERO, newOid: second.oid },
      ],
      [...first.objects, ...second.objects],
    );
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    const record = (await catalog.getRepo(owner.login, name))!;
    // main's run goes first; the tag's waits in the owner's CI queue
    // until it ends.
    const mainRun = await waitFor(async () =>
      (await catalog.listCiRuns(record)).find(
        (run) => run.ref === "refs/heads/main" && run.id !== null,
      ),
    );
    await env.CI.fetch(`http://ci/__test/runs/${mainRun.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "passed" }),
    });
    await reportRunFinished(env, catalog, requestLogger("test"), {
      id: mainRun.id!,
      artifactsName: record.artifactsName,
      owner: owner.login,
      name,
      sha: second.oid,
      status: "passed",
    });
    const tagRun = await waitFor(async () =>
      (await catalog.listCiRuns(record)).find(
        (run) => run.ref === "refs/tags/v1.0.0-rc.1" && run.id !== null,
      ),
    );
    const id = tagRun.id as string;
    await env.CI.fetch(`http://ci/__test/runs/${id}`, {
      method: "POST",
      body: JSON.stringify({
        status: "passed",
        outputs: { build: "tarball bytes" },
      }),
    });
    const finished = {
      id,
      artifactsName: record.artifactsName,
      owner: owner.login,
      name,
      sha: second.oid,
      status: "passed" as const,
    };
    expect(
      await reportRunFinished(env, catalog, requestLogger("test"), finished),
    ).toBe(true);
    const [release] = await releases(owner, repo);
    expect(release).toMatchObject({
      tag: "v1.0.0-rc.1",
      prerelease: true,
      assets: [{ name: `${name}-build-v1.0.0-rc.1.tar.gz`, run: id, size: 13 }],
    });
    // The notes list the commits, as text.
    expect(release!.body).toContain("second change");
    expect(release!.body).toContain("first change \\[x\\]");
    const download = await call(
      "GET",
      `/api/repos/${repo}/releases/${release!.id}/assets/${name}-build-v1.0.0-rc.1.tar.gz`,
      { token: owner.token },
    );
    expect(await download.text()).toBe("tarball bytes");

    // A repeated callback, or asking again, attaches nothing twice.
    await reportRunFinished(env, catalog, requestLogger("test"), finished);
    const again = await call(
      "POST",
      `/api/repos/${repo}/ci/runs/${id}/release`,
      { token: owner.token },
    );
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ created: false });
    const after = await releases(owner, repo);
    expect(after).toHaveLength(1);
    expect(after[0]!.assets).toHaveLength(1);

    // A second tag on the same commit reuses the passed run and is
    // released at once: no callback comes for it.
    await push(
      owner,
      repo,
      [{ ref: "refs/tags/v1.0.0", oldOid: ZERO, newOid: second.oid }],
      [],
    );
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    // The release is written before its asset is attached: wait for both.
    const final = await waitFor(async () =>
      (await releases(owner, repo)).find(
        (each) => each.tag === "v1.0.0" && each.assets.length > 0,
      ),
    );
    expect(final).toMatchObject({
      prerelease: false,
      assets: [{ name: `${name}-build-v1.0.0.tar.gz`, run: id }],
    });
    // Nothing between the two tags: no commit is listed.
    expect(final.body).not.toContain("second change");

    // A branch's run makes no release.
    const branchRun = (await catalog.listCiRuns(record)).find(
      (run) => run.ref === "refs/heads/main" && run.id !== null,
    );
    if (branchRun?.id) {
      const refused = await call(
        "POST",
        `/api/repos/${repo}/ci/runs/${branchRun.id}/release`,
        { token: owner.token },
      );
      expect(refused.status).toBe(422);
    }
  });
});
