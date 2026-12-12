// ore-cli's command line. `main` takes its environment as arguments (fetch,
// the command runner, the clock's sleep, a prompt) so the tests can run it
// against fakes and capture what it prints.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createApi } from "./http.mjs";
import { install, upgrade } from "./install.mjs";
import { spawnRunner } from "./runner.mjs";
import {
  SETTINGS_FILE,
  SettingsError,
  installPaths,
  names,
  newSettings,
  readSettings,
  writeJsonAtomic,
} from "./settings.mjs";
import { createWriteApi, dryRunWriteApi } from "./write-api.mjs";
import { createTokenUrl, installPermissions } from "./permissions.mjs";
import { preflight } from "./preflight.mjs";
import { renderJson, renderText, summarize } from "./output.mjs";

export const PREFLIGHT_USAGE = `Usage: ore-cli preflight [--account <id>] [--domain <host>] [--mail] [--ssh] [--json]

Checks, read-only, that a Cloudflare account can run ore, and explains
every gap. Reads the API token from CLOUDFLARE_API_TOKEN and the account
from --account or CLOUDFLARE_ACCOUNT_ID.

  --account <id>   the account to check, when the token sees several
  --domain <host>  ore's custom domain; checks its zone is in the account
  --mail           also check Email sending (mail.from)
  --ssh            also check Spectrum for git over SSH (needs --domain)
  --json           print JSON instead of a table

Exit code: 0 when nothing failed, 1 when a check failed, 2 on a usage error.
`;

export const USAGE = `Usage: ore-cli <command> [options]

  preflight   check, read-only, that an account can run ore
  init        write an install settings file (ore-install.json)
  install     set ore up on the account in the settings file
  upgrade     move an install to another release

Run ore-cli <command> --help for its options. See cli/README.md.
`;

export const INIT_USAGE = `Usage: ore-cli init --account <id> --prefix <name> --release <tag> [options]

Writes the install settings file (no secrets in it). Asks for what is
missing when run in a terminal.

  --account <id>            the Cloudflare account (or CLOUDFLARE_ACCOUNT_ID)
  --prefix <name>           names every resource: <prefix>-ore, <prefix>-stratadb, ...
  --domain <host>           ore's host, such as git.example.com; stratadb gets
                            db.<parent>. Without it, both are on workers.dev
  --release <tag>           the release of ore and stratadb to install
  --ci=<true|false>         CI (default false: needs --ci-image)
  --ssh=<true|false>        git over SSH (default false: needs --ssh-image, --domain)
  --mail=<true|false>       email (default false: needs --mail-from)
  --sites=<true|false>      static sites on the domain's zone (default false)
  --mail-from <address>     the address ore sends from
  --ci-image <ref>          ore-ci's container image
  --ssh-image <ref>         the SSH gateway's container image
  --ore-source <url|dir>    where to fetch ore (default git.wonbyte.dev/wonbyte/ore)
  --stratadb-source <url|dir>
  --config <file>           default ./ore-install.json
  --force                   replace an existing settings file
`;

export const INSTALL_USAGE = `Usage: ore-cli install [--config <file>] [--dry-run] [--wait <seconds>]

Runs preflight, then creates the resources, makes the secrets, and deploys
stratadb, ore-ci and ore from the release in the settings file. Safe to
run again: it carries on where it stopped. Reads CLOUDFLARE_API_TOKEN.

  --config <file>    default ./ore-install.json
  --dry-run          print every step, request and command; change nothing
  --wait <seconds>   how long each health check may take (default 120)
`;

export const UPGRADE_USAGE = `Usage: ore-cli upgrade [--to <tag>] [--config <file>] [--dry-run] [--wait <seconds>]

Deploys another release, stratadb then ore-ci then ore, with the saved
settings and secrets (never rotated). A Worker that fails its health check
is rolled back to its previous version and the upgrade stops.

  --to <tag>         the release (default: release.version in the settings)
  --config <file>    default ./ore-install.json
  --dry-run          print every step, request and command; change nothing
  --wait <seconds>   how long each health check may take (default 120)
`;

/**
 * @typedef {{
 *   argv: string[],
 *   env: Record<string, string | undefined>,
 *   fetch?: typeof globalThis.fetch,
 *   stdout: (text: string) => void,
 *   stderr: (text: string) => void,
 *   cwd?: string,
 *   runner?: import("./runner.mjs").Runner,
 *   sleep?: (ms: number) => Promise<void>,
 *   prompt?: (question: string) => Promise<string>,
 *   healthIntervalMs?: number,
 * }} Io
 */

const HOST =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/** @param {Io} io @returns {Promise<number>} */
export async function main(io) {
  const { argv, stdout, stderr } = io;
  const [command, ...rest] = argv;
  if (
    command === undefined ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  ) {
    stdout(USAGE);
    return command === undefined ? 2 : 0;
  }
  const commands = {
    preflight: [PREFLIGHT_USAGE, preflightCommand],
    init: [INIT_USAGE, initCommand],
    install: [INSTALL_USAGE, installCommand],
    upgrade: [UPGRADE_USAGE, installCommand],
  };
  const entry =
    /** @type {Record<string, [string, (io: Io, values: any) => Promise<number>] | undefined>} */ (
      /** @type {unknown} */ (commands)
    )[command];
  if (!entry) {
    stderr(`ore-cli: unknown command ${command}\n\n${USAGE}`);
    return 2;
  }
  const [usage, run] = entry;
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: /** @type {import("node:util").ParseArgsOptionsConfig} */ (
        OPTIONS[/** @type {keyof typeof OPTIONS} */ (command)]
      ),
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const credentialArg = rest.some((arg) => /token|key|secret/i.test(arg));
    stderr(
      credentialArg
        ? "ore-cli: credentials are only read from CLOUDFLARE_API_TOKEN, never from arguments\n"
        : `ore-cli: ${message}\n\n${usage}`,
    );
    return 2;
  }
  if (values.help) {
    stdout(usage);
    return 0;
  }
  return run(io, values);
}

const help = /** @type {const} */ ({
  type: "boolean",
  short: "h",
  default: false,
});
const OPTIONS = /** @type {const} */ ({
  preflight: {
    account: { type: "string" },
    domain: { type: "string" },
    mail: { type: "boolean", default: false },
    ssh: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help,
  },
  init: {
    account: { type: "string" },
    prefix: { type: "string" },
    domain: { type: "string" },
    release: { type: "string" },
    ci: { type: "string" },
    ssh: { type: "string" },
    mail: { type: "string" },
    sites: { type: "string" },
    "mail-from": { type: "string" },
    "ci-image": { type: "string" },
    "ssh-image": { type: "string" },
    "ore-source": { type: "string" },
    "stratadb-source": { type: "string" },
    config: { type: "string" },
    force: { type: "boolean", default: false },
    help,
  },
  install: {
    config: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    wait: { type: "string" },
    help,
  },
  upgrade: {
    config: { type: "string" },
    to: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    wait: { type: "string" },
    help,
  },
});

/** @param {string} value */
function checkDomain(value) {
  const domain = value.toLowerCase().replace(/\.$/, "");
  return HOST.test(domain) ? domain : null;
}

// The preflight command.

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   fetch?: typeof globalThis.fetch,
 *   accountId: string | undefined,
 *   domain: string | undefined,
 *   mail: boolean,
 *   ssh: boolean,
 * }} options
 */
async function runPreflight({ env, fetch, accountId, domain, mail, ssh }) {
  const permissions = installPermissions({ domain, mail, ssh });
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  const report = apiToken
    ? await preflight({
        api: createApi(fetch ? { apiToken, fetch } : { apiToken }),
        accountId,
        domain,
        mail,
        ssh,
      })
    : {
        checks: [
          {
            id: "token",
            label: "API token",
            status: /** @type {const} */ ("fail"),
            detail: "CLOUDFLARE_API_TOKEN is not set",
            fix: "create a token with the permissions below and export it as CLOUDFLARE_API_TOKEN",
          },
        ],
        account: null,
        accounts: [],
      };
  const summary = summarize(report.checks);
  return {
    ok: summary.fail === 0,
    account: report.account,
    accounts: report.accounts,
    domain: domain ?? null,
    checks: report.checks,
    summary,
    permissions,
    createTokenUrl: createTokenUrl(permissions),
  };
}

/** @param {Io} io @param {any} values */
async function preflightCommand({ env, fetch, stdout, stderr }, values) {
  const accountId = values.account ?? (env.CLOUDFLARE_ACCOUNT_ID || undefined);
  if (accountId !== undefined && !/^[0-9a-f]{32}$/.test(accountId)) {
    stderr("ore-cli: an account id is 32 hexadecimal characters\n");
    return 2;
  }
  let domain;
  if (values.domain !== undefined) {
    domain = checkDomain(values.domain);
    if (!domain) {
      stderr(`ore-cli: ${values.domain} is not a host name\n`);
      return 2;
    }
  }
  const result = await runPreflight({
    env,
    fetch,
    accountId,
    domain,
    mail: values.mail,
    ssh: values.ssh,
  });
  stdout(values.json ? renderJson(result) : renderText(result));
  return result.ok ? 0 : 1;
}

// The init command.

/**
 * @param {string | undefined} value
 * @param {string} flag
 */
function parseBool(value, flag) {
  if (value === undefined) return false;
  const v = value.toLowerCase();
  if (["true", "on", "yes", "1"].includes(v)) return true;
  if (["false", "off", "no", "0"].includes(v)) return false;
  throw new SettingsError([`--${flag} takes true or false, not ${value}`]);
}

/**
 * @param {string | undefined} value
 * @param {string} repo
 */
function parseSource(value, repo) {
  if (value === undefined) return undefined;
  if (/^(https|file):\/\//.test(value)) return { type: "git", url: value };
  if (value.startsWith("/")) return { type: "dir", url: value };
  throw new SettingsError([
    `--${repo}-source must be an https:// git URL or an absolute directory`,
  ]);
}

/** @param {Io} io @param {any} values */
async function initCommand(io, values) {
  const { env, stdout, stderr, prompt } = io;
  const path = resolve(io.cwd ?? process.cwd(), values.config ?? SETTINGS_FILE);
  if (existsSync(path) && !values.force) {
    stderr(
      `ore-cli: ${path} exists. Edit it, or run init with --force to replace it (the state and secrets files are kept).\n`,
    );
    return 2;
  }
  /**
   * @param {string | undefined} value
   * @param {string} question
   * @param {boolean} [optional]
   */
  const ask = async (value, question, optional = false) => {
    if (value !== undefined || !prompt) return value;
    const answer = (await prompt(question)).trim();
    return answer === "" && optional ? undefined : answer;
  };
  try {
    const accountId = await ask(
      values.account ?? (env.CLOUDFLARE_ACCOUNT_ID || undefined),
      "Cloudflare account id: ",
    );
    const prefix = await ask(
      values.prefix,
      "Prefix for resource names (such as mygit): ",
    );
    let domain = await ask(
      values.domain,
      "ore's domain, such as git.example.com (empty for workers.dev): ",
      true,
    );
    if (domain !== undefined) {
      const checked = checkDomain(domain);
      if (!checked) throw new SettingsError([`${domain} is not a host name`]);
      domain = checked;
    }
    const version = await ask(
      values.release,
      "Release to install (a tag such as v1.2.0): ",
    );
    const missing = [
      ["--account", accountId],
      ["--prefix", prefix],
      ["--release", version],
    ]
      .filter(([, v]) => !v)
      .map(([flag]) => flag);
    if (missing.length) {
      stderr(`ore-cli: init needs ${missing.join(", ")}\n\n${INIT_USAGE}`);
      return 2;
    }
    const oreSource = parseSource(values["ore-source"], "ore");
    const stratadbSource = parseSource(values["stratadb-source"], "stratadb");
    let source;
    if (oreSource || stratadbSource) {
      const type = oreSource?.type ?? stratadbSource?.type;
      if (
        !oreSource ||
        !stratadbSource ||
        oreSource.type !== stratadbSource.type
      ) {
        throw new SettingsError([
          "--ore-source and --stratadb-source go together, both URLs or both directories",
        ]);
      }
      source = /** @type {import("./settings.mjs").Source} */ ({
        type,
        ore: oreSource.url,
        stratadb: stratadbSource.url,
      });
    }
    const settings = newSettings({
      accountId: /** @type {string} */ (accountId),
      prefix: /** @type {string} */ (prefix),
      domain,
      version: /** @type {string} */ (version),
      features: {
        ci: parseBool(values.ci, "ci"),
        ssh: parseBool(values.ssh, "ssh"),
        mail: parseBool(values.mail, "mail"),
        sites: parseBool(values.sites, "sites"),
      },
      mailFrom: values["mail-from"],
      images: { ci: values["ci-image"], ssh: values["ssh-image"] },
      source,
    });
    writeJsonAtomic(path, settings);
    const n = names(settings);
    stdout(
      [
        `Wrote ${path}.`,
        "",
        `  account   ${settings.accountId}`,
        `  ore       ${n.oreWorker} at ${settings.domain ? `https://${settings.domain}` : "workers.dev"}`,
        `  stratadb  ${n.stratadbWorker}${n.dbDomain ? ` at https://${n.dbDomain}` : ""}`,
        `  ore-ci    ${n.ciWorker}${settings.features.ci ? "" : " (a placeholder: CI is off)"}`,
        `  features  ${Object.entries(settings.features)
          .map(([k, v]) => `${k} ${v ? "on" : "off"}`)
          .join(", ")}`,
        `  release   ${settings.release.version} from ${settings.release.source.ore}`,
        "",
        ...(settings.features.ci && settings.features.ssh
          ? []
          : [
              "CI and SSH need container images, which ore does not publish yet",
              "(roadmap 8e): they stay off until you name images with --ci-image",
              "and --ssh-image.",
              "",
            ]),
        "Next: ore-cli install --dry-run, then ore-cli install.",
        "",
      ].join("\n"),
    );
    return 0;
  } catch (err) {
    if (err instanceof SettingsError) {
      stderr(`ore-cli: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
}

// The install and upgrade commands.

/** @param {Io} io @param {any} values */
async function installCommand(io, values) {
  const { env, fetch, stdout, stderr } = io;
  const command = io.argv[0] === "upgrade" ? "upgrade" : "install";
  const dryRun = Boolean(values["dry-run"]);
  const paths = installPaths(
    resolve(io.cwd ?? process.cwd(), values.config ?? SETTINGS_FILE),
  );
  let settings;
  try {
    settings = readSettings(paths.settings);
  } catch (err) {
    if (err instanceof SettingsError) {
      stderr(`ore-cli: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  if (
    values.to !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9._/+-]{0,99}$/.test(values.to)
  ) {
    stderr(`ore-cli: --to takes a release tag such as v1.2.0\n`);
    return 2;
  }
  const waitSeconds = values.wait === undefined ? 120 : Number(values.wait);
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 3600) {
    stderr("ore-cli: --wait takes a number of seconds (0 to 3600)\n");
    return 2;
  }
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  if (!apiToken && !dryRun) {
    stderr(
      `ore-cli: ${command} needs CLOUDFLARE_API_TOKEN (run ore-cli preflight for the permissions it needs)\n`,
    );
    return 2;
  }

  // Preflight first: an install stops on any failed check.
  if (apiToken) {
    const result = await runPreflight({
      env,
      fetch,
      accountId: settings.accountId,
      domain: settings.domain,
      mail: settings.features.mail,
      ssh: settings.features.ssh,
    });
    stdout(`== preflight\n`);
    for (const check of result.checks) {
      if (check.status === "pass") continue;
      stdout(
        `${check.status.toUpperCase().padEnd(8)}${check.label}: ${check.detail}\n`,
      );
      if (check.fix) stdout(`        fix: ${check.fix}\n`);
    }
    const { pass, fail, warn, unknown } = result.summary;
    stdout(
      `${pass} passed, ${fail} failed, ${warn} warnings, ${unknown} unknown\n`,
    );
    if (!result.ok) {
      stdout(
        dryRun
          ? "A real run would stop here. The plan below assumes the failures are fixed.\n"
          : `Fix the failures first (ore-cli preflight --account ${settings.accountId}${settings.domain ? ` --domain ${settings.domain}` : ""} shows the full report).\n`,
      );
      if (!dryRun) return 1;
    }
  } else {
    stdout(
      "== preflight\nskipped: CLOUDFLARE_API_TOKEN is not set, so this dry run reads nothing and assumes nothing exists yet\n",
    );
  }

  const say = (/** @type {string} */ line) => stdout(line);
  const sleep =
    io.sleep ??
    ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  const intervalMs = io.healthIntervalMs ?? 5000;
  /** @type {import("./install.mjs").Context} */
  const ctx = {
    paths,
    settings,
    env,
    api: apiToken
      ? createApi(fetch ? { apiToken, fetch } : { apiToken })
      : null,
    writeApi: dryRun
      ? dryRunWriteApi(settings.accountId, (line) => say(`${line}\n`))
      : createWriteApi({
          apiToken: /** @type {string} */ (apiToken),
          accountId: settings.accountId,
          ...(fetch ? { fetch } : {}),
        }),
    runner: io.runner ?? spawnRunner(),
    health: {
      fetch: fetch ?? globalThis.fetch,
      sleep,
      attempts: Math.max(
        1,
        Math.floor((waitSeconds * 1000) / Math.max(intervalMs, 1)) + 1,
      ),
      intervalMs,
    },
    dryRun,
    out: say,
  };
  return command === "upgrade" ? upgrade(ctx, { to: values.to }) : install(ctx);
}
