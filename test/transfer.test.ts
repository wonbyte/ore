// Issue transfers: an issue moves between repositories of one owner with
// its text, comments, reactions, matching labels and readable assignees;
// the original points at the copy and takes no more writes; a copy whose
// transfer stopped before the original recorded it stays hidden.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { recordTimelines } from "../src/events/timeline";
import { StrataClient } from "../src/catalog/stratadb";
import {
  BASE,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";
const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function ok(response: Response, status = 200): Promise<unknown> {
  if (response.status !== status)
    throw new Error(`${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

async function newIssue(user: TestUser, repo: string, body: object) {
  return (await ok(
    await call("POST", `/api/repos/${repo}/issues`, {
      token: user.token,
      body,
    }),
    201,
  )) as { number: number };
}

interface IssueView {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: { name: string }[];
  assignees: string[];
  comments: number;
  milestone: unknown;
  reactions?: Record<string, string[]>;
  transferred?: boolean;
  transferredTo?: { owner: string; name: string; number: number };
  transferredFrom?: { owner: string; name: string; number: number };
}

describe("issue transfers", () => {
  it("moves an issue with its comments, labels and reactions", async () => {
    const [owner, writer] = await Promise.all([createUser(), createUser()]);
    const [a, b] = await Promise.all([
      createRepo(owner, undefined, { visibility: "public" }),
      createRepo(owner, undefined, { visibility: "public" }),
    ]);
    const from = `${owner.login}/${a}`;
    const to = `${owner.login}/${b}`;
    await ok(
      await call("PUT", `/api/repos/${from}/collaborators/${writer.login}`, {
        token: owner.token,
        body: { role: "write" },
      }),
    );
    for (const [repo, name] of [
      [from, "bug"],
      [from, "only-here"],
      [to, "Bug"],
    ] as const)
      await ok(
        await call("POST", `/api/repos/${repo}/labels`, {
          token: owner.token,
          body: { name, color: "d73a4a" },
        }),
        201,
      );
    await ok(
      await call("POST", `/api/repos/${from}/milestones`, {
        token: owner.token,
        body: { title: "v1" },
      }),
      201,
    );
    const { number } = await newIssue(owner, from, {
      title: "Move me",
      body: "the text",
      labels: ["bug", "only-here"],
      assignees: [writer.login],
      milestone: "v1",
    });
    for (const [user, text] of [
      [owner, "first"],
      [writer, "second"],
    ] as const)
      await ok(
        await call("POST", `/api/repos/${from}/issues/${number}/comments`, {
          token: user.token,
          body: { body: text },
        }),
        201,
      );
    await ok(
      await call("PUT", `/api/repos/${from}/issues/${number}/reactions/+1`, {
        token: writer.token,
      }),
    );
    await ok(
      await call("PUT", `/api/repos/${from}/issues/${number}/pin`, {
        token: owner.token,
      }),
    );

    const repoARecord = await catalog.getRepo(owner.login, a);
    await catalog.addThreadSubscriber(
      repoARecord!,
      "issue",
      number,
      writer.login,
    );

    // The writer cannot write the other repository.
    expect(
      (
        await call("POST", `/api/repos/${from}/issues/${number}/transfer`, {
          token: writer.token,
          body: { name: b },
        })
      ).status,
    ).toBe(403);
    const moved = (await ok(
      await call("POST", `/api/repos/${from}/issues/${number}/transfer`, {
        token: owner.token,
        body: { name: b },
      }),
      201,
    )) as { owner: string; name: string; number: number };
    expect(moved).toMatchObject({ owner: owner.login, name: b });

    const copy = (await ok(
      await call("GET", `/api/repos/${to}/issues/${moved.number}`),
    )) as IssueView;
    expect(copy).toMatchObject({
      title: "Move me",
      body: "the text",
      author: owner.login,
      assignees: [writer.login],
      comments: 2,
      milestone: null,
      transferredFrom: { owner: owner.login, name: a, number },
    });
    expect(copy.labels.map((label) => label.name)).toEqual(["Bug"]);
    expect(copy.reactions?.["+1"]).toEqual([writer.login]);
    const comments = (await ok(
      await call("GET", `/api/repos/${to}/issues/${moved.number}/comments`),
    )) as { comments: { author: string; body: string }[] };
    expect(
      comments.comments.map((comment) => [comment.author, comment.body]),
    ).toEqual([
      [owner.login, "first"],
      [writer.login, "second"],
    ]);

    // The original points at the copy, is off the list and takes nothing.
    const original = (await ok(
      await call("GET", `/api/repos/${from}/issues/${number}`),
    )) as IssueView;
    expect(original.transferred).toBe(true);
    expect(original.transferredTo).toEqual(moved);
    const list = (await ok(
      await call("GET", `/api/repos/${from}/issues?state=all`),
    )) as { issues: { number: number }[] };
    expect(list.issues.map((issue) => issue.number)).not.toContain(number);
    expect(
      (
        await call("POST", `/api/repos/${from}/issues/${number}/comments`, {
          token: owner.token,
          body: { body: "too late" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("PATCH", `/api/repos/${from}/issues/${number}`, {
          token: owner.token,
          body: { title: "renamed" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("POST", `/api/repos/${from}/issues/${number}/transfer`, {
          token: owner.token,
          body: { name: b },
        })
      ).status,
    ).toBe(409);
    const repoA = (await ok(await call("GET", `/api/repos/${from}`))) as {
      pinnedIssues: number[];
    };
    expect(repoA.pinnedIssues).toEqual([]);
    const milestones = (await ok(
      await call("GET", `/api/repos/${from}/milestones?state=all`),
    )) as { milestones: { open: number }[] };
    expect(milestones.milestones[0]?.open).toBe(0);

    // The copy's timeline has the move, after what came before it.
    const events = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, b)),
      );
      const { events } = (await ok(
        await call("GET", `/api/repos/${to}/issues/${moved.number}/timeline`),
      )) as { events: { action: string; at: string }[] };
      return events.some((each) => each.action === "transferred")
        ? events
        : undefined;
    });
    expect(events.at(-1)?.action).toBe("transferred");

    // Its subscribers who can read the new repository follow it.
    const repoBRecord = await catalog.getRepo(owner.login, b);
    expect(
      await catalog.getThreadSubscribers(repoBRecord!, "issue", moved.number),
    ).toContain(writer.login);
    // An entry of what happened before the move, recorded only now, is
    // forwarded to the copy.
    const late = new Date(Date.parse(events[0]!.at) - 1000).toISOString();
    await recordTimelines(catalog, [
      {
        type: "issue",
        action: "labeled",
        owner: owner.login,
        repo: a,
        generation: repoARecord!.generation,
        number,
        by: owner.login,
        at: late,
        labels: ["late"],
        requestId: "test",
      },
    ]);
    const forwarded = await catalog.getTimeline(
      repoBRecord!,
      "issue",
      moved.number,
    );
    expect(forwarded.some((entry) => entry.at === late)).toBe(true);
  });

  it("gives up a transfer whose freeze expired, and pins nothing frozen", async () => {
    const owner = await createUser();
    const [a, b] = await Promise.all([createRepo(owner), createRepo(owner)]);
    const repoA = (await catalog.getRepo(owner.login, a))!;
    const repoB = (await catalog.getRepo(owner.login, b))!;
    const { number } = await newIssue(owner, `${owner.login}/${a}`, {
      title: "frozen",
    });
    const freeze = (at: string) =>
      catalog.updateIssue(
        repoA,
        number,
        (current) => ({
          ...current,
          transferring: { id: "t1", at, by: owner.login },
        }),
        { touch: false, transfer: "t1" },
      );
    await freeze(new Date().toISOString());
    // Frozen: no pin, no comment.
    expect(
      (
        await call(
          "PUT",
          `/api/repos/${owner.login}/${a}/issues/${number}/pin`,
          {
            token: owner.token,
          },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          "POST",
          `/api/repos/${owner.login}/${a}/issues/${number}/comments`,
          { token: owner.token, body: { body: "hi" } },
        )
      ).status,
    ).toBe(409);
    // Expired: writes come in again, and the transfer may not record.
    await freeze(new Date(Date.now() - 11 * 60_000).toISOString());
    await ok(
      await call(
        "POST",
        `/api/repos/${owner.login}/${a}/issues/${number}/comments`,
        { token: owner.token, body: { body: "after" } },
      ),
      201,
    );
    await expect(
      catalog.recordTransfer(repoA, number, "t1", {
        owner: owner.login,
        name: b,
        generation: repoB.generation,
        number: 1,
        at: new Date().toISOString(),
        by: owner.login,
      }),
    ).rejects.toMatchObject({ status: 409 });
    // Too many comments to move in one request.
    await catalog.updateIssue(
      repoA,
      number,
      (current) => ({ ...current, comments: 251 }),
      { transfer: "t1" },
    );
    expect(
      (
        await call(
          "POST",
          `/api/repos/${owner.login}/${a}/issues/${number}/transfer`,
          { token: owner.token, body: { name: b } },
        )
      ).status,
    ).toBe(422);
  });

  it("refuses moves across owners, to public from private, or in place", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const secret = await createRepo(owner);
    const secret2 = await createRepo(owner);
    const open = await createRepo(owner, undefined, { visibility: "public" });
    const theirs = await createRepo(other, undefined, {
      visibility: "public",
    });
    const { number } = await newIssue(owner, `${owner.login}/${secret}`, {
      title: "private",
    });
    const transfer = (body: object) =>
      call(
        "POST",
        `/api/repos/${owner.login}/${secret}/issues/${number}/transfer`,
        { token: owner.token, body },
      );
    expect((await transfer({ name: open })).status).toBe(422);
    expect((await transfer({ name: secret })).status).toBe(422);
    expect((await transfer({ owner: other.login, name: theirs })).status).toBe(
      422,
    );
    expect((await transfer({ name: "no-such-repo" })).status).toBe(404);
    expect((await transfer({})).status).toBe(422);
    // A pull request number is not an issue.
    expect(
      (
        await call(
          "POST",
          `/api/repos/${owner.login}/${secret}/issues/999/transfer`,
          { token: owner.token, body: { name: secret2 } },
        )
      ).status,
    ).toBe(404);
  });

  it("tells where it went only to readers of the other repository", async () => {
    const owner = await createUser();
    const open = await createRepo(owner, undefined, { visibility: "public" });
    const secret = await createRepo(owner);
    const { number } = await newIssue(owner, `${owner.login}/${open}`, {
      title: "going private",
    });
    const moved = (await ok(
      await call(
        "POST",
        `/api/repos/${owner.login}/${open}/issues/${number}/transfer`,
        { token: owner.token, body: { name: secret } },
      ),
      201,
    )) as { number: number };
    const anonymous = (await ok(
      await call("GET", `/api/repos/${owner.login}/${open}/issues/${number}`),
    )) as IssueView;
    expect(anonymous.transferred).toBe(true);
    expect(anonymous.transferredTo).toBeUndefined();
    const own = (await ok(
      await call("GET", `/api/repos/${owner.login}/${open}/issues/${number}`, {
        token: owner.token,
      }),
    )) as IssueView;
    expect(own.transferredTo).toEqual({
      owner: owner.login,
      name: secret,
      number: moved.number,
    });
  });

  it("hides a copy until its original records the move", async () => {
    const owner = await createUser();
    const [a, b] = await Promise.all([createRepo(owner), createRepo(owner)]);
    const [repoA, repoB] = await Promise.all([
      catalog.getRepo(owner.login, a),
      catalog.getRepo(owner.login, b),
    ]);
    const { number } = await newIssue(owner, `${owner.login}/${a}`, {
      title: "half moved",
    });
    const now = new Date().toISOString();
    const stage = (id: string) =>
      catalog.createIssue(repoB!, {
        title: "half moved",
        body: "",
        state: "open",
        author: owner.login,
        labels: [],
        assignees: [],
        comments: 0,
        createdAt: now,
        updatedAt: now,
        pendingTransfer: id,
        transferredFrom: {
          owner: owner.login,
          name: a,
          generation: repoA!.generation,
          number,
          at: now,
          by: owner.login,
        },
      });
    const orphan = await stage("orphan");
    const recorded = await stage("recorded");
    const get = (n: number) =>
      call("GET", `/api/repos/${owner.login}/${b}/issues/${n}`, {
        token: owner.token,
      });
    expect((await get(orphan.number)).status).toBe(404);
    // The original records the second copy: reading it completes it.
    await catalog.updateIssue(
      repoA!,
      number,
      (current) => ({
        ...current,
        transferred: {
          owner: owner.login,
          name: b,
          generation: repoB!.generation,
          number: recorded.number,
          at: now,
          by: owner.login,
        },
      }),
      { transfer: "recorded" },
    );
    expect((await get(recorded.number)).status).toBe(200);
    expect(
      (await catalog.getIssue(repoB!, recorded.number))?.pendingTransfer,
    ).toBeUndefined();
    expect((await get(orphan.number)).status).toBe(404);
    const list = (await ok(
      await call("GET", `/api/repos/${owner.login}/${b}/issues?state=all`, {
        token: owner.token,
      }),
    )) as { issues: { number: number }[] };
    expect(list.issues.map((issue) => issue.number)).toEqual([recorded.number]);
  });

  it("answers the web form", async () => {
    const owner = await createUser();
    const [a, b] = await Promise.all([createRepo(owner), createRepo(owner)]);
    const { number } = await newIssue(owner, `${owner.login}/${a}`, {
      title: "by form",
    });
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = (repo: string) =>
      call("POST", `/${owner.login}/${a}/issues/${number}/transfer`, {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ csrf, repo }).toString(),
      });
    const refused = await form(a);
    expect(refused.headers.get("location")).toContain("error=transfer-refused");
    const done = await form(b);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toMatch(
      new RegExp(`^/${owner.login}/${b}/issues/[0-9]+$`),
    );
  });
});
