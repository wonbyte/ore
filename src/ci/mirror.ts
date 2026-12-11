// Mirroring: after each accepted push, ore copies the repository's
// branches and tags to another git remote (GitHub during the move to ore).
// A repository admin sets the remote's HTTPS URL and the name of a
// repository secret that holds a token allowed to push there.
//
// The copy is a run in ore-ci with one step whose command ore writes: it
// clones the repository from Artifacts with a one-hour read-only token,
// pushes every branch and tag to the mirror, never forced, and deletes
// there the refs the pushes deleted, only while they are where ore had
// them. A branch or tag that differs on the mirror (commits made there,
// as when the mirror is also pull-mirrored, pullmirror.ts) is left as it
// is and named in the run's log, and the run fails. No code from the repository runs, so the token
// may go to mirror runs for any branch, unlike CI secrets (secrets.ts).
// Refs that exist only on the mirror (a bot's branches there) are never
// touched. Each push gets its own run, keyed by the push's request id.

import type { Catalog } from "../catalog/catalog";
import type { CiRunRecord, RepoRecord } from "../catalog/model";
import type { PushEvent } from "../events/push";
import { ZERO_OID } from "../git/refs";
import type { RequestLogger } from "../log";
import { adminStandingProblem } from "../auth/principal";
import { ownerBusy, ownerBusyError, recordActive } from "./active";
import { CiClient } from "./client";
import type { CiStepSpec } from "./contract";
import { mirrorCommand, type MirrorDelete } from "./mirror-command";
import { sealSecrets } from "./secrets";

export { mirrorCommand, mirrorUrlProblem } from "./mirror-command";

function newestFirst(a: PushEvent, b: PushEvent): number {
  return a.at < b.at ? 1 : a.at > b.at ? -1 : 0;
}

// Starts the mirror run for a batch of pushes to one repository, when a
// mirror is set. Failures are logged and recorded, never thrown: the
// pushes are already recorded (see startRunsForPushes).
export async function startMirror(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  events: readonly PushEvent[],
): Promise<void> {
  const mirror = await catalog.getMirror(repo);
  if (mirror === null || events.length === 0) return;

  const mirrored = (event: PushEvent) =>
    event.ref.startsWith("refs/heads/") || event.ref.startsWith("refs/tags/");
  const sorted = [...events].sort(newestFirst);
  // Each deleted ref once, with where it was on ore just before its
  // newest delete: the mirror deletes it only while it is still there.
  const deleted = new Map<string, MirrorDelete>();
  for (const event of sorted)
    if (event.kind === "delete" && mirrored(event) && !deleted.has(event.ref))
      deleted.set(event.ref, { ref: event.ref, before: event.before });
  // The run needs a commit to start from (the runner checks one out): the
  // newest pushed commit, or the default branch's tip for deletes only.
  const latest = sorted[0];
  const newest = sorted.find((event) => event.after !== ZERO_OID);
  let sha = newest?.after;
  let ref = newest?.ref;
  if (sha === undefined || ref === undefined) {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    sha = (await artifacts.log({ ref: repo.defaultBranch, limit: 1 }))[0]?.hash;
    ref = `refs/heads/${repo.defaultBranch}`;
  }
  if (sha === undefined || latest === undefined) return;

  const base = {
    at: new Date().toISOString(),
    by: latest.by,
    ref,
    sha,
    trigger: "mirror" as const,
  };
  const refuse = async (error: string): Promise<void> => {
    const record: CiRunRecord = {
      ...base,
      id: null,
      error: `mirror: ${error}`,
    };
    await catalog.recordCiRun(repo, record);
  };
  // It copies the repository with its setter's authority: once they could
  // not set it again (removed, suspended, or a revoke-all since), it stops
  // until a current admin sets it again.
  const problem = await adminStandingProblem(
    catalog,
    repo,
    mirror.updatedBy,
    mirror.lineageAt ?? mirror.updatedAt,
  );
  if (problem !== null) return refuse(`${problem}; an admin sets it again`);
  const steps: CiStepSpec[] = [
    {
      name: "mirror",
      run: mirrorCommand(mirror.url, mirror.tokenSecret, [...deleted.values()]),
      timeoutMinutes: 15,
      secrets: [mirror.tokenSecret],
      sourceControl: true,
    },
  ];
  const secrets = await sealSecrets(
    catalog,
    env.CI_SECRETS_KEY,
    repo,
    [mirror.tokenSecret],
    ref,
    sha,
  );
  if (!secrets.ok) return refuse(secrets.error);
  if (await ownerBusy(env, catalog, logger, repo.owner))
    return refuse(ownerBusyError(repo.owner));
  try {
    const started = await new CiClient(env.CI).start({
      artifactsName: repo.artifactsName,
      owner: repo.owner,
      name: repo.name,
      sha,
      ref,
      by: latest.by,
      steps,
      ...(secrets.sealed !== undefined ? { secrets: secrets.sealed } : {}),
      // Request ids can come from clients; keep the key within ore-ci's
      // format.
      key: `mirror:${latest.requestId}`
        .replace(/[^A-Za-z0-9._:-]/g, "-")
        .slice(0, 100),
    });
    if (started.created)
      await recordActive(catalog, logger, repo.owner, started.id);
    // Sealed: a rerun would replay the token as it was (src/api/ci.ts).
    await catalog.recordCiRun(repo, {
      ...base,
      id: started.id,
      ...(secrets.sealed !== undefined ? { sealed: true as const } : {}),
    });
    logger.info("ci.mirror_started", {
      owner: repo.owner,
      repo: repo.name,
      run: started.id,
      deleted: deleted.size,
    });
  } catch (error) {
    logger.error("ci.mirror_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
    await refuse("CI could not be reached");
  }
}
