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
//   GET  /runs/:id/steps/:step/log     -> text/plain (tail of stdout, stderr;
//                                         while it runs, its output so far,
//                                         marked x-ore-live: true)
//   GET  /runs/:id/steps/:step/output  -> application/gzip (the step's
//                                         outputs, once it passed)
//   GET  /runs/:id/steps/:step/report  -> application/gzip (the step's
//                                         test reports, passed or failed)
//   POST /runs/:id/restart             [{ failedOnly }] -> CiRestartResponse;
//                                         409 while the run is queued or
//                                         running

// One step of a pipeline, as validated by ore from .ore/ci.json.
export interface CiStepSpec {
  readonly name: string;
  readonly run: string;
  // Paths (globs allowed) whose content keys a reusable workspace snapshot
  // for this step: unchanged inputs skip the command.
  readonly cache?: readonly string[];
  readonly timeoutMinutes: number;
  // Names of repository secrets this step receives as environment
  // variables; their values travel sealed in CiStartRequest.secrets.
  readonly secrets?: readonly string[];
  // When true the step also receives ARTIFACTS_REMOTE and ARTIFACTS_TOKEN,
  // a one-hour read-only token for the repository (the mirror step clones
  // with it). Only steps ore writes itself ask for it.
  readonly sourceControl?: boolean;
  // When true the step starts from a clean checkout of the commit instead
  // of restoring the workspace the previous step left. For steps that need
  // nothing a previous step built; it skips a restore of the whole
  // workspace, which the Sandbox layer has been seen to hang on.
  readonly fresh?: boolean;
  // Earlier steps (by name) this one waits for; it starts from the first
  // one's workspace. Without it, a step waits for the step before it.
  // See plan.ts.
  readonly needs?: readonly string[];
  // Paths (shell globs with "*") packed into one .tar.gz once the step
  // passes, kept with the run's records and downloadable from ore
  // (ci/src/outputs.ts). Never with `cache` (a cache hit runs nothing) or
  // `secrets` (readers of the repository download outputs, unredacted).
  readonly outputs?: readonly string[];
  // Paths (shell globs with "*") of JUnit XML test reports, packed into one
  // .tar.gz once the step's command ends, whether it passed or failed;
  // ore reads them into a summary of the tests (src/ci/junit.ts). Never
  // with `secrets`, for the reason outputs are not.
  readonly reports?: readonly string[];
  // Environment variables the step's command runs with: a matrix step's
  // values (MATRIX_<KEY>, src/ci/matrix.ts).
  readonly env?: Readonly<Record<string, string>>;
  // The deployment environment the step deploys to (src/ci/environments.ts).
  // Its secrets come from that environment first: in the run's sealed
  // secrets each is under secretKey(environment, name), the repository's
  // under the bare name.
  readonly environment?: string;
}

// A deployment environment's name: no "/", so secretKey is unambiguous.
export const CI_ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

// Where a step's secret `name` is in a run's opened secrets.
export function secretKey(environment: string | undefined, name: string) {
  return environment === undefined ? name : `${environment}/${name}`;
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
  // The secrets the steps name, as a JSON object of name to value sealed
  // with sealed.ts ("run" purpose, runSecretsContext). Absent when no
  // step names a secret.
  readonly secrets?: { readonly iv: string; readonly data: string };
  // Extra identity for runs that are not one-per-commit: a mirror run is
  // one per push, keyed by the push's request id.
  readonly key?: string;
}

// What ore-ci tells ore when a run ends (ore's CiCallback entrypoint,
// src/ci/callback.ts): the run, and the repository as the run named it.
export interface CiRunFinished {
  readonly id: string;
  readonly artifactsName: string;
  readonly owner: string;
  readonly name: string;
  readonly sha: string;
  readonly status: "passed" | "failed";
}

export interface CiStartResponse {
  readonly id: string;
  // False when the run already existed. A run is identified by the
  // repository, the commit, the ref kind and the steps it executes
  // (ci/src/run-id.ts): a second branch running the same steps finds the
  // first run; a tag, or a branch whose steps differ, gets its own.
  readonly created: boolean;
}

// A restart's answer. With { failedOnly: true } in the request, `carried`
// names the passed steps whose recorded passes the restart replays
// instead of running them again (ci/src/records.ts carryPasses); an
// ore-ci that predates it leaves it out and runs every step.
export interface CiRestartResponse extends CiStartResponse {
  readonly carried?: readonly string[];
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
  // The step's outputs, when it passed with some kept.
  readonly output?: { readonly bytes: number };
  // The step's test reports, when it finished with some kept.
  readonly report?: { readonly bytes: number };
  // A running step with output so far (the log route serves it).
  readonly live?: boolean;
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

export const CI_RUN_KEY = /^[A-Za-z0-9._:-]{1,100}$/;

// Pipeline bounds. ore enforces them when it reads .ore/ci.json; ore-ci
// checks them again at its boundary.
export const MAX_CI_STEPS = 20;
export const MAX_CI_RUN_CHARS = 8 * 1024;
export const MAX_CI_CACHE_PATHS = 10;
export const MAX_CI_TIMEOUT_MINUTES = 60;
export const MAX_CI_OUTPUT_PATHS = 10;
export const MAX_CI_REPORT_PATHS = 10;

// A step's env: matrix values (MATRIX_<KEY>) and the run's inputs
// (INPUT_<NAME>), of characters the shell takes literally inside single
// quotes (ci/src/steps.ts exports them in the command).
export const CI_ENV_NAME = /^(MATRIX|INPUT)_[A-Z0-9_]{1,20}$/;
export const CI_ENV_VALUE = /^[A-Za-z0-9._/:@+=,-]{0,100}$/;
// A matrix value: a short word, as it also names the step.
export const CI_MATRIX_VALUE = /^[A-Za-z0-9._-]{1,32}$/;
// An input's value (src/ci/inputs.ts).
export const CI_INPUT_VALUE = CI_ENV_VALUE;
export const MAX_CI_MATRIX_KEYS = 3;
export const MAX_CI_INPUTS = 5;
export const MAX_CI_ENV_ENTRIES = MAX_CI_MATRIX_KEYS + MAX_CI_INPUTS;
// The largest packed outputs one step keeps.
export const MAX_CI_OUTPUT_BYTES = 250 * 1024 * 1024;
// The largest packed test reports one step keeps, and the most ore reads
// out of them once unpacked.
export const MAX_CI_REPORT_BYTES = 2 * 1024 * 1024;
export const MAX_CI_REPORT_UNPACKED_BYTES = 16 * 1024 * 1024;

// An output path: relative, inside the repository, of characters the shell
// takes literally except "*", which globs.
export function isValidOutputPath(path: string): boolean {
  return (
    /^[A-Za-z0-9._*/-]{1,200}$/.test(path) &&
    !path.startsWith("/") &&
    !path.startsWith("-") &&
    // A segment that starts with "." may not glob: ".*" and "..*" would
    // match "." and "..".
    path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          !(part.startsWith(".") && part.includes("*")),
      )
  );
}

// Secret names are environment variable names. Names the runner sets
// itself, and the ORE_ prefix (kept for ore's own use), are refused.
export const CI_SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const RESERVED_CI_SECRET_NAMES: ReadonlySet<string> = new Set([
  "CI",
  "HOME",
  "PATH",
  "PWD",
  "SHELL",
  "USER",
  "SOURCE_CONTROL_TOKEN",
  "ARTIFACTS_REMOTE",
  "ARTIFACTS_TOKEN",
]);
export const MAX_CI_STEP_SECRETS = 20;

export function isValidSecretName(name: string): boolean {
  return (
    CI_SECRET_NAME.test(name) &&
    !RESERVED_CI_SECRET_NAMES.has(name) &&
    !name.startsWith("ORE_")
  );
}
