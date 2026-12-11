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
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";
import { parsePat } from "../src/auth/pat";
import { createSession } from "../src/auth/session";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
  old: string = ZERO,
  file = "README.md",
): Promise<string> {
  const c = await simpleCommit(file, `${ref} ${old}\n`, ref, parent);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: c.commitOid }],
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
async function fixture(approvals = 1, adminOnly = false) {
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
  const topic = await push(author, repo, "refs/heads/topic", main);
  if (approvals > 0)
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: {
            rules: [
              {
                pattern: "main",
                requiredApprovals: { humans: 1 },
                ...(adminOnly ? { requiredRole: "admin" } : {}),
              },
            ],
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
  return { owner, author, reviewer, name, repo, number, main, topic };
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
  it("merges into a branch only admins may push to when an admin asked", async () => {
    const { owner, author, reviewer, repo, number } = await fixture(1, true);
    expect((await enable(owner, repo, number)).status).toBe(200);
    await approve(reviewer, repo, number);
    await sweep();
    expect((await view(author, repo, number)).state).toBe("merged");
  });

  it("ends when new commits reach the head or the base changes", async () => {
    const { owner, author, reviewer, repo, number, main, topic } =
      await fixture();
    // The head the page showed must be the head now.
    expect((await enable(author, repo, number, { sha: main })).status).toBe(
      409,
    );
    expect((await enable(author, repo, number, { sha: topic })).status).toBe(
      200,
    );
    await push(author, repo, "refs/heads/topic", topic, topic);
    await approve(reviewer, repo, number);
    await sweep();
    let pull = await view(owner, repo, number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();

    // A new base is not what the writer agreed to either.
    const second = await fixture();
    await push(second.owner, second.repo, "refs/heads/release", second.main);
    expect(
      (await enable(second.author, second.repo, second.number)).status,
    ).toBe(200);
    expect(
      (
        await call(
          "PATCH",
          `/api/repos/${second.repo}/pulls/${second.number}`,
          { token: second.author.token, body: { base: "release" } },
        )
      ).status,
    ).toBe(200);
    pull = await view(second.owner, second.repo, second.number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();
    expect(await waiting(second.repo, second.number)).toBe(false);
  });

  it("says why when the first attempt ends it", async () => {
    const { owner, author, repo, number, main } = await fixture(0);
    // The base moves on: a fast-forward is no longer possible.
    await push(owner, repo, "refs/heads/main", main, main, "OTHER.md");
    const refused = await enable(author, repo, number, {
      method: "fast-forward",
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { reason: string }).reason).toMatch(
      /^auto-merge was turned off: .*fast-forward is not possible/,
    );
    expect((await view(author, repo, number)).autoMerge).toBeUndefined();
    expect(await waiting(repo, number)).toBe(false);
  });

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
      head: expect.stringMatching(/^[0-9a-f]{40}$/),
      // The test's tokens are admin-scoped.
      scope: "admin",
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

  it("merges as soon as a required check finishes, without the sweep", async () => {
    const { owner, author, repo, number, topic } = await fixture(0);
    expect(
      (
        await call("PUT", `/api/repos/${repo}/branch-rules`, {
          token: owner.token,
          body: {
            rules: [
              { pattern: "main", requiredChecks: [`${owner.login}/lint`] },
            ],
          },
        })
      ).status,
    ).toBe(200);
    expect((await enable(author, repo, number)).status).toBe(200);
    expect((await view(author, repo, number)).state).toBe("open");
    // A finished check is an event like ore-ci's callback makes: the
    // queue consumer retries the repository's waiting pull requests.
    expect(
      (
        await call("PUT", `/api/repos/${repo}/commits/${topic}/checks/lint`, {
          token: owner.token,
          body: { conclusion: "success" },
        })
      ).status,
    ).toBeLessThan(300);
    await waitFor(async () =>
      (await view(author, repo, number)).state === "merged" ? true : undefined,
    );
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
    // Closing took it off the waiting list at once.
    expect(await waiting(repo, number)).toBe(false);
    await call("PATCH", `/api/repos/${repo}/pulls/${number}`, {
      token: author.token,
      body: { state: "closed" },
    });
    expect((await enable(author, repo, number)).status).toBe(422);
  });

  it("can be turned off", async () => {
    const { author, reviewer, repo, number } = await fixture();
    // Turning off what is not on leaves the record as it is.
    const before = (await view(author, repo, number)) as Pull & {
      updatedAt: string;
    };
    const noop = await call(
      "DELETE",
      `/api/repos/${repo}/pulls/${number}/auto-merge`,
      { token: reviewer.token },
    );
    expect(((await noop.json()) as { updatedAt: string }).updatedAt).toBe(
      before.updatedAt,
    );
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

    // So does deleting the token that asked: it lasts no longer.
    const third = await fixture();
    const minted = await call("POST", "/api/user/tokens", {
      token: third.author.token,
      body: { label: "merge", scope: "write" },
    });
    expect(minted.status).toBe(201);
    const short = (await minted.json()) as { token: string; id: string };
    expect(
      (
        await enable(
          { login: third.author.login, token: short.token },
          third.repo,
          third.number,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call("DELETE", `/api/user/tokens/${short.id}`, {
          token: third.author.token,
        })
      ).status,
    ).toBe(204);
    await approve(third.reviewer, third.repo, third.number);
    await sweep();
    pull = await view(third.owner, third.repo, third.number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();
  });

  it("ends when the GitHub session that asked signs out or loses write", async () => {
    // A GitHub session writes through forms while the token that made
    // the link lives; auto-merge asked through it lasts as long.
    const turnOn = async (user: TestUser, repo: string, number: number) => {
      const githubId = `gh-${user.login}`;
      expect(
        await catalog.linkGithub(user.login, {
          id: githubId,
          login: user.login,
          linkedAt: new Date(Date.now() - 1000).toISOString(),
          patId: parsePat(user.token)!.id,
        }),
      ).toBe(true);
      const value = await createSession(catalog, env.PAT_PEPPER, user.login, {
        githubId,
      });
      const cookie = `ore_session=${value}`;
      const { csrf } = (await (
        await call("GET", "/api/session", { headers: { cookie } })
      ).json()) as { csrf: string };
      const posted = await call("POST", `/${repo}/pulls/${number}/auto-merge`, {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE,
          cookie,
        },
        rawBody: new URLSearchParams({ csrf, method: "merge" }).toString(),
      });
      expect(posted.status).toBe(303);
      expect((await view(user, repo, number)).autoMerge?.by).toBe(user.login);
      return value.split(".")[0]!;
    };

    // Signed out: the session is gone.
    const first = await fixture();
    const sessionId = await turnOn(first.reviewer, first.repo, first.number);
    await catalog.deleteSession((await catalog.getSession(sessionId))!);
    await approve(first.owner, first.repo, first.number);
    await sweep();
    let pull = await view(first.owner, first.repo, first.number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();

    // The token behind its write scope deleted: the session reads only.
    const second = await fixture();
    await turnOn(second.reviewer, second.repo, second.number);
    expect(
      (
        await call(
          "DELETE",
          `/api/user/tokens/${parsePat(second.reviewer.token)!.id}`,
          {
            token: second.reviewer.token,
          },
        )
      ).status,
    ).toBe(204);
    await approve(second.owner, second.repo, second.number);
    await sweep();
    pull = await view(second.owner, second.repo, second.number);
    expect(pull.state).toBe("open");
    expect(pull.autoMerge).toBeUndefined();

    // While the session stands, it merges.
    const third = await fixture();
    await turnOn(third.reviewer, third.repo, third.number);
    await approve(third.owner, third.repo, third.number);
    await sweep();
    expect((await view(third.owner, third.repo, third.number)).state).toBe(
      "merged",
    );
  });

  it("rotates the entries tried behind the rest", async () => {
    const entry = (number: number) => ({
      owner: "nobody",
      name: "gone",
      generation: "rotation-test",
      number,
    });
    for (const n of [1, 2, 3]) await catalog.indexAutoMerge(entry(n), true);
    const mine = async () =>
      (await catalog.listAutoMerges())
        .filter((e) => e.generation === "rotation-test")
        .map((e) => e.number);
    expect(await mine()).toEqual([1, 2, 3]);
    // 2 was removed meanwhile; 1 was tried, 3 was not reached.
    await catalog.indexAutoMerge(entry(2), false);
    await catalog.rotateAutoMerges([entry(1), entry(2)]);
    expect(await mine()).toEqual([3, 1]);
    for (const n of [1, 3]) await catalog.indexAutoMerge(entry(n), false);
  });
});
