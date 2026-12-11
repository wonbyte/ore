// Repository import through Artifacts. The one test that reaches GitHub
// skips itself when the network is unavailable; everything else stages
// states directly in the catalog.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  IMPORT_MAX_AGE_MS,
  IMPORT_NOT_FOUND_GRACE_MS,
  reconcileImport,
} from "../src/catalog/imports";
import { artifactsRepoName, type RepoRecord } from "../src/catalog/model";
import { requestLogger } from "../src/log";
import { StrataClient } from "../src/catalog/stratadb";
import {
  concatBytes,
  decodeText,
  encodePkt,
  FLUSH_PKT,
  PktReader,
} from "../src/pktline";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
} from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const SOURCE = "https://github.com/wonbyte/ore";

type View = {
  state: string;
  defaultBranch: string;
  import?: { url: string; branch: string | null; failure?: string };
};

async function importRepo(token: string, body: unknown): Promise<Response> {
  return call("POST", "/api/repos/import", { token, body });
}

async function lsRefs(
  owner: string,
  name: string,
  token: string,
): Promise<string[]> {
  const body = concatBytes([
    encodePkt("command=ls-refs\n"),
    new TextEncoder().encode("0001"),
    encodePkt("ref-prefix refs/heads/\n"),
    FLUSH_PKT,
  ]);
  const response = await call("POST", `/${owner}/${name}.git/git-upload-pack`, {
    headers: {
      authorization: basic(token),
      "git-protocol": "version=2",
      "content-type": "application/x-git-upload-pack-request",
    },
    rawBody: body,
  });
  if (response.status !== 200)
    throw new Error(`ls-refs answered ${response.status}`);
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const out: string[] = [];
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind === "data")
      out.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return out;
}

// Writes an "importing" record for a repository whose storage is in the
// given state, to exercise reconciliation without a slow import.
async function plantImporting(
  owner: string,
  name: string,
  artifactsName: string,
  startedAt = new Date().toISOString(),
): Promise<RepoRecord> {
  const now = new Date().toISOString();
  const repo: RepoRecord = {
    owner,
    name,
    generation: crypto.randomUUID(),
    state: "importing",
    description: "",
    visibility: "private",
    defaultBranch: "main",
    artifactsName,
    artifactsId: "pending",
    artifactsRemote: "http://127.0.0.1/pending",
    createdAt: now,
    updatedAt: now,
    lastPushAt: null,
    importSource: {
      url: "https://example.com/x.git",
      branch: null,
      depth: null,
      startedAt,
    },
  };
  await catalog.reserveRepoName(owner, name);
  await catalog.createRepoRecord(repo);
  return repo;
}

describe("repository import", () => {
  it("imports a public repository and serves it through git and the API", async () => {
    const owner = await createUser();
    const name = unique("imp");
    const response = await importRepo(owner.token, {
      name,
      source: { url: SOURCE, branch: "main", depth: 1 },
      visibility: "public",
    });
    if (
      response.status === 422 &&
      /could not be reached/.test(
        ((await response.clone().json()) as { reason: string }).reason,
      )
    ) {
      console.warn("skipping: GitHub not reachable from this test run");
      return;
    }
    expect([201, 202]).toContain(response.status);
    const first = (await response.json()) as View;
    expect(first.import).toMatchObject({ url: SOURCE, branch: "main" });

    const ready = await waitFor(async () => {
      const view = (await (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
        })
      ).json()) as View;
      return view.state === "active" ? view : undefined;
    }, 60_000);
    expect(ready.defaultBranch).toBe("main");

    const refs = await lsRefs(owner.login, name, owner.token);
    expect(refs.some((line) => line.endsWith(" refs/heads/main"))).toBe(true);
    const commits = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/commits?limit=1`, {
        token: owner.token,
      })
    ).json()) as { commits: { message: string }[] };
    expect(commits.commits).toHaveLength(1);
    // Public: anyone may read it once active.
    expect(
      (await call("GET", `/api/repos/${owner.login}/${name}`)).status,
    ).toBe(200);
    // Its storage reports where it came from, so createRepo never adopts it.
    using repo = await env.ARTIFACTS.get(artifactsRepoName(owner.login, name));
    expect((await repo.info()).source).toContain("github.com/wonbyte/ore");
  });

  it("refuses private or missing sources without taking the name", async () => {
    const owner = await createUser();
    const name = unique("imp");
    const response = await importRepo(owner.token, {
      name,
      source: { url: "https://github.com/wonbyte/definitely-not-a-repo-xyz" },
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      reason: expect.stringMatching(
        /private or does not exist|could not be reached/,
      ),
    });
    // The name is free again: a plain create works.
    expect(
      (await call("POST", "/api/repos", { token: owner.token, body: { name } }))
        .status,
    ).toBe(201);
  });

  it("validates the request", async () => {
    const owner = await createUser();
    const cases: unknown[] = [
      { name: "a" },
      { name: "a", source: { url: "http://example.com/x.git" } },
      { name: "a", source: { url: "https://user:pw@example.com/x.git" } },
      { name: "a", source: { url: "not a url" } },
      { name: "a", source: { url: "https://example.com/x.git", depth: 0 } },
      {
        name: "a",
        source: { url: "https://example.com/x.git", branch: "a..b" },
      },
      { name: "bad--name", source: { url: "https://example.com/x.git" } },
    ];
    for (const body of cases) {
      expect(
        (await importRepo(owner.token, body)).status,
        JSON.stringify(body),
      ).toBe(422);
    }
    const readToken = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "write" },
      })
    ).json()) as { token: string };
    expect(
      (
        await importRepo(readToken.token, {
          name: "x",
          source: { url: "https://example.com/x.git" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await importRepo(owner.token, {
          name: "x",
          owner: (await createUser()).login,
          source: { url: "https://example.com/x.git" },
        })
      ).status,
    ).toBe(403);
  });

  it("moves an importing record to active once its storage exists", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const name = unique("imp");
    await env.ARTIFACTS.create(artifactsRepoName(owner.login, name));
    await plantImporting(
      owner.login,
      name,
      artifactsRepoName(owner.login, name),
    );
    const seen = (await (
      await call("GET", `/api/repos/${owner.login}/${name}`, {
        token: owner.token,
      })
    ).json()) as View;
    expect(seen.state).toBe("active");
    expect(
      (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(404);
  });

  it("keeps a young import whose storage is not visible yet, and gives git a 503", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const name = unique("imp");
    // No storage at all: NOT_FOUND inside the grace period means "not yet".
    await plantImporting(owner.login, name, `not-yet-${name}`);
    const view = (await (
      await call("GET", `/api/repos/${owner.login}/${name}`, {
        token: owner.token,
      })
    ).json()) as View;
    expect(view.state).toBe("importing");

    const git = await call(
      "GET",
      `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: basic(owner.token) } },
    );
    expect(git.status).toBe(503);
    expect(git.headers.get("retry-after")).toBe("5");
    expect(
      (
        await call(
          "GET",
          `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
          { headers: { authorization: basic(outsider.token) } },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
        )
      ).status,
    ).toBe(401);

    // Admins see it in their listing; outsiders do not.
    const mine = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: owner.token,
      })
    ).json()) as { repos: { name: string; state: string }[] };
    expect(mine.repos.find((repo) => repo.name === name)?.state).toBe(
      "importing",
    );
    const theirs = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: outsider.token,
      })
    ).json()) as { repos: { name: string }[] };
    expect(theirs.repos.map((repo) => repo.name)).not.toContain(name);

    // Metadata can be edited while waiting.
    expect(
      (
        await call("PATCH", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
          body: { description: "soon" },
        })
      ).status,
    ).toBe(200);
  });

  it("marks an import whose storage never appeared as failed, visibly and deletably", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const name = unique("imp");
    const old = new Date(
      Date.now() - IMPORT_NOT_FOUND_GRACE_MS - 1000,
    ).toISOString();
    await plantImporting(owner.login, name, `never-created-${name}`, old);
    const view = (await (
      await call("GET", `/api/repos/${owner.login}/${name}`, {
        token: owner.token,
      })
    ).json()) as View;
    expect(view.state).toBe("import_failed");
    expect(view.import?.failure).toMatch(/did not complete/);
    expect(
      (
        await call("GET", `/api/repos/${owner.login}/${name}`, {
          token: outsider.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
          { headers: { authorization: basic(owner.token) } },
        )
      ).status,
    ).toBe(404);
    const listed = (await (
      await call("GET", `/api/owners/${owner.login}/repos`, {
        token: owner.token,
      })
    ).json()) as { repos: { name: string; state: string }[] };
    expect(listed.repos.find((repo) => repo.name === name)?.state).toBe(
      "import_failed",
    );
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${name}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (await call("POST", "/api/repos", { token: owner.token, body: { name } }))
        .status,
    ).toBe(201);
  });

  it("asks storage about a private import only for callers with a role on it", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const name = unique("imp");
    const old = new Date(
      Date.now() - IMPORT_NOT_FOUND_GRACE_MS - 1000,
    ).toISOString();
    await plantImporting(owner.login, name, `never-created-${name}`, old);
    // An outsider gets the answer a missing repository gets, without the
    // storage round trip that would tell the two apart by time: the
    // record is not brought up to date.
    for (const path of [
      `/api/repos/${owner.login}/${name}`,
      `/api/repos/${owner.login}/${name}/issues`,
    ]) {
      expect((await call("GET", path)).status).toBe(401);
      expect((await call("GET", path, { token: outsider.token })).status).toBe(
        404,
      );
    }
    for (const authorization of [undefined, basic(outsider.token)])
      expect(
        (
          await call(
            "GET",
            `/${owner.login}/${name}.git/info/refs?service=git-upload-pack`,
            authorization === undefined ? {} : { headers: { authorization } },
          )
        ).status,
      ).toBe(authorization === undefined ? 401 : 404);
    expect((await catalog.getRepo(owner.login, name))?.state).toBe("importing");
    // Its owner's read does.
    const view = (await (
      await call("GET", `/api/repos/${owner.login}/${name}`, {
        token: owner.token,
      })
    ).json()) as View;
    expect(view.state).toBe("import_failed");
  });

  it("gives up an import that Artifacts keeps reporting in progress past the maximum age", async () => {
    const owner = await createUser();
    const name = unique("imp");
    const stuck = {
      code: "IMPORT_IN_PROGRESS",
      name: "ArtifactsError",
      message: "still importing",
    };
    const artifacts = {
      get: async () => {
        throw Object.assign(new Error(stuck.message), stuck);
      },
    } as unknown as Artifacts;
    const young = await plantImporting(owner.login, name, `stuck-${name}`);
    const logger = requestLogger("test");
    expect(
      (await reconcileImport({ ARTIFACTS: artifacts }, catalog, young, logger))
        .state,
    ).toBe("importing");
    const started = Date.parse(
      young.importSource?.startedAt ?? young.createdAt,
    );
    const later = await reconcileImport(
      { ARTIFACTS: artifacts },
      catalog,
      young,
      logger,
      started + IMPORT_MAX_AGE_MS + 1,
    );
    expect(later.state).toBe("import_failed");
    expect(later.importSource?.failure).toMatch(/given up/);
  });

  it("waits on a fork Artifacts reports in progress", async () => {
    const owner = await createUser();
    const name = unique("fork");
    const artifacts = {
      get: async () => {
        throw Object.assign(new Error("still forking"), {
          code: "FORK_IN_PROGRESS",
          name: "ArtifactsError",
        });
      },
    } as unknown as Artifacts;
    const young = await plantImporting(owner.login, name, `fork-${name}`);
    expect(
      (
        await reconcileImport(
          { ARTIFACTS: artifacts },
          catalog,
          young,
          requestLogger("test"),
        )
      ).state,
    ).toBe("importing");
  });

  it("answers a failed import with an error, not 201", async () => {
    // Artifacts' import() succeeds but the storage is gone by the first
    // check and the grace period has passed: the record is import_failed
    // and the caller must not read success.
    const owner = await createUser();
    const name = unique("imp");
    const old = new Date(
      Date.now() - IMPORT_NOT_FOUND_GRACE_MS - 1000,
    ).toISOString();
    const planted = await plantImporting(
      owner.login,
      name,
      `gone-${name}`,
      old,
    );
    const result = await reconcileImport(
      env,
      catalog,
      planted,
      requestLogger("test"),
    );
    expect(result.state).toBe("import_failed");
  });

  it("never adopts leftover storage that holds imported data", async () => {
    const owner = await createUser();
    const name = unique("imp");
    // Storage with a source, as an interrupted import leaves behind.
    try {
      await env.ARTIFACTS.import({
        source: { url: SOURCE, depth: 1 },
        target: { name: artifactsRepoName(owner.login, name) },
      });
    } catch {
      console.warn("skipping: GitHub not reachable from this test run");
      return;
    }
    const response = await call("POST", "/api/repos", {
      token: owner.token,
      body: { name },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      reason: expect.stringMatching(/operator must remove/),
    });
    expect(
      (
        await importRepo(owner.token, {
          name,
          source: { url: SOURCE, depth: 1 },
        })
      ).status,
    ).toBe(409);
  });

  it("keeps plain creates working beside imports", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    expect(
      (await importRepo(owner.token, { name, source: { url: SOURCE } })).status,
    ).toBe(409);
  });

  it("shows an import's state on the repository page, and takes the form", async () => {
    const owner = await createUser();
    const signedIn = await call("POST", "/login", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const page = async (path: string) => {
      const response = await call("GET", path, { headers: { cookie } });
      return { status: response.status, html: await response.text() };
    };
    // Still copying: said so, with no file listing.
    const young = unique("imp");
    await plantImporting(owner.login, young, `not-yet-${young}`);
    const importing = await page(`/${owner.login}/${young}`);
    expect(importing.status).toBe(200);
    expect(importing.html).toContain(">importing</span>");
    expect(importing.html).toContain("https://example.com/x.git");
    expect(importing.html).not.toContain("This repository is empty");
    expect(importing.html).toContain('rel="external">Refresh</a>');
    expect((await page(`/${owner.login}`)).html).toContain(">importing</span>");
    // Failed: the reason, and the way to free the name.
    const failed = unique("imp");
    await plantImporting(
      owner.login,
      failed,
      `never-created-${failed}`,
      new Date(Date.now() - IMPORT_NOT_FOUND_GRACE_MS - 1000).toISOString(),
    );
    const broken = await page(`/${owner.login}/${failed}`);
    expect(broken.status).toBe(200);
    expect(broken.html).toMatch(/failed: [^<]*did not complete/);
    expect(broken.html).toContain(`href="/${owner.login}/${failed}/delete"`);
    // The home page's form, and a source it cannot take.
    expect((await page("/")).html).toContain('action="/new/import"');
    const refused = await call("POST", "/new/import", {
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      rawBody: new URLSearchParams({
        csrf,
        name: unique("imp"),
        url: "http://example.com/x.git",
      }).toString(),
    });
    expect(refused.headers.get("location")).toBe("/?error=import-refused");
    const badBranch = await call("POST", "/new/import", {
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      rawBody: new URLSearchParams({
        csrf,
        name: unique("imp"),
        url: "https://example.com/x.git",
        branch: "a..b",
      }).toString(),
    });
    expect(badBranch.headers.get("location")).toBe("/?error=import-branch");
  });
});
