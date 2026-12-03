// Issues end to end: opened, labeled, assigned, commented, closed and
// reopened through the API, sharing numbers with pull requests, and
// closed by a merged pull request that names them.

import { describe, expect, it } from "vitest";
import { closingReferences } from "../src/api/issues";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface Fixture {
  owner: TestUser;
  writer: TestUser;
  reader: TestUser;
  outsider: TestUser;
  name: string;
}

async function fixture(visibility = "private"): Promise<Fixture> {
  const [owner, writer, reader, outsider] = await Promise.all([
    createUser(),
    createUser(),
    createUser(),
    createUser(),
  ]);
  const name = await createRepo(owner, undefined, { visibility });
  for (const [user, role] of [
    [writer, "write"],
    [reader, "read"],
  ] as const)
    await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/collaborators/${user.login}`,
      { token: owner.token, body: { role } },
    );
  return { owner, writer, reader, outsider, name };
}

async function api(
  method: string,
  repo: Fixture,
  path: string,
  user: TestUser | string | null,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = typeof user === "string" ? user : user?.token;
  const response = await call(
    method,
    `/api/repos/${repo.owner.login}/${repo.name}${path}`,
    {
      ...(token !== undefined ? { token } : {}),
      ...(body !== undefined ? { body } : {}),
    },
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

async function push(
  repo: Fixture,
  ref: string,
  oldOid: string,
  made: { objects: Parameters<typeof pushBody>[1]; commitOid: string },
): Promise<void> {
  const response = await call(
    "POST",
    `/${repo.owner.login}/${repo.name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(repo.owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref, oldOid, newOid: made.commitOid }],
        made.objects,
        "report-status",
      ),
    },
  );
  const report = new TextDecoder().decode(await response.arrayBuffer());
  expect(report).toContain(`ok ${ref}`);
}

// main with one commit and `branch` one commit ahead of it.
async function branches(repo: Fixture, branch: string): Promise<string> {
  const first = await simpleCommit("a.txt", "one\n", "first");
  await push(repo, "refs/heads/main", ZERO, first);
  const second = await simpleCommit(
    "a.txt",
    "two\n",
    "second",
    first.commitOid,
  );
  await push(repo, `refs/heads/${branch}`, ZERO, second);
  return second.commitOid;
}

describe("closing references", () => {
  it("finds the keywords GitHub uses", () => {
    expect(
      closingReferences(
        "Fixes #3, closes #4 and resolved: #5.\nfix #3 again; see #6; Closed #7",
      ),
    ).toEqual([3, 4, 5, 7]);
    expect(closingReferences("prefix#2 unfixes #8 closes#9")).toEqual([]);
    expect(closingReferences("we should not close\n#5 yet")).toEqual([]);
  });
});

describe("issues", () => {
  it("opens, edits, labels, assigns, closes and reopens", async () => {
    const repo = await fixture();
    expect(
      (await api("POST", repo, "/issues", repo.outsider, { title: "x" }))
        .status,
    ).toBe(404);
    expect(
      (await api("POST", repo, "/issues", null, { title: "x" })).status,
    ).toBe(401);

    const created = await api("POST", repo, "/issues", repo.reader, {
      title: "  Crash on start  ",
      body: "It crashes.",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      number: 1,
      title: "Crash on start",
      state: "open",
      author: repo.reader.login,
      labels: [],
      assignees: [],
      comments: 0,
    });
    // A reader cannot set labels or assignees.
    expect(
      (
        await api("POST", repo, "/issues", repo.reader, {
          title: "y",
          labels: ["bug"],
        })
      ).status,
    ).toBe(403);

    // Labels belong to the repository; writers manage them.
    expect(
      (
        await api("POST", repo, "/labels", repo.reader, {
          name: "bug",
          color: "d73a4a",
        })
      ).status,
    ).toBe(403);
    const bug = await api("POST", repo, "/labels", repo.writer, {
      name: "bug",
      color: "#D73A4A",
      description: "Something is broken",
    });
    expect(bug.status).toBe(201);
    expect(bug.body).toMatchObject({
      name: "bug",
      color: "d73a4a",
      description: "Something is broken",
    });
    expect(
      (
        await api("POST", repo, "/labels", repo.writer, {
          name: "BUG",
          color: "000000",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api("POST", repo, "/labels", repo.writer, {
          name: "a,b",
          color: "000000",
        })
      ).status,
    ).toBe(422);
    await api("POST", repo, "/labels", repo.writer, {
      name: "good first issue",
      color: "7057ff",
    });
    const recolored = await api(
      "PATCH",
      repo,
      `/labels/${encodeURIComponent("Good First Issue")}`,
      repo.writer,
      { color: "008672" },
    );
    expect(recolored.body).toMatchObject({
      name: "good first issue",
      color: "008672",
    });

    // The author edits; a writer labels and assigns.
    expect(
      (
        await api("PATCH", repo, "/issues/1", repo.reader, {
          labels: ["bug"],
        })
      ).status,
    ).toBe(403);
    const edited = await api("PATCH", repo, "/issues/1", repo.reader, {
      title: "Crash on start-up",
    });
    expect(edited.body).toMatchObject({ title: "Crash on start-up" });
    expect(
      (
        await api("PATCH", repo, "/issues/1", repo.writer, {
          labels: ["nope"],
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await api("PATCH", repo, "/issues/1", repo.writer, {
          assignees: [repo.outsider.login],
        })
      ).status,
    ).toBe(422);
    const labeled = await api("PATCH", repo, "/issues/1", repo.writer, {
      labels: ["BUG", "good first issue"],
      assignees: [repo.writer.login],
    });
    expect(labeled.status).toBe(200);
    expect(labeled.body).toMatchObject({
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "good first issue", color: "008672" },
      ],
      assignees: [repo.writer.login],
    });

    // Another user cannot edit someone else's issue.
    const second = await api("POST", repo, "/issues", repo.writer, {
      title: "Docs",
    });
    expect(second.body["number"]).toBe(2);
    expect(
      (
        await api("PATCH", repo, "/issues/2", repo.reader, {
          state: "closed",
        })
      ).status,
    ).toBe(403);

    const closed = await api("PATCH", repo, "/issues/1", repo.reader, {
      state: "closed",
      reason: "not_planned",
    });
    expect(closed.body).toMatchObject({
      state: "closed",
      closedBy: repo.reader.login,
      closeReason: "not_planned",
    });
    expect(
      (
        await api("PATCH", repo, "/issues/1", repo.reader, {
          reason: "completed",
        })
      ).status,
    ).toBe(422);
    const reopened = await api("PATCH", repo, "/issues/1", repo.reader, {
      state: "open",
    });
    expect(reopened.body["state"]).toBe("open");
    expect(reopened.body["closedBy"]).toBeUndefined();
    expect(reopened.body["closeReason"]).toBeUndefined();

    // Deleting a label takes it off the issues that carried it.
    expect((await api("DELETE", repo, "/labels/bug", repo.writer)).status).toBe(
      204,
    );
    expect(
      (await api("GET", repo, "/issues/1", repo.reader)).body["labels"],
    ).toEqual([expect.objectContaining({ name: "good first issue" })]);
    expect((await api("DELETE", repo, "/labels/bug", repo.writer)).status).toBe(
      404,
    );
    // Made again, it is a new label: the old issues do not carry it.
    await api("POST", repo, "/labels", repo.writer, {
      name: "Bug",
      color: "000000",
    });
    expect(
      (await api("GET", repo, "/issues/1", repo.reader)).body["labels"],
    ).toEqual([expect.objectContaining({ name: "good first issue" })]);
    expect(
      (await api("GET", repo, "/issues?labels=bug", repo.reader)).body[
        "issues"
      ],
    ).toEqual([]);

    // A closed issue's reason can be corrected.
    await api("PATCH", repo, "/issues/2", repo.writer, { state: "closed" });
    const corrected = await api("PATCH", repo, "/issues/2", repo.writer, {
      state: "closed",
      reason: "not_planned",
    });
    expect(corrected.body).toMatchObject({
      state: "closed",
      closeReason: "not_planned",
    });
    expect((await api("POST", repo, "/issues", repo.writer, null)).status).toBe(
      422,
    );
  });

  it("lists with filters and pages", async () => {
    const repo = await fixture();
    await api("POST", repo, "/labels", repo.writer, {
      name: "bug",
      color: "d73a4a",
    });
    for (let index = 1; index <= 5; index++)
      await api("POST", repo, "/issues", repo.writer, {
        title: `issue ${index}`,
        ...(index % 2 === 1 ? { labels: ["bug"] } : {}),
        ...(index === 4 ? { assignees: [repo.reader.login] } : {}),
      });
    await api("PATCH", repo, "/issues/5", repo.writer, { state: "closed" });

    const open = await api("GET", repo, "/issues", repo.reader);
    expect(
      (open.body["issues"] as { number: number }[]).map((i) => i.number),
    ).toEqual([4, 3, 2, 1]);
    const bugs = await api(
      "GET",
      repo,
      "/issues?state=all&labels=BUG",
      repo.reader,
    );
    expect(
      (bugs.body["issues"] as { number: number }[]).map((i) => i.number),
    ).toEqual([5, 3, 1]);
    const mine = await api(
      "GET",
      repo,
      `/issues?assignee=${repo.reader.login}`,
      repo.reader,
    );
    expect(
      (mine.body["issues"] as { number: number }[]).map((i) => i.number),
    ).toEqual([4]);
    const first = await api("GET", repo, "/issues?limit=2", repo.reader);
    expect(first.body["next"]).toBe(3);
    const rest = await api(
      "GET",
      repo,
      "/issues?limit=2&before=3",
      repo.reader,
    );
    expect(
      (rest.body["issues"] as { number: number }[]).map((i) => i.number),
    ).toEqual([2, 1]);
    expect(
      (await api("GET", repo, "/issues?state=merged", repo.reader)).status,
    ).toBe(422);
  });

  it("takes comments and lets their authors edit them", async () => {
    const repo = await fixture();
    await api("POST", repo, "/issues", repo.writer, { title: "Talk" });
    const first = await api("POST", repo, "/issues/1/comments", repo.reader, {
      body: "Me too",
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      author: repo.reader.login,
      authorKind: "human",
      body: "Me too",
    });
    await api("POST", repo, "/issues/1/comments", repo.writer, {
      body: "Looking",
    });
    expect(
      (
        await api("POST", repo, "/issues/1/comments", repo.writer, {
          body: " ",
        })
      ).status,
    ).toBe(422);
    expect(
      (await api("GET", repo, "/issues/1", repo.reader)).body,
    ).toMatchObject({ comments: 2 });
    const page = await api(
      "GET",
      repo,
      "/issues/1/comments?limit=1",
      repo.reader,
    );
    expect(page.body["comments"]).toEqual([
      expect.objectContaining({ body: "Me too" }),
    ]);
    const next = page.body["next"] as string;
    expect(next).toBe(first.body["id"]);
    const rest = await api(
      "GET",
      repo,
      `/issues/1/comments?after=${next}`,
      repo.reader,
    );
    expect(rest.body).toMatchObject({
      comments: [expect.objectContaining({ body: "Looking" })],
      next: null,
    });

    const id = first.body["id"] as string;
    expect(
      (
        await api("PATCH", repo, `/issues/1/comments/${id}`, repo.writer, {
          body: "edited",
        })
      ).status,
    ).toBe(403);
    const edited = await api(
      "PATCH",
      repo,
      `/issues/1/comments/${id}`,
      repo.reader,
      { body: "Me too, on 1.2" },
    );
    expect(edited.body).toMatchObject({ body: "Me too, on 1.2" });
    expect(edited.body["updatedAt"]).toBeTypeOf("string");
    expect(
      (
        await api(
          "PATCH",
          repo,
          `/issues/1/comments/${"x".repeat(600)}`,
          repo.reader,
          { body: "x" },
        )
      ).status,
    ).toBe(404);
  });

  it("refuses writes with a read-only token", async () => {
    const repo = await fixture("public");
    const minted = await call("POST", "/api/user/tokens", {
      token: repo.outsider.token,
      body: { label: "ro", scope: "read" },
    });
    const { token } = (await minted.json()) as { token: string };
    expect(
      (await api("POST", repo, "/issues", token, { title: "x" })).status,
    ).toBe(403);
    // Any signed-in user may open an issue on a public repository.
    expect(
      (await api("POST", repo, "/issues", repo.outsider, { title: "x" }))
        .status,
    ).toBe(201);
  });

  it("shares numbers with pull requests and is closed by a merge", async () => {
    const repo = await fixture();
    await branches(repo, "topic");
    const issue = await api("POST", repo, "/issues", repo.reader, {
      title: "Wrong text",
    });
    expect(issue.body["number"]).toBe(1);
    const other = await api("POST", repo, "/issues", repo.reader, {
      title: "Won't fix",
    });
    await api("PATCH", repo, "/issues/2", repo.writer, {
      state: "closed",
      reason: "not_planned",
    });
    const pull = await api("POST", repo, "/pulls", repo.writer, {
      title: "Fix the text",
      body: "Fixes #1. Closes #2 and resolves #99.",
      head: "topic",
    });
    expect(pull.status).toBe(201);
    expect(pull.body["number"]).toBe(3);
    // The numbers are not interchangeable.
    expect((await api("GET", repo, "/issues/3", repo.reader)).status).toBe(404);
    expect((await api("GET", repo, "/pulls/1", repo.reader)).status).toBe(404);
    expect(other.body["number"]).toBe(2);
    const next = await api("POST", repo, "/issues", repo.reader, {
      title: "after",
    });
    expect(next.body["number"]).toBe(4);

    const merged = await api("PUT", repo, "/pulls/3/merge", repo.writer, {});
    expect(merged.status).toBe(200);
    const fixed = await api("GET", repo, "/issues/1", repo.reader);
    expect(fixed.body).toMatchObject({
      state: "closed",
      closedBy: repo.writer.login,
      closeReason: "completed",
      closedByPull: 3,
    });
    // An issue already closed keeps how it was closed.
    expect(
      (await api("GET", repo, "/issues/2", repo.reader)).body,
    ).toMatchObject({ closeReason: "not_planned" });

    const events = await api(
      "GET",
      repo,
      "/events?after=0&types=issue",
      repo.reader,
    );
    expect(
      (events.body["events"] as { action: string; number: number }[]).map(
        (event) => [event.action, event.number],
      ),
    ).toEqual([
      ["opened", 1],
      ["opened", 2],
      ["closed", 2],
      ["opened", 4],
      ["closed", 1],
    ]);
  });

  it("is closed by a pull request merged outside ore", async () => {
    const repo = await fixture();
    const first = await simpleCommit("a.txt", "one\n", "first");
    await push(repo, "refs/heads/main", ZERO, first);
    const second = await simpleCommit(
      "a.txt",
      "two\n",
      "second",
      first.commitOid,
    );
    await push(repo, "refs/heads/topic", ZERO, second);
    await api("POST", repo, "/issues", repo.reader, { title: "bug" });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Closes #1",
      head: "topic",
    });
    // Merged locally and pushed: main fast-forwards to the head.
    await push(repo, "refs/heads/main", first.commitOid, second);
    expect(
      (await api("GET", repo, "/pulls/2", repo.reader)).body["state"],
    ).toBe("merged");
    const issue = await api("GET", repo, "/issues/1", repo.reader);
    expect(issue.body).toMatchObject({ state: "closed", closedByPull: 2 });
    expect(issue.body["closedBy"]).toBeUndefined();
  });

  it("closes nothing when merged into another branch", async () => {
    const repo = await fixture();
    const topic = await branches(repo, "release");
    const feature = await simpleCommit("b.txt", "b\n", "feature", topic);
    await push(repo, "refs/heads/feature", ZERO, feature);
    await api("POST", repo, "/issues", repo.reader, { title: "bug" });
    await api("POST", repo, "/pulls", repo.writer, {
      title: "Fixes #1",
      head: "feature",
      base: "release",
    });
    expect(
      (await api("PUT", repo, "/pulls/2/merge", repo.writer, {})).status,
    ).toBe(200);
    expect(
      (await api("GET", repo, "/issues/1", repo.reader)).body["state"],
    ).toBe("open");
  });
});
