// The admin page's API (docs/how-it-works.md, "Administration"), for
// site administrators with an admin-scoped token, and the operator:
//   GET  /api/admin/status                 what is set up, and counts
//   GET  /api/admin/users?after=           the directory of users, 50 a page
//   PATCH /api/admin/users/:login          { siteAdmin }
//   POST /api/admin/users/:login/suspend   revokes everything they hold
//   POST /api/admin/users/:login/restore   lifts it; answers a new
//                                          admin-scoped token, once
// An administrator cannot change their own standing here, so one cannot
// lock out the last of them by accident.

import { isAdminRequest } from "../auth/principal";
import { githubOAuthConfig } from "../auth/github";
import { isValidLogin, type UserRecord } from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { mailFrom } from "../mail";
import {
  newPat,
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { signupOpen } from "./invites";

const PAGE = 50;

// Who acts: a site administrator's login, or null for the operator.
export async function requireSiteAdmin(
  context: ApiContext,
): Promise<string | null> {
  if (
    context.principal === undefined &&
    isAdminRequest(context.request, context.env.ADMIN_TOKEN)
  )
    return null;
  const principal = await requirePrincipal(context);
  if (!principal.user.siteAdmin)
    throw new HttpError("forbidden", "only site administrators may do that");
  requireAdminScope(principal, "administer ore");
  return principal.user.login;
}

export function userView(user: UserRecord) {
  return {
    login: user.login,
    name: user.name,
    kind: user.kind ?? "human",
    owner: user.owner ?? null,
    siteAdmin: user.siteAdmin,
    createdAt: user.createdAt,
    suspended: user.suspended ?? null,
  };
}

export const adminStatus: ApiHandler = async (context) => {
  await requireSiteAdmin(context);
  let users = 0;
  let after: string | undefined;
  for (;;) {
    const page = await context.catalog.listDirectory(after, 1000);
    users += page.logins.length;
    if (page.next === null) break;
    after = page.next;
  }
  const invites = await context.catalog.listInvites();
  const now = Date.now();
  return json({
    users,
    pendingInvites: invites.filter(
      ({ value }) =>
        value.used === undefined && Date.parse(value.expiresAt) > now,
    ).length,
    email: mailFrom(context.env),
    github: githubOAuthConfig(context.env) !== null,
    signup: signupOpen(context.env),
    ssh:
      (context.env as { SSH_GATEWAY?: string }).SSH_GATEWAY === "on"
        ? ((context.env as { SSH_HOST?: string }).SSH_HOST ?? null)
        : null,
    publicUrl: context.env.PUBLIC_URL,
  });
};

export const adminUsers: ApiHandler = async (context) => {
  await requireSiteAdmin(context);
  const after = context.url.searchParams.get("after") ?? undefined;
  if (after !== undefined && !isValidLogin(after))
    throw new HttpError("unprocessable", "after must be a login");
  const page = await context.catalog.listDirectory(after, PAGE);
  const users = await Promise.all(
    page.logins.map((login) => context.catalog.getUser(login)),
  );
  return json({
    users: users
      .filter((user): user is UserRecord => user !== null)
      .map(userView),
    next: page.next,
  });
};

async function target(
  context: ApiContext,
  actor: string | null,
): Promise<string> {
  const login = param(context, "login");
  if (!isValidLogin(login)) throw new HttpError("not_found", "user not found");
  if (login === actor)
    throw new HttpError(
      "conflict",
      "you cannot change your own standing; ask another administrator",
    );
  return login;
}

export const updateAdminUser: ApiHandler = async (context) => {
  const actor = await requireSiteAdmin(context);
  const login = await target(context, actor);
  const body = await readJson<{ siteAdmin?: unknown }>(context.request);
  if (typeof body.siteAdmin !== "boolean")
    throw new HttpError("unprocessable", "siteAdmin must be a boolean");
  const siteAdmin = body.siteAdmin;
  const user = await context.catalog.updateUser(login, (current) => {
    if (current.kind === "agent" && siteAdmin)
      throw new HttpError(
        "unprocessable",
        "an agent cannot be a site administrator",
      );
    return { ...current, siteAdmin };
  });
  context.logger.info("admin.site_admin", {
    by: actor ?? "operator",
    login,
    siteAdmin,
  });
  return json(userView(user));
};

export const suspendUser: ApiHandler = async (context) => {
  const actor = await requireSiteAdmin(context);
  const login = await target(context, actor);
  const at = new Date().toISOString();
  // One write: the cutoff ends every token, session, passkey, SSH key and
  // GitHub link they hold, and the mark says why.
  const user = await context.catalog.updateUser(login, (current) => ({
    ...current,
    tokensValidFrom: at,
    suspended: current.suspended ?? { at, by: actor ?? "operator" },
  }));
  context.logger.info("admin.suspended", { by: actor ?? "operator", login });
  return json(userView(user));
};

export const restoreUser: ApiHandler = async (context) => {
  const actor = await requireSiteAdmin(context);
  const login = await target(context, actor);
  const user = await context.catalog.updateUser(login, (current) => {
    if (current.suspended === undefined)
      throw new HttpError("conflict", "that user is not suspended");
    const { suspended: _lifted, ...rest } = current;
    return rest;
  });
  // Their old credentials stay revoked: this is their way back in.
  const pat = await newPat(
    context,
    login,
    `Restored by ${actor ?? "the operator"}`,
    "admin",
    new Date(Date.now() + 7 * 86_400_000).toISOString(),
  );
  context.logger.info("admin.restored", { by: actor ?? "operator", login });
  return json({
    user: userView(user),
    token: pat.token,
    expiresAt: pat.record.expiresAt,
  });
};
