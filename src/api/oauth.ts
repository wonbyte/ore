// Signing in with GitHub (src/auth/github.ts). Only a GitHub account that
// a user has linked signs in, as that user; GitHub never creates an ore
// account. A user signed in with an admin-scoped token links an account
// from the settings page (a link is a way in, as a token is); any live
// session may unlink it there, and the API unlinks it too. Revoking all
// of a user's tokens also revokes the links made before
// (isGithubLinkUsable).
//
// Every outcome is a redirect to an ore page, whose message is picked by
// a fixed code in the URL: nothing GitHub sends is shown.

import {
  authorizeUrl,
  clearedFlowCookie,
  exchangeCode,
  flowCookie,
  flowCookieName,
  FLOW_TTL_SECONDS,
  GithubExchangeError,
  githubOAuthConfig,
  openFlow,
  pkceChallenge,
  randomToken,
  sealFlow,
  type OAuthFlow,
} from "../auth/github";
import { lineageOf } from "../auth/pat";
import { isGithubLinkUsable, sessionOwner } from "../auth/principal";
import { createSession, readCookie, sessionCookie } from "../auth/session";
import { HttpError } from "../errors";
import { json, jsonAsIs, noContent } from "../http";
import {
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { finishGithubJoin, signupOpen } from "./invites";
import { needsSecondFactor, pendingCookie, verifyPage } from "./passkeys";
import { currentSession, safeNext, sameOrigin } from "./session";

const SETTINGS = "/settings";

function redirect(status: 302 | 303, location: string, cookies: string[] = []) {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status, headers });
}

function loginError(code: string, next = "/"): string {
  const search = new URLSearchParams({ error: code });
  if (next !== "/") search.set("next", next);
  return `/login?${search.toString()}`;
}

export async function leaveForGithub(
  context: ApiContext,
  status: 302 | 303,
  flow: Omit<OAuthFlow, "state" | "verifier" | "expiresAt">,
): Promise<Response> {
  const config = githubOAuthConfig(context.env);
  if (config === null)
    return redirect(
      status,
      flow.mode === "link"
        ? `${SETTINGS}?error=github-off`
        : flow.mode === "join"
          ? "/join?error=github-off"
          : loginError("github-off"),
    );
  const full: OAuthFlow = {
    ...flow,
    state: randomToken(),
    verifier: randomToken(),
    expiresAt: Date.now() + FLOW_TTL_SECONDS * 1000,
  };
  const sealed = await sealFlow(context.env.PAT_PEPPER, full);
  return redirect(
    status,
    authorizeUrl(
      config,
      context.url.origin,
      full.state,
      await pkceChallenge(full.verifier),
    ),
    [flowCookie(context.url, sealed)],
  );
}

// GET /login/oauth/github: the "Sign in with GitHub" link.
export const startGithubLogin: ApiHandler = async (context) =>
  leaveForGithub(context, 302, {
    mode: "login",
    next: safeNext(context.url.searchParams.get("next")),
  });

// POST /login/oauth/github/link: the settings page's form. A form post
// from ore's own page, by a signed-in user, like signing out.
export const startGithubLink: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "link from ore's own page");
  const owner = await sessionOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (owner === null)
    return redirect(303, `/login?next=${encodeURIComponent(SETTINGS)}`);
  if (owner.pat.scope !== "admin")
    return redirect(303, `${SETTINGS}?error=github-scope`);
  return leaveForGithub(context, 303, {
    mode: "link",
    login: owner.user.login,
    next: SETTINGS,
  });
};

// POST /login/oauth/github/unlink: the settings page's other form.
export const unlinkGithubForm: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "unlink from ore's own page");
  const owner = await sessionOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (owner === null)
    return redirect(303, `/login?next=${encodeURIComponent(SETTINGS)}`);
  // As the API's DELETE /api/user/github: a change to how the account
  // signs in needs an admin-scoped session.
  if (owner.pat.scope !== "admin")
    return redirect(303, `${SETTINGS}?error=github-scope`);
  const link = await context.catalog.unlinkGithub(owner.user.login);
  if (link !== null)
    context.logger.info("github.unlinked", { login: owner.user.login });
  // A session the account started has just ended.
  return redirect(303, link === null ? SETTINGS : `${SETTINGS}?done=unlinked`);
};

// GET /login/oauth/callback: where GitHub sends the browser back.
export const githubCallback: ApiHandler = async (context) => {
  const { url } = context;
  const cleared = clearedFlowCookie(url);
  const value = readCookie(context.request, flowCookieName(url));
  const flow =
    value === null ? null : await openFlow(context.env.PAT_PEPPER, value);
  const state = url.searchParams.get("state");
  // A flow that this browser did not start, or that took too long.
  if (flow === null || state === null || state !== flow.state)
    return redirect(
      302,
      flow?.mode === "join"
        ? "/join?error=github-expired"
        : loginError("github-expired"),
      [cleared],
    );
  const failed = (code: string) =>
    redirect(
      302,
      flow.mode === "link"
        ? `${SETTINGS}?error=${code}`
        : flow.mode === "join"
          ? `/join?error=${code}`
          : loginError(code, flow.next),
      [cleared],
    );
  const config = githubOAuthConfig(context.env);
  if (config === null) return failed("github-off");
  const code = url.searchParams.get("code");
  // The person declined on GitHub, or GitHub sent no code.
  if (code === null || code === "" || code.length > 512)
    return failed("github-denied");
  let account;
  try {
    account = await exchangeCode(config, url.origin, code, flow.verifier);
  } catch (error) {
    if (!(error instanceof GithubExchangeError)) throw error;
    context.logger.warn("github.exchange_failed", {
      kind: error.kind,
      reason: error.message,
    });
    return failed("github-failed");
  }

  if (flow.mode === "join")
    return finishGithubJoin(context, flow, account, cleared);

  if (flow.mode === "link") {
    // Still signed in, with an admin-scoped token, as the user who
    // started it.
    const owner = await sessionOwner(
      context.request,
      context.catalog,
      context.env.PAT_PEPPER,
    );
    if (
      owner === null ||
      owner.user.login !== flow.login ||
      owner.pat.scope !== "admin"
    )
      return redirect(302, loginError("github-expired", SETTINGS), [cleared]);
    const login = owner.user.login;
    const linked = await context.catalog.linkGithub(login, {
      id: account.id,
      login: account.login,
      linkedAt: new Date().toISOString(),
      patId: owner.pat.id,
      lineageAt: lineageOf(owner.pat),
    });
    if (!linked) return failed("github-taken");
    context.logger.info("github.linked", { login });
    return redirect(302, `${SETTINGS}?done=linked`, [cleared]);
  }

  const linked = await context.catalog.userForGithub(account.id);
  const user =
    linked === null ? null : await context.catalog.getUser(linked.login);
  if (
    linked === null ||
    user === null ||
    !isGithubLinkUsable(linked.link, user)
  )
    return failed("github-unlinked");
  const login = linked.login;
  // Signing in over a live session ends that one.
  const session = await currentSession(context);
  if (session !== null) await context.catalog.deleteSession(session);
  // With two-factor on, the session waits for a passkey first.
  const pending = await needsSecondFactor(context.catalog, user);
  const cookie = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    login,
    { githubId: account.id },
    new Date(),
    pending,
  );
  context.logger.info(pending ? "session.pending" : "session.created", {
    login,
    via: "github",
  });
  return pending
    ? redirect(302, verifyPage(flow.next), [
        cleared,
        pendingCookie(url, cookie),
      ])
    : redirect(302, flow.next, [cleared, sessionCookie(url, cookie)]);
};

// GET /api/auth/providers: which ways of signing in are on, for the
// sign-in page.
export const authProviders: ApiHandler = async (context) =>
  json({
    github: githubOAuthConfig(context.env) !== null,
    // Whether anyone with a GitHub account may join (src/api/invites.ts).
    signup: githubOAuthConfig(context.env) !== null && signupOpen(context.env),
  });

// GET /api/user/github: the caller's linked GitHub account, or null.
export const getGithubLink: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const link = await context.catalog.getGithubLink(principal.user.login);
  // The login here is GitHub's, which may equal a renamed ore login.
  return jsonAsIs({
    available: githubOAuthConfig(context.env) !== null,
    account:
      link === null
        ? null
        : { id: link.id, login: link.login, linkedAt: link.linkedAt },
  });
};

// DELETE /api/user/github: unlinks it. Like token management, it needs an
// admin-scoped token.
export const deleteGithubLink: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "unlink a GitHub account");
  const link = await context.catalog.unlinkGithub(principal.user.login);
  if (link === null)
    throw new HttpError("not_found", "no linked GitHub account");
  context.logger.info("github.unlinked", { login: principal.user.login });
  return noContent();
};
