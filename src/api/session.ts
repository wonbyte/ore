// Signing in to and out of the web UI. Both are form posts from ore's own
// pages: they answer with a redirect, and they refuse a post that does not
// come from ore's origin, so another site cannot sign a browser in to an
// account of its choosing or sign it out.

import { isRestricted, parsePat } from "../auth/pat";
import { authenticate } from "../auth/principal";
import { sessionAndOwner } from "../auth/principal";
import {
  clearedCookie,
  csrfToken,
  cookieName,
  createSession,
  findSession,
  readCookie,
  sessionCookie,
} from "../auth/session";
import { HttpError, isHttpError } from "../errors";
import { json, readBody } from "../http";
import type { ApiContext, ApiHandler } from "./handlers";
import { needsSecondFactor, pendingCookie, verifyPage } from "./passkeys";

const MAX_FORM_BYTES = 4096;

export function sameOrigin(context: ApiContext): boolean {
  const origin =
    context.request.headers.get("origin") ??
    (() => {
      const referer = context.request.headers.get("referer");
      if (referer === null) return null;
      try {
        return new URL(referer).origin;
      } catch {
        return null;
      }
    })();
  return origin === context.url.origin;
}

// A path on this site to go to after signing in: relative, and not
// "//host" or "/\host", which browsers read as another site.
export function safeNext(value: string | null): string {
  if (
    value === null ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\") ||
    /[\0-\x1f]/.test(value) ||
    value.length > 2048
  )
    return "/";
  return value;
}

export function redirect(
  location: string,
  cookie?: string,
  extra: Record<string, string> = {},
): Response {
  const headers: Record<string, string> = {
    ...extra,
    location,
    "cache-control": "no-store",
  };
  if (cookie !== undefined) headers["set-cookie"] = cookie;
  return new Response(null, { status: 303, headers });
}

export async function readForm(
  request: Request,
  maxBytes = MAX_FORM_BYTES,
): Promise<URLSearchParams> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    throw new HttpError("unprocessable", "send the form urlencoded");
  const bytes = await readBody(
    request,
    maxBytes,
    () => new HttpError("payload_too_large", "form too large"),
  );
  return new URLSearchParams(new TextDecoder().decode(bytes));
}

// The session the request's cookie names, if it is live.
export async function currentSession(context: ApiContext) {
  const value = readCookie(context.request, cookieName(context.url));
  if (value === null) return null;
  return findSession(context.catalog, context.env.PAT_PEPPER, value);
}

export const login: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "sign in from ore's own page");
  const form = await readForm(context.request);
  const next = safeNext(form.get("next"));
  const token = (form.get("token") ?? "").trim();
  const failed = () =>
    redirect(`/login?error=invalid&next=${encodeURIComponent(next)}`);
  // A malformed token never reaches a request header, where a stray
  // control character would make the header itself invalid.
  if (parsePat(token) === null) return failed();
  // The token is checked exactly as an API call would check it.
  const check = new Request(context.url.toString(), {
    headers: { authorization: `Bearer ${token}` },
  });
  let principal;
  try {
    principal = await authenticate(
      check,
      context.catalog,
      context.env.PAT_PEPPER,
    );
  } catch (error) {
    if (isHttpError(error) && error.status === 401) return failed();
    throw error;
  }
  if (principal === null) return failed();
  // A restricted token is for an agent's API calls and git: a browser
  // session would carry it into forms its restrictions were not made for.
  if (isRestricted(principal.pat))
    return redirect(`/login?error=restricted&next=${encodeURIComponent(next)}`);
  // Signing in over a live session ends that one.
  const previous = await currentSession(context);
  if (previous !== null) await context.catalog.deleteSession(previous);
  // With two-factor on, the session waits for a passkey first.
  const pending = await needsSecondFactor(context.catalog, principal.user);
  const value = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    principal.user.login,
    { patId: principal.pat.id },
    new Date(),
    pending,
  );
  context.logger.info(pending ? "session.pending" : "session.created", {
    login: principal.user.login,
  });
  return pending
    ? redirect(verifyPage(next), pendingCookie(context.url, value))
    : redirect(next, sessionCookie(context.url, value));
};

export const logout: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "sign out from ore's own page");
  const session = await currentSession(context);
  if (session !== null) await context.catalog.deleteSession(session);
  // The browser forgets what ore's pages kept in its storage too: the
  // editors' unsaved drafts (sessionStorage), which the next person at
  // the tab could otherwise read. ore keeps nothing else there.
  return redirect("/", clearedCookie(context.url), {
    "clear-site-data": '"storage"',
  });
};

// GET /api/session: the signed-in browser's CSRF token, which every form
// that writes carries. Readable only by ore's own pages: the API sends no
// CORS headers, so another origin cannot read the answer.
export const sessionInfo: ApiHandler = async (context) => {
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null) throw new HttpError("unauthorized", "no live session");
  return json(
    {
      login: found.principal.user.login,
      scope: found.principal.pat.scope,
      ...(found.principal.user.owner !== undefined
        ? { owner: found.principal.user.owner }
        : {}),
      csrf: await csrfToken(context.env.PAT_PEPPER, found.sessionId),
    },
    200,
    { "cache-control": "no-store" },
  );
};
