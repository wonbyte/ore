// Repository insights: contributors and commits by week.

import { describe, expect, it } from "vitest";
import {
  ACTIVITY_WEEKS,
  MAX_CONTRIBUTORS,
  summarize,
} from "../src/api/insights";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const DAY = 86_400;
// Wednesday 2026-12-02 12:00 UTC: its week starts on Monday 2026-11-30.
const NOW = Date.UTC(2026, 11, 2, 12);

function meta(
  name: string,
  email: string,
  authoredAt: number,
  parents: string[] = ["p"],
): ArtifactsCommitMetadata {
  const who = { name, email };
  return {
    hash: "h",
    treeHash: "t",
    message: "m",
    author: who,
    committer: who,
    parents,
    authoredAt,
    committedAt: authoredAt,
  };
}

describe("summarize", () => {
  it("counts by email, case-insensitive, with the newest name", () => {
    const now = NOW / 1000;
    const result = summarize(
      [
        meta("Ada L", "ADA@example.com", now - DAY),
        meta("Bob", "bob@example.com", now - 2 * DAY),
        meta("Ada", "ada@example.com", now - 3 * DAY),
        meta("No Mail", "", now - 4 * DAY),
        meta("No Mail", "", now - 5 * DAY),
      ],
      true,
      NOW,
    );
    expect(result.commits).toBe(5);
    expect(result.contributorCount).toBe(3);
    expect(result.contributors.map((c) => [c.name, c.commits])).toEqual([
      ["Ada L", 2],
      // Ties go to the more recent author.
      ["No Mail", 2],
      ["Bob", 1],
    ]);
    expect(result.contributors[0]).toMatchObject({
      firstAt: new Date((now - 3 * DAY) * 1000).toISOString(),
      lastAt: new Date((now - DAY) * 1000).toISOString(),
    });
    // No email address is ever part of the answer.
    expect(JSON.stringify(result)).not.toContain("example.com");
  });

  it("buckets commits into Monday weeks ending this week", () => {
    const monday = Date.UTC(2026, 10, 30) / 1000;
    const result = summarize(
      [
        meta("A", "a@x", monday), // this week, at its first second
        meta("A", "a@x", monday - 1), // last week, at its last second
        meta("A", "a@x", monday + 30 * DAY), // ahead of now: no week
        meta("A", "a@x", monday - ACTIVITY_WEEKS * 7 * DAY), // too old
      ],
      true,
      NOW,
    );
    expect(result.weeks).toHaveLength(ACTIVITY_WEEKS);
    expect(result.weeks.at(-1)).toEqual({
      start: "2026-11-30",
      commits: 1,
      counted: true,
    });
    expect(result.weeks.at(-2)).toEqual({
      start: "2026-11-23",
      commits: 1,
      counted: true,
    });
    expect(result.weeks[0]?.start).toBe("2025-12-08");
    expect(result.weeks.reduce((sum, w) => sum + w.commits, 0)).toBe(2);
    // Every commit still counts for its author.
    expect(result.contributors[0]?.commits).toBe(4);
  });

  it("never shows an email, and lets line order, not dates, rename", () => {
    const now = NOW / 1000;
    const result = summarize(
      [
        meta("", "secret@example.com", now - DAY),
        // Newest along the line, though its (forged) date is far ahead.
        meta("Real", "r@x", now - 2 * DAY),
        meta("Forged", "r@x", now + 400 * DAY),
      ],
      true,
      NOW,
    );
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(result.contributors.map((c) => c.name).sort()).toEqual([
      "Real",
      "unknown",
    ]);
    // The future date counts for its author but in no week.
    expect(result.weeks.reduce((sum, w) => sum + w.commits, 0)).toBe(2);
  });

  it("does not count a date later this week, ahead of now", () => {
    // NOW is a Wednesday; Saturday is in the same week but still ahead.
    const saturday = Date.UTC(2026, 11, 5) / 1000;
    const result = summarize([meta("A", "a@x", saturday)], true, NOW);
    expect(result.weeks.at(-1)?.commits).toBe(0);
  });

  it("marks weeks older than a partial read as not counted", () => {
    const monday = Date.UTC(2026, 10, 30) / 1000;
    const commits = [
      meta("A", "a@x", monday + DAY),
      meta("A", "a@x", monday - 7 * DAY + DAY), // the week before
    ];
    const partial = summarize(commits, false, NOW);
    expect(partial.weeks.at(-1)?.counted).toBe(true);
    expect(partial.weeks.at(-2)?.counted).toBe(true);
    expect(partial.weeks.at(-3)?.counted).toBe(false);
    expect(partial.weeks[0]?.counted).toBe(false);
    // A read that reached the root counts every week.
    expect(summarize(commits, true, NOW).weeks.every((w) => w.counted)).toBe(
      true,
    );
  });

  it("lists at most MAX_CONTRIBUTORS", () => {
    const commits = Array.from({ length: MAX_CONTRIBUTORS + 5 }, (_, i) =>
      meta(`P${i}`, `p${i}@x`, NOW / 1000 - i),
    );
    const result = summarize(commits, false, NOW);
    expect(result.contributors).toHaveLength(MAX_CONTRIBUTORS);
    expect(result.contributorCount).toBe(MAX_CONTRIBUTORS + 5);
    expect(result.complete).toBe(false);
  });
});

async function push(
  user: TestUser,
  repo: string,
  oldOid: string,
  author: string,
  text: string,
  parent?: string,
): Promise<string> {
  const file = await blob(text);
  const root = await tree([{ mode: "100644", name: "a.txt", oid: file.oid }]);
  const head = await commit({
    tree: root.oid,
    message: text,
    author,
    timestamp: Math.floor(Date.now() / 1000) - 3600,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref: "refs/heads/main", oldOid, newOid: head.oid }],
      [head, root, file],
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  return head.oid;
}

describe("GET /api/repos/:o/:n/contributors", () => {
  it("counts the branch's commits by author, for readers only", async () => {
    const [owner, stranger] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    const get = (user: TestUser | null, query = "") =>
      call("GET", `/api/repos/${repo}/contributors${query}`, {
        ...(user !== null ? { token: user.token } : {}),
      });

    // An empty repository has no commits and no contributors.
    const empty = await get(owner);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({
      ref: "main",
      commits: 0,
      contributors: [],
      complete: true,
    });

    const c1 = await push(owner, repo, ZERO, "Ada <ada@example.com>", "1");
    const c2 = await push(owner, repo, c1, "Bob <bob@example.com>", "2", c1);
    await push(owner, repo, c2, "Ada <ADA@example.com>", "3", c2);

    const response = await get(owner);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      commits: number;
      contributors: { name: string; commits: number }[];
      weeks: { commits: number }[];
      complete: boolean;
    };
    expect(body.commits).toBe(3);
    expect(body.complete).toBe(true);
    expect(body.contributors.map((c) => [c.name, c.commits])).toEqual([
      ["Ada", 2],
      ["Bob", 1],
    ]);
    expect(body.weeks.reduce((sum, w) => sum + w.commits, 0)).toBe(3);

    // A ref that names nothing is not found, not an empty branch.
    expect((await get(owner, "?ref=nope")).status).toBe(404);
    expect((await get(owner, "?ref=main")).status).toBe(200);
    // A private repository is not found to others; signed out, sign in.
    expect((await get(stranger)).status).toBe(404);
    expect((await get(null)).status).toBe(401);
  });
});
