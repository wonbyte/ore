// OAuth for ore's MCP server (src/auth/oauth.ts, src/api/oauthserver.ts):
// discovery from /mcp's 401, Dynamic Client Registration and Client ID
// Metadata Documents, the consent page behind sign-in, codes with PKCE,
// access tokens good for /mcp only, refresh token rotation and reuse
// detection, and revocation by the user, the client and a revoke-all.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeDigest, s256 } from "../src/auth/oauth";
import { forgetClientDocuments } from "../src/auth/oauthclients";
import { scanLines } from "../src/git/secrets";
import { rateTier } from "../src/ratelimit";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = "https://app.example/callback";
const PROTOCOL = "2025-06-18";

function form(fields: Record<string, string | string[]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields))
    for (const one of Array.isArray(value) ? value : [value])
      params.append(key, one);
  return params.toString();
}

function postForm(
  path: string,
  fields: Record<string, string | string[]>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call("POST", path, {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    rawBody: form(fields),
  });
}

function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

async function signIn(token: string): Promise<string> {
  const response = await postForm("/login", { token }, { origin: BASE });
  expect(response.status).toBe(303);
  return cookieOf(response);
}

// An admin-scoped token's user, signed in.
async function signedIn(): Promise<{ user: TestUser; cookie: string }> {
  const user = await createUser();
  return { user, cookie: await signIn(user.token) };
}

async function registerClient(
  body: Record<string, unknown> = {},
): Promise<string> {
  const response = await call("POST", "/oauth/register", {
    body: {
      client_name: "Test Agent",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...body,
    },
  });
  expect(response.status).toBe(201);
  const answer = (await response.json()) as { client_id: string };
  return answer.client_id;
}

// A verifier of 43 or more unreserved characters.
function verifierOf(seed: string): string {
  return `${seed}-${"v".repeat(50)}`;
}

interface Flow {
  clientId: string;
  redirectUri?: string;
  verifier?: string;
  state?: string;
  resource?: string | null;
  extra?: Record<string, string>;
}

async function authorizeQuery(flow: Flow): Promise<string> {
  const verifier = flow.verifier ?? verifierOf("flow");
  return new URLSearchParams({
    response_type: "code",
    client_id: flow.clientId,
    redirect_uri: flow.redirectUri ?? REDIRECT,
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
    state: flow.state ?? "st-1",
    scope: "read write",
    ...(flow.resource === null ? {} : { resource: flow.resource ?? RESOURCE }),
    ...flow.extra,
  }).toString();
}

function csrfOf(html: string): string {
  const match = /name="csrf" value="([0-9a-f]{64})"/.exec(html);
  expect(match).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

function hiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(
    /<input type="hidden" name="([a-z_]+)" value="([^"]*)">/g,
  ))
    fields[match[1] as string] = (match[2] as string)
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"');
  return fields;
}

// Opens the consent page and answers it; the redirect's URL.
async function consent(
  cookie: string,
  flow: Flow,
  choice: Record<string, string | string[]> = { access: "write" },
  decision = "approve",
): Promise<URL> {
  const page = await call(
    "GET",
    `/oauth/authorize?${await authorizeQuery(flow)}`,
    { headers: { cookie } },
  );
  expect(page.status).toBe(200);
  const html = await page.text();
  const answer = await postForm(
    "/oauth/authorize",
    { ...hiddenFields(html), ...choice, decision },
    { origin: BASE, cookie },
  );
  expect(answer.status).toBe(303);
  return new URL(answer.headers.get("location") as string);
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

async function exchange(
  clientId: string,
  code: string,
  verifier = verifierOf("flow"),
  extra: Record<string, string> = {},
): Promise<Response> {
  return postForm("/oauth/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
    ...extra,
  });
}

async function connect(
  cookie: string,
  clientId: string,
  choice: Record<string, string | string[]> = { access: "write" },
): Promise<Tokens> {
  const back = await consent(cookie, { clientId }, choice);
  const code = back.searchParams.get("code") as string;
  const response = await exchange(clientId, code);
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

function refresh(
  clientId: string,
  token: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return postForm("/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: clientId,
    ...extra,
  });
}

let rpcId = 1;
async function mcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Response> {
  return call("POST", "/mcp", {
    token,
    headers: {
      accept: "application/json, text/event-stream",
      ...(method === "initialize" ? {} : { "mcp-protocol-version": PROTOCOL }),
    },
    body: { jsonrpc: "2.0", id: rpcId++, method, params },
  });
}

async function tool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const response = await mcp(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return {
    isError: body.result.isError === true,
    text: body.result.content.map((block) => block.text).join("\n"),
  };
}

describe("discovery", () => {
  it("points a 401 from /mcp at the resource metadata", async () => {
    const response = await call("POST", "/mcp", { body: {} });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer realm="ore", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
    const bad = await call("POST", "/mcp", {
      headers: { authorization: "Bearer nope" },
      body: {},
    });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("serves the resource and server metadata", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const response = await call("GET", path);
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(await response.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [BASE],
        scopes_supported: ["read", "write"],
      });
    }
    const server = await call("GET", "/.well-known/oauth-authorization-server");
    expect(server.status).toBe(200);
    expect(await server.json()).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      client_id_metadata_document_supported: true,
    });
    // No OpenID Connect discovery: ore is not an OpenID provider.
    expect(
      (await call("GET", "/.well-known/openid-configuration")).status,
    ).toBe(404);
  });
});

describe("registration", () => {
  it("registers public clients and refuses the rest", async () => {
    const response = await call("POST", "/oauth/register", {
      body: { client_name: "Agent", redirect_uris: [REDIRECT] },
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      client_id: expect.stringMatching(/^[a-z0-9]{24}$/),
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    });
    const refusals: [Record<string, unknown>, string][] = [
      [{ redirect_uris: [] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["http://evil.example/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["javascript:alert(1)"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://app.example/cb#x"] }, "invalid_redirect_uri"],
      [
        {
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "client_secret_basic",
        },
        "invalid_client_metadata",
      ],
      [
        { redirect_uris: [REDIRECT], grant_types: ["client_credentials"] },
        "invalid_client_metadata",
      ],
    ];
    for (const [body, error] of refusals) {
      const refused = await call("POST", "/oauth/register", { body });
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe(error);
    }
    // Loopback http and an app's own scheme are fine.
    expect(
      (
        await call("POST", "/oauth/register", {
          body: {
            redirect_uris: [
              "http://127.0.0.1:33418/callback",
              "http://localhost:8080/cb",
              "com.example.app:/oauth",
            ],
          },
        })
      ).status,
    ).toBe(201);
  });
});

describe("the authorization code flow", () => {
  it("connects a registered client end to end", async () => {
    const { user, cookie } = await signedIn();
    const repo = await createRepo(user);
    const clientId = await registerClient();

    // Signed out: to sign-in, and back here after.
    const query = await authorizeQuery({ clientId });
    const out = await call("GET", `/oauth/authorize?${query}`);
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`,
    );

    // The consent page: the client's name, the redirect host, a warning.
    const page = await call("GET", `/oauth/authorize?${query}`, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self' https://app.example");
    const html = await page.text();
    expect(html).toContain("Test Agent");
    expect(html).toContain("ore has not verified this app");
    expect(html).toContain("app.example");
    expect(csrfOf(html)).toMatch(/^[0-9a-f]{64}$/);

    const back = await consent(cookie, { clientId, state: "xyz" });
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe(BASE);
    const code = back.searchParams.get("code") as string;
    expect(code).toMatch(/^[a-z0-9]{48}$/);

    const exchanged = await exchange(clientId, code);
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
    const tokens = (await exchanged.json()) as Tokens;
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read write",
    });
    expect(tokens.access_token).toMatch(/^oreat_/);
    expect(tokens.refresh_token).toMatch(/^orert_/);

    // The access token works at /mcp, and the tools reach the API with it.
    expect(
      (
        await mcp(tokens.access_token, "initialize", {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        })
      ).status,
    ).toBe(200);
    const made = await tool(tokens.access_token, "create_issue", {
      owner: user.login,
      name: repo,
      title: "From an OAuth app",
    });
    expect(made.isError, made.text).toBe(false);

    // ...and nowhere else: not the API, not git, not sign-in.
    expect(
      (await call("GET", "/api/user", { token: tokens.access_token })).status,
    ).toBe(401);
    expect(
      (
        await call("POST", `/api/repos/${user.login}/${repo}/issues`, {
          token: tokens.access_token,
          body: { title: "direct" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          "GET",
          `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
          {
            headers: {
              authorization: `Basic ${btoa(`x:${tokens.access_token}`)}`,
            },
          },
        )
      ).status,
    ).toBe(401);
    const login = await postForm(
      "/login",
      { token: tokens.access_token },
      { origin: BASE },
    );
    expect(login.headers.get("location")).toContain("error=invalid");

    // Refresh: a new pair; the old access token lasts out its hour.
    const refreshed = await refresh(clientId, tokens.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as Tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(next.access_token, "tools/list")).status).toBe(200);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(200);

    // The user sees it in settings.
    const listed = (await (
      await call("GET", "/api/user/oauth-grants", { token: user.token })
    ).json()) as {
      grants: {
        id: string;
        clientName: string;
        scope: string;
        redirectHost: string;
      }[];
    };
    expect(listed.grants).toEqual([
      expect.objectContaining({
        clientName: "Test Agent",
        scope: "write",
        redirectHost: "app.example",
      }),
    ]);

    // The replaced refresh token used again: the grant goes, with every
    // token of it.
    const reused = await refresh(clientId, tokens.refresh_token);
    expect(reused.status).toBe(400);
    expect(((await reused.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
    expect((await mcp(next.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(clientId, next.refresh_token)).status).toBe(400);
    expect(
      (
        (await (
          await call("GET", "/api/user/oauth-grants", { token: user.token })
        ).json()) as { grants: unknown[] }
      ).grants,
    ).toEqual([]);
  });

  it("denies, and keeps the client's state", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    const back = await consent(cookie, { clientId, state: "s9" }, {}, "deny");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s9");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("holds a grant to the access chosen", async () => {
    const { user, cookie } = await signedIn();
    const [mine, other] = [await createRepo(user), await createRepo(user)];
    const clientId = await registerClient();
    // Read only: no issue.
    const read = await connect(cookie, clientId, { access: "read" });
    expect(read.scope).toBe("read");
    const refused = await tool(read.access_token, "create_issue", {
      owner: user.login,
      name: mine,
      title: "no",
    });
    expect(refused.isError).toBe(true);
    // One repository and issues:write only: the other one is missing.
    const narrow = await connect(cookie, clientId, {
      access: "write",
      repositories: `${user.login}/${mine}`,
      actions: ["issues:write"],
    });
    expect(
      (
        await tool(narrow.access_token, "create_issue", {
          owner: user.login,
          name: mine,
          title: "yes",
        })
      ).isError,
    ).toBe(false);
    const missing = await tool(narrow.access_token, "get_repository", {
      owner: user.login,
      name: other,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("404");
    // A repository the user cannot read is refused on the page.
    const page = await call(
      "GET",
      `/oauth/authorize?${await authorizeQuery({ clientId })}`,
      { headers: { cookie } },
    );
    const answer = await postForm(
      "/oauth/authorize",
      {
        ...hiddenFields(await page.text()),
        access: "write",
        repositories: "nobody/nothing",
        decision: "approve",
      },
      { origin: BASE, cookie },
    );
    expect(answer.status).toBe(422);
  });

  it("caps a grant at the session's token", async () => {
    const owner = await createUser();
    const issued = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "read", label: "reader" },
      })
    ).json()) as { token: string; id: string };
    const cookie = await signIn(issued.token);
    const clientId = await registerClient();
    const page = await call(
      "GET",
      `/oauth/authorize?${await authorizeQuery({ clientId })}`,
      { headers: { cookie } },
    );
    const html = await page.text();
    expect(html).toContain("read access only");
    const answer = await postForm(
      "/oauth/authorize",
      { ...hiddenFields(html), access: "write", decision: "approve" },
      { origin: BASE, cookie },
    );
    expect(answer.status).toBe(422);
    // Read is fine, and ends with the token behind it.
    const tokens = await connect(cookie, clientId, { access: "read" });
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(200);
    expect(
      (
        await call("DELETE", `/api/user/tokens/${issued.id}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
  });
});

describe("client ID metadata documents", () => {
  const CLIENT = "https://client.example/oauth/client.json";
  const original = globalThis.fetch;
  let document: unknown;
  let fetched = 0;

  beforeEach(() => {
    forgetClientDocuments();
    fetched = 0;
    document = {
      client_id: CLIENT,
      client_name: "Metadata Agent",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url === CLIENT) {
        fetched++;
        expect(request.redirect).toBe("manual");
        return new Response(JSON.stringify(document), {
          headers: { "content-type": "application/json" },
        });
      }
      if (request.url === "https://client.example/big.json")
        return new Response("x".repeat(20_000));
      if (request.url === "https://client.example/moved.json")
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/" },
        });
      return original(input, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = original;
  });

  it("connects a client named by its document's URL", async () => {
    const { cookie } = await signedIn();
    const page = await call(
      "GET",
      `/oauth/authorize?${await authorizeQuery({ clientId: CLIENT })}`,
      { headers: { cookie } },
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Metadata Agent");
    expect(html).toContain("client.example");
    const tokens = await connect(cookie, CLIENT);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(200);
    // Kept for a while, not fetched for every request.
    expect(fetched).toBe(1);
  });

  it("refuses documents that do not check out, without redirecting", async () => {
    const { cookie } = await signedIn();
    const cases: [string, unknown][] = [
      [
        CLIENT,
        { client_id: "https://other.example/x", redirect_uris: [REDIRECT] },
      ],
      [
        CLIENT,
        { client_id: CLIENT, redirect_uris: ["http://evil.example/cb"] },
      ],
      [
        CLIENT,
        {
          client_id: CLIENT,
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "private_key_jwt",
        },
      ],
      ["https://client.example/big.json", null],
      ["https://client.example/moved.json", null],
      ["http://client.example/oauth/client.json", null],
      ["https://127.0.0.1/client.json", null],
      ["https://localhost/client.json", null],
      ["https://intranet.internal/client.json", null],
      ["https://client.example/", null],
      [`${BASE.replace("http:", "https:")}/client.json`, null],
    ];
    for (const [clientId, doc] of cases) {
      forgetClientDocuments();
      if (doc !== null) document = doc;
      const response = await call(
        "GET",
        `/oauth/authorize?${await authorizeQuery({ clientId })}`,
        { headers: { cookie } },
      );
      expect(response.status, clientId).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    // A redirect URI the document does not list.
    forgetClientDocuments();
    document = { client_id: CLIENT, redirect_uris: [REDIRECT] };
    const other = await call(
      "GET",
      `/oauth/authorize?${await authorizeQuery({ clientId: CLIENT, redirectUri: "https://app.example/other" })}`,
      { headers: { cookie } },
    );
    expect(other.status).toBe(400);
    expect(other.headers.get("location")).toBeNull();
  });
});

describe("refusals", () => {
  it("refuses bad authorization requests", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    // An unknown client or redirect URI: a page on ore, no redirect.
    for (const flow of [
      { clientId: "a".repeat(24) },
      { clientId, redirectUri: "https://attacker.example/cb" },
    ]) {
      const response = await call(
        "GET",
        `/oauth/authorize?${await authorizeQuery(flow)}`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    // After that, back to the client with an error and its state.
    const cases: [Flow, string][] = [
      [
        { clientId, extra: { code_challenge_method: "plain" } },
        "invalid_request",
      ],
      [{ clientId, extra: { code_challenge: "short" } }, "invalid_request"],
      [
        { clientId, extra: { response_type: "token" } },
        "unsupported_response_type",
      ],
      [
        { clientId, resource: "https://elsewhere.example/mcp" },
        "invalid_target",
      ],
      [{ clientId, resource: `${BASE}/api` }, "invalid_target"],
    ];
    for (const [flow, error] of cases) {
      const response = await call(
        "GET",
        `/oauth/authorize?${await authorizeQuery({ ...flow, state: "keep" })}`,
        { headers: { cookie } },
      );
      expect(response.status, JSON.stringify(flow)).toBe(303);
      const back = new URL(response.headers.get("location") as string);
      expect(back.origin + back.pathname).toBe(REDIRECT);
      expect(back.searchParams.get("error")).toBe(error);
      expect(back.searchParams.get("state")).toBe("keep");
    }
    // No code_challenge at all.
    const query = new URLSearchParams(await authorizeQuery({ clientId }));
    query.delete("code_challenge");
    query.delete("code_challenge_method");
    const none = await call("GET", `/oauth/authorize?${query}`, {
      headers: { cookie },
    });
    expect(
      new URL(none.headers.get("location") as string).searchParams.get("error"),
    ).toBe("invalid_request");
    // A resource left out is bound to /mcp all the same.
    const bound = await consent(cookie, { clientId, resource: null });
    const tokens = (await (
      await exchange(
        clientId,
        bound.searchParams.get("code") as string,
        undefined,
        {},
      )
    ).json()) as Tokens;
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(200);
  });

  it("guards the consent form", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    const page = await call(
      "GET",
      `/oauth/authorize?${await authorizeQuery({ clientId })}`,
      { headers: { cookie } },
    );
    const fields = hiddenFields(await page.text());
    const approve: Record<string, string> = {
      ...fields,
      access: "write",
      decision: "approve",
    };
    // Without the CSRF token, with a wrong one, from another origin and
    // without a session: no code.
    const { csrf: _csrf, ...noCsrf } = approve;
    for (const [body, headers, status] of [
      [noCsrf, { origin: BASE, cookie }, 403],
      [{ ...approve, csrf: "0".repeat(64) }, { origin: BASE, cookie }, 403],
      [approve, { origin: "https://evil.example", cookie }, 403],
      [approve, { origin: BASE }, 401],
    ] as const) {
      const response = await postForm(
        "/oauth/authorize",
        body as Record<string, string>,
        headers as Record<string, string>,
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("location")).toBeNull();
    }
    // Another session's CSRF token does not do either.
    const { cookie: theirs } = await signedIn();
    const response = await postForm("/oauth/authorize", approve, {
      origin: BASE,
      cookie: theirs,
    });
    expect(response.status).toBe(403);
  });

  it("refuses bad code exchanges, and a replayed code revokes", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    const other = await registerClient();
    const code = (await consent(cookie, { clientId })).searchParams.get(
      "code",
    ) as string;
    const refusals: [Response, string][] = [
      [await exchange(clientId, code, verifierOf("wrong")), "invalid_grant"],
      [await exchange(clientId, code, "short"), "invalid_grant"],
      [await exchange(other, code), "invalid_grant"],
      [
        await exchange(clientId, code, undefined, {
          redirect_uri: "https://app.example/other",
        }),
        "invalid_grant",
      ],
      [
        await exchange(clientId, code, undefined, {
          resource: "https://elsewhere.example/mcp",
        }),
        "invalid_target",
      ],
      [await exchange(clientId, "z".repeat(48)), "invalid_grant"],
    ];
    for (const [response, error] of refusals) {
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe(error);
    }
    // Still good after the refusals above; once.
    const first = await exchange(clientId, code);
    expect(first.status).toBe(200);
    const tokens = (await first.json()) as Tokens;
    const again = await exchange(clientId, code);
    expect(again.status).toBe(400);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(401);

    // Without a verifier, with client authentication, an unknown grant.
    const fresh = (await consent(cookie, { clientId })).searchParams.get(
      "code",
    ) as string;
    const noVerifier = await postForm("/oauth/token", {
      grant_type: "authorization_code",
      code: fresh,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(((await noVerifier.json()) as { error: string }).error).toBe(
      "invalid_request",
    );
    const withSecret = await call("POST", "/oauth/token", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${btoa(`${clientId}:x`)}`,
      },
      rawBody: form({ grant_type: "authorization_code", code: fresh }),
    });
    expect(withSecret.status).toBe(401);
    const unknown = await postForm("/oauth/token", {
      grant_type: "password",
      client_id: clientId,
    });
    expect(((await unknown.json()) as { error: string }).error).toBe(
      "unsupported_grant_type",
    );
  });

  it("refuses an expired code", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    const code = (await consent(cookie, { clientId })).searchParams.get(
      "code",
    ) as string;
    const digest = (await codeDigest(env.PAT_PEPPER, code)) as string;
    const stored = await catalog.getOAuthCode(digest);
    expect(stored).not.toBeNull();
    // Rewrite it as expired, unredeemed.
    const db = new StrataClient(env.STRATADB, env.STRATADB_TOKEN);
    await db.put(
      `{ore:oauth-code:${digest}}`,
      JSON.stringify({
        ...stored!.value,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    const response = await exchange(clientId, code);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });

  it("refuses a refresh token from another client", async () => {
    const { cookie } = await signedIn();
    const clientId = await registerClient();
    const other = await registerClient();
    const tokens = await connect(cookie, clientId);
    expect((await refresh(other, tokens.refresh_token)).status).toBe(400);
    expect((await refresh(clientId, `orert_${"a".repeat(16)}_x`)).status).toBe(
      400,
    );
    // The real client still refreshes.
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
  });
});

describe("revocation", () => {
  it("disconnects an app from settings, the API and the client", async () => {
    const { user, cookie } = await signedIn();
    const clientId = await registerClient();

    // The settings form.
    const one = await connect(cookie, clientId);
    const { grants } = (await (
      await call("GET", "/api/user/oauth-grants", { headers: { cookie } })
    ).json()) as { grants: { id: string }[] };
    const id = (grants[0] as { id: string }).id;
    const settings = await call("GET", "/settings", { headers: { cookie } });
    expect(await settings.text()).toContain("Test Agent");
    const info = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const revoked = await postForm(
      `/settings/apps/${id}/revoke`,
      { csrf: info.csrf },
      { origin: BASE, cookie },
    );
    expect(revoked.headers.get("location")).toBe("/settings?done=app-revoked");
    expect((await mcp(one.access_token, "tools/list")).status).toBe(401);

    // The API.
    const two = await connect(cookie, clientId);
    const listed = (await (
      await call("GET", "/api/user/oauth-grants", { token: user.token })
    ).json()) as { grants: { id: string }[] };
    const second = (listed.grants[0] as { id: string }).id;
    const stranger = await createUser();
    expect(
      (
        await call("DELETE", `/api/user/oauth-grants/${second}`, {
          token: stranger.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("DELETE", `/api/user/oauth-grants/${second}`, {
          token: user.token,
        })
      ).status,
    ).toBe(204);
    expect((await mcp(two.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(clientId, two.refresh_token)).status).toBe(400);

    // The client, with RFC 7009.
    const three = await connect(cookie, clientId);
    const answer = await postForm("/oauth/revoke", {
      token: three.refresh_token,
      client_id: clientId,
    });
    expect(answer.status).toBe(200);
    expect((await mcp(three.access_token, "tools/list")).status).toBe(401);
    // Anything at all is answered 200.
    expect(
      (
        await postForm("/oauth/revoke", {
          token: "nothing",
          client_id: clientId,
        })
      ).status,
    ).toBe(200);

    // An OAuth token cannot revoke apps or touch the account itself.
    const four = await connect(cookie, clientId);
    expect(
      (
        await call("GET", "/api/user/oauth-grants", {
          token: four.access_token,
        })
      ).status,
    ).toBe(401);
  });

  it("ends with a suspension or a revoke-all", async () => {
    const admin = await createUser(true);
    const { user, cookie } = await signedIn();
    const clientId = await registerClient();
    const tokens = await connect(cookie, clientId);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(200);
    expect(
      (
        await call("POST", `/api/admin/users/${user.login}/suspend`, {
          token: admin.token,
        })
      ).status,
    ).toBe(200);
    expect((await mcp(tokens.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);

    // A revoke-all by the operator, without a suspension.
    const { user: other, cookie: theirs } = await signedIn();
    const grant = await connect(theirs, clientId);
    const issued = await call("POST", `/admin/users/${other.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    expect(issued.status).toBe(201);
    expect((await mcp(grant.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(clientId, grant.refresh_token)).status).toBe(400);
  });
});

describe("limits and scanning", () => {
  it("counts registration as sign-in and an access token as a token", async () => {
    const register = new Request(`${BASE}/oauth/register`, { method: "POST" });
    expect(rateTier(register, new URL(register.url))).toBe("signin");
    const { cookie } = await signedIn();
    const tokens = await connect(cookie, await registerClient());
    const withToken = new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(rateTier(withToken, new URL(withToken.url))).toBe("token");
    // A push holding either token is caught by the secret scanner.
    for (const token of [tokens.access_token, tokens.refresh_token])
      expect(
        await scanLines("notes.txt", [{ number: 1, text: `key=${token}` }]),
      ).toHaveLength(1);
  });
});
