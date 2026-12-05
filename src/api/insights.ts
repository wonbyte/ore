// Repository insights: who wrote the commits on a branch, and how many
// commits landed each week over the last year.
//
// GET /api/repos/:owner/:name/contributors?ref= reads the branch's
// first-parent line (as `git log --first-parent` lists it), at most
// INSIGHTS_SCAN commits in one storage call, and counts them by author.
// Authors are told apart by email address (case-insensitive), or by name
// when a commit has no email; the name shown is the one on the author's
// newest commit. Email addresses are not returned: the page needs only the
// counts, and a reader who wants them can read the commits themselves.
// `complete` is false when the line goes on past what was read.

import { httpErrorForArtifacts } from "../artifacts/errors";
import { HttpError } from "../errors";
import { json } from "../http";
import { loadRepo, type ApiHandler } from "./handlers";

// Commits read at most: the most one storage call returns.
export const INSIGHTS_SCAN = 1000;
// Contributors listed at most, most commits first.
export const MAX_CONTRIBUTORS = 100;
// Weeks of activity, oldest first, the last one being this week.
export const ACTIVITY_WEEKS = 52;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export interface Contributor {
  readonly name: string;
  readonly commits: number;
  // Author dates (ISO, UTC) of their first and newest commits read.
  readonly firstAt: string;
  readonly lastAt: string;
}

export interface Insights {
  // Commits read and contributors found among them (before the cap).
  readonly commits: number;
  readonly contributorCount: number;
  readonly contributors: Contributor[];
  // Commits by author week: `start` is a Monday (UTC, YYYY-MM-DD).
  readonly weeks: { readonly start: string; readonly commits: number }[];
  readonly complete: boolean;
}

// Monday 00:00 UTC of the week that holds `ms`. 1970-01-01 was a
// Thursday, so weeks counted from the epoch are shifted by four days.
function weekStart(ms: number): number {
  const day = Math.floor(ms / DAY_MS);
  return (day - ((day + 3) % 7)) * DAY_MS;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

// The counts for `commits` (newest first, as storage lists them), with
// weeks ending at the week of `now`.
export function summarize(
  commits: readonly ArtifactsCommitMetadata[],
  complete: boolean,
  now: number,
): Insights {
  const authors = new Map<
    string,
    { name: string; commits: number; first: number; last: number }
  >();
  const thisWeek = weekStart(now);
  const firstWeek = thisWeek - (ACTIVITY_WEEKS - 1) * WEEK_MS;
  const weekly = new Array<number>(ACTIVITY_WEEKS).fill(0);
  for (const commit of commits) {
    const email = commit.author.email.trim().toLowerCase();
    const name = commit.author.name.trim() || email || "unknown";
    const key = email === "" ? `name:${name}` : `email:${email}`;
    const at = commit.authoredAt;
    const known = authors.get(key);
    if (known === undefined) {
      authors.set(key, { name, commits: 1, first: at, last: at });
    } else {
      known.commits += 1;
      // The name on the newest commit wins: a renamed author shows as now.
      if (at > known.last) {
        known.last = at;
        known.name = name;
      }
      if (at < known.first) known.first = at;
    }
    // Dates come from the commit and may be anything: only the weeks
    // shown count, and a date ahead of now counts in none.
    const week = Math.floor((weekStart(at * 1000) - firstWeek) / WEEK_MS);
    if (week >= 0 && week < ACTIVITY_WEEKS) weekly[week]! += 1;
  }
  const contributors = [...authors.values()]
    .sort(
      (a, b) =>
        b.commits - a.commits || b.last - a.last || (a.name < b.name ? -1 : 1),
    )
    .slice(0, MAX_CONTRIBUTORS)
    .map((author) => ({
      name: author.name,
      commits: author.commits,
      firstAt: iso(author.first),
      lastAt: iso(author.last),
    }));
  return {
    commits: commits.length,
    contributorCount: authors.size,
    contributors,
    weeks: weekly.map((count, index) => ({
      start: new Date(firstWeek + index * WEEK_MS).toISOString().slice(0, 10),
      commits: count,
    })),
    complete,
  };
}

export const getContributors: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") || access.repo.defaultBranch;
  if (ref.length > 256) throw new HttpError("unprocessable", "invalid ref");
  let commits: ArtifactsCommitMetadata[];
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    commits = await repo.log({ ref, limit: INSIGHTS_SCAN });
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
  const last = commits.at(-1);
  // A full read whose oldest commit has a parent stops short of the root.
  const complete =
    commits.length < INSIGHTS_SCAN ||
    last === undefined ||
    last.parents.length === 0;
  return json({ ref, ...summarize(commits, complete, Date.now()) });
};
