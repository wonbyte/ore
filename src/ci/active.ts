// The per-owner count of CI runs queued or running in ore-ci's shared
// pool (MAX_ACTIVE_CI_RUNS_PER_OWNER): every run ore starts, a pipeline's
// or a mirror's, asks ownerBusy first and is recorded with recordActive
// once started, so that no kind of run gets around the cap.

import type { Catalog } from "../catalog/catalog";
import { MAX_ACTIVE_CI_RUNS_PER_OWNER } from "../catalog/model";
import type { RequestLogger } from "../log";
import { CiClient } from "./client";
import { MAX_STATUS_IDS } from "./contract";

// Whether `owner`'s repositories already have MAX_ACTIVE_CI_RUNS_PER_OWNER
// runs queued or running, so that one tenant cannot hold ore-ci's whole
// pool. The list is checked against ore-ci only once it is full; runs
// found finished leave it. A failure to read it lets the run start.
export async function ownerBusy(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  owner: string,
): Promise<boolean> {
  try {
    const now = Date.now();
    const active = await catalog.getCiActive(owner, now);
    if (active.length < MAX_ACTIVE_CI_RUNS_PER_OWNER) return false;
    const statuses = await new CiClient(env.CI).statuses(
      active.slice(-MAX_STATUS_IDS).map((entry) => entry.id),
    );
    const done = active
      .filter((entry) => {
        const status = statuses.get(entry.id)?.status;
        return status !== "queued" && status !== "running";
      })
      .map((entry) => entry.id);
    if (done.length > 0) await catalog.updateCiActive(owner, now, { done });
    return active.length - done.length >= MAX_ACTIVE_CI_RUNS_PER_OWNER;
  } catch (error) {
    logger.error("ci.active_failed", {
      owner,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// Counts a run ore-ci has just created against its owner. A failure is
// logged: the run goes ahead, uncounted.
export async function recordActive(
  catalog: Catalog,
  logger: RequestLogger,
  owner: string,
  id: string,
): Promise<void> {
  await catalog
    .updateCiActive(owner, Date.now(), { added: { id, at: Date.now() } })
    .catch((error: unknown) =>
      logger.error("ci.active_failed", {
        owner,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
}

// Why a run of `owner`'s may not start now, for its record.
export function ownerBusyError(owner: string): string {
  return `${owner}'s repositories already have ${MAX_ACTIVE_CI_RUNS_PER_OWNER} CI runs queued or running: start this one again once some finish`;
}
