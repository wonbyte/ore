// Tests for the install site, run by `npm run check` with `node --test`:
// the Worker's handler is called with Requests and a fake Cloudflare API
// (ore-cli's, cli/test/fake-cloudflare.mjs). Nothing touches the network.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  createTokenUrl,
  installPermissions,
} from "../../cli/src/permissions.mjs";
import {
  ACCOUNT,
  API_TOKEN,
  error,
  fakeFetch,
  healthyRoutes,
} from "../../cli/test/fake-cloudflare.mjs";
import worker from "../src/index.mjs";
import { PAGE_CSP, createHandler, sameSecret, scrub } from "../src/site.mjs";

const ORIGIN = "https://git.example.com";
const CSRF = "abcdefghijklmnopqrstuvwxyz012345";
const COOKIE = `__Host-ore-install-csrf=${CSRF}`;

// Everything the Worker could log goes through console; the tests fail if
// anything does.
/** @type {unknown[][]} */
let logged = [];
/** @type {Record<string, any>} */
const saved = {};
const METHODS = /** @type {const} */ ([
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "trace",
]);
beforeEach(() => {
  logged = [];
  for (const name of METHODS) {
    saved[name] = console[name];
    console[name] = (/** @type {unknown[]} */ ...args) => {
      logged.push(args);
    };
  }
});
afterEach(() => {
  for (const name of METHODS) console[name] = saved[name];
  assert.deepEqual(logged, [], "the Worker logged");
});

/**
 * @param {Record<string, string>} fields
 * @param {{ headers?: Record<string, string>, body?: string }} [options]
 */
function post(fields, options = {}) {
  return new Request(`${ORIGIN}/install/check`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
      cookie: COOKIE,
      ...options.headers,
    },
    body:
      options.body ?? new URLSearchParams({ csrf: CSRF, ...fields }).toString(),
  });
}

/** @param {Response} res */
async function everything(res) {
  return (
    [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n") +
    "\n" +
    (await res.text())
  );
}

test("the install page explains the install and links the prefilled token form", async () => {
  const res = await createHandler()(new Request(`${ORIGIN}/install`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const page = await res.text();
  assert.match(page, /Workers Paid/);
  // The link is ore-cli's, from cli/src/permissions.mjs, for an install
  // with a custom domain.
  const link = createTokenUrl(installPermissions({ domain: "example.com" }));
  assert.ok(page.includes(`href="${link.replaceAll("&", "&amp;")}"`), page);
  assert.match(
    link,
    /^https:\/\/dash\.cloudflare\.com\/\?to=\/:account\/api-tokens&permissionGroupKeys=/,
  );
  assert.match(
    decodeURIComponent(link),
    /"key":"workers_routes","type":"edit"/,
  );
  // The permissions the link cannot fill in are listed to add by hand.
  assert.match(page, /Account &gt; Artifacts &gt; Edit/);
  assert.match(page, /Zone &gt; Zone &gt; Read/);
  // No script of any kind.
  assert.doesNotMatch(page, /<script/i);
  assert.match(page, /name="csrf" value="[A-Za-z0-9_-]{32}"/);
  const cookie = res.headers.get("set-cookie") ?? "";
  assert.match(
    cookie,
    /^__Host-ore-install-csrf=[A-Za-z0-9_-]{32}; Path=\/; Secure; HttpOnly; SameSite=Strict/,
  );
  assert.equal(
    cookie.split(";")[0]?.split("=")[1],
    page.match(/name="csrf" value="([^"]+)"/)?.[1],
  );
});

test("the token link follows the chosen options", async () => {
  const res = await createHandler()(
    new Request(`${ORIGIN}/install?mail=on&ssh=on`),
  );
  const page = await res.text();
  // No domain: no zone permissions, so SSH is dropped too.
  const link = createTokenUrl(installPermissions({ mail: true }));
  assert.ok(page.includes(link.replaceAll("&", "&amp;")));
  assert.doesNotMatch(page, /Zone &gt;/);
  assert.match(page, /Email Sending/);
});

test("every response carries the security headers", async () => {
  const handle = createHandler();
  for (const req of [
    new Request(`${ORIGIN}/install`),
    new Request(`${ORIGIN}/install/style.css`),
    new Request(`${ORIGIN}/install/nothing`),
    new Request(`${ORIGIN}/install`, { method: "DELETE" }),
    post({ token: API_TOKEN }, { headers: { origin: "https://evil.example" } }),
  ]) {
    const res = await handle(req);
    assert.equal(res.headers.get("content-security-policy"), PAGE_CSP, req.url);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
  assert.match(PAGE_CSP, /default-src 'none'/);
  assert.doesNotMatch(PAGE_CSP, /script-src|unsafe/);
  const css = await handle(new Request(`${ORIGIN}/install/style.css`));
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(
    (await handle(new Request(`${ORIGIN}/install/nothing`))).status,
    404,
  );
});

test("a check runs ore-cli's preflight with GETs only and shows each check with its fix", async () => {
  const routes = healthyRoutes();
  delete routes[`/accounts/${ACCOUNT}/subscriptions`];
  const fake = fakeFetch(routes);
  const res = await createHandler({ fetch: fake.fetch })(
    post({ token: API_TOKEN, account: ACCOUNT, domain: "git.example.com" }),
  );
  assert.equal(res.status, 200);
  const page = await everything(res);
  assert.match(page, /Preflight result/);
  assert.match(page, /Acme/);
  for (const label of [
    "API token",
    "R2",
    "Artifacts",
    "Containers",
    "Domain",
  ]) {
    assert.match(
      page,
      new RegExp(
        `<span class="status">PASS</span>\\n<strong>${label}</strong>`,
      ),
    );
  }
  // The subscriptions answer 404: unknown plan, with its fix and what
  // Cloudflare said.
  assert.match(page, /WARN<\/span>\n<strong>Workers Paid<\/strong>/);
  assert.match(page, /Fix: add Account &gt; Billing &gt; Read/);
  assert.match(page, /Cloudflare said: HTTP 404/);
  // Every request was a GET to the API, carrying the token in its header
  // and nowhere else.
  assert.ok(fake.calls.length > 10);
  for (const call of fake.calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.url.origin, "https://api.cloudflare.com");
    assert.equal(call.headers.authorization, `Bearer ${API_TOKEN}`);
    assert.ok(!call.url.href.includes(API_TOKEN));
  }
  // The token is not in the page, its headers, or a cookie.
  assert.ok(!page.includes(API_TOKEN));
  assert.equal(res.headers.get("set-cookie"), null);
  // The form comes back with the other fields kept and the token empty.
  assert.match(page, /name="domain" value="git.example.com"/);
  assert.match(page, /<input id="token" name="token" type="password" required/);
});

test("the site words fixes for its form, not ore-cli's flags", async () => {
  const fake = fakeFetch({});
  const page = await (
    await createHandler({ fetch: fake.fetch })(post({ token: API_TOKEN }))
  ).text();
  assert.match(page, /Cloudflare rejected the token/);
  assert.match(page, /create a token with the link above/);
  assert.doesNotMatch(page, /CLOUDFLARE_API_TOKEN|--domain|--account/);
});

test("the token never comes back, even when Cloudflare repeats it", async () => {
  const routes = healthyRoutes();
  routes[`/accounts/${ACCOUNT}/r2/buckets`] = error(
    400,
    1,
    `bad token ${API_TOKEN}`,
  );
  routes[`/accounts/${ACCOUNT}/queues`] = new Error(
    `socket closed for ${API_TOKEN}`,
  );
  const fake = fakeFetch(routes);
  const res = await createHandler({ fetch: fake.fetch })(
    post({ token: API_TOKEN, account: ACCOUNT }),
  );
  const page = await everything(res);
  assert.ok(!page.includes(API_TOKEN));
  assert.match(page, /bad token \[your token\]/);
  assert.match(page, /socket closed for \[your token\]/);
  assert.equal(
    scrub(`a ${API_TOKEN} b ${API_TOKEN}`, API_TOKEN),
    "a [your token] b [your token]",
  );
});

test("a malformed form is refused with what to fix, before any request", async () => {
  const fake = fakeFetch(healthyRoutes());
  const res = await createHandler({ fetch: fake.fetch })(
    post({ token: `${API_TOKEN}<x>`, account: "acme", domain: "https://x" }),
  );
  assert.equal(res.status, 400);
  const page = await everything(res);
  assert.match(page, /Paste the API token/);
  assert.match(page, /32 hexadecimal characters/);
  assert.match(page, /host name such as git.example.com/);
  assert.ok(!page.includes(API_TOKEN));
  assert.equal(fake.calls.length, 0);
});

test("anything but a same-origin form POST with its CSRF value is refused unread", async () => {
  const fake = fakeFetch(healthyRoutes());
  const handle = createHandler({ fetch: fake.fetch });
  const fields = { token: API_TOKEN, account: ACCOUNT };
  const cases = [
    [new Request(`${ORIGIN}/install/check`), 405],
    [new Request(`${ORIGIN}/install/check?token=${API_TOKEN}`), 405],
    [new Request(`${ORIGIN}/install/check`, { method: "PUT", body: "x" }), 405],
    [new Request(`${ORIGIN}/install`, { method: "POST", body: "x" }), 405],
    [new Request(`${ORIGIN}/install`, { method: "DELETE" }), 405],
    [
      new Request(`${ORIGIN}/install/style.css`, {
        method: "PATCH",
        body: "x",
      }),
      405,
    ],
    [post(fields, { headers: { origin: "https://evil.example" } }), 403],
    [post(fields, { headers: { origin: "null" } }), 403],
    [post(fields, { headers: { "sec-fetch-site": "same-site" } }), 403],
    [post(fields, { headers: { cookie: "" } }), 403],
    [
      post(fields, {
        headers: {
          cookie: "__Host-ore-install-csrf=zyxwvutsrqponmlkjihgfedcba012345",
        },
      }),
      403,
    ],
    [post(fields, { body: new URLSearchParams(fields).toString() }), 403],
    [post(fields, { headers: { "content-type": "text/plain" } }), 415],
    [
      post(fields, {
        headers: { "content-type": "multipart/form-data; boundary=x" },
      }),
      415,
    ],
    [
      post(fields, {
        body: `csrf=${CSRF}&token=${API_TOKEN}&pad=${"x".repeat(5000)}`,
      }),
      413,
    ],
  ];
  for (const [req, status] of /** @type {[Request, number][]} */ (cases)) {
    const res = await handle(req);
    assert.equal(res.status, status, `${req.method} ${req.url}`);
    assert.ok(!(await everything(res)).includes(API_TOKEN));
  }
  const noOrigin = post(fields);
  noOrigin.headers.delete("origin");
  assert.equal((await handle(noOrigin)).status, 403);
  assert.equal(
    (
      await handle(new Request(`${ORIGIN}/install/check`, { method: "PUT" }))
    ).headers.get("allow"),
    "POST",
  );
  assert.equal(fake.calls.length, 0);
});

test("the Worker's default export serves the page", async () => {
  const res = await worker.fetch(new Request(`${ORIGIN}/install/`));
  assert.equal(res.status, 200);
});

test("CSRF values are compared whole", () => {
  assert.ok(sameSecret(CSRF, CSRF));
  assert.ok(!sameSecret(CSRF, `${CSRF.slice(0, -1)}6`));
  assert.ok(!sameSecret(CSRF, CSRF.slice(1)));
});

test("the entry module exports only its handler", async () => {
  // workerd reads every named export of the entry module as an
  // entrypoint, and refuses one that is not a handler.
  assert.deepEqual(Object.keys(await import("../src/index.mjs")), ["default"]);
});
