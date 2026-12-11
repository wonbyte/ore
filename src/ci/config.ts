// A repository's pipeline: the file .ore/ci.json at the pushed commit.
//
//   {
//     "on": { "branches": ["main", "release/*"], "tags": ["stable/*"] },
//     "steps": [
//       { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
//       { "name": "test", "run": "npm test", "timeoutMinutes": 20 },
//       {
//         "name": "deploy",
//         "run": "npx wrangler deploy",
//         "on": { "branches": ["main"] },
//         "secrets": ["CLOUDFLARE_API_TOKEN"]
//       }
//     ]
//   }
//
// Steps run in order in one workspace (each starts from what the previous
// one left). `on` says which pushes start a run: branch and tag patterns
// with the syntax of branch rules ("main", "release/*", "*"). Without
// `on`, every branch runs and no tag does. `on.schedule` lists cron
// schedules (src/ci/cron.ts, UTC) that run the default branch's head as
// well (src/ci/schedule.ts); such a run leaves out the steps that hold
// credentials. A step may have its own `on`,
// narrowing where it runs (a deploy step on main only), or an
// `"on": { "schedule": [...] }` of its own: it then runs only on those
// schedules, with the steps it needs, and may hold secrets (an hourly
// health check, a weekly load test), since a schedule runs the default
// branch's head, which a push to that branch runs with secrets too. It may name
// repository secrets it receives as environment variables; see secrets.ts
// for which runs may have them. A step with "fresh": true starts from a
// clean checkout instead of the previous step's workspace, and "needs"
// lists earlier steps it waits for (plan.ts): steps whose needs are done
// run at the same time. "outputs" names paths kept after the step passes,
// downloadable from the run's page (ci/src/outputs.ts), "reports" names
// JUnit XML files kept whether it passes or fails, read into a summary of
// its tests (junit.ts), "release": true attaches a step's outputs to the
// tag's release when a tag's run passes (release.ts), and "matrix" runs
// a step once per combination of values (matrix.ts). "environment" names
// the deployment environment a step deploys to (environments.ts): its
// rules, approvals, secrets and history. "inputs" declares
// values a run started by hand may set (inputs.ts). Unknown fields
// are refused, so
// a typo ("step", "timeout") is an error rather than silently ignored.

import { isValidBranchPattern, tagPatternMatches } from "../git/refs";
import { branchPatternMatches } from "../git/refs";
import {
  CI_ENVIRONMENT_NAME,
  CI_STEP_NAME,
  isValidOutputPath,
  isValidSecretName,
  MAX_CI_OUTPUT_PATHS,
  MAX_CI_REPORT_PATHS,
  MAX_CI_STEP_SECRETS,
  MAX_CI_CACHE_PATHS,
  MAX_CI_RUN_CHARS,
  MAX_CI_STEPS,
  MAX_CI_TIMEOUT_MINUTES,
  type CiStepSpec,
} from "./contract";
import {
  expandMatrices,
  MatrixError,
  parseMatrix,
  type Matrix,
} from "./matrix";
import { CronError, MAX_CI_SCHEDULES, parseCron } from "./cron";
import { InputError, parseInputs, type CiInput } from "./inputs";
import { MAX_CI_PARALLEL, planSteps } from "./plan";

export {
  MAX_CI_CACHE_PATHS,
  MAX_CI_RUN_CHARS,
  MAX_CI_STEPS,
  MAX_CI_TIMEOUT_MINUTES,
};

export const CI_CONFIG_PATH = ".ore/ci.json";

// The most steps one step may wait for.
export const MAX_CI_NEEDS = 5;

export const MAX_CI_CONFIG_BYTES = 64 * 1024;
export const DEFAULT_CI_TIMEOUT_MINUTES = 15;

// A step as written: the spec ore-ci runs, plus the step's own filters.
// Absent filters mean the step runs wherever the pipeline does.
// A matrix step stays one step here; stepsFor expands it once the ref's
// filters have chosen the steps (matrix.ts).
export interface CiConfigStep extends CiStepSpec {
  readonly branches?: readonly string[];
  readonly tags?: readonly string[];
  readonly matrix?: Matrix;
  // Its outputs become the tag's release files when a tag's run passes.
  readonly release?: true;
  // Cron schedules it alone runs on (with its needs); such a step never
  // runs for a push.
  readonly schedule?: readonly string[];
}

export interface CiConfig {
  readonly branches: readonly string[];
  readonly tags: readonly string[];
  // Every cron schedule, the pipeline's and its steps', each as written
  // (trimmed) and each once; empty for none.
  readonly schedule: readonly string[];
  // The pipeline's own schedules: those that run every step without
  // credentials.
  readonly pipelineSchedule: readonly string[];
  // Values a run started by hand may set (src/ci/inputs.ts); empty for
  // none.
  readonly inputs: readonly CiInput[];
  readonly steps: readonly CiConfigStep[];
}

export type CiConfigResult =
  | { readonly ok: true; readonly config: CiConfig }
  | { readonly ok: false; readonly error: string };

class Invalid extends Error {}

export function parseCiConfig(text: string): CiConfigResult {
  if (new TextEncoder().encode(text).byteLength > MAX_CI_CONFIG_BYTES)
    return invalid(`larger than ${MAX_CI_CONFIG_BYTES} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("not valid JSON");
  }
  try {
    const root = object(value, "the file");
    only(root, ["on", "inputs", "steps"], "the file");
    const on = root["on"] === undefined ? {} : object(root["on"], '"on"');
    only(on, ["branches", "tags", "schedule"], '"on"');
    const branches =
      on["branches"] === undefined
        ? ["*"]
        : patterns(on["branches"], "branches");
    const tags = on["tags"] === undefined ? [] : patterns(on["tags"], "tags");
    const pipelineSchedule =
      on["schedule"] === undefined
        ? []
        : schedules(on["schedule"], '"schedule"');
    const inputs =
      root["inputs"] === undefined ? [] : parseInputs(root["inputs"]);
    const steps = parseSteps(root["steps"]);
    const schedule = allSchedules(pipelineSchedule, steps);
    // A release step does something only in a tag's run, and a tag's
    // push runs only when the pipeline's "on" names it.
    for (const step of steps) {
      if (!step.release) continue;
      if (tags.length === 0)
        throw new Invalid(
          `step "${step.name}": "release" works only for tags, so the pipeline's "on" must name tag patterns`,
        );
      if (step.tags !== undefined && step.tags.length === 0)
        throw new Invalid(
          `step "${step.name}": "release" works only for tags, so the step's "on" must name tag patterns`,
        );
    }
    // Checked with every step a push may run and every variant: what any
    // ref runs is a part of it. Steps with schedules of their own run
    // apart, each schedule its steps and their needs: each is checked too.
    const pushed = steps.filter((step) => step.schedule === undefined);
    const runs = [
      pushed,
      ...schedule.map((cron) => withNeeds(steps, cron)),
    ].filter((run) => run.length > 0);
    for (const run of runs) {
      const plan = planSteps(expandKept(run));
      if (!plan.ok)
        throw new Invalid(
          run.some((step) => step.matrix !== undefined)
            ? `${plan.error} (a matrix runs ${MAX_CI_PARALLEL} variants at once, which is all the run's parallel steps)`
            : plan.error,
        );
    }
    return {
      ok: true,
      config: { branches, tags, schedule, pipelineSchedule, inputs, steps },
    };
  } catch (error) {
    if (
      error instanceof Invalid ||
      error instanceof MatrixError ||
      error instanceof InputError
    )
      return invalid(error.message);
    throw error;
  }
}

// Whether a push to `ref` starts a run under this pipeline.
export function ciRunsOn(config: CiConfig, ref: string): boolean {
  return refMatches(config.branches, config.tags, ref);
}

// The steps a run for `ref` executes, as ore-ci receives them: steps whose
// own filters exclude the ref are left out.
// A step that needs a left-out step no longer waits for it; one left with
// no needs waits for the step before it, as any step without needs does.
// Matrix steps are expanded last, from the steps the ref keeps.
// A step with schedules of its own never runs for a push.
export function stepsFor(config: CiConfig, ref: string): CiStepSpec[] {
  return expandKept(
    config.steps.filter(
      (step) =>
        step.schedule === undefined &&
        ((step.branches === undefined && step.tags === undefined) ||
          refMatches(step.branches ?? [], step.tags ?? [], ref)),
    ),
  );
}

// The steps the scheduled run for `cron` executes on the default branch
// `ref`. A pipeline schedule runs the steps a push of the branch would,
// less those that hold credentials (queueSteps); a step's own schedule
// runs that step, credentials and all, with every step it needs, directly
// or through others (those needed steps also keep theirs: they run the
// same commit a push of the branch runs with them). A schedule that is
// both runs both sets. `cron` is compared by what it means, not how it is
// spelled.
export function scheduledSteps(
  config: CiConfig,
  ref: string,
  cron: string,
): CiStepSpec[] {
  const wanted = new Set(
    withNeeds(config.steps, cron).map((step) => step.name),
  );
  const whole = config.pipelineSchedule.some((source) =>
    sameCron(source, cron),
  );
  return expandKept(
    config.steps.filter(
      (step) =>
        wanted.has(step.name) ||
        (whole &&
          step.schedule === undefined &&
          ((step.branches === undefined && step.tags === undefined) ||
            refMatches(step.branches ?? [], step.tags ?? [], ref)) &&
          !holdsCredentials(step)),
    ),
  );
}

function holdsCredentials(step: CiStepSpec): boolean {
  return (
    (step.secrets ?? []).length > 0 ||
    step.sourceControl === true ||
    step.environment !== undefined
  );
}

// The steps whose own schedules include `cron`, with every step they
// need, directly or through others, in the file's order.
function withNeeds(
  steps: readonly CiConfigStep[],
  cron: string,
): CiConfigStep[] {
  const wanted = new Set<string>();
  const byName = new Map(steps.map((step) => [step.name, step]));
  const want = (name: string) => {
    const step = byName.get(name);
    if (step === undefined || wanted.has(name)) return;
    wanted.add(name);
    for (const need of step.needs ?? []) want(need);
  };
  for (const step of steps)
    if ((step.schedule ?? []).some((source) => sameCron(source, cron)))
      want(step.name);
  return steps.filter((step) => wanted.has(step.name));
}

function sameCron(a: string, b: string): boolean {
  try {
    return parseCron(a).canonical === parseCron(b).canonical;
  } catch {
    return false;
  }
}

// Every schedule once (by meaning), the pipeline's first.
function allSchedules(
  pipeline: readonly string[],
  steps: readonly CiConfigStep[],
): string[] {
  const seen = new Set<string>();
  const all: string[] = [];
  for (const source of [
    ...pipeline,
    ...steps.flatMap((step) => step.schedule ?? []),
  ]) {
    const { canonical } = parseCron(source);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    all.push(source);
  }
  if (all.length > MAX_CI_SCHEDULES)
    throw new Invalid(
      `the pipeline and its steps may have at most ${MAX_CI_SCHEDULES} schedules between them`,
    );
  return all;
}

function expandKept(kept: readonly CiConfigStep[]): CiStepSpec[] {
  const names = new Set(kept.map((step) => step.name));
  return expandMatrices(
    kept.map((step) => {
      const { needs, ...spec } = withoutFilters(step);
      if (needs === undefined) return spec;
      const remaining = needs.filter((need) => names.has(need));
      return remaining.length > 0 ? { ...spec, needs: remaining } : spec;
    }),
  );
}

// The steps a merge queue's run executes: the base branch's steps less
// those that hold credentials (secrets, source control) or deploy to an
// environment. The commit is not on the branch yet, so nothing it runs may
// deploy, publish or push; those steps run when the branch's own push
// does. Needs on a left-out step are
// dropped, as stepsFor drops them.
export function queueSteps(steps: readonly CiStepSpec[]): CiStepSpec[] {
  const kept = steps.filter((step) => !holdsCredentials(step));
  const names = new Set(kept.map((step) => step.name));
  return kept.map((step) => {
    if (step.needs === undefined) return step;
    const { needs, ...spec } = step;
    const remaining = needs.filter((need) => names.has(need));
    return remaining.length > 0 ? { ...spec, needs: remaining } : spec;
  });
}

// The names of the steps whose outputs a passed run for the tag `ref`
// releases: release steps its filters keep.
export function releaseSteps(config: CiConfig, ref: string): string[] {
  if (!ref.startsWith("refs/tags/")) return [];
  return config.steps
    .filter(
      (step) =>
        step.release === true &&
        ((step.branches === undefined && step.tags === undefined) ||
          refMatches(step.branches ?? [], step.tags ?? [], ref)),
    )
    .map((step) => step.name);
}

function withoutFilters({
  branches: _branches,
  tags: _tags,
  release: _release,
  schedule: _schedule,
  ...step
}: CiConfigStep): CiStepSpec & { readonly matrix?: Matrix } {
  return step;
}

function refMatches(
  branches: readonly string[],
  tags: readonly string[],
  ref: string,
): boolean {
  if (ref.startsWith("refs/heads/"))
    return branches.some((pattern) => branchPatternMatches(pattern, ref));
  if (ref.startsWith("refs/tags/"))
    return tags.some((pattern) => tagPatternMatches(pattern, ref));
  return false;
}

function schedules(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Invalid(`${what} must be a non-empty list of cron schedules`);
  if (value.length > MAX_CI_SCHEDULES)
    throw new Invalid(`${what} may list at most ${MAX_CI_SCHEDULES}`);
  // The same schedule spelled two ways would fire twice.
  const seen = new Set<string>();
  return value.map((entry) => {
    if (typeof entry !== "string")
      throw new Invalid(`${what} entries must be strings`);
    try {
      const { source, canonical } = parseCron(entry);
      if (seen.has(canonical))
        throw new Invalid(`${what} lists "${source}" twice`);
      seen.add(canonical);
      return source;
    } catch (error) {
      if (error instanceof CronError)
        throw new Invalid(`${what}: ${error.message}`);
      throw error;
    }
  });
}

function invalid(reason: string): CiConfigResult {
  return { ok: false, error: `${CI_CONFIG_PATH}: ${reason}` };
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Invalid(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function only(
  value: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new Invalid(`unknown field "${key}" in ${what}`);
  }
}

function patterns(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > 50)
    throw new Invalid(`"on.${what}" must be a list of at most 50 patterns`);
  return value.map((pattern) => {
    if (typeof pattern !== "string" || !isValidBranchPattern(pattern))
      throw new Invalid(
        `"on.${what}" patterns are a name, a prefix ending in /*, or *`,
      );
    return pattern;
  });
}

function parseSteps(value: unknown): CiConfigStep[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CI_STEPS
  )
    throw new Invalid(`"steps" must be a list of 1 to ${MAX_CI_STEPS} steps`);
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const what = `step ${index + 1}`;
    const step = object(raw, what);
    only(
      step,
      [
        "name",
        "run",
        "cache",
        "timeoutMinutes",
        "on",
        "secrets",
        "fresh",
        "needs",
        "outputs",
        "reports",
        "matrix",
        "environment",
        "release",
      ],
      what,
    );
    const name = step["name"];
    if (typeof name !== "string" || !CI_STEP_NAME.test(name))
      throw new Invalid(
        `${what}: "name" must be 1 to 40 lowercase letters, digits, "-" or "_", starting with a letter or digit`,
      );
    if (seen.has(name)) throw new Invalid(`${what}: duplicate name "${name}"`);
    seen.add(name);
    const run = step["run"];
    if (
      typeof run !== "string" ||
      run.trim() === "" ||
      run.length > MAX_CI_RUN_CHARS
    )
      throw new Invalid(
        `${what}: "run" must be a command of at most ${MAX_CI_RUN_CHARS} characters`,
      );
    const timeout = step["timeoutMinutes"] ?? DEFAULT_CI_TIMEOUT_MINUTES;
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > MAX_CI_TIMEOUT_MINUTES
    )
      throw new Invalid(
        `${what}: "timeoutMinutes" must be a whole number from 1 to ${MAX_CI_TIMEOUT_MINUTES}`,
      );
    let spec: CiConfigStep = { name, run, timeoutMinutes: timeout };
    if (step["cache"] !== undefined)
      spec = { ...spec, cache: cachePaths(step["cache"], what) };
    if (step["fresh"] !== undefined) {
      if (typeof step["fresh"] !== "boolean")
        throw new Invalid(`${what}: "fresh" must be true or false`);
      if (step["fresh"]) spec = { ...spec, fresh: true };
    }
    if (step["needs"] !== undefined) {
      const needs = step["needs"];
      if (
        !Array.isArray(needs) ||
        needs.length === 0 ||
        needs.length > MAX_CI_NEEDS ||
        !needs.every((need) => typeof need === "string" && need !== name)
      )
        throw new Invalid(
          `${what}: "needs" must be a list of 1 to ${MAX_CI_NEEDS} earlier step names`,
        );
      spec = { ...spec, needs: [...new Set(needs as string[])] };
    }
    if (step["secrets"] !== undefined)
      spec = { ...spec, secrets: secretNames(step["secrets"], what) };
    if (step["environment"] !== undefined) {
      const environment = step["environment"];
      if (
        typeof environment !== "string" ||
        !CI_ENVIRONMENT_NAME.test(environment)
      )
        throw new Invalid(
          `${what}: "environment" must be 1 to 40 letters, digits, ".", "-" or "_", starting with a letter or digit`,
        );
      spec = { ...spec, environment };
    }
    if (step["outputs"] !== undefined) {
      if (spec.cache !== undefined)
        throw new Invalid(
          `${what}: a step with "outputs" cannot have "cache" (a cache hit runs nothing, so it would keep nothing)`,
        );
      if (spec.secrets !== undefined)
        throw new Invalid(
          `${what}: a step with "outputs" cannot have "secrets" (anyone who can read the repository downloads its outputs, and nothing in them is redacted)`,
        );
      spec = { ...spec, outputs: outputPaths(step["outputs"], what) };
    }
    if (step["reports"] !== undefined) {
      if (spec.secrets !== undefined)
        throw new Invalid(
          `${what}: a step with "reports" cannot have "secrets" (anyone who can read the repository sees its test reports, and nothing in them is redacted)`,
        );
      spec = { ...spec, reports: reportPaths(step["reports"], what) };
    }
    if (step["release"] !== undefined) {
      if (step["release"] !== true)
        throw new Invalid(`${what}: "release" must be true when given`);
      if (spec.outputs === undefined)
        throw new Invalid(
          `${what}: a step with "release" needs "outputs", the files the release gets`,
        );
      if (step["matrix"] !== undefined)
        throw new Invalid(
          `${what}: a step with "release" cannot have "matrix" (each variant would name the same files)`,
        );
      spec = { ...spec, release: true };
    }
    if (step["matrix"] !== undefined) {
      const matrix = parseMatrix(step["matrix"], what);
      for (const [key] of matrix)
        if (spec.secrets?.includes(`MATRIX_${key.toUpperCase()}`))
          throw new Invalid(
            `${what}: the secret MATRIX_${key.toUpperCase()} has the name of a matrix value`,
          );
      spec = { ...spec, matrix };
    }
    if (step["on"] !== undefined) {
      const on = object(step["on"], `${what}: "on"`);
      only(on, ["branches", "tags", "schedule"], `${what}: "on"`);
      if (on["schedule"] !== undefined) {
        // It runs on the default branch alone, so a ref filter would mean
        // nothing; nor is there a release in a scheduled run.
        if (on["branches"] !== undefined || on["tags"] !== undefined)
          throw new Invalid(
            `${what}: "on" names a schedule, so it may not also name branches or tags`,
          );
        if (spec.release === true)
          throw new Invalid(
            `${what}: a scheduled step cannot be a release step`,
          );
        spec = {
          ...spec,
          schedule: schedules(on["schedule"], `${what}: "schedule"`),
        };
        return spec;
      }
      const branches =
        on["branches"] === undefined
          ? []
          : patterns(on["branches"], "branches");
      const tags = on["tags"] === undefined ? [] : patterns(on["tags"], "tags");
      // A filter naming nothing would silently disable the step.
      if (branches.length === 0 && tags.length === 0)
        throw new Invalid(
          `${what}: "on" must name at least one branch or tag pattern`,
        );
      spec = { ...spec, branches, tags };
    }
    return spec;
  });
}

function cachePaths(value: unknown, what: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CI_CACHE_PATHS
  )
    throw new Invalid(
      `${what}: "cache" must be a list of 1 to ${MAX_CI_CACHE_PATHS} paths`,
    );
  return value.map((path) => {
    if (
      typeof path !== "string" ||
      path === "" ||
      path.length > 200 ||
      path.startsWith("/") ||
      path.split("/").some((part) => part === ".." || part === ".")
    )
      throw new Invalid(
        `${what}: "cache" paths are relative paths inside the repository`,
      );
    return path;
  });
}

function outputPaths(value: unknown, what: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CI_OUTPUT_PATHS ||
    !value.every((path) => typeof path === "string" && isValidOutputPath(path))
  )
    throw new Invalid(
      `${what}: "outputs" must be a list of 1 to ${MAX_CI_OUTPUT_PATHS} relative paths inside the repository, of letters, digits, ".", "_", "-", "/" and "*"`,
    );
  return [...new Set(value as string[])];
}

function reportPaths(value: unknown, what: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CI_REPORT_PATHS ||
    !value.every((path) => typeof path === "string" && isValidOutputPath(path))
  )
    throw new Invalid(
      `${what}: "reports" must be a list of 1 to ${MAX_CI_REPORT_PATHS} relative paths of JUnit XML files inside the repository, of letters, digits, ".", "_", "-", "/" and "*"`,
    );
  return [...new Set(value as string[])];
}

function secretNames(value: unknown, what: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CI_STEP_SECRETS
  )
    throw new Invalid(
      `${what}: "secrets" must be a list of 1 to ${MAX_CI_STEP_SECRETS} names`,
    );
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name !== "string" || !isValidSecretName(name))
      throw new Invalid(
        `${what}: "secrets" holds environment variable names (A-Z, 0-9, _), not reserved ones`,
      );
    names.add(name);
  }
  return [...names];
}
