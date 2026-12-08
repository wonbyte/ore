// A repository's static site (docs/how-it-works.md, "Static sites"): its
// admins choose a branch and a folder (the root or docs/), and the site is
// served from it as it is now (src/sites/serve.ts), while the repository
// is public.
//
// GET    /api/repos/:owner/:name/site
// PUT    /api/repos/:owner/:name/site   {branch, dir?: "" | "docs"}
// DELETE /api/repos/:owner/:name/site

import type { RepoRecord, RepoSite } from "../catalog/model";
import { HttpError } from "../errors";
import { isValidBranchName } from "../git/refs";
import { json, noContent, readJson } from "../http";
import { siteUrl } from "../sites/host";
import { recordRepoAudit } from "./audit";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";

export function siteView(env: Env, repo: RepoRecord) {
  const url = siteUrl(env, repo);
  return {
    // Null when sites are off here or the owner's name cannot be a host
    // (it is not one DNS label, or the domain keeps it for itself).
    url,
    site:
      repo.site === undefined
        ? null
        : {
            branch: repo.site.branch,
            dir: repo.site.dir,
            by: repo.site.by,
            at: repo.site.at,
            // Served only while public.
            live: url !== null && repo.visibility === "public",
          },
  };
}

// GET /api/repos/:owner/:name/site
export const getSite: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read", false, true);
  return json(siteView(context.env, repo));
};

async function change(
  context: ApiContext,
  next: (login: string) => RepoSite | null,
  removing = false,
): Promise<RepoRecord> {
  // Taking a site down works on an archived repository, whose site stays
  // up otherwise; publishing one is a change it does not take.
  const { repo, principal } = await loadRepo(context, "admin", false, removing);
  if (principal === null) throw new HttpError("unauthorized", "sign in");
  const login = principal.user.login;
  const site = next(login);
  if (site !== null && siteUrl(context.env, repo) === null)
    throw new HttpError(
      "unprocessable",
      "sites are not available for this owner",
    );
  const updated = await context.catalog.updateRepo(repo, (current) => {
    if (current.generation !== repo.generation || current.state !== "active")
      throw new HttpError("not_found", "repository not found");
    if (site === null) {
      if (current.site === undefined) return current;
      const { site: _, ...rest } = current;
      return rest;
    }
    return { ...current, site };
  });
  context.logger.info(site === null ? "site.removed" : "site.set", {
    owner: updated.owner,
    repo: updated.name,
  });
  await recordRepoAudit(
    context,
    updated.owner,
    login,
    site === null ? "repo.site_removed" : "repo.site_set",
    updated.name,
    site === null
      ? undefined
      : `${site.branch}${site.dir === "" ? "" : ` /${site.dir}`}`,
  );
  return updated;
}

// PUT /api/repos/:owner/:name/site {branch, dir?}
export const setSite: ApiHandler = async (context) => {
  const body = await readJson<{ branch?: unknown; dir?: unknown }>(
    context.request,
    4096,
  );
  if (typeof body.branch !== "string" || !isValidBranchName(body.branch))
    throw new HttpError("unprocessable", "branch must be a branch name");
  const dir = body.dir ?? "";
  if (dir !== "" && dir !== "docs")
    throw new HttpError("unprocessable", 'dir must be "" or "docs"');
  const branch = body.branch;
  const updated = await change(context, (by) => ({
    branch,
    dir,
    by,
    at: new Date().toISOString(),
  }));
  return json(siteView(context.env, updated));
};

// DELETE /api/repos/:owner/:name/site
export const deleteSite: ApiHandler = async (context) => {
  await change(context, () => null, true);
  return noContent();
};
