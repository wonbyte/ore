// OAuth 2.1 for ore's MCP server (src/mcp/endpoint.ts), as the MCP
// authorization spec asks: ore is both the protected resource (/mcp) and
// its authorization server. The HTTP side (metadata, registration, the
// consent page, the token endpoint) is src/api/oauthserver.ts; clients
// and their redirect URIs are src/auth/oauthclients.ts. This file holds
// the tokens.
//
// A user approves an app on the consent page; the app redeems the code
// it got (PKCE S256) for an access token and a refresh token. Both name
// the grant they belong to and carry a secret:
//
//     oreat_<grant id>_<secret>    access token, an hour
//     orert_<grant id>_<secret>    refresh token, 30 days from its use
//
// The grant (OAuthGrantRecord) keeps only HMACs of the secrets under
// PAT_PEPPER, domain-separated from every other hash. A refresh token is
// single use: redeeming it replaces it, and presenting one it replaced
// revokes the grant (someone else has a copy). Revoking deletes the
// grant, which ends both tokens at once.
//
// An access token is an ore fine-grained token with the access the user
// chose (scope read or write, optional repositories and actions), and it
// is good for /mcp only: authenticate (src/auth/principal.ts) takes one
// only on a request the MCP endpoint marked (markForMcp), which is the
// /mcp request itself and the API requests its tools make in this
// Worker; anywhere else it is refused. Its resource must be this
// origin's /mcp (RFC 8707). It also never acts beyond the token the
// approving session acted through (the parent): it works while the
// parent lives, never past its expiry, and a revoke-all ends it with the
// parent's lineage.

import type { Catalog } from "../catalog/catalog";
import type { OAuthGrantRecord, UserRecord } from "../catalog/model";
import { unauthorized } from "../errors";
import { safeEqual } from "./compare";
import {
  hashPatSecret,
  isExpired,
  isRevokedBy,
  randomString,
  type PatRecord,
} from "./pat";
import type { Principal } from "./principal";

export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
export const CODE_TTL_SECONDS = 60;
// The refresh tokens a grant remembers having replaced, to see one used
// twice.
export const MAX_USED_REFRESH = 8;
// The scopes a client may ask for. write includes read.
export const OAUTH_SCOPES = ["read", "write"] as const;

const ID_LENGTH = 16;
const SECRET_LENGTH = 40;
const ACCESS_PATTERN = /^oreat_([a-z0-9]{16})_([a-z0-9]{40})$/;
const REFRESH_PATTERN = /^orert_([a-z0-9]{16})_([a-z0-9]{40})$/;
const CODE_PATTERN = /^[a-z0-9]{48}$/;

export const MCP_RESOURCE_PATH = "/mcp";

// The resource an access token is for: this origin's MCP endpoint.
export function mcpResource(url: URL): string {
  return `${url.origin}${MCP_RESOURCE_PATH}`;
}

// ---- the audience: /mcp only ---------------------------------------------

// Requests the MCP endpoint made or received. A WeakSet of the Request
// objects themselves: nothing a client sends can put a request here.
const FOR_MCP = new WeakSet<Request>();

export function markForMcp(request: Request): Request {
  FOR_MCP.add(request);
  return request;
}

export function isForMcp(request: Request): boolean {
  return FOR_MCP.has(request);
}

// ---- tokens and codes ----------------------------------------------------

export interface ParsedOAuthToken {
  readonly grantId: string;
  readonly secret: string;
}

export function parseAccessToken(token: string): ParsedOAuthToken | null {
  const match = ACCESS_PATTERN.exec(token);
  return match === null
    ? null
    : { grantId: match[1] as string, secret: match[2] as string };
}

export function parseRefreshToken(token: string): ParsedOAuthToken | null {
  const match = REFRESH_PATTERN.exec(token);
  return match === null
    ? null
    : { grantId: match[1] as string, secret: match[2] as string };
}

export function newGrantId(): string {
  return randomString(ID_LENGTH);
}

export interface MintedOAuthToken {
  readonly token: string;
  readonly hash: string;
}

export async function mintAccessToken(
  pepper: string,
  grantId: string,
): Promise<MintedOAuthToken> {
  const secret = randomString(SECRET_LENGTH);
  return {
    token: `oreat_${grantId}_${secret}`,
    hash: await accessHash(pepper, secret),
  };
}

export async function mintRefreshToken(
  pepper: string,
  grantId: string,
): Promise<MintedOAuthToken> {
  const secret = randomString(SECRET_LENGTH);
  return {
    token: `orert_${grantId}_${secret}`,
    hash: await refreshHash(pepper, secret),
  };
}

export function accessHash(pepper: string, secret: string): Promise<string> {
  return hashPatSecret(pepper, `oauth-access:${secret}`);
}

export function refreshHash(pepper: string, secret: string): Promise<string> {
  return hashPatSecret(pepper, `oauth-refresh:${secret}`);
}

// A code: 48 characters of the token alphabet. The catalog keys it by
// its HMAC, so the code itself is never stored.
export function mintCode(): string {
  return randomString(48);
}

export function codeDigest(
  pepper: string,
  code: string,
): Promise<string> | null {
  return CODE_PATTERN.test(code)
    ? hashPatSecret(pepper, `oauth-code:${code}`)
    : null;
}

// PKCE (RFC 7636): a verifier of 43 to 128 unreserved characters whose
// base64url SHA-256 is the challenge. Only S256 is offered.
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
export const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function verifierMatches(
  verifier: string,
  challenge: string,
): Promise<boolean> {
  if (!VERIFIER_PATTERN.test(verifier)) return false;
  return safeEqual(await s256(verifier), challenge);
}

// Whether `hash` is one of `hashes`, each compared in constant time.
export function hashIn(hash: string, hashes: readonly string[]): boolean {
  let found = false;
  for (const candidate of hashes) if (safeEqual(hash, candidate)) found = true;
  return found;
}

// ---- standing ------------------------------------------------------------

// Why a grant no longer acts, or null while it does: its user exists and
// is not suspended, has revoked no tokens since the parent's lineage
// began, and the parent token lives (theirs, unexpired, unrevoked).
export async function grantProblem(
  catalog: Catalog,
  grant: OAuthGrantRecord,
  now: Date,
): Promise<{ problem: string } | { user: UserRecord; parent: PatRecord }> {
  const user = await catalog.getUser(grant.login);
  if (user === null) return { problem: "the app's user is gone" };
  if (user.suspended !== undefined) return { problem: "suspended account" };
  if (
    user.tokensValidFrom !== undefined &&
    Date.parse(grant.lineageAt) < Date.parse(user.tokensValidFrom)
  )
    return { problem: "revoked token" };
  const parent = await catalog.getPat(grant.parentPatId);
  if (
    parent === null ||
    parent.login !== user.login ||
    isExpired(parent, now) ||
    isRevokedBy(parent, user.tokensValidFrom)
  )
    return {
      problem: "the token that approved the app was revoked or expired",
    };
  return { user, parent };
}

// Whether a grant still acts (for what goes on acting on its strength:
// auto-merge).
export async function grantLives(
  catalog: Catalog,
  grantId: string,
  login: string,
  now: Date,
): Promise<boolean> {
  const grant = await catalog.getOAuthGrant(grantId);
  if (grant === null || grant.value.login !== login) return false;
  return "user" in (await grantProblem(catalog, grant.value, now));
}

export const OAUTH_PAT_PREFIX = "oauth-";

// The principal an access token stands for, on a request for `resource`:
// its user, through a stand-in token with the grant's access, expiring
// with the access token. Throws 401 for anything else.
export async function oauthPrincipal(
  catalog: Catalog,
  pepper: string,
  parsed: ParsedOAuthToken,
  resource: string,
  now: Date,
): Promise<Principal> {
  const found = await catalog.getOAuthGrant(parsed.grantId);
  if (found === null) throw unauthorized("unknown or revoked token");
  const grant = found.value;
  const hash = await accessHash(pepper, parsed.secret);
  const entry = grant.access.find((candidate) =>
    safeEqual(candidate.hash, hash),
  );
  if (entry === undefined) throw unauthorized("invalid token");
  if (Date.parse(entry.expiresAt) <= now.getTime())
    throw unauthorized("expired token");
  if (grant.resource !== resource)
    throw unauthorized("the token is for another resource");
  const standing = await grantProblem(catalog, grant, now);
  if ("problem" in standing) throw unauthorized(standing.problem);
  await catalog.ensureListed(standing.user);
  const pat: PatRecord = {
    id: `${OAUTH_PAT_PREFIX}${grant.id}`,
    login: grant.login,
    label: `OAuth: ${grant.clientName}`,
    scope: grant.scope,
    hash: "",
    createdAt: grant.createdAt,
    expiresAt: entry.expiresAt,
    lineageAt: grant.lineageAt,
    ...(grant.repositories !== undefined
      ? { repositories: grant.repositories }
      : {}),
    ...(grant.actions !== undefined ? { actions: grant.actions } : {}),
    audience: "mcp",
  };
  return { user: standing.user, pat };
}

// The earlier of `seconds` from now and the parent's expiry.
export function clampedExpiry(
  now: Date,
  seconds: number,
  parent: PatRecord,
): string {
  const own = now.getTime() + seconds * 1000;
  const limit =
    parent.expiresAt === null
      ? own
      : Math.min(own, Date.parse(parent.expiresAt));
  return new Date(limit).toISOString();
}

// How long stratadb keeps a grant: until its refresh token expires, and
// a minute more.
export function grantTtlSeconds(grant: OAuthGrantRecord, now: Date): number {
  return Math.max(
    60,
    Math.ceil((Date.parse(grant.refresh.expiresAt) - now.getTime()) / 1000) +
      60,
  );
}
