// Auto-merge: a writer asks for a pull request to merge once nothing
// blocks it; the merge happens at once when nothing does, after the
// events that may clear a blocker, and on the scheduled sweep.

import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sweepAutoMerges } from "../src/api/automerge";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
): Promise<string> {
  const c = await simpleCommit("README.md", `${ref}\n`, ref, parent);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: c.commitOid }],
      c.objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  return c.commitOid;
}

interface Pull {
  state: string;
  autoMerge?: { by: string; method: string; at: string };
  blockers?: { kind: string }[];
  merge?: { by: string; method: string };
  merged?: boolean;
}

// A repository whose main needs one human approval, with a pull request
// from `topic`, its author and two other writers.
async function fixture(approvals = 1) {
  const [owner, author, reviewer] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(owner);
  const repo = `${owner.login}/${name}`;
  for (const user of [author, reviewer])
    await call("PUT", `/api/repos/${repo}/collaborators/${user.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
  const main = await push(owner, repo, "refs/heads/main");
  await push(author, repo, "refs/heads/topic", main);
  if (approvals > 0)
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: {
            rules: [{ pattern: "main", requiredApprovals: { humans: 1 } }],
          },
        })
      ).status,
    ).toBe(200);
  const opened = await call("POST", `/api/repos/${repo}/pulls`, {
    token: author.token,
    body: { title: "Change", head: "topic", base: "main" },
  });
  expect(opened.status).toBe(201);
  const { number } = (await opened.json()) as { number: number };
  return { owner, author, reviewer, name, repo, number };
}

async function view(user: TestUser, repo: string, number: number) {
  return (await (
    await call("GET", `/api/repos/${repo}/pulls/${number}`, {
      token: user.token,
    })
  ).json()) as Pull;
}

async function enable(
  user: TestUser,
  repo: string,
  number: number,
  body: unknown = {},
) {
  return call("PUT", `/api/repos/${repo}/pulls/${number}/auto-merge`, {
    token: user.token,
    body,
  });
}

async function sweep(): Promise<void> {
  const ctx = createExecutionContext();
  await sweepAutoMerges(env, catalog, requestLogger("test"), ctx);
  await waitOnExecutionContext(ctx);
}

async function approve(user: TestUser, repo: string, number: number) {
  expect(
    (
      await call("POST", `/api/repos/${repo}/pulls/${number}/reviews`, {
        token: user.token,
        body: { verdict: "approve" },
      })
    ).status,
  ).toBe(201);
}

async function waiting(repo: string, number: number): Promise<boolean> {
  const [owner, name] = repo.split("/") as [string, string];
  const record = await catalog.getRepo(owner, name);
  return (await catalog.listAutoMerges()).some(
    (entry) =>
      entry.generation === record?.generation && entry.number === number,
  );
}

describe("auto-merge", () => {
  it("waits on blockers, then merges on the sweep as the writer who asked", async () => {
    const { author, reviewer, repo, number } = await fixture();
    const enabled = await enable(author, repo, number, { method: "squash" });
    expect(enabled.status).toBe(200);
    const body = (await enabled.json()) as Pull;
    expect(body.merged).toBe(false);
    expect(body.autoMerge).toEqual({
      by: author.login,
      method: "squash",
      at: expect.any(String),
    });
    expect(await waiting(repo, number)).toBe(true);
    // Still blocked: the sweep leaves it waiting.
    await sweep();
    expect((await view(author, repo, number)).state).toBe("open");

    await approve(reviewer, repo, number);
    await sweep();
    const merged = await view(author, repo, number);
    expect(merged.state).toBe("merged");
    expect(merged.merge).toMatchObject({ by: author.login, method: "squash" });
    expect(merged.autoMerge).toBeUndefined();
    expect(await waiting(repo, number)).toBe(false);
  });

  it("merges after a review clears the last blocker", async () => {
    const { owner, author, reviewer, name, repo, number } = await fixture();
    expect((await enable(author, repo, number)).status).toBe(200);
    await approve(reviewer, repo, number);
    // The review event goes through the repository's outbox to the queue,
    // whose consumer tries the merge.
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    await waitFor(async () =>
      (await view(author, repo, number)).state === "merged" ? true : undefined,
    );
  });

  it("merges at once when nothing blocks it", async () => {
    const { author, repo, number } = await fixture(0);
    const enabled = await enable(author, repo, number);
    expect(enabled.status).toBe(200);
    const body = (await enabled.json()) as Pull;
    expect(body.merged).toBe(true);
    expect(body.state).toBe("merged");
    expect(await waiting(repo, number)).toBe(false);
  });

  it("is for writers, with a known method, on an open pull request", async () => {
    const { owner, author, repo, number } = await fixture();
    const reader = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${reader.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    expect((await enable(reader, repo, number)).status).toBe(403);
    expect(
      (await enable(author, repo, number, { method: "octopus" })).status,
    ).toBe(422);
    expect(
      (await enable(author, repo, number, { deleteHeadBranch: "yes" })).status,
    ).toBe(422);
    // Closing the pull request ends auto-merge; reopening does not bring
    // it back.
    expect((await enable(author, repo, number)).status).toBe(200);
    for (const state of ["closed", "open"])
      expect(
        (
          await call("PATCH", `/api/repos/${repo}/pulls/${number}`, {
            token: author.token,
            body: { state },
          })
        ).status,
      ).toBe(200);
    expect((await view(author, repo, number)).autoMerge).toBeUndefined();
    await sweep();
    expect(await waiting(repo, number)).toBe(false);
    await call("PATCH", `/api/repos/${repo}/pulls/${number}`, {
      token: author.token,
      body: { state: "closed" },
    });
    expect((await enable(author, repo, number)).status).toBe(422);
  });

  it("can be turned off", async () => {
    const { author, reviewer, repo, number } = await fixture();
    expect((await enable(author, repo, number)).status).toBe(200);
    const off = await call(
      "DELETE",
      `/api/repos/${repo}/pulls/${number}/auto-merge`,
      { token: reviewer.token },
    );
    expect(off.status).toBe(200);
    expect(((await off.json()) as Pull).autoMerge).toBeUndefined();
    expect(await waiting(repo, number)).toBe(false);
    await approve(reviewer, repo, number);
    await sweep();
    expect((await view(author, repo, number)).state).toBe("open");
  });

  it("ends when the writer who asked loses access or revokes their tokens", async () => {
    const { owner, author, reviewer, repo, number } = await fixture();
    expect((await enable(reviewer, repo, number)).status).toBe(200);
    await call("DELETE", `/api/repos/${repo}/collaborators/${reviewer.login}`, {
      token: owner.token,
    });
    const other = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${other.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    await approve(other, repo, number);
    await sweep();
    let pull = await view(author, repo, number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();
    expect(await waiting(repo, number)).toBe(false);

    // A revoke-all after asking ends it too.
    const second = await fixture();
    expect(
      (await enable(second.author, second.repo, second.number)).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/admin/users/${second.author.login}/tokens`, {
          admin: true,
          body: { revokeExisting: true },
        })
      ).status,
    ).toBeLessThan(300);
    await approve(second.reviewer, second.repo, second.number);
    await sweep();
    pull = await view(second.owner, second.repo, second.number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();
  });
});
