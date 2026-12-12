// `ore-cli preflight`: checks, read-only, that a Cloudflare account has
// everything an ore install needs, and says what to do about each gap.
//
// Every product is probed with one cheap list request (the endpoints and
// permission groups come from Cloudflare's OpenAPI spec). A failed probe is
// sorted into one of four causes, in this order:
//   - the product is not enabled on the account (a known error code, or a
//     message that says to enable it),
//   - the product needs a paid plan (a message that says so),
//   - the token lacks the product's permission group (HTTP 401 or 403, or
//     Cloudflare's authentication error codes),
//   - anything else: "unknown", with the raw error, rather than a guess.
// Cloudflare does not document most of these error codes, so the message
// patterns are deliberately narrow; see cli/README.md, "Error codes".

import { rawError } from "./http.mjs";

/** @typedef {import("./http.mjs").Api} Api */
/** @typedef {import("./http.mjs").ApiResponse} ApiResponse */

/**
 * @typedef {"pass" | "fail" | "warn" | "unknown"} Status
 * @typedef {{
 *   id: string,
 *   label: string,
 *   status: Status,
 *   detail: string,
 *   fix?: string,
 *   raw?: string,
 * }} Check
 * @typedef {{ id: string, name: string }} Account
 * @typedef {{
 *   checks: Check[],
 *   account: Account | null,
 *   accounts: Account[],
 * }} Report
 */

const DASH = "https://dash.cloudflare.com";

/**
 * The sentences of a report that say where its inputs come from. ore-cli
 * names its environment variables and flags; the install site (install/)
 * names its form's fields instead.
 *
 * @typedef {{
 *   tokenRejected: string,
 *   tokenFix: string,
 *   chooseAccount: string,
 *   noDomain: string,
 *   noDomainFix: string,
 *   mailNoZone: string,
 *   mailNoZoneFix: string,
 *   sshNoZone: string,
 *   sshNoZoneFix: string,
 *   sshFreeZoneFix: string,
 * }} Wording
 */

/** @type {Wording} */
export const CLI_WORDING = {
  tokenRejected: "Cloudflare rejected the token in CLOUDFLARE_API_TOKEN",
  tokenFix:
    "create a token with the permissions below and export it as CLOUDFLARE_API_TOKEN",
  chooseAccount: "pick one with --account <id> (or set CLOUDFLARE_ACCOUNT_ID)",
  noDomain:
    "no --domain: ore would be served on workers.dev, and stratadb's read cache only works behind a custom domain, so every catalog read goes to a shard",
  noDomainFix: "pass --domain <host> for a host on a zone in this account",
  mailNoZone:
    "Email sending answers, but without an active zone for --domain preflight cannot check for an onboarded sending domain",
  mailNoZoneFix:
    "pass --domain, or onboard a sending domain before setting mail.from",
  sshNoZone:
    "--ssh needs --domain on an active zone: the SSH host is a Spectrum application on that zone",
  sshNoZoneFix: "pass --domain <host>",
  sshFreeZoneFix:
    "upgrade the zone, or install without --ssh (git over HTTPS still works)",
};

/** Cloudflare's codes for "authenticated, but not allowed". */
const PERMISSION_CODES = new Set([10000, 9109]);

const NOT_ENABLED =
  /not (yet |been )*enabled|\benable\b.*\bdashboard\b|not entitled|entitlement/i;
const NEEDS_PLAN =
  /paid plan|workers paid|upgrade your plan|requires? an? (paid )?(subscription|plan)|not available on (your|the|this) (current )?plan/i;

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   path: (account: string) => string,
 *   permission: string,
 *   notEnabledCodes?: number[],
 *   enable?: (account: string) => string,
 *   what: string,
 * }} Probe
 */

/** @type {Probe[]} */
const PROBES = [
  {
    id: "r2",
    label: "R2",
    path: (a) => `/accounts/${a}/r2/buckets`,
    permission: "Account > Workers R2 Storage > Read",
    // 10042 is what R2 answers before it is enabled, by stratadb's
    // experience; Cloudflare's docs do not list it.
    notEnabledCodes: [10042],
    enable: (a) =>
      `enable R2 once in the dashboard (it asks for a payment method): ${DASH}/${a}/r2/overview`,
    what: "Git LFS, packages and CI logs",
  },
  {
    id: "artifacts",
    label: "Artifacts",
    path: (a) => `/accounts/${a}/artifacts/namespaces`,
    permission: "Account > Artifacts > Read",
    what: "every repository's git objects",
  },
  {
    id: "containers",
    label: "Containers",
    path: (a) => `/accounts/${a}/containers/applications`,
    permission: "Account > Workers Containers > Read",
    what: "CI steps and the SSH gateway",
  },
  {
    id: "workflows",
    label: "Workflows",
    path: (a) => `/accounts/${a}/workflows`,
    permission: "Account > Workers Scripts > Read",
    what: "CI pipelines",
  },
  {
    id: "durable-objects",
    label: "Durable Objects",
    path: (a) => `/accounts/${a}/workers/durable_objects/namespaces`,
    permission: "Account > Workers Scripts > Read",
    what: "per-repository state and stratadb's shards",
  },
  {
    id: "queues",
    label: "Queues",
    path: (a) => `/accounts/${a}/queues`,
    permission: "Account > Queues > Read",
    what: "push events and catalog writes",
  },
  {
    id: "d1",
    label: "D1",
    path: (a) => `/accounts/${a}/d1/database`,
    permission: "Account > D1 > Read",
    what: "search",
  },
  {
    id: "kv",
    label: "Workers KV",
    path: (a) => `/accounts/${a}/storage/kv/namespaces`,
    permission: "Account > Workers KV Storage > Read",
    what: "stratadb's configuration",
  },
];

/**
 * Runs every check.
 *
 * @param {{
 *   api: Api,
 *   accountId?: string | undefined,
 *   domain?: string | undefined,
 *   mail?: boolean,
 *   ssh?: boolean,
 *   wording?: Wording,
 * }} options
 * @returns {Promise<Report>}
 */
export async function preflight({
  api,
  accountId,
  domain,
  mail,
  ssh,
  wording = CLI_WORDING,
}) {
  /** @type {Check[]} */
  const checks = [];

  // A user token verifies at /user/tokens/verify; an account
  // token only at /accounts/{id}/tokens/verify, which needs the account,
  // so a failed user verify is decided after listing accounts.
  const userVerify = await api.get("/user/tokens/verify");
  const listed = await listAccounts(api);
  if (!userVerify.ok && !listed.ok) {
    checks.push({
      id: "token",
      label: "API token",
      status: "fail",
      detail: wording.tokenRejected,
      fix: wording.tokenFix,
      raw: rawError(listed.res),
    });
    return { checks, account: null, accounts: [] };
  }
  const accounts = listed.accounts;

  const chosen = chooseAccount(accounts, accountId, wording);
  const account = chosen.account;
  if (!account) {
    if (userVerify.ok) checks.push(tokenCheck(userVerify, "user token"));
    checks.push(chosen.check);
    return { checks, account: null, accounts };
  }
  if (userVerify.ok) {
    checks.push(tokenCheck(userVerify, "user token"));
  } else {
    const accountVerify = await api.get(
      `/accounts/${account.id}/tokens/verify`,
    );
    checks.push(
      accountVerify.ok
        ? tokenCheck(accountVerify, "account token")
        : {
            id: "token",
            label: "API token",
            status: "unknown",
            detail:
              "the token lists accounts but neither /user/tokens/verify nor /accounts/{id}/tokens/verify accepts it",
            raw: rawError(accountVerify),
          },
    );
  }
  checks.push(chosen.check);
  const a = account.id;

  // Products, all at once.
  const [subscriptions, zoneFound, mailLimits, ...probed] = await Promise.all([
    api.get(`/accounts/${a}/subscriptions`),
    domain ? findZone(api, a, domain) : Promise.resolve(null),
    mail
      ? api.get(`/accounts/${a}/email/sending/limits`)
      : Promise.resolve(null),
    ...PROBES.map((probe) => api.get(probe.path(a))),
  ]);
  const probeChecks = PROBES.map((probe, i) =>
    probeCheck(probe, /** @type {ApiResponse} */ (probed[i]), a),
  );

  checks.push(workersPaidCheck(subscriptions, probeChecks, a));
  checks.push(...probeChecks);

  // The domain.
  /** @type {any} */
  let zone = null;
  if (!domain) {
    checks.push({
      id: "zone",
      label: "Domain",
      status: "warn",
      detail: wording.noDomain,
      fix: wording.noDomainFix,
    });
  } else {
    const result = /** @type {ZoneLookup} */ (zoneFound);
    checks.push(zoneCheck(result, domain, a));
    if (result.zone?.status === "active") zone = result.zone;
  }

  // Optional features.
  if (mail) {
    checks.push(
      await mailCheck(
        api,
        /** @type {ApiResponse} */ (mailLimits),
        zone,
        a,
        wording,
      ),
    );
  }
  if (ssh) checks.push(await sshCheck(api, zone, domain, wording));

  return { checks, account, accounts };
}

/**
 * Every account the token sees (up to 1,000).
 *
 * @param {Api} api
 * @returns {Promise<{ ok: true, accounts: Account[] } | { ok: false, accounts: Account[], res: ApiResponse }>}
 */
async function listAccounts(api) {
  /** @type {Account[]} */
  const accounts = [];
  for (let page = 1; page <= 20; page++) {
    const res = await api.get("/accounts", {
      page: String(page),
      per_page: "50",
    });
    if (!res.ok) return { ok: false, accounts, res };
    for (const item of Array.isArray(res.result) ? res.result : []) {
      accounts.push({ id: String(item.id), name: String(item.name ?? "") });
    }
    const pages = Number(res.resultInfo?.total_pages ?? 1);
    if (!(page < pages)) break;
  }
  return { ok: true, accounts };
}

/**
 * @param {Account[]} accounts
 * @param {string | undefined} accountId
 * @param {Wording} wording
 * @returns {{ account: Account, check: Check } | { account: null, check: Check }}
 */
function chooseAccount(accounts, accountId, wording) {
  const label = "Account";
  if (accountId) {
    const account = accounts.find((x) => x.id === accountId);
    if (account) {
      return {
        account,
        check: {
          id: "account",
          label,
          status: "pass",
          detail: describe(account),
        },
      };
    }
    return {
      account: null,
      check: {
        id: "account",
        label,
        status: "fail",
        detail: `the token cannot see account ${accountId}`,
        fix: accounts.length
          ? `use one it sees (${accounts.map(describe).join(", ")}) or give the token access to ${accountId}`
          : `give the token access to account ${accountId}`,
      },
    };
  }
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only) {
    return {
      account: only,
      check: { id: "account", label, status: "pass", detail: describe(only) },
    };
  }
  if (accounts.length === 0) {
    return {
      account: null,
      check: {
        id: "account",
        label,
        status: "fail",
        detail: "the token sees no account",
        fix: "create an account-owned token, or give this token account permissions",
      },
    };
  }
  return {
    account: null,
    check: {
      id: "account",
      label,
      status: "fail",
      detail: `the token sees ${accounts.length} accounts and none was chosen`,
      fix: wording.chooseAccount,
    },
  };
}

/** @param {Account} account */
function describe(account) {
  return account.name ? `${account.name} (${account.id})` : account.id;
}

/**
 * @param {ApiResponse} res
 * @param {string} kind
 * @returns {Check}
 */
function tokenCheck(res, kind) {
  const status = res.result?.status;
  const expires = res.result?.expires_on;
  if (status === "active") {
    return {
      id: "token",
      label: "API token",
      status: "pass",
      detail: `active ${kind}${expires ? `, expires ${expires}` : ""}`,
    };
  }
  return {
    id: "token",
    label: "API token",
    status: "fail",
    detail: `the ${kind} is ${status ?? "not active"}`,
    fix: "create a new token with the permissions below",
  };
}

/**
 * What a failed request means, or null when it succeeded.
 *
 * @param {ApiResponse} res
 * @param {number[]} [notEnabledCodes]
 * @returns {"not-enabled" | "plan" | "permission" | "unknown" | null}
 */
export function classify(res, notEnabledCodes = []) {
  if (res.ok) return null;
  if (res.status === 0) return "unknown";
  const codes = res.errors.map((e) => e.code);
  const text = res.errors.map((e) => e.message).join(" ");
  if (codes.some((c) => c !== undefined && notEnabledCodes.includes(c))) {
    return "not-enabled";
  }
  if (NEEDS_PLAN.test(text)) return "plan";
  if (NOT_ENABLED.test(text)) return "not-enabled";
  if (
    res.status === 401 ||
    res.status === 403 ||
    codes.some((c) => c !== undefined && PERMISSION_CODES.has(c))
  ) {
    return "permission";
  }
  return "unknown";
}

/**
 * @param {Probe} probe
 * @param {ApiResponse} res
 * @param {string} account
 * @returns {Check}
 */
function probeCheck(probe, res, account) {
  const base = { id: probe.id, label: probe.label };
  switch (classify(res, probe.notEnabledCodes)) {
    case null:
      return {
        ...base,
        status: "pass",
        detail: `reachable (for ${probe.what})`,
      };
    case "permission":
      return {
        ...base,
        status: "fail",
        detail: `the token lacks ${probe.permission}`,
        fix: `add ${probe.permission} (or Edit) to the token`,
        raw: rawError(res),
      };
    case "not-enabled":
      return {
        ...base,
        status: "fail",
        detail: `${probe.label} is not enabled on this account`,
        fix: probe.enable
          ? probe.enable(account)
          : `enable ${probe.label} in the dashboard: ${DASH}/${account}`,
        raw: rawError(res),
      };
    case "plan":
      return {
        ...base,
        status: "fail",
        detail: `${probe.label} needs a paid plan`,
        fix: `subscribe to Workers Paid: ${DASH}/${account}/workers/plans`,
        raw: rawError(res),
      };
    default:
      return {
        ...base,
        status: "unknown",
        detail: `unrecognised answer from ${probe.path("{account}")}`,
        raw: rawError(res),
      };
  }
}

/**
 * Workers Paid, from the account's subscriptions when the token may read
 * them (Billing Read), otherwise inferred from the product probes:
 * Artifacts and Containers exist only on Workers Paid.
 *
 * @param {ApiResponse} res
 * @param {Check[]} probes
 * @param {string} account
 * @returns {Check}
 */
function workersPaidCheck(res, probes, account) {
  const base = { id: "workers-paid", label: "Workers Paid" };
  const fix = `subscribe at ${DASH}/${account}/workers/plans`;
  const planGap = probes.find(
    (c) => c.status === "fail" && c.detail.endsWith("needs a paid plan"),
  );
  const paidOnly = probes.filter(
    (c) => c.id === "artifacts" || c.id === "containers",
  );
  const paidAnswers = paidOnly.every((c) => c.status === "pass");

  if (res.ok) {
    const subs = Array.isArray(res.result) ? res.result : [];
    const workers = subs.filter((s) => /workers/i.test(planName(s)));
    const paid = workers.find(
      (s) =>
        /paid|bundled|unbound|standard/i.test(planName(s)) &&
        !/free/i.test(planName(s)),
    );
    if (paid) {
      return {
        ...base,
        status: "pass",
        detail: `subscribed (${planName(paid)})`,
      };
    }
    const free = workers.find((s) => /free/i.test(planName(s)));
    if (free || (workers.length === 0 && !paidAnswers)) {
      return {
        ...base,
        status: "fail",
        detail: `${free ? `the account is on ${planName(free)}` : "the account has no Workers Paid subscription"}; ore needs Workers Paid (Artifacts and Containers are Paid-only, and Free's 10 ms CPU limit is too small for git)`,
        fix,
      };
    }
    if (workers.length === 0) {
      return {
        ...base,
        status: "warn",
        detail:
          "no Workers subscription is listed, but Artifacts and Containers answer (an Enterprise contract may not list one)",
        fix: `check the plan at ${DASH}/${account}/workers/plans`,
      };
    }
    return {
      ...base,
      status: "unknown",
      detail:
        "a Workers subscription is listed under a plan name preflight does not recognise",
      raw: workers.map(planName).join(", "),
    };
  }

  const why =
    classify(res) === "permission"
      ? "the token cannot read subscriptions (Account > Billing > Read)"
      : "the subscriptions could not be read";
  if (planGap) {
    return {
      ...base,
      status: "fail",
      detail: `${why}, and ${planGap.label} answered that it needs a paid plan`,
      fix,
    };
  }
  if (paidAnswers) {
    return {
      ...base,
      status: "warn",
      detail: `${why}; inferred from Artifacts and Containers answering, which only Workers Paid has`,
      fix: "add Account > Billing > Read to the token to confirm",
      raw: rawError(res),
    };
  }
  return {
    ...base,
    status: "unknown",
    detail: `${why}, and the probes do not show the plan`,
    fix: "add Account > Billing > Read to the token",
    raw: rawError(res),
  };
}

/** @param {any} subscription */
function planName(subscription) {
  const plan = subscription?.rate_plan ?? {};
  return [plan.public_name, plan.id, subscription?.product?.name]
    .filter((x) => typeof x === "string" && x)
    .join(" / ");
}

/**
 * @typedef {{ zone: any, res: ApiResponse | null }} ZoneLookup
 */

/**
 * The account's zone that `domain` is in: the longest suffix of it that is
 * a zone (git.example.com, then example.com).
 *
 * @param {Api} api
 * @param {string} account
 * @param {string} domain
 * @returns {Promise<ZoneLookup>}
 */
async function findZone(api, account, domain) {
  const labels = domain.split(".");
  /** @type {ApiResponse | null} */
  let last = null;
  for (let i = 0; i + 2 <= labels.length; i++) {
    const name = labels.slice(i).join(".");
    const res = await api.get("/zones", { name, "account.id": account });
    last = res;
    if (!res.ok) return { zone: null, res };
    const zone = Array.isArray(res.result) ? res.result[0] : undefined;
    if (zone) return { zone, res };
  }
  return { zone: null, res: last };
}

/**
 * @param {ZoneLookup} lookup
 * @param {string} domain
 * @param {string} account
 * @returns {Check}
 */
function zoneCheck({ zone, res }, domain, account) {
  const base = { id: "zone", label: "Domain" };
  if (zone) {
    if (zone.status === "active") {
      return {
        ...base,
        status: "pass",
        detail: `${domain} is on the active zone ${zone.name} (${zone.plan?.name ?? "plan unknown"})`,
      };
    }
    return {
      ...base,
      status: "fail",
      detail: `the zone ${zone.name} is ${zone.status}, not active`,
      fix: `finish adding it (point the domain at Cloudflare's nameservers): ${DASH}/${account}/${zone.name}`,
    };
  }
  if (res && !res.ok) {
    const kind = classify(res);
    return kind === "permission"
      ? {
          ...base,
          status: "fail",
          detail: "the token lacks Zone > Zone > Read",
          fix: `add Zone > Zone > Read on the zone of ${domain} to the token`,
          raw: rawError(res),
        }
      : {
          ...base,
          status: "unknown",
          detail: "the zones could not be listed",
          raw: rawError(res),
        };
  }
  return {
    ...base,
    status: "fail",
    detail: `no zone in this account holds ${domain}`,
    fix: `add the domain's zone to the account: ${DASH}/${account}/add-site`,
  };
}

/**
 * @param {Api} api
 * @param {ApiResponse} limits
 * @param {any} zone
 * @param {string} account
 * @param {Wording} wording
 * @returns {Promise<Check>}
 */
async function mailCheck(api, limits, zone, account, wording) {
  const base = { id: "mail", label: "Email sending" };
  const permission = "Account > Email Sending > Read";
  const kind = classify(limits);
  if (kind === "permission") {
    return {
      ...base,
      status: "fail",
      detail: `the token lacks ${permission}`,
      fix: `add ${permission} to the token`,
      raw: rawError(limits),
    };
  }
  if (kind === "not-enabled" || kind === "plan") {
    return {
      ...base,
      status: "fail",
      detail:
        kind === "plan"
          ? "Email sending needs a paid plan"
          : "Email sending is not enabled on this account",
      fix: `set up Email Service: ${DASH}/${account}/email-service`,
      raw: rawError(limits),
    };
  }
  if (kind === "unknown") {
    return {
      ...base,
      status: "unknown",
      detail: "unrecognised answer from the sending limits",
      raw: rawError(limits),
    };
  }
  if (!zone) {
    return {
      ...base,
      status: "warn",
      detail: wording.mailNoZone,
      fix: wording.mailNoZoneFix,
    };
  }
  const subdomains = await api.get(
    `/zones/${zone.id}/email/sending/subdomains`,
  );
  if (!subdomains.ok) {
    return {
      ...base,
      status: "unknown",
      detail: `could not list sending domains on ${zone.name}`,
      raw: rawError(subdomains),
    };
  }
  const list = Array.isArray(subdomains.result) ? subdomains.result : [];
  if (list.length === 0) {
    return {
      ...base,
      status: "fail",
      detail: `no sending domain is onboarded on ${zone.name}`,
      fix: `onboard one in Email Service: ${DASH}/${account}/email-service`,
    };
  }
  return {
    ...base,
    status: "pass",
    detail: `${list.length} sending domain(s) on ${zone.name}`,
  };
}

/**
 * @param {Api} api
 * @param {any} zone
 * @param {string | undefined} domain
 * @param {Wording} wording
 * @returns {Promise<Check>}
 */
async function sshCheck(api, zone, domain, wording) {
  const base = { id: "ssh", label: "Spectrum (SSH)" };
  if (!domain || !zone) {
    return {
      ...base,
      status: "fail",
      detail: wording.sshNoZone,
      fix: wording.sshNoZoneFix,
    };
  }
  const plan = String(zone.plan?.legacy_id ?? zone.plan?.name ?? "");
  if (/free/i.test(plan)) {
    return {
      ...base,
      status: "fail",
      detail: `Spectrum to a Worker needs a Pro or Business zone; ${zone.name} is on ${zone.plan?.name ?? "Free"}`,
      fix: wording.sshFreeZoneFix,
    };
  }
  const res = await api.get(`/zones/${zone.id}/spectrum/apps`);
  const kind = classify(res);
  if (kind === null) {
    return {
      ...base,
      status: "pass",
      detail: `Spectrum answers on ${zone.name}; whether a Worker origin is allowed cannot be read, so check the Spectrum add-on in the dashboard`,
    };
  }
  if (kind === "permission") {
    return {
      ...base,
      status: "fail",
      detail: "the token lacks Zone > Zone Settings > Read",
      fix: `add Zone > Zone Settings > Read (Edit to install) on ${zone.name}`,
      raw: rawError(res),
    };
  }
  return {
    ...base,
    status: kind === "unknown" ? "unknown" : "fail",
    detail:
      kind === "unknown"
        ? "unrecognised answer from Spectrum"
        : `Spectrum is not available on ${zone.name}`,
    raw: rawError(res),
  };
}
