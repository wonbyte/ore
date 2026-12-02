// ore's own pipeline (.ore/ci.json at the repository root) must pass the
// validator ore applies to every repository's pipeline.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCiConfig } from "../../src/ci/config";

describe("ore's own .ore/ci.json", () => {
  it("is a valid pipeline that runs on every branch", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const text = readFileSync(join(here, "../../.ore/ci.json"), "utf8");
    const result = parseCiConfig(text);
    if (!result.ok) throw new Error(result.error);
    expect(result.config.steps.map((step) => step.name)).toEqual([
      "install",
      "check",
      "e2e",
    ]);
    expect(result.config.branches).toEqual(["*"]);
  });
});
