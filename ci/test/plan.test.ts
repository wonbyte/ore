import { describe, expect, it } from "vitest";
import type { CiStepSpec } from "../../src/ci/contract";
import { maxParallel, planSteps, type StepPlan } from "../../src/ci/plan";

const step = (name: string, extra: Partial<CiStepSpec> = {}): CiStepSpec => ({
  name,
  run: "true",
  timeoutMinutes: 5,
  ...extra,
});

function plans(steps: CiStepSpec[]): StepPlan[] {
  const result = planSteps(steps);
  if (!result.ok) throw new Error(result.error);
  return result.plans;
}

describe("step plans", () => {
  it("chain steps without needs, as before", () => {
    expect(plans([step("a"), step("b"), step("c")])).toEqual([
      { waitFor: [], workspaceFrom: null },
      { waitFor: [0], workspaceFrom: 0 },
      { waitFor: [1], workspaceFrom: 1 },
    ]);
  });

  it("run check and e2e side by side, deploy after both, smoke fresh after deploy", () => {
    const ore = [
      step("install"),
      step("check", { needs: ["install"] }),
      step("e2e", { needs: ["install"] }),
      step("deploy", { needs: ["check", "e2e"] }),
      step("smoke", { needs: ["deploy"], fresh: true }),
    ];
    const result = plans(ore);
    expect(result[3]).toEqual({ waitFor: [1, 2], workspaceFrom: 1 });
    expect(result[4]).toEqual({ waitFor: [3], workspaceFrom: null });
    expect(maxParallel(result)).toBe(2);
  });

  it("start a fresh step from a clean checkout after the step before it", () => {
    expect(plans([step("a"), step("b", { fresh: true })])[1]).toEqual({
      waitFor: [0],
      workspaceFrom: null,
    });
  });

  it("refuse needs that name a later or unknown step", () => {
    const later = planSteps([step("a", { needs: ["b"] }), step("b")]);
    expect(later).toEqual({
      ok: false,
      error: 'step a: "needs" names "b", which is not an earlier step',
    });
  });

  it("count steps running together through joins, not just the ends", () => {
    // a, b, c and d all start after root; e waits for all four. One step
    // has nothing waiting for it, yet four run at once.
    const fan = [
      step("root"),
      step("a", { needs: ["root"] }),
      step("b", { needs: ["root"] }),
      step("c", { needs: ["root"] }),
      step("d", { needs: ["root"] }),
      step("e", { needs: ["a", "b", "c", "d"] }),
    ];
    const result = planSteps(fan);
    expect(result).toEqual({
      ok: false,
      error: "at most 3 steps may run at once; these needs let 4 run together",
    });
  });

  it("measure width across separate chains", () => {
    // A step that waits for nothing (an empty needs list, which the
    // pipeline parser refuses) runs alongside the a-b chain.
    const chains = plans([
      step("a"),
      step("b"),
      step("c", { fresh: true, needs: [] as unknown as string[] }),
    ]);
    expect(maxParallel(chains)).toBe(2);
    expect(
      maxParallel([
        { waitFor: [], workspaceFrom: null },
        { waitFor: [], workspaceFrom: null },
        { waitFor: [0], workspaceFrom: 0 },
        { waitFor: [1], workspaceFrom: 1 },
      ]),
    ).toBe(2);
  });
});
