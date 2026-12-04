// Archiving: an archived repository stays readable, cloneable and
// forkable, and refuses every write (API, forms, git pushes, LFS uploads)
// until an admin unarchives it.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";
const LFS_TYPE = "application/vnd.git-lfs+json";
const REASON =
  "this repository is archived and read-only; an admin can unarchive it";

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
  old: string = ZERO,
): Promise<{ status: number; text: string; oid: string }> {
  const c = await simpleCommit("README.md", `${ref}\n`, ref, parent);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: c.commitOid }],
      c.objects,
      "report-status",
    ),
  });
  return {
    status: response.status,
    text: new TextDecoder().decode(await response.arrayBuffer()),
    oid: c.commitOid,
  };
}

// A public repository with main pushed, an issue and a pull request, and
// a collaborator who may write.
async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "public" });
  const repo = `${owner.login}/${name}`;
  const main = await push(owner, repo, "refs/heads/main");
  expect(main.status).toBe(200);
  expect((await push(owner, repo, "refs/heads/feature", main.oid)).status).toBe(
    200,
  );
  const issue = await call("POST", `/api/repos/${repo}/issues`, {
    token: owner.token,
    body: { title: "An issue" },
  });
  expect(issue.status).toBe(201);
  const { number } = (await issue.json()) as { number: number };
  const pull = await call("POST", `/api/repos/${repo}/pulls`, {
    token: owner.token,
    body: { title: "A change", head: "feature", base: "main" },
  });
  expect(pull.status).toBe(201);
  const pullNumber = ((await pull.json()) as { number: number }).number;
  const writer = await createUser();
  await call("PUT", `/api/repos/${repo}/collaborators/${writer.login}`, {
    token: owner.token,
    body: { role: "write" },
  });
  return { owner, writer, name, repo, issue: number, pull: pullNumber, main };
}

async function archive(user: TestUser, repo: string, archived = true) {
  return call(archived ? "PUT" : "DELETE", `/api/repos/${repo}/archive`, {
    token: user.token,
  });
}

async function signIn(user: TestUser) {
  const response = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
  const info = await call("GET", "/api/session", { headers: { cookie } });
  const { csrf } = (await info.json()) as { csrf: string };
  return { cookie, csrf };
}

async function post(
  browser: { cookie: string; csrf: string },
  path: string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return call("POST", path, {
    headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
    rawBody: new URLSearchParams({ csrf: browser.csrf, ...fields }).toString(),
  });
}

describe("archiving", () => {
  it("is for admins, and shows on the repository", async () => {
    const { owner, writer, repo } = await fixture();
    expect((await archive(writer, repo)).status).toBe(403);
    const outsider = await createUser();
    expect((await archive(outsider, repo)).status).toBe(403);
    const archived = await archive(owner, repo);
    expect(archived.status).toBe(200);
    const body = (await archived.json()) as {
      archived: { at: string; by: string };
    };
    expect(body.archived).toEqual({
      at: expect.any(String),
      by: owner.login,
    });
    // Archiving again keeps the first time.
    const again = (await (await archive(owner, repo)).json()) as typeof body;
    expect(again.archived).toEqual(body.archived);
    const seen = (await (
      await call("GET", `/api/repos/${repo}`, { token: writer.token })
    ).json()) as typeof body;
    expect(seen.archived).toEqual(body.archived);
  });

  it("refuses every write through the API", async () => {
    const { owner, writer, repo, issue, pull, main } = await fixture();
    expect((await archive(owner, repo)).status).toBe(200);
    const attempts: [TestUser, string, string, unknown][] = [
      [writer, "POST", "/issues", { title: "Another" }],
      [writer, "POST", `/issues/${issue}/comments`, { body: "hi" }],
      [writer, "PATCH", `/issues/${issue}`, { state: "closed" }],
      [owner, "POST", "/labels", { name: "bug", color: "d73a4a" }],
      [writer, "PUT", `/pulls/${pull}/merge`, {}],
      [writer, "PUT", "/branches/new", { target: main.oid }],
      [
        writer,
        "PUT",
        "/contents/NEW.md",
        { content: btoa("new\n"), message: "add", branch: "main" },
      ],
      [owner, "POST", "/releases", { tag: "v1", target: "main" }],
      [owner, "PATCH", "", { description: "changed" }],
      [owner, "POST", "/rename", { name: "elsewhere" }],
      [
        owner,
        "POST",
        "/hooks",
        { url: "https://hooks.example/x", events: ["push"] },
      ],
    ];
    for (const [user, method, path, body] of attempts) {
      const response = await call(method, `/api/repos/${repo}${path}`, {
        token: user.token,
        body,
      });
      expect([method, path, response.status]).toEqual([method, path, 403]);
      expect(((await response.json()) as { reason: string }).reason).toBe(
        REASON,
      );
    }
    // Reads still work.
    expect(
      (await call("GET", `/api/repos/${repo}/issues/${issue}`)).status,
    ).toBe(200);
    expect((await call("GET", `/api/repos/${repo}/pulls/${pull}`)).status).toBe(
      200,
    );
  });

  it("takes no pushes and no LFS uploads, but still serves fetches", async () => {
    const { owner, repo, main } = await fixture();
    expect((await archive(owner, repo)).status).toBe(200);
    const pushed = await push(
      owner,
      repo,
      "refs/heads/main",
      main.oid,
      main.oid,
    );
    expect(pushed.status).toBe(403);
    expect(pushed.text).toContain("archived");
    const probe = await call(
      "GET",
      `/${repo}.git/info/refs?service=git-receive-pack`,
      { headers: { authorization: basic(owner.token) } },
    );
    await probe.arrayBuffer();
    expect(probe.status).toBe(403);
    const fetch = await call(
      "GET",
      `/${repo}.git/info/refs?service=git-upload-pack`,
      { headers: { "git-protocol": "version=2" } },
    );
    await fetch.arrayBuffer();
    expect(fetch.status).toBe(200);
    const upload = await call("POST", `/${repo}.git/info/lfs/objects/batch`, {
      headers: {
        accept: LFS_TYPE,
        "content-type": LFS_TYPE,
        authorization: basic(owner.token),
      },
      rawBody: JSON.stringify({
        operation: "upload",
        transfers: ["basic"],
        objects: [{ oid: "a".repeat(64), size: 3 }],
      }),
    });
    await upload.arrayBuffer();
    expect(upload.status).toBe(403);
  });

  it("still lets people star, watch and fork it, and admins delete it", async () => {
    const { owner, repo } = await fixture();
    expect((await archive(owner, repo)).status).toBe(200);
    const fan = await createUser();
    expect(
      (await call("PUT", `/api/repos/${repo}/star`, { token: fan.token }))
        .status,
    ).toBe(204);
    expect(
      (
        await call("PUT", `/api/repos/${repo}/subscription`, {
          token: fan.token,
          body: { watching: true },
        })
      ).status,
    ).toBeLessThan(300);
    const fork = await call("POST", `/api/repos/${repo}/forks`, {
      token: fan.token,
      body: {},
    });
    expect([201, 202]).toContain(fork.status);
    // The fork is not archived.
    expect((await fork.json()) as object).not.toHaveProperty("archived");
    expect(
      (await call("DELETE", `/api/repos/${repo}`, { token: owner.token }))
        .status,
    ).toBe(204);
  });

  it("takes writes again once unarchived", async () => {
    const { owner, writer, repo } = await fixture();
    expect((await archive(owner, repo)).status).toBe(200);
    expect((await archive(writer, repo, false)).status).toBe(403);
    const unarchived = await archive(owner, repo, false);
    expect(unarchived.status).toBe(200);
    expect((await unarchived.json()) as object).not.toHaveProperty("archived");
    expect(
      (
        await call("POST", `/api/repos/${repo}/issues`, {
          token: writer.token,
          body: { title: "Back" },
        })
      ).status,
    ).toBe(201);
  });

  it("works from the settings page, and pages offer no writes", async () => {
    const { owner, writer, name, repo, issue } = await fixture();
    const admin = await signIn(owner);
    const settings = await (
      await call("GET", `/${repo}/settings`, {
        headers: { cookie: admin.cookie },
      })
    ).text();
    expect(settings).toContain("Archive this repository");
    const done = await post(admin, `/${repo}/settings/archive`);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(
      `/${owner.login}/${name}/settings?done=archived`,
    );

    // The issue page has the banner and no comment form; the form itself
    // is refused with the archived message.
    const browser = await signIn(writer);
    const page = await (
      await call("GET", `/${repo}/issues/${issue}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(page).toContain("archived-banner");
    expect(page).not.toContain(`/issues/${issue}/comments"`);
    const refused = await post(browser, `/${repo}/issues/${issue}/comments`, {
      body: "hi",
    });
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toContain("error=archived");

    // Settings offer only unarchiving (and deleting) to the admin.
    const locked = await (
      await call("GET", `/${repo}/settings`, {
        headers: { cookie: admin.cookie },
      })
    ).text();
    expect(locked).toContain("Unarchive");
    expect(locked).not.toContain("Collaborators");
    const back = await post(admin, `/${repo}/settings/unarchive`);
    expect(back.headers.get("location")).toBe(
      `/${owner.login}/${name}/settings?done=unarchived`,
    );
    const reopened = await (
      await call("GET", `/${repo}/issues/${issue}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(reopened).not.toContain("archived-banner");
  });

  it("refuses an LFS upload with a token issued before archiving", async () => {
    const { owner, repo } = await fixture();
    const content = new TextEncoder().encode("big\n".repeat(100));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
    const oid = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
    const batch = await call("POST", `/${repo}.git/info/lfs/objects/batch`, {
      headers: {
        accept: LFS_TYPE,
        "content-type": LFS_TYPE,
        authorization: basic(owner.token),
      },
      rawBody: JSON.stringify({
        operation: "upload",
        transfers: ["basic"],
        objects: [{ oid, size: content.byteLength }],
      }),
    });
    expect(batch.status).toBe(200);
    const action = (
      (await batch.json()) as {
        objects: {
          actions: {
            upload: { href: string; header: Record<string, string> };
          };
        }[];
      }
    ).objects[0]!.actions.upload;
    expect((await archive(owner, repo)).status).toBe(200);
    const url = new URL(action.href);
    const put = await call("PUT", url.pathname + url.search, {
      headers: {
        ...action.header,
        "content-type": "application/octet-stream",
        "content-length": String(content.byteLength),
      },
      rawBody: content,
    });
    expect(put.status).toBe(403);
  });

  it("refuses an issue or pull request whose check raced the archive", async () => {
    const { owner, repo } = await fixture();
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const [login, name] = repo.split("/") as [string, string];
    // The record as a handler read it before the archive landed.
    const stale = await catalog.getRepo(login, name);
    expect((await archive(owner, repo)).status).toBe(200);
    const now = new Date().toISOString();
    await expect(
      catalog.createIssue(stale!, {
        title: "late",
        body: "",
        state: "open",
        author: owner.login,
        labels: [],
        assignees: [],
        comments: 0,
        createdAt: now,
        updatedAt: now,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
