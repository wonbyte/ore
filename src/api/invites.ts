// Invitations to join ore, and joining (docs/how-it-works.md, "Joining").
//
// Site administrators (and the operator) make invitations:
//   POST   /api/invites       { note?, org?, role?, expiresInDays? }
//   GET    /api/invites       every invitation, without secrets
//   DELETE /api/invites/:id   revokes one not yet used
// The answer to POST carries the link, once: /join#inv_<id>_<secret>.
//
// The join page (src/ui/pages/Join.ts) posts a chosen login to
//   POST /join          creates the account and signs in, then shows the
//                       new user their first token, once
//   POST /join/github   the same through GitHub: the account is created
//                       and the GitHub account linked to it in one go
// POST /api/join/check { token } tells the page who sent an invitation.
//
// With the variable SIGNUP set to "github", /join/github also works with
// no invitation: anyone with a GitHub account may join. Off by default.

import {
  mintInvite,
  parseInvite,
  verifyInviteSecret,
  hashInviteSecret,
} from "../auth/invite";
import { lineageOf } from "../auth/pat";
import { isAdminRequest } from "../auth/principal";
import { createSession, sessionCookie } from "../auth/session";
import { type GithubAccount } from "../auth/github";
import { needsSecondFactor } from "./passkeys";
import { INVITE_DAYS, MAX_INVITE_NOTE } from "../catalog/limits";
import {
  isValidLogin,
  RESERVED_OWNER_NAMES,
  type InviteRecord,
  type OrgRole,
  type UserRecord,
} from "../catalog/model";
import type { Versioned } from "../catalog/stratadb";
import { HttpError, isHttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  newPat,
  optionalString,
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { newTokenFlash, NEW_TOKEN_PATH } from "./forms";
import { currentSession, readForm, redirect, sameOrigin } from "./session";
import { leaveForGithub } from "./oauth";
import { recordAudit } from "./audit";

const DAY_MS = 86_400_000;
const MAX_INVITE_DAYS = 30;
const MAX_NAME = 100;

export function signupOpen(env: Env): boolean {
  return (env as { SIGNUP?: string }).SIGNUP === "github";
}

// The operator, or a site administrator with an admin-scoped token.
// Returns who invites: a login, or null for the operator.
async function requireInviter(context: ApiContext): Promise<string | null> {
  if (
    context.principal === undefined &&
    isAdminRequest(context.request, context.env.ADMIN_TOKEN)
  )
    return null;
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "manage invitations");
  if (!principal.user.siteAdmin)
    throw new HttpError("forbidden", "only site administrators invite people");
  return principal.user.login;
}

function inviteView(invite: InviteRecord, now = Date.now()) {
  return {
    id: invite.id,
    createdBy: invite.createdBy,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    note: invite.note ?? null,
    org:
      invite.org === undefined
        ? null
        : { name: invite.org.name, role: invite.org.role },
    state:
      invite.used !== undefined
        ? "used"
        : Date.parse(invite.expiresAt) <= now
          ? "expired"
          : "pending",
    usedBy: invite.used?.login ?? null,
    usedAt: invite.used?.at ?? null,
  };
}

interface CreateInviteBody {
  note?: unknown;
  org?: unknown;
  role?: unknown;
  expiresInDays?: unknown;
}

export const createInvite: ApiHandler = async (context) => {
  const inviter = await requireInviter(context);
  const body = await readJson<CreateInviteBody>(context.request);
  const note = optionalString(body.note, "note", MAX_INVITE_NOTE);
  const days = body.expiresInDays ?? INVITE_DAYS;
  if (
    typeof days !== "number" ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > MAX_INVITE_DAYS
  )
    throw new HttpError(
      "unprocessable",
      `expiresInDays must be 1 to ${MAX_INVITE_DAYS}`,
    );
  let org: InviteRecord["org"];
  if (body.org !== undefined && body.org !== null && body.org !== "") {
    if (typeof body.org !== "string" || !isValidLogin(body.org))
      throw new HttpError("unprocessable", "org must be an organisation name");
    const found = await context.catalog.getOrg(body.org);
    if (found === null)
      throw new HttpError("unprocessable", "no such organisation");
    const role = body.role ?? "member";
    if (role !== "member" && role !== "admin")
      throw new HttpError("unprocessable", "role must be member or admin");
    org = {
      name: body.org,
      role: role as OrgRole,
      createdAt: found.createdAt,
    };
  } else if (body.role !== undefined) {
    throw new HttpError("unprocessable", "role needs an org");
  }
  const minted = mintInvite();
  const now = new Date();
  const invite: InviteRecord = {
    id: minted.id,
    hash: await hashInviteSecret(context.env.PAT_PEPPER, minted.secret),
    createdBy: inviter,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + days * DAY_MS).toISOString(),
    ...(note === undefined || note === "" ? {} : { note }),
    ...(org === undefined ? {} : { org }),
  };
  await context.catalog.createInvite(invite, now);
  context.logger.info("invite.created", {
    by: inviter ?? "operator",
    org: org?.name,
  });
  return json(
    {
      invite: inviteView(invite),
      token: minted.token,
      url: `${context.url.origin}/join#${minted.token}`,
    },
    201,
  );
};

export const listInvites: ApiHandler = async (context) => {
  await requireInviter(context);
  const now = Date.now();
  const all = await context.catalog.listInvites();
  return json({
    invites: all
      .map(({ value }) => inviteView(value, now))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  });
};

export const revokeInvite: ApiHandler = async (context) => {
  const inviter = await requireInviter(context);
  const id = param(context, "id");
  if (!/^[a-z0-9]{16}$/.test(id))
    throw new HttpError("not_found", "invitation not found");
  const current = await context.catalog.getInvite(id);
  if (current === null)
    throw new HttpError("not_found", "invitation not found");
  if (current.value.used !== undefined)
    throw new HttpError("conflict", "that invitation was already used");
  // Conditional: an invitation used meanwhile stays, with who used it.
  if (!(await context.catalog.deleteInvite(id, current.version)))
    throw new HttpError("conflict", "that invitation was used meanwhile");
  context.logger.info("invite.revoked", { by: inviter ?? "operator" });
  return noContent();
};

// The invitation a token names, if it may still be used.
export async function usableInvite(
  context: ApiContext,
  token: string,
): Promise<Versioned<InviteRecord> | null> {
  const parsed = parseInvite(token);
  if (parsed === null) return null;
  const invite = await context.catalog.getInvite(parsed.id);
  if (invite === null) return null;
  if (
    !(await verifyInviteSecret(
      context.env.PAT_PEPPER,
      parsed.secret,
      invite.value.hash,
    ))
  )
    return null;
  return inviteOpen(invite.value) &&
    (await inviterStands(context, invite.value))
    ? invite
    : null;
}

function inviteOpen(invite: InviteRecord, now = Date.now()): boolean {
  return invite.used === undefined && Date.parse(invite.expiresAt) > now;
}

// Whether the site administrator who made an invitation still stands
// behind it: still an administrator, not suspended, and with no revoke
// of their tokens since. An invitation can make its holder an admin of
// any organisation, so it lasts no longer than its maker's authority.
// The operator's (createdBy null) always stands.
async function inviterStands(
  context: ApiContext,
  invite: InviteRecord,
): Promise<boolean> {
  if (invite.createdBy === null) return true;
  const inviter = await context.catalog.getUser(invite.createdBy);
  return (
    inviter !== null &&
    inviter.siteAdmin &&
    inviter.suspended === undefined &&
    (inviter.tokensValidFrom === undefined ||
      Date.parse(inviter.tokensValidFrom) <= Date.parse(invite.createdAt))
  );
}

// POST /api/join/check { token }: whether an invitation can be used, and
// who sent it, for the join page. Anyone may ask; only the holder of a
// link learns anything.
export const checkInvite: ApiHandler = async (context) => {
  const body = await readJson<{ token?: unknown }>(context.request);
  const invite =
    typeof body.token === "string"
      ? await usableInvite(context, body.token)
      : null;
  if (invite === null) return json({ valid: false });
  return json({
    valid: true,
    invitedBy: invite.value.createdBy,
    org: invite.value.org?.name ?? null,
    expiresAt: invite.value.expiresAt,
  });
};

// Why a join was refused: a fixed code the join page shows in its words.
export type JoinError = "invalid" | "login" | "reserved" | "taken" | "name";

// Stricter than isValidLogin, as the join page says: letters, digits and
// single hyphens inside.
const JOIN_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

export function checkLogin(login: string): JoinError | null {
  if (!JOIN_LOGIN.test(login) || !isValidLogin(login)) return "login";
  if (RESERVED_OWNER_NAMES.has(login)) return "reserved";
  return null;
}

export interface Joined {
  readonly user: UserRecord;
  readonly token: string;
  readonly patId: string;
  // Whether the GitHub account (if any) was linked to it.
  readonly linked: boolean;
}

// Creates the account an invitation (or open sign-up) allows: claims the
// invitation, creates the user (released if that fails), makes the user a
// member of the invitation's organisation, mints their first token and,
// for GitHub, links the account. Throws HttpError("conflict") for a login
// that is taken and returns null for an invitation used meanwhile.
export async function createAccount(
  context: ApiContext,
  options: {
    readonly invite: Versioned<InviteRecord> | null;
    readonly login: string;
    readonly name: string;
    readonly github?: GithubAccount;
  },
): Promise<Joined | null> {
  const { invite, login } = options;
  if (invite !== null && !(await context.catalog.claimInvite(invite, login)))
    return null;
  const user: UserRecord = {
    login,
    name: options.name === "" ? login : options.name,
    email: "",
    createdAt: new Date().toISOString(),
    siteAdmin: false,
  };
  try {
    await context.catalog.createUser(user);
  } catch (error) {
    if (invite !== null)
      await context.catalog.releaseInvite(invite.value.id, login);
    throw error;
  }
  const org = invite?.value.org;
  if (org !== undefined)
    try {
      // The same organisation: not a later one that took its name.
      const found = await context.catalog.getOrg(org.name);
      if (found !== null && found.createdAt === org.createdAt) {
        await context.catalog.setMembership(org.name, login, org.role);
        await recordAudit(
          context,
          org.name,
          login,
          "member.joined",
          login,
          invite?.value.createdBy === null || invite === null
            ? org.role
            : `${org.role}: ${invite.value.createdBy}`,
        );
      } else
        context.logger.warn("invite.org_failed", {
          login,
          org: org.name,
          message: "the organisation is gone",
        });
    } catch (error) {
      // The account stands; an administrator can add them by hand.
      context.logger.warn("invite.org_failed", {
        login,
        org: org.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  let pat: Awaited<ReturnType<typeof newPat>>;
  try {
    pat = await newPat(context, login, "First token", "admin", null);
  } catch (error) {
    // The account stands without a way in: the invitation works again
    // (with another username), and the operator can issue this one a
    // token (POST /admin/users/:login/tokens).
    if (invite !== null)
      await context.catalog
        .releaseInvite(invite.value.id, login)
        .catch(() => undefined);
    context.logger.error("join.incomplete", {
      login,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  let linked = false;
  if (options.github !== undefined) {
    linked = await context.catalog
      .linkGithub(login, {
        id: options.github.id,
        login: options.github.login,
        linkedAt: new Date().toISOString(),
        patId: pat.record.id,
        lineageAt: lineageOf(pat.record),
      })
      .catch(() => false);
    if (!linked) context.logger.warn("join.github_taken", { login });
  }
  context.logger.info("user.joined", {
    login,
    via: options.github === undefined ? "invite" : "github",
    invited: invite !== null,
  });
  return { user, token: pat.token, patId: pat.record.id, linked };
}

// Signs the new user in and shows them their first token, once.
export async function welcome(
  context: ApiContext,
  joined: Joined,
  origin: { patId: string } | { githubId: string },
  extraCookies: string[] = [],
): Promise<Response> {
  const previous = await currentSession(context);
  if (previous !== null) await context.catalog.deleteSession(previous);
  // A new account has no second factor yet.
  const pending = await needsSecondFactor(context.catalog, joined.user);
  const value = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    joined.user.login,
    origin,
    new Date(),
    pending,
  );
  const sessionId = value.slice(0, value.indexOf("."));
  const headers = new Headers({
    location: `${NEW_TOKEN_PATH}?welcome=1`,
    "cache-control": "no-store",
  });
  for (const cookie of extraCookies) headers.append("set-cookie", cookie);
  headers.append("set-cookie", sessionCookie(context.url, value));
  headers.append(
    "set-cookie",
    await newTokenFlash(context.url, context.env.PAT_PEPPER, sessionId, {
      token: joined.token,
      scope: "admin",
      expiresAt: null,
    }),
  );
  return new Response(null, { status: 303, headers });
}

// Back to the join page with a reason; the token rides in the fragment,
// so the person can fix their login without opening the link again.
function joinAgain(code: JoinError, token: string | null): Response {
  return redirect(`/join?error=${code}${token === null ? "" : `#${token}`}`);
}

function joinFields(form: URLSearchParams) {
  return {
    token: (form.get("token") ?? "").trim(),
    login: (form.get("login") ?? "").trim().toLowerCase(),
    name: (form.get("name") ?? "").trim(),
  };
}

// POST /join: an invitation and a login make an account.
export const joinForm: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "join from ore's own page");
  const { token, login, name } = joinFields(await readForm(context.request));
  const invite = await usableInvite(context, token);
  if (invite === null) return joinAgain("invalid", null);
  const keep = token;
  const bad = checkLogin(login);
  if (bad !== null) return joinAgain(bad, keep);
  if (name.length > MAX_NAME) return joinAgain("name", keep);
  let joined: Joined | null;
  try {
    joined = await createAccount(context, { invite, login, name });
  } catch (error) {
    if (isHttpError(error) && error.status === 409)
      return joinAgain("taken", keep);
    throw error;
  }
  if (joined === null) return joinAgain("invalid", null);
  return welcome(context, joined, { patId: joined.patId });
};

// POST /join/github: the same, finished on GitHub. The invitation is
// checked here and again when GitHub sends the person back; the flow
// cookie, signed by ore, carries its id.
export const joinWithGithub: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "join from ore's own page");
  const { token, login, name } = joinFields(await readForm(context.request));
  let inviteId: string | undefined;
  if (token !== "") {
    const invite = await usableInvite(context, token);
    if (invite === null) return joinAgain("invalid", null);
    inviteId = invite.value.id;
  } else if (!signupOpen(context.env)) {
    return joinAgain("invalid", null);
  }
  const keep = token === "" ? null : token;
  const bad = checkLogin(login);
  if (bad !== null) return joinAgain(bad, keep);
  if (name.length > MAX_NAME) return joinAgain("name", keep);
  if ((await context.catalog.getOwner(login)) !== null)
    return joinAgain("taken", keep);
  return leaveForGithub(context, 303, {
    mode: "join",
    login,
    name,
    ...(inviteId === undefined ? {} : { invite: inviteId }),
    next: "/",
  });
};

// Where GitHub sends a joining person back (src/api/oauth.ts).
export async function finishGithubJoin(
  context: ApiContext,
  flow: { login?: string; name?: string; invite?: string },
  account: GithubAccount,
  cleared: string,
): Promise<Response> {
  const back = (code: string) => {
    const headers = new Headers({
      location: `/join?error=${code}`,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", cleared);
    return new Response(null, { status: 302, headers });
  };
  const login = flow.login ?? "";
  if (checkLogin(login) !== null) return back("login");
  let invite: Versioned<InviteRecord> | null = null;
  if (flow.invite !== undefined) {
    invite = await context.catalog.getInvite(flow.invite);
    if (
      invite === null ||
      !inviteOpen(invite.value) ||
      !(await inviterStands(context, invite.value))
    )
      return back("invalid");
  } else if (!signupOpen(context.env)) {
    return back("invalid");
  }
  // One GitHub account, one ore account: a linked one cannot join again,
  // and through open sign-up neither can one that joined before and was
  // unlinked since (an invitation is an administrator's choice).
  if ((await context.catalog.userForGithub(account.id)) !== null)
    return back("github-taken");
  const marked = await context.catalog.markGithubJoined(account.id, login);
  if (!marked && invite === null) return back("github-taken");
  let joined: Joined | null;
  try {
    joined = await createAccount(context, {
      invite,
      login,
      name: flow.name ?? "",
      github: account,
    });
  } catch (error) {
    if (marked) await context.catalog.unmarkGithubJoined(account.id, login);
    if (isHttpError(error) && error.status === 409) return back("taken");
    throw error;
  }
  if (joined === null) {
    if (marked) await context.catalog.unmarkGithubJoined(account.id, login);
    return back("invalid");
  }
  // Signed in through GitHub only if the link was made; else through the
  // first token, as a plain join.
  return welcome(
    context,
    joined,
    joined.linked ? { githubId: account.id } : { patId: joined.patId },
    [cleared],
  );
}
