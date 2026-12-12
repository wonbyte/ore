// `ore-cli install` and `ore-cli upgrade`: set ore up on the user's own
// Cloudflare account from an install settings file, and move it to a new
// release later.
//
// Install, in order, each step safe to run again:
//   1. preflight (main.mjs runs it and stops on a failure);
//   2. resources: the push queue and its dead-letter queue, the R2 buckets
//      (with the 14-day `runs/` lifecycle on ore-ci's), the D1 search
//      database. Each is looked up first and created only when missing;
//      ids go to the state file as they are made;
//   3. secrets, made locally (src/secrets.mjs), stored 0600, never shown;
//   4. the release's source (src/release.mjs);
//   5. deploys, stratadb, then ore-ci (or a placeholder when CI is off:
//      ore's CI service binding needs a Worker of that name), then ore,
//      each with its repository's own generator (scripts/deploy-config.mjs
//      writing .wrangler.<name>.jsonc from deploy/<name>.json) and
//      `wrangler deploy --secrets-file`, and a health check after it.
//
// The state file records a fingerprint of what each Worker was deployed
// with (release, generated settings, secret names); a Worker whose
// fingerprint is unchanged is not deployed again. So a re-run after a
// failure picks up where it stopped, and a re-run after a success changes
// nothing.
//
// Upgrade runs the same steps for a new release (secrets are only ever
// added, for a newly enabled feature, never replaced). Before each deploy
// it reads the Worker's current version; when the health check after the
// deploy fails it rolls that Worker back to it (`wrangler rollback`) and
// stops, leaving the Workers after it on the old release.
//
// A dry run prints every step, request and command, and writes nothing:
// no API writes (src/write-api.mjs's dry-run client), no commands, no
// files. With a token it still reads (preflight and lookups), so the plan
// says what exists already.

import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawError } from "./http.mjs";
import { checkHealth } from "./health.mjs";
import { fetchRelease, prepare, releasePaths } from "./release.mjs";
import {
  completeSecrets,
  readSecrets,
  redactor,
  workerSecrets,
  writeSecrets,
} from "./secrets.mjs";
import {
  STRATADB_LIMITS,
  names,
  readJson,
  writeJsonAtomic,
} from "./settings.mjs";

/** @typedef {import("./settings.mjs").Settings} Settings */
/** @typedef {import("./settings.mjs").Names} Names */
/** @typedef {import("./secrets.mjs").Secrets} Secrets */
/** @typedef {import("./http.mjs").Api} Api */
/** @typedef {import("./write-api.mjs").WriteApi} WriteApi */
/** @typedef {import("./runner.mjs").Runner} Runner */
/** @typedef {import("./health.mjs").HealthOptions} HealthOptions */

/** A step that cannot go on; the message says what to do. */
export class InstallError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "InstallError";
  }
}

/** The lifecycle rule on ore-ci's bucket: run outputs expire after 14 days. */
export const RUNS_LIFECYCLE_RULE = Object.freeze({
  id: "ore-ci-runs-14-days",
  enabled: true,
  conditions: { prefix: "runs/" },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: 14 * 86400 } },
});

/** The placeholder ore-ci Worker deployed while CI is off. */
export const CI_PLACEHOLDER = `// Deployed by ore-cli while CI is off: ore's CI service binding needs a
// Worker of this name. Every call answers 503, which ore reports as CI
// being unavailable. Turning CI on replaces this Worker with ore-ci.
export default {
  fetch() {
    return Response.json(
      { error: "ci_not_installed", message: "CI is not installed on this ore" },
      { status: 503 },
    );
  },
};
`;

/**
 * @typedef {{
 *   version: 1,
 *   workersDevSubdomain?: string,
 *   resources: {
 *     queues: Record<string, string>,
 *     buckets: string[],
 *     lifecycle: string[],
 *     d1: Record<string, string>,
 *   },
 *   deployed: Record<string, { release: string, fingerprint: string, at: string }>,
 *   installed?: { version: string, at: string },
 *   lastUpgrade?: { to: string, at: string, result: string },
 * }} State
 */

/** @returns {State} */
function emptyState() {
  return {
    version: 1,
    resources: { queues: {}, buckets: [], lifecycle: [], d1: {} },
    deployed: {},
  };
}

/**
 * @typedef {{
 *   paths: ReturnType<typeof import("./settings.mjs").installPaths>,
 *   settings: Settings,
 *   env: Record<string, string | undefined>,
 *   api: Api | null,
 *   writeApi: WriteApi,
 *   runner: Runner,
 *   health: HealthOptions,
 *   dryRun: boolean,
 *   out: (text: string) => void,
 *   now?: () => Date,
 * }} Context
 */

/**
 * Everything a run shares: the context plus what it learns on the way.
 */
class Run {
  /**
   * @param {Context} ctx
   * @param {"install" | "upgrade"} mode
   * @param {string} version  the release being deployed
   */
  constructor(ctx, mode, version) {
    this.ctx = ctx;
    this.mode = mode;
    this.version = version;
    this.n = names(ctx.settings);
    this.account = ctx.settings.accountId;
    /** @type {State} */
    this.state = existsSync(ctx.paths.state)
      ? readJson(ctx.paths.state)
      : emptyState();
    /** @type {Secrets | undefined} */
    this.secrets = undefined;
    this.redact = redactor(undefined, [ctx.env.CLOUDFLARE_API_TOKEN]);
    /** @type {{ stratadb: string, ore: string } | undefined} */
    this.origins = undefined;
    /** @type {ReturnType<typeof releasePaths> | undefined} */
    this.release = undefined;
    this.oreBuilt = false;
    /** Directories `npm ci` ran in during this run (for a dry run). */
    /** @type {Set<string>} */
    this.prepared = new Set();
  }

  /** @param {string} line */
  say(line) {
    this.ctx.out(`${this.redact(line)}\n`);
  }

  /** @param {string} title */
  step(title) {
    this.say(`\n== ${title}`);
  }

  now() {
    return (this.ctx.now ?? (() => new Date()))().toISOString();
  }

  save() {
    if (this.ctx.dryRun) return;
    writeJsonAtomic(this.ctx.paths.state, this.state);
  }

  /**
   * A read, shown in a dry run as a request it makes.
   * @param {string} path
   * @param {Record<string, string>} [query]
   */
  async get(path, query) {
    if (!this.ctx.api) return null;
    if (this.ctx.dryRun) {
      const q = query ? `?${new URLSearchParams(query)}` : "";
      this.say(`reads GET ${path}${q}`);
    }
    return this.ctx.api.get(path, query);
  }

  /**
   * Runs a command, or in a dry run says it would.
   * @param {{ command: string, args: string[], cwd: string, what: string }} cmd
   */
  async run({ command, args, cwd, what }) {
    const line = [command, ...args]
      .map((arg) => (/[\s"]/.test(arg) ? JSON.stringify(arg) : arg))
      .join(" ");
    if (this.ctx.dryRun) {
      this.say(`would run (in ${cwd}): ${line}`);
      return;
    }
    this.say(`${what}: ${line}`);
    const result = await this.ctx.runner({
      command,
      args,
      cwd,
      env: {
        ...this.ctx.env,
        CLOUDFLARE_ACCOUNT_ID: this.account,
        WRANGLER_SEND_METRICS: "false",
      },
    });
    if (result.code !== 0) {
      const tail = result.output.trimEnd().split("\n").slice(-30).join("\n");
      throw new InstallError(
        `could not ${what} (${command} exited with ${result.code}):\n${this.redact(tail)}`,
      );
    }
  }

  /**
   * Writes a file, or in a dry run shows it.
   * @param {string} path
   * @param {string} text
   */
  write(path, text) {
    if (this.ctx.dryRun) {
      this.say(`would write ${path}:\n${text.trimEnd()}`);
      return;
    }
    writeFileSync(path, text);
  }

  // Step 1: where the Workers answer.

  async resolveOrigins() {
    const { settings } = this.ctx;
    if (settings.domain !== undefined) {
      this.origins = {
        ore: `https://${settings.domain}`,
        stratadb: `https://${this.n.dbDomain}`,
      };
      return;
    }
    let sub = this.state.workersDevSubdomain;
    if (!sub) {
      const res = await this.get(`/accounts/${this.account}/workers/subdomain`);
      if (res === null) sub = "<your-subdomain>";
      else if (res.ok && typeof res.result?.subdomain === "string") {
        sub = res.result.subdomain;
        this.state.workersDevSubdomain = sub;
        this.save();
      } else {
        throw new InstallError(
          "without a domain, ore is served on workers.dev, and this account has no workers.dev subdomain yet " +
            `(${rawError(res)}). Open Workers & Pages in the dashboard once to pick one, ` +
            `https://dash.cloudflare.com/${this.account}/workers-and-pages, or set a domain.`,
        );
      }
    }
    this.origins = {
      ore: `https://${this.n.oreWorker}.${sub}.workers.dev`,
      stratadb: `https://${this.n.stratadbWorker}.${sub}.workers.dev`,
    };
  }

  // Step 2: resources.

  async ensureResources() {
    this.step("resources");
    await this.ensureQueues();
    await this.ensureBuckets();
    await this.ensureD1();
  }

  async ensureQueues() {
    const wanted = [this.n.pushQueue, this.n.pushDeadLetterQueue];
    /** @type {Map<string, string>} */
    const existing = new Map();
    if (wanted.some((q) => !this.state.resources.queues[q])) {
      for (let page = 1; ; page++) {
        const res = await this.get(`/accounts/${this.account}/queues`, {
          page: String(page),
          per_page: "100",
        });
        if (res === null) break;
        if (!res.ok) throw new InstallError(`listing queues: ${rawError(res)}`);
        for (const q of res.result ?? [])
          existing.set(q.queue_name, q.queue_id);
        const pages = res.resultInfo?.total_pages ?? 1;
        if (page >= pages || !(res.result ?? []).length) break;
      }
    }
    for (const queue of wanted) {
      if (this.state.resources.queues[queue]) {
        this.say(`queue ${queue}: recorded`);
        continue;
      }
      let id = existing.get(queue);
      if (id) this.say(`queue ${queue}: exists`);
      else {
        const res = await this.ctx.writeApi.createQueue(queue);
        if (!res.ok)
          throw new InstallError(`creating queue ${queue}: ${rawError(res)}`);
        id = String(res.result?.queue_id ?? "");
        this.say(
          `queue ${queue}: ${this.ctx.dryRun ? "would be created" : "created"}`,
        );
      }
      if (!this.ctx.dryRun) {
        this.state.resources.queues[queue] = id;
        this.save();
      }
    }
  }

  async ensureBuckets() {
    const { features } = this.ctx.settings;
    const wanted = [
      this.n.backupBucket,
      this.n.lfsBucket,
      ...(features.ci ? [this.n.ciBucket] : []),
    ];
    /** @type {Set<string>} */
    const existing = new Set();
    if (wanted.some((b) => !this.state.resources.buckets.includes(b))) {
      /** @type {string | undefined} */
      let cursor;
      for (;;) {
        const res = await this.get(`/accounts/${this.account}/r2/buckets`, {
          name_contains: this.ctx.settings.prefix,
          per_page: "1000",
          ...(cursor ? { cursor } : {}),
        });
        if (res === null) break;
        if (!res.ok)
          throw new InstallError(`listing R2 buckets: ${rawError(res)}`);
        for (const b of res.result?.buckets ?? []) existing.add(b.name);
        cursor = res.resultInfo?.cursor;
        if (!cursor) break;
      }
    }
    for (const bucket of wanted) {
      if (this.state.resources.buckets.includes(bucket)) {
        this.say(`R2 bucket ${bucket}: recorded`);
      } else {
        if (existing.has(bucket)) this.say(`R2 bucket ${bucket}: exists`);
        else {
          const res = await this.ctx.writeApi.createBucket(bucket);
          if (!res.ok)
            throw new InstallError(
              `creating R2 bucket ${bucket}: ${rawError(res)}`,
            );
          this.say(
            `R2 bucket ${bucket}: ${this.ctx.dryRun ? "would be created" : "created"}`,
          );
        }
        if (!this.ctx.dryRun) {
          this.state.resources.buckets.push(bucket);
          this.save();
        }
      }
    }
    if (features.ci) await this.ensureLifecycle(this.n.ciBucket);
  }

  /** @param {string} bucket */
  async ensureLifecycle(bucket) {
    if (this.state.resources.lifecycle.includes(bucket)) {
      this.say(`R2 bucket ${bucket}: runs/ lifecycle recorded`);
      return;
    }
    const res = await this.get(
      `/accounts/${this.account}/r2/buckets/${bucket}/lifecycle`,
    );
    /** @type {any[]} */
    const rules = res?.ok ? (res.result?.rules ?? []) : [];
    const has = rules.some(
      (r) =>
        r?.enabled &&
        r?.conditions?.prefix === "runs/" &&
        r?.deleteObjectsTransition?.condition?.type === "Age" &&
        r.deleteObjectsTransition.condition.maxAge <= 14 * 86400,
    );
    if (has) this.say(`R2 bucket ${bucket}: runs/ lifecycle exists`);
    else {
      // PUT replaces every rule, so the bucket's other rules go with it.
      const keep = rules.filter((r) => r?.id !== RUNS_LIFECYCLE_RULE.id);
      const put = await this.ctx.writeApi.putBucketLifecycle(bucket, [
        ...keep,
        RUNS_LIFECYCLE_RULE,
      ]);
      if (!put.ok)
        throw new InstallError(
          `setting the lifecycle of ${bucket}: ${rawError(put)}`,
        );
      this.say(
        `R2 bucket ${bucket}: runs/ expire after 14 days (${this.ctx.dryRun ? "would be set" : "set"})`,
      );
    }
    if (!this.ctx.dryRun) {
      this.state.resources.lifecycle.push(bucket);
      this.save();
    }
  }

  async ensureD1() {
    const name = this.n.searchDatabase;
    if (this.state.resources.d1[name]) {
      this.say(`D1 database ${name}: recorded`);
      return;
    }
    const res = await this.get(`/accounts/${this.account}/d1/database`, {
      name,
    });
    if (res && !res.ok)
      throw new InstallError(`listing D1 databases: ${rawError(res)}`);
    const found = (res?.result ?? []).find(
      (/** @type {any} */ db) => db?.name === name,
    );
    let id = found?.uuid;
    if (id) this.say(`D1 database ${name}: exists`);
    else {
      const created = await this.ctx.writeApi.createD1Database(name);
      if (!created.ok)
        throw new InstallError(
          `creating D1 database ${name}: ${rawError(created)}`,
        );
      id = created.result?.uuid;
      this.say(
        `D1 database ${name}: ${this.ctx.dryRun ? "would be created" : "created"}`,
      );
    }
    if (!this.ctx.dryRun) {
      if (typeof id !== "string")
        throw new InstallError(`D1 gave no id for ${name}`);
      this.state.resources.d1[name] = id;
      this.save();
    }
  }

  // Step 3: secrets.

  ensureSecrets() {
    this.step("secrets");
    const path = this.ctx.paths.secrets;
    const existing = readSecrets(path, (line) => this.say(`warning: ${line}`));
    if (this.mode === "upgrade" && !existing) {
      throw new InstallError(
        `${path} is missing. upgrade never makes new secrets for an installed ore: restore the file from your backup.`,
      );
    }
    const { secrets, added, missing } = completeSecrets(
      this.ctx.settings,
      existing,
      this.ctx.env,
    );
    this.secrets = secrets;
    this.redact = redactor(secrets, [this.ctx.env.CLOUDFLARE_API_TOKEN]);
    if (missing.length) {
      throw new InstallError(
        `CI needs an R2 API token for the bucket ${this.n.ciBucket} (Object Read & Write on that bucket only): ` +
          `create one at https://dash.cloudflare.com/${this.account}/r2/api-tokens and run again with ` +
          `${missing.join(" and ")} in the environment. They are stored in the secrets file after that.`,
      );
    }
    if (!added.length) {
      this.say(`secrets: all present in ${path}`);
      return;
    }
    if (this.ctx.dryRun) {
      this.say(
        `would generate ${added.join(", ")} and store them in ${path} (mode 0600)`,
      );
      return;
    }
    writeSecrets(path, secrets);
    this.say(`generated ${added.join(", ")}`);
    this.say(
      `stored in ${path} (mode 0600). Back this file up somewhere safe now: ` +
        "without it, upgrades cannot run and every secret has to be rotated by hand.",
    );
  }

  // Step 4: the release's source.

  async fetchSource() {
    this.step(`release ${this.version}`);
    const { source } = this.ctx.settings.release;
    this.release = await fetchRelease(
      {
        runner: this.ctx.runner,
        env: this.ctx.env,
        dryRun: this.ctx.dryRun,
        say: (line) => this.say(line),
        run: (cmd) => this.run(cmd),
      },
      { source, version: this.version, work: this.ctx.paths.work },
    );
  }

  // Step 5: deploys.

  /** stratadb's deploy/<name>.json. */
  stratadbDeploySettings() {
    const ids = this.ctx.settings.rateLimitNamespaceIds.stratadb;
    return {
      worker: this.n.stratadbWorker,
      ...(this.n.dbDomain ? { domain: this.n.dbDomain } : {}),
      backupBucket: this.n.backupBucket,
      metricsDataset: this.n.metricsDataset,
      rateLimits: Object.fromEntries(
        Object.entries(STRATADB_LIMITS).map(([name, limit]) => [
          name,
          { namespaceId: ids[name], limit },
        ]),
      ),
    };
  }

  /** ore's deploy/<name>.json. */
  oreDeploySettings() {
    const { settings } = this.ctx;
    const n = this.n;
    const f = settings.features;
    return {
      worker: n.oreWorker,
      ...(settings.domain
        ? { domain: settings.domain }
        : { publicUrl: this.origins?.ore }),
      ...(f.sites ? { sites: { zone: n.zone, serve: true } } : {}),
      stratadbWorker: n.stratadbWorker,
      artifactsNamespace: n.artifactsNamespace,
      lfsBucket: n.lfsBucket,
      searchDatabase: {
        name: n.searchDatabase,
        id:
          this.state.resources.d1[n.searchDatabase] ??
          "<id of the new database>",
      },
      pushQueue: n.pushQueue,
      pushDeadLetterQueue: n.pushDeadLetterQueue,
      rateLimitNamespaceIds: settings.rateLimitNamespaceIds.ore,
      ...(f.mail && settings.mail
        ? { mail: { from: settings.mail.from } }
        : {}),
      ...(f.ssh
        ? { ssh: { host: n.sshHost, image: settings.images?.ssh } }
        : {}),
      ci: {
        worker: n.ciWorker,
        workflow: n.workflow,
        bucket: n.ciBucket,
        ...(f.ci && settings.images?.ci ? { image: settings.images.ci } : {}),
      },
    };
  }

  /**
   * @param {unknown} what
   */
  fingerprint(what) {
    return createHash("sha256")
      .update(JSON.stringify(what))
      .digest("hex")
      .slice(0, 32);
  }

  /** @param {Record<string, string>} secrets */
  secretNames(secrets) {
    return Object.keys(secrets).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Writes a Worker's secrets to a private temporary file for the length
   * of `use`. In a dry run nothing is written.
   *
   * @param {Record<string, string>} secrets
   * @param {(path: string) => Promise<void>} use
   */
  async withSecretsFile(secrets, use) {
    if (this.ctx.dryRun) return use("<temporary-0600-secrets-file>");
    const dir = mkdtempSync(join(tmpdir(), "ore-cli-"));
    const path = join(dir, "secrets.json");
    try {
      writeFileSync(path, JSON.stringify(secrets), { mode: 0o600 });
      await use(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The Worker's live version, for a rollback; null when it has none. */
  /** @param {string} worker */
  async liveVersion(worker) {
    const res = await this.get(
      `/accounts/${this.account}/workers/scripts/${worker}/deployments`,
    );
    if (!res || !res.ok) return null;
    const latest = res.result?.deployments?.[0];
    const versions = Array.isArray(latest?.versions) ? latest.versions : [];
    const top = [...versions].sort(
      (a, b) => (b?.percentage ?? 0) - (a?.percentage ?? 0),
    )[0];
    return typeof top?.version_id === "string" ? top.version_id : null;
  }

  /** ore's checkout, configured: dependencies, deploy/<name>.json, generator. */
  async buildOre() {
    if (this.oreBuilt) return;
    const dirs =
      this.release ?? releasePaths(this.ctx.paths.work, this.version);
    const name = this.n.deployment;
    await prepare(this.prepareContext(), [
      { dir: dirs.ore, label: "ore" },
      ...(this.ctx.settings.features.ci
        ? [{ dir: join(dirs.ore, "ci"), label: "ore-ci" }]
        : []),
    ]);
    this.write(
      join(dirs.ore, "deploy", `${name}.json`),
      `${JSON.stringify(this.oreDeploySettings(), null, 2)}\n`,
    );
    await this.run({
      command: "node",
      args: ["scripts/deploy-config.mjs", name],
      cwd: dirs.ore,
      what: "generate ore's Wrangler configurations",
    });
    this.oreBuilt = true;
  }

  prepareContext() {
    return {
      runner: this.ctx.runner,
      env: this.ctx.env,
      dryRun: this.ctx.dryRun,
      say: (/** @type {string} */ line) => this.say(line),
      run: (/** @type {any} */ cmd) => this.run(cmd),
      prepared: this.prepared,
    };
  }

  /**
   * The three units, in deploy order.
   * @returns {Unit[]}
   */
  units() {
    const dirs =
      this.release ?? releasePaths(this.ctx.paths.work, this.version);
    const name = this.n.deployment;
    const config = `.wrangler.${name}.jsonc`;
    const ci = this.ctx.settings.features.ci;
    const secrets = /** @type {Secrets} */ (this.secrets);
    const origins = /** @type {{ stratadb: string, ore: string }} */ (
      this.origins
    );
    const wrangler = ["--no", "wrangler"];

    /** @type {Unit} */
    const stratadb = {
      id: "stratadb",
      worker: this.n.stratadbWorker,
      cwd: dirs.stratadb,
      config: { args: ["-c", config, "--env", name] },
      fingerprint: () =>
        this.fingerprint({
          release: this.version,
          settings: this.stratadbDeploySettings(),
          secrets: this.secretNames(workerSecrets(secrets, "stratadb")),
        }),
      build: async () => {
        await prepare(this.prepareContext(), [
          { dir: dirs.stratadb, label: "stratadb" },
        ]);
        this.write(
          join(dirs.stratadb, "deploy", `${name}.json`),
          `${JSON.stringify(this.stratadbDeploySettings(), null, 2)}\n`,
        );
        await this.run({
          command: "node",
          args: ["scripts/deploy-config.mjs", name],
          cwd: dirs.stratadb,
          what: "generate stratadb's Wrangler configuration",
        });
      },
      deploy: () =>
        this.withSecretsFile(workerSecrets(secrets, "stratadb"), (file) =>
          this.run({
            command: "npx",
            args: [
              ...wrangler,
              "deploy",
              "-c",
              config,
              "--env",
              name,
              "--secrets-file",
              file,
            ],
            cwd: dirs.stratadb,
            what: `deploy ${this.n.stratadbWorker}`,
          }),
        ),
      health: [["stratadb", origins.stratadb]],
    };

    /** @type {Unit} */
    const oreCi = ci
      ? {
          id: "ore-ci",
          worker: this.n.ciWorker,
          cwd: join(dirs.ore, "ci"),
          config: { args: ["-c", config, "--env", name] },
          fingerprint: () =>
            this.fingerprint({
              release: this.version,
              settings: this.oreDeploySettings(),
              secrets: this.secretNames(workerSecrets(secrets, "ci")),
            }),
          build: () => this.buildOre(),
          deploy: () =>
            this.withSecretsFile(workerSecrets(secrets, "ci"), (file) =>
              this.run({
                command: "npx",
                args: [
                  ...wrangler,
                  "deploy",
                  "-c",
                  config,
                  "--env",
                  name,
                  "--secrets-file",
                  file,
                  "--var",
                  `CLOUDFLARE_ACCOUNT_ID:${this.account}`,
                ],
                cwd: join(dirs.ore, "ci"),
                what: `deploy ${this.n.ciWorker}`,
              }),
            ),
          // ore-ci has no public route; ore's checks cover the binding.
          health: [],
        }
      : this.placeholderUnit(dirs.ore);

    /** @type {Unit} */
    const ore = {
      id: "ore",
      worker: this.n.oreWorker,
      cwd: dirs.ore,
      config: { args: ["-c", config, "--env", name] },
      fingerprint: () =>
        this.fingerprint({
          release: this.version,
          settings: this.oreDeploySettings(),
          secrets: this.secretNames(workerSecrets(secrets, "ore")),
        }),
      build: async () => {
        await this.buildOre();
        await this.run({
          command: "npm",
          args: ["run", "--silent", "build:ui"],
          cwd: dirs.ore,
          what: "build ore's web UI",
        });
      },
      deploy: async () => {
        // As scripts/deploy.sh does: the browser bundle is named by a hash
        // of its bytes (src/ui/assets.ts).
        const assetVersion = this.ctx.dryRun
          ? "<hash-of-the-ui-bundle>"
          : createHash("sha256")
              .update(readFileSync(join(dirs.ore, "public/ui/client.js")))
              .update(readFileSync(join(dirs.ore, "public/ui/style.css")))
              .digest("hex")
              .slice(0, 16);
        await this.withSecretsFile(workerSecrets(secrets, "ore"), (file) =>
          this.run({
            command: "npx",
            args: [
              ...wrangler,
              "deploy",
              "-c",
              config,
              "--env",
              name,
              "--secrets-file",
              file,
              "--define",
              `ASSET_VERSION:'${assetVersion}'`,
            ],
            cwd: dirs.ore,
            what: `deploy ${this.n.oreWorker}`,
          }),
        );
      },
      health: [
        ["ore", origins.ore],
        ["ore-status", origins.ore],
      ],
    };
    return [stratadb, oreCi, ore];
  }

  /**
   * The stand-in ore-ci while CI is off. Its fingerprint ignores the
   * release, so upgrades leave it alone.
   * @param {string} oreDir  for the wrangler it runs
   * @returns {Unit}
   */
  placeholderUnit(oreDir) {
    const dir = join(this.ctx.paths.work, "ci-placeholder");
    const config = join(dir, "wrangler.json");
    const wranglerConfig = {
      name: this.n.ciWorker,
      main: "index.mjs",
      compatibility_date: "2026-01-01",
      workers_dev: false,
      preview_urls: false,
    };
    return {
      id: "ore-ci",
      worker: this.n.ciWorker,
      cwd: oreDir,
      config: { args: ["-c", config] },
      fingerprint: () =>
        this.fingerprint({
          placeholder: CI_PLACEHOLDER,
          config: wranglerConfig,
        }),
      build: async () => {
        await prepare(this.prepareContext(), [{ dir: oreDir, label: "ore" }]);
        if (!this.ctx.dryRun) mkdirSync(dir, { recursive: true });
        this.write(join(dir, "index.mjs"), CI_PLACEHOLDER);
        this.write(config, `${JSON.stringify(wranglerConfig, null, 2)}\n`);
      },
      deploy: () =>
        this.run({
          command: "npx",
          args: ["--no", "wrangler", "deploy", "-c", config],
          cwd: oreDir,
          what: `deploy the CI placeholder ${this.n.ciWorker}`,
        }),
      health: [],
    };
  }

  /**
   * Deploys one unit unless its fingerprint is unchanged, then checks it.
   * On an upgrade, a failed check rolls it back to the version it had.
   *
   * @param {Unit} unit
   */
  async deployUnit(unit) {
    this.step(`${unit.id} (${unit.worker})`);
    const fingerprint = unit.fingerprint();
    const recorded = this.state.deployed[unit.id];
    const unchanged = recorded?.fingerprint === fingerprint;
    /** @type {string | null} */
    let previous = null;
    if (unchanged) {
      this.say(
        `${unit.worker}: already deployed with these settings (${recorded.release}), not deploying again`,
      );
    } else {
      if (this.mode === "upgrade") {
        previous = await this.liveVersion(unit.worker);
        this.say(`${unit.worker}: live version ${previous ?? "unknown"}`);
      }
      await unit.build();
      await unit.deploy();
    }
    const failure = await this.checkUnit(unit);
    if (failure) {
      if (unchanged || this.mode === "install") {
        throw new InstallError(
          `${unit.worker} is not healthy: ${failure}. ` +
            (this.mode === "install"
              ? "Fix the cause and run ore-cli install again; it resumes here."
              : "It was not changed by this upgrade."),
        );
      }
      this.state.lastUpgrade = {
        to: this.version,
        at: this.now(),
        result: `${unit.id} failed its health check`,
      };
      if (!previous) {
        this.save();
        throw new InstallError(
          `${unit.worker} is not healthy after the upgrade (${failure}), and its previous version is unknown, so it was not rolled back. ` +
            `Roll it back in the dashboard (Workers > ${unit.worker} > Deployments) or with wrangler rollback.`,
        );
      }
      await this.run({
        command: "npx",
        args: [
          "--no",
          "wrangler",
          "rollback",
          previous,
          ...unit.config.args,
          "--message",
          `ore-cli: health check failed after upgrading to ${this.version}`,
          "--yes",
        ],
        cwd: unit.cwd,
        what: `roll ${unit.worker} back to ${previous}`,
      });
      this.state.lastUpgrade.result += `; rolled back to ${previous}`;
      this.save();
      const after = this.ctx.dryRun ? null : await this.checkUnit(unit);
      throw new InstallError(
        `${unit.worker} failed its health check after the upgrade (${failure}) and was rolled back to ${previous}` +
          (after ? `, but it is still not healthy (${after})` : "") +
          `. The upgrade stopped there: the Workers after it are on the old release. Nothing else changed.`,
      );
    }
    if (!unchanged && !this.ctx.dryRun) {
      this.state.deployed[unit.id] = {
        release: this.version,
        fingerprint,
        at: this.now(),
      };
      this.save();
    }
  }

  /**
   * @param {Unit} unit
   * @returns {Promise<string | null>}  what failed, or null
   */
  async checkUnit(unit) {
    for (const [kind, origin] of unit.health) {
      const url = new URL(
        kind === "ore-status" ? "/api/status" : "/health",
        origin,
      );
      if (this.ctx.dryRun) {
        this.say(`would check GET ${url}`);
        continue;
      }
      const result = await checkHealth(this.ctx.health, kind, origin);
      this.say(
        `GET ${url}: ${result.ok ? result.detail : `failed, ${result.detail}`}`,
      );
      if (result.warning) this.say(`  note: ${result.warning}`);
      if (!result.ok) return `GET ${url}: ${result.detail}`;
    }
    return null;
  }

  async deployAll() {
    for (const unit of this.units()) await this.deployUnit(unit);
  }
}

/**
 * @typedef {{
 *   id: string,
 *   worker: string,
 *   cwd: string,
 *   config: { args: string[] },
 *   fingerprint: () => string,
 *   build: () => Promise<void>,
 *   deploy: () => Promise<void>,
 *   health: [import("./health.mjs").HealthKind, string][],
 * }} Unit
 */

/**
 * `ore-cli install`, after preflight passed.
 * @param {Context} ctx
 * @returns {Promise<number>}
 */
export async function install(ctx) {
  const version = ctx.settings.release.version;
  const run = new Run(ctx, "install", version);
  if (run.state.installed && run.state.installed.version !== version) {
    run.say(
      `ore ${run.state.installed.version} is installed; to move to ${version}, run ore-cli upgrade --to ${version}.`,
    );
    return 2;
  }
  return guarded(run, async () => {
    run.say(
      `${ctx.dryRun ? "Dry run: nothing will be changed. " : ""}Installing ore ${version} as ${run.n.oreWorker}, ${run.n.ciWorker} and ${run.n.stratadbWorker}.`,
    );
    await run.resolveOrigins();
    await run.ensureResources();
    run.ensureSecrets();
    await run.fetchSource();
    await run.deployAll();
    if (!ctx.dryRun) {
      run.state.installed = run.state.installed ?? { version, at: run.now() };
      run.save();
    }
    finished(run);
    return 0;
  });
}

/**
 * `ore-cli upgrade`, after preflight passed.
 * @param {Context} ctx
 * @param {{ to?: string }} options
 * @returns {Promise<number>}
 */
export async function upgrade(ctx, { to }) {
  const version = to ?? ctx.settings.release.version;
  const run = new Run(ctx, "upgrade", version);
  if (!run.state.installed) {
    run.say(
      "ore is not installed from this settings file yet: run ore-cli install first.",
    );
    return 2;
  }
  return guarded(run, async () => {
    run.say(
      `${ctx.dryRun ? "Dry run: nothing will be changed. " : ""}Upgrading ore from ${run.state.installed?.version} to ${version}: stratadb, then ore-ci, then ore.`,
    );
    await run.resolveOrigins();
    await run.ensureResources();
    run.ensureSecrets();
    await run.fetchSource();
    await run.deployAll();
    if (!ctx.dryRun) {
      run.state.installed = { version, at: run.now() };
      run.state.lastUpgrade = { to: version, at: run.now(), result: "ok" };
      run.save();
      const settings = {
        ...ctx.settings,
        release: { ...ctx.settings.release, version },
      };
      writeJsonAtomic(ctx.paths.settings, settings);
    }
    run.say(
      `\n${ctx.dryRun ? "Dry run done: nothing was changed." : `ore is on ${version}: ${run.origins?.ore}`}`,
    );
    return 0;
  });
}

/**
 * @param {Run} run
 * @param {() => Promise<number>} body
 */
async function guarded(run, body) {
  try {
    return await body();
  } catch (err) {
    if (!(err instanceof InstallError)) throw err;
    run.say(`\nStopped: ${err.message}`);
    if (!run.ctx.dryRun) {
      run.say(
        `What is done is recorded in ${run.ctx.paths.state}; running the same command again carries on from here.`,
      );
    }
    return 1;
  }
}

/** The closing words of an install: where ore is and what to do next. */
/** @param {Run} run */
function finished(run) {
  const { settings, paths, dryRun } = run.ctx;
  const url = run.origins?.ore;
  if (dryRun) {
    run.say("\nDry run done: nothing was changed.");
    return;
  }
  const secrets = paths.secrets;
  run.say(`
ore is installed: ${url}

Secrets are in ${secrets} (mode 0600). Back it up now, somewhere safe.

ore starts with no accounts. To make yours, the first site administrator:

  export ADMIN_TOKEN="$(node -p 'require(process.argv[1]).ore.ADMIN_TOKEN' ${secrets})"
  curl -sS -X POST ${url}/api/invites -H "authorization: Bearer $ADMIN_TOKEN" \\
    -H "content-type: application/json" -d '{"note":"first administrator"}'

Open the "url" it answers with (shown once), pick a username and create the
account: you are signed in, with a first token. Then make it a site
administrator:

  curl -sS -X PATCH ${url}/api/admin/users/<your-username> -H "authorization: Bearer $ADMIN_TOKEN" \\
    -H "content-type: application/json" -d '{"siteAdmin":true}'`);
  /** @type {string[]} */
  const todo = [];
  if (settings.features.mail)
    todo.push(
      `onboard the domain of ${settings.mail?.from} to Email Service (Email > Email Sending in the dashboard)`,
    );
  if (settings.features.ssh)
    todo.push(
      `create a Spectrum app: ${run.n.sshHost} TCP port 22 to the Worker ${run.n.oreWorker} (Pro or Business zone, Spectrum add-on)`,
    );
  if (settings.features.sites)
    todo.push(
      `for static sites, a proxied wildcard DNS record *.${run.n.zone} and routes with no Worker for the zone's other hosts (docs/runbook.md, "Static sites")`,
    );
  if (!settings.features.ci)
    todo.push(
      "CI is off: ore-ci is a placeholder until ore publishes its container images (roadmap 8e)",
    );
  todo.push(
    "optional: a GitHub OAuth app for signing in with GitHub, callback " +
      `${url}/login/oauth/callback` +
      " (cli/README.md)",
  );
  run.say(`\nStill to do by hand:\n${todo.map((t) => `  - ${t}`).join("\n")}`);
}
