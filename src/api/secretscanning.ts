// Secret scanning's settings (docs/how-it-works.md, "Secret scanning"):
//
//   GET    /api/repos/:owner/:name/secret-scanning                 writers
//   POST   /api/repos/:owner/:name/secret-scanning/allowed         writers
//   DELETE /api/repos/:owner/:name/secret-scanning/allowed/:fp     admins
//   PUT    /api/repos/:owner/:name/secret-scanning                 admins
//
// A push that adds a credential is refused with a link to allow it by
// fingerprint (src/git/pushsecrets.ts). Allowing is a writer's call, as
// pushing is, and says why; turning scanning off is an admin's. Each is
// in the organisation's audit log for an organisation's repository, and
// in the request log for a user's.

import {
  MAX_ALLOWED_SECRETS,
  type AllowedSecret,
} from "../artifacts/repo-object";
import type { RepoRecord } from "../catalog/model";
import { allowUrl } from "../git/pushsecrets";
import { scanEdits, type BlobReader, type FileEdit } from "../git/secretscan";
import { DETECTORS, type SecretFinding } from "../git/secrets";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { recordRepoAudit } from "./audit";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

// Refuses a commit ore is about to make for a caller (a browser edit, an
// upload, applied suggestions) when its files add a secret no writer
// allowed, as a push would be refused. A scan that fails lets it through
// and logs secret_scanning.failed.
export async function refuseSecrets(
  context: ApiContext,
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName">,
  reader: Pick<BlobReader, "readBlob">,
  edits: readonly FileEdit[],
): Promise<void> {
  const store = object(context, repo.artifactsName);
  let blocking: readonly SecretFinding[];
  try {
    const settings = await store.secretScanningSettings();
    if (settings.off !== null) return;
    // Allowed findings are left out of the scan, so they never use up its
    // bound on findings.
    blocking = (
      await scanEdits(
        reader,
        edits,
        new Set(settings.allowed.map((entry) => entry.fingerprint)),
      )
    ).findings;
  } catch (error) {
    context.logger.error("secret_scanning.failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const first = blocking[0];
  if (first === undefined) return;
  context.logger.warn("secret_scanning.commit_refused", {
    owner: repo.owner,
    repo: repo.name,
    findings: blocking.map((finding) => ({
      kind: finding.kind,
      path: finding.path,
      line: finding.line,
      fingerprint: finding.fingerprint,
    })),
  });
  const more = blocking.length > 1 ? ` and ${blocking.length - 1} more` : "";
  throw new HttpError(
    "unprocessable",
    `secret found: ${first.label} in ${first.path}:${first.line}${more}; remove it, or allow it at ${allowUrl(context.url.origin, repo, first.fingerprint)} and try again`,
  );
}

const FINGERPRINT = /^[0-9a-f]{20}$/;
const MAX_REASON = 500;
const KINDS = new Set(DETECTORS.map((detector) => detector.kind));
const MAX_PATH = 1024;

function object(context: ApiContext, artifactsName: string) {
  return context.env.REPO_OBJECT.getByName(artifactsName);
}

export const getSecretScanning: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "write", false, true);
  const settings = await object(
    context,
    repo.artifactsName,
  ).secretScanningSettings();
  return json({
    enabled: settings.off === null,
    ...(settings.off === null
      ? {}
      : { disabledBy: settings.off.by, disabledAt: settings.off.at }),
    allowed: settings.allowed,
    // What the caller may change: admins turn it off and revoke.
    admin: role === "admin",
    detectors: DETECTORS.map(({ kind, label }) => ({ kind, label })),
  });
};

export const allowSecret: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const body = await readJson<{
    fingerprint?: unknown;
    reason?: unknown;
    kind?: unknown;
    path?: unknown;
  }>(context.request);
  if (
    typeof body.fingerprint !== "string" ||
    !FINGERPRINT.test(body.fingerprint)
  )
    throw new HttpError(
      "unprocessable",
      "fingerprint must be the 20 hex digits the push printed",
    );
  if (
    typeof body.reason !== "string" ||
    body.reason.trim() === "" ||
    body.reason.length > MAX_REASON
  )
    throw new HttpError(
      "unprocessable",
      `reason must say why it is not a secret, in at most ${MAX_REASON} characters`,
    );
  const kind =
    typeof body.kind === "string" && KINDS.has(body.kind) ? body.kind : "";
  const path =
    typeof body.path === "string" && body.path.length <= MAX_PATH
      ? body.path
      : "";
  const by = principal?.user.login ?? "";
  const entry: AllowedSecret = {
    fingerprint: body.fingerprint,
    kind,
    path,
    by,
    at: new Date().toISOString(),
    reason: body.reason.trim(),
  };
  const stored = await object(context, repo.artifactsName).allowSecret(entry);
  if (stored === null)
    throw new HttpError(
      "unprocessable",
      `at most ${MAX_ALLOWED_SECRETS} findings may be allowed; revoke some first`,
    );
  // Allowed already: the allowance stands as it was, and nothing changed.
  if (!stored.created) return json(stored.entry);
  context.logger.info("secret_scanning.allowed", {
    owner: repo.owner,
    repo: repo.name,
    by,
    fingerprint: entry.fingerprint,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    by,
    "repo.secret_allowed",
    repo.name,
    `${entry.fingerprint}: ${entry.reason}`,
  );
  return json(entry, 201);
};

export const revokeSecret: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const fingerprint = param(context, "fingerprint");
  if (!FINGERPRINT.test(fingerprint))
    throw new HttpError("not_found", "no such allowed finding");
  if (!(await object(context, repo.artifactsName).revokeSecret(fingerprint)))
    throw new HttpError("not_found", "no such allowed finding");
  const by = principal?.user.login ?? "";
  context.logger.info("secret_scanning.revoked", {
    owner: repo.owner,
    repo: repo.name,
    by,
    fingerprint,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    by,
    "repo.secret_revoked",
    repo.name,
    fingerprint,
  );
  return noContent();
};

export const setSecretScanning: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const { enabled } = await readJson<{ enabled?: unknown }>(context.request);
  if (typeof enabled !== "boolean")
    throw new HttpError("unprocessable", "enabled must be true or false");
  const by = principal?.user.login ?? "";
  const store = object(context, repo.artifactsName);
  const current = (await store.secretScanningSettings()).off === null;
  if (current !== enabled) {
    await store.setSecretScanning(
      enabled ? null : { by, at: new Date().toISOString() },
    );
    context.logger.info(
      enabled ? "secret_scanning.enabled" : "secret_scanning.disabled",
      { owner: repo.owner, repo: repo.name, by },
    );
    await recordRepoAudit(
      context,
      repo.owner,
      by,
      enabled
        ? "repo.secret_scanning_enabled"
        : "repo.secret_scanning_disabled",
      repo.name,
    );
  }
  return json({ enabled });
};
