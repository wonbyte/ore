// Who is calling. A principal is a user acting through one personal access
// token; the token's scope caps the role the user would otherwise have. A
// browser session started with GitHub has no token of its own and acts
// through a stand-in one with read scope (githubSessionPat).
//
// There are three outcomes for a request: no credential at all (anonymous,
// which public repositories allow for reading), a valid credential, or a
// credential that is malformed, unknown, expired or wrong (always refused:
// a bad token never degrades to anonymous, so a typo cannot silently read
// a public repository as nobody while the caller believes they are
// authenticated).

import type { Catalog } from "../catalog/catalog";
import type { SessionRecord, UserRecord } from "../catalog/model";
import { unauthorized } from "../errors";
import type { Role } from "../git/policy";
import { minRole } from "../git/policy";
import { credentialFrom } from "./credentials";
import { cookieName, findSession, readCookie } from "./session";
import {
  isExpired,
  isRevokedBy,
  parsePat,
  scopeAsRole,
  verifyPatSecret,
  type PatRecord,
} from "./pat";

export interface Principal {
  readonly user: UserRecord;
  readonly pat: PatRecord;
}

export async function authenticate(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now = new Date(),
): Promise<Principal | null> {
  const credential = credentialFrom(request);
  if (credential === null) {
    if (request.headers.has("authorization"))
      throw unauthorized("unsupported authorization scheme");
    return sessionPrincipal(request, catalog, pepper, now);
  }
  const parsed = parsePat(credential.token);
  if (parsed === null) throw unauthorized("malformed token");
  const pat = await catalog.getPat(parsed.id);
  if (pat === null) throw unauthorized("unknown token");
  if (!(await verifyPatSecret(pepper, parsed.secret, pat.hash)))
    throw unauthorized("invalid token");
  if (isExpired(pat, now)) throw unauthorized("expired token");
  const user = await catalog.getUser(pat.login);
  if (user === null) throw unauthorized("token belongs to a deleted user");
  if (isRevokedBy(pat, user.tokensValidFrom))
    throw unauthorized("revoked token");
  return { user, pat };
}

// A browser session's principal, for reads of the JSON API only (the web
// UI reads through it too): never git, never a write. A cookie that no
// longer names a live session reads as signed out, since a browser keeps
// sending a stale cookie on its own.
async function sessionPrincipal(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now: Date,
): Promise<Principal | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return null;
  const value = readCookie(request, cookieName(url));
  if (value === null) return null;
  const session = await findSession(catalog, pepper, value, now);
  if (session === null) return null;
  if (session.githubId !== undefined) {
    // Unlinking the account, or revoking all of the user's tokens, ends
    // the session.
    if ((await catalog.userForGithub(session.githubId)) !== session.login)
      return null;
    const user = await catalog.getUser(session.login);
    if (user === null) return null;
    const pat = githubSessionPat(session);
    if (isRevokedBy(pat, user.tokensValidFrom)) return null;
    return { user, pat };
  }
  if (session.patId === undefined) return null;
  const pat = await catalog.getPat(session.patId);
  if (pat === null || pat.login !== session.login || isExpired(pat, now))
    return null;
  const user = await catalog.getUser(pat.login);
  if (user === null || isRevokedBy(pat, user.tokensValidFrom)) return null;
  return { user, pat };
}

// The token a GitHub session acts through: read scope, living as long as
// the session, never stored and never usable outside it.
function githubSessionPat(session: SessionRecord): PatRecord {
  return {
    id: `session-${session.id}`,
    login: session.login,
    label: "GitHub sign-in",
    scope: "read",
    hash: "",
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  };
}

// The role a principal has on a repository, after the token's scope cap.
export function effectiveRole(
  principal: Principal | null,
  userRole: Role,
): Role {
  if (principal === null) return userRole;
  return minRole(userRole, scopeAsRole(principal.pat.scope));
}

// The operator token. Compared in constant time, like a token secret.
export function isAdminRequest(request: Request, adminToken: string): boolean {
  const credential = credentialFrom(request);
  if (credential === null || credential.scheme !== "bearer") return false;
  const given = new TextEncoder().encode(credential.token);
  const expected = new TextEncoder().encode(adminToken);
  if (given.byteLength !== expected.byteLength) return false;
  return crypto.subtle.timingSafeEqual(given, expected);
}
