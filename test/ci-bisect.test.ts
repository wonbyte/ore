// CI bisect: the first commit on a branch's first-parent line whose run
// fails, found by running CI at the middle commit and halving.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CiStartRequest } from "../src/ci/contract";
import {
  basic,
  call,
  createRepo,
  createUser,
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

// Tests, and a deploy that holds a secret and runs only on main: the
// queue's runs leave the deploy out.
const PIPELINE = JSON.stringify({
  steps: [
    { name: "test", run: "npm test", cache: ["shared.txt"] },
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
  return made.oid;
}

interface Bisect {
  id: string;
  state: string;
  culprit?: string;
  reason?: string;
  probe?: { sha: string; run: string | null };
  tried: { sha: string; passed: boolean }[];
  remaining?: number;
}

// main: c0 .. c5, one push. Returns the commits oldest first.
async function chain(owner: TestUser, repo: string, length = 6) {
  const commits: string[] = [];
  const objects: GitObject[] = [];
  let parent: string | undefined;
  for (let i = 0; i < length; i++) {
    const made = await commitFiles(
      { "n.txt": `${i}\n` },
      `c${i}`,
      parent,
      true,
    );
    objects.push(...made.objects);
    commits.push(made.oid);
    parent = made.oid;
  }
  await push(owner, repo, "refs/heads/main", {
    oid: parent as string,
    objects,
  });
  return commits;
}

async function list(repo: string, user: TestUser): Promise<Bisect[]> {
  const response = await call("GET", `/api/repos/${repo}/ci/bisects`, {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { bisects: Bisect[] }).bisects;
}

async function settle(id: string, status: "passed" | "failed" | "cancelled") {
  await env.CI.fetch(`http://ci/__test/runs/${id}`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

describe("CI bisect", () => {
  it("finds the first commit whose run fails", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const commits = await chain(owner, repo);
    const broken = commits.indexOf(commits[3] as string);
    const begun = await call("POST", `/api/repos/${repo}/ci/bisects`, {
      token: owner.token,
      body: { good: commits[0] },
    });
    expect(begun.status).toBe(201);
    let bisect = ((await begun.json()) as { bisect: Bisect }).bisect;
    expect(bisect).toMatchObject({ state: "running", remaining: 5 });
    // One at a time.
    expect(
      (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: owner.token,
          body: { good: commits[1] },
        })
      ).status,
    ).toBe(409);
    // The bad commit runs first.
    expect(bisect.probe?.sha).toBe(commits[5]);
    for (let rounds = 0; bisect.state === "running" && rounds < 6; rounds++) {
      const probe = bisect.probe!;
      const request = (await started()).find(
        (each) => each.sha === probe.sha && each.key === undefined,
      );
      // The branch's steps, less those holding credentials.
      expect(request?.steps.map((step) => step.name)).toEqual(["test"]);
      await settle(
        probe.run as string,
        commits.indexOf(probe.sha) >= broken ? "failed" : "passed",
      );
      [bisect] = (await list(repo, owner)) as [Bisect];
    }
    expect(bisect.state).toBe("found");
    expect(bisect.culprit).toBe(commits[3]);
    expect(bisect.tried.length).toBeLessThanOrEqual(4);
    // A bisect's runs are not the branch's status.
    const runs = (await (
      await call("GET", `/api/repos/${repo}/ci/runs`, { token: owner.token })
    ).json()) as { runs: { trigger: string }[] };
    expect(runs.runs.some((run) => run.trigger === "bisect")).toBe(true);
  });

  it("stops on a cancelled run, and when asked", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const commits = await chain(owner, repo, 4);
    expect(
      (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: reader.token,
          body: { good: commits[0] },
        })
      ).status,
    ).toBe(403);
    const first = (
      (await (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: owner.token,
          body: { good: commits[0] },
        })
      ).json()) as { bisect: Bisect }
    ).bisect;
    await settle(first.probe!.run as string, "cancelled");
    const [after] = await list(repo, reader);
    expect(after?.state).toBe("stopped");
    expect(after?.reason).toContain("cancelled");

    const second = (
      (await (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: owner.token,
          body: { good: commits[0], bad: commits[2] },
        })
      ).json()) as { bisect: Bisect }
    ).bisect;
    const stop = await call(
      "POST",
      `/api/repos/${repo}/ci/bisects/${second.id}/stop`,
      { token: owner.token },
    );
    expect(((await stop.json()) as { bisect: Bisect }).bisect.state).toBe(
      "stopped",
    );
  });

  it("stops once the writer who started it can no longer write", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const commits = await chain(owner, repo, 6);
    const begun = (
      (await (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: writer.token,
          body: { good: commits[0] },
        })
      ).json()) as { bisect: Bisect }
    ).bisect;
    expect(begun.state).toBe("running");
    await call("DELETE", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    const before = (await started()).length;
    await settle(begun.probe!.run as string, "failed");
    const [after] = await list(repo, owner);
    expect(after?.state).toBe("stopped");
    expect(after?.reason).toBe(
      `the writer who started it (${writer.login}) can no longer write to the repository`,
    );
    expect((await started()).length).toBe(before);
  });

  it("stops when the bad commit passes", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const commits = await chain(owner, repo, 2);
    // One commit between them still runs the bad one before naming it.
    const bisect = (
      (await (
        await call("POST", `/api/repos/${repo}/ci/bisects`, {
          token: owner.token,
          body: { good: commits[0] },
        })
      ).json()) as { bisect: Bisect }
    ).bisect;
    expect(bisect).toMatchObject({ state: "running" });
    expect(bisect.probe?.sha).toBe(commits[1]);
    await settle(bisect.probe!.run as string, "passed");
    const [after] = await list(repo, owner);
    expect(after?.state).toBe("stopped");
    expect(after?.reason).toContain("nothing to find");
  });

  it("refuses commits off the branch's first-parent line", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const commits = await chain(owner, repo, 3);
    for (const body of [
      { good: commits[2] },
      { good: commits[2], bad: commits[0] },
      { good: "not-a-commit" },
      { good: commits[0], branch: "nope" },
    ])
      expect(
        (
          await call("POST", `/api/repos/${repo}/ci/bisects`, {
            token: owner.token,
            body,
          })
        ).status,
      ).toBe(422);
  });
});
