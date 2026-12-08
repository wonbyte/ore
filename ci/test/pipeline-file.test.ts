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
    ).toEqual(["install", "ui", "check", "e2e", "test-1", "test-2"]);
    expect(
      stepsFor(config, "refs/heads/main").map((step) => step.name),
    ).toEqual([
      "install",
      "ui",
      "check",
      "e2e",
      "test-1",
      "test-2",
      "deploy",
      "smoke",
    ]);
  });

  it("builds the UI beside check, then e2e, then the tests in two halves, and deploys after all", () => {
    const byName = new Map(config.steps.map((step) => [step.name, step]));
    expect(byName.get("check")?.needs).toEqual(["install"]);
    expect(byName.get("check")?.run).toContain("npm run check:static");
    // The UI is built once, cached on what it is built from; e2e and the
    // test halves start from its workspace and find it built.
    expect(byName.get("ui")?.needs).toEqual(["install"]);
    expect(byName.get("ui")?.run).toBe("npm run build:ui:cached");
    expect(byName.get("ui")?.cache).toEqual(
      expect.arrayContaining(["ui/**", "src/**", "package-lock.json"]),
    );
    expect(byName.get("e2e")?.needs).toEqual(["ui"]);
    expect(byName.get("deploy")?.needs).toEqual(["test"]);
    expect(byName.get("smoke")?.needs).toEqual(["deploy"]);
    const main = new Map(
      stepsFor(config, "refs/heads/main").map((step) => [step.name, step]),
    );
    // Each half of the suite is its own step, so no one step runs as long
    // as the whole suite did.
    for (const shard of ["1", "2"]) {
      const test = main.get(`test-${shard}`);
      expect(test?.needs).toEqual(["e2e", "check"]);
      expect(test?.env).toEqual({ MATRIX_SHARD: shard });
      expect(test?.run).toBe("npm test -- --shard=$MATRIX_SHARD/2");
    }
    expect(main.get("deploy")?.needs).toEqual(["test-1", "test-2"]);
    // On a topic branch, deploy and smoke are left out and the rest fits.
    const topic = stepsFor(config, "refs/heads/topic");
    expect(topic.map((step) => step.name)).toEqual([
      "install",
      "ui",
      "check",
      "e2e",
      "test-1",
      "test-2",
    ]);
  });

  it("keeps deploy and smoke short, and smoke off the previous workspace", () => {
    const byName = new Map(config.steps.map((step) => [step.name, step]));
    expect(byName.get("deploy")?.timeoutMinutes).toBeLessThanOrEqual(5);
    expect(byName.get("smoke")).toMatchObject({ fresh: true });
    expect(byName.get("smoke")?.timeoutMinutes).toBeLessThanOrEqual(5);
  });

  it("deploys the ore Worker alone, with only the secrets that needs", () => {
    const deploy = config.steps.find((step) => step.name === "deploy");
    expect(deploy?.run).toBe("scripts/deploy.sh production --ore-only");
    expect([...(deploy?.secrets ?? [])].sort()).toEqual([
      "ADMIN_TOKEN",
      "CI_SECRETS_KEY",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
      "OAUTH_CLIENT_ID",
      "OAUTH_CLIENT_SECRET",
      "PAT_PEPPER",
      "STRATADB_TOKEN",
    ]);
    // The smoke test, on main only, gets the operator token for its
    // read-only audit of reserved owner names; no other step gets one.
    const smoke = config.steps.find((step) => step.name === "smoke");
    expect(smoke?.secrets).toEqual(["ADMIN_TOKEN"]);
    expect(smoke?.branches).toEqual(["main"]);
    expect(
      config.steps
        .filter((step) => step.secrets !== undefined)
        .map((step) => step.name),
    ).toEqual(["deploy", "smoke"]);
  });
});
