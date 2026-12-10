// The explore page: recently active public repositories, or those under
// one topic, from the catalog's explore lists. Entries are checked as they
// are read (the repository may since be gone, private or another of that
// name) and stale ones dropped.

import {
  TOPIC_PATTERN,
  type ExploreEntry,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json } from "../http";
import type { ApiHandler } from "./handlers";

const PAGE = 25;
const MAX_PAGE = 10;

function summary(repo: RepoRecord) {
  return {
    owner: repo.owner,
    name: repo.name,
    description: repo.description,
    topics: repo.topics ?? [],
    lastPushAt: repo.lastPushAt,
    fork: repo.forkedFrom !== undefined,
    archived: repo.archived !== undefined,
  };
}

export const explore: ApiHandler = async (context) => {
  const rawTopic = context.url.searchParams.get("topic");
  const topic = rawTopic === null || rawTopic === "" ? null : rawTopic;
  if (topic !== null && !TOPIC_PATTERN.test(topic))
    throw new HttpError("unprocessable", "invalid topic");
  const rawPage = context.url.searchParams.get("page") ?? "1";
  const page = /^[1-9][0-9]?$/.test(rawPage) ? Number(rawPage) : NaN;
  if (!(page >= 1 && page <= MAX_PAGE))
    throw new HttpError("unprocessable", `page must be 1 to ${MAX_PAGE}`);
  const entries = await context.catalog.listExplore(topic);
  const slice = entries.slice((page - 1) * PAGE, page * PAGE);
  const repos: ReturnType<typeof summary>[] = [];
  const stale: ExploreEntry[] = [];
  for (let at = 0; at < slice.length; at += 8) {
    const chunk = slice.slice(at, at + 8);
    const found = await Promise.all(
      chunk.map((entry) =>
        context.catalog.findRepo(entry.owner, entry.name, entry.generation),
      ),
    );
    for (const [index, repo] of found.entries()) {
      const entry = chunk[index]!;
      if (
        repo === null ||
        repo.generation !== entry.generation ||
        repo.visibility !== "public" ||
        repo.state !== "active" ||
        (topic !== null && !(repo.topics ?? []).includes(topic))
      )
        stale.push(entry);
      else repos.push(summary(repo));
    }
  }
  if (stale.length > 0)
    context.ctx.waitUntil(
      context.catalog.pruneExplore(topic, stale).catch((error: unknown) =>
        context.logger.warn("explore.prune_failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  return json({
    topic,
    repos,
    next: page < MAX_PAGE && entries.length > page * PAGE ? page + 1 : null,
  });
};

// At most this many featured repositories.
export const MAX_FEATURED = 6;

// The repositories the front page offers visitors to look around in:
// those FEATURED_REPOS names ("owner/name", separated by spaces or
// commas), in that order, that are public and active. Unset: none. Names
// that answer for nothing, or for a private repository, are skipped
// without saying which, so the list never tells a visitor more than
// Explore would.
export const featured: ApiHandler = async (context) => {
  const configured = (context.env as { FEATURED_REPOS?: string })
    .FEATURED_REPOS;
  const names = (configured ?? "")
    .split(/[\s,]+/)
    .filter((n) => n !== "")
    .slice(0, MAX_FEATURED);
  const found = await Promise.all(
    names.map((full) => {
      const [owner, name, extra] = full.split("/");
      if (!owner || !name || extra !== undefined) return null;
      // semguard: -repo-access-checked -- only public, active repositories are listed below, which anyone may read, and the names come from the operator's configuration
      return context.catalog.getRepo(owner, name);
    }),
  );
  const seen = new Set<string>();
  const repos: ReturnType<typeof summary>[] = [];
  for (const repo of found) {
    if (
      repo === null ||
      repo.visibility !== "public" ||
      repo.state !== "active" ||
      seen.has(repo.generation)
    )
      continue;
    seen.add(repo.generation);
    repos.push(summary(repo));
  }
  return json({ repos });
};
