import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { FakeCi } from "./test/helpers/fake-ci.ts";
import { FakeStrataDb } from "./test/helpers/fake-stratadb.ts";

// Tests run inside workerd (the real Workers runtime) through the Cloudflare
// Vitest plugin: the Artifacts local simulator, the Durable Object and the
// queue binding behave as they do in production. Bindings come from
// wrangler.jsonc, with two replacements: the STRATADB service binding points
// at an in-memory fake of stratadb's HTTP API (test/helpers/fake-stratadb.ts)
// and the CI binding at a fake of ore-ci (test/helpers/fake-ci.ts), both
// running in the Node side of the test process.
//
// The required secrets are given fixed values here so the suite needs no
// .dev.vars on any machine, including CI.
process.env["STRATADB_TOKEN"] = "test-stratadb-token";
process.env["ADMIN_TOKEN"] = "test-admin-token";
process.env["PAT_PEPPER"] = "test-pat-pepper";
process.env["CI_SECRETS_KEY"] = "test-ci-secrets-key-0123456789abcdef";

const fake = new FakeStrataDb("test-stratadb-token");
const ci = new FakeCi();

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Signing in with GitHub is optional; the suite turns it on, with
        // the client test/helpers/fake-github.ts expects.
        bindings: {
          OAUTH_CLIENT_ID: "test-oauth-client",
          OAUTH_CLIENT_SECRET: "test-oauth-secret",
        },
        serviceBindings: {
          STRATADB: (request: Request) => fake.fetch(request),
          CI: (request: Request) => ci.fetch(request),
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // A push through the proxy into the Artifacts simulator takes a few
    // round trips; the default 5 seconds is tight on a small CI machine.
    // 60 seconds: the suite also runs in ore's own CI containers, where a
    // push of 900 refs took longer than 30 on half a vCPU.
    testTimeout: 60_000,
  },
});
