// Merge previews: a writer asks for CI on the merge of a pull request's
// head into its base as both stand, run as the base branch without the
// steps that hold credentials, and the pull request shows the result.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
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

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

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

interface Preview {
  stale: boolean;
  by: string;
  commit?: string;
  conflicts?: string[];
  error?: string;
  ci?: { id: string | null; status: string };
}

async function fixture() {
  const [owner, author, reader] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(owner);
  const repo = `${owner.login}/${name}`;
  for (const [user, role] of [
    [author, "write"],
    [reader, "read"],
  ] as const)
    await call("PUT", `/api/repos/${repo}/collaborators/${user.login}`, {
      token: owner.token,
      body: { role },
    });
  const files = { "shared.txt": "one\n" };
  const main = await push(
    owner,
    repo,
    "refs/heads/main",
    await commitFiles(files, "base", undefined, true),
  );
  return { owner, author, reader, name, repo, main, files };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function open(
  f: Fixture,
  branch: string,
  files: Record<string, string>,
): Promise<number> {
  await push(
    f.author,
    f.repo,
    `refs/heads/${branch}`,
    await commitFiles({ ...f.files, ...files }, branch, f.main, true),
  );
  const opened = await call("POST", `/api/repos/${f.repo}/pulls`, {
    token: f.author.token,
    body: { title: branch, head: branch, base: "main" },
  });
  expect(opened.status).toBe(201);
  return ((await opened.json()) as { number: number }).number;
}

async function ask(f: Fixture, number: number, user: TestUser = f.author) {
  return call("POST", `/api/repos/${f.repo}/pulls/${number}/preview`, {
    token: user.token,
  });
}

async function previewOf(
  f: Fixture,
  number: number,
): Promise<Preview | undefined> {
  const response = await call("GET", `/api/repos/${f.repo}/pulls/${number}`, {
    token: f.reader.token,
  });
  return ((await response.json()) as { preview?: Preview }).preview;
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

describe("merge previews", () => {
  it("test the merge as the base branch would, without credentials", async () => {
    const f = await fixture();
    const number = await open(f, "topic", { "new.txt": "new\n" });
    expect(await previewOf(f, number)).toBeUndefined();
    // Readers see previews but do not start them.
    expect((await ask(f, number, f.reader)).status).toBe(403);

    const first = await ask(f, number);
    expect(first.status).toBe(202);
    const { preview } = (await first.json()) as { preview: Preview };
    expect(preview).toMatchObject({ stale: false, by: f.author.login });
    const commitOid = preview.commit as string;
    const request = (await started()).find((each) => each.sha === commitOid);
    expect(request?.ref).toBe("refs/heads/main");
    expect(request?.steps.map((step) => step.name)).toEqual(["test"]);
    // No cache: a head no rule vetted writes nothing the branch restores.
    expect(request?.steps.every((step) => step.cache === undefined)).toBe(true);
    expect(
      await catalog
        .listCiRuns((await catalog.getRepo(f.owner.login, f.name))!)
        .then((runs) => runs.find((run) => run.sha === commitOid)?.trigger),
    ).toBe("preview");

    // The same tips again: the same preview, no second run.
    const again = await ask(f, number);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { preview: Preview }).preview.commit).toBe(
      commitOid,
    );
    expect(
      (await started()).filter((each) => each.sha === commitOid),
    ).toHaveLength(1);

    const shown = await previewOf(f, number);
    expect(shown?.commit).toBe(commitOid);
    expect(shown?.ci?.status).toBeDefined();

    // A run that failed may be tested again with the same tips.
    const runId = shown?.ci?.id as string;
    await env.CI.fetch(`http://ci/__test/runs/${runId}`, {
      method: "POST",
      body: JSON.stringify({ status: "failed" }),
    });
    expect((await previewOf(f, number))?.ci?.status).toBe("failed");
    const retried = await ask(f, number);
    expect(retried.status).toBe(202);

    // main moves: the preview is stale, and a new one is made.
    await push(
      f.owner,
      f.repo,
      "refs/heads/main",
      await commitFiles(
        { ...f.files, "other.txt": "x\n" },
        "more",
        f.main,
        true,
      ),
      f.main,
    );
    expect((await previewOf(f, number))?.stale).toBe(true);
    const fresh = await ask(f, number);
    expect(fresh.status).toBe(202);
    const next = ((await fresh.json()) as { preview: Preview }).preview;
    expect(next.commit).not.toBe(commitOid);
    expect(next.stale).toBe(false);
  });

  it("names the files changed on both branches, and runs nothing", async () => {
    const f = await fixture();
    const number = await open(f, "clash", { "shared.txt": "theirs\n" });
    const ours = await push(
      f.owner,
      f.repo,
      "refs/heads/main",
      await commitFiles({ "shared.txt": "ours\n" }, "ours", f.main, true),
      f.main,
    );
    // Only this repository's starts for a merge: other files run at the
    // same time, and the runs of the pushes above start from the queue
    // whenever it gets to them, before or after the request below.
    const mine = async () =>
      (await started()).filter(
        (each) =>
          each.artifactsName === f.repo.replace("/", "--") &&
          each.ref === "refs/heads/main" &&
          each.sha !== ours &&
          each.sha !== f.main,
      ).length;
    const before = await mine();
    const response = await ask(f, number);
    expect(response.status).toBe(409);
    expect(
      ((await response.json()) as { preview: Preview }).preview.conflicts,
    ).toEqual(["shared.txt"]);
    expect(await mine()).toBe(before);
    expect((await previewOf(f, number))?.conflicts).toEqual(["shared.txt"]);
  });

  it("are refused for a closed pull request, and gone from its view", async () => {
    const f = await fixture();
    const number = await open(f, "done", { "a.txt": "a\n" });
    expect((await ask(f, number)).status).toBe(202);
    expect(
      (
        await call("PATCH", `/api/repos/${f.repo}/pulls/${number}`, {
          token: f.author.token,
          body: { state: "closed" },
        })
      ).status,
    ).toBe(200);
    expect((await ask(f, number)).status).toBe(422);
    expect(await previewOf(f, number)).toBeUndefined();
    // Reopened, it starts afresh: the old preview was forgotten.
    expect(
      (
        await call("PATCH", `/api/repos/${f.repo}/pulls/${number}`, {
          token: f.author.token,
          body: { state: "open" },
        })
      ).status,
    ).toBe(200);
    expect(await previewOf(f, number)).toBeUndefined();
    expect((await ask(f, number)).status).toBe(202);
  });
});
