// Importing a GitHub repository's issues and pull requests
// (src/imports/github.ts): a fake of GitHub's REST API stands in for the
// global fetch, and the scheduled handler's minute (runGithubImports) is
// called directly until the import ends.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import {
  cutBytes,
  parseGithubSource,
  runGithubImports,
} from "../src/imports/github";
import { requestLogger } from "../src/log";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const logger = requestLogger("test");
// Assembled here so no scanner takes it for a real token.
const TOKEN = ["ghp", "fakeimporttoken0123456789"].join("_");

interface FakeRepo {
  labels: object[];
  milestones: object[];
  pulls: object[];
  issues: object[];
  comments: object[];
  private?: boolean;
  issuesOff?: boolean;
}

// GitHub's pages, two records a page whatever per_page asks, so the import
// follows Link headers. Requests are recorded for the tests to look at.
class FakeGithub {
  readonly repos = new Map<string, FakeRepo>();
  readonly requests: { url: string; auth: string | null }[] = [];
  rateLimited = 0;
  secondaryLimited = 0;

  fetch(passThrough: typeof fetch): typeof fetch {
    return async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.host !== "api.github.com") return passThrough(request);
      const auth = request.headers.get("authorization");
      this.requests.push({ url: url.pathname + url.search, auth });
      if (this.rateLimited > 0) {
        this.rateLimited -= 1;
        return new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
          },
        });
      }
      const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
      const repo = match
        ? this.repos.get(`${match[1]}/${match[2]}`)
        : undefined;
      if (repo === undefined || (repo.private && auth !== `Bearer ${TOKEN}`))
        return Response.json({ message: "Not Found" }, { status: 404 });
      const rest = match?.[3];
      if (rest === undefined) return Response.json({ private: !!repo.private });
      if (this.secondaryLimited > 0) {
        this.secondaryLimited -= 1;
        return Response.json(
          { message: "You have exceeded a secondary rate limit." },
          { status: 403 },
        );
      }
      const onePull = /^pulls\/(\d+)$/.exec(rest);
      if (onePull !== null) {
        const found = repo.pulls.find(
          (pull) => (pull as { number: number }).number === Number(onePull[1]),
        );
        return found === undefined
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : Response.json(found);
      }
      const issueComments = /^issues\/(\d+)\/comments$/.exec(rest);
      const all: Record<string, object[]> = {
        labels: repo.labels,
        milestones: repo.milestones,
        pulls: repo.pulls,
        issues: [...repo.issues, ...repo.pulls.map(asIssueItem)],
        "issues/comments": repo.comments,
      };
      if ((rest === "issues" || rest === "issues/comments") && repo.issuesOff)
        return Response.json(
          { message: "Issues are disabled" },
          { status: 410 },
        );
      let items =
        issueComments !== null
          ? repo.comments.filter((comment) =>
              (comment as { issue_url: string }).issue_url.endsWith(
                `/issues/${issueComments[1]}`,
              ),
            )
          : all[rest];
      if (items === undefined)
        return Response.json({ message: "Not Found" }, { status: 404 });
      const number = (item: object) =>
        (item as { number?: number }).number ?? 0;
      const updated = (item: object) => {
        const { updated_at, created_at } = item as {
          updated_at?: string;
          created_at?: string;
        };
        return updated_at ?? created_at ?? "";
      };
      const since = url.searchParams.get("since");
      if (since !== null)
        items = items.filter((item) => updated(item) >= since);
      if (url.searchParams.get("sort") === "updated")
        items = [...items].sort((a, b) =>
          updated(a) < updated(b) ? -1 : updated(a) > updated(b) ? 1 : 0,
        );
      else if (url.searchParams.get("direction") === "desc")
        items = [...items].sort((a, b) => number(b) - number(a));
      else if (rest === "issues" || rest === "pulls")
        items = [...items].sort((a, b) => number(a) - number(b));
      const size = Math.min(2, Number(url.searchParams.get("per_page") ?? 30));
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = items.slice((page - 1) * size, page * size);
      const headers = new Headers();
      if (page * size < items.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.set("link", `<${next.href}>; rel="next"`);
      }
      return Response.json(slice, { headers });
    };
  }
}

function asIssueItem(pull: object): object {
  const { number, title, html_url, updated_at } = pull as {
    number: number;
    title: string;
    html_url: string;
    updated_at: string;
  };
  return { number, title, html_url, updated_at, pull_request: { url: "x" } };
}

const fake = new FakeGithub();

beforeEach(() => {
  vi.stubGlobal("fetch", fake.fetch(globalThis.fetch.bind(globalThis)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function demoRepo(source: string): FakeRepo {
  const html = (path: string) => `https://github.com/${source}/${path}`;
  return {
    labels: [
      { name: "bug", color: "D73A4A", description: "Something is broken" },
      { name: "needs, triage", color: "nope", description: "line\nbreak" },
      { name: "docs", color: "0075ca", description: "" },
    ],
    milestones: [
      {
        number: 1,
        title: "v1.0",
        description: "First release",
        state: "open",
        due_on: "2027-01-31T08:00:00Z",
        created_at: "2026-01-01T00:00:00Z",
      },
    ],
    pulls: [
      {
        number: 1,
        title: "Add the parser",
        body: "Closes #2",
        state: "closed",
        user: { login: "octocat" },
        html_url: html("pull/1"),
        head: { ref: "parser", sha: "a".repeat(40) },
        base: { ref: "main" },
        created_at: "2026-02-01T00:00:00Z",
        updated_at: "2026-02-03T00:00:00Z",
        closed_at: "2026-02-03T00:00:00Z",
        merged_at: "2026-02-03T00:00:00Z",
        merge_commit_sha: "b".repeat(40),
      },
      {
        number: 3,
        title: "Work in progress",
        body: null,
        state: "open",
        user: { login: "hubot" },
        html_url: html("pull/3"),
        head: { ref: "wip", sha: "c".repeat(40) },
        base: { ref: "main" },
        created_at: "2026-03-01T00:00:00Z",
        updated_at: "2026-03-02T00:00:00Z",
        closed_at: null,
        merged_at: null,
        merge_commit_sha: null,
      },
    ],
    issues: [
      {
        number: 2,
        title: "Parser crashes",
        body: "It crashes on empty input.",
        state: "closed",
        state_reason: "completed",
        user: { login: "octocat" },
        html_url: html("issues/2"),
        labels: [{ name: "bug" }, { name: "needs, triage" }],
        milestone: { title: "v1.0" },
        created_at: "2026-01-15T00:00:00Z",
        updated_at: "2026-02-03T00:00:00Z",
        closed_at: "2026-02-03T00:00:00Z",
      },
      {
        number: 4,
        title: "Document the CLI",
        body: "x".repeat(40 * 1024),
        state: "open",
        user: { login: "mona" },
        html_url: html("issues/4"),
        labels: [{ name: "docs" }],
        created_at: "2026-04-01T00:00:00Z",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ],
    comments: [
      {
        id: 101,
        issue_url: `https://api.github.com/repos/${source}/issues/2`,
        html_url: html("issues/2#issuecomment-101"),
        user: { login: "hubot" },
        body: "Reproduced.",
        created_at: "2026-01-16T00:00:00Z",
      },
      {
        id: 102,
        issue_url: `https://api.github.com/repos/${source}/issues/3`,
        html_url: html("pull/3#issuecomment-102"),
        user: { login: "octocat" },
        body: "Looks good so far.",
        created_at: "2026-03-01T12:00:00Z",
      },
      {
        id: 103,
        issue_url: `https://api.github.com/repos/${source}/issues/2`,
        html_url: html("issues/2#issuecomment-103"),
        user: { login: "mona" },
        body: "Fixed in #1.",
        created_at: "2026-02-03T00:00:00Z",
      },
    ],
  };
}

async function runUntilDone(owner: string, name: string) {
  for (let minute = 0; minute < 40; minute++) {
    await runGithubImports(env, catalog, logger);
    const view = await importView(owner, name);
    if (view?.state !== "running") return view;
  }
  throw new Error("the import did not end");
}

type ImportView = {
  state: string;
  phase: string;
  source: string;
  token: boolean;
  highest: number;
  counts: Record<string, number>;
  error?: string;
  notBefore?: string;
};

async function importView(owner: string, name: string, token?: string) {
  const user = token ?? owners.get(owner) ?? "";
  const response = await call(
    "GET",
    `/api/repos/${owner}/${name}/import/github`,
    {
      token: user,
    },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { import: ImportView | null }).import;
}

const owners = new Map<string, string>();

async function setup(fakeSource: FakeRepo | null = null) {
  const user = await createUser();
  owners.set(user.login, user.token);
  const name = await createRepo(user);
  const source = `gh-${user.login}/demo`;
  fake.repos.set(source, fakeSource ?? demoRepo(source));
  return { user, name, source };
}

function start(user: TestUser, name: string, body: unknown) {
  return call("POST", `/api/repos/${user.login}/${name}/import/github`, {
    token: user.token,
    body,
  });
}

describe("GitHub sources", () => {
  it("are owner/name or a github.com URL", () => {
    expect(parseGithubSource("octo/demo")).toBe("octo/demo");
    expect(parseGithubSource("https://github.com/octo/demo.git")).toBe(
      "octo/demo",
    );
    expect(parseGithubSource("https://github.com/octo/demo/")).toBe(
      "octo/demo",
    );
    expect(parseGithubSource("https://gitlab.com/octo/demo")).toBeNull();
    expect(parseGithubSource("octo/demo/issues")).toBeNull();
    expect(parseGithubSource("octo/..")).toBeNull();
    expect(parseGithubSource("-octo/demo")).toBeNull();
  });

  it("cuts long text on a character boundary", () => {
    const cut = cutBytes("é".repeat(100), 120);
    expect(new TextEncoder().encode(cut).byteLength).toBeLessThanOrEqual(120);
    expect(cut).toContain("full text is on GitHub");
    expect(cut).not.toContain("�");
    expect(cutBytes("short", 120)).toBe("short");
  });
});

describe("GitHub import", () => {
  it("brings labels, milestones, issues, pull requests and comments", async () => {
    const { user, name, source } = await setup();
    const started = await start(user, name, { source, token: TOKEN });
    expect(started.status).toBe(202);
    const body = (await started.json()) as { import: ImportView };
    expect(body.import).toMatchObject({
      state: "running",
      phase: "labels",
      source,
      token: true,
      highest: 4,
    });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(fake.requests.at(-1)?.auth).toBe(`Bearer ${TOKEN}`);

    // Opened on GitHub after the import started: left out.
    fake.repos.get(source)?.issues.push({
      number: 5,
      title: "Too late",
      state: "open",
      user: { login: "late" },
      html_url: `https://github.com/${source}/issues/5`,
      created_at: "2026-05-01T00:00:00Z",
      updated_at: "2026-05-01T00:00:00Z",
    });
    // Opened on ore meanwhile: numbered after GitHub's.
    const local = await call(
      "POST",
      `/api/repos/${user.login}/${name}/issues`,
      {
        token: user.token,
        body: { title: "Opened on ore" },
      },
    );
    expect(local.status).toBe(201);
    expect(((await local.json()) as { number: number }).number).toBe(5);

    const done = await runUntilDone(user.login, name);
    expect(done).toMatchObject({
      state: "done",
      token: false,
      counts: {
        labels: 3,
        milestones: 1,
        issues: 2,
        pulls: 2,
        comments: 3,
        skipped: 1,
      },
    });

    const labels = (await (
      await call("GET", `/api/repos/${user.login}/${name}/labels`, {
        token: user.token,
      })
    ).json()) as {
      labels: { name: string; color: string; description: string }[];
    };
    expect(labels.labels.map((label) => label.name).sort()).toEqual([
      "bug",
      "docs",
      "needs triage",
    ]);
    expect(labels.labels.find((l) => l.name === "bug")?.color).toBe("d73a4a");
    expect(labels.labels.find((l) => l.name === "needs triage")).toMatchObject({
      color: "ededed",
      description: "line break",
    });

    const issue = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/2`, {
        token: user.token,
      })
    ).json()) as Record<string, unknown>;
    expect(issue).toMatchObject({
      number: 2,
      title: "Parser crashes",
      state: "closed",
      author: user.login,
      createdAt: "2026-01-15T00:00:00.000Z",
      importedFrom: {
        url: `https://github.com/${source}/issues/2`,
        author: "octocat",
      },
    });
    expect((issue["labels"] as unknown[]).length).toBe(2);
    expect(issue["milestone"]).toBeDefined();

    const comments = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/2/comments`, {
        token: user.token,
      })
    ).json()) as {
      comments: { body: string; importedFrom?: { author: string } }[];
    };
    expect(comments.comments.map((c) => c.body)).toEqual([
      "Reproduced.",
      "Fixed in #1.",
    ]);
    expect(comments.comments[0]?.importedFrom?.author).toBe("hubot");

    const long = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/4`, {
        token: user.token,
      })
    ).json()) as { body: string };
    expect(long.body).toContain("full text is on GitHub");

    const merged = (await (
      await call("GET", `/api/repos/${user.login}/${name}/pulls/1`, {
        token: user.token,
      })
    ).json()) as Record<string, unknown>;
    expect(merged).toMatchObject({
      state: "merged",
      base: "main",
      head: "parser",
      importedFrom: { author: "octocat", state: "merged" },
    });
    const wip = (await (
      await call("GET", `/api/repos/${user.login}/${name}/pulls/3`, {
        token: user.token,
      })
    ).json()) as Record<string, unknown>;
    expect(wip).toMatchObject({
      state: "closed",
      importedFrom: { author: "hubot", state: "open" },
    });

    // Its conversation comment is a thread on the pull request as a whole.
    const threads = (await (
      await call("GET", `/api/repos/${user.login}/${name}/pulls/3/threads`, {
        token: user.token,
      })
    ).json()) as { threads: { body: string; path?: string }[] };
    expect(threads.threads.map((thread) => thread.body)).toEqual([
      "Looks good so far.",
    ]);
    expect(threads.threads[0]?.path).toBeUndefined();
    // Its commits did not come with it: the pages say so, not fail.
    for (const tab of ["files", "commits", "timeline"]) {
      const response = await call(
        "GET",
        `/api/repos/${user.login}/${name}/pulls/1/${tab}`,
        { token: user.token },
      );
      expect(response.status, tab).toBeLessThan(500);
    }

    // An imported pull request stays closed.
    const reopen = await call(
      "PATCH",
      `/api/repos/${user.login}/${name}/pulls/3`,
      {
        token: user.token,
        body: { state: "open" },
      },
    );
    expect(reopen.status).toBe(422);

    // Nothing past the highest number came over.
    expect(
      (
        await call("GET", `/api/repos/${user.login}/${name}/issues/5`, {
          token: user.token,
        })
      ).status,
    ).toBe(200);
    const fifth = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/5`, {
        token: user.token,
      })
    ).json()) as { title: string };
    expect(fifth.title).toBe("Opened on ore");

    // Running again finds nothing to do.
    await runGithubImports(env, catalog, logger);
    expect((await importView(user.login, name))?.state).toBe("done");
    expect(
      (await catalog.listGithubImports()).some(
        (entry) => entry.owner === user.login && entry.name === name,
      ),
    ).toBe(false);
  });

  it("writes a page again without duplicating it", async () => {
    const { user, name, source } = await setup();
    expect((await start(user, name, { source })).status).toBe(202);
    const repo = await catalog.getRepo(user.login, name);
    if (repo === null) throw new Error("no repository");
    // Run through, then rewind the job to the comments' first page.
    await runUntilDone(user.login, name);
    const job = await catalog.getGithubImport(repo);
    if (job === null) throw new Error("no import");
    await catalog.indexGithubImport(repo, true);
    await catalog.updateGithubImport(repo, job.id, (current) => {
      const { finishedAt: _finishedAt, ...rest } = current;
      return { ...rest, state: "running", phase: "comments", page: 1 };
    });
    await runUntilDone(user.login, name);
    const comments = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/2/comments`, {
        token: user.token,
      })
    ).json()) as { comments: unknown[] };
    expect(comments.comments).toHaveLength(2);
    const issue = (await (
      await call("GET", `/api/repos/${user.login}/${name}/issues/2`, {
        token: user.token,
      })
    ).json()) as { comments: number };
    expect(issue.comments).toBe(2);
  });

  it("refuses what it cannot import", async () => {
    const { user, name, source } = await setup({
      ...demoRepo("x/y"),
      private: true,
    });
    // Private without a token: GitHub says not found.
    const hidden = await start(user, name, { source });
    expect(hidden.status).toBe(422);
    expect(((await hidden.json()) as { reason: string }).reason).toContain(
      "give a token",
    );
    expect((await start(user, name, { source: "gitlab.com/x" })).status).toBe(
      422,
    );
    expect(
      (await start(user, name, { source, token: "has space" })).status,
    ).toBe(422);
    // Long tokens pass to GitHub (an Actions job's runs past 255
    // characters); only past 1024 is one refused unasked.
    const long = await start(user, name, { source, token: "g".repeat(300) });
    expect(((await long.json()) as { reason: string }).reason).not.toContain(
      "printable characters",
    );
    const tooLong = await start(user, name, {
      source,
      token: "g".repeat(1025),
    });
    expect(tooLong.status).toBe(422);
    expect(((await tooLong.json()) as { reason: string }).reason).toContain(
      "printable characters",
    );

    // Someone without admin cannot start one, nor see it.
    const other = await createUser();
    expect((await start(other, name, { source })).status).toBe(404);

    // A repository with issues already: their numbers would collide.
    const busy = await setup();
    await call("POST", `/api/repos/${busy.user.login}/${busy.name}/issues`, {
      token: busy.user.token,
      body: { title: "First" },
    });
    const refused = await start(busy.user, busy.name, { source: busy.source });
    expect(refused.status).toBe(409);

    // One at a time.
    const once = await setup();
    expect(
      (await start(once.user, once.name, { source: once.source })).status,
    ).toBe(202);
    expect(
      (await start(once.user, once.name, { source: once.source })).status,
    ).toBe(409);
    const stopped = await call(
      "DELETE",
      `/api/repos/${once.user.login}/${once.name}/import/github`,
      { token: once.user.token },
    );
    expect(stopped.status).toBe(200);
    expect(
      ((await stopped.json()) as { import: ImportView }).import.state,
    ).toBe("cancelled");
  });

  it("waits out GitHub's rate limit and ends when access goes", async () => {
    const { user, name, source } = await setup();
    expect((await start(user, name, { source })).status).toBe(202);
    fake.rateLimited = 1;
    await runGithubImports(env, catalog, logger);
    const waiting = await importView(user.login, name);
    expect(waiting?.state).toBe("running");
    expect(Date.parse(waiting?.notBefore ?? "")).toBeGreaterThan(Date.now());
    // Before the limit resets nothing is asked.
    const asked = fake.requests.length;
    await runGithubImports(env, catalog, logger);
    expect(fake.requests.length).toBe(asked);
    // A secondary limit says so only in its message: still a wait, not
    // a refusal.
    fake.secondaryLimited = 1;
    await runGithubImports(
      env,
      catalog,
      logger,
      new Date(Date.now() + 2 * 3600_000),
    );
    const throttled = await importView(user.login, name);
    expect(throttled?.state).toBe("running");
    expect(Date.parse(throttled?.notBefore ?? "")).toBeLessThan(
      Date.now() + 2 * 3600_000,
    );
    // Past it, the repository is gone from GitHub: the import fails.
    fake.repos.delete(source);
    await runGithubImports(
      env,
      catalog,
      logger,
      new Date(Date.now() + 3 * 3600_000),
    );
    const failed = await importView(user.login, name);
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed?.error).toContain("not found");
  });

  it("imports pull requests when GitHub's issues are off", async () => {
    const repo = demoRepo("x/y");
    const { user, name, source } = await setup({ ...repo, issuesOff: true });
    const started = await start(user, name, { source });
    expect(started.status).toBe(202);
    expect(
      ((await started.json()) as { import: ImportView }).import.highest,
    ).toBe(3);
    const done = await runUntilDone(user.login, name);
    expect(done).toMatchObject({
      state: "done",
      // The pull requests' comments come one pull request at a time.
      counts: { pulls: 2, issues: 0, comments: 1 },
    });
  });

  it("comes with a repository import from github.com", async () => {
    const user = await createUser();
    const source = `gh-${user.login}/whole`;
    fake.repos.set(source, demoRepo(source));
    const refused = await call("POST", "/api/repos/import", {
      token: user.token,
      body: {
        name: "whole",
        source: { url: "https://example.com/x.git" },
        github: {},
      },
    });
    expect(refused.status).toBe(422);
    // GitHub refuses before anything is made.
    fake.repos.delete(source);
    const missing = await call("POST", "/api/repos/import", {
      token: user.token,
      body: {
        name: "whole",
        source: { url: `https://github.com/${source}` },
        github: {},
      },
    });
    expect(missing.status).toBe(422);
    expect(await catalog.getRepo(user.login, "whole")).toBeNull();
  });
});

describe("the import page's forms", () => {
  it("start and stop an import, and say why one is refused", async () => {
    const { user, name, source } = await setup();
    const FORM = "application/x-www-form-urlencoded";
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: user.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", `/${user.login}/${name}/settings/import${path}`, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const page = `/${user.login}/${name}/settings/import`;

    const bad = await post("", { source: "not a repo" });
    expect(bad.headers.get("location")).toBe(`${page}?error=github-source`);
    const missing = await post("", { source: `${source}-gone` });
    expect(missing.headers.get("location")).toBe(
      `${page}?error=github-not-found`,
    );

    const started = await post("", { source, token: TOKEN });
    expect(started.status).toBe(303);
    expect(started.headers.get("location")).toBe(`${page}?done=started`);
    expect(await importView(user.login, name)).toMatchObject({
      state: "running",
      token: true,
    });
    const again = await post("", { source });
    expect(again.headers.get("location")).toBe(`${page}?error=github-running`);

    const stopped = await post("/stop", {});
    expect(stopped.headers.get("location")).toBe(`${page}?done=stopped`);
    expect(await importView(user.login, name)).toMatchObject({
      state: "cancelled",
      token: false,
    });
  });
});

describe("GitHub import updates", () => {
  // Changed on GitHub after the import: GitHub's clock, ahead of it.
  const later = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000).toISOString();

  async function read(user: TestUser, name: string, path: string) {
    const response = await call(
      "GET",
      `/api/repos/${user.login}/${name}/${path}`,
      { token: user.token },
    );
    expect(response.status, path).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  it("add what is new and bring changed records up to date", async () => {
    const { user, name, source } = await setup();
    expect((await start(user, name, { source })).status).toBe(202);
    expect(await runUntilDone(user.login, name)).toMatchObject({
      state: "done",
    });
    // A reaction on ore stays through an update.
    expect(
      (
        await call(
          "PUT",
          `/api/repos/${user.login}/${name}/issues/4/reactions/heart`,
          { token: user.token },
        )
      ).status,
    ).toBeLessThan(300);

    const repo = fake.repos.get(source)!;
    const html = (path: string) => `https://github.com/${source}/${path}`;
    // Issue 4 is renamed and closed, pull request 3 merged, issue 5 and
    // a comment on issue 2 are new; issue 2 itself did not change.
    const four = repo.issues.find(
      (each) => (each as { number: number }).number === 4,
    ) as Record<string, unknown>;
    Object.assign(four, {
      title: "Document the CLI and its flags",
      state: "closed",
      state_reason: "not_planned",
      closed_at: later(1),
      updated_at: later(1),
      labels: [{ name: "bug" }],
    });
    const three = repo.pulls.find(
      (each) => (each as { number: number }).number === 3,
    ) as Record<string, unknown>;
    Object.assign(three, {
      state: "closed",
      merged_at: later(2),
      closed_at: later(2),
      updated_at: later(2),
      merge_commit_sha: "d".repeat(40),
    });
    repo.issues.push({
      number: 5,
      title: "Opened on GitHub since",
      body: "New.",
      state: "open",
      user: { login: "mona" },
      html_url: html("issues/5"),
      labels: [],
      created_at: later(3),
      updated_at: later(3),
    });
    repo.comments.push({
      id: 104,
      issue_url: `https://api.github.com/repos/${source}/issues/2`,
      html_url: html("issues/2#issuecomment-104"),
      user: { login: "octocat" },
      body: "Still fixed.",
      created_at: later(4),
    });

    // Only an earlier import of the same repository can be updated.
    expect(
      (await start(user, name, { source: `${source}-other`, update: true }))
        .status,
    ).toBe(409);
    expect((await start(user, name, { source, update: "yes" })).status).toBe(
      422,
    );
    const requestsBefore = fake.requests.length;
    const updating = await start(user, name, { source, update: true });
    expect(updating.status).toBe(202);
    expect(
      ((await updating.json()) as { import: ImportView }).import,
    ).toMatchObject({ state: "running", highest: 5 });
    const done = await runUntilDone(user.login, name);
    expect(done).toMatchObject({
      state: "done",
      counts: { issues: 1, pulls: 0, comments: 1, updated: 2 },
    });
    // Items and comments were read from the last import's start only.
    const lists = fake.requests
      .slice(requestsBefore)
      .filter(
        (each) =>
          /\/issues(\/comments)?\?/.test(each.url) &&
          each.url.includes("sort=updated&direction=asc"),
      );
    expect(lists.length).toBeGreaterThan(0);
    for (const each of lists) expect(each.url).toContain("since=");

    expect(await read(user, name, "issues/4")).toMatchObject({
      title: "Document the CLI and its flags",
      state: "closed",
      closeReason: "not_planned",
    });
    const four_ = await read(user, name, "issues/4");
    expect((four_["labels"] as unknown[]).length).toBe(1);
    expect(JSON.stringify(four_["reactions"] ?? four_)).toContain("heart");
    expect(await read(user, name, "pulls/3")).toMatchObject({
      state: "merged",
      importedFrom: { state: "merged" },
    });
    expect(await read(user, name, "issues/5")).toMatchObject({
      title: "Opened on GitHub since",
      importedFrom: { url: html("issues/5"), author: "mona" },
    });
    const comments = (await read(user, name, "issues/2/comments"))[
      "comments"
    ] as { body: string }[];
    expect(comments.map((each) => each.body)).toContain("Still fixed.");
    expect(comments).toHaveLength(3);

    // The next issue opened on ore is numbered after GitHub's.
    const local = await call(
      "POST",
      `/api/repos/${user.login}/${name}/issues`,
      { token: user.token, body: { title: "Opened on ore" } },
    );
    expect(((await local.json()) as { number: number }).number).toBe(6);

    // Nothing changed since: an update writes nothing.
    expect((await start(user, name, { source, update: true })).status).toBe(
      202,
    );
    expect(await runUntilDone(user.login, name)).toMatchObject({
      state: "done",
      counts: { issues: 0, pulls: 0, comments: 0 },
    });
  });

  it("start from the import page's form", async () => {
    const FORM = "application/x-www-form-urlencoded";
    const { user, name, source } = await setup();
    expect((await start(user, name, { source })).status).toBe(202);
    await runUntilDone(user.login, name);
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: user.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const page = `/${user.login}/${name}/settings/import`;
    const post = (fields: Record<string, string>) =>
      call("POST", page, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const other = await post({ source: `${source}-other`, update: "1" });
    expect(other.headers.get("location")).toBe(`${page}?error=github-update`);
    const updating = await post({ source, update: "1" });
    expect(updating.headers.get("location")).toBe(`${page}?done=updating`);
    expect(await runUntilDone(user.login, name)).toMatchObject({
      state: "done",
    });
    // The page offers the update, not a first import.
    const html = await (
      await call("GET", page, { headers: { cookie } })
    ).text();
    expect(html).toContain("Update from GitHub");
    expect(html).not.toContain("Import issues and pull requests</button>");
  });

  it("are refused where nothing was imported, or the first import failed", async () => {
    const { user, name, source } = await setup();
    expect((await start(user, name, { source, update: true })).status).toBe(
      409,
    );
    expect((await start(user, name, { source })).status).toBe(202);
    expect(
      (
        await call("DELETE", `/api/repos/${user.login}/${name}/import/github`, {
          token: user.token,
        })
      ).status,
    ).toBe(200);
    const refused = await start(user, name, { source, update: true });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { reason: string }).reason).toContain(
      "did not finish",
    );
  });
});
