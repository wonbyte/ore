// Pull requests from forks: a fork's branch proposed to the repository it
// was forked from, its commits copied to refs/pull/<n>/head.

import { describe, expect, it } from "vitest";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function push(
  user: TestUser,
  path: string,
  ref: string,
  oldOid: string,
  text: string,
  parent?: string,
): Promise<string> {
  const made = await simpleCommit("a.txt", `${text}\n`, text, parent);
  const response = await call("POST", `/${path}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid, newOid: made.commitOid }],
      made.objects,
      "report-status",
    ),
  });
  const report = new TextDecoder().decode(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(report).toContain(`ok ${ref}`);
  return made.commitOid;
}

async function ready(full: string, user: TestUser): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const view = (await (
      await call("GET", `/api/repos/${full}`, { token: user.token })
    ).json()) as { state?: string };
    if (view.state !== "importing") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("fork did not finish");
}

interface PullView {
  number: number;
  state: string;
  head: string;
  headRepo?: string;
  headSha: string | null;
  commits?: number;
}

describe("pull requests from forks", () => {
  it("copy the fork's commits, follow its pushes, and merge", async () => {
    const [owner, contributor, stranger] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, unique("r"), { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const first = await push(owner, repo, "refs/heads/main", ZERO, "one");
    const forked = await call("POST", `/api/repos/${repo}/forks`, {
      token: contributor.token,
      body: {},
    });
    expect([201, 202]).toContain(forked.status);
    const fork = `${contributor.login}/${name}`;
    await ready(fork, contributor);
    const second = await push(
      contributor,
      fork,
      "refs/heads/feature",
      ZERO,
      "two",
      first,
    );

    const open = (body: Record<string, unknown>, user = contributor) =>
      call("POST", `/api/repos/${repo}/pulls`, { token: user.token, body });
    // Without headRepo, a reader may not propose; with it, only from a
    // fork they can push to, of this repository.
    expect((await open({ title: "x", head: "feature" })).status).toBe(403);
    expect(
      (await open({ title: "x", head: "feature", headRepo: fork }, stranger))
        .status,
    ).toBe(403);
    const unrelated = await createRepo(contributor);
    expect(
      (
        await open({
          title: "x",
          head: "main",
          headRepo: `${contributor.login}/${unrelated}`,
        })
      ).status,
    ).toBe(422);
    expect(
      (await open({ title: "x", head: "nope", headRepo: fork })).status,
    ).toBe(422);

    const opened = await open({
      title: "Add two",
      head: "feature",
      headRepo: fork,
    });
    expect(opened.status).toBe(201);
    const pull = (await opened.json()) as PullView;
    expect(pull).toMatchObject({
      head: "feature",
      headRepo: fork,
      headSha: second,
      commits: 1,
    });
    expect(
      (await open({ title: "again", head: "feature", headRepo: fork })).status,
    ).toBe(409);
    // A same-named branch of the base itself is a different proposal.
    const listed = (await (
      await call("GET", `/api/repos/${repo}/pulls`, { token: owner.token })
    ).json()) as { pulls: PullView[] };
    expect(listed.pulls[0]).toMatchObject({ headRepo: fork });

    // A push to the fork's branch shows on the next read.
    const third = await push(
      contributor,
      fork,
      "refs/heads/feature",
      second,
      "three",
      second,
    );
    const read = async () =>
      (await (
        await call("GET", `/api/repos/${repo}/pulls/${pull.number}`, {
          token: owner.token,
        })
      ).json()) as PullView;
    expect(await read()).toMatchObject({ headSha: third, commits: 2 });

    // The base's owner merges it; the fork's branch is not theirs to
    // delete.
    const merged = await call(
      "PUT",
      `/api/repos/${repo}/pulls/${pull.number}/merge`,
      {
        token: owner.token,
        body: { method: "fast-forward", deleteHeadBranch: true },
      },
    );
    expect(merged.status).toBe(200);
    expect(await merged.json()).toMatchObject({
      state: "merged",
      headBranchDeleted: false,
      headBranchError: "the head branch is in a fork",
    });
    const main = (await (
      await call("GET", `/api/repos/${repo}/branches/main`, {
        token: owner.token,
      })
    ).json()) as { oid?: string; commit?: { hash?: string } };
    expect(JSON.stringify(main)).toContain(third);
    expect((await read()).state).toBe("merged");
  });
});
