// Teams of an organisation: named groups of its members that a
// repository can grant a role (read, write or admin), and that CODEOWNERS
// can name as `@org/team`. Organisation members see the teams; its admins
// manage them. A repository's admins grant its access to teams.

import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  MAX_TEAM_DESCRIPTION,
  MAX_TEAM_NAME,
  TEAM_SLUG,
  teamSlug,
  type CollaboratorRole,
  type OrgTeam,
} from "../catalog/model";
import {
  loadRepo,
  loginParam,
  optionalString,
  param,
  requireOrgAdmin,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
  type RepoAccess,
} from "./handlers";
import { recordAudit, recordRepoAudit } from "./audit";

// The organisation, when the caller may see its teams (a member or a
// site admin); a 404 otherwise, as for its members list.
async function requireOrgMember(context: ApiContext, org: string) {
  if ((await context.catalog.getOrg(org)) === null)
    throw new HttpError("not_found", "organisation not found");
  const principal = await requirePrincipal(context);
  if (
    !principal.user.siteAdmin &&
    (await context.catalog.getMembership(org, principal.user.login)) === null
  )
    throw new HttpError("not_found", "organisation not found");
  return principal;
}

function teamParam(context: ApiContext): string {
  const slug = param(context, "team");
  if (!TEAM_SLUG.test(slug)) throw new HttpError("not_found", "team not found");
  return slug;
}

function teamName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError("unprocessable", "name is required");
  const name = value.trim();
  if (name.length > MAX_TEAM_NAME)
    throw new HttpError(
      "unprocessable",
      `name must be at most ${MAX_TEAM_NAME} characters`,
    );
  return name;
}

function teamView(team: OrgTeam) {
  return {
    slug: team.slug,
    name: team.name,
    description: team.description,
    members: team.members,
    createdAt: team.createdAt,
    createdBy: team.createdBy,
  };
}

export const listTeams: ApiHandler = async (context) => {
  const org = param(context, "org");
  await requireOrgMember(context, org);
  const teams = await context.catalog.listTeams(org);
  return json({ teams: teams.map(teamView) });
};

export const createTeam: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const body = await readJson<{ name?: unknown; description?: unknown }>(
    context.request,
  );
  const name = teamName(body.name);
  const description =
    optionalString(body.description, "description", MAX_TEAM_DESCRIPTION) ?? "";
  const slug = teamSlug(name);
  if (!TEAM_SLUG.test(slug))
    throw new HttpError(
      "unprocessable",
      "name must contain a letter or a digit",
    );
  const team: OrgTeam = {
    id: crypto.randomUUID(),
    slug,
    name,
    description,
    createdAt: new Date().toISOString(),
    createdBy: principal.user.login,
    members: 0,
  };
  await context.catalog.createTeam(org, team);
  await recordAudit(context, org, principal.user.login, "team.created", slug);
  return json(teamView(team), 201);
};

export const getTeam: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgMember(context, org);
  const found = await context.catalog.getTeam(org, teamParam(context));
  if (found === null) throw new HttpError("not_found", "team not found");
  const membership = principal.user.siteAdmin
    ? "admin"
    : await context.catalog.getMembership(org, principal.user.login);
  return json({
    ...teamView(found.team),
    memberLogins: found.members,
    mayManage: membership === "admin",
  });
};

export const updateTeam: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const body = await readJson<{ name?: unknown; description?: unknown }>(
    context.request,
  );
  const change: { name?: string; description?: string } = {};
  if (body.name !== undefined) change.name = teamName(body.name);
  const description = optionalString(
    body.description,
    "description",
    MAX_TEAM_DESCRIPTION,
  );
  if (description !== undefined) change.description = description;
  const slug = teamParam(context);
  const before = (await context.catalog.getTeam(org, slug))?.team;
  const team = await context.catalog.updateTeam(org, slug, change);
  // What changed, for the log: a team keeps its handle, so a new name is
  // worth naming.
  const changed = [
    ...(before !== undefined && team.name !== before.name
      ? [`renamed from "${before.name}" to "${team.name}"`]
      : []),
    ...(before !== undefined && team.description !== before.description
      ? ["description changed"]
      : []),
  ];
  if (changed.length > 0)
    await recordAudit(
      context,
      org,
      principal.user.login,
      "team.updated",
      team.slug,
      changed.join("; "),
    );
  return json(teamView(team));
};

export const deleteTeam: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const slug = teamParam(context);
  await context.catalog.deleteTeam(org, slug);
  await recordAudit(context, org, principal.user.login, "team.deleted", slug);
  return noContent();
};

// Only a member of the organisation can join one of its teams.
export const addTeamMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const slug = teamParam(context);
  const login = loginParam(context);
  if ((await context.catalog.getMembership(org, login)) === null)
    throw new HttpError("unprocessable", `${login} is not a member of ${org}`);
  if (await context.catalog.setTeamMember(org, slug, login, true))
    await recordAudit(
      context,
      org,
      principal.user.login,
      "team.member_added",
      slug,
      login,
    );
  return json({ login });
};

export const removeTeamMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const slug = teamParam(context);
  const login = loginParam(context);
  if (await context.catalog.setTeamMember(org, slug, login, false))
    await recordAudit(
      context,
      org,
      principal.user.login,
      "team.member_removed",
      slug,
      login,
    );
  return noContent();
};

// ---- a repository's teams -------------------------------------------------

// Whether the caller may see the organisation's teams: a member or a
// site admin. A repository admin from outside (a collaborator) sees only
// the teams the repository grants.
async function seesTeams(
  context: ApiContext,
  access: RepoAccess,
): Promise<boolean> {
  return (
    access.principal?.user.siteAdmin === true ||
    (access.principal !== null &&
      (await context.catalog.getMembership(
        access.repo.owner,
        access.principal.user.login,
      )) !== null)
  );
}

// Granting picks among the organisation's teams, so it takes one of its
// members (or a site admin) as well as a repository admin.
async function orgOwned(context: ApiContext) {
  const access = await loadRepo(context, "admin");
  const owner = await context.catalog.getOwner(access.repo.owner);
  if (owner?.kind !== "org")
    throw new HttpError(
      "unprocessable",
      "only an organisation's repositories grant access to teams",
    );
  if (!(await seesTeams(context, access)))
    throw new HttpError(
      "forbidden",
      "only members of the organisation can grant its teams access",
    );
  return access;
}

// The teams granted access, and (for the settings page's picker, to
// those who may see them) all of the organisation's teams. `org` is
// false for a user's repository, which has no teams to grant.
export const listRepoTeams: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const [owner, grants, teams, sees] = await Promise.all([
    context.catalog.getOwner(access.repo.owner),
    context.catalog.getRepoTeams(access.repo),
    context.catalog.listTeams(access.repo.owner),
    seesTeams(context, access),
  ]);
  // A grant to a deleted team is not shown; it grants nothing.
  return json({
    org: owner?.kind === "org",
    teams: teams.flatMap((team) => {
      const role = grants[team.id];
      return role === undefined ? [] : [{ ...teamView(team), role }];
    }),
    available: sees ? teams.map(teamView) : [],
    mayGrant: sees && owner?.kind === "org",
  });
};

export const setRepoTeam: ApiHandler = async (context) => {
  const access = await orgOwned(context);
  const body = await readJson<{ role?: unknown }>(context.request);
  if (body.role !== "read" && body.role !== "write" && body.role !== "admin")
    throw new HttpError("unprocessable", "role must be read, write or admin");
  const role: CollaboratorRole = body.role;
  const found = await context.catalog.getTeam(
    access.repo.owner,
    teamParam(context),
  );
  if (found === null) throw new HttpError("not_found", "team not found");
  const changed = await context.catalog.setRepoTeam(
    access.repo,
    found.team.id,
    role,
  );
  if (changed && access.principal !== null)
    await recordRepoAudit(
      context,
      access.repo.owner,
      access.principal.user.login,
      "repo.team_set",
      access.repo.name,
      `${found.team.slug}: ${role}`,
    );
  return json({ ...teamView(found.team), role });
};

export const removeRepoTeam: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const found = await context.catalog.getTeam(
    access.repo.owner,
    teamParam(context),
  );
  if (found === null) throw new HttpError("not_found", "team not found");
  const changed = await context.catalog.setRepoTeam(
    access.repo,
    found.team.id,
    null,
  );
  if (changed && access.principal !== null)
    await recordRepoAudit(
      context,
      access.repo.owner,
      access.principal.user.login,
      "repo.team_removed",
      access.repo.name,
      found.team.slug,
    );
  return noContent();
};
