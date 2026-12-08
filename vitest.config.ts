import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { readFile } from "node:fs/promises";
import { defineConfig, type Plugin } from "vitest/config";
import { FakeCi } from "./test/helpers/fake-ci.ts";
import { FakeStrataDb } from "./test/helpers/fake-stratadb.ts";
import DurationSequencer from "./test/sequencer.ts";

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

// The pool sends a test file the modules it imports in one WebSocket
// message, each module with its source map inlined, and workerd refuses a
// message over 32 MiB, ending the run of whatever test file asked. The
// largest graphs (pulls, forms) had grown to about 33.6 MB, three fifths
// of it the source maps of dependencies such as effect, so dependencies
// are loaded without them (about 13.4 MB): a stack frame inside one shows
// its compiled code. ore's own files keep their maps.
function withoutDependencyMaps(): Plugin {
  return {
    name: "ore:without-dependency-maps",
    enforce: "pre",
    async load(id) {
      const file = id.split("?")[0] ?? id;
      if (!/\/node_modules\/.*\.m?js$/.test(file)) return null;
      const code = await readFile(file, "utf8");
      return {
        code: code.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n"),
        map: { mappings: "" },
      };
    },
  };
}

const fake = new FakeStrataDb("test-stratadb-token");
const ci = new FakeCi();

export default defineConfig({
  plugins: [
    withoutDependencyMaps(),
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Signing in with GitHub is optional; the suite turns it on, with
        // the client test/helpers/fake-github.ts expects.
        bindings: {
          OAUTH_CLIENT_ID: "test-oauth-client",
          OAUTH_CLIENT_SECRET: "test-oauth-secret",
          // Static sites answer at <owner>.sites.test (src/sites/serve.ts).
          SITES_DOMAIN: "sites.test",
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
    // --shard splits by each file's measured time (test/durations.json).
    // Only then: a sequencer of its own turns off --sequence.shuffle.
    ...(process.argv.some((arg) => arg.startsWith("--shard"))
      ? { sequence: { sequencer: DurationSequencer } }
      : {}),
  },
});
