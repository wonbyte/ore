// Stars: a user marks a repository they can read, and finds it again in
// their own list. A repository's stargazers are listed to its readers.
//
// The repository's list of logins decides whether a user starred it
// (catalog.setStar); the user's own list is an index, newest last, whose
// entries may since be stale: the repository deleted, replaced by another
// of the same name, or no longer readable. GET /api/user/starred checks
// each entry it shows and drops the ones that are gone for good.

import { effectiveRole } from "../auth/principal";
import type { RepoRecord } from "../catalog/model";
import { HttpError, isHttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json, noContent } from "../http";
import {
  loadRepo,
  param,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

// A page of the caller's stars: each is checked against the catalog.
const PAGE = 20;
// A page of a repository's stargazers.
const GAZERS_PAGE = 100;

async function star(context: ApiContext, starred: boolean): Promise<Response> {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot star");
  const repo = starred
    ? (await loadRepo(context, "read", false, true)).repo
    : await unstarrable(context, principal.user.login);
  if (repo.state !== "active")
    throw new HttpError("conflict", "the repository is not ready");
  await context.catalog.setStar(repo, principal.user.login, starred);
  return noContent();
}

// The repository to unstar: one the caller can read, or one they starred
// before losing access to it (they knew it then; the repository's list
// says so), so a star is never stuck on a repository they cannot reach.
async function unstarrable(
  context: ApiContext,
  login: string,
): Promise<RepoRecord> {
  try {
    return (await loadRepo(context, "read", false, true)).repo;
  } catch (error) {
    if (!isHttpError(error) || error.status !== 404) throw error;
    const repo = await context.catalog.getRepo(
      param(context, "owner"),
      param(context, "name"),
    );
    if (
      repo === null ||
      repo.state !== "active" ||
      !(await context.catalog.getStargazers(repo)).includes(login)
    )
      throw error;
    return repo;
  }
}

// PUT /api/repos/:owner/:name/star
export const starRepo: ApiHandler = (context) => star(context, true);

// DELETE /api/repos/:owner/:name/star
export const unstarRepo: ApiHandler = (context) => star(context, false);

// GET /api/repos/:owner/:name/stargazers?before=: who starred it, newest
// first, GAZERS_PAGE at a time, and whether the caller did. `before` is a
// position from a previous page's `next`.
export const listStargazers: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const gazers = await context.catalog.getStargazers(access.repo);
  const login = access.principal?.user.login;
  const before = position(context, gazers.length);
  const start = Math.max(0, before - GAZERS_PAGE);
  return json({
    count: gazers.length,
    starred: login !== undefined && gazers.includes(login),
    stargazers: gazers.slice(start, before).reverse(),
    next: start > 0 ? start : null,
  });
};

function position(context: ApiContext, length: number): number {
  const raw = new URL(context.request.url).searchParams.get("before");
  return raw === null || !/^\d{1,6}$/.test(raw)
    ? length
    : Math.min(Number(raw), length);
}

// GET /api/user/starred?before=: the caller's starred repositories, newest
// first, PAGE at a time (each checked). `before` is a position in the list from a
// previous page's `next`.
export const listStarred: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const login = principal.user.login;
  const entries = await context.catalog.getUserStars(login);
  const before = position(context, entries.length);
  const start = Math.max(0, before - PAGE);
  const page = entries.slice(start, before).reverse();
  const checked = await Promise.all(
    page.map(async (entry) => {
      const repo = await context.catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      if (
        repo === null ||
        repo.generation !== entry.generation ||
        repo.state === "deleting"
      )
        return { entry, stale: true } as const;
      if (repo.state !== "active") return { entry, stale: false } as const;
      // Readable now? A private repository the caller lost access to is
      // left out, not dropped: access may come back, and the caller can
      // still unstar it.
      const [role, gazers] = await Promise.all([
        context.catalog.resolveRole(repo, principal.user),
        context.catalog.getStargazers(repo),
      ]);
      // A star the repository's list does not hold (a crash between the
      // two writes) is not one.
      if (!gazers.includes(login)) return { entry, stale: true } as const;
      if (!roleAtLeast(effectiveRole(principal, role), "read"))
        return { entry, stale: false } as const;
      return { entry, stale: false, repo } as const;
    }),
  );
  const stale = checked.filter((c) => c.stale).map((c) => c.entry);
  const shown = checked.flatMap((c) =>
    "repo" in c && c.repo !== undefined
      ? [
          {
            owner: c.repo.owner,
            name: c.repo.name,
            fullName: `${c.repo.owner}/${c.repo.name}`,
            description: c.repo.description,
            visibility: c.repo.visibility,
            starredAt: c.entry.at,
          },
        ]
      : [],
  );
  await context.catalog.pruneUserStars(login, stale);
  return json({ repos: shown, next: start > 0 ? start : null });
};
