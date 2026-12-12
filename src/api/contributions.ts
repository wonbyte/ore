// GET /api/users/:login/contributions: a person's contributions over the
// last year (src/stats/contributions.ts), for their profile's graph. The
// year runs from the Sunday 52 weeks before this week's to today (UTC),
// so the graph has whole weeks. Only repositories the viewer may read
// now count: each repository is checked once, the busiest first, and only
// the REPO_CHECKS busiest are (a person's activity past them does not
// show). `complete` is false when the counts could not be read.

import { HttpError } from "../errors";
import { json } from "../http";
import { log } from "../log";
import { isValidName, type RepoRecord } from "../catalog/model";
import { dayOf, listContributions } from "../stats/contributions";
import { param, type ApiHandler } from "./handlers";
import { reader } from "./sitesearch";

export const REPO_CHECKS = 50;
// Repositories listed, busiest first.
const TOP_REPOS = 6;

// The first day of the graph: the Sunday 52 weeks before this week's.
export function yearStart(now: number): string {
  const today = new Date(dayOf(now));
  const back = 52 * 7 + today.getUTCDay();
  return dayOf(today.getTime() - back * 86_400_000);
}

export const listUserContributions: ApiHandler = async (context) => {
  const login = param(context, "login");
  const user = isValidName(login)
    ? await context.catalog.findUser(login)
    : null;
  if (user === null) throw new HttpError("not_found", "user not found");
  const now = Date.now();
  const from = yearStart(now);
  const to = dayOf(now);
  const db = context.env.SEARCH;
  const empty = {
    login: user.login,
    // An agent's owner, who answers for it (its profile says so); null
    // for a person.
    agentOf: user.kind === "agent" ? (user.owner ?? null) : null,
    from,
    to,
    total: 0,
    kinds: { commits: 0, issues: 0, pulls: 0, reviews: 0 },
    days: [] as { date: string; count: number }[],
    repos: [] as { owner: string; name: string; count: number }[],
    complete: true,
  };
  if (db === undefined) return json({ ...empty, complete: false });
  let read: Awaited<ReturnType<typeof listContributions>>;
  try {
    read = await listContributions(db, user.login, from);
  } catch (error) {
    log("error", "contributions.unavailable", {
      message: error instanceof Error ? error.message : String(error),
    });
    return json({ ...empty, complete: false });
  }
  const rows = read.filter((row) => row.day <= to);
  // Each repository once, the busiest first.
  const byRepo = new Map<
    string,
    { owner: string; name: string; generation: string; count: number }
  >();
  for (const row of rows) {
    const count = row.commits + row.issues + row.pulls + row.reviews;
    const entry = byRepo.get(row.generation) ?? {
      owner: row.owner,
      name: row.name,
      generation: row.generation,
      count: 0,
    };
    entry.count += count;
    byRepo.set(row.generation, entry);
  }
  const ordered = [...byRepo.values()].sort((a, b) => b.count - a.count);
  const checking = ordered.slice(0, REPO_CHECKS);
  const canRead = reader(context);
  const readable = new Map<string, RepoRecord>();
  for (let at = 0; at < checking.length; at += 8) {
    const chunk = checking.slice(at, at + 8);
    const repos = await Promise.all(
      chunk.map(async (entry) => {
        const repo = await context.catalog.findRepo(
          entry.owner,
          entry.name,
          entry.generation,
        );
        return repo !== null &&
          repo.generation === entry.generation &&
          (await canRead(repo))
          ? repo
          : null;
      }),
    );
    for (const repo of repos)
      if (repo !== null) readable.set(repo.generation, repo);
  }
  const days = new Map<string, number>();
  const kinds = { commits: 0, issues: 0, pulls: 0, reviews: 0 };
  for (const row of rows) {
    if (!readable.has(row.generation)) continue;
    kinds.commits += row.commits;
    kinds.issues += row.issues;
    kinds.pulls += row.pulls;
    kinds.reviews += row.reviews;
    const count = row.commits + row.issues + row.pulls + row.reviews;
    days.set(row.day, (days.get(row.day) ?? 0) + count);
  }
  const total = kinds.commits + kinds.issues + kinds.pulls + kinds.reviews;
  return json({
    ...empty,
    total,
    kinds,
    days: [...days].map(([date, count]) => ({ date, count })),
    // Under the names they have now.
    repos: ordered
      .filter((entry) => readable.has(entry.generation))
      .slice(0, TOP_REPOS)
      .map((entry) => {
        const repo = readable.get(entry.generation)!;
        return { owner: repo.owner, name: repo.name, count: entry.count };
      }),
  });
};
