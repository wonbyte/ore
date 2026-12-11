// A branch rule's queueRole: writers (agents with a write token among
// them) put their own pull requests into the merge queue of a branch only
// admins push to, and the queue lands one only once a human from outside
// the queuer's party has approved its head.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sweepAutoMerges } from "../src/api/automerge";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function commitFile(
  name: string,
  text: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const file = await blob(text);
  const root = await tree([{ mode: "100644", name, oid: file.oid }]);
  const head = await commit({
    tree: root.oid,
    message: name,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  return { oid: head.oid, objects: [file, root, head] };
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
  return new TextDecoder().decode(await response.arrayBuffer());
}

// An agent of `owner` with a write-scoped token, a writer of `repo`.
async function agentOf(
  owner: TestUser,
  repo: string,
  admin: TestUser,
): Promise<TestUser> {
  const login = unique("bot");
  const made = await call("POST", "/admin/users", {
    admin: true,
    body: { login, kind: "agent", owner: owner.login },
  });
  expect(made.status).toBe(201);
  const { token: initial } = (await made.json()) as { token: string };
  const minted = await call("POST", "/api/user/tokens", {
    token: initial,
    body: { label: "agent", scope: "write" },
  });
  expect(minted.status).toBe(201);
  const { token } = (await minted.json()) as { token: string };
  await writer(admin, repo, login);
  return { login, token };
}

async function writer(admin: TestUser, repo: string, login: string) {
  expect(
    (
      await call("PUT", `/api/repos/${repo}/collaborators/${login}`, {
        token: admin.token,
        body: { role: "write" },
      })
    ).status,
  ).toBe(200);
}

const RULE = {
  pattern: "main",
  requiredRole: "admin",
  mergeQueue: true,
  queueRole: "write",
  requiredApprovals: { humans: 1 },
};

// main: admins push, writers queue, one human approval. The repository
// has no pipeline, so a pull request with nothing blocking it lands as
// soon as it is first in line.
async function fixture() {
  const [admin, human, reviewer] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(admin);
  const repo = `${admin.login}/${name}`;
  await writer(admin, repo, human.login);
  await writer(admin, repo, reviewer.login);
  const agent = await agentOf(human, repo, admin);
  const base = await commitFile("base.txt", "base\n");
  expect(await push(admin, repo, "refs/heads/main", base)).toContain(
    "unpack ok",
  );
  const set = await call("PUT", `/api/repos/${repo}/branch-rules`, {
    token: admin.token,
    body: { rules: [RULE] },
  });
  expect(set.status).toBe(200);
  return { admin, human, reviewer, agent, repo, main: base.oid };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function open(
  f: Fixture,
  by: TestUser,
  branch: string,
): Promise<{ number: number; head: string }> {
  const made = await commitFile(`${branch}.txt`, `${branch}\n`, f.main);
  expect(await push(by, f.repo, `refs/heads/${branch}`, made)).toContain(
    "unpack ok",
  );
  const opened = await call("POST", `/api/repos/${f.repo}/pulls`, {
    token: by.token,
    body: { title: branch, head: branch, base: "main" },
  });
  expect(opened.status).toBe(201);
  const { number } = (await opened.json()) as { number: number };
  return { number, head: made.oid };
}

interface Pull {
  state: string;
  autoMerge?: unknown;
  merge?: {
    by: string;
    queued?: { approvedBy: string[]; byQueueRole?: true };
  };
}

async function view(f: Fixture, number: number): Promise<Pull> {
  return (await (
    await call("GET", `/api/repos/${f.repo}/pulls/${number}`, {
      token: f.admin.token,
    })
  ).json()) as Pull;
}

async function approve(f: Fixture, by: TestUser, number: number) {
  return call("POST", `/api/repos/${f.repo}/pulls/${number}/reviews`, {
    token: by.token,
    body: { verdict: "approve" },
  });
}

async function enqueue(f: Fixture, by: TestUser, number: number) {
  return call("PUT", `/api/repos/${f.repo}/pulls/${number}/auto-merge`, {
    token: by.token,
    body: {},
  });
}

async function sweep(): Promise<void> {
  const ctx = createExecutionContext();
  await sweepAutoMerges(env, catalog, requestLogger("test"), ctx);
  await waitOnExecutionContext(ctx);
}

describe("queueRole", () => {
  it("is refused without a human approval, a merge queue or stale approvals dismissed", async () => {
    const admin = await createUser();
    const name = await createRepo(admin);
    const put = (rule: Record<string, unknown>) =>
      call("PUT", `/api/repos/${admin.login}/${name}/branch-rules`, {
        token: admin.token,
        body: { rules: [rule] },
      });
    for (const rule of [
      { ...RULE, requiredApprovals: undefined },
      { ...RULE, requiredApprovals: { humans: 0, agents: 2 } },
      { ...RULE, mergeQueue: undefined },
      { ...RULE, dismissStaleApprovals: false },
      { ...RULE, queueRole: "read" },
    ]) {
      const refused = await put(rule);
      expect(refused.status).toBe(422);
    }
    const saved = await put(RULE);
    expect(saved.status).toBe(200);
    expect(
      ((await saved.json()) as { rules: { queueRole?: string }[] }).rules[0]
        ?.queueRole,
    ).toBe("write");
  });

  it("lets an agent queue its own pull request, which lands after a human approval", async () => {
    const f = await fixture();
    const pull = await open(f, f.agent, "agent-topic");

    // Pushing to main and merging by hand still need admin.
    const direct = await push(
      f.agent,
      f.repo,
      "refs/heads/main",
      await commitFile("x.txt", "x\n", f.main),
      f.main,
    );
    expect(direct).toMatch(/requires admin access/);
    const merge = await call(
      "PUT",
      `/api/repos/${f.repo}/pulls/${pull.number}/merge`,
      { token: f.agent.token, body: {} },
    );
    expect(merge.status).toBe(422);

    const queued = await enqueue(f, f.agent, pull.number);
    expect(queued.status).toBe(200);
    expect(((await queued.json()) as { merged: boolean }).merged).toBe(false);

    // The agent's owner is one party with it: their approval is refused.
    expect((await approve(f, f.human, pull.number)).status).toBe(403);
    await sweep();
    expect((await view(f, pull.number)).state).toBe("open");

    expect((await approve(f, f.reviewer, pull.number)).status).toBe(201);
    await sweep();
    const merged = await waitFor(async () => {
      const current = await view(f, pull.number);
      return current.state === "merged" ? current : undefined;
    });
    expect(merged.merge?.by).toBe(f.agent.login);
    expect(merged.merge?.queued).toEqual({
      approvedBy: [f.reviewer.login],
      byQueueRole: true,
    });
  });

  it("does not count an approval from the queuer's own party", async () => {
    const f = await fixture();
    // A person's pull request, which the agent queues; the agent's owner
    // may review it, but cannot be the approval that lets the agent's
    // queueing land it.
    const author = await createUser();
    await writer(f.admin, f.repo, author.login);
    const pull = await open(f, author, "human-topic");
    expect((await approve(f, f.human, pull.number)).status).toBe(201);
    expect((await enqueue(f, f.agent, pull.number)).status).toBe(200);
    await sweep();
    expect((await view(f, pull.number)).state).toBe("open");
    expect((await view(f, pull.number)).autoMerge).toBeDefined();

    expect((await approve(f, f.reviewer, pull.number)).status).toBe(201);
    await sweep();
    const merged = await waitFor(async () => {
      const current = await view(f, pull.number);
      return current.state === "merged" ? current : undefined;
    });
    // Only the approval that counted is recorded.
    expect(merged.merge?.queued?.approvedBy).toEqual([f.reviewer.login]);
  });

  it("holds a pull request whose approval went stale with a new push", async () => {
    const f = await fixture();
    const pull = await open(f, f.agent, "stale-topic");
    expect((await approve(f, f.reviewer, pull.number)).status).toBe(201);
    const moved = await commitFile("more.txt", "more\n", pull.head);
    expect(
      await push(f.agent, f.repo, "refs/heads/stale-topic", moved, pull.head),
    ).toContain("unpack ok");
    expect((await enqueue(f, f.agent, pull.number)).status).toBe(200);
    await sweep();
    expect((await view(f, pull.number)).state).toBe("open");

    expect((await approve(f, f.reviewer, pull.number)).status).toBe(201);
    await sweep();
    await waitFor(async () =>
      (await view(f, pull.number)).state === "merged" ? true : undefined,
    );
  });

  it("leaves writers out of a queue whose rule does not let them queue", async () => {
    const f = await fixture();
    const { queueRole: _queueRole, ...plain } = RULE;
    expect(
      (
        await call("PUT", `/api/repos/${f.repo}/branch-rules`, {
          token: f.admin.token,
          body: { rules: [plain] },
        })
      ).status,
    ).toBe(200);
    const pull = await open(f, f.agent, "plain-topic");
    expect((await approve(f, f.reviewer, pull.number)).status).toBe(201);
    const refused = await enqueue(f, f.agent, pull.number);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { reason: string }).reason).toMatch(
      /requires admin access/,
    );
  });
});
