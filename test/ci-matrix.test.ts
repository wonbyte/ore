// Matrix steps: expanded when .ore/ci.json is read, three variants at a
// time, each with its values as MATRIX_<KEY>.

import { describe, expect, it } from "vitest";
import { parseCiConfig, stepsFor } from "../src/ci/config";
import { planSteps } from "../src/ci/plan";

function steps(file: unknown) {
  const result = parseCiConfig(JSON.stringify(file));
  if (!result.ok) throw new Error(result.error);
  return stepsFor(result.config, "refs/heads/main");
}

function error(file: unknown): string {
  const result = parseCiConfig(JSON.stringify(file));
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.error;
}

describe("matrix steps", () => {
  it("become one step per combination, with their values", () => {
    const out = steps({
      steps: [
        { name: "install", run: "npm ci" },
        {
          name: "test",
          run: "npm test",
          matrix: { node: ["20", "22"], db: ["sqlite", "pg"] },
        },
        { name: "deploy", run: "deploy" },
      ],
    });
    expect(out.map((step) => step.name)).toEqual([
      "install",
      "test-20-sqlite",
      "test-20-pg",
      "test-22-sqlite",
      "test-22-pg",
      "deploy",
    ]);
    expect(out[3]?.env).toEqual({ MATRIX_NODE: "22", MATRIX_DB: "sqlite" });
    // All start from install; from the fourth on, three at a time.
    expect(out[1]?.needs).toEqual(["install"]);
    expect(out[2]?.needs).toEqual(["install"]);
    expect(out[3]?.needs).toEqual(["install"]);
    expect(out[4]?.needs).toEqual(["install", "test-20-sqlite"]);
    // The next step waits for every variant.
    expect(out[5]?.needs).toEqual([
      "test-20-sqlite",
      "test-20-pg",
      "test-22-sqlite",
      "test-22-pg",
    ]);
    const plan = planSteps(out);
    expect(plan.ok).toBe(true);
  });

  it("runs a leading matrix three at a time, each from a clean checkout", () => {
    const out = steps({
      steps: [
        { name: "lint", run: "x", matrix: { v: ["a", "b", "c", "d"] } },
        { name: "pack", run: "y", needs: ["lint"] },
      ],
    });
    expect(out.map((step) => [step.name, step.needs, step.fresh])).toEqual([
      ["lint-a", [], true],
      ["lint-b", [], true],
      ["lint-c", [], true],
      ["lint-d", ["lint-a"], true],
      ["pack", ["lint-a", "lint-b", "lint-c", "lint-d"], undefined],
    ]);
    const plan = planSteps(out);
    expect(plan.ok && plan.plans).toEqual([
      { waitFor: [], workspaceFrom: null },
      { waitFor: [], workspaceFrom: null },
      { waitFor: [], workspaceFrom: null },
      { waitFor: [0], workspaceFrom: null },
      { waitFor: [0, 1, 2, 3], workspaceFrom: 0 },
    ]);
  });

  it("expands after the ref's filters, from what is left", () => {
    const result = parseCiConfig(
      JSON.stringify({
        steps: [
          { name: "a", run: "x", on: { branches: ["main"] } },
          { name: "t", run: "y", matrix: { v: ["1", "2", "3", "4"] } },
        ],
      }),
    );
    if (!result.ok) throw new Error(result.error);
    // On main, every variant starts from a's workspace.
    expect(
      planSteps(stepsFor(result.config, "refs/heads/main")).ok &&
        stepsFor(result.config, "refs/heads/main").map((s) => s.needs),
    ).toEqual([undefined, ["a"], ["a"], ["a"], ["a", "t-1"]]);
    // Elsewhere a is left out: clean checkouts, still three at a time.
    const topic = stepsFor(result.config, "refs/heads/topic");
    const plan = planSteps(topic);
    expect(plan.ok && plan.plans.map((each) => each.workspaceFrom)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it("says when a matrix leaves no room for a step beside it", () => {
    expect(
      error({
        steps: [
          { name: "install", run: "i" },
          {
            name: "test",
            run: "t",
            needs: ["install"],
            matrix: { node: ["20", "22", "24"] },
          },
          { name: "lint", run: "l", needs: ["install"] },
        ],
      }),
    ).toContain("a matrix runs 3 variants at once");
  });

  it("names values as step names allow", () => {
    const out = steps({
      steps: [{ name: "t", run: "x", matrix: { py: ["3.12", "3.13"] } }],
    });
    expect(out.map((step) => step.name)).toEqual(["t-3_12", "t-3_13"]);
    expect(out[0]?.env).toEqual({ MATRIX_PY: "3.12" });
  });

  it("says what is wrong", () => {
    expect(
      error({ steps: [{ name: "t", run: "x", matrix: { node: [] } }] }),
    ).toContain('matrix "node" must be a list');
    expect(
      error({ steps: [{ name: "t", run: "x", matrix: { Node: ["1"] } }] }),
    ).toContain('matrix key "Node"');
    expect(
      error({
        steps: [
          {
            name: "t",
            run: "x",
            matrix: { a: ["1", "2", "3"], b: ["1", "2", "3"] },
          },
        ],
      }),
    ).toContain("makes 9 combinations; at most 8");
    expect(
      error({
        steps: [{ name: "t", run: "x", matrix: { v: ["a.b", "a_b"] } }],
      }),
    ).toContain('the step name "t-a_b" twice');
    expect(
      error({
        steps: [
          {
            name: "t",
            run: "x",
            matrix: { k: ["1"] },
            secrets: ["MATRIX_K"],
          },
        ],
      }),
    ).toContain("MATRIX_K has the name of a matrix value");
    expect(
      error({
        steps: [{ name: "a".repeat(38), run: "x", matrix: { v: ["long"] } }],
      }),
    ).toContain("too long");
  });

  it("keeps a variant's own filters", () => {
    const result = parseCiConfig(
      JSON.stringify({
        steps: [
          { name: "a", run: "x" },
          {
            name: "t",
            run: "x",
            matrix: { v: ["1", "2"] },
            on: { branches: ["main"] },
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      stepsFor(result.config, "refs/heads/topic").map((s) => s.name),
    ).toEqual(["a"]);
    expect(stepsFor(result.config, "refs/heads/main")).toHaveLength(3);
  });
});
