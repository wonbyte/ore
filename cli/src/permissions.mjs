// The API token an install needs, and a link that opens Cloudflare's
// create-token form with as much of it filled in as Cloudflare documents.
//
// The form is the account-owned token template
// (developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template):
//   https://dash.cloudflare.com/?to=/:account/api-tokens
//     &permissionGroupKeys=<URL-encoded JSON [{ key, type }]>&name=<name>
// Only some permission groups have a documented key. The others (Artifacts,
// Containers, Email Sending, Zone, Zone Settings) are listed for the user to
// add by hand; the account form shows a notice for keys it cannot resolve,
// so guessing a key would only add noise. The zone a zone permission
// applies to cannot be prefilled either: the user picks it in the form.

/**
 * @typedef {{
 *   group: string,
 *   level: "Read" | "Edit",
 *   scope: "account" | "zone",
 *   key?: string,
 *   why: string,
 * }} Permission
 */

/**
 * The permissions of an install token. One token with these also runs
 * preflight: Edit includes Read.
 *
 * @param {{ domain?: string | undefined, mail?: boolean, ssh?: boolean }} options
 * @returns {Permission[]}
 */
export function installPermissions({ domain, mail = false, ssh = false }) {
  /** @type {Permission[]} */
  const list = [
    {
      group: "Workers Scripts",
      level: "Edit",
      scope: "account",
      key: "workers_scripts",
      why: "upload the Workers, secrets, Workflows and Durable Objects",
    },
    {
      group: "Workers KV Storage",
      level: "Edit",
      scope: "account",
      key: "workers_kv_storage",
      why: "stratadb's KV namespaces",
    },
    {
      group: "Workers R2 Storage",
      level: "Edit",
      scope: "account",
      key: "workers_r2",
      why: "the LFS and CI buckets",
    },
    {
      group: "D1",
      level: "Edit",
      scope: "account",
      key: "d1",
      why: "the search database",
    },
    {
      group: "Queues",
      level: "Edit",
      scope: "account",
      key: "queues",
      why: "the push-event queues",
    },
    {
      group: "Artifacts",
      level: "Edit",
      scope: "account",
      why: "the git object store (no documented template key: add by hand)",
    },
    {
      group: "Workers Containers",
      level: "Edit",
      scope: "account",
      why: "ore-ci's and the SSH gateway's containers (no documented template key: add by hand)",
    },
    {
      group: "Billing",
      level: "Read",
      scope: "account",
      key: "billing",
      why: "optional: lets preflight read the Workers plan instead of inferring it",
    },
  ];
  if (mail) {
    list.push({
      group: "Email Sending",
      level: "Edit",
      scope: "account",
      why: "--mail: the sending domain (no documented template key: add by hand)",
    });
  }
  if (domain) {
    list.push(
      {
        group: "Zone",
        level: "Read",
        scope: "zone",
        why: "find the zone of the domain (no documented template key: add by hand)",
      },
      {
        group: "Workers Routes",
        level: "Edit",
        scope: "zone",
        key: "workers_routes",
        why: "the custom domain's route",
      },
      {
        group: "DNS",
        level: "Edit",
        scope: "zone",
        key: "dns",
        why: "the custom domain's record and certificate",
      },
    );
    if (ssh) {
      list.push({
        group: "Zone Settings",
        level: "Edit",
        scope: "zone",
        why: "--ssh: the Spectrum application (no documented template key: add by hand)",
      });
    }
  }
  return list;
}

/**
 * The create-token link for these permissions (documented keys only).
 *
 * @param {Permission[]} permissions
 * @param {string} [name]
 */
export function createTokenUrl(permissions, name = "ore-install") {
  const keys = permissions
    .filter((p) => p.key)
    .map((p) => ({ key: p.key, type: p.level.toLowerCase() }));
  return (
    "https://dash.cloudflare.com/?to=/:account/api-tokens" +
    `&permissionGroupKeys=${encodeURIComponent(JSON.stringify(keys))}` +
    `&name=${encodeURIComponent(name)}`
  );
}
