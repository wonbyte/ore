// Contributions: commits pushed to the default branch, issues and pull
// requests opened and reviews, by day, for a person's profile; only
// repositories the viewer may read count.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { yearStart } from "../src/api/contributions";
import { level } from "../src/ui/contributions";
import {
  addContributions,
  dayOf,
  listContributions,
} from "../src/stats/contributions";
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

interface Answer {
  login: string;
  from: string;
  to: string;
  total: number;
  kinds: { commits: number; issues: number; pulls: number; reviews: number };
  days: { date: string; count: number }[];
  repos: { owner: string; name: string; count: number }[];
}

async function contributions(login: string, token?: string): Promise<Answer> {
  const response = await call(
    "GET",
    `/api/users/${login}/contributions`,
    token === undefined ? {} : { token },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Answer;
}

async function pushFirst(owner: TestUser, name: string): Promise<void> {
  const first = await simpleCommit("README.md", "hello\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
}

describe("the graph's year", () => {
  it("starts on the Sunday 52 weeks before this week's", () => {
    // A Wednesday.
    const now = Date.parse("2026-12-09T15:00:00Z");
    expect(yearStart(now)).toBe("2025-12-07");
    expect(new Date(yearStart(now)).getUTCDay()).toBe(0);
  });

  it("shades by quarter of the busiest day", () => {
    expect([0, 1, 2, 3, 4, 8].map((n) => level(n, 8))).toEqual([
      0, 1, 1, 2, 2, 4,
    ]);
    expect(level(5, 0)).toBe(0);
  });
});

describe("contributions", () => {
  it("credits a merged pull request's commits to its author", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    await pushFirst(owner, name);
    await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const branch = await call("PUT", `/api/repos/${repo}/branches/topic`, {
      token: writer.token,
      body: { target: "main" },
    });
    expect(branch.status).toBe(201);
    for (const n of [1, 2]) {
      const made = await call("POST", `/api/repos/${repo}/upload`, {
        token: writer.token,
        body: {
          branch: "topic",
          files: [{ path: `t${n}.txt`, content: btoa(`${n}\n`) }],
        },
      });
      expect(made.status).toBe(201);
    }
    const pull = await call("POST", `/api/repos/${repo}/pulls`, {
      token: writer.token,
      body: { title: "Topic", head: "topic", base: "main" },
    });
    expect(pull.status).toBe(201);
    const { number } = (await pull.json()) as { number: number };
    const merged = await call(
      "PUT",
      `/api/repos/${repo}/pulls/${number}/merge`,
      {
        token: owner.token,
        body: { method: "merge" },
      },
    );
    expect(merged.status, await merged.clone().text()).toBe(200);

    // The writer: two commits (not the merge commit) and a pull request.
    const theirs = await waitFor(async () => {
      const answer = await contributions(writer.login);
      return answer.kinds.commits === 2 && answer.kinds.pulls === 1
        ? answer
        : undefined;
    }, 30_000);
    expect(theirs.total).toBe(3);
    // The owner: the first push alone.
    const mine = await contributions(owner.login);
    expect(mine.kinds).toEqual({ commits: 1, issues: 0, pulls: 0, reviews: 0 });
  });

  it("counts what a person did, where the viewer may look", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const open = await createRepo(owner, undefined, { visibility: "public" });
    const hidden = await createRepo(owner);
    await pushFirst(owner, open);
    await pushFirst(owner, hidden);
    // Two more commits on the public one, through uploads.
    for (const n of [1, 2]) {
      const made = await call(
        "POST",
        `/api/repos/${owner.login}/${open}/upload`,
        {
          token: owner.token,
          body: { files: [{ path: `f${n}.txt`, content: btoa(`${n}\n`) }] },
        },
      );
      expect(made.status).toBe(201);
    }
    const issue = await call(
      "POST",
      `/api/repos/${owner.login}/${open}/issues`,
      { token: owner.token, body: { title: "A thing", body: "" } },
    );
    expect(issue.status).toBe(201);

    const mine = await waitFor(async () => {
      const answer = await contributions(owner.login, owner.token);
      return answer.kinds.commits === 4 && answer.kinds.issues === 1
        ? answer
        : undefined;
    }, 30_000);
    expect(mine.total).toBe(5);
    // All today (or, across midnight UTC, yesterday and today).
    expect(mine.days.reduce((sum, day) => sum + day.count, 0)).toBe(5);
    expect(mine.repos).toEqual([
      { owner: owner.login, name: open, count: 4 },
      { owner: owner.login, name: hidden, count: 1 },
    ]);
    // Others see the public repository's alone.
    for (const viewer of [stranger.token, undefined]) {
      const theirs = await contributions(owner.login, viewer);
      expect(theirs.total).toBe(4);
      expect(theirs.repos.map((r) => r.name)).toEqual([open]);
    }
    const nobody = await call("GET", `/api/users/no-such-user-x/contributions`);
    await nobody.arrayBuffer();
    expect(nobody.status).toBe(404);

    // The profile page draws the graph.
    const login = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const page = await (
      await call("GET", `/${owner.login}`, { headers: { cookie } })
    ).text();
    expect(page).toContain("5 contributions");
    expect(page).toContain('class="contrib-grid"');
    expect(page).toContain(`5 contributions on `);
  });

  it("keeps a year and a little more", async () => {
    const db = env.SEARCH!;
    const now = Date.now();
    const base = {
      login: `old${now}`,
      generation: "g",
      owner: "o",
      name: "n",
      kind: "issues" as const,
    };
    await addContributions(db, [
      {
        ...base,
        keys: ["i:1"],
        at: new Date(now - 500 * 86_400_000).toISOString(),
      },
    ]);
    await addContributions(db, [
      { ...base, keys: ["i:2"], at: new Date(now).toISOString() },
    ]);
    const rows = await listContributions(db, base.login, "2000-01-01");
    expect(rows.map((row) => row.day)).toEqual([dayOf(now)]);
  });

  it("counts each commit, issue or review once", async () => {
    const db = env.SEARCH!;
    const now = Date.now();
    const at = new Date(now).toISOString();
    const base = {
      login: `twice${now}`,
      generation: `g${now}`,
      owner: "o",
      name: "n",
      at,
    };
    const many = Array.from({ length: 200 }, (_, i) => `c:${i}`);
    const push = { ...base, kind: "commits" as const, keys: many };
    const issue = { ...base, kind: "issues" as const, keys: ["i:7"] };
    // Delivered twice, at once and again later; then a re-push of some.
    await Promise.all([
      addContributions(db, [push, issue]),
      addContributions(db, [push, issue]),
    ]);
    await addContributions(db, [push, issue]);
    await addContributions(db, [
      { ...push, keys: ["c:5", "c:6", "c:new", "c:new"] },
    ]);
    const rows = await listContributions(db, base.login, "2000-01-01");
    expect(rows).toEqual([
      expect.objectContaining({ commits: 201, issues: 1, pulls: 0 }),
    ]);
  });
});
