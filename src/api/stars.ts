// Stars: a user marks a repository they can read, and finds it again in
// their own list. A repository's stargazers are listed to its readers.
//
// The repository's list of logins decides whether a user starred it
// (catalog.setStar); the user's own list is an index, newest last, whose
// entries may since be stale: the repository deleted, replaced by another
// of the same name, or no longer readable. GET /api/user/starred checks
// each entry it shows and drops the ones that are gone for good.

import { effectiveRole } from "../auth/principal";
import type { StarEntry } from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json, noContent } from "../http";
import {
  loadRepo,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

const PAGE = 30;

async function star(context: ApiContext, starred: boolean): Promise<Response> {
  const access = await loadRepo(context, "read");
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot star");
  if (access.repo.state !== "active")
    throw new HttpError("conflict", "the repository is not ready");
  await context.catalog.setStar(access.repo, principal.user.login, starred);
  return noContent();
}

// PUT /api/repos/:owner/:name/star
export const starRepo: ApiHandler = (context) => star(context, true);

// DELETE /api/repos/:owner/:name/star
export const unstarRepo: ApiHandler = (context) => star(context, false);

// GET /api/repos/:owner/:name/stargazers: who starred it, newest first,
// and whether the caller did.
export const listStargazers: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const gazers = await context.catalog.getStargazers(access.repo);
  const login = access.principal?.user.login;
  return json({
    count: gazers.length,
    starred: login !== undefined && gazers.includes(login),
    stargazers: [...gazers].reverse(),
  });
};

// GET /api/user/starred?before=: the caller's starred repositories, newest
// first, PAGE at a time. `before` is a position in the list from a
// previous page's `next`.
export const listStarred: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const login = principal.user.login;
  const entries = await context.catalog.getUserStars(login);
  const raw = new URL(context.request.url).searchParams.get("before");
  const before =
    raw === null || !/^\d{1,5}$/.test(raw)
      ? entries.length
      : Math.min(Number(raw), entries.length);
  const start = Math.max(0, before - PAGE);
  const page = entries.slice(start, before).reverse();
  const stale: StarEntry[] = [];
  const shown: Record<string, unknown>[] = [];
  for (const entry of page) {
    const repo = await context.catalog.getRepo(entry.owner, entry.name);
    if (
      repo === null ||
      repo.generation !== entry.generation ||
      repo.state === "deleting"
    ) {
      stale.push(entry);
      continue;
    }
    if (repo.state !== "active") continue;
    // Readable now? A private repository the caller lost access to is
    // left out, not dropped: access may come back.
    const role = effectiveRole(
      principal,
      await context.catalog.resolveRole(repo, principal.user),
    );
    if (!roleAtLeast(role, "read")) continue;
    // A star the repository's list does not hold (a crash between the
    // two writes) is not one.
    if (!(await context.catalog.getStargazers(repo)).includes(login)) {
      stale.push(entry);
      continue;
    }
    shown.push({
      owner: repo.owner,
      name: repo.name,
      fullName: `${repo.owner}/${repo.name}`,
      description: repo.description,
      visibility: repo.visibility,
      starredAt: entry.at,
    });
  }
  await context.catalog.pruneUserStars(login, stale);
  return json({ repos: shown, next: start > 0 ? start : null });
};
