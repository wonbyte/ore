// Who is calling. A principal is a user acting through one personal access
// token; the token's scope caps the role the user would otherwise have. A
// browser session started with GitHub or a passkey has no token of its
// own and acts through a stand-in one (standInPat): write scope while the
// token that made the link or added the passkey lives, else read.
//
// There are three outcomes for a request: no credential at all (anonymous,
// which public repositories allow for reading), a valid credential, or a
// credential that is malformed, unknown, expired or wrong (always refused:
// a bad token never degrades to anonymous, so a typo cannot silently read
// a public repository as nobody while the caller believes they are
// authenticated).

import type { Catalog } from "../catalog/catalog";
import {
  isLineageLive,
  isPasskeyLive,
  type GithubLink,
  type RepoRecord,
  type SessionRecord,
  type UserRecord,
} from "../catalog/model";
import { unauthorized } from "../errors";
import type { Role } from "../git/policy";
import { minRole, roleAtLeast } from "../git/policy";
import { credentialFrom } from "./credentials";
import {
  isForMcp,
  mcpResource,
  oauthPrincipal,
  parseAccessToken,
} from "./oauth";
import { cookieName, findSession, readCookie } from "./session";
import {
  isExpired,
  isRevokedBy,
  isRestricted,
  parsePat,
  reachesRepository,
  scopeAsRole,
  verifyPatSecret,
  type PatRecord,
} from "./pat";

export interface Principal {
  readonly user: UserRecord;
  readonly pat: PatRecord;
  // A deploy key's principal (src/ssh/gateway.ts) acts on this one
  // repository (its generation) and no other: authorizeRepo refuses the
  // rest as if they did not exist. Only git reaches it.
  readonly repo?: string;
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
  // An OAuth access token (src/auth/oauth.ts) is good for ore's MCP
  // server only: on a request the MCP endpoint marked, as a Bearer token.
  const access = parseAccessToken(credential.token);
  if (access !== null) {
    if (credential.scheme !== "bearer" || !isForMcp(request))
      throw unauthorized(
        "an OAuth access token is good only for ore's MCP server at /mcp",
      );
    return oauthPrincipal(
      catalog,
      pepper,
      access,
      mcpResource(new URL(request.url)),
      now,
    );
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
  if (user.suspended !== undefined) throw unauthorized("suspended account");
  // Accounts from before the directory of users join it here, once.
  await catalog.ensureListed(user);
  return { user, pat };
}

// A browser session's principal, for reads of the JSON API only (the web
// UI reads through it too) and the "#N" redirect, which must see private
// pull requests: never git, never a write. A cookie that no
// longer names a live session reads as signed out, since a browser keeps
// sending a stale cookie on its own.
// `/<owner>/<name>/number/<n>` (issues.numberPage).
const NUMBER_REDIRECT = /^\/[^/]+\/[^/]+\/number\/[^/]+$/;

// A suspended account's sessions let nothing in, whichever way they
// began.
async function sessionPrincipal(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now: Date,
): Promise<Principal | null> {
  const principal = await anySessionPrincipal(request, catalog, pepper, now);
  if (principal === null || principal.user.suspended !== undefined) return null;
  await catalog.ensureListed(principal.user);
  return principal;
}

async function anySessionPrincipal(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now: Date,
): Promise<Principal | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/") && !NUMBER_REDIRECT.test(url.pathname))
    return null;
  const value = readCookie(request, cookieName(url));
  if (value === null) return null;
  const session = await findSession(catalog, pepper, value, now);
  // A pending session waits for its second factor: it lets nothing in.
  if (session === null || session.pending === true) return null;
  const standing = await sessionStanding(catalog, session, now);
  if (standing !== null)
    return {
      user: standing.user,
      pat: standInPat(
        session,
        standing.scope,
        session.passkeyId !== undefined ? "Passkey sign-in" : "GitHub sign-in",
      ),
    };
  if (session.passkeyId !== undefined || session.githubId !== undefined)
    return null;
  if (session.patId === undefined) return null;
  const pat = await catalog.getPat(session.patId);
  // A restricted token starts no session (src/api/session.ts refuses
  // it): one would carry its restrictions into forms that do not ask.
  if (
    pat === null ||
    pat.login !== session.login ||
    isExpired(pat, now) ||
    isRestricted(pat)
  )
    return null;
  const user = await catalog.getUser(pat.login);
  if (user === null || isRevokedBy(pat, user.tokensValidFrom)) return null;
  return { user, pat };
}

// What a passkey or GitHub session (one with a stand-in token) stands
// for now: its user, and write scope while the token that made the link
// or added the passkey lives, else read. Null when it no longer lets
// anything in (the passkey removed, the GitHub account unlinked or linked
// again since), or for a session of another kind. Asked again by what
// acts later on the strength of such a session (auto-merge), so ending
// the session's grant ends that too.
export async function sessionStanding(
  catalog: Catalog,
  session: SessionRecord,
  now: Date,
): Promise<{ user: UserRecord; scope: "read" | "write" } | null> {
  if (session.pending === true) return null;
  if (session.passkeyId !== undefined) {
    const user = await catalog.getUser(session.login);
    if (user === null) return null;
    const passkey = (await catalog.getPasskeys(user.login)).passkeys.find(
      (entry) => entry.id === session.passkeyId,
    );
    if (passkey === undefined || !isPasskeyLive(passkey, user)) return null;
    // A session from before the passkey was (last) added stays ended.
    if (Date.parse(session.createdAt) < Date.parse(passkey.createdAt))
      return null;
    const writes = await tokenLives(catalog, passkey.patId, user, now);
    return { user, scope: writes ? "write" : "read" };
  }
  if (session.githubId !== undefined) {
    const linked = await catalog.userForGithub(session.githubId);
    if (linked === null || linked.login !== session.login) return null;
    const user = await catalog.getUser(session.login);
    if (user === null || !isGithubLinkUsable(linked.link, user)) return null;
    // A session from before the current link (unlinked, then linked
    // again) stays ended.
    if (Date.parse(session.createdAt) < Date.parse(linked.link.linkedAt))
      return null;
    // It writes while the token that made the link lives; after that it
    // reads, until the user links again with a live token.
    const writes =
      linked.link.patId !== undefined &&
      (await tokenLives(catalog, linked.link.patId, user, now));
    return { user, scope: writes ? "write" : "read" };
  }
  return null;
}

// Whether one of the user's tokens is live: theirs, unexpired, unrevoked.
export async function tokenLives(
  catalog: Catalog,
  patId: string,
  user: UserRecord,
  now: Date,
): Promise<boolean> {
  const pat = await catalog.getPat(patId);
  return (
    pat !== null &&
    pat.login === user.login &&
    !isExpired(pat, now) &&
    !isRevokedBy(pat, user.tokensValidFrom)
  );
}

// Why a standing setting of a repository that acts with its setter's
// authority (a push mirror, a pull mirror, a webhook) may no longer act,
// or null while it may: the admin who set it still exists, is not
// suspended, is still an admin of the repository, and has not revoked
// their tokens since setting it under a token of lineage `lineageAt`.
// Asked each time the setting acts, as the SSH gateway asks of a deploy
// key's adder and the GitHub import of its starter, so removing the admin
// or a revoke-all after a leak ends it without anyone finding it first.
export async function adminStandingProblem(
  catalog: Catalog,
  repo: RepoRecord,
  login: string,
  lineageAt: string,
): Promise<string | null> {
  return standingProblem(catalog, repo, login, lineageAt, "admin", {
    who: "the admin who set it",
    lost: `the user who set it (${login}) is no longer an admin of the repository`,
  });
}

const ROLE_VERBS: Record<Role, string> = {
  none: "see",
  read: "read",
  write: "write to",
  admin: "administer",
};

// The same question for anything else that goes on acting for the user
// who started or asked for it, at the role it needs (a bisect's runs, a
// held deployment run, an approval that stands): null while they still
// exist, are not suspended, have revoked no tokens since `lineageAt`, and
// resolve to at least `role` on the repository.
export async function standingProblem(
  catalog: Catalog,
  repo: RepoRecord,
  login: string,
  lineageAt: string,
  role: Role,
  words: { readonly who: string; readonly lost?: string },
): Promise<string | null> {
  const user = login === "" ? null : await catalog.getUser(login);
  if (user === null) return `${words.who} (${login}) is gone`;
  if (user.suspended !== undefined)
    return `${words.who} (${login}) is suspended`;
  if (!isLineageLive(lineageAt, user))
    return `${words.who} (${login}) revoked their tokens since`;
  if (!roleAtLeast(await catalog.resolveRole(repo, user), role))
    return (
      words.lost ??
      `${words.who} (${login}) can no longer ${ROLE_VERBS[role]} the repository`
    );
  return null;
}

// Whether a passkey or another second factor still counts after a
// revoke-all: one rule, kept with the catalog model so the sign-in path
// and organisations' two-factor rule never drift apart.
export { isLineageLive, isPasskeyLive };

// Whether a linked GitHub account may still sign in: revoking all of the
// user's tokens also revokes every link made before, so an account an
// intruder linked does not outlive the recovery.
export function isGithubLinkUsable(
  link: GithubLink,
  user: UserRecord,
): boolean {
  return (
    user.tokensValidFrom === undefined ||
    Date.parse(link.lineageAt ?? link.linkedAt) >=
      Date.parse(user.tokensValidFrom)
  );
}

// The principal a browser session stands for, whatever the request: the
// same checks as for a read, for the forms that act on the session's own
// account (linking a GitHub account). Null when signed out or stale.
export async function sessionOwner(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now = new Date(),
): Promise<Principal | null> {
  return (
    (await sessionAndOwner(request, catalog, pepper, now))?.principal ?? null
  );
}

// The live session a request's cookie names, with its principal: what a
// form checks before it writes (the session id keys its CSRF token).
export async function sessionAndOwner(
  request: Request,
  catalog: Catalog,
  pepper: string,
  now = new Date(),
): Promise<{ sessionId: string; principal: Principal } | null> {
  const url = new URL(request.url);
  const value = readCookie(request, cookieName(url));
  if (value === null) return null;
  const session = await findSession(catalog, pepper, value, now);
  if (session === null) return null;
  const probe = new Request(new URL("/api/user", url), {
    headers: { cookie: request.headers.get("cookie") ?? "" },
  });
  const principal = await sessionPrincipal(probe, catalog, pepper, now);
  return principal === null ? null : { sessionId: session.id, principal };
}

// The token a GitHub or passkey session acts through: write scope while
// the admin-scoped token that made the link or added the passkey lives,
// else read; living as long as the session, never stored and never
// usable outside it. Like any session, it reads with the cookie alone and
// writes only through CSRF-checked forms.
function standInPat(
  session: SessionRecord,
  scope: "read" | "write",
  label: string,
): PatRecord {
  return {
    id: `session-${session.id}`,
    login: session.login,
    label,
    scope,
    hash: "",
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  };
}

// The role a principal has on a repository, after the token's caps: none
// on a repository outside a deploy key's (Principal.repo) or outside a
// restricted token's list (PatRecord.repositories), so it answers as if
// missing; the lesser of the user's role and the token's scope; and at
// most write for a token restricted to actions, which never administers.
// Every role a request acts with is worked out here, so the restrictions
// hold for the API, git, LFS and the registry alike.
export function effectiveRole(
  principal: Principal | null,
  userRole: Role,
  repo: { readonly generation: string },
): Role {
  if (principal === null) return userRole;
  if (principal.repo !== undefined && principal.repo !== repo.generation)
    return "none";
  if (!reachesRepository(principal.pat, repo)) return "none";
  const capped = minRole(userRole, scopeAsRole(principal.pat.scope));
  return principal.pat.actions === undefined
    ? capped
    : minRole(capped, "write");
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
