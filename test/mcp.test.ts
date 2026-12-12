// ore as a remote MCP server (src/mcp/endpoint.ts): the handshake, tools
// that read and write through the JSON API, and the API's checks holding
// for a tool exactly as for a route: no token, no answer; a token
// restricted to one repository finds no other; a token without
// pulls:write opens no pull request; and a large log comes a page at a
// time.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO, type PushCommand } from "./helpers/push";

const PROTOCOL = "2025-06-18";

interface RpcAnswer {
  status: number;
  headers: Headers;
  body: {
    jsonrpc?: string;
    id?: number | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  } | null;
}

let nextId = 1;

async function rpc(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  extra: Record<string, string> = {},
): Promise<RpcAnswer> {
  const response = await call("POST", "/mcp", {
    ...(token !== undefined ? { token } : {}),
    headers: {
      accept: "application/json, text/event-stream",
      ...(method === "initialize" ? {} : { "mcp-protocol-version": PROTOCOL }),
      ...extra,
    },
    body: { jsonrpc: "2.0", id: nextId++, method, params },
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text === "" ? null : (JSON.parse(text) as RpcAnswer["body"]),
  };
}

interface ToolAnswer {
  isError: boolean;
  texts: string[];
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const answer = await rpc(token, "tools/call", { name, arguments: args });
  expect(answer.status).toBe(200);
  expect(answer.body?.error).toBeUndefined();
  const result = answer.body?.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  return {
    isError: result.isError === true,
    texts: result.content.map((block) => block.text),
  };
}

function jsonOf(answer: ToolAnswer): Record<string, unknown> {
  expect(answer.isError, answer.texts.join("\n")).toBe(false);
  return JSON.parse(answer.texts[0] as string) as Record<string, unknown>;
}

// Repositories.

const PIPELINE = JSON.stringify({
  on: { branches: ["main"] },
  steps: [{ name: "test", run: "npm test" }],
});

async function commitFiles(
  files: Record<string, string>,
  message: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const objects: GitObject[] = [];
  const root: { mode: "100644" | "40000"; name: string; oid: string }[] = [];
  const dirs = new Map<string, { name: string; oid: string }[]>();
  for (const [path, text] of Object.entries(files)) {
    const file = await blob(text);
    objects.push(file);
    const [dir, base] = path.includes("/")
      ? (path.split("/") as [string, string])
      : [null, path];
    if (dir === null) root.push({ mode: "100644", name: base, oid: file.oid });
    else
      dirs.set(dir, [...(dirs.get(dir) ?? []), { name: base, oid: file.oid }]);
  }
  for (const [dir, entries] of dirs) {
    const sub = await tree(
      entries.map((entry) => ({ mode: "100644" as const, ...entry })),
    );
    objects.push(sub);
    root.push({ mode: "40000", name: dir, oid: sub.oid });
  }
  const top = await tree(root);
  const head = await commit({
    tree: top.oid,
    message,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  objects.push(top, head);
  return { oid: head.oid, objects };
}

async function push(
  user: TestUser,
  repo: string,
  commands: PushCommand[],
  objects: GitObject[],
): Promise<void> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(commands, objects, "report-status"),
  });
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
}

const README = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");

// Two repositories of one user: A with main and a feature branch, B with
// main.
async function fixture() {
  const owner = await createUser();
  const [a, b] = await Promise.all([createRepo(owner), createRepo(owner)]);
  const repoA = `${owner.login}/${a}`;
  const repoB = `${owner.login}/${b}`;
  const main = await commitFiles({ "README.md": `${README}\n` }, "first");
  const feature = await commitFiles(
    { "README.md": `${README}\n`, "src/new.ts": "export const x = 1;\n" },
    "feature",
    main.oid,
  );
  await push(
    owner,
    repoA,
    [
      { ref: "refs/heads/main", oldOid: ZERO, newOid: main.oid },
      { ref: "refs/heads/feature", oldOid: ZERO, newOid: feature.oid },
    ],
    [...main.objects, ...feature.objects],
  );
  await push(
    owner,
    repoB,
    [{ ref: "refs/heads/main", oldOid: ZERO, newOid: main.oid }],
    main.objects,
  );
  return { owner, a, b, repoA, repoB };
}

async function mint(
  user: TestUser,
  body: Record<string, unknown>,
): Promise<string> {
  const response = await call("POST", "/api/user/tokens", {
    token: user.token,
    body,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

// Tests.

describe("the MCP endpoint", () => {
  it("answers 401 with a Bearer challenge without a token", async () => {
    const answer = await rpc(undefined, "initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(answer.status).toBe(401);
    // The challenge points an OAuth client at the resource metadata
    // (test/mcp-oauth.test.ts).
    const metadata =
      'resource_metadata="http://ore.test/.well-known/oauth-protected-resource/mcp"';
    expect(answer.headers.get("www-authenticate")).toBe(
      `Bearer realm="ore", ${metadata}`,
    );
    // Nor with a token that is not one, nor as git's Basic.
    const bad = await rpc("ore_not_a_token", "tools/list");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toBe(
      `Bearer realm="ore", ${metadata}, error="invalid_token"`,
    );
    const user = await createUser();
    const asBasic = await call("POST", "/mcp", {
      headers: { authorization: basic(user.token) },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(asBasic.status).toBe(401);
  });

  it("shakes hands and lists its tools with their hints", async () => {
    const user = await createUser();
    const init = await rpc(user.token, "initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(init.body?.result).toMatchObject({
      protocolVersion: PROTOCOL,
      serverInfo: { name: "ore" },
      capabilities: { tools: {} },
    });
    // Stateless: no session to carry.
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const list = await rpc(user.token, "tools/list");
    expect(list.status).toBe(200);
    const tools = (list.body?.result?.["tools"] ?? []) as {
      name: string;
      description: string;
      inputSchema: { type: string; properties: Record<string, unknown> };
      annotations?: Record<string, unknown>;
    }[];
    const names = tools.map((entry) => entry.name).sort();
    expect(names).toEqual(
      [
        "comment_on_issue",
        "comment_on_pull_request",
        "compare",
        "create_issue",
        "create_pull_request",
        "get_ci_logs",
        "get_ci_run",
        "get_commit",
        "get_issue",
        "get_pull_request",
        "get_repository",
        "get_test_failures",
        "list_branches",
        "list_ci_runs",
        "list_directory",
        "list_events",
        "list_issues",
        "list_pull_requests",
        "list_repositories",
        "queue_pull_request",
        "read_file",
        "rerun_ci",
        "search_code",
        "submit_review",
      ].sort(),
    );
    const byName = new Map(tools.map((entry) => [entry.name, entry]));
    expect(byName.get("read_file")?.inputSchema).toMatchObject({
      type: "object",
      properties: { owner: {}, name: {}, path: {}, ref: {} },
    });
    expect(byName.get("read_file")?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(byName.get("create_pull_request")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(byName.get("queue_pull_request")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("serves the 2026-07-28 revision's per-request envelope too", async () => {
    const f = await fixture();
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const modern = (method: string, params: Record<string, unknown>) =>
      call("POST", "/mcp", {
        token: f.owner.token,
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params["name"] === "string"
            ? { "mcp-name": params["name"] }
            : {}),
        },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method,
          params: { ...params, _meta: meta },
        },
      });
    const discover = await modern("server/discover", {});
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
      },
    });
    const called = await modern("tools/call", {
      name: "list_branches",
      arguments: { owner: f.owner.login, name: f.a },
    });
    expect(called.status).toBe(200);
    const result = (
      (await called.json()) as {
        result: { content: { text: string }[] };
      }
    ).result;
    expect(JSON.parse(result.content[0]?.text ?? "")).toMatchObject({
      defaultBranch: "main",
    });
  });

  it("refuses a GET, a batch and a page on another origin", async () => {
    const user = await createUser();
    const get = await call("GET", "/mcp", { token: user.token });
    expect(get.status).toBe(405);
    const batch = await call("POST", "/mcp", {
      token: user.token,
      headers: { accept: "application/json, text/event-stream" },
      body: [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });
    expect(batch.status).toBe(400);
    const foreign = await rpc(
      user.token,
      "tools/list",
      {},
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
  });
});

describe("MCP tools", () => {
  it("read a repository's files, a page at a time", async () => {
    const f = await fixture();
    const repo = await callTool(f.owner.token, "get_repository", {
      owner: f.owner.login,
      name: f.a,
    });
    expect(jsonOf(repo)).toMatchObject({ name: f.a, owner: f.owner.login });
    const file = await callTool(f.owner.token, "read_file", {
      owner: f.owner.login,
      name: f.a,
      path: "README.md",
      startLine: 11,
      maxLines: 5,
    });
    expect(jsonOf(file)).toMatchObject({
      path: "README.md",
      startLine: 11,
      endLine: 15,
      totalLines: 30,
      truncated: true,
      nextStartLine: 16,
    });
    expect(file.texts[1]).toBe("line 11\nline 12\nline 13\nline 14\nline 15");
    const dir = await callTool(f.owner.token, "list_directory", {
      owner: f.owner.login,
      name: f.a,
      ref: "feature",
    });
    expect(dir.texts[0]).toContain('"src"');
    const mine = jsonOf(
      await callTool(f.owner.token, "list_repositories", {}),
    ) as { repos: { name: string }[] };
    expect(mine.repos.map((entry) => entry.name).sort()).toEqual(
      [f.a, f.b].sort(),
    );
    // A tool's path stays the route it names.
    const dots = await callTool(f.owner.token, "get_repository", {
      owner: "..",
      name: "..",
    });
    expect(dots.isError).toBe(true);
    expect(dots.texts[0]).toContain("invalid path segment");
  });

  it("open a pull request and an issue, review and comment", async () => {
    const f = await fixture();
    const opened = await callTool(f.owner.token, "create_pull_request", {
      owner: f.owner.login,
      name: f.a,
      title: "Add new.ts",
      head: "feature",
      body: "From an agent.",
    });
    const pull = jsonOf(opened) as { number: number };
    expect(pull.number).toBeGreaterThan(0);
    const viaApi = await call(
      "GET",
      `/api/repos/${f.repoA}/pulls/${pull.number}`,
      { token: f.owner.token },
    );
    expect(await viaApi.json()).toMatchObject({ title: "Add new.ts" });

    const comment = await callTool(f.owner.token, "comment_on_pull_request", {
      owner: f.owner.login,
      name: f.a,
      number: pull.number,
      body: "Looks fine.",
    });
    expect(comment.isError, comment.texts[0]).toBe(false);
    const review = await callTool(f.owner.token, "submit_review", {
      owner: f.owner.login,
      name: f.a,
      number: pull.number,
      body: "Some notes.",
      findings: [
        {
          path: "src/new.ts",
          line: 1,
          severity: "warning",
          category: "naming",
          body: "x is a vague name",
        },
      ],
    });
    expect(review.isError, review.texts[0]).toBe(false);
    const shown = jsonOf(
      await callTool(f.owner.token, "get_pull_request", {
        owner: f.owner.login,
        name: f.a,
        number: pull.number,
      }),
    ) as {
      files: { path: string; patch?: string }[];
      reviews: unknown[];
      blockers?: unknown;
    };
    expect(shown.files.map((file) => file.path)).toEqual(["src/new.ts"]);
    expect(shown.files[0]?.patch).toBeUndefined();
    expect(shown.reviews).toHaveLength(1);

    const issue = jsonOf(
      await callTool(f.owner.token, "create_issue", {
        owner: f.owner.login,
        name: f.a,
        title: "A bug",
        body: "It breaks.",
      }),
    ) as { number: number };
    expect(
      (
        await callTool(f.owner.token, "comment_on_issue", {
          owner: f.owner.login,
          name: f.a,
          number: issue.number,
          body: "Still breaks.",
        })
      ).isError,
    ).toBe(false);
    const read = jsonOf(
      await callTool(f.owner.token, "get_issue", {
        owner: f.owner.login,
        name: f.a,
        number: issue.number,
      }),
    ) as { title: string; comments: { comments: { body: string }[] } };
    expect(read.title).toBe("A bug");
    expect(read.comments.comments.map((entry) => entry.body)).toEqual([
      "Still breaks.",
    ]);
  });

  it("answer every read and queue a pull request to merge", async () => {
    const f = await fixture();
    const at = { owner: f.owner.login, name: f.a };
    const pull = jsonOf(
      await callTool(f.owner.token, "create_pull_request", {
        ...at,
        title: "Add new.ts",
        head: "feature",
      }),
    ) as { number: number };
    for (const [tool, args] of [
      ["list_branches", {}],
      ["search_code", { query: "line 2" }],
      ["compare", { base: "main", head: "feature", patch: false }],
      ["list_pull_requests", { state: "all" }],
      ["list_issues", {}],
      ["list_events", { limit: 5 }],
      ["list_ci_runs", {}],
    ] as const) {
      const answer = await callTool(f.owner.token, tool, { ...at, ...args });
      expect(answer.isError, `${tool}: ${answer.texts[0]}`).toBe(false);
    }
    const branches = jsonOf(
      await callTool(f.owner.token, "list_branches", at),
    ) as { branches: { name: string; oid: string }[] };
    const tip = branches.branches.find((entry) => entry.name === "feature");
    expect(
      jsonOf(
        await callTool(f.owner.token, "get_commit", { ...at, sha: tip?.oid }),
      ),
    ).toMatchObject({
      commit: { message: expect.stringContaining("feature") },
    });
    const compared = jsonOf(
      await callTool(f.owner.token, "compare", {
        ...at,
        base: "main",
        head: "feature",
      }),
    );
    expect(compared).toMatchObject({ aheadBy: 1, behindBy: 0 });
    // No branch rules here: the owner's queued pull request merges at once.
    const queued = jsonOf(
      await callTool(f.owner.token, "queue_pull_request", {
        ...at,
        number: pull.number,
      }),
    );
    expect(queued).toMatchObject({ merged: true });
  });

  it("hold a token restricted to one repository to it, as the API does", async () => {
    const f = await fixture();
    const only = await mint(f.owner, {
      scope: "write",
      repositories: [f.repoA],
    });
    // Its repository answers.
    expect(
      (
        await callTool(only, "get_repository", {
          owner: f.owner.login,
          name: f.a,
        })
      ).isError,
    ).toBe(false);
    // The other is not found, as over the API (below).
    for (const [tool, args] of [
      ["get_repository", {}],
      ["read_file", { path: "README.md" }],
      ["list_branches", {}],
      ["create_issue", { title: "x" }],
    ] as const) {
      const answer = await callTool(only, tool, {
        owner: f.owner.login,
        name: f.b,
        ...args,
      });
      expect(answer.isError, tool).toBe(true);
      expect(answer.texts[0]).toBe(
        "ore refused this (404 not_found): repository not found",
      );
    }
    const listed = jsonOf(await callTool(only, "list_repositories", {})) as {
      repos: { name: string }[];
    };
    expect(listed.repos.map((entry) => entry.name)).toEqual([f.a]);
    expect(
      (await call("GET", `/api/repos/${f.repoB}`, { token: only })).status,
    ).toBe(404);
  });

  it("refuse a pull request to a token without pulls:write", async () => {
    const f = await fixture();
    const issuesOnly = await mint(f.owner, {
      scope: "write",
      actions: ["issues:write"],
    });
    const args = {
      owner: f.owner.login,
      name: f.a,
      title: "Add new.ts",
      head: "feature",
    };
    const refused = await callTool(issuesOnly, "create_pull_request", args);
    expect(refused.isError).toBe(true);
    expect(refused.texts[0]).toBe(
      "ore refused this (403 forbidden): this token's actions do not include pulls:write",
    );
    // As over the API, and no pull request was opened.
    expect(
      (
        await call("POST", `/api/repos/${f.repoA}/pulls`, {
          token: issuesOnly,
          body: { title: "x", head: "feature" },
        })
      ).status,
    ).toBe(403);
    const pulls = (await (
      await call("GET", `/api/repos/${f.repoA}/pulls?state=all`, {
        token: f.owner.token,
      })
    ).json()) as { pulls: unknown[] };
    expect(pulls.pulls).toHaveLength(0);
    // The action it has still works.
    expect(
      (await callTool(issuesOnly, "create_issue", { ...args, title: "ok" }))
        .isError,
    ).toBe(false);
  });

  it("page a large CI log from its end and say it is partial", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const head = await commitFiles({ ".ore/ci.json": PIPELINE }, "ci");
    await push(
      owner,
      repo,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      head.objects,
    );
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    const id = await waitFor(async () => {
      const response = await call("GET", `/api/repos/${repo}/ci/runs`, {
        token: owner.token,
      });
      const { runs } = (await response.json()) as {
        runs: { id: string | null }[];
      };
      return runs[0]?.id ?? undefined;
    });
    const log = Array.from(
      { length: 5000 },
      (_, i) => `output line ${i + 1} ${"x".repeat(40)}`,
    ).join("\n");
    await env.CI.fetch(`http://ci/__test/runs/${id}`, {
      method: "POST",
      body: JSON.stringify({
        status: "failed",
        steps: [
          {
            name: "test",
            status: "failed",
            startedAt: "2026-12-02T00:00:00.000Z",
            durationMs: 1000,
            error: "exit code 1",
          },
        ],
        logs: { test: `${log}\n` },
      }),
    });
    const run = jsonOf(
      await callTool(owner.token, "get_ci_run", {
        owner: owner.login,
        name,
        run: id,
      }),
    );
    expect(run).toMatchObject({ status: "failed", steps: [{ name: "test" }] });

    const tail = await callTool(owner.token, "get_ci_logs", {
      owner: owner.login,
      name,
      run: id,
      step: "test",
    });
    expect(jsonOf(tail)).toMatchObject({
      totalLines: 5000,
      startLine: 4601,
      endLine: 5000,
      truncated: true,
      previousStartLine: 4201,
    });
    expect(tail.texts[0]).toContain("partial");
    const lines = (tail.texts[1] as string).split("\n");
    expect(lines).toHaveLength(400);
    expect(lines[399]).toContain("output line 5000 ");
    expect(tail.texts[1]).not.toContain("output line 1 ");

    // A page asked for by line, and the most a page holds in characters.
    const page = await callTool(owner.token, "get_ci_logs", {
      owner: owner.login,
      name,
      run: id,
      step: "test",
      startLine: 1,
      maxLines: 2000,
    });
    const about = jsonOf(page) as { endLine: number; nextStartLine: number };
    expect(about).toMatchObject({ startLine: 1, truncated: true });
    expect(about.endLine).toBeLessThan(2000);
    expect(about.nextStartLine).toBe(about.endLine + 1);
    expect((page.texts[1] as string).length).toBeLessThanOrEqual(58_000);

    // No step kept test reports; the run can be re-run.
    expect(
      jsonOf(
        await callTool(owner.token, "get_test_failures", {
          owner: owner.login,
          name,
          run: id,
        }),
      ),
    ).toMatchObject({ reports: [] });
    expect(
      (
        await callTool(owner.token, "rerun_ci", {
          owner: owner.login,
          name,
          run: id,
        })
      ).isError,
    ).toBe(false);
  });
});
