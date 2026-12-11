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
// Scans run after a push moves the default branch (marked by the queue's
// settled step, run by the scheduled handler), when a writer asks, and
// once a day for every repository that has a lockfile, as new advisories
// are published every day. A daily scan of an unchanged lockfile reads it again only to
// hash it; the advisories are asked for anew.
//
// Writers dismiss an alert with a reason; the dismissal holds while the
// same advisory affects the same version, so an upgrade that still
// carries it alerts again.

import { errorMessage } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import {
  dependencyAlertKey,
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
// A lockfile pinning more packages than this is not looked up: each
// thousand is one OSV request inside the scheduled handler's minute,
// which other jobs share. Large monorepos pin a few thousand.
export const MAX_LOCKED_PACKAGES = 20_000;
// Advisories whose records are fetched in one scan, so many at a time;
// past it an alert has its id but no summary or severity, and is ranked
// below high but above moderate, so no lack of detail hides it.
const MAX_ADVISORY_DETAILS = 200;
const DETAILS_AT_ONCE = 10;
const MAX_SUMMARY_CHARS = 160;
const MAX_ALIASES = 3;
// The scan value stays under stratadb's value cap with room to spare.
const MAX_SCAN_BYTES = MAX_VALUE_BYTES - 4096;
// Repositories the scheduled handler takes in one minute (only one of
// them looking advisories up), and how old a scan is before it is due.
export const MAX_RESCANS_PER_MINUTE = 5;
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
      add(
        name,
        text(entry["version"]),
        entry["dev"] === true || entry["devOptional"] === true,
      );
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
  try {
    return await response.json();
  } catch (error) {
    throw new OsvError(
      `osv.dev's answer could not be read: ${errorMessage(error)}`,
    );
  }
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

// Semver precedence: -1, 0 or 1. Build metadata is ignored; a version
// that does not parse sorts as 0.0.0.
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(value);
    return {
      core: match
        ? [Number(match[1]), Number(match[2]), Number(match[3])]
        : [0, 0, 0],
      pre: match?.[4]?.split(".") ?? [],
    };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre.length === 0 || y.pre.length === 0)
    return Math.sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

// The version that fixes the advisory for this package at `version`: the
// fix of the range the version falls in, else the lowest fix above it.
export function fixedIn(
  advisory: Record<string, unknown>,
  name: string,
  version: string,
): string | undefined {
  const affected = Array.isArray(advisory["affected"])
    ? advisory["affected"]
    : [];
  const above: string[] = [];
  for (const entry of affected) {
    const pkg = record(record(entry)["package"]);
    if (text(pkg["name"]) !== name || text(pkg["ecosystem"]) !== "npm")
      continue;
    const ranges = record(entry)["ranges"];
    for (const range of Array.isArray(ranges) ? ranges : []) {
      const type = text(record(range)["type"]);
      if (type !== "SEMVER" && type !== "ECOSYSTEM") continue;
      const events = record(range)["events"];
      let introduced: string | null = null;
      for (const event of Array.isArray(events) ? events : []) {
        const each = record(event);
        const start = text(each["introduced"]);
        const fixed = text(each["fixed"]);
        if (start !== "") introduced = start;
        else if (fixed !== "") {
          if (compareVersions(version, fixed) < 0) {
            if (
              introduced !== null &&
              (introduced === "0" || compareVersions(version, introduced) >= 0)
            )
              return fixed;
            above.push(fixed);
          }
          introduced = null;
        } else if (text(each["last_affected"]) !== "") introduced = null;
      }
    }
  }
  return above.sort(compareVersions)[0];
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
  const fetched = ids.slice(0, MAX_ADVISORY_DETAILS);
  for (let at = 0; at < fetched.length; at += DETAILS_AT_ONCE) {
    const batch = fetched.slice(at, at + DETAILS_AT_ONCE);
    const records = await Promise.all(
      batch.map(async (id) =>
        record(await osv(`/vulns/${encodeURIComponent(id)}`)),
      ),
    );
    batch.forEach((id, index) => details.set(id, records[index] ?? {}));
  }
  const rank = (alert: DependencyAlert, detailed: boolean) =>
    detailed ? SEVERITIES.indexOf(alert.severity) * 2 : 3;
  const ranked = hits.map(({ pkg, id }) => {
    const advisory = details.get(id);
    const listed = (
      Array.isArray(advisory?.["aliases"]) ? advisory["aliases"] : []
    )
      .map(text)
      .filter((alias) => /^[A-Za-z0-9._:-]{1,64}$/.test(alias));
    // A GHSA id is the one most people know; OSV lists it as an alias of
    // some of its own ids, which then stays an alias.
    const ghsa = id.startsWith("GHSA-")
      ? undefined
      : listed.find((alias) => alias.startsWith("GHSA-"));
    const shown = ghsa ?? id;
    const aliases = [...new Set([...listed, id])]
      .filter((alias) => alias !== shown)
      .slice(0, MAX_ALIASES);
    const fixed =
      advisory === undefined
        ? undefined
        : fixedIn(advisory, pkg.name, pkg.version);
    const alert: DependencyAlert = {
      id: shown,
      package: pkg.name,
      version: pkg.version,
      severity: advisory === undefined ? "unknown" : severityOf(advisory),
      summary:
        advisory === undefined
          ? ""
          : oneLine(
              text(advisory["summary"]) || text(advisory["details"]),
              MAX_SUMMARY_CHARS,
            ),
      ...(fixed !== undefined ? { fixed } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(pkg.dev ? { dev: true as const } : {}),
    };
    return { alert, order: rank(alert, advisory !== undefined) };
  });
  // One alert per advisory and package version.
  const unique = new Map(
    ranked.map((each) => [dependencyAlertKey(each.alert), each]),
  );
  const sorted = [...unique.values()]
    .sort(
      (a, b) =>
        a.order - b.order ||
        (a.alert.package < b.alert.package
          ? -1
          : a.alert.package > b.alert.package
            ? 1
            : 0) ||
        (a.alert.id < b.alert.id ? -1 : 1),
    )
    .map((each) => each.alert);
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
  // `digest` is the lockfile's when one was found ("" when it was not
  // hashed), so the page does not say there is none.
  const failedWith = async (
    error: string,
    digest: string | null = previous?.digest ?? null,
  ): Promise<DependencyScan> => {
    const scan: DependencyScan = {
      scannedAt: now,
      sha: previous?.sha ?? "",
      digest,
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
      "",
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
    return failedWith(`${LOCKFILE_PATH} is not valid JSON`, digest);
  }
  if (packages.length > MAX_LOCKED_PACKAGES)
    return failedWith(
      `${LOCKFILE_PATH} pins over ${MAX_LOCKED_PACKAGES} packages and was not looked up`,
      digest,
    );
  let found: { alerts: DependencyAlert[]; omitted: number };
  try {
    found = await advisoriesFor(packages);
  } catch (error) {
    if (error instanceof OsvError) return failedWith(error.message, digest);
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
// branch marks it due, and the scheduled handler scans it within a
// minute or two (src/index.ts). The scan's lookups stay out of the
// queue, whose other steps (webhooks, auto-merge) share its subrequests.
export async function recordDependencyScans(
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
      await catalog.markDependencyScanDue(repo);
    } catch (error) {
      logger.error("dependencies.mark_failed", {
        owner: push.owner,
        repo: push.repo,
        message: errorMessage(error),
      });
    }
  }
}

// The scheduled handler's minute: repositories pushed to and those whose
// last scan is a day old, oldest first, the pushed ones ahead on even
// minutes and behind on odd ones. Each is claimed (its time set to now)
// before it is scanned, so one that fails or outlasts the minute is not
// picked again at once. At most one scan a minute looks advisories up;
// pushes that left the lockfile alone cost a read each. Taking turns
// keeps a stream of pushes that change a lockfile, each a lookup, from
// holding every other repository's daily rescan back; each side still
// gets a lookup every two minutes, 720 a day, more than the 250
// repositories the list holds need.
export async function rescanDependencies(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const pushedFirst = now.getUTCMinutes() % 2 === 0 ? 1 : -1;
  const due = (await catalog.listDependencyScans())
    .filter(
      (entry) =>
        entry.pushed === true ||
        now.getTime() - Date.parse(entry.scannedAt) >= RESCAN_AFTER_MS,
    )
    .sort(
      (a, b) =>
        pushedFirst * (Number(b.pushed === true) - Number(a.pushed === true)) ||
        (a.scannedAt < b.scannedAt ? -1 : 1),
    )
    .slice(0, MAX_RESCANS_PER_MINUTE);
  for (const entry of due) {
    let looked = false;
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
      await catalog.indexDependencyScan(repo, now.toISOString());
      const started = Date.now();
      const scan = await scanDependencies(
        env,
        catalog,
        repo,
        logger,
        entry.pushed === true ? RESCAN_AFTER_MS : 0,
      );
      looked = Date.parse(scan.scannedAt) >= started - 1000;
    } catch (error) {
      looked = true;
      logger.error("dependencies.rescan_failed", {
        owner: entry.owner,
        repo: entry.name,
        message: errorMessage(error),
      });
    }
    if (looked) break;
  }
}
