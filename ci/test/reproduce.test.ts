// A step's `reproduce` (src/ci/reproduce.ts) names the image and Node.js
// version steps run with; they must be what ci/Dockerfile builds.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CI_NODE_VERSION, CI_RUNNER_IMAGE } from "../../src/ci/reproduce";

const dockerfile = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../Dockerfile"),
  "utf8",
);

describe("the runner a reproduction names", () => {
  it("is the image and Node.js ci/Dockerfile builds", () => {
    expect(dockerfile).toContain(`FROM ${CI_RUNNER_IMAGE}\n`);
    expect(dockerfile).toContain(`ARG NODE_VERSION=${CI_NODE_VERSION}\n`);
  });
});
