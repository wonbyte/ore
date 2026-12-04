// Blame: who last changed each line of a file, on the first-parent line.

import { describe, expect, it } from "vitest";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function push(
  user: TestUser,
  path: string,
  oldOid: string,
  text: string,
  message: string,
  parent?: string,
): Promise<string> {
  const made = await simpleCommit("a.txt", text, message, parent);
  const response = await call("POST", `/${path}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref: "refs/heads/main", oldOid, newOid: made.commitOid }],
      made.objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  expect(new TextDecoder().decode(await response.arrayBuffer())).toContain(
    "ok refs/heads/main",
  );
  return made.commitOid;
}

interface BlameView {
  ref: string;
  commit: string;
  complete: boolean;
  lines: string[];
  ranges: { start: number; count: number; commit: string }[];
  commits: Record<string, { hash: string; summary: string }>;
}

// The commit each line came from, line by line.
function owners(view: BlameView): string[] {
  return view.ranges.flatMap((range) =>
    Array.from({ length: range.count }, () => range.commit),
  );
}

describe("blame", () => {
  it("gives each line the commit that last changed it", async () => {
    const [owner, stranger] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const repo = `${owner.login}/${name}`;
    const c1 = await push(owner, repo, ZERO, "a\nb\nc\n", "First\n\nbody");
    const c2 = await push(owner, repo, c1, "a\nB\nc\nd\n", "Second", c1);
    const c3 = await push(owner, repo, c2, "x\na\nB\nc\nd\n", "Third", c2);
    // A commit that leaves the file alone changes no line's owner.
    const c4 = await push(owner, repo, c3, "x\na\nB\nc\nd\n", "Same", c3);

    const blame = (query: string, user: TestUser | null = owner) =>
      call("GET", `/api/repos/${repo}/blame?${query}`, {
        ...(user !== null ? { token: user.token } : {}),
      });
    const response = await blame("path=a.txt");
    expect(response.status).toBe(200);
    const view = (await response.json()) as BlameView;
    expect(view).toMatchObject({
      ref: "main",
      commit: c4,
      complete: true,
      lines: ["x", "a", "B", "c", "d"],
    });
    expect(owners(view)).toEqual([c3, c1, c2, c1, c2]);
    expect(view.ranges).toHaveLength(5);
    expect(view.commits[c1]?.summary).toBe("First");
    expect(view.commits[c4]).toBeUndefined();

    // At an older commit, by id.
    const older = (await (
      await blame(`path=a.txt&ref=${c2}`)
    ).json()) as BlameView;
    expect(owners(older)).toEqual([c1, c2, c1, c2]);

    expect((await blame("path=nope.txt")).status).toBe(404);
    expect((await blame("")).status).toBe(422);
    expect((await blame("path=a.txt", stranger)).status).toBe(404);

    // A binary file is not blamed.
    await push(owner, repo, c4, "a\0b", "Binary", c4);
    expect((await blame("path=a.txt")).status).toBe(422);
  });

  it("joins consecutive lines from one commit into a range", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const c1 = await push(owner, repo, ZERO, "1\n2\n3\n", "One");
    const c2 = await push(owner, repo, c1, "1\n2\n3\n4\n5", "Two", c1);
    const view = (await (
      await call("GET", `/api/repos/${repo}/blame?path=a.txt`, {
        token: owner.token,
      })
    ).json()) as BlameView;
    // The last line, without a final newline, is still one of c2's.
    expect(view.ranges).toEqual([
      { start: 1, count: 3, commit: c1 },
      { start: 4, count: 2, commit: c2 },
    ]);
  });

  it("gives text that replaced a binary file to the commit that did", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const c1 = await push(owner, repo, ZERO, "a\0b", "Binary");
    const c2 = await push(owner, repo, c1, "x\ny\n", "Text", c1);
    const view = (await (
      await call("GET", `/api/repos/${repo}/blame?path=a.txt`, {
        token: owner.token,
      })
    ).json()) as BlameView;
    expect(view).toMatchObject({
      complete: true,
      ranges: [{ start: 1, count: 2, commit: c2 }],
    });
  });
});
