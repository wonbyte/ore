// ore's status: each part it depends on, checked live, and the last backup
// restore drill. GET /api/status answers it as JSON and /status shows it
// (src/ui/pages/Status.ts); both are public.
//
// Each check is one cheap call with a time limit, and the answer is kept
// STATUS_CACHE_MS in the isolate, so the page costs the parts it checks
// almost nothing however often it is loaded. Nothing in the answer says
// more than up, slow or down and how long the call took: failures' own
// wording stays in the log.

import { errorMessage } from "./artifacts/errors";
import type { Catalog } from "./catalog/catalog";
import type { DrillReport } from "./catalog/model";
import { ciClient, ciEnabled } from "./ci/client";
import type { RequestLogger } from "./log";

export type PartState = "operational" | "degraded" | "down";

export interface PartStatus {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly state: PartState;
  // How long the check took, or null when it timed out.
  readonly ms: number | null;
}

export interface BackupStatus {
  // "pending" until the first drill has run.
  readonly state: PartState | "pending";
  readonly lastDrillAt: string | null;
  readonly checked: number | null;
  readonly failures: number | null;
}

export interface StatusReport {
  readonly state: PartState;
  readonly checkedAt: string;
  readonly parts: readonly PartStatus[];
  readonly backups: BackupStatus;
}

// How long an answer is kept, per isolate.
export const STATUS_CACHE_MS = 30_000;
// How long one check may take before its part counts as down.
export const CHECK_TIMEOUT_MS = 5_000;
// A check slower than this marks its part degraded.
export const SLOW_MS = 2_000;
// The drill runs daily; a report older than this marks backups degraded.
export const DRILL_STALE_MS = 36 * 60 * 60 * 1000;

const RANK: Record<PartState, number> = {
  operational: 0,
  degraded: 1,
  down: 2,
};

export function worst(states: readonly PartState[]): PartState {
  return states.reduce<PartState>(
    (a, b) => (RANK[b] > RANK[a] ? b : a),
    "operational",
  );
}

// A run id no run has: asking for it is a full round trip to the CI Worker
// that answers not found.
const NO_RUN = "0".repeat(64);

interface Check {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly run: () => Promise<unknown>;
}

async function timed(
  check: Check,
  logger: RequestLogger,
  timeoutMs: number,
): Promise<PartStatus> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const { id, name, description } = check;
  try {
    const outcome = await Promise.race([check.run(), timeout]);
    if (outcome === "timeout") {
      logger.warn("status.check_timed_out", { part: id });
      return { id, name, description, state: "down", ms: null };
    }
    const ms = Date.now() - started;
    return {
      id,
      name,
      description,
      state: ms > SLOW_MS ? "degraded" : "operational",
      ms,
    };
  } catch (error) {
    logger.warn("status.check_failed", {
      part: id,
      message: errorMessage(error),
    });
    return { id, name, description, state: "down", ms: Date.now() - started };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function backupStatus(
  report: DrillReport | null,
  now: Date,
): BackupStatus {
  if (report === null)
    return {
      state: "pending",
      lastDrillAt: null,
      checked: null,
      failures: null,
    };
  const failures = report.checked.filter((check) => !check.ok).length;
  const stale = now.getTime() - Date.parse(report.at) > DRILL_STALE_MS;
  return {
    state: report.ok && !stale ? "operational" : "degraded",
    lastDrillAt: report.at,
    checked: report.checked.length,
    failures,
  };
}

// Checks every part now.
export async function checkStatus(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now = new Date(),
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<StatusReport> {
  let drill: DrillReport | null = null;
  const checks: Check[] = [
    {
      id: "web",
      name: "Web and API",
      description: "Pages, the REST API and sign-in",
      run: async () => undefined,
    },
    {
      id: "catalog",
      name: "Catalog",
      description: "Accounts, repositories, issues and pull requests",
      run: async () => {
        drill = await catalog.getDrillReport();
      },
    },
    {
      id: "git",
      name: "Git storage",
      description: "Clones, fetches and pushes",
      run: () => env.ARTIFACTS.list({ limit: 1 }),
    },
    // An install without ore-ci has no CI to check.
    ...(ciEnabled(env)
      ? [
          {
            id: "ci",
            name: "CI",
            description: "Pipelines, runs and their logs",
            run: () => ciClient(env).run(NO_RUN),
          },
        ]
      : []),
    {
      id: "search",
      name: "Search",
      description: "Issue, pull request and code search",
      run: () => env.SEARCH.prepare("SELECT 1").first(),
    },
    {
      id: "files",
      name: "Large files and packages",
      description: "Git LFS, npm packages and container images",
      run: () => env.LFS.head("status/probe"),
    },
  ];
  const parts = await Promise.all(
    checks.map((check) => timed(check, logger, timeoutMs)),
  );
  const backups = backupStatus(drill, now);
  return {
    state: worst([
      ...parts.map((part) => part.state),
      // Backups behind never make ore down: what users do still works.
      backups.state === "down"
        ? "degraded"
        : backups.state === "pending"
          ? "operational"
          : backups.state,
    ]),
    checkedAt: now.toISOString(),
    parts,
    backups,
  };
}

let cached: { readonly at: number; readonly report: StatusReport } | null =
  null;
// When this isolate started a check that has not finished.
let refreshing: number | null = null;

// The status, checked at most once per STATUS_CACHE_MS in this isolate.
// Only a finished answer is kept: a check still running belongs to the
// request that started it, whose I/O another request cannot wait on. So
// while one request checks, the others get the answer before it, and only
// an isolate with no answer yet (or one whose check has hung past its
// limits) checks again.
export async function currentStatus(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
): Promise<StatusReport> {
  const now = Date.now();
  if (cached !== null && now - cached.at < STATUS_CACHE_MS)
    return cached.report;
  const stuck = refreshing !== null && now - refreshing > CHECK_TIMEOUT_MS * 2;
  if (cached !== null && refreshing !== null && !stuck) return cached.report;
  refreshing = now;
  try {
    const report = await checkStatus(env, catalog, logger);
    cached = { at: Date.now(), report };
    return report;
  } finally {
    refreshing = null;
  }
}

// For tests: forget the kept answer.
export function forgetStatus(): void {
  cached = null;
  refreshing = null;
}
