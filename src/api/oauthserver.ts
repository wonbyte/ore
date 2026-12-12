// ore's OAuth authorization server, for its MCP server (src/mcp/
// endpoint.ts), as the MCP authorization spec asks (tokens: src/auth/
// oauth.ts; clients: src/auth/oauthclients.ts):
//
//   GET  /.well-known/oauth-protected-resource[/mcp]  resource metadata (RFC 9728)
//   GET  /.well-known/oauth-authorization-server      server metadata (RFC 8414)
//   POST /oauth/register   Dynamic Client Registration (RFC 7591), rate limited
//   GET  /oauth/authorize  the consent page, behind ore's own sign-in
//   POST /oauth/authorize  the consent form: approve or deny
//   POST /oauth/token      codes (PKCE S256) and refresh tokens for tokens
//   POST /oauth/revoke     token revocation (RFC 7009)
//
// plus the user's own list of connected apps (GET and DELETE
// /api/user/oauth-grants) that the settings page shows and revokes.
//
// The issuer and the resource are this request's origin and its /mcp, so
// the metadata always names the host the client reached. Only the
// authorization code grant with PKCE S256 and refresh tokens are served,
// to public clients; the resource (RFC 8707) is ore's /mcp and nothing
// else, and when a client leaves it out the code is still bound to it.
//
// Until the client and its redirect URI are known good, an error is a
// page on ore; after that it goes back to the client's redirect URI with
// the state it sent, never to a URI the client did not register (so
// /oauth/authorize is never an open redirect).

import type { Catalog } from "../catalog/catalog";
import type {
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
} from "../catalog/model";
import { safeEqual } from "../auth/compare";
import {
  ACCESS_TTL_SECONDS,
  CHALLENGE_PATTERN,
  clampedExpiry,
  CODE_TTL_SECONDS,
  codeDigest,
  grantProblem,
  grantTtlSeconds,
  hashIn,
  MAX_USED_REFRESH,
  mcpResource,
  mintAccessToken,
  mintCode,
  mintRefreshToken,
  newGrantId,
  OAUTH_SCOPES,
  parseAccessToken,
  parseRefreshToken,
  accessHash,
  refreshHash,
  REFRESH_TTL_SECONDS,
  verifierMatches,
} from "../auth/oauth";
import {
  ClientError,
  findClient,
  isMetadataClientId,
  newClientId,
  parseRegistration,
  redirectTarget,
  UNAPPROVED_CLIENT_TTL_SECONDS,
  type OAuthClient,
} from "../auth/oauthclients";
import {
  isExpired,
  isRestricted,
  isRevokedBy,
  PAT_ACTIONS,
  type PatRecord,
} from "../auth/pat";
import { sessionAndOwner, type Principal } from "../auth/principal";
import { csrfToken } from "../auth/session";
import { HttpError, isHttpError } from "../errors";
import { json, noContent, readBody } from "../http";
import { escapeHtml } from "../mail";
import { assetPath } from "../ui/assets";
import { PAGE_CSP, pageHeaders } from "../ui/render";
import {
  parseRestrictions,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { readForm, sameOrigin } from "./session";

export const AUTHORIZE_PATH = "/oauth/authorize";
const TOKEN_PATH = "/oauth/token";
const REGISTER_PATH = "/oauth/register";
const REVOKE_PATH = "/oauth/revoke";
const MAX_BODY_BYTES = 8 * 1024;
const MAX_STATE = 1024;
// The longest sign-in "next" (safeNext in src/api/session.ts).
const MAX_NEXT = 2048;

// Metadata is public and the same for every caller: browser-based MCP
// clients read it from other origins.
const PUBLIC_JSON = {
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=300",
};

// ---- metadata --------------------------------------------------------------

// GET /.well-known/oauth-protected-resource and .../mcp (RFC 9728).
export const protectedResource: ApiHandler = async (context) =>
  json(
    {
      resource: mcpResource(context.url),
      authorization_servers: [context.url.origin],
      scopes_supported: OAUTH_SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "ore",
      resource_documentation: `${context.url.origin}/llms.txt`,
    },
    200,
    PUBLIC_JSON,
  );

// GET /.well-known/oauth-authorization-server (RFC 8414).
export const authorizationServer: ApiHandler = async (context) => {
  const origin = context.url.origin;
  return json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
      token_endpoint: `${origin}${TOKEN_PATH}`,
      registration_endpoint: `${origin}${REGISTER_PATH}`,
      revocation_endpoint: `${origin}${REVOKE_PATH}`,
      scopes_supported: OAUTH_SCOPES,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    },
    200,
    PUBLIC_JSON,
  );
};

// ---- errors in OAuth's own shape -------------------------------------------

function oauthError(
  status: number,
  error: string,
  description: string,
  extra: Record<string, string> = {},
): Response {
  return json({ error, error_description: description }, status, {
    pragma: "no-cache",
    ...extra,
  });
}

async function readOAuthForm(
  request: Request,
): Promise<URLSearchParams | Response> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    return oauthError(
      400,
      "invalid_request",
      "send the request as application/x-www-form-urlencoded",
    );
  try {
    const bytes = await readBody(request, MAX_BODY_BYTES);
    return new URLSearchParams(new TextDecoder().decode(bytes));
  } catch (error) {
    if (isHttpError(error))
      return oauthError(400, "invalid_request", "the request is too large");
    throw error;
  }
}

// One value of a parameter: null when absent, and an error when sent
// twice (RFC 6749 section 3.1).
function single(form: URLSearchParams, name: string): string | null {
  const values = form.getAll(name);
  if (values.length > 1)
    throw new ParamError(`${name} was sent more than once`);
  return values[0] ?? null;
}

class ParamError extends Error {}

// ---- registration ----------------------------------------------------------

// POST /oauth/register: a public client and its redirect URIs. Anyone may
// register (the rate limit's sign-in tier holds them to 20 a minute per
// address); a registration nobody approves expires in a week.
export const register: ApiHandler = async (context) => {
  let body: unknown;
  try {
    const bytes = await readBody(context.request, MAX_BODY_BYTES);
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return oauthError(
      400,
      "invalid_client_metadata",
      "the registration must be a JSON object of at most 8 KiB",
    );
  }
  let registration;
  try {
    registration = parseRegistration(body);
  } catch (error) {
    if (error instanceof ClientError)
      return oauthError(400, error.code, error.message);
    throw error;
  }
  const now = new Date();
  const record: OAuthClientRecord = {
    id: newClientId(),
    name: registration.name,
    redirectUris: registration.redirectUris,
    createdAt: now.toISOString(),
  };
  await context.catalog.createOAuthClient(
    record,
    UNAPPROVED_CLIENT_TTL_SECONDS,
  );
  context.logger.info("oauth.client_registered", { client: record.id });
  return json(
    {
      client_id: record.id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: record.name,
      redirect_uris: record.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
    { pragma: "no-cache" },
  );
};

// ---- the authorization request ---------------------------------------------

interface AuthorizationRequest {
  readonly client: OAuthClient;
  readonly redirectUri: string;
  readonly state: string | null;
  readonly challenge: string;
  readonly resource: string;
  // The most the client asked for: write when its scope names write.
  readonly asked: "read" | "write";
}

type Checked =
  { readonly ok: AuthorizationRequest } | { readonly response: Response };

function page(
  title: string,
  body: string,
  status = 200,
  formTarget?: string,
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} · ore</title>
<link rel="icon" href="/ui/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="${assetPath("style.css")}">
</head>
<body>
<main><section class="narrow">
<h1>${escapeHtml(title)}</h1>
${body}
</section></main>
</body>
</html>
`;
  // The form posts here and is answered with a redirect to the client:
  // browsers hold that redirect to form-action too, so the client's
  // redirect target is added to it, and nothing else.
  const csp =
    formTarget === undefined
      ? PAGE_CSP
      : PAGE_CSP.replace(
          "form-action 'self'",
          `form-action 'self' ${formTarget}`,
        );
  return new Response(html, {
    status,
    headers: pageHeaders({
      "content-security-policy": csp,
      "referrer-policy": "no-referrer",
    }),
  });
}

function errorPage(message: string, status = 400): Response {
  return page(
    "Cannot connect this app",
    `<p>${escapeHtml(message)}</p>\n<p class="muted">The app sent a request ore cannot accept. Nothing was shared with it.</p>\n<p><a href="/">Back to ore</a></p>`,
    status,
  );
}

function withParams(uri: string, params: Record<string, string | null>) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

function back(
  request: AuthorizationRequest | { redirectUri: string; state: string | null },
  issuer: string,
  params: Record<string, string>,
): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: withParams(request.redirectUri, {
        ...params,
        state: request.state,
        iss: issuer,
      }),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

// Checks an authorization request (the query of GET /oauth/authorize, or
// the consent form's hidden copy of it). The client and redirect URI
// first: until they check out, a refusal is a page on ore.
async function checkAuthorization(
  context: ApiContext,
  params: URLSearchParams,
): Promise<Checked> {
  let clientId: string | null;
  let redirectUri: string | null;
  try {
    clientId = single(params, "client_id");
    redirectUri = single(params, "redirect_uri");
  } catch (error) {
    return { response: errorPage((error as Error).message) };
  }
  if (clientId === null || clientId === "")
    return { response: errorPage("The request names no client (client_id).") };
  let client: OAuthClient;
  try {
    client = await findClient(context.catalog, clientId, context.url);
  } catch (error) {
    if (error instanceof ClientError)
      return {
        response: errorPage(
          `The app could not be identified: ${error.message}.`,
        ),
      };
    throw error;
  }
  if (redirectUri === null || !client.redirectUris.includes(redirectUri))
    return {
      response: errorPage(
        "The redirect URI is not one the app registered, so ore will not send you there.",
      ),
    };
  const issuer = context.url.origin;
  let state: string | null = null;
  try {
    state = single(params, "state");
    const fail = (error: string, description: string): Checked => ({
      response: back({ redirectUri: redirectUri as string, state }, issuer, {
        error,
        error_description: description,
      }),
    });
    if (state !== null && state.length > MAX_STATE)
      return fail(
        "invalid_request",
        `state is at most ${MAX_STATE} characters`,
      );
    const responseType = single(params, "response_type");
    if (responseType !== "code")
      return fail(
        "unsupported_response_type",
        'only response_type "code" is served',
      );
    const challenge = single(params, "code_challenge");
    const method = single(params, "code_challenge_method");
    if (challenge === null || method !== "S256")
      return fail(
        "invalid_request",
        "PKCE is required with code_challenge_method S256",
      );
    if (!CHALLENGE_PATTERN.test(challenge))
      return fail("invalid_request", "code_challenge is not an S256 challenge");
    const resource = single(params, "resource") ?? mcpResource(context.url);
    if (resource !== mcpResource(context.url))
      return fail(
        "invalid_target",
        `the only resource served is ${mcpResource(context.url)}`,
      );
    const scopes = (single(params, "scope") ?? "").split(" ");
    return {
      ok: {
        client,
        redirectUri,
        state,
        challenge,
        resource,
        asked: scopes.includes("write") ? "write" : "read",
      },
    };
  } catch (error) {
    if (error instanceof ParamError)
      return {
        response: back({ redirectUri, state }, issuer, {
          error: "invalid_request",
          error_description: error.message,
        }),
      };
    throw error;
  }
}

// The token a session acts through (its own token, or the one behind
// its passkey or GitHub link), while it lives and is unrestricted: what
// a grant made from the session acts through and ends with. Null when
// the session has none (a GitHub link made without a live token).
async function parentToken(
  catalog: Catalog,
  sessionId: string,
  principal: Principal,
  now: Date,
): Promise<PatRecord | null> {
  const login = principal.user.login;
  let patId: string | undefined;
  if (!principal.pat.id.startsWith("session-")) patId = principal.pat.id;
  else {
    const session = await catalog.getSession(sessionId);
    if (session === null) return null;
    if (session.passkeyId !== undefined)
      patId = (await catalog.getPasskeys(login)).passkeys.find(
        (passkey) => passkey.id === session.passkeyId,
      )?.patId;
    else if (session.githubId !== undefined)
      patId = (await catalog.userForGithub(session.githubId))?.link.patId;
  }
  if (patId === undefined) return null;
  const pat = await catalog.getPat(patId);
  if (
    pat === null ||
    pat.login !== login ||
    isExpired(pat, now) ||
    isRevokedBy(pat, principal.user.tokensValidFrom) ||
    isRestricted(pat)
  )
    return null;
  return pat;
}

// The most a grant from this session may have: the session's own scope
// and its token's, never admin.
function maxScope(principal: Principal, parent: PatRecord): "read" | "write" {
  return principal.pat.scope === "read" || parent.scope === "read"
    ? "read"
    : "write";
}

const HIDDEN = [
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "scope",
] as const;

function consentPage(
  request: AuthorizationRequest,
  params: URLSearchParams,
  principal: Principal,
  most: "read" | "write",
  csrf: string,
  problem?: string,
  chosen?: URLSearchParams,
): Response {
  const target = redirectTarget(request.redirectUri);
  const login = principal.user.login;
  const name = escapeHtml(request.client.name);
  const who =
    request.client.kind === "metadata"
      ? `<p>The app identifies itself by <code>${escapeHtml(request.client.id)}</code>; ore fetched its description from <strong>${escapeHtml(new URL(request.client.id).host)}</strong>.</p>`
      : `<p>The app registered itself with ore; nothing about it is verified.</p>`;
  const scope =
    chosen?.get("access") ?? (most === "write" ? request.asked : "read");
  const ticked = new Set(chosen?.getAll("actions") ?? []);
  const hidden = HIDDEN.map((field) => {
    const value = params.get(field);
    return value === null
      ? ""
      : `<input type="hidden" name="${field}" value="${escapeHtml(value)}">`;
  }).join("\n");
  const body = `${problem === undefined ? "" : `<p role="alert" class="error">${escapeHtml(problem)}</p>\n`}<p><strong>${name}</strong> wants to use ore's MCP server as <strong>${escapeHtml(login)}</strong>.</p>
<p role="note" class="warning"><strong>ore has not verified this app.</strong> Its name is what the app says about itself. Approve only if you started connecting it just now. Approving sends you to <strong>${escapeHtml(target.label)}</strong>.</p>
${who}
<form method="post" action="${AUTHORIZE_PATH}">
${hidden}
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<fieldset>
<legend>Access</legend>
<label><input type="radio" name="access" value="read"${scope === "read" ? " checked" : ""}> read: browse repositories, pull requests, issues and CI</label>
<label><input type="radio" name="access" value="write"${scope === "write" ? " checked" : ""}${most === "write" ? "" : " disabled"}> write: also open pull requests, review, comment and file issues</label>
${most === "write" ? "" : `<p class="muted">This session can approve read access only.</p>`}
</fieldset>
<label for="oauth-repositories">Only these repositories (owner/name, separated by spaces or commas; empty: all you can reach)</label>
<input id="oauth-repositories" name="repositories" value="${escapeHtml(chosen?.get("repositories") ?? "")}">
<fieldset>
<legend>Only these actions (none ticked: all the access allows)</legend>
${PAT_ACTIONS.map((action) => `<label><input type="checkbox" name="actions" value="${action}"${ticked.has(action) ? " checked" : ""}> ${action}</label>`).join("\n")}
</fieldset>
<p class="muted">The app gets a token for ore's MCP server only, for an hour at a time, renewed while you leave it connected. It acts as you, within these limits, and never beyond what your session's token may do. You can revoke it any time in <a href="/settings">settings</a>.</p>
<p>
<button class="primary" type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</p>
</form>`;
  return page(
    `Connect ${request.client.name}?`,
    body,
    problem === undefined ? 200 : 422,
    target.source,
  );
}

// GET /oauth/authorize: the consent page, once the request checks out and
// the browser is signed in to ore; otherwise to sign-in and back.
export const authorizePage: ApiHandler = async (context) => {
  const params = context.url.searchParams;
  const checked = await checkAuthorization(context, params);
  if ("response" in checked) return checked.response;
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null) {
    const next = `${AUTHORIZE_PATH}${context.url.search}`;
    if (next.length > MAX_NEXT)
      return errorPage(
        "The app's request is too long to carry through sign-in.",
      );
    return new Response(null, {
      status: 303,
      headers: {
        location: `/login?next=${encodeURIComponent(next)}`,
        "cache-control": "no-store",
      },
    });
  }
  const now = new Date();
  const parent = await parentToken(
    context.catalog,
    found.sessionId,
    found.principal,
    now,
  );
  if (parent === null)
    return errorPage(
      "This session cannot connect apps: it acts through no live token. Sign in with a token, or with a passkey or GitHub account added with a live token.",
      403,
    );
  return consentPage(
    checked.ok,
    params,
    found.principal,
    maxScope(found.principal, parent),
    await csrfToken(context.env.PAT_PEPPER, found.sessionId),
  );
};

// POST /oauth/authorize: the consent form. From ore's own page, with the
// session's CSRF token; the request it carries is checked again as a
// whole. Denying goes back with access_denied; approving makes a code.
export const authorizeForm: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "send the form from ore's own page");
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null)
    return errorPage(
      "Your session ended. Start connecting the app again.",
      401,
    );
  const form = await readForm(context.request);
  const expected = await csrfToken(context.env.PAT_PEPPER, found.sessionId);
  if (!safeEqual(form.get("csrf") ?? "", expected))
    return errorPage("The form expired. Start connecting the app again.", 403);
  const params = new URLSearchParams();
  for (const field of HIDDEN)
    for (const value of form.getAll(field)) params.append(field, value);
  const checked = await checkAuthorization(context, params);
  if ("response" in checked) return checked.response;
  const request = checked.ok;
  const issuer = context.url.origin;
  if (form.get("decision") !== "approve")
    return back(request, issuer, {
      error: "access_denied",
      error_description: "the user denied the request",
    });
  const now = new Date();
  const principal = found.principal;
  const parent = await parentToken(
    context.catalog,
    found.sessionId,
    principal,
    now,
  );
  if (parent === null)
    return errorPage(
      "This session cannot connect apps: it acts through no live token.",
      403,
    );
  const most = maxScope(principal, parent);
  const csrf = expected;
  const access = form.get("access");
  if (access !== "read" && access !== "write")
    return consentPage(
      request,
      params,
      principal,
      most,
      csrf,
      "Choose read or write access.",
      form,
    );
  if (access === "write" && most !== "write")
    return consentPage(
      request,
      params,
      principal,
      most,
      csrf,
      "This session can approve read access only.",
      form,
    );
  const repositories = (form.get("repositories") ?? "")
    .split(/[\s,]+/)
    .filter((name) => name !== "");
  const actions = form.getAll("actions");
  let restrictions;
  try {
    restrictions = await parseRestrictions(
      context,
      principal.user.login,
      access,
      {
        ...(repositories.length > 0 ? { repositories } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      },
    );
  } catch (error) {
    if (isHttpError(error) && error.status === 422)
      return consentPage(
        request,
        params,
        principal,
        most,
        csrf,
        error.message,
        form,
      );
    throw error;
  }
  const code = mintCode();
  const digest = (await codeDigest(context.env.PAT_PEPPER, code)) as string;
  const record: OAuthCodeRecord = {
    login: principal.user.login,
    clientId: request.client.id,
    clientName: request.client.name,
    redirectUri: request.redirectUri,
    resource: request.resource,
    challenge: request.challenge,
    scope: access,
    ...restrictions,
    parentPatId: parent.id,
    lineageAt: parent.lineageAt ?? parent.createdAt,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + CODE_TTL_SECONDS * 1000).toISOString(),
  };
  await context.catalog.createOAuthCode(digest, record, CODE_TTL_SECONDS * 5);
  if (request.client.kind === "registered")
    await context.catalog.keepOAuthClient(request.client.id, now);
  context.logger.info("oauth.approved", {
    login: principal.user.login,
    client: request.client.id,
    scope: access,
  });
  return back(request, issuer, { code });
};

// ---- the token endpoint ----------------------------------------------------

async function issue(
  context: ApiContext,
  grant: OAuthGrantRecord,
  parent: PatRecord,
  now: Date,
): Promise<{ grant: OAuthGrantRecord; body: Record<string, unknown> }> {
  const pepper = context.env.PAT_PEPPER;
  const access = await mintAccessToken(pepper, grant.id);
  const refresh = await mintRefreshToken(pepper, grant.id);
  const accessExpires = clampedExpiry(now, ACCESS_TTL_SECONDS, parent);
  const refreshExpires = clampedExpiry(now, REFRESH_TTL_SECONDS, parent);
  const next: OAuthGrantRecord = {
    ...grant,
    refresh: { hash: refresh.hash, expiresAt: refreshExpires },
    access: [
      { hash: access.hash, expiresAt: accessExpires },
      // The one before stays good until it expires, for requests in
      // flight while the client refreshed.
      ...grant.access.filter(
        (entry) => Date.parse(entry.expiresAt) > now.getTime(),
      ),
    ].slice(0, 2),
  };
  return {
    grant: next,
    body: {
      access_token: access.token,
      token_type: "Bearer",
      expires_in: Math.max(
        0,
        Math.floor((Date.parse(accessExpires) - now.getTime()) / 1000),
      ),
      refresh_token: refresh.token,
      scope: grant.scope === "write" ? "read write" : "read",
    },
  };
}

const TOKEN_HEADERS = { pragma: "no-cache" };

function invalidGrant(description: string): Response {
  return oauthError(400, "invalid_grant", description);
}

async function redeemCode(
  context: ApiContext,
  form: URLSearchParams,
  clientId: string,
): Promise<Response> {
  const code = single(form, "code") ?? "";
  const redirectUri = single(form, "redirect_uri");
  const verifier = single(form, "code_verifier");
  const resource = single(form, "resource");
  if (verifier === null)
    return oauthError(
      400,
      "invalid_request",
      "code_verifier is required (PKCE)",
    );
  const digest = await codeDigest(context.env.PAT_PEPPER, code);
  const found =
    digest === null ? null : await context.catalog.getOAuthCode(digest);
  if (digest === null || found === null)
    return invalidGrant("the code is unknown or expired");
  const record = found.value;
  if (record.redeemedBy !== undefined) {
    // A code redeemed twice: someone else holds a copy, so the grant
    // its first redemption made is revoked too.
    await context.catalog.deleteOAuthGrant(record.login, record.redeemedBy);
    context.logger.warn("oauth.code_replayed", {
      login: record.login,
      client: record.clientId,
      grant: record.redeemedBy,
    });
    return invalidGrant("the code was already used");
  }
  const now = new Date();
  if (Date.parse(record.expiresAt) <= now.getTime())
    return invalidGrant("the code is unknown or expired");
  if (record.clientId !== clientId)
    return invalidGrant("the code was issued to another client");
  if (redirectUri !== record.redirectUri)
    return invalidGrant(
      "redirect_uri does not match the authorization request",
    );
  if (resource !== null && resource !== record.resource)
    return oauthError(
      400,
      "invalid_target",
      "resource does not match the authorization request",
    );
  if (!(await verifierMatches(verifier, record.challenge)))
    return invalidGrant("code_verifier does not match the code_challenge");
  const grantId = newGrantId();
  if (
    !(await context.catalog.redeemOAuthCode(
      digest,
      found,
      grantId,
      CODE_TTL_SECONDS * 5,
    ))
  )
    return invalidGrant("the code was already used");
  const draft: OAuthGrantRecord = {
    id: grantId,
    login: record.login,
    clientId: record.clientId,
    clientName: record.clientName,
    redirectUri: record.redirectUri,
    resource: record.resource,
    scope: record.scope,
    ...(record.repositories !== undefined
      ? { repositories: record.repositories }
      : {}),
    ...(record.actions !== undefined ? { actions: record.actions } : {}),
    parentPatId: record.parentPatId,
    lineageAt: record.lineageAt,
    createdAt: now.toISOString(),
    refresh: { hash: "", expiresAt: now.toISOString() },
    usedRefresh: [],
    access: [],
  };
  const standing = await grantProblem(context.catalog, draft, now);
  if ("problem" in standing) return invalidGrant(standing.problem);
  const issued = await issue(context, draft, standing.parent, now);
  await context.catalog.createOAuthGrant(
    issued.grant,
    grantTtlSeconds(issued.grant, now),
  );
  context.logger.info("oauth.grant_created", {
    login: record.login,
    client: record.clientId,
    grant: grantId,
  });
  return json(issued.body, 200, TOKEN_HEADERS);
}

async function useRefreshToken(
  context: ApiContext,
  form: URLSearchParams,
  clientId: string,
): Promise<Response> {
  const parsed = parseRefreshToken(single(form, "refresh_token") ?? "");
  const resource = single(form, "resource");
  const scope = single(form, "scope");
  if (parsed === null) return invalidGrant("the refresh token is not valid");
  const hash = await refreshHash(context.env.PAT_PEPPER, parsed.secret);
  // Twice at most: a lost race re-reads, and then finds its token among
  // the replaced ones.
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await context.catalog.getOAuthGrant(parsed.grantId);
    if (found === null) return invalidGrant("the refresh token is not valid");
    const grant = found.value;
    if (grant.clientId !== clientId)
      return invalidGrant("the refresh token was issued to another client");
    if (!safeEqual(hash, grant.refresh.hash)) {
      if (hashIn(hash, grant.usedRefresh)) {
        // A replaced refresh token came back: whoever holds it is not
        // the client that replaced it (or is racing a copy). The grant
        // and every token of it go.
        await context.catalog.deleteOAuthGrant(grant.login, grant.id);
        context.logger.warn("oauth.refresh_reused", {
          login: grant.login,
          client: grant.clientId,
          grant: grant.id,
        });
      }
      return invalidGrant("the refresh token is not valid");
    }
    if (resource !== null && resource !== grant.resource)
      return oauthError(
        400,
        "invalid_target",
        "resource does not match the grant",
      );
    if (
      scope !== null &&
      grant.scope === "read" &&
      scope.split(" ").includes("write")
    )
      return oauthError(400, "invalid_scope", "the grant is for read access");
    const now = new Date();
    if (Date.parse(grant.refresh.expiresAt) <= now.getTime()) {
      await context.catalog.deleteOAuthGrant(grant.login, grant.id);
      return invalidGrant("the refresh token expired");
    }
    const standing = await grantProblem(context.catalog, grant, now);
    if ("problem" in standing) {
      await context.catalog.deleteOAuthGrant(grant.login, grant.id);
      return invalidGrant(standing.problem);
    }
    const issued = await issue(context, grant, standing.parent, now);
    const next: OAuthGrantRecord = {
      ...issued.grant,
      refreshedAt: now.toISOString(),
      usedRefresh: [grant.refresh.hash, ...grant.usedRefresh].slice(
        0,
        MAX_USED_REFRESH,
      ),
    };
    if (
      await context.catalog.replaceOAuthGrant(
        found,
        next,
        grantTtlSeconds(next, now),
      )
    )
      return json(issued.body, 200, TOKEN_HEADERS);
  }
  return invalidGrant("the refresh token is not valid");
}

// POST /oauth/token: authorization_code (with the PKCE verifier) or
// refresh_token, from a public client named by client_id.
export const token: ApiHandler = async (context) => {
  const form = await readOAuthForm(context.request);
  if (form instanceof Response) return form;
  if (context.request.headers.has("authorization"))
    return oauthError(
      401,
      "invalid_client",
      "ore serves public clients only: send client_id, without client authentication",
      { "www-authenticate": 'Basic realm="ore"' },
    );
  try {
    const clientId = single(form, "client_id");
    if (clientId === null || clientId === "")
      return oauthError(400, "invalid_request", "client_id is required");
    const grantType = single(form, "grant_type");
    if (grantType === "authorization_code")
      return await redeemCode(context, form, clientId);
    if (grantType === "refresh_token")
      return await useRefreshToken(context, form, clientId);
    return oauthError(
      400,
      "unsupported_grant_type",
      "grant_type must be authorization_code or refresh_token",
    );
  } catch (error) {
    if (error instanceof ParamError)
      return oauthError(400, "invalid_request", error.message);
    throw error;
  }
};

// POST /oauth/revoke (RFC 7009): an access or refresh token of the
// client's revokes its whole grant. The answer is 200 whatever the token
// was, so it tells nobody whether a token existed.
export const revoke: ApiHandler = async (context) => {
  const form = await readOAuthForm(context.request);
  if (form instanceof Response) return form;
  const given = form.get("token") ?? "";
  const clientId = form.get("client_id");
  const access = parseAccessToken(given);
  const refresh = parseRefreshToken(given);
  const parsed = access ?? refresh;
  if (parsed !== null) {
    const found = await context.catalog.getOAuthGrant(parsed.grantId);
    if (
      found !== null &&
      (clientId === null || clientId === found.value.clientId)
    ) {
      const grant = found.value;
      const pepper = context.env.PAT_PEPPER;
      const matches =
        access !== null
          ? hashIn(
              await accessHash(pepper, parsed.secret),
              grant.access.map((entry) => entry.hash),
            )
          : hashIn(await refreshHash(pepper, parsed.secret), [
              grant.refresh.hash,
            ]);
      if (matches) {
        await context.catalog.deleteOAuthGrant(grant.login, grant.id);
        context.logger.info("oauth.revoked", {
          login: grant.login,
          client: grant.clientId,
          grant: grant.id,
        });
      }
    }
  }
  return json({}, 200, TOKEN_HEADERS);
};

// ---- the user's connected apps ---------------------------------------------

function grantView(grant: OAuthGrantRecord): Record<string, unknown> {
  return {
    id: grant.id,
    clientId: grant.clientId,
    clientName: grant.clientName,
    // Where it sends the browser: the one thing about it ore knows.
    redirectHost: redirectTarget(grant.redirectUri).label,
    verifiedHost: isMetadataClientId(grant.clientId)
      ? new URL(grant.clientId).host
      : null,
    scope: grant.scope,
    repositories: grant.repositories?.map((entry) => entry.name) ?? null,
    actions: grant.actions ?? null,
    createdAt: grant.createdAt,
    refreshedAt: grant.refreshedAt ?? null,
    expiresAt: grant.refresh.expiresAt,
  };
}

// GET /api/user/oauth-grants: the apps connected over OAuth, live ones
// only (a revoke-all's leftovers are already dead).
export const listGrants: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const now = Date.now();
  const grants = await context.catalog.listOAuthGrants(principal.user.login);
  return json({
    grants: grants
      .filter(
        (grant) =>
          Date.parse(grant.refresh.expiresAt) > now &&
          (principal.user.tokensValidFrom === undefined ||
            Date.parse(grant.lineageAt) >=
              Date.parse(principal.user.tokensValidFrom)),
      )
      .map(grantView),
  });
};

// DELETE /api/user/oauth-grants/:id: disconnect an app. Any token or
// session of the user's may (revoking only takes access away); a
// restricted one may not (src/api/tokenroutes.ts).
export const revokeGrant: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const id = context.params["id"] ?? "";
  if (
    !/^[a-z0-9]{16}$/.test(id) ||
    !(await context.catalog.deleteOAuthGrant(principal.user.login, id))
  )
    throw new HttpError("not_found", "no such connected app");
  context.logger.info("oauth.revoked", {
    login: principal.user.login,
    grant: id,
  });
  return noContent();
};
