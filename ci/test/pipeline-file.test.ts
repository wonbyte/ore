// ore's own pipeline (.ore/ci.json at the repository root) must pass the
// validator ore applies to every repository's pipeline.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCiConfig, stepsFor } from "../../src/ci/config";

describe("ore's own .ore/ci.json", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const result = parseCiConfig(
    readFileSync(join(here, "../../.ore/ci.json"), "utf8"),
  );
  if (!result.ok) throw new Error(result.error);
  const { config } = result;

  it("tests every branch and deploys only from main", () => {
    expect(config.branches).toEqual(["*"]);
    expect(
      stepsFor(config, "refs/heads/topic").map((step) => step.name),
    ).toEqual(["install", "check", "e2e", "test-1", "test-2", "test-3"]);
    expect(
      stepsFor(config, "refs/heads/main").map((step) => step.name),
    ).toEqual([
      "install",
      "check",
      "e2e",
      "test-1",
      "test-2",
      "test-3",
      "images",
      "deploy",
      "smoke",
    ]);
  });

  it("runs check beside e2e, then the tests in three shards, and deploys after all", () => {
    const byName = new Map(config.steps.map((step) => [step.name, step]));
    expect(byName.get("check")?.needs).toEqual(["install"]);
    expect(byName.get("check")?.run).toContain("npm run check:static");
    expect(byName.get("e2e")?.needs).toEqual(["install"]);
    expect(byName.get("images")?.needs).toEqual(["test"]);
    expect(byName.get("deploy")?.needs).toEqual(["images"]);
    expect(byName.get("smoke")?.needs).toEqual(["deploy"]);
    const main = new Map(
      stepsFor(config, "refs/heads/main").map((step) => [step.name, step]),
    );
    // Each shard of the suite is its own step, so no one step runs as long
    // as the whole suite did.
    for (const shard of ["1", "2", "3"]) {
      const test = main.get(`test-${shard}`);
      // From e2e's workspace: it built the web UI, which the shards'
      // `npm test` then finds up to date (scripts/build-ui.mjs).
      expect(test?.needs).toEqual(["e2e", "check"]);
      expect(test?.env).toEqual({ MATRIX_SHARD: shard });
      expect(test?.run).toBe("npm test -- --shard=$MATRIX_SHARD/3");
    }
    expect(main.get("images")?.needs).toEqual(["test-1", "test-2", "test-3"]);
    expect(main.get("deploy")?.needs).toEqual(["images"]);
    // On a topic branch, deploy and smoke are left out and the rest fits.
    const topic = stepsFor(config, "refs/heads/topic");
    expect(topic.map((step) => step.name)).toEqual([
      "install",
      "check",
      "e2e",
      "test-1",
      "test-2",
      "test-3",
    ]);
  });

  it("keeps deploy and smoke short, and smoke off the previous workspace", () => {
    const byName = new Map(config.steps.map((step) => [step.name, step]));
    // ore-ci and ore, each a bundle and an upload: a hung workspace restore
    // must not hold the run long before the retry.
    expect(byName.get("deploy")?.timeoutMinutes).toBeLessThanOrEqual(10);
    expect(byName.get("smoke")).toMatchObject({ fresh: true });
    expect(byName.get("smoke")?.timeoutMinutes).toBeLessThanOrEqual(5);
  });

  it("builds the images, then deploys ore-ci when it changed and ore, with only the secrets those need", () => {
    const images = config.steps.find((step) => step.name === "images");
    expect(images?.run).toBe("scripts/build-images.sh");
    expect(images?.branches).toEqual(["main"]);
    expect([...(images?.secrets ?? [])].sort()).toEqual([
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
    ]);
    const deploy = config.steps.find((step) => step.name === "deploy");
    expect(deploy?.run).toBe("scripts/deploy.sh production --ci-if-changed");
    expect([...(deploy?.secrets ?? [])].sort()).toEqual([
      "ADMIN_TOKEN",
      "CI_SECRETS_KEY",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
      "OAUTH_CLIENT_ID",
      "OAUTH_CLIENT_SECRET",
      "PAT_PEPPER",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "STRATADB_TOKEN",
    ]);
    // The smoke test, on main only, gets the operator token for its
    // read-only audit of reserved owner names; no other step gets one.
    const smoke = config.steps.find((step) => step.name === "smoke");
    expect(smoke?.secrets).toEqual(["ADMIN_TOKEN"]);
    expect(smoke?.branches).toEqual(["main"]);
    // The weekly dependency update runs on its own schedule only, with
    // the one token it pushes with.
    const deps = config.steps.find((step) => step.name === "deps");
    expect(deps?.secrets).toEqual(["DEPS_TOKEN"]);
    expect(deps?.schedule).toEqual(["29 6 * * 1"]);
    expect(deps?.branches).toBeUndefined();
    expect(
      config.steps
        .filter((step) => step.secrets !== undefined)
        .map((step) => step.name),
    ).toEqual(["images", "deploy", "smoke", "deps"]);
  });
});
