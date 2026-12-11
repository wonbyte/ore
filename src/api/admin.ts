// The admin page's API (docs/how-it-works.md, "Administration"), for
// site administrators with an admin-scoped token, and the operator:
//   GET  /api/admin/status                 what is set up, and counts
//   GET  /api/admin/users?after=           the directory of users, 50 a page
//   PATCH /api/admin/users/:login          { siteAdmin }
//   POST /api/admin/users/:login/suspend   revokes everything they hold
//   POST /api/admin/users/:login/restore   lifts it; answers a new
//                                          admin-scoped token, once
//   POST /api/admin/users/:login/rename    { login }: the name it goes by
//                                          (renameUser), its repositories
//                                          moved there
// An administrator cannot change their own standing here, so one cannot
// lock out the last of them by accident.

import { isAdminRequest } from "../auth/principal";
import { githubOAuthConfig } from "../auth/github";
import {
  handleOf,
  isValidLogin,
  namesOf,
  type UserRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { mailFrom } from "../mail";
import {
  newPat,
  param,
  parseTokenMaxHours,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { signupOpen } from "./invites";
import { pruneDeadKeys } from "./sshkeys";

const PAGE = 50;
// The status counts users this far, then says "at least".
const COUNT_LIMIT = 10_000;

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
    // The account's id, kept through renames; login is the name it goes
    // by (the API shows handles: src/catalog/handles.ts).
    id: user.login,
    login: user.login,
    name: user.name,
    kind: user.kind ?? "human",
    owner: user.owner ?? null,
    siteAdmin: user.siteAdmin,
    createdAt: user.createdAt,
    suspended: user.suspended ?? null,
    tokenMaxHours: user.tokenMaxHours ?? null,
  };
}

export const adminStatus: ApiHandler = async (context) => {
  await requireSiteAdmin(context);
  let users = 0;
  let more = false;
  let after: string | undefined;
  for (;;) {
    const page = await context.catalog.listDirectory(after, 1000);
    users += page.logins.length;
    if (page.next === null) break;
    if (users >= COUNT_LIMIT) {
      more = true;
      break;
    }
    after = page.next;
  }
  const invites = await context.catalog.listInvites();
  const now = Date.now();
  return json({
    users,
    usersMore: more,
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
  const name = param(context, "login");
  if (!isValidLogin(name)) throw new HttpError("not_found", "user not found");
  const login = (await context.catalog.findUser(name))?.login ?? name;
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
  const body = await readJson<{ siteAdmin?: unknown; tokenMaxHours?: unknown }>(
    context.request,
  );
  if (body.siteAdmin === undefined && body.tokenMaxHours === undefined)
    throw new HttpError(
      "unprocessable",
      "give siteAdmin (a boolean) or tokenMaxHours",
    );
  if (body.siteAdmin !== undefined && typeof body.siteAdmin !== "boolean")
    throw new HttpError("unprocessable", "siteAdmin must be a boolean");
  const siteAdmin = body.siteAdmin;
  const maxHours =
    body.tokenMaxHours === undefined
      ? undefined
      : parseTokenMaxHours(body.tokenMaxHours);
  const user = await context.catalog.updateUser(login, (current) => {
    if (current.kind === "agent" && siteAdmin === true)
      throw new HttpError(
        "unprocessable",
        "an agent cannot be a site administrator",
      );
    if (maxHours !== undefined && current.kind !== "agent")
      throw new HttpError("unprocessable", "tokenMaxHours is for agent users");
    const { tokenMaxHours: _old, ...rest } = current;
    return {
      ...(maxHours === undefined ? current : rest),
      ...(siteAdmin !== undefined ? { siteAdmin } : {}),
      ...(maxHours !== undefined && maxHours !== null
        ? { tokenMaxHours: maxHours }
        : {}),
    };
  });
  if (siteAdmin !== undefined)
    context.logger.info("admin.site_admin", {
      by: actor ?? "operator",
      login,
      siteAdmin,
    });
  if (maxHours !== undefined)
    context.logger.info("admin.token_max_hours", {
      by: actor ?? "operator",
      login,
      tokenMaxHours: maxHours,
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
  // Their dead tokens and keys go too, so a restore has room for a token.
  // Failures leave records that are revoked anyway.
  const tokens = await context.catalog
    .pruneAllPats(login)
    .catch(() => ({ removed: [], failed: ["(list)"] }));
  const keys = await pruneDeadKeys(context.catalog, login, at);
  // The address mail goes to may be one an intruder set before the
  // suspension cut them off: as for an operator's revoke-all, it goes, and
  // once restored the user verifies one again.
  await context.catalog.updateEmailSettings(login, (current) => {
    const { pending: _pending, ...rest } = current;
    return { ...rest, address: null, verifiedAt: null };
  });
  context.logger.info("admin.suspended", {
    by: actor ?? "operator",
    login,
    removedTokens: tokens.removed.length,
    removedSshKeys: keys.removed.length,
    cleanupFailed: tokens.failed.length + keys.failed.length,
  });
  return json(userView(user));
};

export const restoreUser: ApiHandler = async (context) => {
  const actor = await requireSiteAdmin(context);
  const login = await target(context, actor);
  const before = await context.catalog.getUser(login);
  if (before === null) throw new HttpError("not_found", "user not found");
  if (before.suspended === undefined)
    throw new HttpError("conflict", "that user is not suspended");
  // The token first: if it cannot be made, the account stays suspended and
  // the restore can be tried again. Their old credentials stay revoked:
  // this is their way back in, and works once the mark is lifted.
  const pat = await newPat(
    context,
    login,
    `Restored by ${actor ?? "the operator"}`,
    "admin",
    new Date(Date.now() + 7 * 86_400_000).toISOString(),
  );
  const user = await context.catalog.updateUser(login, (current) => {
    const { suspended: _lifted, ...rest } = current;
    return rest;
  });
  context.logger.info("admin.restored", { by: actor ?? "operator", login });
  return json({
    user: userView(user),
    token: pat.token,
    expiresAt: pat.record.expiresAt,
  });
};

// POST /api/admin/users/:login/rename: `{ login }`, the name the account
// goes by from now on. The name is reserved for it first (renameUser),
// then each of its repositories moves there as a transfer would, leaving
// an alias at its old name: clones, links and API calls by the old names
// keep working. The names it went by stay its own. Repeating the call
// with the same name moves what a stopped call left behind; renaming back
// to its first login is allowed. Answers the user and what moved.
export const renameUser: ApiHandler = async (context) => {
  const actor = await requireSiteAdmin(context);
  const name = param(context, "login");
  if (!isValidLogin(name)) throw new HttpError("not_found", "user not found");
  const before = await context.catalog.findUser(name);
  if (before === null) throw new HttpError("not_found", "user not found");
  const body = await readJson<{ login?: unknown }>(context.request);
  if (typeof body.login !== "string")
    throw new HttpError("unprocessable", "login is required");
  const handle = body.login;
  const previous = handleOf(before);
  const user = await context.catalog.renameUser(before.login, handle);
  const moved: string[] = [];
  const failed: string[] = [];
  // Its repositories under every name it went by (one a stopped rename
  // left behind included): each still there moves under the new name.
  for (const from of namesOf(user))
    for (const repoName of await context.catalog.listRepos(from)) {
      if (from === handle) continue;
      // semguard: -repo-access-checked -- site administrators and the operator only (requireSiteAdmin above), moving the renamed account's own repositories
      const repo = await context.catalog.getRepo(from, repoName);
      if (
        repo === null ||
        repo.state === "deleting" ||
        repo.owner !== from ||
        repo.name !== repoName
      )
        continue;
      try {
        await context.catalog.moveRepo(repo, handle, repoName);
        moved.push(repoName);
      } catch (error) {
        failed.push(repoName);
        context.logger.error("user.rename_move_failed", {
          login: user.login,
          repo: `${from}/${repoName}`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  context.logger.info("user.renamed", {
    login: user.login,
    from: previous,
    to: handle,
    by: actor,
    moved: moved.length,
    failed: failed.length,
  });
  return json({ user: userView(user), moved, failed });
};
