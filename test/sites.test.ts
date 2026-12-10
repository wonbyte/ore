// Static sites: a public repository's chosen branch and folder served at
// <owner>.sites.test/<repo>/ (the test SITES_DOMAIN), the root site from
// the repository named after the host, and nothing of ore's own there.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import {
  blob,
  commit,
  tree,
  type GitObject,
  type TreeEntry,
} from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

// A tree of `files` ("a/b.html": text), with its objects.
async function treeOf(
  files: Record<string, string>,
  objects: GitObject[],
): Promise<string> {
  const here: TreeEntry[] = [];
  const dirs = new Map<string, Record<string, string>>();
  for (const [path, text] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash === -1) {
      const file = await blob(text);
      objects.push(file);
      here.push({ mode: "100644", name: path, oid: file.oid });
    } else {
      const dir = path.slice(0, slash);
      dirs.set(dir, { ...dirs.get(dir), [path.slice(slash + 1)]: text });
    }
  }
  for (const [name, inner] of dirs)
    here.push({ mode: "40000", name, oid: await treeOf(inner, objects) });
  // git sorts a tree's entries by name, a directory as if it ended in "/".
  const key = (entry: TreeEntry) =>
    entry.mode === "40000" ? `${entry.name}/` : entry.name;
  here.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  const made = await tree(here);
  objects.push(made);
  return made.oid;
}

async function pushFiles(
  user: TestUser,
  repo: string,
  branch: string,
  files: Record<string, string>,
  old: string = ZERO,
): Promise<string> {
  const objects: GitObject[] = [];
  const root = await treeOf(files, objects);
  const head = await commit({ tree: root, message: "site" });
  objects.push(head);
  const response = await call(
    "POST",
    `/${user.login}/${repo}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: `refs/heads/${branch}`, oldOid: old, newOid: head.oid }],
        objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  return head.oid;
}

// A request to a site host.
async function site(
  host: string,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://${host}${path}`, { method, headers }),
    env,
    ctx,
  );
  const bytes = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(
    [204, 304].includes(response.status) ? null : bytes,
    response,
  );
}

function setSite(
  user: TestUser,
  repo: string,
  body: unknown,
  owner = user.login,
) {
  return call("PUT", `/api/repos/${owner}/${repo}/site`, {
    token: user.token,
    body,
  });
}

describe("static sites", () => {
  it("serves a branch's folder at the owner's host", async () => {
    const owner = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    await pushFiles(owner, repo, "pages", {
      "README.md": "not the site",
      "docs/index.html": "<h1>Home</h1>",
      "docs/guide/index.html": "<h1>Guide</h1>",
      "docs/app.js": "console.log(1)",
      "docs/404.html": "<h1>Lost</h1>",
    });
    const set = await setSite(owner, repo, { branch: "pages", dir: "docs" });
    expect(set.status).toBe(200);
    const view = (await set.json()) as {
      url: string;
      site: { live: boolean };
    };
    expect(view.url).toBe(`https://${owner.login}.sites.test/${repo}/`);
    expect(view.site.live).toBe(true);

    const host = `${owner.login}.sites.test`;
    const home = await site(host, `/${repo}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await home.text()).toBe("<h1>Home</h1>");
    // A directory is reached with its trailing "/".
    const bare = await site(host, `/${repo}`);
    expect(bare.status).toBe(301);
    expect(bare.headers.get("location")).toBe(`/${repo}/`);
    const guide = await site(host, `/${repo}/guide`);
    expect(guide.status).toBe(301);
    expect(guide.headers.get("location")).toBe(`/${repo}/guide/`);
    expect(await (await site(host, `/${repo}/guide/`)).text()).toBe(
      "<h1>Guide</h1>",
    );
    const script = await site(host, `/${repo}/app.js`);
    expect(script.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    // Revalidated by the blob's id.
    const etag = script.headers.get("etag")!;
    expect(
      (await site(host, `/${repo}/app.js`, { "if-none-match": etag })).status,
    ).toBe(304);
    // Weakened by compression on the way, and in a list: the same blob.
    expect(
      (
        await site(host, `/${repo}/app.js`, {
          "if-none-match": `"other", W/${etag}`,
        })
      ).status,
    ).toBe(304);
    // Outside the folder, or missing: the site's 404 page.
    const missing = await site(host, `/${repo}/README.md`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("<h1>Lost</h1>");
    expect((await site(host, `/${repo}/../x`)).status).toBe(404);
    expect((await site(host, `/${repo}/app.js`, {}, "POST")).status).toBe(405);

    // None of ore answers at a site host, whatever the credentials.
    const api = await site(host, "/api/user", {
      authorization: `Bearer ${owner.token}`,
    });
    expect(api.status).toBe(404);
    expect(await api.text()).not.toContain(owner.login);

    // A host of the domain that is no one's site is not ore either.
    for (const other of [
      "api.sites.test",
      "a_b.sites.test",
      "sites.test",
      `${host}.`,
    ]) {
      const answer = await site(other, "/login");
      expect(answer.status).toBe(404);
      expect(await answer.text()).toBe("Not found\n");
    }
    // The trailing-dot form of a site host is that site.
    expect((await site(`${host}.`, `/${repo}/`)).status).toBe(200);

    // The repository's view links its site.
    const repoView = (await (
      await call("GET", `/api/repos/${owner.login}/${repo}`, {
        token: owner.token,
      })
    ).json()) as { site: string | null };
    expect(repoView.site).toBe(view.url);

    // Private: not served, until public again.
    await call("PATCH", `/api/repos/${owner.login}/${repo}`, {
      token: owner.token,
      body: { visibility: "private" },
    });
    expect((await site(host, `/${repo}/`)).status).toBe(404);
    await call("PATCH", `/api/repos/${owner.login}/${repo}`, {
      token: owner.token,
      body: { visibility: "public" },
    });
    expect((await site(host, `/${repo}/`)).status).toBe(200);

    // Taken down.
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${repo}/site`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect((await site(host, `/${repo}/`)).status).toBe(404);
  });

  it("serves the root site from the repository named after the host", async () => {
    const owner = await createUser();
    const name = `${owner.login}.sites.test`;
    await createRepo(owner, name, { visibility: "public" });
    await pushFiles(owner, name, "main", {
      "index.html": "root",
      "blog/index.html": "blog",
    });
    const set = await setSite(owner, name, { branch: "main" });
    expect(((await set.json()) as { url: string }).url).toBe(
      `https://${name}/`,
    );
    expect(await (await site(name, "/")).text()).toBe("root");
    expect(await (await site(name, "/blog/")).text()).toBe("blog");
    // Its scripts load, but never as a service worker, which would
    // control every site of the owner's host.
    expect(
      (await site(name, "/index.html", { "service-worker": "script" })).status,
    ).toBe(403);
    // A repository's own site wins over a root folder of its name.
    const other = await createRepo(owner, "blog", { visibility: "public" });
    await pushFiles(owner, other, "main", { "index.html": "project" });
    await setSite(owner, other, { branch: "main" });
    expect(await (await site(name, "/blog/")).text()).toBe("project");
    // Renamed: the old address sends readers to the new one.
    expect(
      (
        await call("POST", `/api/repos/${owner.login}/blog/rename`, {
          token: owner.token,
          body: { name: "journal" },
        })
      ).status,
    ).toBe(200);
    const moved = await site(name, "/blog/x.html?a=1");
    expect(moved.status).toBe(301);
    expect(moved.headers.get("location")).toBe("/journal/x.html?a=1");
  });

  it("is for admins, and only for a branch", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const repo = await createRepo(owner, undefined, { visibility: "public" });
    const added = await call(
      "PUT",
      `/api/repos/${owner.login}/${repo}/collaborators/${writer.login}`,
      { token: owner.token, body: { role: "write" } },
    );
    expect(added.status).toBe(200);
    expect(
      (await setSite(writer, repo, { branch: "main" }, owner.login)).status,
    ).toBe(403);
    expect(
      (await setSite(owner, repo, { branch: "main", dir: "src" })).status,
    ).toBe(422);
    expect((await setSite(owner, repo, { branch: "a..b" })).status).toBe(422);
    // A site whose branch does not exist yet answers 404 until it does.
    expect((await setSite(owner, repo, { branch: "main" })).status).toBe(200);
    const host = `${owner.login}.sites.test`;
    expect((await site(host, `/${repo}/`)).status).toBe(404);
    await pushFiles(owner, repo, "main", { "index.html": "now" });
    expect(await (await site(host, `/${repo}/`)).text()).toBe("now");
    // Taken down and published again through the settings page's forms.
    await call("DELETE", `/api/repos/${owner.login}/${repo}/site`, {
      token: owner.token,
    });
    const login = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const settings = () =>
      call("GET", `/${owner.login}/${repo}/settings`, {
        headers: { cookie },
      }).then((r) => r.text());
    expect(await settings()).toContain("Publish site");
    const posted = await call("POST", `/${owner.login}/${repo}/site`, {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
        cookie,
      },
      rawBody: new URLSearchParams({
        csrf,
        branch: "main",
        dir: "",
      }).toString(),
    });
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toContain("done=site");
    const page = await settings();
    expect(page).toContain(`href="https://${host}/${repo}/"`);
    expect(page).toContain("Take the site down");

    // Archived, the site stays up, and can still be taken down.
    await call("PUT", `/api/repos/${owner.login}/${repo}/archive`, {
      token: owner.token,
    });
    expect(await (await site(host, `/${repo}/`)).text()).toBe("now");
    expect((await setSite(owner, repo, { branch: "main" })).status).toBe(403);
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${repo}/site`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect((await site(host, `/${repo}/`)).status).toBe(404);
  });
});
