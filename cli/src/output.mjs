// Prints a preflight report: a table for people, or JSON with --json.

/** @typedef {import("./preflight.mjs").Check} Check */
/** @typedef {import("./preflight.mjs").Account} Account */
/** @typedef {import("./permissions.mjs").Permission} Permission */

/**
 * @typedef {{
 *   ok: boolean,
 *   account: Account | null,
 *   accounts: Account[],
 *   domain: string | null,
 *   checks: Check[],
 *   summary: Record<import("./preflight.mjs").Status, number>,
 *   permissions: Permission[],
 *   createTokenUrl: string,
 * }} Result
 */

/**
 * @param {Check[]} checks
 * @returns {Result["summary"]}
 */
export function summarize(checks) {
  const summary = { pass: 0, fail: 0, warn: 0, unknown: 0 };
  for (const check of checks) summary[check.status]++;
  return summary;
}

/** @param {Result} result */
export function renderJson(result) {
  return JSON.stringify(result, null, 2) + "\n";
}

/** @param {Result} result */
export function renderText(result) {
  const lines = [];
  const where = [
    result.account
      ? `account ${result.account.name || result.account.id} (${result.account.id})`
      : "no account chosen",
    result.domain ? `domain ${result.domain}` : "no domain",
  ];
  lines.push(`ore-cli preflight: ${where.join(", ")}`, "");

  const labelWidth = Math.max(...result.checks.map((c) => c.label.length), 5);
  const indent = " ".repeat(8 + labelWidth + 2);
  for (const check of result.checks) {
    lines.push(
      `${check.status.toUpperCase().padEnd(8)}${check.label.padEnd(labelWidth)}  ${check.detail}`,
    );
    if (check.fix) lines.push(`${indent}fix: ${check.fix}`);
    if (check.raw && check.status !== "pass") {
      lines.push(`${indent}said: ${check.raw}`);
    }
  }

  const { fail, warn, unknown } = result.summary;
  lines.push(
    "",
    `${fail} failed, ${warn} warning${warn === 1 ? "" : "s"}, ${unknown} unknown. ` +
      (fail
        ? "Fix the failures before installing."
        : "Nothing blocks an install." +
          (warn || unknown ? " Read the warnings and unknowns first." : "")),
  );

  if (!result.account && result.accounts.length > 1) {
    lines.push("", "Accounts the token sees (pick one with --account <id>):");
    for (const account of result.accounts) {
      lines.push(`  ${account.id}  ${account.name}`);
    }
  }

  lines.push(
    "",
    "Token for the install: an account-owned token with these permissions",
    "(Edit includes Read, so the same token runs preflight):",
  );
  const groupWidth = Math.max(...result.permissions.map((p) => p.group.length));
  for (const p of result.permissions) {
    const scope = p.scope === "zone" ? "Zone   " : "Account";
    lines.push(
      `  ${scope}  ${p.group.padEnd(groupWidth)}  ${p.level.padEnd(4)}  ${p.why}`,
    );
  }
  if (result.permissions.some((p) => p.scope === "zone")) {
    lines.push(
      `  Zone permissions go on ${result.domain ? `the zone of ${result.domain}` : "the install's zone"} only.`,
    );
  }
  lines.push(
    "",
    "Create it (the documented permissions are filled in; add the others by hand and pick the zone):",
    `  ${result.createTokenUrl}`,
    "",
  );
  return lines.join("\n");
}
