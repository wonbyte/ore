// How a pipeline's steps depend on each other, shared by ore (which
// validates .ore/ci.json) and ore-ci (which runs the steps). Pure: no
// bindings, no imports beyond the contract's types.
//
// A step waits for the steps it `needs` (earlier steps, by name) and
// starts from the workspace the first of them left. A step without
// `needs` waits for the step before it and starts from its workspace, so
// a pipeline without `needs` runs in order, as before. A `fresh` step
// starts from a clean checkout; with `needs` it still waits for them.
// Steps whose dependencies are done run at the same time.

import type { CiStepSpec } from "./contract";

// How many steps of one run may run at once. Each running step holds a
// container, and ore-ci's Workflow concurrency limit times this must not
// exceed the containers' max_instances (ci/wrangler.jsonc).
export const MAX_CI_PARALLEL = 2;

export interface StepPlan {
  // Indexes of the steps this one waits for.
  readonly waitFor: readonly number[];
  // Index of the step whose workspace it starts from; null for a clean
  // checkout (the first step, a fresh step).
  readonly workspaceFrom: number | null;
}

// The plan for each step, or the reason the steps cannot be planned.
export function planSteps(
  steps: readonly CiStepSpec[],
): { ok: true; plans: StepPlan[] } | { ok: false; error: string } {
  const index = new Map<string, number>();
  const plans: StepPlan[] = [];
  for (const [position, step] of steps.entries()) {
    let waitFor: number[];
    if (step.needs !== undefined) {
      waitFor = [];
      for (const name of step.needs) {
        const found = index.get(name);
        if (found === undefined)
          return {
            ok: false,
            error: `step ${step.name}: "needs" names "${name}", which is not an earlier step`,
          };
        if (!waitFor.includes(found)) waitFor.push(found);
      }
    } else {
      waitFor = position === 0 ? [] : [position - 1];
    }
    const workspaceFrom = step.fresh === true ? null : (waitFor[0] ?? null);
    plans.push({ waitFor, workspaceFrom });
    index.set(step.name, position);
  }
  const width = maxParallel(plans);
  if (width > MAX_CI_PARALLEL)
    return {
      ok: false,
      error: `at most ${MAX_CI_PARALLEL} steps may run at once; these needs let ${width} run together`,
    };
  return { ok: true, plans };
}

// The most steps that can run at the same time: the largest set of steps
// none of which waits, directly or not, for another (the width of the
// dependency order). By Dilworth's theorem it is the number of steps
// minus a maximum matching between "finishes before" pairs.
export function maxParallel(plans: readonly StepPlan[]): number {
  const count = plans.length;
  // before[i][j]: step i must finish before step j starts.
  const before = plans.map(() => new Array<boolean>(count).fill(false));
  for (let j = 0; j < count; j++) {
    for (const i of plans[j]?.waitFor ?? []) {
      const row = before[i];
      if (row === undefined) continue;
      row[j] = true;
      // Everything that finishes before i also finishes before j (steps
      // only wait for earlier ones, so i's row is already complete).
      for (let k = 0; k < count; k++) if (before[k]?.[i]) before[k]![j] = true;
    }
  }
  const matchedTo = new Array<number>(count).fill(-1);
  const augment = (i: number, seen: boolean[]): boolean => {
    for (let j = 0; j < count; j++) {
      if (!before[i]?.[j] || seen[j]) continue;
      seen[j] = true;
      if (matchedTo[j] === -1 || augment(matchedTo[j]!, seen)) {
        matchedTo[j] = i;
        return true;
      }
    }
    return false;
  };
  let matching = 0;
  for (let i = 0; i < count; i++)
    if (augment(i, new Array<boolean>(count).fill(false))) matching++;
  return count - matching;
}
