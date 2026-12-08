// Snapshots of repositories' git data, kept as read-only Artifacts forks
// beside the repositories themselves.
//
// Artifacts keeps a repository's objects durably, but nothing in it keeps
// an earlier state: a repository deleted by mistake, history rewritten
// past a rule, or a bug in ore that writes a wrong ref would be final. So
// ore forks each repository, every ref, read-only:
//
//   bk--<key>--<YYYYMMDD>              after the day's first push
//   bk--<key>--del-<YYYYMMDDHHMMSS>    just before it is deleted
//
// <key> is 16 hex digits of a hash of the repository's storage name and
// generation: one repository deleted and made again under its name gets
// snapshots of its own, a name stays short whatever the repository's, and
// no snapshot's name says whose it is. Its description does, as JSON
// (SnapshotOf), for the admin listing and the drill. No repository's
// storage can have such a name: a repository's is "<owner>--<name>",
// neither part holding "--" or starting with "-", so it has one run of two
// or more hyphens, and these have two.
//
// Snapshots are kept BACKUP_DAYS days (pruneSnapshots, from the daily
// maintenance in src/backup/drill.ts), deleted repositories' included, and
// one can be restored as a new repository (POST /api/admin/backups/restore,
// src/api/backups.ts). A snapshot taken after a push holds that push: a
// day's later pushes reach a snapshot the next day a push comes, and a
// repository's last state always does before it is deleted.
//
// Artifacts forks one repository at a time, so a snapshot being taken
// briefly holds its repository: forks ore starts (forkWhenFree) wait for
// that instead of failing.

import { artifactsErrorCode, errorMessage } from "../artifacts/errors";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";

// How long a snapshot is kept, deleted repositories' too.
export const BACKUP_DAYS = 14;
// How long deleting a repository waits for its last snapshot to finish.
export const DELETE_SNAPSHOT_WAIT_MS = 20_000;
// How long a fork ore starts waits for one already running from the same
// repository.
export const FORK_FREE_WAIT_MS = 15_000;

const PREFIX = "bk--";
const DAILY = /^bk--([0-9a-f]{16})--(\d{8})$/;
const DELETED = /^bk--([0-9a-f]{16})--del-(\d{14})$/;
const DRILL = /^bk--drill--[0-9a-f]{16}$/;

// Whose a snapshot is, kept as its description.
export interface SnapshotOf {
  // "<owner>/<name>" when it was taken.
  readonly repo: string;
  readonly storage: string;
  readonly generation: string;
}

export interface Snapshot {
  // The snapshot's own Artifacts name.
  readonly name: string;
  readonly kind: "daily" | "deleted";
  // When it was taken: the day for a daily one (midnight UTC), the second
  // for one taken before a delete.
  readonly takenAt: string;
  // From its description; null when that cannot be read.
  readonly of: SnapshotOf | null;
}

type Sleep = (ms: number) => Promise<void>;
const sleeping: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function stamp(date: Date, digits: 8 | 14): string {
  return date.toISOString().replace(/[-:T]/g, "").slice(0, digits);
}

async function keyOf(storage: string, generation: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${storage}\n${generation}`),
  );
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function dailySnapshotName(
  repo: Pick<RepoRecord, "artifactsName" | "generation">,
  now: Date,
): Promise<string> {
  return `${PREFIX}${await keyOf(repo.artifactsName, repo.generation)}--${stamp(now, 8)}`;
}

export async function deletedSnapshotName(
  repo: Pick<RepoRecord, "artifactsName" | "generation">,
  now: Date,
): Promise<string> {
  return `${PREFIX}${await keyOf(repo.artifactsName, repo.generation)}--del-${stamp(now, 14)}`;
}

export function describeSnapshot(
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName" | "generation">,
): string {
  const of: SnapshotOf = {
    repo: `${repo.owner}/${repo.name}`,
    storage: repo.artifactsName,
    generation: repo.generation,
  };
  return JSON.stringify(of);
}

function readDescription(description: string | null): SnapshotOf | null {
  if (description === null) return null;
  try {
    const value = JSON.parse(description) as Partial<SnapshotOf>;
    return typeof value.repo === "string" &&
      typeof value.storage === "string" &&
      typeof value.generation === "string"
      ? {
          repo: value.repo,
          storage: value.storage,
          generation: value.generation,
        }
      : null;
  } catch {
    return null;
  }
}

// What a name says, or null when it names no snapshot.
export function parseSnapshot(
  name: string,
  description: string | null = null,
): Snapshot | null {
  const of = readDescription(description);
  const deleted = DELETED.exec(name);
  if (deleted !== null) {
    const at = deleted[2] ?? "";
    const takenAt = `${at.slice(0, 4)}-${at.slice(4, 6)}-${at.slice(6, 8)}T${at.slice(8, 10)}:${at.slice(10, 12)}:${at.slice(12, 14)}Z`;
    return Number.isNaN(Date.parse(takenAt))
      ? null
      : { name, kind: "deleted", takenAt, of };
  }
  const daily = DAILY.exec(name);
  if (daily === null) return null;
  const day = daily[2] ?? "";
  const takenAt = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00Z`;
  return Number.isNaN(Date.parse(takenAt))
    ? null
    : { name, kind: "daily", takenAt, of };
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

// Forks `handle` into `target`, waiting while another fork of the same
// repository runs (Artifacts runs one at a time): a snapshot ore is
// taking, or someone's fork. Throws FORK_IN_PROGRESS's error if it is
// still running after `waitMs`, and any other error at once.
export async function forkWhenFree(
  handle: ArtifactsRepo,
  target: string,
  options: Parameters<ArtifactsRepo["fork"]>[1],
  waitMs = FORK_FREE_WAIT_MS,
  sleep: Sleep = sleeping,
): Promise<ArtifactsCreateRepoResult> {
  const deadline = Date.now() + waitMs;
  let pause = 200;
  for (;;) {
    try {
      return await handle.fork(target, options);
    } catch (error) {
      if (
        artifactsErrorCode(error) !== "FORK_IN_PROGRESS" ||
        Date.now() + pause > deadline
      )
        throw error;
    }
    await sleep(pause);
    pause = Math.min(pause * 2, 2_000);
  }
}

type ForkOutcome =
  | "started"
  // A snapshot of that name was taken already.
  | "exists"
  // The repository is still being created, imported or forked itself: it
  // holds nothing of its own yet.
  | "source-new"
  // Another fork of the repository was still running after the wait.
  | "source-busy";

async function snapshotFork(
  artifacts: Artifacts,
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName" | "generation">,
  target: string,
  waitMs: number,
): Promise<ForkOutcome> {
  let handle: ArtifactsRepo;
  try {
    handle = await artifacts.get(repo.artifactsName);
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (
      code === "CREATE_IN_PROGRESS" ||
      code === "IMPORT_IN_PROGRESS" ||
      code === "FORK_IN_PROGRESS"
    )
      return "source-new";
    throw error;
  }
  try {
    await forkWhenFree(
      handle,
      target,
      {
        readOnly: true,
        defaultBranchOnly: false,
        description: describeSnapshot(repo),
      },
      waitMs,
    );
    return "started";
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code === "ALREADY_EXISTS") return "exists";
    if (code === "FORK_IN_PROGRESS") return "source-busy";
    throw error;
  } finally {
    handle[Symbol.dispose]();
  }
}

// After a repository's pushes: its snapshot for today, unless it has one.
// Never throws: a missed snapshot is logged, and the next push tries again.
export async function snapshotAfterPush(
  artifacts: Artifacts,
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName" | "generation">,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const target = await dailySnapshotName(repo, now);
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
    // A queue consumer does not wait long on someone's fork: the next
    // push tries again.
    const outcome = await snapshotFork(artifacts, repo, target, 2_000);
    if (outcome === "started")
      logger.info("backup.snapshot_started", {
        artifactsName: repo.artifactsName,
        snapshot: target,
      });
    else if (outcome === "source-busy")
      logger.info("backup.snapshot_deferred", {
        artifactsName: repo.artifactsName,
      });
  } catch (error) {
    const code = artifactsErrorCode(error);
    // Taking it again on every push would not help: said once a push,
    // as a warning, and the drill's report counts what it covers.
    logger[code === "INVALID_REPO_NAME" ? "warn" : "error"](
      "backup.snapshot_failed",
      {
        artifactsName: repo.artifactsName,
        snapshot: target,
        code,
        message: errorMessage(error),
      },
    );
  }
}

// Whether a fork has finished: false while Artifacts still copies it,
// null when there is no such repository.
async function forkState(
  artifacts: Artifacts,
  name: string,
): Promise<boolean | null> {
  try {
    using handle = await artifacts.get(name);
    void handle;
    return true;
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code === "FORK_IN_PROGRESS") return false;
    if (code === "NOT_FOUND") return null;
    throw error;
  }
}

// Waits until a fork has finished, polling; false if it is still running
// after `waitMs`, or there is no such repository.
export async function waitForFork(
  artifacts: Artifacts,
  name: string,
  waitMs: number,
  sleep: Sleep = sleeping,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  let pause = 100;
  for (;;) {
    const state = await forkState(artifacts, name);
    if (state === true) return true;
    if (state === null) return false;
    if (Date.now() + pause > deadline) return false;
    await sleep(pause);
    pause = Math.min(pause * 2, 2_000);
  }
}

// Errors that taking the snapshot again would meet again: a delete that
// meets one goes on without a snapshot (logged), rather than leaving the
// repository hidden and undeletable.
const LASTING: readonly (ArtifactsErrorCode | null)[] = [
  "INVALID_REPO_NAME",
  "INVALID_INPUT",
  "MEMORY_LIMIT",
];

const STILL_COPYING =
  "still keeping a copy of the repository before deleting it; try again in a moment";

// Before a repository's storage is deleted: a snapshot of its last state
// under `target` (deletedSnapshotName, kept in the tombstone), finished. A
// delete tried again finds the snapshot from the first attempt and waits
// for it. Answers the snapshot's name, or null when there is none to keep.
//
// Throws an HttpError, and the delete stops, when the snapshot is not
// finished in time or meets an error that may pass: deleting would lose the
// data the snapshot is there to keep. `skip` (an administrator's choice,
// for a repository whose snapshot keeps failing) deletes without one.
export async function snapshotBeforeDelete(
  artifacts: Artifacts,
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName" | "generation">,
  logger: RequestLogger,
  target: string,
  options: { readonly skip?: boolean; readonly waitMs?: number } = {},
): Promise<string | null> {
  const waitMs = options.waitMs ?? DELETE_SNAPSHOT_WAIT_MS;
  const fields = { artifactsName: repo.artifactsName, snapshot: target };
  if (options.skip === true) {
    logger.warn("backup.snapshot_skipped", fields);
    return null;
  }
  let outcome: ForkOutcome;
  try {
    outcome = await snapshotFork(artifacts, repo, target, waitMs);
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code === "NOT_FOUND") {
      // The storage is gone: a retried delete after it went, whose
      // snapshot is kept already (or a repository whose storage was lost).
      return (await waitForFork(artifacts, target, waitMs).catch(() => false))
        ? target
        : null;
    }
    if (LASTING.includes(code)) {
      logger.error("backup.snapshot_impossible", { ...fields, code });
      return null;
    }
    logger.error("backup.snapshot_failed", {
      ...fields,
      code,
      message: errorMessage(error),
    });
    throw new HttpError(
      "upstream_error",
      "could not keep a copy of the repository before deleting it; try again shortly",
    );
  }
  if (outcome === "source-new") return null;
  if (outcome === "source-busy")
    throw new HttpError("upstream_error", STILL_COPYING);
  if (outcome === "started") logger.info("backup.snapshot_started", fields);
  if (!(await waitForFork(artifacts, target, waitMs)))
    throw new HttpError("upstream_error", STILL_COPYING);
  return target;
}

// Every snapshot in the namespace, newest first, and the drill copies in
// it (with when they were made). Lists the whole namespace, 200 names a
// call: for the daily maintenance and the admin page, not for requests
// users wait on.
export async function listSnapshots(artifacts: Artifacts): Promise<{
  snapshots: Snapshot[];
  drillCopies: { name: string; createdAt: string }[];
}> {
  const snapshots: Snapshot[] = [];
  const drillCopies: { name: string; createdAt: string }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await artifacts.list({
      limit: 200,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const repo of page.repos) {
      const snapshot = parseSnapshot(repo.name, repo.description);
      if (snapshot !== null) snapshots.push(snapshot);
      else if (isDrillCopy(repo.name))
        drillCopies.push({ name: repo.name, createdAt: repo.createdAt });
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
    await snapshotAfterPush(artifacts, repo, logger, now);
  }
}
