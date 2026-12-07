// Matrix steps (docs/how-it-works.md, "CI matrix"): a step with
//
//   "matrix": { "node": ["20", "22"], "db": ["sqlite", "postgres"] }
//
// becomes one step per combination, named for its values ("test-20-sqlite")
// and run with each value as MATRIX_<KEY> in its environment. ore expands
// a matrix when it reads .ore/ci.json, so ore-ci sees ordinary steps.
//
// Variants start from the same workspace (the step's needs, or the step
// before it) and run two at a time: each variant after the second also
// waits for the variant two before it, so a matrix never asks for more
// than the run's two parallel steps. A step that needs the matrix step
// needs every variant, and starts from the first variant's workspace; so
// does a step right after it without needs.

import { CI_STEP_NAME, MAX_CI_STEPS, type CiStepSpec } from "./contract";

export const MAX_MATRIX_KEYS = 3;
export const MAX_MATRIX_COMBINATIONS = 8;
export const MATRIX_KEY = /^[a-z][a-z0-9_]{0,19}$/;
export const MATRIX_VALUE = /^[A-Za-z0-9._-]{1,32}$/;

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

// Expands the matrix steps in place. `matrices` maps a step's index to
// its matrix. Steps keep their order; variants take their step's place.
export function expandMatrices<S extends CiStepSpec>(
  steps: readonly S[],
  matrices: ReadonlyMap<number, Matrix>,
): S[] {
  if (matrices.size === 0) return [...steps];
  // What each original name now stands for.
  const expanded = new Map<string, string[]>();
  const out: S[] = [];
  const taken = new Set(steps.map((step) => step.name));
  steps.forEach((step, index) => {
    const matrix = matrices.get(index);
    const previous = out.length === 0 ? null : steps[index - 1]!;
    // The step's own needs in expanded names; without needs, the step
    // before it (all of its variants, if it was a matrix).
    const needs =
      step.needs !== undefined
        ? step.needs.flatMap((need) => expanded.get(need) ?? [need])
        : previous !== null && (expanded.get(previous.name)?.length ?? 1) > 1
          ? expanded.get(previous.name)!
          : undefined;
    if (matrix === undefined) {
      out.push(needs === undefined ? step : { ...step, needs });
      expanded.set(step.name, [step.name]);
      return;
    }
    const base =
      needs ?? (previous === null ? [] : (expanded.get(previous.name) ?? []));
    const names: string[] = [];
    for (const values of combinations(matrix)) {
      const name = [step.name, ...values.map(slug)].join("-");
      if (!CI_STEP_NAME.test(name))
        throw new MatrixError(
          `step "${step.name}": the matrix step name "${name}" is too long (at most 40 characters)`,
        );
      if (taken.has(name))
        throw new MatrixError(
          `step "${step.name}": the matrix makes the step name "${name}" twice, or one another step has`,
        );
      taken.add(name);
      const env: Record<string, string> = {};
      matrix.forEach(([key], position) => {
        env[`MATRIX_${key.toUpperCase()}`] = values[position]!;
      });
      // Two at a time: from the third on, also wait for the one two back.
      const pace = names.length >= 2 ? [names[names.length - 2]!] : [];
      const variantNeeds = [...base, ...pace];
      out.push({
        ...step,
        name,
        env,
        ...(variantNeeds.length > 0 ? { needs: variantNeeds } : {}),
      });
      names.push(name);
    }
    // A variant without needs (the matrix comes first) and not pacing:
    // the second must not wait for the first.
    if (base.length === 0 && names.length > 1) {
      const second = out[out.length - names.length + 1]!;
      if (second.needs === undefined)
        out[out.length - names.length + 1] = { ...second, needs: [] };
    }
    expanded.set(step.name, names);
  });
  if (out.length > MAX_CI_STEPS)
    throw new MatrixError(
      `the matrices make ${out.length} steps; a pipeline has at most ${MAX_CI_STEPS}`,
    );
  return out;
}
