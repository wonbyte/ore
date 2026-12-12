// The install settings file (`ore-install.json`), written by `ore-cli init`
// and read by `install` and `upgrade`, and the names everything else is
// derived from. The file holds no secret: those live in the secrets file
// next to it (src/secrets.mjs), and what an install created (ids, deployed
// versions) in the state file (src/state.mjs).
//
// A settings file:
//
//   {
//     "version": 1,
//     "accountId": "<32 hex>",
//     "prefix": "acme",                  every resource is named <prefix>-...
//     "domain": "git.example.com",       optional; without it, workers.dev
//     "dbDomain": "db.example.com",      optional; derived from domain
//     "zone": "example.com",             optional; derived from domain
//     "features": { "ci": false, "mail": false, "ssh": false, "sites": false },
//     "mail": { "from": "ore@example.com" },          with features.mail
//     "images": { "ci": "...", "ssh": "..." },        with features.ci / ssh
//     "rateLimitNamespaceIds": {
//       "stratadb": { "RATE_LIMITER": "...", "CALLER_RATE_LIMITER": "..." },
//       "ore": { "RATE_SIGNIN": "...", "RATE_TOKEN": "...", "RATE_ANON": "..." }
//     },
//     "release": {
//       "version": "v1.2.0",
//       "source": { "type": "git", "ore": "<url>", "stratadb": "<url>" }
//     }
//   }

import { randomInt } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const SETTINGS_FILE = "ore-install.json";

/** Where ore and stratadb are fetched from unless the settings say. */
export const DEFAULT_SOURCE = Object.freeze({
  type: "git",
  ore: "https://git.wonbyte.dev/wonbyte/ore.git",
  stratadb: "https://git.wonbyte.dev/wonbyte/stratadb.git",
});

/** The rate limits each Worker's wrangler.jsonc declares. */
export const RATE_LIMITS = Object.freeze({
  stratadb: ["RATE_LIMITER", "CALLER_RATE_LIMITER"],
  ore: ["RATE_SIGNIN", "RATE_TOKEN", "RATE_ANON"],
});

/** stratadb's per-key request limits (its deploy/example.json). */
export const STRATADB_LIMITS = Object.freeze({
  RATE_LIMITER: 600,
  CALLER_RATE_LIMITER: 6000,
});

/**
 * Rate limit namespace ids are unique per account and Cloudflare has no
 * API that lists them, so an install draws them from a range far above
 * the small numbers people pick by hand.
 */
export const RATE_LIMIT_ID_RANGE = Object.freeze(
  /** @type {const} */ ([1_000_000_000, 2_147_483_647]),
);

const FEATURES = ["ci", "mail", "ssh", "sites"];
const PREFIX = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const HOST =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,99}$/;
const IMAGE = /^[a-z0-9][^\s]{0,254}$/;

/** A settings file that cannot be used, with every reason. */
export class SettingsError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`install settings: ${problems.join("; ")}`);
    this.name = "SettingsError";
    this.problems = problems;
  }
}

/**
 * @typedef {{ ci: boolean, mail: boolean, ssh: boolean, sites: boolean }} Features
 * @typedef {{ type: "git" | "dir", ore: string, stratadb: string }} Source
 * @typedef {{
 *   version: 1,
 *   accountId: string,
 *   prefix: string,
 *   domain?: string,
 *   dbDomain?: string,
 *   zone?: string,
 *   features: Features,
 *   mail?: { from: string },
 *   images?: { ci?: string, ssh?: string },
 *   rateLimitNamespaceIds: {
 *     stratadb: Record<string, string>,
 *     ore: Record<string, string>,
 *   },
 *   release: { version: string, source: Source },
 * }} Settings
 */

/**
 * The parent domain of a host: `git.example.com` -> `example.com`. A host
 * of two labels is its own parent.
 * @param {string} host
 */
export function parentDomain(host) {
  const labels = host.split(".");
  return labels.length > 2 ? labels.slice(1).join(".") : host;
}

/**
 * Fresh rate limit namespace ids, all different.
 * @param {(min: number, max: number) => number} [draw]
 */
export function newRateLimitIds(draw = randomInt) {
  const used = new Set();
  const next = () => {
    for (;;) {
      const id = String(draw(RATE_LIMIT_ID_RANGE[0], RATE_LIMIT_ID_RANGE[1]));
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
  };
  return {
    stratadb: Object.fromEntries(RATE_LIMITS.stratadb.map((n) => [n, next()])),
    ore: Object.fromEntries(RATE_LIMITS.ore.map((n) => [n, next()])),
  };
}

/**
 * A new settings file from `ore-cli init`'s answers; validated.
 *
 * @param {{
 *   accountId: string,
 *   prefix: string,
 *   domain?: string,
 *   features?: Partial<Features>,
 *   mailFrom?: string,
 *   images?: { ci?: string, ssh?: string },
 *   version: string,
 *   source?: Source,
 *   draw?: (min: number, max: number) => number,
 * }} answers
 * @returns {Settings}
 */
export function newSettings(answers) {
  const features = {
    ci: false,
    mail: false,
    ssh: false,
    sites: false,
    ...answers.features,
  };
  const images = Object.fromEntries(
    Object.entries(answers.images ?? {}).filter(([, v]) => v),
  );
  /** @type {any} */
  const settings = {
    version: 1,
    accountId: answers.accountId,
    prefix: answers.prefix,
    ...(answers.domain ? { domain: answers.domain } : {}),
    features,
    ...(answers.mailFrom ? { mail: { from: answers.mailFrom } } : {}),
    ...(Object.keys(images).length ? { images } : {}),
    rateLimitNamespaceIds: newRateLimitIds(answers.draw),
    release: {
      version: answers.version,
      source: answers.source ?? { ...DEFAULT_SOURCE },
    },
  };
  return validateSettings(settings);
}

/**
 * Checks a settings file and returns it. Throws a SettingsError that names
 * every problem.
 *
 * @param {any} s
 * @returns {Settings}
 */
export function validateSettings(s) {
  /** @type {string[]} */
  const problems = [];
  const bad = (/** @type {string} */ message) => problems.push(message);
  if (typeof s !== "object" || s === null || Array.isArray(s)) {
    throw new SettingsError(["the file must hold a JSON object"]);
  }
  const known = [
    "version",
    "accountId",
    "prefix",
    "domain",
    "dbDomain",
    "zone",
    "features",
    "mail",
    "images",
    "rateLimitNamespaceIds",
    "release",
  ];
  for (const key of Object.keys(s)) {
    if (!known.includes(key)) bad(`unknown field "${key}"`);
  }
  if (s.version !== 1) bad("version must be 1");
  if (typeof s.accountId !== "string" || !/^[0-9a-f]{32}$/.test(s.accountId))
    bad("accountId must be 32 hexadecimal characters");
  if (typeof s.prefix !== "string" || !PREFIX.test(s.prefix))
    bad(
      "prefix must be 2-32 lowercase letters, digits and hyphens, starting with a letter",
    );
  for (const key of ["domain", "dbDomain", "zone"]) {
    if (
      s[key] !== undefined &&
      (typeof s[key] !== "string" || !HOST.test(s[key]))
    )
      bad(`${key} must be a host name such as git.example.com`);
  }
  if (
    s.domain === undefined &&
    (s.dbDomain !== undefined || s.zone !== undefined)
  )
    bad("dbDomain and zone need domain");

  const f = s.features;
  if (typeof f !== "object" || f === null) bad("features is required");
  else {
    for (const key of Object.keys(f)) {
      if (!FEATURES.includes(key)) bad(`unknown feature "${key}"`);
      else if (typeof f[key] !== "boolean")
        bad(`features.${key} must be true or false`);
    }
    for (const key of FEATURES)
      if (f[key] === undefined) bad(`features.${key} is required`);
    if (f.ssh && s.domain === undefined) bad("features.ssh needs domain");
    if (f.sites && s.domain === undefined) bad("features.sites needs domain");
    if (f.mail && typeof s.mail?.from !== "string")
      bad(
        "features.mail needs mail.from, an address on a domain onboarded to Email Service",
      );
    if (!f.mail && s.mail !== undefined)
      bad("mail is set but features.mail is off");
    for (const image of ["ci", "ssh"]) {
      if (f[image] && !s.images?.[image])
        bad(
          `features.${image} needs images.${image}: ore does not publish its container images yet (roadmap 8e), so ${image} stays off until you name one`,
        );
    }
  }
  if (s.mail !== undefined) {
    if (
      typeof s.mail?.from !== "string" ||
      !/^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/.test(s.mail.from)
    )
      bad("mail.from must be an email address");
  }
  if (s.images !== undefined) {
    if (typeof s.images !== "object" || s.images === null)
      bad("images must be an object");
    else
      for (const [key, value] of Object.entries(s.images)) {
        if (key !== "ci" && key !== "ssh") bad(`unknown image "${key}"`);
        else if (typeof value !== "string" || !IMAGE.test(value))
          bad(`images.${key} must be a container image reference`);
      }
  }

  const ids = s.rateLimitNamespaceIds;
  if (typeof ids !== "object" || ids === null)
    bad("rateLimitNamespaceIds is required");
  else {
    const seen = new Set();
    for (const [worker, names] of Object.entries(RATE_LIMITS)) {
      for (const name of names) {
        const id = ids[worker]?.[name];
        if (typeof id !== "string" || !/^[1-9][0-9]{0,9}$/.test(id))
          bad(
            `rateLimitNamespaceIds.${worker}.${name} must be a positive integer string`,
          );
        else if (seen.has(id))
          bad(`rateLimitNamespaceIds: ${id} is used twice`);
        else seen.add(id);
      }
    }
  }

  const r = s.release;
  if (typeof r !== "object" || r === null) bad("release is required");
  else {
    if (typeof r.version !== "string" || !VERSION.test(r.version))
      bad("release.version must be a tag such as v1.2.0");
    const src = r.source;
    if (typeof src !== "object" || src === null)
      bad("release.source is required");
    else if (src.type === "git") {
      for (const repo of ["ore", "stratadb"]) {
        if (
          typeof src[repo] !== "string" ||
          !/^(https|file):\/\/\S+$/.test(src[repo])
        )
          bad(
            `release.source.${repo} must be an https:// (or file://) git URL`,
          );
      }
    } else if (src.type === "dir") {
      for (const repo of ["ore", "stratadb"]) {
        if (typeof src[repo] !== "string" || !src[repo].startsWith("/"))
          bad(`release.source.${repo} must be an absolute path to a checkout`);
      }
    } else bad('release.source.type must be "git" or "dir"');
  }

  if (problems.length) throw new SettingsError(problems);
  return s;
}

/**
 * Every name an install uses, derived from the settings.
 * @param {Settings} s
 */
export function names(s) {
  const p = s.prefix;
  return {
    /** The deployment name: deploy/<name>.json in both repositories. */
    deployment: p,
    stratadbWorker: `${p}-stratadb`,
    backupBucket: `${p}-stratadb-backups`,
    metricsDataset: `${p.replace(/-/g, "_")}_stratadb_requests`,
    oreWorker: `${p}-ore`,
    ciWorker: `${p}-ore-ci`,
    workflow: `${p}-ore-ci`,
    ciBucket: `${p}-ore-ci`,
    lfsBucket: `${p}-ore-lfs`,
    artifactsNamespace: `${p}-ore`,
    searchDatabase: `${p}-ore-search`,
    pushQueue: `${p}-ore-push-events`,
    pushDeadLetterQueue: `${p}-ore-push-events-dlq`,
    zone:
      s.domain === undefined ? undefined : (s.zone ?? parentDomain(s.domain)),
    dbDomain:
      s.domain === undefined
        ? undefined
        : (s.dbDomain ?? `db.${parentDomain(s.domain)}`),
    sshHost:
      s.domain === undefined
        ? undefined
        : `ssh.${s.zone ?? parentDomain(s.domain)}`,
  };
}

/** @typedef {ReturnType<typeof names>} Names */

/**
 * The files of an install, next to its settings file.
 * @param {string} settingsPath
 */
export function installPaths(settingsPath) {
  const path = resolve(settingsPath);
  const base = path.endsWith(".json") ? path.slice(0, -".json".length) : path;
  return {
    settings: path,
    state: `${base}.state.json`,
    secrets: `${base}.secrets.json`,
    work: join(dirname(path), ".ore-install"),
  };
}

/**
 * @param {string} path
 * @returns {any}
 */
export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Writes JSON through a temporary file and a rename, so a crash leaves the
 * old file or the new one, never half of one.
 *
 * @param {string} path
 * @param {unknown} value
 * @param {number} [mode]
 */
export function writeJsonAtomic(path, value, mode = 0o644) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

/** @param {string} path */
export function readSettings(path) {
  if (!existsSync(path)) {
    throw new SettingsError([`${path} does not exist: run ore-cli init first`]);
  }
  /** @type {any} */
  let raw;
  try {
    raw = readJson(path);
  } catch (err) {
    throw new SettingsError([
      `${path} is not JSON: ${err instanceof Error ? err.message : err}`,
    ]);
  }
  return validateSettings(raw);
}
