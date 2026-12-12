// Personal access tokens. A token is
//
//     ore_<id>_<secret>
//
// where the id (16 characters) locates the catalog record and the secret
// (40 characters) proves possession. The catalog stores only
// HMAC-SHA256(PAT_PEPPER, secret): a copy of the catalog is useless without
// the pepper, and the pepper (a Worker secret) is useless without the
// catalog. Comparison is constant time so a wrong token takes exactly as
// long to refuse as a right one.
//
// Scopes cap what the token may do on the user's behalf; the effective
// role on a repository is the lesser of the scope and the user's own role.
//
// A token may also be restricted (fine-grained), for an agent that should
// reach one task's worth of ore and no more:
//
// - repositories: the only repositories it reaches. Every other one
//   answers as if it did not exist (effectiveRole, src/auth/principal.ts,
//   resolves it to "none"), over the API, git, LFS and the registry.
// - actions: the only kinds of write it makes (PatAction), and CI's own
//   reads; it never acts above write, and writes only branches no branch
//   rule protects.
//
// A restricted token changes nothing outside its repositories (tokens,
// SSH keys, new repositories: src/api/tokenroutes.ts), mints no tokens
// and starts no browser session. A token without either field is
// unrestricted, as every token was before they existed.

import type { Role } from "../git/policy";

export type PatScope = "read" | "write" | "admin";

// The kinds of write a restricted token may make, and CI's reads.
export type PatAction =
  "contents:write" | "pulls:write" | "issues:write" | "ci:read" | "ci:write";

export const PAT_ACTIONS: readonly PatAction[] = [
  "contents:write",
  "pulls:write",
  "issues:write",
  "ci:read",
  "ci:write",
];

// A repository a restricted token reaches: by its generation, so a
// rename or transfer keeps it and a new repository that takes the old
// name later does not; `name` is "<owner>/<name>" as it was given.
export interface PatRepository {
  readonly name: string;
  readonly generation: string;
}

export interface PatRecord {
  readonly id: string;
  readonly login: string;
  readonly label: string;
  readonly scope: PatScope;
  readonly hash: string;
  readonly createdAt: string;
  // ISO 8601, or null for a token that does not expire.
  readonly expiresAt: string | null;
  // When the chain of tokens this one descends from began: a token minted
  // through the API inherits its parent's lineage time, a token created
  // by the operator (with a user, or for recovery) starts a new chain at
  // its own createdAt. The user's tokensValidFrom is compared with this,
  // not with createdAt, so a token that a leaked token mints is revoked
  // with it even if it was minted after the revocation. Absent on records
  // written before the field existed; createdAt stands in for it.
  readonly lineageAt?: string;
  // Fine-grained restrictions (see the top of this file). Absent on an
  // unrestricted token, and on every record written before they existed.
  readonly repositories?: readonly PatRepository[];
  readonly actions?: readonly PatAction[];
  // Set only on the stand-in for an OAuth access token (src/auth/
  // oauth.ts), never on a stored record: the token is good for ore's MCP
  // server and nothing else, and counts as restricted, so it changes
  // nothing outside a repository even when it has no list of either.
  readonly audience?: "mcp";
}

// Whether a token carries any restriction.
export function isRestricted(record: PatRecord): boolean {
  return (
    record.repositories !== undefined ||
    record.actions !== undefined ||
    record.audience !== undefined
  );
}

// Whether a token reaches a repository (of this generation).
export function reachesRepository(
  record: PatRecord,
  repo: { readonly generation: string },
): boolean {
  return (
    record.repositories === undefined ||
    record.repositories.some((entry) => entry.generation === repo.generation)
  );
}

// Whether a token may make writes of this kind: any, without an actions
// list. ci:write includes ci:read.
export function hasAction(record: PatRecord, action: PatAction): boolean {
  if (record.actions === undefined) return true;
  return (
    record.actions.includes(action) ||
    (action === "ci:read" && record.actions.includes("ci:write"))
  );
}

export function isValidAction(value: unknown): value is PatAction {
  return PAT_ACTIONS.some((action) => action === value);
}

export function lineageOf(record: PatRecord): string {
  return record.lineageAt ?? record.createdAt;
}

// Whether a user's revocation time invalidates a token. A token whose
// lineage began at or after the cutoff stays valid.
export function isRevokedBy(
  record: PatRecord,
  tokensValidFrom: string | undefined,
): boolean {
  if (tokensValidFrom === undefined) return false;
  return Date.parse(lineageOf(record)) < Date.parse(tokensValidFrom);
}

// Crockford-style alphabet without look-alikes, so tokens survive being
// read aloud or typed.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const ID_LENGTH = 16;
const SECRET_LENGTH = 40;
const TOKEN_PATTERN = /^ore_([a-z0-9]{16})_([a-z0-9]{40})$/;

export function randomString(length: number): string {
  // Rejection sampling keeps every character equally likely; 31 symbols do
  // not divide 256 evenly.
  const out: string[] = [];
  const bytes = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < 248 && out.length < length)
        out.push(ALPHABET[byte % 31] as string);
    }
  }
  return out.join("");
}

export interface MintedPat {
  readonly token: string;
  readonly id: string;
  readonly secret: string;
}

export function mintPat(): MintedPat {
  const id = randomString(ID_LENGTH);
  const secret = randomString(SECRET_LENGTH);
  return { token: `ore_${id}_${secret}`, id, secret };
}

export interface ParsedPat {
  readonly id: string;
  readonly secret: string;
}

export function parsePat(token: string): ParsedPat | null {
  const match = TOKEN_PATTERN.exec(token);
  if (match === null) return null;
  return { id: match[1] as string, secret: match[2] as string };
}

async function hmacKey(pepper: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function hashPatSecret(
  pepper: string,
  secret: string,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(pepper),
    new TextEncoder().encode(secret),
  );
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyPatSecret(
  pepper: string,
  secret: string,
  storedHash: string,
): Promise<boolean> {
  const computed = await hashPatSecret(pepper, secret);
  if (computed.length !== storedHash.length) return false;
  const a = new TextEncoder().encode(computed);
  const b = new TextEncoder().encode(storedHash);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function isValidScope(value: unknown): value is PatScope {
  return value === "read" || value === "write" || value === "admin";
}

export function scopeAsRole(scope: PatScope): Role {
  return scope;
}

export function isExpired(record: PatRecord, now: Date): boolean {
  return (
    record.expiresAt !== null && Date.parse(record.expiresAt) <= now.getTime()
  );
}
