// Writes the Wrangler configurations of one deployment, ore's and
// ore-ci's (and the install site's, when the settings have one), from its
// settings file, and prints the paths it wrote.
//
//   node scripts/deploy-config.mjs <name>     reads deploy/<name>.json
//
// wrangler.jsonc and ci/wrangler.jsonc stay the local development and test
// configurations, and everything a deployment shares with them (code,
// compatibility date, Durable Object classes, cron, queue and Workflow
// tuning, rate limits, required secrets, the bindings themselves) comes
// from there. A settings file holds only what differs per deployment and
// per Cloudflare account: the Workers' names, the custom domain, the names
// (and optionally the D1 id) of the resources the Workers bind, the rate
// limit namespace ids, the container images, and the optional parts (mail,
// SSH, static sites). docs/development.md, "Install on your own account",
// describes each field.
//
// The outputs are .wrangler.<name>.jsonc next to wrangler.jsonc and
// ci/.wrangler.<name>.jsonc next to ci/wrangler.jsonc, and with an
// "install" block install/.wrangler.<name>.jsonc (all ignored by
// git), so that paths in them resolve as they do in the files they copy:
// each is a copy with one environment, <name>, holding the deployment.
// Deploy them with `wrangler deploy -c <file> --env <name>`
// (scripts/deploy.sh does, for ore and ore-ci only: the install site is
// deployed by hand, see install/README.md). An environment rather than a flat file keeps
// what Wrangler sends identical to the "env" blocks this replaced, down to
// the Workers' cf:service and cf:environment tags.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { imageTag } from "./image-tag.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Where the generated configurations of deployment `name` are written. */
export function configPaths(name) {
  return {
    ore: join(ROOT, `.wrangler.${name}.jsonc`),
    ci: join(ROOT, "ci", `.wrangler.${name}.jsonc`),
    install: join(ROOT, "install", `.wrangler.${name}.jsonc`),
  };
}

/** Reads deploy/<name>.json. */
export function readSettings(name) {
  checkName(name);
  const path = join(ROOT, "deploy", `${name}.json`);
  if (!existsSync(path)) throw new Error(`deploy/${name}.json does not exist`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function checkName(name) {
  if (typeof name !== "string" || !/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`${name} is not a settings name (deploy/<name>.json)`);
  }
}

/**
 * wrangler.jsonc, ci/wrangler.jsonc and install/wrangler.jsonc as written
 * (comments removed).
 */
export async function readBaseConfigs() {
  const { experimental_readRawConfig } = await import("wrangler");
  const read = (path) =>
    experimental_readRawConfig({ config: join(ROOT, path) }).rawConfig;
  return {
    ore: read("wrangler.jsonc"),
    ci: read("ci/wrangler.jsonc"),
    install: read("install/wrangler.jsonc"),
  };
}

/**
 * Top-level fields an environment inherits, so they are not repeated in
 * it. Everything else (bindings, vars, secrets, cron) is copied into the
 * environment, because Wrangler does not inherit bindings.
 */
const INHERITED = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "observability",
  "assets",
  "env",
]);

const FIELDS = {
  "": [
    "worker",
    "domain",
    "publicUrl",
    "sites",
    "stratadbWorker",
    "artifactsNamespace",
    "lfsBucket",
    "searchDatabase",
    "pushQueue",
    "pushDeadLetterQueue",
    "rateLimitNamespaceIds",
    "featuredRepos",
    "mail",
    "ssh",
    "ci",
    "install",
  ],
  sites: ["zone", "serve"],
  searchDatabase: ["name", "id"],
  mail: ["from"],
  ssh: ["host", "image", "instances", "connections"],
  ci: ["worker", "workflow", "bucket", "image"],
  install: ["worker", "zone"],
};

const WORKER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const QUEUE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const D1_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The deployment's configurations: wrangler.jsonc and ci/wrangler.jsonc,
 * each with one environment, `name`, that has the settings in place of the
 * local names, and install/wrangler.jsonc the same way when the settings
 * have an "install" block (otherwise `install` is undefined). Throws on a
 * settings file with a missing, unknown or malformed field.
 */
export function renderConfigs(bases, settings, name) {
  const fail = (message) => {
    throw new Error(`deploy settings: ${message}`);
  };
  checkName(name);
  const s = settings ?? {};
  for (const [group, fields] of Object.entries(FIELDS)) {
    const object = group === "" ? s : s[group];
    if (object === undefined) continue;
    if (typeof object !== "object" || object === null || Array.isArray(object))
      fail(`${group} must be an object`);
    for (const field of Object.keys(object)) {
      if (!fields.includes(field))
        fail(`unknown field "${group ? `${group}.` : ""}${field}"`);
    }
  }
  const matches = (field, value, pattern, what) => {
    if (typeof value !== "string" || !pattern.test(value))
      fail(`${field} must be ${what}`);
    return value;
  };
  const optional = (value, check) =>
    value === undefined ? undefined : check(value);
  const positive = (field, value) => {
    if (!Number.isInteger(value) || value < 1)
      fail(`${field} must be a positive integer`);
    return value;
  };
  const workerName = "a Worker name (lowercase letters, digits, hyphens)";

  const worker = matches("worker", s.worker, WORKER, workerName);
  const ci = s.ci ?? fail("ci is required");
  const ciWorker = matches("ci.worker", ci.worker, WORKER, workerName);
  const stratadb = matches(
    "stratadbWorker",
    s.stratadbWorker,
    WORKER,
    workerName,
  );
  if (new Set([worker, ciWorker, stratadb]).size !== 3) {
    fail("worker, ci.worker and stratadbWorker must be three different names");
  }
  const installWorker = optional(s.install, (value) => {
    const name = matches("install.worker", value.worker, WORKER, workerName);
    if ([worker, ciWorker, stratadb].includes(name)) {
      fail(
        "install.worker must differ from worker, ci.worker and stratadbWorker",
      );
    }
    return name;
  });
  const domain = optional(s.domain, (value) =>
    matches("domain", value, HOST, "a host name such as git.example.com"),
  );
  let publicUrl;
  if (domain === undefined) {
    publicUrl = matches(
      "publicUrl",
      s.publicUrl,
      /^https:\/\/[a-z0-9.-]+$/,
      "the Worker's https:// address (no path) when domain is not set",
    );
  } else if (s.publicUrl !== undefined) {
    fail("publicUrl is https://<domain> when domain is set; leave it out");
  } else publicUrl = `https://${domain}`;
  // The install site is served under ore's domain, on the zone that holds it.
  const installZone = optional(s.install, (value) => {
    if (domain === undefined)
      fail("install needs domain: it is served at <domain>/install");
    const zone = matches(
      "install.zone",
      value.zone,
      HOST,
      "a zone such as example.com",
    );
    if (domain !== zone && !domain.endsWith(`.${zone}`)) {
      fail(`install.zone must be the zone that holds ${domain}`);
    }
    return zone;
  });
  const sites = optional(s.sites, (value) => ({
    zone: matches("sites.zone", value.zone, HOST, "a zone such as example.com"),
    serve:
      typeof value.serve === "boolean"
        ? value.serve
        : fail("sites.serve must be true or false"),
  }));
  const namespace = matches(
    "artifactsNamespace",
    s.artifactsNamespace,
    WORKER,
    "an Artifacts namespace name (lowercase letters, digits, hyphens)",
  );
  const lfsBucket = matches(
    "lfsBucket",
    s.lfsBucket,
    BUCKET,
    "an R2 bucket name (3-63 of a-z, 0-9, -)",
  );
  const ciBucket = matches(
    "ci.bucket",
    ci.bucket,
    BUCKET,
    "an R2 bucket name (3-63 of a-z, 0-9, -)",
  );
  if (lfsBucket === ciBucket) fail("lfsBucket and ci.bucket must differ");
  const search = s.searchDatabase ?? fail("searchDatabase is required");
  const searchName = matches(
    "searchDatabase.name",
    search.name,
    D1_NAME,
    "a D1 database name",
  );
  const searchId = optional(search.id, (value) =>
    matches("searchDatabase.id", value, UUID, "a D1 database id (a UUID)"),
  );
  const queue = matches("pushQueue", s.pushQueue, QUEUE, "a queue name");
  const dlq = matches(
    "pushDeadLetterQueue",
    s.pushDeadLetterQueue,
    QUEUE,
    "a queue name",
  );
  if (queue === dlq) fail("pushQueue and pushDeadLetterQueue must differ");
  const workflow = matches(
    "ci.workflow",
    ci.workflow,
    WORKER,
    "a Workflow name (lowercase letters, digits, hyphens)",
  );
  const ciImage =
    optional(ci.image, (value) =>
      matches("ci.image", value, /^\S+$/, "a container image reference"),
    ) ?? `registry.cloudflare.com/ore-ci:${imageTag("ci")}`;
  const featured = optional(s.featuredRepos, (value) => {
    const repos = typeof value === "string" ? value.split(" ") : [];
    if (
      repos.length < 1 ||
      repos.length > 6 ||
      !repos.every((r) => REPO.test(r))
    )
      fail('featuredRepos must be up to six "owner/name", separated by spaces');
    return value;
  });
  const mailFrom = optional(s.mail, (value) =>
    matches(
      "mail.from",
      value.from,
      /^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/,
      "an email address on a domain onboarded to Email Service",
    ),
  );
  const ssh = optional(s.ssh, (value) => ({
    host: matches("ssh.host", value.host, HOST, "a host name"),
    image:
      optional(value.image, (image) =>
        matches("ssh.image", image, /^\S+$/, "a container image reference"),
      ) ?? `registry.cloudflare.com/ore-ssh:${imageTag("ssh")}`,
    instances: positive("ssh.instances", value.instances ?? 4),
    connections: positive("ssh.connections", value.connections ?? 40),
  }));

  const ids =
    s.rateLimitNamespaceIds ?? fail("rateLimitNamespaceIds is required");
  const { ore: base, ci: ciBase } = bases;
  const limitNames = base.ratelimits.map((limit) => limit.name);
  const seen = new Set();
  for (const limit of limitNames) {
    const id = ids[limit];
    if (typeof id !== "string" || !/^[1-9][0-9]*$/.test(id)) {
      fail(`rateLimitNamespaceIds.${limit} must be a positive integer string`);
    }
    if (seen.has(id)) fail(`rateLimitNamespaceIds: ${id} is used twice`);
    seen.add(id);
  }
  for (const limit of Object.keys(ids)) {
    if (!limitNames.includes(limit)) {
      fail(
        `rateLimitNamespaceIds.${limit} is not a rate limit in wrangler.jsonc`,
      );
    }
  }

  const copied = (config) =>
    Object.fromEntries(
      Object.entries(config).filter(([key]) => !INHERITED.has(key)),
    );
  const { PUBLIC_URL: _local, ...sharedVars } = base.vars;

  const ore = {
    name: worker,
    ...copied(base),
    // Without a custom domain the Worker is on workers.dev.
    ...(domain === undefined
      ? { workers_dev: true }
      : {
          routes: [
            { pattern: domain, custom_domain: true },
            // Static sites (docs/how-it-works.md, "Static sites"): every
            // other host of the zone, behind a proxied wildcard DNS
            // record. A route outranks a Custom Domain, so the zone's
            // other Workers keep their hosts with routes of their own
            // (docs/runbook.md).
            ...(sites === undefined
              ? []
              : [{ pattern: `*.${sites.zone}/*`, zone_name: sites.zone }]),
          ],
          workers_dev: false,
        }),
    artifacts: base.artifacts.map(({ remote: _remote, ...each }) => ({
      ...each,
      namespace,
    })),
    r2_buckets: base.r2_buckets.map((each) => ({
      ...each,
      bucket_name: lfsBucket,
    })),
    // Without an id, Wrangler creates the database on the first deploy and
    // finds it again through the deployed Worker's bindings.
    d1_databases: base.d1_databases.map(
      ({ database_id: _placeholder, ...each }) => ({
        ...each,
        database_name: searchName,
        ...(searchId === undefined ? {} : { database_id: searchId }),
      }),
    ),
    services: base.services.map((each) => ({
      ...each,
      service:
        { STRATADB: stratadb, CI: ciWorker }[each.binding] ??
        fail(`wrangler.jsonc has an unknown service binding ${each.binding}`),
    })),
    // The SSH gateway (docs/how-it-works.md, "SSH gateway"): Spectrum sends
    // port 22 of ssh.host to the Worker's connect handler, which passes
    // each connection to an SshGateway container, one per gateway in the
    // pool.
    ...(ssh === undefined
      ? {}
      : {
          containers: [
            {
              class_name: "SshGateway",
              image: ssh.image,
              max_instances: ssh.instances,
              instance_type: "basic",
            },
          ],
        }),
    durable_objects: {
      bindings: [
        ...base.durable_objects.bindings,
        ...(ssh === undefined
          ? []
          : [{ name: "SSH_GATEWAY_CONTAINER", class_name: "SshGateway" }]),
      ],
    },
    ratelimits: base.ratelimits.map((limit) => ({
      ...limit,
      namespace_id: ids[limit.name],
    })),
    exports: {
      ...base.exports,
      ...(ssh === undefined
        ? {}
        : { SshGateway: { type: "durable-object", storage: "sqlite" } }),
    },
    queues: {
      producers: base.queues.producers.map((each) => ({ ...each, queue })),
      consumers: base.queues.consumers.map((each) => ({
        ...each,
        queue,
        dead_letter_queue: dlq,
      })),
    },
    ...(mailFrom === undefined ? {} : { send_email: [{ name: "EMAIL" }] }),
    vars: {
      PUBLIC_URL: publicUrl,
      ...(mailFrom === undefined ? {} : { MAIL_FROM: mailFrom }),
      ...(featured === undefined ? {} : { FEATURED_REPOS: featured }),
      ...(sites?.serve ? { SITES_DOMAIN: sites.zone } : {}),
      ...sharedVars,
      ...(ssh === undefined
        ? {}
        : {
            SSH_GATEWAY: "on",
            SSH_HOST: ssh.host,
            SSH_GATEWAY_INSTANCES: String(ssh.instances),
            SSH_GATEWAY_CONNECTIONS: String(ssh.connections),
          }),
    },
  };

  const ciEnv = {
    name: ciWorker,
    ...copied(ciBase),
    artifacts: ciBase.artifacts.map(({ remote: _remote, ...each }) => ({
      ...each,
      namespace,
    })),
    workflows: ciBase.workflows.map((each) => ({ ...each, name: workflow })),
    containers: ciBase.containers.map((each) => ({ ...each, image: ciImage })),
    r2_buckets: ciBase.r2_buckets.map((each) => ({
      ...each,
      bucket_name: ciBucket,
    })),
    services: ciBase.services.map((each) => ({
      ...each,
      service:
        { ORE: worker }[each.binding] ??
        fail(
          `ci/wrangler.jsonc has an unknown service binding ${each.binding}`,
        ),
    })),
    vars: {
      ...ciBase.vars,
      ARTIFACTS_NAMESPACE: namespace,
      BACKUP_BUCKET_NAME: ciBucket,
    },
  };

  // The install site (install/README.md): exactly /install and the paths
  // below it on ore's domain. Two routes, not `/install*`, so that ore keeps
  // every other path (an owner named "installer", say); "install" itself is
  // a reserved owner name (src/catalog/model.ts).
  const installBase = bases.install;
  const installEnv =
    installWorker === undefined
      ? undefined
      : {
          name: installWorker,
          ...copied(installBase),
          routes: [
            { pattern: `${domain}/install`, zone_name: installZone },
            { pattern: `${domain}/install/*`, zone_name: installZone },
          ],
          workers_dev: false,
        };

  return {
    ore: { ...base, env: { [name]: ore } },
    ci: { ...ciBase, env: { [name]: ciEnv } },
    install:
      installEnv === undefined
        ? undefined
        : { ...installBase, env: { [name]: installEnv } },
  };
}

/**
 * Writes the configurations and returns their paths; `install` only when
 * the settings have an install site.
 */
export async function writeConfigs(name) {
  const configs = renderConfigs(
    await readBaseConfigs(),
    readSettings(name),
    name,
  );
  const { install, ...paths } = configPaths(name);
  if (configs.install !== undefined) paths.install = install;
  for (const [which, source] of [
    ["ore", "wrangler.jsonc"],
    ["ci", "ci/wrangler.jsonc"],
    ["install", "install/wrangler.jsonc"],
  ]) {
    if (configs[which] === undefined) continue;
    writeFileSync(
      paths[which],
      `// Generated by scripts/deploy-config.mjs from deploy/${name}.json and\n` +
        `// ${source}. Do not edit: change those and run it again.\n` +
        `${JSON.stringify(configs[which], null, 2)}\n`,
    );
  }
  return paths;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  if (!name) {
    console.error("usage: node scripts/deploy-config.mjs <name>");
    process.exit(2);
  }
  try {
    const paths = await writeConfigs(name);
    console.log(paths.ore);
    console.log(paths.ci);
    if (paths.install) console.log(paths.install);
  } catch (error) {
    console.error(`deploy-config: ${error.message}`);
    process.exit(2);
  }
}
