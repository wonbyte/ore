import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { FakeStrataDb } from "./test/helpers/fake-stratadb.ts";

// Tests run inside workerd (the real Workers runtime) through the Cloudflare
// Vitest plugin: the Artifacts local simulator, the Durable Object and the
// queue binding behave as they do in production. Bindings come from
// wrangler.jsonc, with one replacement: the STRATADB service binding points
// at an in-memory fake of stratadb's HTTP API (test/helpers/fake-stratadb.ts)
// that runs in the Node side of the test process.
//
// The required secrets are given fixed values here so the suite needs no
// .dev.vars on any machine, including CI.
process.env["STRATADB_TOKEN"] = "test-stratadb-token";
process.env["ADMIN_TOKEN"] = "test-admin-token";
process.env["PAT_PEPPER"] = "test-pat-pepper";

const fake = new FakeStrataDb("test-stratadb-token");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        serviceBindings: {
          STRATADB: (request: Request) => fake.fetch(request),
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // A push through the proxy into the Artifacts simulator takes a few
    // round trips; the default 5 seconds is tight on a small CI machine.
    testTimeout: 30_000,
  },
});
