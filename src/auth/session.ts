// Browser sessions. A person signs in to the web UI once, with a personal
// access token or with a linked GitHub account (src/api/oauth.ts); ore
// answers with a session cookie and never stores or echoes the token. A
// token's session is tied to that token: revoking or expiring the token
// ends the session, and the token's scope caps what the session may see.
// A GitHub session writes (through forms) while the token that made the
// link lives, else reads; it ends when the account is unlinked or the
// user revokes all tokens.
//
// The cookie alone only reads: it authenticates GET and HEAD requests to
// the web UI and the JSON API, never git and never a write. A write from
// the browser is a form post from ore's own page carrying the session's
// CSRF token (csrfToken), which another site cannot read (src/api/forms.ts).
//
// The cookie holds "<id>.<secret>". The catalog keeps the id with an HMAC
// of the secret under PAT_PEPPER (domain-separated from token hashes), so
// a catalog read does not yield a usable cookie.

import type { Catalog } from "../catalog/catalog";
import type { SessionRecord } from "../catalog/model";
import { hashPatSecret, mintPat, verifyPatSecret } from "./pat";

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
// A pending session (waiting for the passkey two-factor requires).
export const PENDING_TTL_SECONDS = 10 * 60;
const COOKIE_PATTERN = /^([a-z0-9]{16})\.([a-z0-9]{40})$/;

// "__Host-" makes the browser refuse the cookie unless it is Secure, has
// Path=/ and no Domain, so a sibling subdomain cannot set or shadow it.
// Plain HTTP (local development) cannot use the prefix.
export function cookieName(url: URL): string {
  return url.protocol === "https:" ? "__Host-ore_session" : "ore_session";
}

function hashSessionSecret(pepper: string, secret: string): Promise<string> {
  return hashPatSecret(pepper, `session:${secret}`);
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export function sessionCookie(
  url: URL,
  value: string,
  seconds = SESSION_TTL_SECONDS,
): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${cookieName(url)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure}`;
}

export function clearedCookie(url: URL): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${cookieName(url)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

// How a session was started: with a token, a linked GitHub account or a
// passkey.
export type SessionOrigin =
  | { readonly patId: string }
  | { readonly githubId: string }
  | { readonly passkeyId: string };

// Starts a session for `login`; returns the cookie value.
export async function createSession(
  catalog: Catalog,
  pepper: string,
  login: string,
  origin: SessionOrigin,
  now = new Date(),
  pending = false,
): Promise<string> {
  // The token alphabet and lengths serve sessions as well.
  const { id, secret } = mintPat();
  const seconds = pending ? PENDING_TTL_SECONDS : SESSION_TTL_SECONDS;
  const record: SessionRecord = {
    id,
    hash: await hashSessionSecret(pepper, secret),
    login,
    ...origin,
    ...(pending ? { pending: true as const } : {}),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + seconds * 1000).toISOString(),
  };
  await catalog.putSession(record);
  // Users made before the directory existed join it as they sign in.
  await catalog.addToDirectory(login);
  return `${id}.${secret}`;
}

// The session a cookie value names, or null when it is malformed,
// unknown, wrong or expired (an expired one is deleted).
export async function findSession(
  catalog: Catalog,
  pepper: string,
  value: string,
  now = new Date(),
): Promise<SessionRecord | null> {
  const match = COOKIE_PATTERN.exec(value);
  if (match === null) return null;
  const record = await catalog.getSession(match[1] as string);
  if (record === null) return null;
  if (
    !(await verifyPatSecret(
      pepper,
      `session:${match[2] as string}`,
      record.hash,
    ))
  )
    return null;
  if (Date.parse(record.expiresAt) <= now.getTime()) {
    await catalog.deleteSession(record);
    return null;
  }
  return record;
}

// The session's CSRF token: an HMAC of its id under PAT_PEPPER, domain-
// separated from token and session hashes. It changes with the session,
// and a page on another origin cannot read it from ore's pages or API.
export function csrfToken(pepper: string, id: string): Promise<string> {
  return hashPatSecret(pepper, `csrf:${id}`);
}

export function sessionId(value: string): string | null {
  return COOKIE_PATTERN.exec(value)?.[1] ?? null;
}
