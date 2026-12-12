// `ore-cli preflight` against a fake Cloudflare API.

import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/main.mjs";
import { createTokenUrl, installPermissions } from "../src/permissions.mjs";
import {
  ACCOUNT,
  API_TOKEN,
  OTHER_ACCOUNT,
  error,
  fakeFetch,
  healthyRoutes,
  ok,
} from "./fake-cloudflare.mjs";

/**
 * Runs the command line against `routes`.
 *
 * @param {string[]} args  after `preflight`
 * @param {Record<string, any>} [routes]
 * @param {Record<string, string | undefined>} [env]
 */
async function run(
  args,
  routes = healthyRoutes(),
  env = { CLOUDFLARE_API_TOKEN: API_TOKEN },
) {
  const fake = fakeFetch(routes);
  let out = "";
  let err = "";
  const code = await main({
    argv: ["preflight", ...args],
    env,
    fetch: fake.fetch,
    stdout: (text) => (out += text),
    stderr: (text) => (err += text),
  });
  // Read-only, and the token never printed.
  for (const call of fake.calls)
    assert.equal(call.method, "GET", `${call.url}`);
  assert.ok(
    !out.includes(API_TOKEN) && !err.includes(API_TOKEN),
    "the token was printed",
  );
  assert.deepEqual(fake.unmatched, [], "requests the fake does not know");
  const json = args.includes("--json") ? JSON.parse(out) : undefined;
  return { code, out, err, json, calls: fake.calls };
}

/**
 * @param {any} json
 * @param {string} id
 */
function check(json, id) {
  const found = json.checks.find((/** @type {any} */ c) => c.id === id);
  assert.ok(found, `no check ${id}`);
  return found;
}

test("a ready account passes every check", async () => {
  const { code, json } = await run([
    "--domain",
    "git.example.com",
    "--mail",
    "--ssh",
    "--json",
  ]);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  assert.deepEqual(json.account, { id: ACCOUNT, name: "Acme" });
  assert.deepEqual(
    json.checks.map((/** @type {any} */ c) => [c.id, c.status]),
    [
      ["token", "pass"],
      ["account", "pass"],
      ["workers-paid", "pass"],
      ["r2", "pass"],
      ["artifacts", "pass"],
      ["containers", "pass"],
      ["workflows", "pass"],
      ["durable-objects", "pass"],
      ["queues", "pass"],
      ["d1", "pass"],
      ["kv", "pass"],
      ["zone", "pass"],
      ["mail", "pass"],
      ["ssh", "pass"],
    ],
  );
  assert.match(check(json, "zone").detail, /active zone example\.com/);
  assert.deepEqual(json.summary, { pass: 14, fail: 0, warn: 0, unknown: 0 });
});

test("the table names each check, the permissions and the create-token link", async () => {
  const { code, out } = await run(["--domain", "git.example.com"]);
  assert.equal(code, 0);
  assert.match(
    out,
    /^ore-cli preflight: account Acme \(0123456789abcdef0123456789abcdef\), domain git\.example\.com/,
  );
  assert.match(out, /^PASS {4}Artifacts {8}reachable/m);
  assert.match(
    out,
    /0 failed, 0 warnings, 0 unknown\. Nothing blocks an install\./,
  );
  assert.match(out, /Account {2}Workers Scripts +Edit/);
  assert.match(out, /Zone {5}DNS +Edit/);
  assert.match(
    out,
    /Zone permissions go on the zone of git\.example\.com only\./,
  );
  assert.ok(
    out.includes(
      "https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=",
    ),
  );
});

test("a missing permission names the permission group", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/artifacts/namespaces`] = error(
    403,
    10000,
    "Authentication error",
  );
  const { code, json, out } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 1);
  const artifacts = check(json, "artifacts");
  assert.equal(artifacts.status, "fail");
  assert.equal(artifacts.detail, "the token lacks Account > Artifacts > Read");
  assert.equal(artifacts.raw, "HTTP 403: 10000 Authentication error");
  assert.equal(check(json, "workers-paid").status, "pass");
  assert.ok(!out.includes(API_TOKEN));
});

test("a product that is not enabled says how to enable it", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/r2/buckets`] = error(
    403,
    10042,
    "Please enable R2 through the Cloudflare Dashboard.",
  );
  const { code, json } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 1);
  const r2 = check(json, "r2");
  assert.equal(r2.status, "fail");
  assert.equal(r2.detail, "R2 is not enabled on this account");
  assert.match(
    r2.fix,
    new RegExp(`https://dash\\.cloudflare\\.com/${ACCOUNT}/r2/overview`),
  );
});

test("a Free account fails Workers Paid and the Paid-only products", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/subscriptions`] = ok([]);
  routes[`/accounts/${ACCOUNT}/artifacts/namespaces`] = error(
    403,
    10403,
    "Artifacts is only available on the Workers Paid plan.",
  );
  routes[`/accounts/${ACCOUNT}/containers/applications`] = error(
    403,
    10403,
    "Containers requires a paid plan.",
  );
  const { code, json, out } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 1);
  const paid = check(json, "workers-paid");
  assert.equal(paid.status, "fail");
  assert.match(paid.detail, /no Workers Paid subscription/);
  assert.match(paid.fix, /workers\/plans/);
  assert.equal(check(json, "artifacts").detail, "Artifacts needs a paid plan");
  assert.equal(
    check(json, "containers").detail,
    "Containers needs a paid plan",
  );
  assert.equal(json.summary.fail, 3);
  assert.ok(!out.includes(API_TOKEN));
});

test("a listed Workers Free subscription fails Workers Paid", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/subscriptions`] = ok([
    { rate_plan: { id: "workers_free", public_name: "Workers Free" } },
  ]);
  const { code, json } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 1);
  assert.match(
    check(json, "workers-paid").detail,
    /on Workers Free \/ workers_free/,
  );
});

test("without Billing Read, Workers Paid is inferred, or failed on a plan error", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/subscriptions`] = error(
    403,
    10000,
    "Authentication error",
  );
  const inferred = await run(["--domain", "git.example.com", "--json"], routes);
  assert.equal(inferred.code, 0);
  const paid = check(inferred.json, "workers-paid");
  assert.equal(paid.status, "warn");
  assert.match(
    paid.detail,
    /Billing > Read.*inferred from Artifacts and Containers/,
  );

  routes[`/accounts/${ACCOUNT}/artifacts/namespaces`] = error(
    403,
    10403,
    "Artifacts is only available on the Workers Paid plan.",
  );
  const free = await run(["--domain", "git.example.com", "--json"], routes);
  assert.equal(free.code, 1);
  assert.equal(check(free.json, "workers-paid").status, "fail");
  assert.match(
    check(free.json, "workers-paid").detail,
    /Artifacts answered that it needs a paid plan/,
  );
});

test("several accounts and none chosen: lists them and stops", async () => {
  const routes = healthyRoutes();
  routes["/accounts"] = ok(
    [
      { id: ACCOUNT, name: "Acme" },
      { id: OTHER_ACCOUNT, name: "Side project" },
    ],
    { page: 1, total_pages: 1 },
  );
  const { code, json, calls } = await run(["--json"], routes);
  assert.equal(code, 1);
  assert.equal(json.account, null);
  assert.equal(json.accounts.length, 2);
  const account = check(json, "account");
  assert.equal(account.status, "fail");
  assert.match(account.fix, /--account <id>/);
  assert.ok(
    calls.every((c) => !c.url.pathname.includes(`/accounts/${ACCOUNT}/`)),
    "probed an account",
  );

  const text = await run([], routes);
  assert.match(
    text.out,
    /Accounts the token sees \(pick one with --account <id>\):\n {2}0123456789abcdef0123456789abcdef {2}Acme\n {2}fedcba9876543210fedcba9876543210 {2}Side project/,
  );

  const picked = await run(
    ["--account", ACCOUNT, "--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(picked.code, 0);
  assert.deepEqual(picked.json.account, { id: ACCOUNT, name: "Acme" });

  const fromEnv = await run(["--domain", "git.example.com", "--json"], routes, {
    CLOUDFLARE_API_TOKEN: API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  });
  assert.equal(fromEnv.code, 0);

  const unseen = await run(
    ["--account", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "--json"],
    routes,
  );
  assert.equal(unseen.code, 1);
  assert.match(
    check(unseen.json, "account").detail,
    /cannot see account a{32}/,
  );
});

test("accounts are read across pages", async () => {
  const routes = healthyRoutes();
  routes["/accounts"] = ok([{ id: ACCOUNT, name: "Acme" }], {
    page: 1,
    total_pages: 2,
  });
  const fake = fakeFetch(routes);
  let page2 = 0;
  /** @type {typeof globalThis.fetch} */
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    if (
      url.pathname.endsWith("/accounts") &&
      url.searchParams.get("page") === "2"
    ) {
      page2++;
      return Response.json(
        ok([{ id: OTHER_ACCOUNT, name: "Two" }], { page: 2, total_pages: 2 })
          .body,
      );
    }
    return fake.fetch(input, init);
  };
  let out = "";
  const code = await main({
    argv: ["preflight", "--json"],
    env: { CLOUDFLARE_API_TOKEN: API_TOKEN },
    fetch,
    stdout: (t) => (out += t),
    stderr: () => {},
  });
  assert.equal(code, 1);
  assert.equal(page2, 1);
  assert.deepEqual(
    JSON.parse(out).accounts.map((/** @type {any} */ a) => a.id),
    [ACCOUNT, OTHER_ACCOUNT],
  );
});

test("no domain warns that stratadb's read cache will not work", async () => {
  const { code, json } = await run(["--json"]);
  assert.equal(code, 0);
  const zone = check(json, "zone");
  assert.equal(zone.status, "warn");
  assert.match(zone.detail, /stratadb's read cache/);
  assert.equal(json.domain, null);
  assert.ok(
    !json.permissions.some((/** @type {any} */ p) => p.scope === "zone"),
  );
});

test("a domain without a zone, or on a pending zone, fails", async () => {
  const missing = await run(["--domain", "git.elsewhere.org", "--json"], {
    ...healthyRoutes(),
    "/zones?name=git.elsewhere.org": ok([]),
    "/zones?name=elsewhere.org": ok([]),
  });
  assert.equal(missing.code, 1);
  assert.equal(
    check(missing.json, "zone").detail,
    "no zone in this account holds git.elsewhere.org",
  );

  const routes = healthyRoutes();
  routes["/zones?name=example.com"] = ok([
    {
      id: "zone1",
      name: "example.com",
      status: "pending",
      plan: { name: "Free Website" },
    },
  ]);
  const pending = await run(["--domain", "git.example.com", "--json"], routes);
  assert.equal(pending.code, 1);
  assert.equal(
    check(pending.json, "zone").detail,
    "the zone example.com is pending, not active",
  );

  routes["/zones?name=git.example.com"] = error(
    403,
    9109,
    "Unauthorized to access requested resource",
  );
  const denied = await run(["--domain", "git.example.com", "--json"], routes);
  assert.equal(
    check(denied.json, "zone").detail,
    "the token lacks Zone > Zone > Read",
  );
});

test("--ssh fails on a Free zone and without a domain", async () => {
  const routes = healthyRoutes();
  routes["/zones?name=example.com"] = ok([
    {
      id: "zone1",
      name: "example.com",
      status: "active",
      plan: { name: "Free Website", legacy_id: "free" },
    },
  ]);
  const free = await run(
    ["--domain", "git.example.com", "--ssh", "--json"],
    routes,
  );
  assert.equal(free.code, 1);
  assert.match(
    check(free.json, "ssh").detail,
    /Pro or Business zone; example\.com is on Free Website/,
  );

  const noDomain = await run(["--ssh", "--json"]);
  assert.equal(noDomain.code, 1);
  assert.match(check(noDomain.json, "ssh").detail, /--ssh needs --domain/);
});

test("--mail fails without a sending domain, and names its permission", async () => {
  const routes = healthyRoutes();
  routes["/zones/zone1/email/sending/subdomains"] = ok([]);
  const none = await run(
    ["--domain", "git.example.com", "--mail", "--json"],
    routes,
  );
  assert.equal(none.code, 1);
  assert.equal(
    check(none.json, "mail").detail,
    "no sending domain is onboarded on example.com",
  );

  routes[`/accounts/${ACCOUNT}/email/sending/limits`] = error(
    403,
    10000,
    "Authentication error",
  );
  const denied = await run(
    ["--domain", "git.example.com", "--mail", "--json"],
    routes,
  );
  assert.equal(
    check(denied.json, "mail").detail,
    "the token lacks Account > Email Sending > Read",
  );
  assert.ok(
    denied.json.permissions.some(
      (/** @type {any} */ p) => p.group === "Email Sending",
    ),
  );
});

test("an unrecognised error is unknown, with the raw error, and fails nothing", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/queues`] = error(
    500,
    10001,
    "Internal server error",
  );
  routes[`/accounts/${ACCOUNT}/d1/database`] = new TypeError("fetch failed");
  const { code, json } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 0);
  const queues = check(json, "queues");
  assert.equal(queues.status, "unknown");
  assert.equal(queues.raw, "HTTP 500: 10001 Internal server error");
  const d1 = check(json, "d1");
  assert.equal(d1.status, "unknown");
  assert.equal(d1.raw, "no answer from the API: fetch failed");
});

test("no token, or a rejected one, fails without probing", async () => {
  const none = await run(["--json"], healthyRoutes(), {});
  assert.equal(none.code, 1);
  assert.equal(none.calls.length, 0);
  assert.equal(
    check(none.json, "token").detail,
    "CLOUDFLARE_API_TOKEN is not set",
  );
  assert.ok(
    none.json.createTokenUrl.startsWith("https://dash.cloudflare.com/"),
  );

  const rejected = await run(["--json"], {
    "/user/tokens/verify": error(401, 1000, "Invalid API Token"),
    "/accounts": error(401, 1000, "Invalid API Token"),
  });
  assert.equal(rejected.code, 1);
  assert.equal(rejected.json.checks.length, 1);
  assert.equal(check(rejected.json, "token").status, "fail");
  assert.equal(
    check(rejected.json, "token").raw,
    "HTTP 401: 1000 Invalid API Token",
  );
});

test("an account-owned token verifies at the account", async () => {
  const routes = healthyRoutes();
  routes["/user/tokens/verify"] = error(401, 1000, "Invalid API Token");
  const { code, json } = await run(
    ["--domain", "git.example.com", "--json"],
    routes,
  );
  assert.equal(code, 0);
  assert.equal(check(json, "token").detail, "active account token");

  routes[`/accounts/${ACCOUNT}/tokens/verify`] = ok({
    id: "tok1",
    status: "expired",
  });
  const expired = await run(["--json"], routes);
  assert.equal(expired.code, 1);
  assert.equal(
    check(expired.json, "token").detail,
    "the account token is expired",
  );
});

test("usage errors exit 2, and a token is never taken from the arguments", async () => {
  /** @param {string[]} argv */
  const usage = async (argv) => {
    let err = "";
    const code = await main({
      argv,
      env: {},
      fetch: async () => assert.fail("fetched"),
      stdout: () => {},
      stderr: (t) => (err += t),
    });
    return { code, err };
  };
  const token = await usage(["preflight", "--token", "abc"]);
  assert.equal(token.code, 2);
  assert.match(token.err, /only read from CLOUDFLARE_API_TOKEN/);
  assert.equal((await usage(["preflight", "--account", "acme"])).code, 2);
  assert.equal((await usage(["preflight", "--domain", "not a host"])).code, 2);
  assert.equal((await usage(["deploy"])).code, 2);
  assert.equal((await usage(["help"])).code, 0);
});

test("the create-token link holds only documented keys", () => {
  const permissions = installPermissions({
    domain: "git.example.com",
    mail: true,
    ssh: true,
  });
  const url = new URL(createTokenUrl(permissions));
  assert.equal(url.origin, "https://dash.cloudflare.com");
  assert.equal(url.searchParams.get("to"), "/:account/api-tokens");
  assert.equal(url.searchParams.get("name"), "ore-install");
  assert.deepEqual(
    JSON.parse(url.searchParams.get("permissionGroupKeys") ?? ""),
    [
      { key: "workers_scripts", type: "edit" },
      { key: "workers_kv_storage", type: "edit" },
      { key: "workers_r2", type: "edit" },
      { key: "d1", type: "edit" },
      { key: "queues", type: "edit" },
      { key: "billing", type: "read" },
      { key: "workers_routes", type: "edit" },
      { key: "dns", type: "edit" },
    ],
  );
  assert.deepEqual(
    permissions.filter((p) => !p.key).map((p) => p.group),
    [
      "Artifacts",
      "Workers Containers",
      "Email Sending",
      "Zone",
      "Zone Settings",
    ],
  );
});
