// Fine-grained tokens (src/auth/pat.ts): a token restricted to a list of
// repositories reaches no other, over the API, git, LFS and the event
// feed; one restricted to actions makes no other kind of write; and a
// token can live for hours, or no longer than its agent allows.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildRouter } from "../src/api/routes";
import { ACTION_ROUTES } from "../src/api/tokenroutes";
import { authenticate, type Principal } from "../src/auth/principal";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

interface Minted {
  token: string;
  id: string;
  scope: string;
  expiresAt: string | null;
  repositories: string[] | null;
  actions: string[] | null;
}

async function mint(
  user: TestUser,
  body: Record<string, unknown>,
): Promise<Response> {
  return call("POST", "/api/user/tokens", { token: user.token, body });
}

async function minted(
  user: TestUser,
  body: Record<string, unknown>,
): Promise<TestUser & Minted> {
  const response = await mint(user, body);
  expect(response.status).toBe(201);
  const value = (await response.json()) as Minted;
  return { ...value, login: user.login };
}

async function commitFile(
  name: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const file = await blob(`${name}\n`);
  const root = await tree([{ mode: "100644", name, oid: file.oid }]);
  const head = await commit({
    tree: root.oid,
    message: name,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  return { oid: head.oid, objects: [file, root, head] };
}

async function push(
  token: string,
  repo: string,
  ref: string,
  made: { oid: string; objects: GitObject[] },
  old: string = ZERO,
): Promise<{ status: number; text: string }> {
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: made.oid }],
      made.objects,
      "report-status",
    ),
  });
  return {
    status: response.status,
    text: new TextDecoder().decode(await response.arrayBuffer()),
  };
}

function clone(token: string, repo: string): Promise<Response> {
  return call("GET", `/${repo}.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: basic(token) },
  });
}

// Two repositories of one user, each with a main branch.
async function fixture() {
  const owner = await createUser();
  const [a, b] = await Promise.all([createRepo(owner), createRepo(owner)]);
  const repoA = `${owner.login}/${a}`;
  const repoB = `${owner.login}/${b}`;
  const base = await commitFile("base.txt");
  for (const repo of [repoA, repoB])
    expect(
      (await push(owner.token, repo, "refs/heads/main", base)).text,
    ).toContain("unpack ok");
  return { owner, repoA, repoB, main: base.oid };
}

describe("a token restricted to repositories", () => {
  it("reaches its repositories and answers 404 for any other", async () => {
    const f = await fixture();
    const only = await minted(f.owner, {
      scope: "admin",
      repositories: [f.repoA],
    });
    expect(only.repositories).toEqual([f.repoA]);
    expect(only.actions).toBeNull();

    // The API.
    expect(
      (await call("GET", `/api/repos/${f.repoA}`, { token: only.token }))
        .status,
    ).toBe(200);
    expect(
      (await call("GET", `/api/repos/${f.repoB}`, { token: only.token }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("POST", `/api/repos/${f.repoB}/issues`, {
          token: only.token,
          body: { title: "x" },
        })
      ).status,
    ).toBe(404);
    // The event feed and webhooks.
    expect(
      (
        await call("GET", `/api/repos/${f.repoB}/events`, {
          token: only.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("POST", `/api/repos/${f.repoB}/hooks`, {
          token: only.token,
          body: { url: "https://hooks.example/x" },
        })
      ).status,
    ).toBe(404);
    // Listings leave the other out.
    const listed = (await (
      await call("GET", `/api/owners/${f.owner.login}/repos`, {
        token: only.token,
      })
    ).json()) as { repos: { name: string }[] };
    expect(listed.repos.map((repo) => `${f.owner.login}/${repo.name}`)).toEqual(
      [f.repoA],
    );

    // git over HTTP: fetch and push.
    expect((await clone(only.token, f.repoA)).status).toBe(200);
    expect((await clone(only.token, f.repoB)).status).toBe(404);
    const next = await commitFile("next.txt", f.main);
    expect(
      (await push(only.token, f.repoB, "refs/heads/topic", next)).status,
    ).toBe(404);
    expect(
      (await push(only.token, f.repoA, "refs/heads/topic", next)).text,
    ).toContain("ok refs/heads/topic");

    // LFS.
    const lfs = await call("POST", `/${f.repoB}.git/info/lfs/objects/batch`, {
      headers: {
        accept: "application/vnd.git-lfs+json",
        "content-type": "application/vnd.git-lfs+json",
        authorization: basic(only.token),
      },
      rawBody: JSON.stringify({
        operation: "download",
        transfers: ["basic"],
        objects: [{ oid: "a".repeat(64), size: 1 }],
      }),
    });
    expect(lfs.status).toBe(404);
  });

  it("reaches no account settings, mints no token and signs no browser in", async () => {
    const f = await fixture();
    const only = await minted(f.owner, {
      scope: "admin",
      repositories: [f.repoA],
    });
    // An SSH key would be access as the user everywhere (SSH takes keys,
    // not tokens): refused, like any change outside its repositories.
    expect(
      (
        await call("POST", "/api/user/keys", {
          token: only.token,
          body: {
            title: "k",
            key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOrDyJ1bNepzRXIj8bIlLygyKuHs98GLGUQaJW/Q7f+ test@ore",
          },
        })
      ).status,
    ).toBe(403);
    expect((await mint(only, { scope: "admin" })).status).toBe(403);
    expect(
      (
        await call("POST", "/api/repos", {
          token: only.token,
          body: { name: unique("r") },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `/api/repos/${f.repoA}/forks`, {
          token: only.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (await call("GET", "/api/user/email", { token: only.token })).status,
    ).toBe(403);
    expect((await call("GET", "/api/user", { token: only.token })).status).toBe(
      200,
    );
    const login = await call("POST", "/login", {
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      rawBody: new URLSearchParams({ token: only.token }).toString(),
    });
    expect(login.status).toBe(303);
    expect(login.headers.get("location")).toContain("error=restricted");
    expect(login.headers.get("set-cookie")).toBeNull();
  });

  it("names only repositories its user can read", async () => {
    const f = await fixture();
    const stranger = await createUser();
    const other = await createRepo(stranger, unique("r"), {
      visibility: "private",
    });
    for (const repositories of [
      [`${stranger.login}/${other}`],
      [`${f.owner.login}/missing`],
      ["not-a-name"],
      [],
      "x",
    ]) {
      expect(
        (await mint(f.owner, { scope: "write", repositories })).status,
      ).toBe(422);
    }
  });
});

describe("a token restricted to actions", () => {
  it("makes only the writes its actions name", async () => {
    const f = await fixture();
    const pulls = await minted(f.owner, {
      scope: "write",
      actions: ["pulls:write"],
    });
    expect(pulls.actions).toEqual(["pulls:write"]);
    // No contents:write: git refuses its pushes.
    const topic = await commitFile("topic.txt", f.main);
    expect(
      (await push(pulls.token, f.repoA, "refs/heads/topic", topic)).status,
    ).toBe(403);
    expect(
      (await push(f.owner.token, f.repoA, "refs/heads/topic", topic)).text,
    ).toContain("ok refs/heads/topic");
    // pulls:write opens a pull request.
    const opened = await call("POST", `/api/repos/${f.repoA}/pulls`, {
      token: pulls.token,
      body: { title: "t", head: "topic", base: "main" },
    });
    expect(opened.status).toBe(201);
    const { number } = (await opened.json()) as { number: number };
    // But merging by hand is not among them, nor are issues, CI or
    // settings.
    expect(
      (
        await call("PUT", `/api/repos/${f.repoA}/pulls/${number}/merge`, {
          token: pulls.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `/api/repos/${f.repoA}/issues`, {
          token: pulls.token,
          body: { title: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("GET", `/api/repos/${f.repoA}/ci/runs`, {
          token: pulls.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PATCH", `/api/repos/${f.repoA}`, {
          token: pulls.token,
          body: { description: "x" },
        })
      ).status,
    ).toBe(403);
    // Reads are as the scope allows.
    expect(
      (await call("GET", `/api/repos/${f.repoA}/pulls`, { token: pulls.token }))
        .status,
    ).toBe(200);
  });

  it("writes only branches no rule protects", async () => {
    const f = await fixture();
    expect(
      (
        await call("PUT", `/api/repos/${f.repoA}/branch-rules`, {
          token: f.owner.token,
          body: { rules: [{ pattern: "main" }] },
        })
      ).status,
    ).toBe(200);
    // An admin's token, restricted to contents:write.
    const contents = await minted(f.owner, {
      scope: "write",
      actions: ["contents:write", "ci:read"],
    });
    const next = await commitFile("next.txt", f.main);
    expect(
      (await push(contents.token, f.repoA, "refs/heads/feature", next)).text,
    ).toContain("ok refs/heads/feature");
    const main = await push(
      contents.token,
      f.repoA,
      "refs/heads/main",
      next,
      f.main,
    );
    expect(main.text).toMatch(/ng refs\/heads\/main .*no rule protects/);
    expect(
      (await push(contents.token, f.repoA, "refs/tags/v1", next)).text,
    ).toMatch(/ng refs\/tags\/v1 .*branches only/);
    // Through the API too.
    const branch = await call("DELETE", `/api/repos/${f.repoA}/branches/main`, {
      token: contents.token,
    });
    expect(branch.status).toBe(403);
    // ci:read reads CI.
    expect(
      (
        await call("GET", `/api/repos/${f.repoA}/ci/runs`, {
          token: contents.token,
        })
      ).status,
    ).toBe(200);
  });

  it("is refused with an admin scope, or write actions on a read scope", async () => {
    const owner = await createUser();
    expect(
      (await mint(owner, { scope: "admin", actions: ["pulls:write"] })).status,
    ).toBe(422);
    expect(
      (await mint(owner, { scope: "read", actions: ["pulls:write"] })).status,
    ).toBe(422);
    expect(
      (await mint(owner, { scope: "write", actions: ["admin:all"] })).status,
    ).toBe(422);
    expect(
      (await mint(owner, { scope: "read", actions: ["ci:read"] })).status,
    ).toBe(201);
  });
});

describe("short-lived tokens", () => {
  it("expire after the hours asked for", async () => {
    const owner = await createUser();
    const short = await minted(owner, { scope: "read", expiresInHours: 2 });
    const left = Date.parse(short.expiresAt!) - Date.now();
    expect(left).toBeGreaterThan(110 * 60_000);
    expect(left).toBeLessThanOrEqual(2 * 3_600_000);
    const request = new Request(`${BASE}/api/user`, {
      headers: { authorization: `Bearer ${short.token}` },
    });
    const now: Principal | null = await authenticate(
      request,
      catalog,
      env.PAT_PEPPER,
    );
    expect(now?.user.login).toBe(owner.login);
    await expect(
      authenticate(
        request,
        catalog,
        env.PAT_PEPPER,
        new Date(Date.now() + 3 * 3_600_000),
      ),
    ).rejects.toThrow(/expired/);
    expect(
      (await mint(owner, { scope: "read", expiresInHours: 0 })).status,
    ).toBe(422);
    expect(
      (
        await mint(owner, {
          scope: "read",
          expiresInHours: 1,
          expiresInDays: 1,
        })
      ).status,
    ).toBe(422);
  });

  it("never outlive an agent's longest token lifetime", async () => {
    const human = await createUser();
    const login = unique("bot");
    const made = await call("POST", "/admin/users", {
      admin: true,
      body: { login, kind: "agent", owner: human.login, tokenMaxHours: 3 },
    });
    expect(made.status).toBe(201);
    const { token } = (await made.json()) as { token: string };
    const agent = { login, token };
    const asked = await minted(agent, { scope: "write", expiresInDays: 30 });
    const left = Date.parse(asked.expiresAt!) - Date.now();
    expect(left).toBeLessThanOrEqual(3 * 3_600_000);
    expect(left).toBeGreaterThan(2 * 3_600_000);
    // A person has no such limit.
    expect(
      (
        await call("POST", "/admin/users", {
          admin: true,
          body: { login: unique("u"), tokenMaxHours: 3 },
        })
      ).status,
    ).toBe(422);
    // The operator changes it.
    const changed = await call("PATCH", `/api/admin/users/${login}`, {
      admin: true,
      body: { tokenMaxHours: null },
    });
    expect(changed.status).toBe(200);
    expect(
      ((await changed.json()) as { tokenMaxHours: number | null })
        .tokenMaxHours,
    ).toBeNull();
  });
});

describe("tokens from before restrictions", () => {
  it("still load, unrestricted", async () => {
    const owner = await createUser();
    const listed = (await (
      await call("GET", "/api/user/tokens", { token: owner.token })
    ).json()) as { tokens: Minted[] };
    expect(listed.tokens[0]).toMatchObject({
      repositories: null,
      actions: null,
    });
  });
});

describe("the route table of actions", () => {
  it("names only routes the API serves", () => {
    const router = buildRouter();
    for (const key of ACTION_ROUTES.keys()) {
      const [method, pattern] = key.split(" ") as [string, string];
      const path = pattern
        .split("/")
        .map((segment) =>
          segment.startsWith(":")
            ? "x1"
            : segment.startsWith("*")
              ? "a/b"
              : segment,
        )
        .join("/");
      const match = router.match(method, path);
      expect(
        match !== null && match !== "method_mismatch" ? match.pattern : null,
      ).toBe(pattern);
    }
  });
});
