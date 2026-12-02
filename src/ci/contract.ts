// The contract between ore and ore-ci, the Worker that runs pipelines.
// ore reads a repository's .ore/ci.json, decides a push should run it and
// asks ore-ci to start a run over a service binding; ore-ci runs the steps
// with @cloudflare/ci (one Workflow instance per commit, each step in a
// Sandbox container) and answers status questions. Both Workers import
// this file, so it holds types and constants only: no runtime imports.
//
// ore-ci's routes (reached only through the service binding; the Worker
// has no public route):
//   POST /runs                         CiStartRequest -> CiStartResponse
//   POST /runs/status                  { ids } -> { runs: CiRunSummary[] }
//   GET  /runs/:id                     -> CiRunView
//   GET  /runs/:id/steps/:step/log     -> text/plain (tail of stdout, stderr)
//   POST /runs/:id/restart             -> CiStartResponse; 409 while the run
//                                         is queued or running

// One step of a pipeline, as validated by ore from .ore/ci.json.
export interface CiStepSpec {
  readonly name: string;
  readonly run: string;
  // Paths (globs allowed) whose content keys a reusable workspace snapshot
  // for this step: unchanged inputs skip the command.
  readonly cache?: readonly string[];
  readonly timeoutMinutes: number;
}

export interface CiStartRequest {
  // The repository's name in ore's Artifacts namespace.
  readonly artifactsName: string;
  // For display and logs: the repository as users name it.
  readonly owner: string;
  readonly name: string;
  readonly sha: string;
  // The full ref the run is for (refs/heads/* or refs/tags/*).
  readonly ref: string;
  readonly by: string;
  readonly steps: readonly CiStepSpec[];
}

export interface CiStartResponse {
  readonly id: string;
  // False when the run already existed: there is one run per commit for
  // branches and one per commit for tags, so a tag pushed on a commit that
  // ran on a branch gets its own run, but a second branch does not.
  readonly created: boolean;
}

// What a run is doing, from the Workflow instance's state: "passed" is a
// completed instance, "failed" an errored one, "cancelled" a terminated one.
export type CiRunStatus =
  "queued" | "running" | "passed" | "failed" | "cancelled" | "unknown";

export interface CiRunSummary {
  readonly id: string;
  readonly status: CiRunStatus;
  // The failure, when the run failed (redacted by @cloudflare/ci).
  readonly error?: string;
}

export type CiStepStatus = "running" | "passed" | "failed";

export interface CiStepRecord {
  readonly name: string;
  readonly status: CiStepStatus;
  readonly startedAt: string;
  readonly durationMs?: number;
  readonly cacheHit?: boolean;
  readonly error?: string;
}

export interface CiRunView extends CiRunSummary {
  // Steps that have started, in the order they started.
  readonly steps: readonly CiStepRecord[];
}

// A run id as ore-ci makes them (@cloudflare/ci's runId: "ci-", a provider
// slug, a repository slug, a SHA-256 digest).
export const CI_RUN_ID = /^ci-[a-z0-9-]{1,120}$/;

// Step names become Workflow step names and storage keys.
export const CI_STEP_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const MAX_STATUS_IDS = 50;

// Pipeline bounds. ore enforces them when it reads .ore/ci.json; ore-ci
// checks them again at its boundary.
export const MAX_CI_STEPS = 20;
export const MAX_CI_RUN_CHARS = 8 * 1024;
export const MAX_CI_CACHE_PATHS = 10;
export const MAX_CI_TIMEOUT_MINUTES = 60;
