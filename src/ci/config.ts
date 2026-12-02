// A repository's pipeline: the file .ore/ci.json at the pushed commit.
//
//   {
//     "on": { "branches": ["main", "release/*"], "tags": ["stable/*"] },
//     "steps": [
//       { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
//       { "name": "test", "run": "npm test", "timeoutMinutes": 20 }
//     ]
//   }
//
// Steps run in order in one workspace (each starts from what the previous
// one left). `on` says which pushes start a run: branch and tag patterns
// with the syntax of branch rules ("main", "release/*", "*"). Without
// `on`, every branch runs and no tag does. Unknown fields are refused, so
// a typo ("step", "timeout") is an error rather than silently ignored.

import { isValidBranchPattern, tagPatternMatches } from "../git/refs";
import { branchPatternMatches } from "../git/refs";
import {
  CI_STEP_NAME,
  MAX_CI_CACHE_PATHS,
  MAX_CI_RUN_CHARS,
  MAX_CI_STEPS,
  MAX_CI_TIMEOUT_MINUTES,
  type CiStepSpec,
} from "./contract";

export {
  MAX_CI_CACHE_PATHS,
  MAX_CI_RUN_CHARS,
  MAX_CI_STEPS,
  MAX_CI_TIMEOUT_MINUTES,
};

export const CI_CONFIG_PATH = ".ore/ci.json";

export const MAX_CI_CONFIG_BYTES = 64 * 1024;
export const DEFAULT_CI_TIMEOUT_MINUTES = 15;

export interface CiConfig {
  readonly branches: readonly string[];
  readonly tags: readonly string[];
  readonly steps: readonly CiStepSpec[];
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
    only(root, ["on", "steps"], "the file");
    const on = root["on"] === undefined ? {} : object(root["on"], '"on"');
    only(on, ["branches", "tags"], '"on"');
    const branches =
      on["branches"] === undefined
        ? ["*"]
        : patterns(on["branches"], "branches");
    const tags = on["tags"] === undefined ? [] : patterns(on["tags"], "tags");
    const steps = parseSteps(root["steps"]);
    return { ok: true, config: { branches, tags, steps } };
  } catch (error) {
    if (error instanceof Invalid) return invalid(error.message);
    throw error;
  }
}

// Whether a push to `ref` starts a run under this pipeline.
export function ciRunsOn(config: CiConfig, ref: string): boolean {
  if (ref.startsWith("refs/heads/"))
    return config.branches.some((pattern) =>
      branchPatternMatches(pattern, ref),
    );
  if (ref.startsWith("refs/tags/"))
    return config.tags.some((pattern) => tagPatternMatches(pattern, ref));
  return false;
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

function parseSteps(value: unknown): CiStepSpec[] {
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
    only(step, ["name", "run", "cache", "timeoutMinutes"], what);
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
    const spec: CiStepSpec = { name, run, timeoutMinutes: timeout };
    if (step["cache"] === undefined) return spec;
    return { ...spec, cache: cachePaths(step["cache"], what) };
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
