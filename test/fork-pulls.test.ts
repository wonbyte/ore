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

  it("keep the last copy when the fork goes private or away, and survive a rename", async () => {
    const [owner, contributor] = await Promise.all([
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, unique("r"), { visibility: "public" });
    let repo = `${owner.login}/${name}`;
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

    // Signing in comes first.
    expect(
      (
        await call("POST", `/api/repos/${repo}/pulls`, {
          body: { title: "x", head: "feature", headRepo: fork },
        })
      ).status,
    ).toBe(401);

    // The base is renamed: the fork is still recognised as its fork.
    const renamed = await call("POST", `/api/repos/${repo}/rename`, {
      token: owner.token,
      body: { name: `${name}-2` },
    });
    expect(renamed.status).toBe(200);
    repo = `${owner.login}/${name}-2`;
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: contributor.token,
      body: { title: "Add two", head: "feature", headRepo: fork },
    });
    expect(opened.status).toBe(201);
    const pull = (await opened.json()) as PullView;
    expect(pull.headSha).toBe(second);
    const read = async () =>
      (await (
        await call("GET", `/api/repos/${repo}/pulls/${pull.number}`, {
          token: owner.token,
        })
      ).json()) as PullView;

    // A writer may start CI on the copied head (here it has no pipeline).
    const run = await call("POST", `/api/repos/${repo}/ci/runs`, {
      token: owner.token,
      body: { ref: `refs/pull/${pull.number}/head` },
    });
    expect(run.status).toBe(422);
    expect(await run.text()).toContain(
      `no .ore/ci.json at refs/pull/${pull.number}/head`,
    );

    // A private fork's later commits are not copied into the public base.
    expect(
      (
        await call("PATCH", `/api/repos/${fork}`, {
          token: contributor.token,
          body: { visibility: "private" },
        })
      ).status,
    ).toBe(200);
    await push(
      contributor,
      fork,
      "refs/heads/feature",
      second,
      "three",
      second,
    );
    expect((await read()).headSha).toBe(second);

    // A deleted fork leaves the last copy in place.
    expect(
      (await call("DELETE", `/api/repos/${fork}`, { token: contributor.token }))
        .status,
    ).toBe(204);
    expect(await read()).toMatchObject({ state: "open", headSha: second });
    const merged = await call(
      "PUT",
      `/api/repos/${repo}/pulls/${pull.number}/merge`,
      { token: owner.token, body: { method: "fast-forward" } },
    );
    expect(merged.status).toBe(200);
    expect(await merged.json()).toMatchObject({
      state: "merged",
      headRepo: fork,
    });
  });

  it("name a renamed fork as it is now only to its readers", async () => {
    const [owner, contributor] = await Promise.all([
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
    await push(contributor, fork, "refs/heads/feature", ZERO, "two", first);
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: contributor.token,
      body: { title: "Add two", head: "feature", headRepo: fork },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as PullView;
    const headRepo = async (user?: TestUser) =>
      (
        (await (
          await call(
            "GET",
            `/api/repos/${repo}/pulls/${number}`,
            user === undefined ? {} : { token: user.token },
          )
        ).json()) as PullView
      ).headRepo;

    // Renamed while public: every reader follows it.
    expect(
      (
        await call("POST", `/api/repos/${fork}/rename`, {
          token: contributor.token,
          body: { name: `${name}-public` },
        })
      ).status,
    ).toBe(200);
    const publicName = `${contributor.login}/${name}-public`;
    expect(await headRepo()).toBe(publicName);

    // Made private and renamed again: readers of the base keep the name
    // it was opened under, and learn nothing of where it went.
    expect(
      (
        await call("PATCH", `/api/repos/${publicName}`, {
          token: contributor.token,
          body: { visibility: "private" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/repos/${publicName}/rename`, {
          token: contributor.token,
          body: { name: `${name}-hidden` },
        })
      ).status,
    ).toBe(200);
    expect(await headRepo()).toBe(fork);
    expect(await headRepo(owner)).toBe(fork);
    expect(await headRepo(contributor)).toBe(
      `${contributor.login}/${name}-hidden`,
    );
  });
});
