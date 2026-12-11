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
import type { CiQueuedStart, CiRunRecord, RepoRecord } from "../catalog/model";
import type { PushEvent } from "../events/push";
import { ZERO_OID } from "../git/refs";
import type { RequestLogger } from "../log";
import { adminStandingProblem } from "../auth/principal";
import { admit, readyQueued, settle, type Slot } from "./active";
import { CiClient } from "./client";
import type { CiStepSpec } from "./contract";
import { mirrorCommand, type MirrorDelete } from "./mirror-command";
import { drainCiQueue } from "./queue";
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
  await launchMirror(env, catalog, logger, repo, {
    kind: "mirror",
    sha,
    ref,
    by: latest.by,
    requestId: latest.requestId,
    deleted: [...deleted.values()],
  });
}

// Starts a mirror run from its user's CI queue, holding the place a drain
// claimed (src/ci/queue.ts). The mirror is read again: one removed or
// changed while it waited copies with the settings it has now, or not
// at all.
export async function startQueuedMirror(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  job: Extract<CiQueuedStart, { kind: "mirror" }>,
  slot: Slot,
): Promise<void> {
  try {
    await launchMirror(env, catalog, logger, repo, job, slot);
  } finally {
    // Settled already when ore-ci was asked; otherwise the place goes.
    await settle(catalog, logger, slot);
  }
}

async function launchMirror(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  job: Extract<CiQueuedStart, { kind: "mirror" }>,
  queued?: Slot,
): Promise<void> {
  const { sha, ref } = job;
  const base = {
    at: new Date().toISOString(),
    by: job.by,
    ref,
    sha,
    trigger: "mirror" as const,
  };
  // From the queue, its record replaces the queued one.
  const save = (record: CiRunRecord) =>
    queued !== undefined
      ? catalog.replaceQueuedCiRun(repo, queued.token, record)
      : catalog.recordCiRun(repo, record).then(() => undefined);
  const refuse = async (error: string): Promise<void> => {
    const record: CiRunRecord = {
      ...base,
      id: null,
      error: `mirror: ${error}`,
    };
    await save(record);
  };
  const mirror = await catalog.getMirror(repo);
  if (mirror === null) {
    if (queued !== undefined) await refuse("removed while the run waited");
    return;
  }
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
      run: mirrorCommand(mirror.url, mirror.tokenSecret, job.deleted),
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
  let slot: Slot | null = queued ?? null;
  if (queued === undefined) {
    const admission = await admit(env, catalog, logger, repo, job);
    if (admission.kind === "full") return refuse(admission.error);
    if (admission.kind === "queued") {
      await save({ ...base, id: null, queued: admission.id });
      await readyQueued(catalog, logger, admission.user, admission.id);
      logger.info("ci.mirror_queued", {
        owner: repo.owner,
        repo: repo.name,
        queued: admission.id,
      });
      await drainCiQueue(env, catalog, logger, admission.user);
      return;
    }
    if (admission.kind === "slot") slot = admission.slot;
  }
  // One given up from a start of its own lets the queue go on.
  const settled = async (created?: string) => {
    if (
      (await settle(catalog, logger, slot, created)) &&
      queued === undefined &&
      slot !== null
    )
      await drainCiQueue(env, catalog, logger, slot.user);
  };
  try {
    const started = await new CiClient(env.CI).start({
      artifactsName: repo.artifactsName,
      owner: repo.owner,
      name: repo.name,
      sha,
      ref,
      by: job.by,
      steps,
      ...(secrets.sealed !== undefined ? { secrets: secrets.sealed } : {}),
      // Request ids can come from clients; keep the key within ore-ci's
      // format.
      key: `mirror:${job.requestId}`
        .replace(/[^A-Za-z0-9._:-]/g, "-")
        .slice(0, 100),
    });
    await settled(started.created ? started.id : undefined);
    // Sealed: a rerun would replay the token as it was (src/api/ci.ts).
    await save({
      ...base,
      id: started.id,
      ...(secrets.sealed !== undefined ? { sealed: true as const } : {}),
    });
    logger.info("ci.mirror_started", {
      owner: repo.owner,
      repo: repo.name,
      run: started.id,
      deleted: job.deleted.length,
    });
  } catch (error) {
    await settled();
    logger.error("ci.mirror_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
    await refuse("CI could not be reached");
  }
}
