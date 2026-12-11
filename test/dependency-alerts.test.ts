// Dependency alerts (src/security/dependencies.ts): package-lock.json at
// the default branch's head is checked against a fake of the OSV API that
// stands in for the global fetch.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { MAX_DEPENDENCY_SCANNED_REPOS_PER_OWNER } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { requestLogger } from "../src/log";
import {
  compareVersions,
  fixedIn,
  lockedPackages,
  MAX_LOCKED_PACKAGES,
  recordDependencyScans,
  RESCAN_AFTER_MS,
  rescanDependencies,
} from "../src/security/dependencies";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
  unique,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const logger = requestLogger("test");

// Runs the scheduled handler's minute, a day ahead, until it has scanned
// this repository afresh. Other tests' repositories share the rescan
// list, so they are taken off it first, and this one is made due as if
// its last scan were long ago (a push mark would only reuse that scan).
async function rescanUntil(owner: string, name: string): Promise<void> {
  const repo = await catalog.getRepo(owner, name);
  if (repo === null) throw new Error("no such repository");
  for (const entry of await catalog.listDependencyScans())
    if (entry.generation !== repo.generation)
      await catalog.indexDependencyScan(entry, null);
  await catalog.indexDependencyScan(repo, new Date(0).toISOString());
  const was = (await catalog.getDependencyScan(repo))?.scannedAt;
  for (let minute = 1; minute <= 20; minute += 1) {
    await rescanDependencies(
      env,
      catalog,
      logger,
      new Date(Date.now() + RESCAN_AFTER_MS + minute * 60_000),
    );
    if ((await catalog.getDependencyScan(repo))?.scannedAt !== was) return;
  }
  throw new Error("the rescan never reached the repository");
}

interface Advisory {
  id: string;
  package: string;
  versions: string[];
  severity?: string;
  summary?: string;
  fixed?: string;
  aliases?: string[];
}

class FakeOsv {
  advisories: Advisory[] = [];
  queries = 0;
  details = 0;
  down = false;

  fetch(passThrough: typeof fetch): typeof fetch {
    return async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.host !== "api.osv.dev") return passThrough(request);
      if (this.down) return new Response("unavailable", { status: 503 });
      if (url.pathname === "/v1/querybatch") {
        this.queries += 1;
        const body = (await request.json()) as {
          queries: { package: { name: string }; version: string }[];
        };
        return Response.json({
          results: body.queries.map((query) => {
            const vulns = this.advisories
              .filter(
                (each) =>
                  each.package === query.package.name &&
                  each.versions.includes(query.version),
              )
              .map((each) => ({
                id: each.id,
                modified: "2026-01-01T00:00:00Z",
              }));
            return vulns.length === 0 ? {} : { vulns };
          }),
        });
      }
      const one = /^\/v1\/vulns\/(.+)$/.exec(url.pathname);
      const found = this.advisories.find(
        (each) => each.id === decodeURIComponent(one?.[1] ?? ""),
      );
      if (found === undefined)
        return Response.json({ message: "Not Found" }, { status: 404 });
      this.details += 1;
      return Response.json({
        id: found.id,
        summary: found.summary ?? "",
        aliases: found.aliases ?? [],
        database_specific:
          found.severity === undefined ? {} : { severity: found.severity },
        affected: [
          {
            package: { name: found.package, ecosystem: "npm" },
            ranges: [
              {
                type: "SEMVER",
                events: [
                  { introduced: "0" },
                  ...(found.fixed === undefined
                    ? []
                    : [{ fixed: found.fixed }]),
                ],
              },
            ],
          },
        ],
      });
    };
  }
}

function lockfile(
  packages: Record<string, { version: string; dev?: boolean }>,
) {
  return JSON.stringify(
    {
      name: "app",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "1.0.0" },
        ...Object.fromEntries(
          Object.entries(packages).map(([path, entry]) => [
            path,
            { version: entry.version, ...(entry.dev ? { dev: true } : {}) },
          ]),
        ),
      },
    },
    null,
    2,
  );
}

async function push(
  owner: TestUser,
  name: string,
  file: string,
  text: string,
  parent?: string,
): Promise<string> {
  const made = await simpleCommit(file, text, "lockfile", parent);
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [
          {
            ref: "refs/heads/main",
            oldOid: parent ?? ZERO,
            newOid: made.commitOid,
          },
        ],
        made.objects,
        "report-status",
      ),
    },
  );
  expect(response.status).toBe(200);
  return made.commitOid;
}

interface AlertsView {
  path: string;
  scan: {
    scannedAt: string;
    sha: string;
    found: boolean;
    packages: number;
    omitted: number;
    error?: string;
  } | null;
  alerts: {
    key: string;
    id: string;
    package: string;
    version: string;
    severity: string;
    summary: string;
    fixed?: string;
    aliases?: string[];
    dev?: boolean;
    dismissed?: { by: string; reason: string; comment?: string };
  }[];
}

describe("dependency alerts", () => {
  let osv: FakeOsv;
  beforeEach(() => {
    osv = new FakeOsv();
    vi.stubGlobal("fetch", osv.fetch(globalThis.fetch.bind(globalThis)));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists every pinned package once, from each lockfile version", () => {
    expect(
      lockedPackages({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/a": { version: "1.0.0" },
          "node_modules/a/node_modules/@s/b": { version: "2.0.0", dev: true },
          "node_modules/c": { version: "1.0.0", dev: true },
          "node_modules/x/node_modules/c": { version: "1.0.0" },
          "node_modules/linked": { link: true, resolved: "../linked" },
          "node_modules/git": { version: "git+https://example.com/x.git" },
          "packages/local": { version: "0.0.1" },
        },
      }),
    ).toEqual([
      { name: "@s/b", version: "2.0.0", dev: true },
      { name: "a", version: "1.0.0", dev: false },
      { name: "c", version: "1.0.0", dev: false },
    ]);
    expect(
      lockedPackages({
        lockfileVersion: 3,
        packages: {
          "node_modules/fsevents": { version: "2.3.3", devOptional: true },
        },
      }),
    ).toEqual([{ name: "fsevents", version: "2.3.3", dev: true }]);
    expect(
      lockedPackages({
        lockfileVersion: 1,
        dependencies: {
          a: {
            version: "1.0.0",
            dependencies: { b: { version: "3.1.4", dev: true } },
          },
        },
      }),
    ).toEqual([
      { name: "a", version: "1.0.0", dev: false },
      { name: "b", version: "3.1.4", dev: true },
    ]);
    expect(lockedPackages("nonsense")).toEqual([]);
  });

  it("name the fix of the release line the version is on", () => {
    expect(compareVersions("1.2.3", "1.2.10")).toBe(-1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0")).toBe(-1);
    expect(compareVersions("2.0.0-rc.10", "2.0.0-rc.2")).toBe(1);
    expect(compareVersions("1.0.0+build", "1.0.0")).toBe(0);
    const advisory = {
      affected: [
        {
          package: { name: "lib", ecosystem: "npm" },
          ranges: [
            {
              type: "SEMVER",
              events: [{ introduced: "0" }, { fixed: "1.2.6" }],
            },
            {
              type: "SEMVER",
              events: [{ introduced: "2.0.0" }, { fixed: "2.0.3" }],
            },
          ],
        },
      ],
    };
    expect(fixedIn(advisory, "lib", "2.0.1")).toBe("2.0.3");
    expect(fixedIn(advisory, "lib", "1.0.0")).toBe("1.2.6");
    // Between the lines: the lowest fix above it.
    expect(fixedIn(advisory, "lib", "1.5.0")).toBe("2.0.3");
    expect(fixedIn(advisory, "lib", "3.0.0")).toBeUndefined();
    expect(fixedIn(advisory, "other", "1.0.0")).toBeUndefined();
  });

  it("are found, dismissed with a reason, and reopened", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const api = `/api/repos/${owner.login}/${name}/dependency-alerts`;
    osv.advisories = [
      {
        id: "GHSA-aaaa-bbbb-cccc",
        package: "left-pad",
        versions: ["1.0.0"],
        severity: "MODERATE",
        summary: "Prototype pollution\nin left-pad",
        fixed: "1.0.1",
        aliases: ["CVE-2026-0001"],
      },
      {
        id: "GHSA-dddd-eeee-ffff",
        package: "@s/web",
        versions: ["2.0.0"],
        severity: "CRITICAL",
        summary: "Remote code execution",
      },
    ];

    // Not scanned yet.
    let response = await call("GET", api, { token: owner.token });
    expect(response.status).toBe(200);
    expect(((await response.json()) as AlertsView).scan).toBeNull();
    // Readers do not see them.
    response = await call("GET", api, { token: reader.token });
    expect(response.status).toBe(403);

    const sha = await push(
      owner,
      name,
      "package-lock.json",
      lockfile({
        "node_modules/left-pad": { version: "1.0.0" },
        "node_modules/@s/web": { version: "2.0.0", dev: true },
        "node_modules/safe": { version: "3.0.0" },
      }),
    );
    response = await call("POST", `${api}/scan`, { token: owner.token });
    expect(response.status).toBe(200);
    let view = (await response.json()) as AlertsView;
    expect(view.scan).toMatchObject({
      sha,
      found: true,
      packages: 3,
      omitted: 0,
    });
    expect(view.alerts.map((alert) => [alert.severity, alert.id])).toEqual([
      ["critical", "GHSA-dddd-eeee-ffff"],
      ["moderate", "GHSA-aaaa-bbbb-cccc"],
    ]);
    expect(view.alerts[0]).toMatchObject({ package: "@s/web", dev: true });
    expect(view.alerts[1]).toMatchObject({
      summary: "Prototype pollution in left-pad",
      fixed: "1.0.1",
      aliases: ["CVE-2026-0001"],
    });

    const key = view.alerts[1]?.key ?? "";
    response = await call("POST", `${api}/dismiss`, {
      token: owner.token,
      body: { alert: key, reason: "maybe" },
    });
    expect(response.status).toBe(422);
    response = await call("POST", `${api}/dismiss`, {
      token: owner.token,
      body: { alert: "GHSA-x nothing@1.0.0", reason: "tolerable" },
    });
    expect(response.status).toBe(404);
    response = await call("POST", `${api}/dismiss`, {
      token: owner.token,
      body: { alert: key, reason: "not_used", comment: "server only" },
    });
    expect(response.status).toBe(200);
    view = (await response.json()) as AlertsView;
    expect(view.alerts[1]?.dismissed).toMatchObject({
      by: owner.login,
      reason: "not_used",
      comment: "server only",
    });

    // A rescan keeps the dismissal while the same version is pinned.
    await rescanUntil(owner.login, name);
    response = await call("GET", api, { token: owner.token });
    view = (await response.json()) as AlertsView;
    expect(view.alerts[1]?.dismissed?.reason).toBe("not_used");

    response = await call("POST", `${api}/reopen`, {
      token: owner.token,
      body: { alert: key },
    });
    expect(response.status).toBe(200);
    view = (await response.json()) as AlertsView;
    expect(view.alerts[1]?.dismissed).toBeUndefined();
    // Reopening again is what was asked.
    response = await call("POST", `${api}/reopen`, {
      token: owner.token,
      body: { alert: key },
    });
    expect(response.status).toBe(200);
  });

  it("record a failed scan and keep the alerts before it", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const api = `/api/repos/${owner.login}/${name}/dependency-alerts`;
    osv.advisories = [
      { id: "OSV-2026-1", package: "a", versions: ["1.0.0"], severity: "HIGH" },
    ];
    await push(
      owner,
      name,
      "package-lock.json",
      lockfile({ "node_modules/a": { version: "1.0.0" } }),
    );
    let response = await call("POST", `${api}/scan`, { token: owner.token });
    expect(((await response.json()) as AlertsView).alerts).toHaveLength(1);

    osv.down = true;
    await rescanUntil(owner.login, name);
    response = await call("GET", api, { token: owner.token });
    const view = (await response.json()) as AlertsView;
    expect(view.scan?.error).toBe("osv.dev answered 503");
    expect(view.alerts.map((alert) => alert.id)).toEqual(["OSV-2026-1"]);
  });

  it("refuse to look up a lockfile pinning too many packages", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const api = `/api/repos/${owner.login}/${name}/dependency-alerts`;
    const packages = Object.fromEntries(
      Array.from({ length: MAX_LOCKED_PACKAGES + 1 }, (_, i) => [
        `node_modules/p${i}`,
        { version: "1.0.0" },
      ]),
    );
    await push(owner, name, "package-lock.json", lockfile(packages));
    const response = await call("POST", `${api}/scan`, { token: owner.token });
    const view = (await response.json()) as AlertsView;
    expect(view.scan?.error).toBe(
      `package-lock.json pins over ${MAX_LOCKED_PACKAGES} packages and was not looked up`,
    );
    expect(osv.queries).toBe(0);
  });

  it("record an answer from OSV that is not JSON as a failed scan", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const api = `/api/repos/${owner.login}/${name}/dependency-alerts`;
    await push(
      owner,
      name,
      "package-lock.json",
      lockfile({ "node_modules/a": { version: "1.0.0" } }),
    );
    const real = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(new Request(input, init).url).host === "api.osv.dev"
          ? new Response("<html>proxy</html>", { status: 200 })
          : real(input, init),
    );
    const response = await call("POST", `${api}/scan`, { token: owner.token });
    expect(response.status).toBe(200);
    const view = (await response.json()) as AlertsView;
    expect(view.scan?.error).toMatch(/^osv\.dev's answer could not be read/);
    // The lockfile was there: the page must not say there is none.
    expect(view.scan?.found).toBe(true);
  });

  it("are marked due by a push to the default branch only", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = await catalog.getRepo(owner.login, name);
    if (repo === null) throw new Error("no repository");
    const event = (ref: string) => ({
      type: "push" as const,
      owner: owner.login,
      repo: name,
      generation: repo.generation,
      by: owner.login,
      at: new Date().toISOString(),
      ref,
      before: "0".repeat(40),
      after: "1".repeat(40),
      kind: "update" as const,
      requestId: "test",
    });
    const entry = async () =>
      (await catalog.listDependencyScans()).find(
        (each) => each.generation === repo.generation,
      );
    await catalog.indexDependencyScan(repo, null);
    await recordDependencyScans(catalog, logger, [event("refs/heads/feature")]);
    expect(await entry()).toBeUndefined();
    await recordDependencyScans(catalog, logger, [
      event(`refs/heads/${repo.defaultBranch}`),
    ]);
    expect((await entry())?.pushed).toBe(true);
    // The scheduled handler takes it, and a repository with no lockfile
    // leaves the list.
    await rescanUntil(owner.login, name);
    expect(await entry()).toBeUndefined();
  });

  it("take turns between pushes and daily rescans", async () => {
    const owner = await createUser();
    const [pushed, daily] = await Promise.all([
      createRepo(owner),
      createRepo(owner),
    ]);
    const text = lockfile({ "node_modules/a": { version: "1.0.0" } });
    await push(owner, pushed, "package-lock.json", text);
    await push(owner, daily, "package-lock.json", text);
    const [a, b] = await Promise.all([
      catalog.getRepo(owner.login, pushed),
      catalog.getRepo(owner.login, daily),
    ]);
    if (a === null || b === null) throw new Error("no repository");
    for (const entry of await catalog.listDependencyScans())
      await catalog.indexDependencyScan(entry, null);
    await catalog.indexDependencyScan(b, new Date(0).toISOString());
    // Two minutes in a row, a push that changed the lockfile is waiting
    // (the digest is made stale so it is looked up again).
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    for (const at of [1, 2]) {
      const last = await catalog.getDependencyScan(a);
      if (last !== null)
        await catalog.putDependencyScan(a, { ...last, digest: "changed" });
      await catalog.markDependencyScanDue(a);
      await rescanDependencies(
        env,
        catalog,
        logger,
        new Date(minute + RESCAN_AFTER_MS + at * 60_000),
      );
    }
    // The daily rescan had its turn.
    expect((await catalog.getDependencyScan(b))?.packages).toBe(1);
    await catalog.indexDependencyScan(a, null);
    await catalog.indexDependencyScan(b, null);
  });

  it("keep one owner to a share of the rescan list", async () => {
    const listed = async (ref: { generation: string }) =>
      (await catalog.listDependencyScans()).some(
        (entry) => entry.generation === ref.generation,
      );
    const owner = unique("many");
    const refs = Array.from(
      { length: MAX_DEPENDENCY_SCANNED_REPOS_PER_OWNER + 1 },
      (_, i) => ({ owner, name: `r${i}`, generation: unique("g") }),
    );
    const other = {
      owner: unique("other"),
      name: "r",
      generation: unique("g"),
    };
    try {
      for (const ref of refs.slice(0, -1)) {
        await catalog.markDependencyScanDue(ref);
        expect(await listed(ref)).toBe(true);
      }
      // The owner's next repository is left off, by a push or a scan;
      // another owner's still goes on.
      const last = refs.at(-1)!;
      await catalog.markDependencyScanDue(last);
      await catalog.indexDependencyScan(last, new Date().toISOString());
      expect(await listed(last)).toBe(false);
      await catalog.markDependencyScanDue(other);
      expect(await listed(other)).toBe(true);
    } finally {
      for (const ref of [...refs, other])
        await catalog.indexDependencyScan(ref, null);
    }
  });

  it("say so when there is no lockfile", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const api = `/api/repos/${owner.login}/${name}/dependency-alerts`;
    await push(owner, name, "README.md", "hi\n");
    const response = await call("POST", `${api}/scan`, { token: owner.token });
    expect(response.status).toBe(200);
    const view = (await response.json()) as AlertsView;
    expect(view.scan).toMatchObject({ found: false, packages: 0 });
    expect(view.alerts).toEqual([]);
    expect(osv.queries).toBe(0);
    // Nothing to rescan daily.
    expect(
      (await catalog.listDependencyScans()).some(
        (entry) => entry.owner === owner.login && entry.name === name,
      ),
    ).toBe(false);
  });

  it("are dismissed from the Security page's forms", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    osv.advisories = [
      { id: "GHSA-form-test-0001", package: "a", versions: ["1.0.0"] },
    ];
    await push(
      owner,
      name,
      "package-lock.json",
      lockfile({ "node_modules/a": { version: "1.0.0" } }),
    );
    const login = await call("POST", "/login", {
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BASE,
      },
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const session = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = (path: string, fields: Record<string, string>) =>
      call("POST", `/${owner.login}/${name}/security/dependencies/${path}`, {
        rawBody: new URLSearchParams({
          csrf: session.csrf,
          ...fields,
        }).toString(),
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
      });
    let response = await form("scan", {});
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/${owner.login}/${name}/security?done=scanned#dependencies`,
    );
    response = await form("dismiss", {
      alert: "GHSA-form-test-0001 a@1.0.0",
      reason: "tolerable",
      comment: "",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("done=dismissed");
    response = await form("dismiss", {
      alert: "GHSA-gone a@9.9.9",
      reason: "tolerable",
    });
    expect(response.headers.get("location")).toContain("error=alert-gone");
  });
});
