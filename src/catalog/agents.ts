// Provenance and limits per agent (docs/how-it-works.md, "Agents' work
// and limits"): who an agent's work was done for, the quotas its owner
// sets on it, and the log of what it did. Pure: the catalog keeps the
// values (Catalog.chargeAgentQuota, appendAgentActivity), src/api/agents.ts
// serves them.

// Who an agent's work was done for: its owner when the work was done, and
// the session the client named (X-Ore-Session), if any. Shown beside the
// agent wherever its work names an author; never used to decide access.
export interface Provenance {
  readonly owner: string;
  readonly session?: string;
}

// A session reference as a client sends it: a run id, a ticket, a
// conversation. Short, and of characters that need no escaping anywhere
// it is shown.
export const SESSION_HEADER = "x-ore-session";
export const MAX_SESSION_LENGTH = 64;
const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isValidSession(value: string): boolean {
  return SESSION_PATTERN.test(value);
}

export const SESSION_PROBLEM = `${SESSION_HEADER} must be 1 to ${MAX_SESSION_LENGTH} letters, digits, '.', '_', ':' or '-', starting with a letter or digit`;

// The provenance of `user`'s work, given the session a request names
// (already checked: isValidSession), or undefined for a person's.
export function provenanceOfUser(
  user: { readonly kind?: "agent"; readonly owner?: string },
  session: string | null,
): Provenance | undefined {
  if (user.kind !== "agent" || user.owner === undefined) return undefined;
  return { owner: user.owner, ...(session !== null ? { session } : {}) };
}

// The quotas an owner (or a site administrator) may set on an agent. Each
// is off until set. Windowed ones count in fixed UTC windows: an hour, or
// a day from midnight UTC.
export const AGENT_QUOTAS = [
  "pullsPerDay",
  "pushesPerHour",
  "commentsPerHour",
  "ciRunsPerDay",
  "concurrentCiRuns",
] as const;
export type AgentQuota = (typeof AGENT_QUOTAS)[number];
export type WindowedQuota = Exclude<AgentQuota, "concurrentCiRuns">;
export type AgentQuotas = { readonly [K in AgentQuota]?: number };

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const QUOTA_WINDOW_MS: Readonly<Record<WindowedQuota, number>> = {
  pullsPerDay: DAY_MS,
  pushesPerHour: HOUR_MS,
  commentsPerHour: HOUR_MS,
  ciRunsPerDay: DAY_MS,
};

// The largest value each quota takes. concurrentCiRuns is at most the
// places every user has (MAX_ACTIVE_CI_RUNS_PER_OWNER): an agent's runs
// are charged to its owner's share too.
export function quotaMaximum(quota: AgentQuota, ciPlaces: number): number {
  switch (quota) {
    case "pullsPerDay":
      return 1000;
    case "pushesPerHour":
    case "commentsPerHour":
      return 10_000;
    case "ciRunsPerDay":
      return 1000;
    case "concurrentCiRuns":
      return ciPlaces;
  }
}

// What each quota counts, for errors and the docs.
export const QUOTA_COUNTS: Readonly<Record<AgentQuota, string>> = {
  pullsPerDay: "pull requests opened a day",
  pushesPerHour: "pushes an hour",
  commentsPerHour: "comments, reviews and replies an hour",
  ciRunsPerDay: "CI runs started a day",
  concurrentCiRuns: "CI runs in CI or waiting at once",
};

// Why an agent's work is refused for one of its quotas: with when to try
// again for a windowed one.
export function quotaReason(
  quota: AgentQuota,
  limit: number,
  retryAfterSeconds?: number,
): string {
  return `agent quota ${quota} reached: at most ${limit} ${QUOTA_COUNTS[quota]}, set by the agent's owner; ${retryAfterSeconds === undefined ? "start it again once some finish" : `try again in ${retryAfterSeconds} s`}`;
}

// An agent's use of its windowed quotas: one catalog value per agent,
// one entry per quota, each the count in its current window.
export type QuotaUsage = {
  readonly [K in WindowedQuota]?: {
    readonly window: number;
    readonly count: number;
  };
};

export function windowOf(quota: WindowedQuota, now: number): number {
  return Math.floor(now / QUOTA_WINDOW_MS[quota]);
}

// The count in the current window: an entry of an earlier window counts
// nothing.
export function usedIn(
  usage: QuotaUsage,
  quota: WindowedQuota,
  now: number,
): number {
  const entry = usage[quota];
  return entry !== undefined && entry.window === windowOf(quota, now)
    ? entry.count
    : 0;
}

// When the current window ends, in Unix milliseconds.
export function windowEnd(quota: WindowedQuota, now: number): number {
  return (windowOf(quota, now) + 1) * QUOTA_WINDOW_MS[quota];
}

export type Charge =
  | { readonly ok: true; readonly usage: QuotaUsage }
  | { readonly ok: false; readonly retryAfterSeconds: number };

// Takes one from `quota` at `now` if the window has room under `limit`.
export function charge(
  usage: QuotaUsage,
  quota: WindowedQuota,
  limit: number,
  now: number,
): Charge {
  const used = usedIn(usage, quota, now);
  if (used >= limit)
    return {
      ok: false,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((windowEnd(quota, now) - now) / 1000),
      ),
    };
  return {
    ok: true,
    usage: {
      ...usage,
      [quota]: { window: windowOf(quota, now), count: used + 1 },
    },
  };
}

// ---- activity ----------------------------------------------------------------

// One thing an agent did, in its activity log: the work (as the event
// feed names it) and the repository it was done in, as it was named then.
export interface AgentActivityEntry {
  // Deterministic from the event, so a redelivered event writes the same
  // entry again rather than a second one.
  readonly id: string;
  readonly at: string;
  readonly type: "push" | "pull_request" | "issue" | "ci_run";
  readonly action: string;
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly number?: number;
  readonly ref?: string;
  readonly sha?: string;
  readonly run?: string;
  readonly provenance: Provenance;
}

// The log keeps one value per agent per hour, of at most this many
// entries (later ones that hour are counted, not kept), for
// ACTIVITY_DAYS.
export const MAX_ACTIVITY_PER_HOUR = 60;
export const ACTIVITY_DAYS = 14;
// A ref longer than this is cut in the log (refs may be long; the log's
// hourly value must stay well under the catalog's value cap).
export const MAX_ACTIVITY_REF = 100;

export interface ActivityBucket {
  readonly hour: number;
  // Oldest first.
  readonly entries: readonly AgentActivityEntry[];
  // Entries that hour past MAX_ACTIVITY_PER_HOUR.
  readonly dropped: number;
}

// An hour's place in the log's keys: counting down, so a listing is
// newest first.
export function activityOrder(hour: number): string {
  return String(999_999_999 - hour).padStart(9, "0");
}

export function hourOfOrder(order: string): number {
  return 999_999_999 - Number(order);
}

// Where a page of the log resumes: an hour's place in the keys, and the
// last entry shown (its time in Unix milliseconds and its id); the page
// after holds what sorts before it.
export const ACTIVITY_CURSOR = /^(\d{9}):(\d{13}):([0-9A-Za-z]{1,32})$/;

// A cursor that takes a whole hour: every entry sorts before it.
export const WHOLE_HOUR = "9999999999999:0";

// Entries in the order of the log: by time, then id.
export function activityBefore(
  entry: AgentActivityEntry,
  at: number,
  id: string,
): boolean {
  const ms = Date.parse(entry.at);
  return ms < at || (ms === at && entry.id < id);
}

function compareEntries(a: AgentActivityEntry, b: AgentActivityEntry): number {
  const ma = Date.parse(a.at);
  const mb = Date.parse(b.at);
  return ma !== mb ? ma - mb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// Adds entries to an hour's value, kept oldest first by time and id (a
// cursor names a place in that order, so entries that arrive late do not
// move a page): one already there (by id) is kept as it is; past the cap
// they are counted as dropped.
export function addActivity(
  bucket: ActivityBucket,
  entries: readonly AgentActivityEntry[],
): ActivityBucket {
  const seen = new Set(bucket.entries.map((entry) => entry.id));
  const kept = [...bucket.entries];
  let dropped = bucket.dropped;
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    if (kept.length >= MAX_ACTIVITY_PER_HOUR) dropped++;
    else kept.push(entry);
  }
  kept.sort(compareEntries);
  return { hour: bucket.hour, entries: kept, dropped };
}
