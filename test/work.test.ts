// "Your work": issues and pull requests a user opened, is assigned to or
// is asked to review, across repositories, kept from the event queue and
// checked against the records when read.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName, type WorkEntry } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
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

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

interface WorkPage {
  counts: { open: number; closed: number };
  items: {
    repo: string;
    kind: string;
    number: number;
    title: string;
    state: string;
    draft: boolean;
    roles: string[];
  }[];
  next: string | null;
}

async function work(user: TestUser, query = ""): Promise<WorkPage> {
  const response = await call("GET", `/api/user/work${query}`, {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as WorkPage;
}

async function deliver(owner: string, name: string): Promise<void> {
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
  );
}

// Delivers the repository's events until the user's stored list holds
// what `ready` wants.
async function listWhen(
  user: TestUser,
  owner: string,
  name: string,
  ready: (list: WorkEntry[]) => boolean,
): Promise<WorkEntry[]> {
  return waitFor(async () => {
    await deliver(owner, name);
    const list = await catalog.getWork(user.login);
    return ready(list) ? list : undefined;
  });
}

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
) {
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

describe("your work", () => {
  it("lists issues opened and assigned, and drops what no longer holds", async () => {
    const [owner, writer] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    await call("PUT", `${api}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const opened = (await (
      await call("POST", `${api}/issues`, {
        token: owner.token,
        body: { title: "Broken build" },
      })
    ).json()) as { number: number };
    await listWhen(owner, owner.login, name, (list) => list.length === 1);
    expect((await work(owner)).items).toMatchObject([
      {
        repo,
        kind: "issue",
        number: opened.number,
        title: "Broken build",
        state: "open",
        roles: ["author"],
      },
    ]);

    // Assigned: the assignee's list has it too.
    await call("PATCH", `${api}/issues/${opened.number}`, {
      token: owner.token,
      body: { assignees: [writer.login] },
    });
    const writerList = await listWhen(
      writer,
      owner.login,
      name,
      (list) => list.length === 1,
    );
    expect(
      (await work(writer, "?role=assignee")).items.map((item) => item.roles),
    ).toEqual([["assignee"]]);
    expect((await work(writer, "?role=author")).items).toEqual([]);

    // A comment is activity: the entry moves to its time.
    const first = (
      await listWhen(
        owner,
        owner.login,
        name,
        (list) => list[0]!.at >= (writerList[0]?.at ?? ""),
      )
    )[0]!.at;
    await call("POST", `${api}/issues/${opened.number}/comments`, {
      token: writer.token,
      body: { body: "On it" },
    });
    await listWhen(owner, owner.login, name, (list) => list[0]!.at > first);

    // Unassigned: the stale entry is dropped when read, and from the list.
    await call("PATCH", `${api}/issues/${opened.number}`, {
      token: owner.token,
      body: { assignees: [] },
    });
    await deliver(owner.login, name);
    expect((await work(writer)).items).toEqual([]);
    expect(await catalog.getWork(writer.login)).toEqual([]);

    // Closed: under closed, not open.
    await call("PATCH", `${api}/issues/${opened.number}`, {
      token: owner.token,
      body: { state: "closed" },
    });
    await listWhen(
      owner,
      owner.login,
      name,
      (list) => list[0]?.state === "closed",
    );
    expect((await work(owner)).items).toEqual([]);
    const closed = await work(owner, "?state=closed");
    expect(closed.items.map((item) => item.state)).toEqual(["closed"]);
    expect(closed.counts).toEqual({ open: 0, closed: 1 });
  });

  it("lists review requests until the reviewer reviews", async () => {
    const [owner, reviewer] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    await call("PUT", `${api}/collaborators/${reviewer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "Faster clone", head: "topic", draft: true },
      })
    ).json()) as { number: number };
    await call("PATCH", `${api}/pulls/${pull.number}`, {
      token: owner.token,
      body: { reviewers: [reviewer.login] },
    });
    await listWhen(reviewer, owner.login, name, (list) => list.length === 1);
    expect((await work(reviewer, "?kind=pull")).items).toMatchObject([
      { kind: "pull", number: pull.number, draft: true, roles: ["reviewer"] },
    ]);
    expect((await work(reviewer, "?kind=issue")).items).toEqual([]);
    expect((await work(owner, "?kind=pull")).items).toMatchObject([
      { roles: ["author"] },
    ]);

    // Reviewing takes the request away.
    expect(
      (
        await call("POST", `${api}/pulls/${pull.number}/reviews`, {
          token: reviewer.token,
          body: { event: "comment", body: "Looks fine" },
        })
      ).status,
    ).toBe(201);
    await listWhen(reviewer, owner.login, name, (list) => list.length === 0);
    expect((await work(reviewer)).items).toEqual([]);
  });

  it("hides repositories the user can no longer read, and pages", async () => {
    const [owner, writer] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const api = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${api}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    for (const title of ["One", "Two", "Three"])
      await call("POST", `${api}/issues`, {
        token: writer.token,
        body: { title },
      });
    await listWhen(writer, owner.login, name, (list) => list.length === 3);
    const all = await work(writer);
    expect(all.items.map((item) => item.title)).toEqual([
      "Three",
      "Two",
      "One",
    ]);
    expect(all.next).toBeNull();

    // Removed from the repository: hidden, kept in case access returns.
    await call("DELETE", `${api}/collaborators/${writer.login}`, {
      token: owner.token,
    });
    const hidden = await work(writer);
    expect(hidden.items).toEqual([]);
    // Not counted either.
    expect(hidden.counts).toEqual({ open: 0, closed: 0 });
    expect(await catalog.getWork(writer.login)).toHaveLength(3);

    // Deleted: its entries go from the list.
    expect((await call("DELETE", api, { token: owner.token })).status).toBe(
      204,
    );
    expect((await work(writer)).items).toEqual([]);
    expect(await catalog.getWork(writer.login)).toEqual([]);

    // Bad queries are refused; signed out is 401.
    for (const query of ["?kind=x", "?role=x", "?state=x", "?before=x"])
      expect(
        (await call("GET", `/api/user/work${query}`, { token: writer.token }))
          .status,
      ).toBe(422);
    expect((await call("GET", "/api/user/work")).status).toBe(401);
  });

  it("shows the page to a signed-in user", async () => {
    const user = await createUser();
    const login = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new TextEncoder().encode(
        new URLSearchParams({ token: user.token }).toString(),
      ),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const page = await call("GET", "/work", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Your work");
    expect(html).toContain("Review requests");
  });
});
