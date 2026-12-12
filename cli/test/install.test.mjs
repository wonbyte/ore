// `ore-cli init`, `install` and `upgrade` against a fake Cloudflare account
// and a fake command runner (test/fake-install.mjs). Nothing reaches the
// network and no process is spawned.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/main.mjs";
import {
  RATE_LIMIT_ID_RANGE,
  newSettings,
  validateSettings,
} from "../src/settings.mjs";
import { completeSecrets, redactor } from "../src/secrets.mjs";
import { createApi, ReadOnlyError } from "../src/http.mjs";
import { createWriteApi } from "../src/write-api.mjs";
import { ACCOUNT, API_TOKEN } from "./fake-cloudflare.mjs";
import { fakeCloud } from "./fake-install.mjs";

const INIT = [
  "init",
  "--account",
  ACCOUNT,
  "--prefix",
  "acme",
  "--domain",
  "git.example.com",
  "--release",
  "v1.0.0",
];

/** Every line any test printed, to check no secret ever was. */
/** @type {string[]} */
const printed = [];

/**
 * A directory with an install in it, and a way to run the command line
 * there against one fake account.
 *
 * @param {{ init?: string[], env?: Record<string, string | undefined> }} [options]
 */
async function setup({ init = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ore-cli-test-"));
  const fake = fakeCloud();
  /**
   * @param {string[]} argv
   * @param {Record<string, string | undefined>} [extraEnv]
   */
  const cli = async (argv, extraEnv = {}) => {
    let out = "";
    let err = "";
    const code = await main({
      argv: argv[0] === "init" ? argv : [...argv, "--wait", "2"],
      env: {
        CLOUDFLARE_API_TOKEN: API_TOKEN,
        PATH: "/usr/bin",
        ...env,
        ...extraEnv,
      },
      fetch: (input, init) => fake.fetch(input, init),
      runner: fake.runner,
      sleep: async () => {},
      healthIntervalMs: 1000,
      cwd: dir,
      stdout: (text) => (out += text),
      stderr: (text) => (err += text),
    });
    printed.push(out, err);
    assert.ok(
      !out.includes(API_TOKEN) && !err.includes(API_TOKEN),
      "the API token was printed",
    );
    return { code, out, err };
  };
  const initialized = await cli([...INIT, ...init]);
  assert.equal(initialized.code, 0, initialized.err);
  const read = (/** @type {string} */ name) =>
    JSON.parse(readFileSync(join(dir, name), "utf8"));
  return { dir, fake, cli, read, cloud: fake.cloud };
}

/** @param {import("./fake-install.mjs").Write[]} writes */
const describeWrites = (writes) =>
  writes.map(
    (w) => `${w.method} ${w.path.replace(`/accounts/${ACCOUNT}`, "")}`,
  );

test("init writes settings without secrets, with rate limit ids in a high range", async () => {
  const { read, cli, dir } = await setup();
  const settings = read("ore-install.json");
  assert.equal(settings.accountId, ACCOUNT);
  assert.equal(settings.prefix, "acme");
  assert.deepEqual(settings.features, {
    ci: false,
    mail: false,
    ssh: false,
    sites: false,
  });
  assert.equal(settings.release.version, "v1.0.0");
  assert.equal(settings.release.source.type, "git");
  const ids = [
    ...Object.values(settings.rateLimitNamespaceIds.stratadb),
    ...Object.values(settings.rateLimitNamespaceIds.ore),
  ].map(Number);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5);
  for (const id of ids)
    assert.ok(id >= RATE_LIMIT_ID_RANGE[0] && id <= RATE_LIMIT_ID_RANGE[1]);
  assert.ok(!existsSync(join(dir, "ore-install.secrets.json")));

  // It does not replace a settings file, and CI or SSH need an image.
  assert.equal((await cli(INIT)).code, 2);
  const noImage = await cli([...INIT, "--force", "--ci=true"]);
  assert.equal(noImage.code, 2);
  assert.match(noImage.err, /images\.ci/);
  assert.match(noImage.err, /roadmap 8e/);
  const sshNoDomain = await cli([
    "init",
    "--force",
    "--account",
    ACCOUNT,
    "--prefix",
    "acme",
    "--release",
    "v1",
    "--ssh=true",
    "--ssh-image",
    "docker.io/acme/ore-ssh:1",
  ]);
  assert.match(sshNoDomain.err, /features\.ssh needs domain/);
});

test("init asks for what is missing when it can prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ore-cli-test-"));
  const answers = [ACCOUNT, "mygit", "", "v2.0.0"];
  let out = "";
  const code = await main({
    argv: ["init"],
    env: {},
    cwd: dir,
    prompt: async () => /** @type {string} */ (answers.shift()),
    stdout: (text) => (out += text),
    stderr: (text) => (out += text),
  });
  assert.equal(code, 0, out);
  const settings = JSON.parse(
    readFileSync(join(dir, "ore-install.json"), "utf8"),
  );
  assert.equal(settings.prefix, "mygit");
  assert.equal(settings.domain, undefined);
  assert.equal(settings.release.version, "v2.0.0");
});

test("a fresh install creates, generates and deploys in order", async () => {
  const { cli, cloud, fake, read, dir } = await setup();
  const { code, out } = await cli(["install"]);
  assert.equal(code, 0, out);

  assert.deepEqual(describeWrites(cloud.writes), [
    "POST /queues",
    "POST /queues",
    "POST /r2/buckets",
    "POST /r2/buckets",
    "POST /d1/database",
  ]);
  assert.deepEqual(
    cloud.queues.map((q) => q.queue_name),
    ["acme-ore-push-events", "acme-ore-push-events-dlq"],
  );
  assert.deepEqual(cloud.buckets, ["acme-stratadb-backups", "acme-ore-lfs"]);
  assert.deepEqual(fake.deploys(), [
    "acme-stratadb@v1.0.0",
    "acme-ore-ci@v1.0.0", // the placeholder, with ore's wrangler
    "acme-ore@v1.0.0",
  ]);
  // Fetched, prepared and generated before each deploy.
  const steps = cloud.commands.map(
    (c) => `${c.command} ${c.args.slice(0, 3).join(" ")}`,
  );
  assert.deepEqual(steps, [
    "git clone --quiet --depth",
    "git clone --quiet --depth",
    "npm ci --no-audit --no-fund",
    "node scripts/deploy-config.mjs acme",
    "npx --no wrangler deploy",
    "npm ci --no-audit --no-fund",
    "npx --no wrangler deploy",
    "node scripts/deploy-config.mjs acme",
    "npm run --silent build:ui",
    "npx --no wrangler deploy",
  ]);
  const clone = /** @type {any} */ (cloud.commands[0]);
  assert.deepEqual(clone.args.slice(0, 7), [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "v1.0.0",
    "--",
  ]);
  assert.equal(clone.args[7], "https://git.wonbyte.dev/wonbyte/stratadb.git");

  // Secrets: made once, private, never printed; ore's STRATADB_TOKEN is
  // stratadb's API_TOKEN.
  const secretsPath = join(dir, "ore-install.secrets.json");
  assert.equal(statSync(secretsPath).mode & 0o777, 0o600);
  const secrets = read("ore-install.secrets.json");
  assert.match(secrets.stratadb.API_TOKEN, /^[0-9a-f]{64}$/);
  assert.deepEqual(cloud.secretsSent["acme-stratadb"], [
    "ADMIN_TOKEN",
    "API_TOKEN",
  ]);
  assert.deepEqual(cloud.secretsSent["acme-ore"], [
    "ADMIN_TOKEN",
    "CI_SECRETS_KEY",
    "PAT_PEPPER",
    "STRATADB_TOKEN",
  ]);
  for (const value of Object.values({ ...secrets.stratadb, ...secrets.ore })) {
    assert.ok(!out.includes(value), "a secret was printed");
  }
  assert.match(out, /Back it up/);

  // Each repository's generator got its deploy/<name>.json.
  const release = join(dir, ".ore-install", "releases", "v1.0.0");
  const oreDeploy = JSON.parse(
    readFileSync(join(release, "ore", "deploy", "acme.json"), "utf8"),
  );
  const state = read("ore-install.state.json");
  const settings = read("ore-install.json");
  assert.equal(oreDeploy.worker, "acme-ore");
  assert.equal(oreDeploy.domain, "git.example.com");
  assert.equal(oreDeploy.stratadbWorker, "acme-stratadb");
  assert.equal(
    oreDeploy.searchDatabase.id,
    state.resources.d1["acme-ore-search"],
  );
  assert.deepEqual(
    oreDeploy.rateLimitNamespaceIds,
    settings.rateLimitNamespaceIds.ore,
  );
  assert.equal(oreDeploy.ci.worker, "acme-ore-ci");
  const dbDeploy = JSON.parse(
    readFileSync(join(release, "stratadb", "deploy", "acme.json"), "utf8"),
  );
  assert.equal(dbDeploy.domain, "db.example.com");
  assert.equal(
    dbDeploy.rateLimits.RATE_LIMITER.namespaceId,
    settings.rateLimitNamespaceIds.stratadb.RATE_LIMITER,
  );
  assert.equal(
    JSON.stringify({ oreDeploy, dbDeploy }).includes(secrets.ore.ADMIN_TOKEN),
    false,
  );

  // Health checks, then the first administrator.
  assert.match(out, /GET https:\/\/db\.example\.com\/health: ok/);
  assert.match(
    out,
    /GET https:\/\/git\.example\.com\/api\/status: ok \(degraded\)/,
  );
  assert.match(out, /ore is installed: https:\/\/git\.example\.com/);
  assert.match(out, /\/api\/invites/);
  assert.match(out, /siteAdmin/);
  assert.equal(state.installed.version, "v1.0.0");
});

test("running install again changes nothing", async () => {
  const { cli, cloud } = await setup();
  assert.equal((await cli(["install"])).code, 0);
  const writes = cloud.writes.length;
  const commands = cloud.commands.length;
  const again = await cli(["install"]);
  assert.equal(again.code, 0, again.out);
  assert.equal(cloud.writes.length, writes, "no API writes");
  assert.equal(cloud.commands.length, commands, "no commands, no deploys");
  assert.match(again.out, /already deployed with these settings/);
});

test("install resumes after a failed create", async () => {
  const { cli, cloud, fake } = await setup();
  cloud.failWrites.add(`POST /accounts/${ACCOUNT}/r2/buckets`);
  const first = await cli(["install"]);
  assert.equal(first.code, 1);
  assert.match(first.out, /creating R2 bucket acme-stratadb-backups/);
  assert.match(first.out, /carries on from here/);
  assert.deepEqual(fake.deploys(), []);

  cloud.writes.length = 0;
  const second = await cli(["install"]);
  assert.equal(second.code, 0, second.out);
  // The queues are not looked up or made again; only what was left.
  assert.deepEqual(describeWrites(cloud.writes), [
    "POST /r2/buckets",
    "POST /r2/buckets",
    "POST /d1/database",
  ]);
  assert.equal(cloud.queues.length, 2);
});

test("install resumes after a failed deploy, without redeploying what worked", async () => {
  const { cli, cloud, fake, read } = await setup();
  cloud.failCommand = (ran) =>
    ran.command === "npx" &&
    ran.args[2] === "deploy" &&
    ran.cwd.endsWith("/ore") &&
    !ran.args.some((arg) => arg.includes("ci-placeholder"));
  const first = await cli(["install"]);
  assert.equal(first.code, 1);
  assert.match(first.out, /could not deploy acme-ore/);
  const secrets = read("ore-install.secrets.json");

  cloud.failCommand = () => false;
  cloud.writes.length = 0;
  const before = fake.deploys().length;
  const second = await cli(["install"]);
  assert.equal(second.code, 0, second.out);
  assert.deepEqual(cloud.writes, []);
  assert.deepEqual(fake.deploys().slice(before), ["acme-ore@v1.0.0"]);
  assert.deepEqual(read("ore-install.secrets.json"), secrets, "secrets kept");
  // Fetched once: the second run reused the release.
  assert.equal(cloud.commands.filter((c) => c.command === "git").length, 2);
});

test("a failing command's output is shown without secrets", async () => {
  const { cli, cloud, read } = await setup();
  cloud.failCommand = (ran) =>
    ran.command === "npx" && ran.cwd.endsWith("/stratadb");
  cloud.failOutput = (ran) => {
    const file = ran.args[ran.args.indexOf("--secrets-file") + 1];
    return `error: bad secrets ${readFileSync(/** @type {string} */ (file), "utf8")}`;
  };
  const { code, out } = await cli(["install"]);
  assert.equal(code, 1);
  const secrets = read("ore-install.secrets.json");
  assert.ok(!out.includes(secrets.stratadb.API_TOKEN));
  assert.match(out, /\[redacted\]/);
});

test("a dry run reads but writes nothing, and prints every write", async () => {
  const { cli, cloud, dir } = await setup();
  const before = readdirSync(dir).sort();
  const { code, out } = await cli(["install", "--dry-run"]);
  assert.equal(code, 0, out);
  assert.deepEqual(cloud.writes, []);
  assert.deepEqual(cloud.commands, []);
  assert.ok(cloud.requests.every((r) => r.method === "GET"));
  assert.ok(
    !cloud.requests.some(
      (r) => !r.url.startsWith("https://api.cloudflare.com/"),
    ),
    "no health checks",
  );
  assert.deepEqual(readdirSync(dir).sort(), before, "no files written");
  assert.match(
    out,
    /would send POST \/accounts\/[0-9a-f]+\/queues \{"queue_name":"acme-ore-push-events"\}/,
  );
  assert.match(
    out,
    /would send POST \/accounts\/[0-9a-f]+\/r2\/buckets \{"name":"acme-ore-lfs"\}/,
  );
  assert.match(out, /would send POST \/accounts\/[0-9a-f]+\/d1\/database/);
  assert.match(out, /would run git clone --depth 1 --branch v1\.0\.0/);
  assert.match(
    out,
    /would run \(in .*stratadb\): npx --no wrangler deploy -c \.wrangler\.acme\.jsonc --env acme --secrets-file <temporary-0600-secrets-file>/,
  );
  assert.match(out, /would generate stratadb\.API_TOKEN/);
  assert.match(out, /would check GET https:\/\/git\.example\.com\/health/);

  // Without a token it reads nothing at all.
  cloud.requests.length = 0;
  const offline = await cli(["install", "--dry-run"], {
    CLOUDFLARE_API_TOKEN: undefined,
  });
  assert.equal(offline.code, 0, offline.out);
  assert.deepEqual(cloud.requests, []);
  assert.match(offline.out, /preflight\nskipped/);
});

test("install stops on a failed preflight, before any change", async () => {
  const { cli, cloud, fake } = await setup();
  const original = fake.fetch;
  /** @type {typeof globalThis.fetch} */
  const r2Off = async (input, init) => {
    if (String(input).endsWith(`/accounts/${ACCOUNT}/r2/buckets`))
      return Response.json(
        {
          success: false,
          errors: [
            {
              code: 10042,
              message: "Please enable R2 through the Cloudflare Dashboard.",
            },
          ],
        },
        { status: 403 },
      );
    return original(input, init);
  };
  fake.fetch = r2Off;
  const { code, out } = await cli(["install"]);
  assert.equal(code, 1);
  assert.match(out, /FAIL +R2/);
  assert.match(out, /Fix the failures first/);
  assert.deepEqual(cloud.writes, []);
  assert.deepEqual(cloud.commands, []);
});

test("with CI on: the runs/ lifecycle, the R2 key from the environment, ore-ci itself", async () => {
  const { cli, cloud, fake, read } = await setup({
    init: ["--ci=true", "--ci-image", "docker.io/acme/ore-ci:1"],
  });
  const missing = await cli(["install"]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY/);
  assert.deepEqual(fake.deploys(), []);

  const env = {
    R2_ACCESS_KEY_ID: "r2-key-id-value",
    R2_SECRET_ACCESS_KEY: "r2-secret-access-key-value",
  };
  const { code, out } = await cli(["install"], env);
  assert.equal(code, 0, out);
  assert.ok(!out.includes(env.R2_SECRET_ACCESS_KEY));
  assert.deepEqual(cloud.buckets, [
    "acme-stratadb-backups",
    "acme-ore-lfs",
    "acme-ore-ci",
  ]);
  assert.deepEqual(cloud.lifecycles["acme-ore-ci"], [
    {
      id: "ore-ci-runs-14-days",
      enabled: true,
      conditions: { prefix: "runs/" },
      deleteObjectsTransition: { condition: { type: "Age", maxAge: 1209600 } },
    },
  ]);
  assert.deepEqual(fake.deploys(), [
    "acme-stratadb@v1.0.0",
    "acme-ore-ci@v1.0.0",
    "acme-ore@v1.0.0",
  ]);
  assert.deepEqual(cloud.secretsSent["acme-ore-ci"], [
    "CI_SECRETS_KEY",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
  ]);
  const ciDeploy = cloud.commands.find(
    (c) => c.command === "npx" && c.cwd.endsWith("/ci"),
  );
  assert.ok(ciDeploy?.args.includes(`CLOUDFLARE_ACCOUNT_ID:${ACCOUNT}`));
  const secrets = read("ore-install.secrets.json");
  assert.equal(secrets.ci.R2_ACCESS_KEY_ID, env.R2_ACCESS_KEY_ID);
  assert.equal(
    read("ore-install.state.json").resources.lifecycle[0],
    "acme-ore-ci",
  );
});

test("upgrade deploys stratadb, then ore, and leaves the CI placeholder", async () => {
  const { cli, cloud, fake, read } = await setup();
  assert.equal((await cli(["install"])).code, 0);
  const secrets = read("ore-install.secrets.json");
  const writes = cloud.writes.length;
  const before = fake.deploys().length;

  const { code, out } = await cli(["upgrade", "--to", "v1.1.0"]);
  assert.equal(code, 0, out);
  assert.deepEqual(fake.deploys().slice(before), [
    "acme-stratadb@v1.1.0",
    "acme-ore@v1.1.0",
  ]);
  assert.equal(cloud.writes.length, writes, "no new resources");
  assert.deepEqual(
    read("ore-install.secrets.json"),
    secrets,
    "secrets never rotate",
  );
  assert.equal(read("ore-install.json").release.version, "v1.1.0");
  assert.equal(read("ore-install.state.json").installed.version, "v1.1.0");
  assert.match(out, /live version acme-stratadb-version-/);
  assert.ok(!cloud.commands.some((c) => c.args[2] === "rollback"));
});

test("upgrade rolls a Worker back when its health check fails, and stops", async () => {
  const { cli, cloud, fake, read } = await setup();
  assert.equal((await cli(["install"])).code, 0);
  const oreBefore = cloud.live["acme-ore"];
  cloud.broken = (worker, release) =>
    worker === "acme-ore" && release === "v2.0.0";

  const { code, out } = await cli(["upgrade", "--to", "v2.0.0"]);
  assert.equal(code, 1);
  const rollback = cloud.commands.find((c) => c.args[2] === "rollback");
  assert.ok(rollback, "rolled back");
  assert.equal(rollback.args[3], oreBefore?.versionId);
  assert.deepEqual(cloud.live["acme-ore"], oreBefore);
  assert.match(out, /rolled back to acme-ore-version-/);
  assert.match(out, /The upgrade stopped there/);
  // stratadb went ahead; the install still counts as v1.0.0.
  assert.equal(cloud.live["acme-stratadb"]?.release, "v2.0.0");
  assert.equal(read("ore-install.json").release.version, "v1.0.0");
  const state = read("ore-install.state.json");
  assert.equal(state.installed.version, "v1.0.0");
  assert.match(
    state.lastUpgrade.result,
    /ore failed its health check; rolled back/,
  );

  // Fixed: the same upgrade again finishes, without redeploying stratadb.
  cloud.broken = () => false;
  const before = fake.deploys().length;
  const again = await cli(["upgrade", "--to", "v2.0.0"]);
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(fake.deploys().slice(before), ["acme-ore@v2.0.0"]);
  assert.equal(read("ore-install.state.json").installed.version, "v2.0.0");
});

test("upgrade --dry-run changes nothing", async () => {
  const { cli, cloud, dir, read } = await setup();
  assert.equal((await cli(["install"])).code, 0);
  const writes = cloud.writes.length;
  const commands = cloud.commands.length;
  const state = readFileSync(join(dir, "ore-install.state.json"), "utf8");
  const { code, out } = await cli(["upgrade", "--to", "v3.0.0", "--dry-run"]);
  assert.equal(code, 0, out);
  assert.equal(cloud.writes.length, writes);
  assert.equal(cloud.commands.length, commands);
  assert.equal(
    readFileSync(join(dir, "ore-install.state.json"), "utf8"),
    state,
  );
  assert.equal(read("ore-install.json").release.version, "v1.0.0");
  assert.ok(!existsSync(join(dir, ".ore-install", "releases", "v3.0.0")));
  assert.match(
    out,
    /would run \(in .*v3\.0\.0\/ore\): npx --no wrangler deploy/,
  );
});

test("upgrade needs an install and its secrets file", async () => {
  const { cli, dir } = await setup();
  const notInstalled = await cli(["upgrade", "--to", "v2"]);
  assert.equal(notInstalled.code, 2);
  assert.match(notInstalled.out, /run ore-cli install first/);
  assert.equal((await cli(["install"])).code, 0);
  const { rmSync } = await import("node:fs");
  rmSync(join(dir, "ore-install.secrets.json"));
  const missing = await cli(["upgrade", "--to", "v2"]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /restore the file from your backup/);
});

test("install refuses to move an installed release; upgrade does that", async () => {
  const { cli, dir } = await setup();
  assert.equal((await cli(["install"])).code, 0);
  const { writeFileSync } = await import("node:fs");
  const path = join(dir, "ore-install.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.release.version = "v9";
  writeFileSync(path, JSON.stringify(settings));
  const { code, out } = await cli(["install"]);
  assert.equal(code, 2);
  assert.match(out, /ore-cli upgrade --to v9/);
});

test("without a domain, the Workers are on the account's workers.dev subdomain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ore-cli-test-"));
  const fake = fakeCloud();
  let out = "";
  const io = {
    env: { CLOUDFLARE_API_TOKEN: API_TOKEN },
    fetch: fake.fetch,
    runner: fake.runner,
    sleep: async () => {},
    healthIntervalMs: 1000,
    cwd: dir,
    stdout: (/** @type {string} */ t) => (out += t),
    stderr: (/** @type {string} */ t) => (out += t),
  };
  assert.equal(
    await main({
      ...io,
      argv: [
        "init",
        "--account",
        ACCOUNT,
        "--prefix",
        "acme",
        "--release",
        "v1",
      ],
    }),
    0,
  );
  assert.equal(await main({ ...io, argv: ["install", "--wait", "2"] }), 0, out);
  assert.match(
    out,
    /ore is installed: https:\/\/acme-ore\.acme-sub\.workers\.dev/,
  );
  const deploy = JSON.parse(
    readFileSync(
      join(dir, ".ore-install/releases/v1/ore/deploy/acme.json"),
      "utf8",
    ),
  );
  assert.equal(deploy.publicUrl, "https://acme-ore.acme-sub.workers.dev");
  assert.equal(deploy.domain, undefined);
  printed.push(out);
});

test("secrets: made once, added for new features, never replaced", () => {
  const settings = newSettings({
    accountId: ACCOUNT,
    prefix: "acme",
    domain: "git.example.com",
    version: "v1",
  });
  const first = completeSecrets(settings, undefined, {});
  assert.equal(first.added.length, 5);
  const values = new Set([
    ...Object.values(first.secrets.stratadb),
    ...Object.values(first.secrets.ore),
  ]);
  assert.equal(values.size, 5, "all different");
  const ssh = validateSettings({
    ...settings,
    features: { ...settings.features, ssh: true },
    images: { ssh: "docker.io/acme/ore-ssh:1" },
  });
  const second = completeSecrets(ssh, first.secrets, {});
  assert.deepEqual(second.added, [
    "ore.SSH_GATEWAY_SECRET",
    "ore.SSH_HOST_KEY",
  ]);
  assert.equal(second.secrets.ore.ADMIN_TOKEN, first.secrets.ore.ADMIN_TOKEN);
  assert.match(
    second.secrets.ore.SSH_HOST_KEY ?? "",
    /^-----BEGIN PRIVATE KEY-----/,
  );
  const redact = redactor(second.secrets);
  assert.equal(
    redact(`key ${second.secrets.ore.SSH_HOST_KEY}`).includes(
      "PRIVATE KEY-----\n",
    ),
    false,
  );
});

test("the write client sends only its four requests; the read client still refuses writes", async () => {
  /** @type {{ method: string, url: string, body: any }[]} */
  const sent = [];
  /** @type {typeof globalThis.fetch} */
  const fetch = async (input, init) => {
    sent.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: JSON.parse(String(init?.body)),
    });
    return Response.json({ success: true, errors: [], result: {} });
  };
  const write = createWriteApi({
    apiToken: API_TOKEN,
    accountId: ACCOUNT,
    fetch,
  });
  assert.deepEqual(Object.keys(write).sort(), [
    "createBucket",
    "createD1Database",
    "createQueue",
    "putBucketLifecycle",
  ]);
  await write.createQueue("q1");
  await write.createBucket("b-1");
  await write.putBucketLifecycle("b-1", []);
  await write.createD1Database("db1");
  assert.deepEqual(
    sent.map(
      (s) =>
        `${s.method} ${s.url.replace(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`, "")}`,
    ),
    [
      "POST /queues",
      "POST /r2/buckets",
      "PUT /r2/buckets/b-1/lifecycle",
      "POST /d1/database",
    ],
  );
  await assert.rejects(
    () => write.createBucket("../zones"),
    /not a resource name/,
  );
  const read = createApi({ apiToken: API_TOKEN, fetch });
  await assert.rejects(() => read.request("POST", "/accounts"), ReadOnlyError);
});

test("no test printed a secret", () => {
  // Every install above made its own secrets; none is 64 hex characters
  // in the output, which is what a printed token would look like.
  for (const text of printed) assert.doesNotMatch(text, /\b[0-9a-f]{64}\b/);
});
