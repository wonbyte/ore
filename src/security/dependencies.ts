// Dependency alerts: known vulnerabilities in a repository's npm
// dependencies.
//
// A scan reads package-lock.json at the head of the default branch, lists
// every package and version it pins (lockfile versions 1 to 3), and asks
// the OSV database (osv.dev) which advisories affect them: one batch query
// per thousand packages, then each advisory's record for its summary,
// severity and fixed version. The result replaces the repository's last
// scan (catalog.putDependencyScan).
//
// Scans run after a push moves the default branch (the queue's settled
// step), when a writer asks, and once a day for every repository that has
// a lockfile (the scheduled handler), as new advisories are published
// every day. A daily scan of an unchanged lockfile reads it again only to
// hash it; the advisories are asked for anew.
//
// Writers dismiss an alert with a reason; the dismissal holds while the
// same advisory affects the same version, so an upgrade that still
// carries it alerts again.

import { errorMessage } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_DEPENDENCY_ALERTS,
  type AlertSeverity,
  type DependencyAlert,
  type DependencyScan,
  type RepoRecord,
} from "../catalog/model";
import { byteLength, MAX_VALUE_BYTES } from "../catalog/stratadb";
import type { OreEvent } from "../events/hooks";
import { isPushEvent, type PushEvent } from "../events/push";
import type { RequestLogger } from "../log";

export const LOCKFILE_PATH = "package-lock.json";
// A lockfile over this is not read: 16 MiB holds tens of thousands of
// packages, and the queue consumer should not buffer more.
export const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const OSV = "https://api.osv.dev/v1";
const BATCH = 1000;
// Advisories whose records are fetched in one scan; past it an alert has
// its id but no summary.
const MAX_ADVISORY_DETAILS = 100;
const MAX_SUMMARY_CHARS = 160;
const MAX_ALIASES = 3;
// The scan value stays under stratadb's value cap with room to spare.
const MAX_SCAN_BYTES = MAX_VALUE_BYTES - 4096;
// Repositories the scheduled handler rescans in one minute, and how old
// a scan is before it is due.
export const RESCANS_PER_MINUTE = 2;
export const RESCAN_AFTER_MS = 24 * 60 * 60 * 1000;

export interface LockedPackage {
  readonly name: string;
  readonly version: string;
  readonly dev: boolean;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// An npm package name as npm allows it (with an optional scope).
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
// A plain semver version: aliases, git URLs, tarballs and links are not
// versions OSV knows.
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

// Every package and version a lockfile pins, once each, development-only
// when no non-development copy of the same version is pinned.
export function lockedPackages(lockfile: unknown): LockedPackage[] {
  const found = new Map<string, LockedPackage>();
  const add = (name: string, version: string, dev: boolean) => {
    if (!PACKAGE_NAME.test(name) || !VERSION.test(version)) return;
    const key = `${name}@${version}`;
    const seen = found.get(key);
    if (seen === undefined || (seen.dev && !dev))
      found.set(key, { name, version, dev });
  };
  const root = record(lockfile);
  const packages = record(root["packages"]);
  if (Object.keys(packages).length > 0) {
    // Versions 2 and 3: "node_modules/a/node_modules/@s/b" keys.
    for (const [path, value] of Object.entries(packages)) {
      if (path === "") continue;
      const entry = record(value);
      if (entry["link"] === true) continue;
      const at = path.lastIndexOf("node_modules/");
      if (at === -1) continue;
      const name =
        text(entry["name"]) || path.slice(at + "node_modules/".length);
      add(name, text(entry["version"]), entry["dev"] === true);
    }
  } else {
    // Version 1: nested "dependencies".
    const walk = (dependencies: unknown, depth: number) => {
      if (depth > 64) return;
      for (const [name, value] of Object.entries(record(dependencies))) {
        const entry = record(value);
        add(name, text(entry["version"]), entry["dev"] === true);
        walk(entry["dependencies"], depth + 1);
      }
    };
    walk(root["dependencies"], 0);
  }
  return [...found.values()].sort((a, b) =>
    a.name === b.name
      ? a.version < b.version
        ? -1
        : 1
      : a.name < b.name
        ? -1
        : 1,
  );
}

class OsvError extends Error {}

async function osv(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${OSV}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        "user-agent": "ore-dependency-alerts",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new OsvError(`osv.dev could not be reached: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new OsvError(`osv.dev answered ${response.status}`);
  }
  return response.json();
}

const SEVERITIES: readonly AlertSeverity[] = [
  "critical",
  "high",
  "moderate",
  "low",
  "unknown",
];

// GitHub's advisories say their severity in words; others give a CVSS
// vector, whose base score ore does not compute: those are "unknown"
// unless the record says otherwise.
function severityOf(advisory: Record<string, unknown>): AlertSeverity {
  const words = text(record(advisory["database_specific"])["severity"])
    .toLowerCase()
    .replace("medium", "moderate");
  return SEVERITIES.find((each) => each === words) ?? "unknown";
}

// The first version that fixes the advisory for this package, if any.
function fixedIn(
  advisory: Record<string, unknown>,
  name: string,
): string | undefined {
  const affected = Array.isArray(advisory["affected"])
    ? advisory["affected"]
    : [];
  for (const entry of affected) {
    const pkg = record(record(entry)["package"]);
    if (text(pkg["name"]) !== name || text(pkg["ecosystem"]) !== "npm")
      continue;
    const ranges = record(entry)["ranges"];
    for (const range of Array.isArray(ranges) ? ranges : []) {
      const events = record(range)["events"];
      for (const event of Array.isArray(events) ? events : []) {
        const fixed = text(record(event)["fixed"]);
        if (fixed !== "") return fixed;
      }
    }
  }
  return undefined;
}

function oneLine(value: string, max: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("")}…`;
}

// The alerts for these packages, most severe first.
export async function advisoriesFor(
  packages: readonly LockedPackage[],
): Promise<{ alerts: DependencyAlert[]; omitted: number }> {
  const hits: { pkg: LockedPackage; id: string }[] = [];
  for (let at = 0; at < packages.length; at += BATCH) {
    const chunk = packages.slice(at, at + BATCH);
    const answer = record(
      await osv("/querybatch", {
        queries: chunk.map((pkg) => ({
          package: { name: pkg.name, ecosystem: "npm" },
          version: pkg.version,
        })),
      }),
    );
    const results = Array.isArray(answer["results"]) ? answer["results"] : [];
    results.forEach((result, index) => {
      const pkg = chunk[index];
      const vulns = record(result)["vulns"];
      if (pkg === undefined || !Array.isArray(vulns)) return;
      for (const vuln of vulns) {
        const id = text(record(vuln)["id"]);
        if (/^[A-Za-z0-9._:-]{1,64}$/.test(id)) hits.push({ pkg, id });
      }
    });
  }
  const ids = [...new Set(hits.map((hit) => hit.id))];
  const details = new Map<string, Record<string, unknown>>();
  for (const id of ids.slice(0, MAX_ADVISORY_DETAILS))
    details.set(id, record(await osv(`/vulns/${encodeURIComponent(id)}`)));
  const alerts = hits.map(({ pkg, id }): DependencyAlert => {
    const advisory = details.get(id) ?? {};
    const aliases = (
      Array.isArray(advisory["aliases"]) ? advisory["aliases"] : []
    )
      .map(text)
      .filter((alias) => /^[A-Za-z0-9._:-]{1,64}$/.test(alias))
      .slice(0, MAX_ALIASES);
    // A GHSA id is the one most people know; OSV lists it as an alias of
    // some of its own ids.
    const ghsa = aliases.find((alias) => alias.startsWith("GHSA-"));
    const fixed = fixedIn(advisory, pkg.name);
    return {
      id: id.startsWith("GHSA-") || ghsa === undefined ? id : ghsa,
      package: pkg.name,
      version: pkg.version,
      severity: severityOf(advisory),
      summary: oneLine(
        text(advisory["summary"]) || text(advisory["details"]),
        MAX_SUMMARY_CHARS,
      ),
      ...(fixed !== undefined ? { fixed } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(pkg.dev ? { dev: true as const } : {}),
    };
  });
  // One alert per advisory and package version.
  const unique = new Map(
    alerts.map((alert) => [
      `${alert.id} ${alert.package}@${alert.version}`,
      alert,
    ]),
  );
  const sorted = [...unique.values()].sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      (a.package < b.package ? -1 : a.package > b.package ? 1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );
  const kept = sorted.slice(0, MAX_DEPENDENCY_ALERTS);
  return { alerts: kept, omitted: sorted.length - kept.length };
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// Scans the default branch's head and records the result. A failure is
// recorded with the scan (the alerts of the last good scan stay) and
// logged; it never throws, except when the catalog cannot be written.
export async function scanDependencies(
  env: Pick<Env, "ARTIFACTS">,
  catalog: Catalog,
  repo: RepoRecord,
  logger: RequestLogger,
  // A lockfile unchanged since a good scan this recent is not looked up
  // again: a push that leaves it alone costs a read and a hash.
  reuseWithin = 0,
): Promise<DependencyScan> {
  const now = new Date().toISOString();
  const previous = await catalog.getDependencyScan(repo);
  const failedWith = async (error: string): Promise<DependencyScan> => {
    const scan: DependencyScan = {
      scannedAt: now,
      sha: previous?.sha ?? "",
      digest: previous?.digest ?? null,
      packages: previous?.packages ?? 0,
      alerts: previous?.alerts ?? [],
      ...(previous?.omitted !== undefined ? { omitted: previous.omitted } : {}),
      error,
    };
    logger.warn("dependencies.scan_failed", {
      owner: repo.owner,
      repo: repo.name,
      error,
    });
    await catalog.putDependencyScan(repo, scan);
    await catalog.indexDependencyScan(repo, now);
    return scan;
  };

  let sha: string | null;
  let bytes: ArrayBuffer | null = null;
  let tooLarge = false;
  try {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    const head = (
      await artifacts.log({ ref: repo.defaultBranch, limit: 1 })
    )[0];
    sha = head?.hash ?? null;
    if (sha !== null) {
      const file = await artifacts.readFile({ ref: sha, path: LOCKFILE_PATH });
      tooLarge = file !== null && file.size > MAX_LOCKFILE_BYTES;
      bytes = file === null || tooLarge ? null : await file.arrayBuffer();
    }
  } catch (error) {
    return failedWith(
      `the repository could not be read: ${errorMessage(error)}`,
    );
  }
  if (tooLarge)
    return failedWith(
      `${LOCKFILE_PATH} is over ${MAX_LOCKFILE_BYTES / 1024 / 1024} MiB and was not read`,
    );
  if (sha === null || bytes === null) {
    // No lockfile (or no commits): nothing to alert on, nothing to rescan.
    const scan: DependencyScan = {
      scannedAt: now,
      sha: sha ?? "",
      digest: null,
      packages: 0,
      alerts: [],
    };
    await catalog.putDependencyScan(repo, scan);
    await catalog.indexDependencyScan(repo, null);
    return scan;
  }
  const digest = await sha256(bytes);
  if (
    previous !== null &&
    previous.digest === digest &&
    previous.error === undefined &&
    Date.parse(now) - Date.parse(previous.scannedAt) < reuseWithin
  ) {
    const scan: DependencyScan = { ...previous, sha };
    await catalog.putDependencyScan(repo, scan);
    await catalog.indexDependencyScan(repo, previous.scannedAt);
    return scan;
  }
  let packages: LockedPackage[];
  try {
    packages = lockedPackages(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return failedWith(`${LOCKFILE_PATH} is not valid JSON`);
  }
  let found: { alerts: DependencyAlert[]; omitted: number };
  try {
    found = await advisoriesFor(packages);
  } catch (error) {
    if (error instanceof OsvError) return failedWith(error.message);
    throw error;
  }
  let alerts = found.alerts;
  let omitted = found.omitted;
  const scanOf = (): DependencyScan => ({
    scannedAt: now,
    sha,
    digest,
    packages: packages.length,
    alerts,
    ...(omitted > 0 ? { omitted } : {}),
  });
  // Long summaries could still pass the value cap: the least severe go.
  while (
    alerts.length > 0 &&
    byteLength(JSON.stringify(scanOf())) > MAX_SCAN_BYTES
  ) {
    const cut = Math.max(1, Math.ceil(alerts.length / 10));
    alerts = alerts.slice(0, alerts.length - cut);
    omitted += cut;
  }
  const scan = scanOf();
  await catalog.putDependencyScan(repo, scan);
  await catalog.indexDependencyScan(repo, now);
  logger.info("dependencies.scanned", {
    owner: repo.owner,
    repo: repo.name,
    packages: packages.length,
    alerts: alerts.length,
    omitted,
  });
  return scan;
}

// The queue's settled step: a push that moved a repository's default
// branch scans it (src/index.ts).
export async function recordDependencyScans(
  env: Pick<Env, "ARTIFACTS">,
  catalog: Catalog,
  logger: RequestLogger,
  events: readonly OreEvent[],
): Promise<void> {
  const pushes = new Map<string, PushEvent>();
  for (const event of events)
    if (isPushEvent(event) && event.ref.startsWith("refs/heads/"))
      pushes.set(`${event.generation}\n${event.ref}`, event);
  for (const push of pushes.values()) {
    try {
      const repo = await catalog.findRepo(
        push.owner,
        push.repo,
        push.generation,
      );
      if (
        repo === null ||
        repo.generation !== push.generation ||
        repo.state !== "active" ||
        push.ref !== `refs/heads/${repo.defaultBranch}`
      )
        continue;
      await scanDependencies(env, catalog, repo, logger, RESCAN_AFTER_MS);
    } catch (error) {
      logger.error("dependencies.scan_failed", {
        owner: push.owner,
        repo: push.repo,
        message: errorMessage(error),
      });
    }
  }
}

// The scheduled handler's minute: the repositories whose last scan is a
// day old, oldest first, a few at a time.
export async function rescanDependencies(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const due = (await catalog.listDependencyScans())
    .filter(
      (entry) => now.getTime() - Date.parse(entry.scannedAt) >= RESCAN_AFTER_MS,
    )
    .sort((a, b) => (a.scannedAt < b.scannedAt ? -1 : 1))
    .slice(0, RESCANS_PER_MINUTE);
  for (const entry of due) {
    try {
      const repo = await catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      if (
        repo === null ||
        repo.generation !== entry.generation ||
        repo.state !== "active"
      ) {
        await catalog.indexDependencyScan(entry, null);
        continue;
      }
      await scanDependencies(env, catalog, repo, logger);
    } catch (error) {
      logger.error("dependencies.rescan_failed", {
        owner: entry.owner,
        repo: entry.name,
        message: errorMessage(error),
      });
    }
  }
}
