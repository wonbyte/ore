// Dependency alerts (docs/how-it-works.md, "Dependency alerts"):
//
//   GET  /api/repos/:owner/:name/dependency-alerts           writers
//   POST /api/repos/:owner/:name/dependency-alerts/scan      writers
//   POST /api/repos/:owner/:name/dependency-alerts/dismiss   writers
//   POST /api/repos/:owner/:name/dependency-alerts/reopen    writers
//
// The scan itself is src/security/dependencies.ts. Alerts are for those
// who can push, as secret scanning's are: an advisory against a public
// repository's lockfile is public anyway, but a private one's says which
// versions it runs. Dismissing says why, and is in the organisation's
// audit log for an organisation's repository.

import {
  dependencyAlertKey,
  type DependencyDismissal,
  type DependencyScan,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { LOCKFILE_PATH, scanDependencies } from "../security/dependencies";
import { recordRepoAudit } from "./audit";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";

const REASONS: readonly DependencyDismissal["reason"][] = [
  "not_used",
  "tolerable",
  "no_fix",
  "inaccurate",
];
const MAX_COMMENT = 280;
const MAX_KEY = 400;
// A scan asked for this soon after the last one answers with that one.
const SCAN_COOLDOWN_MS = 60_000;

async function view(
  context: ApiContext,
  repo: Parameters<ApiContext["catalog"]["getDependencyScan"]>[0],
  scan: DependencyScan | null,
) {
  const dismissals = await context.catalog.getDependencyDismissals(repo);
  return {
    path: LOCKFILE_PATH,
    scan:
      scan === null
        ? null
        : {
            scannedAt: scan.scannedAt,
            sha: scan.sha,
            found: scan.digest !== null,
            packages: scan.packages,
            omitted: scan.omitted ?? 0,
            ...(scan.error !== undefined ? { error: scan.error } : {}),
          },
    alerts: (scan?.alerts ?? []).map((alert) => {
      const key = dependencyAlertKey(alert);
      const dismissed = dismissals[key];
      return {
        key,
        ...alert,
        ...(dismissed !== undefined ? { dismissed } : {}),
      };
    }),
  };
}

export const getDependencyAlerts: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "write", false, true);
  return json(
    await view(context, repo, await context.catalog.getDependencyScan(repo)),
  );
};

export const scanDependencyAlerts: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "write");
  const last = await context.catalog.getDependencyScan(repo);
  const scan =
    last !== null &&
    last.error === undefined &&
    Date.now() - Date.parse(last.scannedAt) < SCAN_COOLDOWN_MS
      ? last
      : await scanDependencies(
          context.env,
          context.catalog,
          repo,
          context.logger,
        );
  return json(await view(context, repo, scan));
};

async function alertKeyOf(
  context: ApiContext,
  repo: Parameters<ApiContext["catalog"]["getDependencyScan"]>[0],
  value: unknown,
): Promise<{ key: string; live: Set<string> }> {
  if (typeof value !== "string" || value === "" || value.length > MAX_KEY)
    throw new HttpError("unprocessable", "alert must name an alert's key");
  const scan = await context.catalog.getDependencyScan(repo);
  const live = new Set((scan?.alerts ?? []).map(dependencyAlertKey));
  return { key: value, live };
}

export const dismissDependencyAlert: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const body = await readJson<{
    alert?: unknown;
    reason?: unknown;
    comment?: unknown;
  }>(context.request);
  const { key, live } = await alertKeyOf(context, repo, body.alert);
  if (!live.has(key))
    throw new HttpError("not_found", "no such alert in the last scan");
  const reason = REASONS.find((each) => each === body.reason);
  if (reason === undefined)
    throw new HttpError(
      "unprocessable",
      `reason must be one of ${REASONS.join(", ")}`,
    );
  if (
    body.comment !== undefined &&
    (typeof body.comment !== "string" || body.comment.length > MAX_COMMENT)
  )
    throw new HttpError(
      "unprocessable",
      `comment must be at most ${MAX_COMMENT} characters`,
    );
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  const by = principal?.user.login ?? "";
  await context.catalog.setDependencyDismissal(
    repo,
    key,
    {
      by,
      at: new Date().toISOString(),
      reason,
      ...(comment !== "" ? { comment } : {}),
    },
    live,
  );
  context.logger.info("dependencies.alert_dismissed", {
    owner: repo.owner,
    repo: repo.name,
    alert: key,
    reason,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    by,
    "repo.dependency_alert_dismissed",
    repo.name,
    key,
  );
  return json(
    await view(context, repo, await context.catalog.getDependencyScan(repo)),
  );
};

// Reopening one that is not dismissed (or is gone) is what was asked.
export const reopenDependencyAlert: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const body = await readJson<{ alert?: unknown }>(context.request);
  const { key, live } = await alertKeyOf(context, repo, body.alert);
  const dismissed = Object.hasOwn(
    await context.catalog.getDependencyDismissals(repo),
    key,
  );
  if (dismissed) {
    const by = principal?.user.login ?? "";
    await context.catalog.setDependencyDismissal(repo, key, null, live);
    context.logger.info("dependencies.alert_reopened", {
      owner: repo.owner,
      repo: repo.name,
      alert: key,
    });
    await recordRepoAudit(
      context,
      repo.owner,
      by,
      "repo.dependency_alert_reopened",
      repo.name,
      key,
    );
  }
  return json(
    await view(context, repo, await context.catalog.getDependencyScan(repo)),
  );
};
