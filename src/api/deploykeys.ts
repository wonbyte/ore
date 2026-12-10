// Deploy keys (docs/how-it-works.md, "Deploy keys"): SSH keys that fetch,
// and with `write` push, one repository over the SSH gateway, for a
// server that deploys it or a CI box that mirrors it, without a person's
// key. A repository's admins add and delete them, with an admin-scoped
// token, as a user adds their own keys: a key is access as lasting as a
// token. The key acts for the admin who added it (src/ssh/gateway.ts),
// confined to this repository and to the key's access, and stops when
// that admin's account or token lineage does.
//
// GET    /api/repos/:owner/:name/keys
// POST   /api/repos/:owner/:name/keys       {key, title?, write?}
// DELETE /api/repos/:owner/:name/keys/:id

import { lineageOf } from "../auth/pat";
import { parseSshPublicKey } from "../auth/sshkey";
import {
  MAX_DEPLOY_KEYS,
  MAX_SSH_KEY_TITLE,
  type DeployKeyRecord,
  type UserRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json, noContent, readJson } from "../http";
import { recordRepoAudit } from "./audit";
import {
  loadRepo,
  param,
  requireAdminScope,
  type ApiHandler,
} from "./handlers";
import { keyIsLive } from "./sshkeys";

function keyView(key: DeployKeyRecord, live: boolean) {
  return {
    id: key.id,
    title: key.title,
    type: key.type,
    fingerprint: key.fingerprint,
    key: `${key.type} ${key.key}`,
    write: key.write === true,
    addedBy: key.by,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt ?? null,
    // False once the admin who added it is gone, suspended, revoked
    // their tokens or has no access here any more: the key lets no one
    // in. It still holds its key, so it is deleted before that key is
    // added again.
    live,
  };
}

// GET /api/repos/:owner/:name/keys
export const listDeployKeys: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin", false, true);
  const keys = await context.catalog.listDeployKeys(repo);
  // Whether each adder still reads here, as the gateway asks on each use.
  const adders = new Map<string, UserRecord | null>();
  const reads = new Map<string, boolean>();
  for (const login of new Set(keys.map((key) => key.by))) {
    const adder = await context.catalog.getUser(login);
    adders.set(login, adder);
    reads.set(
      login,
      adder !== null &&
        roleAtLeast(await context.catalog.resolveRole(repo, adder), "read"),
    );
  }
  return json({
    keys: keys.map((key) => {
      const adder = adders.get(key.by) ?? null;
      return keyView(
        key,
        adder !== null && keyIsLive(key, adder) && (reads.get(key.by) ?? false),
      );
    }),
  });
};

// POST /api/repos/:owner/:name/keys {key, title?, write?}
export const addDeployKey: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  if (principal === null) throw new HttpError("unauthorized", "sign in");
  requireAdminScope(principal, "add deploy keys");
  const body = await readJson<{
    key?: unknown;
    title?: unknown;
    write?: unknown;
  }>(context.request, 16 * 1024);
  if (typeof body.key !== "string")
    throw new HttpError("unprocessable", "key must be a string");
  if (body.title !== undefined && typeof body.title !== "string")
    throw new HttpError("unprocessable", "title must be a string");
  if (body.write !== undefined && typeof body.write !== "boolean")
    throw new HttpError("unprocessable", "write must be a boolean");
  const parsed = await parseSshPublicKey(body.key);
  if (!parsed.ok) throw new HttpError("unprocessable", parsed.reason);
  const given = (body.title ?? "").trim();
  if ([...given].length > MAX_SSH_KEY_TITLE)
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_SSH_KEY_TITLE} characters`,
    );
  const title =
    given ||
    [...parsed.key.comment].slice(0, MAX_SSH_KEY_TITLE).join("").trim() ||
    "Deploy key";
  const record: DeployKeyRecord = {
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
    by: principal.user.login,
    ...(body.write === true ? { write: true as const } : {}),
  };
  const outcome = await context.catalog.addDeployKey(repo, record);
  if (outcome === "taken")
    throw new HttpError(
      "conflict",
      "that key is already in use, as someone's key or another deploy key",
    );
  if (outcome === "full")
    throw new HttpError(
      "conflict",
      `a repository may have at most ${MAX_DEPLOY_KEYS} deploy keys`,
    );
  context.logger.info("deploy_key.added", {
    owner: repo.owner,
    repo: repo.name,
    fingerprint: record.fingerprint,
    write: record.write === true,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    principal.user.login,
    "repo.deploy_key_added",
    repo.name,
    `${record.fingerprint} (${record.write === true ? "read and write" : "read"})`,
  );
  return json(keyView(record, true), 201);
};

// DELETE /api/repos/:owner/:name/keys/:id
export const deleteDeployKey: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin", false, true);
  if (principal === null) throw new HttpError("unauthorized", "sign in");
  const removed = await context.catalog.deleteDeployKey(
    repo,
    param(context, "id"),
  );
  if (removed === null) throw new HttpError("not_found", "key not found");
  context.logger.info("deploy_key.deleted", {
    owner: repo.owner,
    repo: repo.name,
    fingerprint: removed.fingerprint,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    principal.user.login,
    "repo.deploy_key_removed",
    repo.name,
    removed.fingerprint,
  );
  return noContent();
};
