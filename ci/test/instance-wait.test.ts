// A step waits for a container instance as long as its Workflow step
// allows: the Sandbox SDK reads SANDBOX_INSTANCE_TIMEOUT_MS from ore-ci's
// vars, and each step's timeout leaves room for that wait.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REAP_AFTER_SECONDS } from "../src/sandbox";
import { INSTANCE_WAIT_MS, STEP_MARGIN_MS } from "../src/steps";

const config = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../wrangler.jsonc"),
  "utf8",
);

describe("waiting for a container instance", () => {
  it("is set in every environment's vars, to INSTANCE_WAIT_MS", () => {
    const values = [
      ...config.matchAll(/"SANDBOX_INSTANCE_TIMEOUT_MS":\s*"(\d+)"/g),
    ].map((match) => Number(match[1]));
    // The top-level vars and production's.
    expect(values).toEqual([INSTANCE_WAIT_MS, INSTANCE_WAIT_MS]);
    // The SDK accepts 5 seconds to 5 minutes.
    expect(INSTANCE_WAIT_MS).toBeGreaterThanOrEqual(5_000);
    expect(INSTANCE_WAIT_MS).toBeLessThanOrEqual(300_000);
  });

  it("fits within every step's margin", () => {
    expect(STEP_MARGIN_MS).toBeGreaterThanOrEqual(INSTANCE_WAIT_MS + 60_000);
  });

  it("keeps deploys from replacing a container while its step runs", () => {
    const values = [
      ...config.matchAll(/"rollout_active_grace_period":\s*(\d+)/g),
    ].map((match) => Number(match[1]));
    expect(values).toEqual([REAP_AFTER_SECONDS, REAP_AFTER_SECONDS]);
  });
});
