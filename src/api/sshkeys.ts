// SSH keys: a user adds the public keys they push and fetch with over
// SSH (the gateway is a separate step, behind a flag). Adding or deleting
// a key takes an admin-scoped token, as minting a token does: a key is
// access as lasting as a token.
//
// A user's revoke-all (tokensValidFrom) also ends every key added before
// it: the operator's revoke deletes them (pruneDeadKeys), and one left by
// a failed cleanup lets no one in, is not listed, and is deleted the next
// time its owner lists or adds keys, which frees it to be added again.

import { lineageOf } from "../auth/pat";
import { parseSshPublicKey } from "../auth/sshkey";
import {
  MAX_SSH_KEY_TITLE,
  type SshKeyRecord,
  type UserRecord,
} from "../catalog/model";
import type { Catalog } from "../catalog/catalog";
import { HttpError } from "../errors";
import { gatewayPrincipal } from "../ssh/gateway";
import { json, noContent, readJson } from "../http";
import {
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiHandler,
} from "./handlers";

// Whether a key still counts: added since the user's last revoke-all,
// and the token that added it has not expired.
export function keyIsLive(
  key: SshKeyRecord,
  user: UserRecord,
  now = Date.now(),
): boolean {
  return (
    user.suspended === undefined &&
    (key.expiresAt === undefined || Date.parse(key.expiresAt) > now) &&
    (user.tokensValidFrom === undefined ||
      Date.parse(keyLineage(key)) >= Date.parse(user.tokensValidFrom))
  );
}

function keyLineage(key: SshKeyRecord): string {
  return key.lineageAt ?? key.createdAt;
}

// Deletes the user's keys added before `validFrom` (a revoke-all's
// cutoff). Failures are reported, not thrown: those keys are already dead.
export async function pruneDeadKeys(
  catalog: Catalog,
  login: string,
  validFrom: string | undefined,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  if (validFrom === undefined) return { removed, failed };
  const cutoff = Date.parse(validFrom);
  let listed: SshKeyRecord[];
  try {
    listed = await catalog.listSshKeys(login);
  } catch {
    return { removed, failed: ["(list)"] };
  }
  for (const key of listed) {
    if (Date.parse(keyLineage(key)) >= cutoff) continue;
    try {
      await catalog.deleteSshKey(login, key.id);
      removed.push(key.fingerprint);
    } catch {
      failed.push(key.fingerprint);
    }
  }
  return { removed, failed };
}

function keyView(key: SshKeyRecord) {
  return {
    id: key.id,
    title: key.title,
    type: key.type,
    fingerprint: key.fingerprint,
    key: `${key.type} ${key.key}`,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt ?? null,
  };
}

// GET /api/user/keys
export const listSshKeys: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  await pruneDeadKeys(
    context.catalog,
    principal.user.login,
    principal.user.tokensValidFrom,
  );
  const keys = await context.catalog.listSshKeys(principal.user.login);
  return json({
    keys: keys.filter((key) => keyIsLive(key, principal.user)).map(keyView),
  });
};

// POST /api/user/keys {key, title?}
export const addSshKey: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "add SSH keys");
  await pruneDeadKeys(
    context.catalog,
    principal.user.login,
    principal.user.tokensValidFrom,
  );
  const body = await readJson<{ key?: unknown; title?: unknown }>(
    context.request,
    16 * 1024,
  );
  if (typeof body.key !== "string")
    throw new HttpError("unprocessable", "key must be a string");
  if (body.title !== undefined && typeof body.title !== "string")
    throw new HttpError("unprocessable", "title must be a string");
  const parsed = await parseSshPublicKey(body.key);
  if (!parsed.ok) throw new HttpError("unprocessable", parsed.reason);
  const given = (body.title ?? "").trim();
  if ([...given].length > MAX_SSH_KEY_TITLE)
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_SSH_KEY_TITLE} characters`,
    );
  // A key's comment stands in for a missing title, cut to fit.
  const title =
    given ||
    [...parsed.key.comment].slice(0, MAX_SSH_KEY_TITLE).join("").trim() ||
    "SSH key";
  const record: SshKeyRecord = {
    id: crypto.randomUUID(),
    title,
    type: parsed.key.type,
    key: parsed.key.blob,
    fingerprint: parsed.key.fingerprint,
    digest: parsed.key.digest,
    createdAt: new Date().toISOString(),
    lineageAt: lineageOf(principal.pat),
    ...(principal.pat.expiresAt === null
      ? {}
      : { expiresAt: principal.pat.expiresAt }),
  };
  const outcome = await context.catalog.addSshKey(principal.user.login, record);
  if (outcome === "taken")
    throw new HttpError("conflict", "that key is already in use");
  if (outcome === "full")
    throw new HttpError("conflict", "you have as many SSH keys as you may");
  context.logger.info("ssh_key.added", {
    login: principal.user.login,
    fingerprint: record.fingerprint,
  });
  return json(keyView(record), 201);
};

// DELETE /api/user/keys/:id
export const deleteSshKey: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "delete SSH keys");
  const removed = await context.catalog.deleteSshKey(
    principal.user.login,
    param(context, "id"),
  );
  if (removed === null) throw new HttpError("not_found", "key not found");
  context.logger.info("ssh_key.deleted", {
    login: principal.user.login,
    fingerprint: removed.fingerprint,
  });
  return noContent();
};

// GET /api/ssh-gateway/whoami: the SSH gateway asks, while a client offers a
// key, whose it is (src/ssh/gateway.ts). Answers only a signed gateway
// request, and only while the gateway is on.
export const gatewayWhoami: ApiHandler = async (context) => {
  const principal = await gatewayPrincipal(
    context.request,
    context.env,
    context.catalog,
  );
  // A deploy key is named as one, by its fingerprint (one word, for the
  // gateway's log), not as the admin it acts for.
  return json({
    login:
      principal.repo === undefined
        ? principal.user.login
        : `deploy-key:${principal.pat.label.replace(/^Deploy key /, "")}`,
  });
};
