// Matrix steps (docs/how-it-works.md, "CI matrix"): a step with
//
//   "matrix": { "node": ["20", "22"], "db": ["sqlite", "postgres"] }
//
// becomes one step per combination, named for its values ("test-20-sqlite")
// and run with each value as MATRIX_<KEY> in its environment. ore expands
// a matrix for each run, after the ref's filters chose its steps, so
// ore-ci sees ordinary steps.
//
// Variants start from the same workspace (the step's needs, or the step
// before it) and run MAX_CI_PARALLEL (3) at a time: each variant after
// the third also waits for the variant three before it, so a matrix never
// asks for more than the run's parallel steps. A matrix with nothing before it
// starts each variant from a clean checkout. A step that needs the matrix step
// needs every variant, and starts from the first variant's workspace; so
// does a step right after it without needs.

import { MAX_CI_PARALLEL } from "./plan";
import {
  CI_MATRIX_VALUE,
  CI_STEP_NAME,
  MAX_CI_MATRIX_KEYS,
  MAX_CI_STEPS,
  type CiStepSpec,
} from "./contract";

export const MAX_MATRIX_KEYS = MAX_CI_MATRIX_KEYS;
export const MAX_MATRIX_COMBINATIONS = 8;
export const MATRIX_KEY = /^[a-z][a-z0-9_]{0,19}$/;
export const MATRIX_VALUE = CI_MATRIX_VALUE;

export type Matrix = ReadonlyArray<readonly [string, readonly string[]]>;

export class MatrixError extends Error {}

// Validates a matrix as written; the keys in the file's order.
export function parseMatrix(value: unknown, what: string): Matrix {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MatrixError(`${what}: "matrix" must be an object of value lists`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_MATRIX_KEYS)
    throw new MatrixError(
      `${what}: "matrix" must have 1 to ${MAX_MATRIX_KEYS} keys`,
    );
  let combinations = 1;
  const matrix = entries.map(([key, values]): [string, string[]] => {
    if (!MATRIX_KEY.test(key))
      throw new MatrixError(
        `${what}: matrix key "${key}" must be lowercase letters, digits or "_", starting with a letter`,
      );
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      !values.every(
        (each) => typeof each === "string" && MATRIX_VALUE.test(each),
      ) ||
      new Set(values).size !== values.length
    )
      throw new MatrixError(
        `${what}: matrix "${key}" must be a list of distinct values of letters, digits, ".", "_" or "-"`,
      );
    combinations *= values.length;
    return [key, values as string[]];
  });
  if (combinations > MAX_MATRIX_COMBINATIONS)
    throw new MatrixError(
      `${what}: "matrix" makes ${combinations} combinations; at most ${MAX_MATRIX_COMBINATIONS}`,
    );
  return matrix;
}

// Every combination, the first key varying slowest.
function combinations(matrix: Matrix): string[][] {
  let out: string[][] = [[]];
  for (const [, values] of matrix)
    out = out.flatMap((prefix) => values.map((value) => [...prefix, value]));
  return out;
}

// A value as it appears in a step name.
function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

// Expands the matrix steps. Steps keep their order; variants take their
// step's place, without the `matrix` field.
export function expandMatrices(
  steps: readonly (CiStepSpec & { readonly matrix?: Matrix })[],
): CiStepSpec[] {
  // What each name written now stands for.
  const expanded = new Map<string, string[]>();
  const out: CiStepSpec[] = [];
  const taken = new Set(steps.map((step) => step.name));
  steps.forEach(({ matrix, ...step }, index) => {
    const previous = index === 0 ? null : steps[index - 1]!.name;
    const before = previous === null ? [] : (expanded.get(previous) ?? []);
    // The step's own needs in expanded names; without needs, the step
    // before it (every variant, if it was a matrix).
    const needs =
      step.needs !== undefined
        ? step.needs.flatMap((need) => expanded.get(need) ?? [need])
        : before.length > 1
          ? before
          : undefined;
    if (matrix === undefined) {
      out.push(needs === undefined ? step : { ...step, needs });
      expanded.set(step.name, [step.name]);
      return;
    }
    // Where every variant starts: the step's needs, or the step before.
    // With neither, a clean checkout, which `fresh` says outright so a
    // pacing need never becomes a variant's workspace.
    const base = needs ?? before;
    const names: string[] = [];
    for (const values of combinations(matrix)) {
      const name = [step.name, ...values.map(slug)].join("-");
      if (!CI_STEP_NAME.test(name))
        throw new MatrixError(
          `step "${step.name}": the matrix step name "${name}" is too long (at most 40 characters)`,
        );
      if (taken.has(name))
        throw new MatrixError(
          `step "${step.name}": the matrix makes the step name "${name}" twice, or another step has it`,
        );
      taken.add(name);
      const env: Record<string, string> = {};
      matrix.forEach(([key], position) => {
        env[`MATRIX_${key.toUpperCase()}`] = values[position]!;
      });
      // MAX_CI_PARALLEL at a time: from the one after that on, also wait
      // for the one that many back, after the base so the base stays the
      // workspace.
      const pace =
        names.length >= MAX_CI_PARALLEL
          ? [names[names.length - MAX_CI_PARALLEL]!]
          : [];
      out.push({
        ...step,
        name,
        env,
        needs: [...base, ...pace],
        ...(base.length === 0 ? { fresh: true } : {}),
      });
      names.push(name);
    }
    expanded.set(step.name, names);
  });
  if (out.length > MAX_CI_STEPS)
    throw new MatrixError(
      `the matrices make ${out.length} steps; a pipeline has at most ${MAX_CI_STEPS}`,
    );
  return out;
}
