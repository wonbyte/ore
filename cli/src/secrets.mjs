// The install's secrets, made on this machine and kept in one file next to
// the settings, readable only by its owner (mode 0600). Nothing here ever
// prints a value: callers get names, and `redactor` scrubs every value out
// of text before it is shown (wrangler's output, error messages).
//
// A secret is made once and never replaced: `ensureSecrets` only adds the
// ones a newly enabled feature needs, and `upgrade` deploys the same
// values again. Losing the file means rotating every secret by hand, so
// the install tells the user to back it up.
//
// The file:
//   {
//     "version": 1,
//     "stratadb": { "API_TOKEN", "ADMIN_TOKEN" },
//     "ore": { "ADMIN_TOKEN", "PAT_PEPPER", "CI_SECRETS_KEY",
//              "SSH_GATEWAY_SECRET"?, "SSH_HOST_KEY"?,
//              "OAUTH_CLIENT_ID"?, "OAUTH_CLIENT_SECRET"? },
//     "ci": { "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY" }?
//   }
// ore's STRATADB_TOKEN is stratadb's API_TOKEN, and ore-ci's CI_SECRETS_KEY
// is ore's; both are filled in when a Worker's secrets are assembled.

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { readJson, writeJsonAtomic } from "./settings.mjs";

/** @typedef {import("./settings.mjs").Settings} Settings */

/**
 * @typedef {{
 *   version: 1,
 *   stratadb: Record<string, string>,
 *   ore: Record<string, string>,
 *   ci?: Record<string, string>,
 * }} Secrets
 */

/** @param {number} bytes */
const hex = (bytes) => randomBytes(bytes).toString("hex");

/** An SSH host key for the gateway: an Ed25519 private key in PEM. */
function sshHostKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/**
 * Makes whatever `settings` needs that `existing` lacks, and keeps every
 * value it has. `added` names what was made.
 *
 * @param {Settings} settings
 * @param {Secrets | undefined} existing
 * @param {Record<string, string | undefined>} env  for ore-ci's R2 key
 * @returns {{ secrets: Secrets, added: string[], missing: string[] }}
 */
export function completeSecrets(settings, existing, env) {
  /** @type {Secrets} */
  const secrets = {
    version: 1,
    stratadb: { ...existing?.stratadb },
    ore: { ...existing?.ore },
    ...(existing?.ci ? { ci: { ...existing.ci } } : {}),
  };
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const missing = [];
  /**
   * @param {"stratadb" | "ore"} worker
   * @param {string} name
   * @param {() => string} make
   */
  const want = (worker, name, make) => {
    if (!secrets[worker][name]) {
      secrets[worker][name] = make();
      added.push(`${worker}.${name}`);
    }
  };
  want("stratadb", "API_TOKEN", () => hex(32));
  want("stratadb", "ADMIN_TOKEN", () => hex(32));
  want("ore", "ADMIN_TOKEN", () => hex(32));
  want("ore", "PAT_PEPPER", () => hex(32));
  want("ore", "CI_SECRETS_KEY", () => hex(32));
  if (settings.features.ssh) {
    want("ore", "SSH_GATEWAY_SECRET", () => hex(32));
    want("ore", "SSH_HOST_KEY", sshHostKey);
  }
  // Signing in with GitHub (optional): a GitHub OAuth app's id and secret,
  // taken from the environment once, both or neither.
  const oauthId = env.OAUTH_CLIENT_ID;
  const oauthSecret = env.OAUTH_CLIENT_SECRET;
  if (!secrets.ore.OAUTH_CLIENT_ID && oauthId && oauthSecret) {
    secrets.ore.OAUTH_CLIENT_ID = oauthId;
    secrets.ore.OAUTH_CLIENT_SECRET = oauthSecret;
    added.push("ore.OAUTH_CLIENT_ID", "ore.OAUTH_CLIENT_SECRET");
  }
  if (settings.features.ci) {
    // ore-ci's Sandbox writes workspace snapshots to its bucket over R2's
    // S3 API, with a key only the user can make (an install token with
    // API Tokens Write could, but is far too broad).
    const ci = { ...secrets.ci };
    for (const name of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) {
      if (ci[name]) continue;
      const value = env[name];
      if (value) {
        ci[name] = value;
        added.push(`ci.${name}`);
      } else missing.push(name);
    }
    secrets.ci = ci;
  }
  return { secrets, added, missing };
}

/**
 * Reads the secrets file, or undefined when there is none. A file others
 * can read is made private again and reported.
 *
 * @param {string} path
 * @param {(line: string) => void} [warn]
 * @returns {Secrets | undefined}
 */
export function readSecrets(path, warn = () => {}) {
  if (!existsSync(path)) return undefined;
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    chmodSync(path, 0o600);
    warn(
      `${path} was readable by others (mode ${mode.toString(8)}); it is 0600 now. Consider rotating its secrets.`,
    );
  }
  return readJson(path);
}

/**
 * @param {string} path
 * @param {Secrets} secrets
 */
export function writeSecrets(path, secrets) {
  writeJsonAtomic(path, secrets, 0o600);
}

/**
 * The secrets one Worker is deployed with, for `wrangler deploy
 * --secrets-file`.
 *
 * @param {Secrets} secrets
 * @param {"stratadb" | "ore" | "ci"} worker
 * @returns {Record<string, string>}
 */
export function workerSecrets(secrets, worker) {
  if (worker === "stratadb") return { ...secrets.stratadb };
  if (worker === "ore") {
    return {
      ...secrets.ore,
      STRATADB_TOKEN: required(secrets.stratadb.API_TOKEN),
    };
  }
  return {
    R2_ACCESS_KEY_ID: required(secrets.ci?.R2_ACCESS_KEY_ID),
    R2_SECRET_ACCESS_KEY: required(secrets.ci?.R2_SECRET_ACCESS_KEY),
    CI_SECRETS_KEY: required(secrets.ore.CI_SECRETS_KEY),
  };
}

/** @param {string | undefined} value */
function required(value) {
  if (!value) throw new Error("the secrets file is missing a value");
  return value;
}

/**
 * A function that replaces every secret value (and the API token) in a
 * text with "[redacted]".
 *
 * @param {Secrets | undefined} secrets
 * @param {(string | undefined)[]} [extra]
 */
export function redactor(secrets, extra = []) {
  const values = [
    ...extra,
    ...[secrets?.stratadb, secrets?.ore, secrets?.ci].flatMap((group) =>
      Object.values(group ?? {}),
    ),
  ].filter(
    /** @returns {v is string} */ (v) => typeof v === "string" && v.length >= 8,
  );
  // Each line of a multi-line value (the PEM host key) too.
  const pieces = values
    .flatMap((v) => [v, ...v.split("\n").filter((line) => line.length >= 16)])
    .sort((a, b) => b.length - a.length);
  return (/** @type {string} */ text) => {
    let out = text;
    for (const piece of pieces) out = out.split(piece).join("[redacted]");
    return out;
  };
}
