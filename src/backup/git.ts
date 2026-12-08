// Snapshots of repositories' git data, kept as read-only Artifacts forks
// beside the repositories themselves.
//
// Artifacts keeps a repository's objects durably, but nothing in it keeps
// an earlier state: a repository deleted by mistake, history rewritten
// past a rule, or a bug in ore that writes a wrong ref would be final. So
// ore forks each repository, every ref, read-only:
//
//   bk--<artifacts name>--<YYYYMMDD>              after the day's first push
//   bk--<artifacts name>--del-<YYYYMMDDHHMMSS>    just before it is deleted
//
// No repository's storage can have such a name: a repository's is
// "<owner>--<name>", neither part holding "--" or starting with "-", so
// it has exactly one run of two or more hyphens, and these have three.
//
// Snapshots are kept BACKUP_DAYS days (pruneSnapshots, from the daily
// maintenance in src/backup/drill.ts), deleted repositories' included, and
// one can be restored as a new repository (POST /api/admin/backups/restore,
// src/api/backups.ts). A snapshot taken after a push holds that push: a
// day's later pushes reach a snapshot the next day a push comes, and a
// repository's last state always does before it is deleted.

import { artifactsErrorCode, errorMessage } from "../artifacts/errors";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";

// How long a snapshot is kept, deleted repositories' too.
export const BACKUP_DAYS = 14;
// How long deleting a repository waits for its last snapshot to finish.
export const DELETE_SNAPSHOT_WAIT_MS = 20_000;

const PREFIX = "bk--";
const DAILY = /^bk--(.+)--(\d{8})$/;
const DELETED = /^bk--(.+)--del-(\d{14})$/;
const DRILL = /^bk--drill--[0-9a-f]{16}$/;

export interface Snapshot {
  // The snapshot's own Artifacts name.
  readonly name: string;
  // The Artifacts name of the repository it copies.
  readonly source: string;
  readonly kind: "daily" | "deleted";
  // When it was taken: the day for a daily one (midnight UTC), the second
  // for one taken before a delete.
  readonly takenAt: string;
}

function stamp(date: Date, digits: 8 | 14): string {
  return date.toISOString().replace(/[-:T]/g, "").slice(0, digits);
}

export function dailySnapshotName(artifactsName: string, now: Date): string {
  return `${PREFIX}${artifactsName}--${stamp(now, 8)}`;
}

export function deletedSnapshotName(artifactsName: string, now: Date): string {
  return `${PREFIX}${artifactsName}--del-${stamp(now, 14)}`;
}

// What a name says, or null when it names no snapshot.
export function parseSnapshot(name: string): Snapshot | null {
  const deleted = DELETED.exec(name);
  if (deleted !== null) {
    const [, source = "", at = ""] = deleted;
    const takenAt = `${at.slice(0, 4)}-${at.slice(4, 6)}-${at.slice(6, 8)}T${at.slice(8, 10)}:${at.slice(10, 12)}:${at.slice(12, 14)}Z`;
    return Number.isNaN(Date.parse(takenAt))
      ? null
      : { name, source, kind: "deleted", takenAt };
  }
  const daily = DAILY.exec(name);
  if (daily === null) return null;
  const [, source = "", day = ""] = daily;
  const takenAt = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00Z`;
  return Number.isNaN(Date.parse(takenAt))
    ? null
    : { name, source, kind: "daily", takenAt };
}

// A name for a restore drill's scratch copy of a snapshot.
export function drillCopyName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `${PREFIX}drill--${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// Whether a name is a drill's scratch copy (one a failed drill may have
// left behind).
export function isDrillCopy(name: string): boolean {
  return DRILL.test(name);
}

// Starts a read-only fork of every ref of `source` under `target`. Answers
// "started" or "exists" (a snapshot of that name was taken already), and
// throws for anything else.
async function fork(
  artifacts: Artifacts,
  source: string,
  target: string,
): Promise<"started" | "exists" | "source-busy"> {
  let handle: ArtifactsRepo;
  try {
    handle = await artifacts.get(source);
  } catch (error) {
    // The source is still being created, imported or forked itself: it
    // holds nothing of its own yet.
    const code = artifactsErrorCode(error);
    if (
      code === "CREATE_IN_PROGRESS" ||
      code === "IMPORT_IN_PROGRESS" ||
      code === "FORK_IN_PROGRESS"
    )
      return "source-busy";
    throw error;
  }
  try {
    await handle.fork(target, {
      readOnly: true,
      defaultBranchOnly: false,
      description: `ore snapshot of ${source}`,
    });
    return "started";
  } catch (error) {
    if (artifactsErrorCode(error) === "ALREADY_EXISTS") return "exists";
    throw error;
  } finally {
    handle[Symbol.dispose]();
  }
}

// After a repository's pushes: its snapshot for today, unless it has one.
// Never throws: a missed snapshot is logged, and the next push tries again.
export async function snapshotAfterPush(
  artifacts: Artifacts,
  artifactsName: string,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const target = dailySnapshotName(artifactsName, now);
  try {
    // Most pushes come after the day's snapshot: a cheap read says so.
    try {
      using existing = await artifacts.get(target);
      void existing;
      return;
    } catch (error) {
      const code = artifactsErrorCode(error);
      if (code === "FORK_IN_PROGRESS") return;
      if (code !== "NOT_FOUND") throw error;
    }
    const outcome = await fork(artifacts, artifactsName, target);
    if (outcome === "source-busy") return;
    if (outcome === "started")
      logger.info("backup.snapshot_started", {
        artifactsName,
        snapshot: target,
      });
  } catch (error) {
    logger.error("backup.snapshot_failed", {
      artifactsName,
      snapshot: target,
      code: artifactsErrorCode(error),
      message: errorMessage(error),
    });
  }
}

// Whether a fork has finished: false while Artifacts still copies it.
async function forkDone(artifacts: Artifacts, name: string): Promise<boolean> {
  try {
    using handle = await artifacts.get(name);
    void handle;
    return true;
  } catch (error) {
    if (artifactsErrorCode(error) === "FORK_IN_PROGRESS") return false;
    throw error;
  }
}

// Waits until a fork has finished, polling; false if it is still running
// after `waitMs`.
export async function waitForFork(
  artifacts: Artifacts,
  name: string,
  waitMs: number,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  let pause = 100;
  for (;;) {
    if (await forkDone(artifacts, name)) return true;
    if (Date.now() + pause > deadline) return false;
    await sleep(pause);
    pause = Math.min(pause * 2, 2_000);
  }
}

// Before a repository's storage is deleted: a snapshot of its last state
// under `target` (deletedSnapshotName, kept in the tombstone), finished. A
// delete tried again finds the snapshot from the first attempt and waits
// for it.
//
// Throws an HttpError, and the delete stops, when the snapshot cannot be
// taken or is not finished in time: deleting would lose the data the
// snapshot is there to keep. A name Artifacts refuses (too long) cannot be
// snapshotted at all; that is logged and the delete goes on.
export async function snapshotBeforeDelete(
  artifacts: Artifacts,
  artifactsName: string,
  logger: RequestLogger,
  target: string,
  waitMs = DELETE_SNAPSHOT_WAIT_MS,
): Promise<string | null> {
  try {
    const outcome = await fork(artifacts, artifactsName, target);
    if (outcome === "source-busy") return null;
    if (outcome === "started")
      logger.info("backup.snapshot_started", {
        artifactsName,
        snapshot: target,
      });
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code === "NOT_FOUND") {
      // The storage is gone: a retried delete after it went, whose
      // snapshot is kept already (or a repository whose storage was lost).
      return (await forkDone(artifacts, target).catch(() => false))
        ? target
        : null;
    }
    // Its fork is still running from a first attempt.
    if (code === "FORK_IN_PROGRESS") {
      if (await waitForFork(artifacts, target, waitMs)) return target;
      throw new HttpError(
        "upstream_error",
        "still keeping a copy of the repository before deleting it; try again in a moment",
      );
    }
    if (code === "INVALID_REPO_NAME") {
      logger.error("backup.snapshot_impossible", {
        artifactsName,
        snapshot: target,
      });
      return null;
    }
    logger.error("backup.snapshot_failed", {
      artifactsName,
      snapshot: target,
      code,
      message: errorMessage(error),
    });
    throw new HttpError(
      "upstream_error",
      "could not keep a copy of the repository before deleting it; try again shortly",
    );
  }
  if (!(await waitForFork(artifacts, target, waitMs)))
    throw new HttpError(
      "upstream_error",
      "still keeping a copy of the repository before deleting it; try again in a moment",
    );
  return target;
}

// Every snapshot in the namespace, newest first, and any drill copies a
// failed drill left behind. Lists the whole namespace, 200 names a call:
// for the daily maintenance and the admin page, not for requests users
// wait on.
export async function listSnapshots(
  artifacts: Artifacts,
): Promise<{ snapshots: Snapshot[]; drillCopies: string[] }> {
  const snapshots: Snapshot[] = [];
  const drillCopies: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await artifacts.list({
      limit: 200,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const repo of page.repos) {
      const snapshot = parseSnapshot(repo.name);
      if (snapshot !== null) snapshots.push(snapshot);
      else if (isDrillCopy(repo.name)) drillCopies.push(repo.name);
    }
    if (page.cursor === undefined || page.repos.length === 0) break;
    cursor = page.cursor;
  }
  snapshots.sort(
    (a, b) =>
      Date.parse(b.takenAt) - Date.parse(a.takenAt) ||
      a.name.localeCompare(b.name),
  );
  return { snapshots, drillCopies };
}

// Deletes snapshots older than BACKUP_DAYS. Answers how many went.
export async function pruneSnapshots(
  artifacts: Artifacts,
  snapshots: readonly Snapshot[],
  logger: RequestLogger,
  now = new Date(),
): Promise<number> {
  const cutoff = now.getTime() - BACKUP_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const snapshot of snapshots) {
    if (Date.parse(snapshot.takenAt) >= cutoff) continue;
    try {
      if (await artifacts.delete(snapshot.name)) removed++;
    } catch (error) {
      logger.warn("backup.prune_failed", {
        snapshot: snapshot.name,
        message: errorMessage(error),
      });
    }
  }
  if (removed > 0) logger.info("backup.pruned", { removed });
  return removed;
}

// After a batch of push events: each pushed repository's snapshot for
// today. Never throws.
export async function snapshotsAfterPushes(
  artifacts: Artifacts,
  repos: (owner: string, name: string) => Promise<RepoRecord | null>,
  events: readonly { owner: string; repo: string; generation: string }[],
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.generation)) continue;
    seen.add(event.generation);
    let repo: RepoRecord | null;
    try {
      repo = await repos(event.owner, event.repo);
    } catch (error) {
      logger.warn("backup.snapshot_lookup_failed", {
        message: errorMessage(error),
      });
      continue;
    }
    if (
      repo === null ||
      repo.generation !== event.generation ||
      repo.state !== "active"
    )
      continue;
    await snapshotAfterPush(artifacts, repo.artifactsName, logger, now);
  }
}
