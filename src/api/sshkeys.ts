// SSH keys: a user adds the public keys they push and fetch with over
// SSH (the gateway is a separate step, behind a flag). Adding or deleting
// a key takes an admin-scoped token, as minting a token does: a key is
// access as lasting as a token.
//
// A user's revoke-all (tokensValidFrom) also ends every key added before
// it: the operator's revoke deletes them (pruneDeadKeys), and one left by
// a failed cleanup lets no one in, is not listed, and is deleted the next
// time its owner lists or adds keys, which frees it to be added again.

import { parseSshPublicKey } from "../auth/sshkey";
import {
  MAX_SSH_KEY_TITLE,
  type SshKeyRecord,
  type UserRecord,
} from "../catalog/model";
import type { Catalog } from "../catalog/catalog";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiHandler,
} from "./handlers";

// Whether a key still counts: added since the user's last revoke-all.
export function keyIsLive(key: SshKeyRecord, user: UserRecord): boolean {
  return (
    user.tokensValidFrom === undefined ||
    Date.parse(key.createdAt) >= Date.parse(user.tokensValidFrom)
  );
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
  for (const key of await catalog.listSshKeys(login)) {
    if (Date.parse(key.createdAt) >= cutoff) continue;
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
  const title = (body.title ?? "").trim() || parsed.key.comment || "SSH key";
  if ([...title].length > MAX_SSH_KEY_TITLE)
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_SSH_KEY_TITLE} characters`,
    );
  const record: SshKeyRecord = {
    id: crypto.randomUUID(),
    title,
    type: parsed.key.type,
    key: parsed.key.blob,
    fingerprint: parsed.key.fingerprint,
    digest: parsed.key.digest,
    createdAt: new Date().toISOString(),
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
