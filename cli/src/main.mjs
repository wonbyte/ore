// ore-cli's command line. `main` takes its environment as arguments so the
// tests can run it with a fake fetch and capture what it prints.

import { parseArgs } from "node:util";
import { createApi } from "./http.mjs";
import { createTokenUrl, installPermissions } from "./permissions.mjs";
import { preflight } from "./preflight.mjs";
import { renderJson, renderText, summarize } from "./output.mjs";

export const USAGE = `Usage: ore-cli preflight [--account <id>] [--domain <host>] [--mail] [--ssh] [--json]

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

/**
 * @param {{
 *   argv: string[],
 *   env: Record<string, string | undefined>,
 *   fetch?: typeof globalThis.fetch,
 *   stdout: (text: string) => void,
 *   stderr: (text: string) => void,
 * }} io
 * @returns {Promise<number>}
 */
export async function main({ argv, env, fetch, stdout, stderr }) {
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
  if (command !== "preflight") {
    stderr(`ore-cli: unknown command ${command}\n\n${USAGE}`);
    return 2;
  }

  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        account: { type: "string" },
        domain: { type: "string" },
        mail: { type: "boolean", default: false },
        ssh: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const credentialArg = rest.some((arg) => /token|key|secret/i.test(arg));
    stderr(
      credentialArg
        ? "ore-cli: credentials are only read from CLOUDFLARE_API_TOKEN, never from arguments\n"
        : `ore-cli: ${message}\n\n${USAGE}`,
    );
    return 2;
  }
  if (values.help) {
    stdout(USAGE);
    return 0;
  }

  const accountId = values.account ?? (env.CLOUDFLARE_ACCOUNT_ID || undefined);
  if (accountId !== undefined && !/^[0-9a-f]{32}$/.test(accountId)) {
    stderr("ore-cli: an account id is 32 hexadecimal characters\n");
    return 2;
  }
  const domain = values.domain?.toLowerCase().replace(/\.$/, "");
  if (
    domain !== undefined &&
    !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(
      domain,
    )
  ) {
    stderr(`ore-cli: ${values.domain} is not a host name\n`);
    return 2;
  }

  const permissions = installPermissions({
    domain,
    mail: values.mail,
    ssh: values.ssh,
  });
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  const report = apiToken
    ? await preflight({
        api: createApi(fetch ? { apiToken, fetch } : { apiToken }),
        accountId,
        domain,
        mail: values.mail,
        ssh: values.ssh,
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
  const result = {
    ok: summary.fail === 0,
    account: report.account,
    accounts: report.accounts,
    domain: domain ?? null,
    checks: report.checks,
    summary,
    permissions,
    createTokenUrl: createTokenUrl(permissions),
  };
  stdout(values.json ? renderJson(result) : renderText(result));
  return result.ok ? 0 : 1;
}
