// Tests for scripts/deploy-config.mjs, run by `npm run check` with
// `node --test` (they need Node.js and Wrangler, not the Workers runtime).
//
// The main one proves that moving production out of the "env" blocks of
// wrangler.jsonc and ci/wrangler.jsonc changed nothing it deploys:
// Wrangler's own reading of each generated configuration equals its
// reading of `--env production` on the file with the old "env" block
// (scripts/fixtures/*deploy-envs-d091b37.jsonc) put back.

import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { after, test } from "node:test";
import { experimental_readRawConfig, unstable_readConfig } from "wrangler";
import { imageTag } from "./image-tag.mjs";
import {
  ROOT,
  readBaseConfigs,
  readSettings,
  renderConfigs,
} from "./deploy-config.mjs";

const bases = await readBaseConfigs();
const DIRS = {
  ore: ROOT,
  ci: join(ROOT, "ci"),
  install: join(ROOT, "install"),
};
const written = [];
after(() => written.forEach((path) => rmSync(path, { force: true })));

let count = 0;
/** Writes a configuration next to the file it copies, removed after the run. */
function writeTemporary(which, config) {
  const path = join(DIRS[which], `.wrangler.test-${count++}.jsonc`);
  writeFileSync(path, JSON.stringify(config));
  written.push(path);
  return path;
}

/** What Wrangler deploys for a configuration, minus where it was read from. */
function resolved(which, config, env) {
  const path = writeTemporary(which, config);
  const { configPath, userConfigPath, ...rest } = unstable_readConfig(
    { config: path, env },
    { hideWarnings: true },
  );
  assert.equal(configPath, path);
  assert.equal(userConfigPath, path);
  return rest;
}

const fixtures = {
  ore: "scripts/fixtures/deploy-envs-d091b37.jsonc",
  ci: "scripts/fixtures/ci-deploy-envs-d091b37.jsonc",
};
const oldEnvs = Object.fromEntries(
  Object.entries(fixtures).map(([which, path]) => [
    which,
    experimental_readRawConfig({ config: join(ROOT, path) }).rawConfig,
  ]),
);
// Changes made on purpose since the fixtures were taken, applied to them
// so that everything else must still be equal. Roadmap 8d: ore-ci's R2
// key pair is optional, so it is no longer a required secret.
const OPTIONAL_SINCE = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
oldEnvs.ci.production.secrets.required =
  oldEnvs.ci.production.secrets.required.filter(
    (name) => !OPTIONAL_SINCE.includes(name),
  );
/** What `--env production` deployed before the move. */
const before = Object.fromEntries(
  ["ore", "ci"].map((which) => [
    which,
    resolved(
      which,
      { ...bases[which], env: { production: oldEnvs[which].production } },
      "production",
    ),
  ]),
);
const production = readSettings("production");

/** What the generated configurations deploy for these settings. */
function deployed(settings, name = "production") {
  const configs = renderConfigs(bases, settings, name);
  return {
    ore: resolved("ore", configs.ore, name),
    ci: resolved("ci", configs.ci, name),
  };
}

/** The environments renderConfigs makes, unresolved. */
function rendered(settings, name = "example") {
  const configs = renderConfigs(bases, settings, name);
  return {
    ore: configs.ore.env[name],
    ci: configs.ci.env[name],
    install: configs.install?.env[name],
  };
}

const now = deployed(production);
for (const which of ["ore", "ci"]) {
  test(`deploy/production.json deploys what ${which}'s env.production deployed`, () => {
    assert.equal(before[which].name, now[which].name);
    assert.deepEqual(now[which], before[which]);
  });
}

test("a change to any production setting changes what is deployed", () => {
  const { mail: _mail, ...noMail } = production;
  const { sites: _sites, ...noSites } = production;
  const { ssh: _ssh, ...noSsh } = production;
  const { featuredRepos: _featured, ...noFeatured } = production;
  const changed = [
    { ...production, worker: "ore-prod" },
    { ...production, domain: "git.example.com" },
    { ...production, sites: { zone: "example.com", serve: false } },
    { ...production, sites: { zone: "wonbyte.dev", serve: true } },
    { ...production, stratadbWorker: "stratadb-prod" },
    { ...production, artifactsNamespace: "ore-2" },
    { ...production, lfsBucket: "ore-lfs-2" },
    {
      ...production,
      searchDatabase: { name: production.searchDatabase.name },
    },
    { ...production, pushQueue: "ore-push-2" },
    { ...production, pushDeadLetterQueue: "ore-push-2-dlq" },
    {
      ...production,
      rateLimitNamespaceIds: {
        ...production.rateLimitNamespaceIds,
        RATE_ANON: "2004",
      },
    },
    { ...production, featuredRepos: "wonbyte/ore" },
    { ...production, mail: { from: "ore@wonbyte.dev" } },
    { ...production, ssh: { ...production.ssh, host: "git-ssh.wonbyte.dev" } },
    { ...production, ssh: { ...production.ssh, instances: 5 } },
    { ...production, ssh: { ...production.ssh, connections: 41 } },
    {
      ...production,
      ssh: { ...production.ssh, image: "registry.cloudflare.com/ore-ssh:0" },
    },
    { ...production, ci: { ...production.ci, worker: "ore-ci-prod" } },
    { ...production, ci: { ...production.ci, workflow: "ore-ci-2" } },
    { ...production, ci: { ...production.ci, bucket: "ore-ci-2" } },
    {
      ...production,
      ci: { ...production.ci, image: "registry.cloudflare.com/ore-ci:0" },
    },
    noMail,
    noSites,
    noSsh,
    noFeatured,
  ];
  for (const settings of changed) {
    const result = deployed(settings);
    assert.ok(
      !isDeepStrictEqual(result.ore, before.ore) ||
        !isDeepStrictEqual(result.ci, before.ci),
      JSON.stringify(settings),
    );
  }
});

test("production keeps its names, domain, data and images", () => {
  const { ore, ci } = rendered(production, "production");
  assert.equal(ore.name, "ore-production");
  assert.deepEqual(ore.routes, [
    { pattern: "git.wonbyte.dev", custom_domain: true },
    { pattern: "*.wonbyte.dev/*", zone_name: "wonbyte.dev" },
  ]);
  assert.equal(ore.vars.SITES_DOMAIN, undefined);
  assert.equal(
    ore.d1_databases[0].database_id,
    "a425ac9b-9e3c-4fb2-82a0-db6f1c588a92",
  );
  assert.deepEqual(
    ore.services.map((each) => each.service),
    ["stratadb-production", "ore-ci-production"],
  );
  assert.equal(ci.name, "ore-ci-production");
  assert.equal(ci.services[0].service, "ore-production");
  assert.equal(ci.artifacts[0].namespace, ore.artifacts[0].namespace);
});

test("the example renders without the optional parts or pinned ids", () => {
  const { ore, ci } = rendered(readSettings("example"));
  assert.equal(ore.name, "ore-mygit");
  assert.deepEqual(ore.routes, [
    { pattern: "git.example.com", custom_domain: true },
  ]);
  assert.deepEqual(ore.d1_databases, [
    { binding: "SEARCH", database_name: "ore-mygit-search" },
  ]);
  assert.equal(ore.containers, undefined);
  assert.equal(ore.send_email, undefined);
  assert.deepEqual(ore.durable_objects.bindings, [
    { name: "REPO_OBJECT", class_name: "RepoObject" },
  ]);
  assert.deepEqual(Object.keys(ore.exports), ["RepoObject"]);
  assert.deepEqual(ore.vars, {
    PUBLIC_URL: "https://git.example.com",
    ARTIFACTS_TOKEN_TTL_SECONDS: "3600",
  });
  assert.deepEqual(ore.artifacts, [
    { binding: "ARTIFACTS", namespace: "ore-mygit" },
  ]);
  assert.equal(ci.services[0].service, "ore-mygit");
  assert.equal(ci.vars.ARTIFACTS_NAMESPACE, "ore-mygit");
  assert.equal(ci.vars.BACKUP_BUCKET_NAME, "ore-ci-mygit");
  // Without an image, the tag of the current sources, which
  // scripts/build-images.sh pushes.
  assert.equal(
    ci.containers[0].image,
    `registry.cloudflare.com/ore-ci:${imageTag("ci")}`,
  );
  // And Wrangler accepts it, with no database id.
  deployed(readSettings("example"), "example");
});

test("production has no install site", () => {
  assert.equal(production.install, undefined);
  assert.equal(
    renderConfigs(bases, production, "production").install,
    undefined,
  );
});

test("an install block adds the install site under ore's domain", () => {
  const example = readSettings("example");
  const { install } = rendered(example);
  assert.equal(install.name, "ore-install-mygit");
  assert.equal(install.main, undefined); // inherited from install/wrangler.jsonc
  assert.deepEqual(install.routes, [
    { pattern: "git.example.com/install", zone_name: "example.com" },
    { pattern: "git.example.com/install/*", zone_name: "example.com" },
  ]);
  assert.equal(install.workers_dev, false);
  // It binds nothing: the site stores nothing.
  for (const key of Object.keys(install)) {
    assert.ok(
      ["name", "routes", "workers_dev", "preview_urls"].includes(key),
      key,
    );
  }
  // And Wrangler accepts it.
  const configs = renderConfigs(bases, example, "example");
  const read = resolved("install", configs.install, "example");
  assert.equal(read.name, "ore-install-mygit");
  assert.equal(read.workers_dev, false);
  assert.deepEqual(read.routes, install.routes);
  // Without the block, no install site.
  const { install: _install, ...without } = example;
  assert.equal(renderConfigs(bases, without, "example").install, undefined);
});

test("without a domain, ore is on workers.dev at publicUrl", () => {
  const {
    domain: _domain,
    install: _install,
    ...settings
  } = readSettings("example");
  const url = "https://ore-mygit.someone.workers.dev";
  const { ore } = rendered({ ...settings, publicUrl: url });
  assert.equal(ore.workers_dev, true);
  assert.equal(ore.routes, undefined);
  assert.equal(ore.vars.PUBLIC_URL, url);
});

test("sites add the zone's wildcard route, and serve sets SITES_DOMAIN", () => {
  const example = readSettings("example");
  const { ore } = rendered({
    ...example,
    sites: { zone: "example.com", serve: true },
  });
  assert.deepEqual(ore.routes[1], {
    pattern: "*.example.com/*",
    zone_name: "example.com",
  });
  assert.equal(ore.vars.SITES_DOMAIN, "example.com");
});

test("ssh adds the gateway, a container per gateway in the pool", () => {
  const { ore } = rendered({
    ...readSettings("example"),
    ssh: { host: "ssh.example.com", instances: 3 },
    mail: { from: "ore@example.com" },
  });
  assert.equal(ore.containers[0].max_instances, 3);
  assert.equal(ore.vars.SSH_GATEWAY_INSTANCES, "3");
  assert.equal(ore.vars.SSH_GATEWAY_CONNECTIONS, "40");
  assert.equal(ore.vars.SSH_HOST, "ssh.example.com");
  assert.equal(
    ore.containers[0].image,
    `registry.cloudflare.com/ore-ssh:${imageTag("ssh")}`,
  );
  assert.deepEqual(ore.send_email, [{ name: "EMAIL" }]);
  assert.equal(ore.vars.MAIL_FROM, "ore@example.com");
  // And in production, as before: at least one container per gateway.
  const prod = rendered(production, "production").ore;
  assert.ok(
    prod.containers[0].max_instances >= Number(prod.vars.SSH_GATEWAY_INSTANCES),
  );
});

test("settings mistakes are refused with the field's name", () => {
  const good = readSettings("example");
  const cases = [
    [{ ...good, bucket: "x" }, /unknown field "bucket"/],
    [{ ...good, ci: { ...good.ci, name: "x" } }, /unknown field "ci.name"/],
    [{ ...good, worker: "Ore" }, /worker must be/],
    [{ ...good, ci: undefined }, /ci is required/],
    [{ ...good, stratadbWorker: good.worker }, /three different names/],
    [{ ...good, domain: "https://git.example.com" }, /domain/],
    [{ ...good, publicUrl: "https://x.example.com" }, /publicUrl/],
    [{ ...good, domain: undefined }, /publicUrl/],
    [{ ...good, sites: { zone: "example.com" } }, /sites.serve/],
    [{ ...good, lfsBucket: undefined }, /lfsBucket/],
    [{ ...good, ci: { ...good.ci, bucket: good.lfsBucket } }, /must differ/],
    [
      { ...good, searchDatabase: { name: "s", id: "abc" } },
      /searchDatabase.id/,
    ],
    [{ ...good, pushDeadLetterQueue: good.pushQueue }, /must differ/],
    [{ ...good, featuredRepos: "ore" }, /featuredRepos/],
    [{ ...good, mail: { from: "nobody" } }, /mail.from/],
    [{ ...good, ssh: { host: "ssh.example.com", instances: 0 } }, /instances/],
    [{ ...good, rateLimitNamespaceIds: undefined }, /rateLimitNamespaceIds/],
    [
      { ...good, install: { ...good.install, route: "x" } },
      /unknown field "install.route"/,
    ],
    [{ ...good, install: { zone: "example.com" } }, /install.worker must be/],
    [
      { ...good, install: { ...good.install, worker: good.worker } },
      /install.worker must differ/,
    ],
    [
      { ...good, install: { ...good.install, zone: "example.org" } },
      /install.zone must be the zone that holds git.example.com/,
    ],
    [
      { ...good, install: { ...good.install, zone: "ample.com" } },
      /install.zone must be the zone/,
    ],
    [
      {
        ...good,
        domain: undefined,
        publicUrl: "https://ore-mygit.someone.workers.dev",
      },
      /install needs domain/,
    ],
    [
      {
        ...good,
        rateLimitNamespaceIds: { ...good.rateLimitNamespaceIds, RATE_X: "9" },
      },
      /RATE_X is not a rate limit/,
    ],
    [
      {
        ...good,
        rateLimitNamespaceIds: {
          RATE_SIGNIN: "7",
          RATE_TOKEN: "7",
          RATE_ANON: "8",
        },
      },
      /used twice/,
    ],
    [
      {
        ...good,
        rateLimitNamespaceIds: { ...good.rateLimitNamespaceIds, RATE_ANON: 1 },
      },
      /RATE_ANON must be/,
    ],
  ];
  for (const [settings, message] of cases) {
    assert.throws(() => renderConfigs(bases, settings, "example"), message);
  }
});

test("wrangler.jsonc, ci/ and install/wrangler.jsonc name no deployment", () => {
  for (const [which, path] of [
    ["ore", "wrangler.jsonc"],
    ["ci", "ci/wrangler.jsonc"],
    ["install", "install/wrangler.jsonc"],
  ]) {
    const text = readFileSync(join(ROOT, path), "utf8");
    assert.equal(bases[which].env, undefined, path);
    for (const name of ["production", "example"]) {
      const settings = readSettings(name);
      for (const value of [
        settings.worker,
        settings.domain,
        settings.sites?.zone,
        settings.stratadbWorker,
        settings.lfsBucket,
        settings.searchDatabase.name,
        settings.searchDatabase.id,
        settings.pushQueue,
        settings.mail?.from,
        settings.ssh?.host,
        settings.ssh?.image,
        settings.ci.worker,
        settings.ci.bucket,
        settings.ci.image,
        settings.install?.worker,
        settings.install?.zone,
        ...Object.values(settings.rateLimitNamespaceIds).map((id) => `"${id}"`),
      ]) {
        if (value !== undefined) assert.ok(!text.includes(value), value);
      }
    }
  }
});
