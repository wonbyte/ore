// Template repositories: an admin marks a repository a template, and
// anyone who can read it generates a new repository from its default
// branch's files, in one first commit by them.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";

async function pushFirst(owner: TestUser, name: string): Promise<string> {
  const first = await simpleCommit("README.md", "# Starter\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  return first.commitOid;
}

// A public template: README.md, then src/app.ts and src/lib/util.ts
// uploaded (a second commit), marked a template.
async function template(owner: TestUser, visibility = "public") {
  const name = await createRepo(owner, undefined, { visibility });
  await pushFirst(owner, name);
  const uploaded = await call(
    "POST",
    `/api/repos/${owner.login}/${name}/upload`,
    {
      token: owner.token,
      body: {
        files: [
          { path: "src/app.ts", content: btoa("export {};\n") },
          { path: "src/lib/util.ts", content: btoa("export const x = 1;\n") },
          // Two directories with the same tree.
          { path: "a/same.txt", content: btoa("same\n") },
          { path: "b/same.txt", content: btoa("same\n") },
        ],
      },
    },
  );
  expect(uploaded.status).toBe(201);
  const marked = await call("PATCH", `/api/repos/${owner.login}/${name}`, {
    token: owner.token,
    body: { template: true },
  });
  expect(marked.status).toBe(200);
  expect(((await marked.json()) as { template?: boolean }).template).toBe(true);
  return name;
}

async function generate(
  user: TestUser,
  repo: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return call("POST", `/api/repos/${repo}/generate`, {
    token: user.token,
    body,
  });
}

async function tree(
  user: TestUser,
  repo: string,
  path = "",
): Promise<string[]> {
  const response = await call(
    "GET",
    `/api/repos/${repo}/tree?path=${encodeURIComponent(path)}`,
    { token: user.token },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const answer = (await response.json()) as {
    entries: { name: string; oid: string }[];
  };
  return answer.entries.map((entry) => `${entry.name}:${entry.oid}`).sort();
}

describe("template repositories", () => {
  it("generates a repository from a template's files", async () => {
    const owner = await createUser();
    const other = await createUser();
    const name = await template(owner);
    const source = `${owner.login}/${name}`;

    const fresh = unique("from");
    const made = await generate(other, source, {
      name: fresh,
      description: "Mine now",
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const view = (await made.json()) as Record<string, unknown>;
    expect(view).toMatchObject({
      owner: other.login,
      name: fresh,
      description: "Mine now",
      visibility: "private",
      defaultBranch: "main",
      generatedFrom: source,
    });
    expect(view["template"]).toBeUndefined();

    // The same files (the same blobs and trees), in one commit by them.
    const copy = `${other.login}/${fresh}`;
    expect(await tree(other, copy)).toEqual(await tree(owner, source));
    expect(await tree(other, copy, "src/lib")).toEqual(
      await tree(owner, source, "src/lib"),
    );
    const log = await call("GET", `/api/repos/${copy}/commits`, {
      token: other.token,
    });
    const { commits } = (await log.json()) as {
      commits: {
        message: string;
        parents: string[];
        author: { name: string };
      }[];
    };
    expect(commits).toHaveLength(1);
    expect(commits[0]!.message).toBe("Initial commit");
    expect(commits[0]!.parents).toEqual([]);

    const shown = await call("GET", `/api/repos/${copy}`, {
      token: other.token,
    });
    expect(
      ((await shown.json()) as { generatedFrom?: string }).generatedFrom,
    ).toBe(source);

    // A fork names its source, and no template.
    const fork = await call("POST", `/api/repos/${source}/forks`, {
      token: other.token,
      body: { name: unique("fork") },
    });
    expect([201, 202]).toContain(fork.status);
    const forked = (await fork.json()) as { owner: string; name: string };
    const forkView = (await (
      await call("GET", `/api/repos/${forked.owner}/${forked.name}`, {
        token: other.token,
      })
    ).json()) as Record<string, unknown>;
    expect(forkView["forkedFrom"]).toBe(source);
    expect(forkView["generatedFrom"]).toBeUndefined();

    // The name is taken now.
    const again = await generate(other, source, { name: fresh });
    await again.arrayBuffer();
    expect(again.status).toBe(409);
  });

  it("refuses what is not a template, is empty, or would publish", async () => {
    const owner = await createUser();
    const other = await createUser();
    const plain = await createRepo(owner, undefined, { visibility: "public" });
    await pushFirst(owner, plain);
    const notTemplate = await generate(other, `${owner.login}/${plain}`, {
      name: unique("x"),
    });
    expect(notTemplate.status).toBe(422);
    expect(((await notTemplate.json()) as { reason: string }).reason).toMatch(
      /not a template/,
    );

    const empty = await createRepo(owner, undefined, { visibility: "public" });
    await call("PATCH", `/api/repos/${owner.login}/${empty}`, {
      token: owner.token,
      body: { template: true },
    });
    const nothing = await generate(other, `${owner.login}/${empty}`, {
      name: unique("x"),
    });
    expect(nothing.status).toBe(422);
    expect(((await nothing.json()) as { reason: string }).reason).toMatch(
      /no files/,
    );

    // A private template: hidden from strangers; a reader may generate a
    // private copy only, which stays private.
    const hidden = await template(owner, "private");
    const source = `${owner.login}/${hidden}`;
    const stranger = await generate(other, source, { name: unique("x") });
    await stranger.arrayBuffer();
    expect(stranger.status).toBe(404);
    await call("PUT", `/api/repos/${source}/collaborators/${other.login}`, {
      token: owner.token,
      body: { role: "read" },
    });
    const published = await generate(other, source, {
      name: unique("x"),
      visibility: "public",
    });
    expect(published.status).toBe(422);
    await published.arrayBuffer();
    const fresh = unique("copy");
    const copied = await generate(other, source, { name: fresh });
    expect(copied.status, await copied.clone().text()).toBe(201);
    await copied.arrayBuffer();
    const opened = await call("PATCH", `/api/repos/${other.login}/${fresh}`, {
      token: other.token,
      body: { visibility: "public" },
    });
    expect(opened.status).toBe(422);
    await opened.arrayBuffer();

    // Only an admin marks a template; the mark comes off.
    const byReader = await call("PATCH", `/api/repos/${source}`, {
      token: other.token,
      body: { template: false },
    });
    await byReader.arrayBuffer();
    expect(byReader.status).toBe(403);
    const off = await call("PATCH", `/api/repos/${source}`, {
      token: owner.token,
      body: { template: false },
    });
    expect(((await off.json()) as { template?: boolean }).template).toBe(
      undefined,
    );
  });

  it("is marked and used from the web UI", async () => {
    const owner = await createUser();
    const other = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    await pushFirst(owner, name);
    const signIn = async (user: TestUser) => {
      const response = await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: user.token }).toString(),
      });
      const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
      const info = await call("GET", "/api/session", { headers: { cookie } });
      const { csrf } = (await info.json()) as { csrf: string };
      return { cookie, csrf };
    };
    const post = (
      browser: { cookie: string; csrf: string },
      path: string,
      fields: Record<string, string>,
    ) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
        rawBody: new URLSearchParams({ ...fields, csrf: browser.csrf }),
      });
    const admin = await signIn(owner);
    const repo = `${owner.login}/${name}`;
    // The settings form: the hidden "0" then the checkbox's "1".
    const settings = new URLSearchParams({
      csrf: admin.csrf,
      description: "",
      template: "0",
    });
    settings.append("template", "1");
    const saved = await call("POST", `/${repo}/settings`, {
      headers: { "content-type": FORM, origin: BASE, cookie: admin.cookie },
      rawBody: settings.toString(),
    });
    expect(saved.status).toBe(303);
    const page = await (
      await call("GET", `/${repo}`, { headers: { cookie: admin.cookie } })
    ).text();
    expect(page).toContain(">Template</span>");
    expect(page).toContain(`href="/${repo}/generate"`);

    const browser = await signIn(other);
    const form = await call("GET", `/${repo}/generate`, {
      headers: { cookie: browser.cookie },
    });
    expect(form.status).toBe(200);
    expect(await form.text()).toContain(`action="/${repo}/generate"`);
    const fresh = unique("ui");
    const made = await post(browser, `/${repo}/generate`, {
      name: fresh,
      description: "",
      visibility: "public",
    });
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe(`/${other.login}/${fresh}`);
    const created = await (
      await call("GET", `/${other.login}/${fresh}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(created).toContain("Generated from ");
    const taken = await post(browser, `/${repo}/generate`, { name: fresh });
    expect(taken.headers.get("location")).toBe(
      `/${repo}/generate?error=repo-exists`,
    );

    // Unchecked: the hidden "0" alone takes the mark off.
    const unmarked = await call("POST", `/${repo}/settings`, {
      headers: { "content-type": FORM, origin: BASE, cookie: admin.cookie },
      rawBody: new URLSearchParams({
        csrf: admin.csrf,
        template: "0",
      }).toString(),
    });
    expect(unmarked.status).toBe(303);
    const after = await call("GET", `/api/repos/${repo}`, {
      token: owner.token,
    });
    expect(((await after.json()) as { template?: boolean }).template).toBe(
      undefined,
    );
  });
});
