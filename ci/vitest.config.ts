import { defineConfig } from "vitest/config";

// ore-ci's unit tests run in Node: they cover the parts written against
// small interfaces (the HTTP API, step records, run ids). The Workflow and
// Sandbox paths need containers and are exercised only in a deployment.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
