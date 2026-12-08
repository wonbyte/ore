// Which hosts are static-site hosts (src/sites/serve.ts), and the address
// a repository's site has. No imports: the API's views use it too.

import type { RepoRecord } from "../catalog/model";

// What a site host's first label may be: one DNS label, which the
// wildcard certificate covers (one level, no "." or "_").
const SITE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Labels that are other services on the same domain, never an owner's
// site, besides ore's own host. Their names are answered by their own
// Workers (the route that sends the domain's hosts here excludes them).
export const RESERVED_SITE_LABELS: ReadonlySet<string> = new Set([
  "www",
  "git",
  "db",
  "docs",
  "ssh",
  "mail",
  "api",
  "status",
]);

export function sitesDomain(env: Env): string | null {
  const domain = (env as Partial<Record<"SITES_DOMAIN", string>>).SITES_DOMAIN;
  return domain === undefined || domain === "" ? null : domain.toLowerCase();
}

// Whether an owner can have a site: a single DNS label, not one the
// domain keeps for itself or ore's own host.
export function siteLabelFor(env: Env, owner: string): string | null {
  const domain = sitesDomain(env);
  if (domain === null) return null;
  if (!SITE_LABEL.test(owner) || RESERVED_SITE_LABELS.has(owner)) return null;
  if (`${owner}.${domain}` === new URL(env.PUBLIC_URL).hostname) return null;
  return owner;
}

// The address a repository's site is served at, or null when it has
// none (or its owner's name cannot be a host).
export function siteUrl(env: Env, repo: RepoRecord): string | null {
  const domain = sitesDomain(env);
  if (domain === null || siteLabelFor(env, repo.owner) === null) return null;
  const host = `${repo.owner}.${domain}`;
  return repo.name === host
    ? `https://${host}/`
    : `https://${host}/${encodeURIComponent(repo.name)}/`;
}

// Whether a request's host is a static-site host, and whose: null when it
// is ore's own host or outside the domain, else { owner }, with a null
// owner for a host under the domain that is no one's site (a reserved
// name, or not one DNS label). Such a host is answered as a site that
// does not exist, never by ore's own routes: every host of the domain
// reaches ore through the wildcard route.
export function siteOwner(
  url: URL,
  env: Env,
): { readonly owner: string | null } | null {
  const domain = sitesDomain(env);
  if (domain === null) return null;
  // "alice.wonbyte.dev." is the same host as "alice.wonbyte.dev".
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === new URL(env.PUBLIC_URL).hostname) return null;
  if (host !== domain && !host.endsWith(`.${domain}`)) return null;
  if (host === domain) return { owner: null };
  return { owner: siteLabelFor(env, host.slice(0, -domain.length - 1)) };
}
