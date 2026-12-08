// The daily backup maintenance: snapshots past their keep are deleted, and
// a restore drill proves the rest can be restored.
//
// A backup no one has restored is a hope. Each day the drill restores a
// few snapshots, the newest and DRILL_SAMPLES - 1 others at random, into
// scratch copies (a fork, as a real restore is), and checks each copy
// against its snapshot: the same refs at the same commits, the commit HEAD
// names readable, and its root tree readable. The copies are deleted
// after. The report is kept in the catalog for the status page
// (src/status.ts) and the admin page, and a failure is logged as an error.
//
// The catalog has its own backups and drill: stratadb ships every change
// to R2 and restores any shard to any point of the last 30 days (its
// runbook's "Backup and restore"), so the drill here covers git data.

import { artifactsErrorCode, errorMessage } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import type { DrillCheck, DrillReport } from "../catalog/model";
import { listRefs, type UpstreamDeps, type UpstreamRef } from "../git/upstream";
import type { RequestLogger } from "../log";
import {
  BACKUP_DAYS,
  drillCopyName,
  forkWhenFree,
  listSnapshots,
  pruneSnapshots,
  waitForFork,
  type Snapshot,
} from "./git";

// Snapshots restored each day.
export const DRILL_SAMPLES = 3;
// How long one restore may take before it counts as failed.
export const DRILL_FORK_WAIT_MS = 60_000;
// When the maintenance runs: daily at 03:17 UTC from the minute cron, and
// at minute 17 of any later hour while the last report is over a day old
// (a run that was missed or failed is caught up within the hour).
export const MAINTENANCE_HOUR_UTC = 3;
export const MAINTENANCE_MINUTE_UTC = 17;
const DAY_MS = 24 * 60 * 60 * 1000;
// A drill copy younger than this may be a running drill's.
const DRILL_COPY_STALE_MS = 60 * 60 * 1000;

// Whether this minute may run the maintenance: the cron reads the last
// report only then.
export function isMaintenanceMinute(now: Date): boolean {
  return now.getUTCMinutes() === MAINTENANCE_MINUTE_UTC;
}

export function maintenanceDue(now: Date, last: DrillReport | null): boolean {
  if (!isMaintenanceMinute(now)) return false;
  if (now.getUTCHours() === MAINTENANCE_HOUR_UTC) return true;
  return last === null || now.getTime() - Date.parse(last.at) > DAY_MS;
}

// The snapshots a drill restores: the newest, and others at random.
export function drillSample(
  snapshots: readonly Snapshot[],
  count = DRILL_SAMPLES,
  random: () => number = Math.random,
): Snapshot[] {
  const [newest, ...rest] = snapshots;
  if (newest === undefined) return [];
  const pool = [...rest];
  const picked = [newest];
  while (picked.length < count && pool.length > 0) {
    const index = Math.floor(random() * pool.length);
    picked.push(...pool.splice(index, 1));
  }
  return picked;
}

// The refs of a repository's storage, read with a short-lived read token.
async function refsOf(
  artifacts: Artifacts,
  name: string,
  deps: UpstreamDeps,
): Promise<UpstreamRef[]> {
  using handle = await artifacts.get(name);
  const [info, token] = await Promise.all([
    handle.info(),
    handle.createToken("read", 600),
  ]);
  try {
    return await listRefs(
      { artifactsName: name, artifactsRemote: info.remote },
      token.plaintext,
      ["HEAD", "refs/"],
      deps,
    );
  } finally {
    await handle.revokeToken(token.id).catch(() => undefined);
  }
}

function sameRefs(a: readonly UpstreamRef[], b: readonly UpstreamRef[]) {
  const line = (ref: UpstreamRef) =>
    `${ref.name} ${ref.oid} ${ref.symrefTarget ?? ""} ${ref.peeled ?? ""}`;
  const left = a.map(line).sort();
  const right = b.map(line).sort();
  return (
    left.length === right.length && left.every((text, i) => text === right[i])
  );
}

// Restores one snapshot into a scratch copy and checks it. Never throws.
export async function drillOne(
  snapshot: string,
  deps: UpstreamDeps,
  waitMs = DRILL_FORK_WAIT_MS,
): Promise<DrillCheck> {
  const artifacts = deps.env.ARTIFACTS;
  const started = Date.now();
  const copy = drillCopyName();
  const failed = (problem: string, refs = 0): DrillCheck => ({
    snapshot,
    ok: false,
    refs,
    ms: Date.now() - started,
    problem,
  });
  try {
    // A snapshot taken moments ago may still be copying.
    if (!(await waitForFork(artifacts, snapshot, waitMs)))
      return failed(
        `the snapshot was still being taken after ${waitMs / 1000} s`,
      );
    try {
      using source = await artifacts.get(snapshot);
      await forkWhenFree(source, copy, {
        readOnly: true,
        defaultBranchOnly: false,
      });
    } catch (error) {
      return failed(
        `restore did not start: ${artifactsErrorCode(error) ?? errorMessage(error)}`,
      );
    }
    if (!(await waitForFork(artifacts, copy, waitMs)))
      return failed(`restore did not finish in ${waitMs / 1000} s`);
    const [expected, restored] = await Promise.all([
      refsOf(artifacts, snapshot, deps),
      refsOf(artifacts, copy, deps),
    ]);
    if (!sameRefs(expected, restored))
      return failed(
        `restored refs differ (${restored.length} of ${expected.length})`,
        restored.length,
      );
    const head = restored.find((ref) => ref.name === "HEAD");
    if (head !== undefined) {
      using handle = await artifacts.get(copy);
      const commit = await handle.readCommit(head.oid);
      if (commit === null)
        return failed("HEAD's commit is unreadable", restored.length);
      if ((await handle.readTree(commit.treeHash)) === null)
        return failed("HEAD's root tree is unreadable", restored.length);
    }
    return {
      snapshot,
      ok: true,
      refs: restored.length,
      ms: Date.now() - started,
    };
  } catch (error) {
    return failed(`check failed: ${errorMessage(error)}`);
  } finally {
    await artifacts.delete(copy).catch((error: unknown) =>
      deps.logger.warn("backup.drill_cleanup_failed", {
        copy,
        message: errorMessage(error),
      }),
    );
  }
}

// The whole maintenance: prune, drill, record. Answers the report (also
// written to the catalog when it can be). With `repo` ("<owner>/<name>")
// only that repository's snapshots are drilled, nothing is pruned and the
// report is not kept: a check an administrator asks for, not the day's.
export async function runBackupMaintenance(
  deps: UpstreamDeps,
  catalog: Catalog,
  now = new Date(),
  options: { readonly repo?: string } = {},
): Promise<DrillReport> {
  const started = Date.now();
  const artifacts = deps.env.ARTIFACTS;
  const logger: RequestLogger = deps.logger;
  const daily = options.repo === undefined;
  const { snapshots, drillCopies } = await listSnapshots(artifacts);
  let pruned = 0;
  if (daily) {
    // Copies a drill could not delete (an isolate killed mid-check); a
    // young one may be a drill running now.
    for (const copy of drillCopies)
      if (now.getTime() - Date.parse(copy.createdAt) > DRILL_COPY_STALE_MS)
        await artifacts.delete(copy.name).catch(() => undefined);
    pruned = await pruneSnapshots(artifacts, snapshots, logger, now);
  }
  const kept = snapshots.filter(
    (snapshot) =>
      Date.parse(snapshot.takenAt) >= now.getTime() - BACKUP_DAYS * DAY_MS &&
      (daily || snapshot.of?.repo === options.repo),
  );
  const checked: DrillCheck[] = [];
  for (const snapshot of drillSample(kept))
    checked.push(await drillOne(snapshot.name, deps));
  const report: DrillReport = {
    at: now.toISOString(),
    ok: checked.every((check) => check.ok),
    snapshots: kept.length,
    pruned,
    checked,
    ms: Date.now() - started,
  };
  if (report.ok)
    logger.info("backup.drill_passed", {
      snapshots: report.snapshots,
      checked: checked.length,
      pruned,
    });
  else
    logger.error("backup.drill_failed", {
      failures: checked
        .filter((check) => !check.ok)
        .map((check) => `${check.snapshot}: ${check.problem ?? ""}`),
    });
  if (!daily) return report;
  try {
    await catalog.putDrillReport(report);
  } catch (error) {
    logger.error("backup.drill_report_unsaved", {
      message: errorMessage(error),
    });
  }
  return report;
}
