// Signing in to and out of the web UI. Both are form posts from ore's own
// pages: they answer with a redirect, and they refuse a post that does not
// come from ore's origin, so another site cannot sign a browser in to an
// account of its choosing or sign it out.

import { parsePat } from "../auth/pat";
import { authenticate } from "../auth/principal";
import {
  clearedCookie,
  cookieName,
  createSession,
  findSession,
  readCookie,
  sessionCookie,
} from "../auth/session";
import { HttpError, isHttpError } from "../errors";
import type { ApiContext, ApiHandler } from "./handlers";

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

export function redirect(location: string, cookie?: string): Response {
  const headers: Record<string, string> = {
    location,
    "cache-control": "no-store",
  };
  if (cookie !== undefined) headers["set-cookie"] = cookie;
  return new Response(null, { status: 303, headers });
}

export async function readForm(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    throw new HttpError("unprocessable", "send the form urlencoded");
  if (Number(request.headers.get("content-length") ?? "0") > MAX_FORM_BYTES)
    throw new HttpError("payload_too_large", "form too large");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_FORM_BYTES)
    throw new HttpError("payload_too_large", "form too large");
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
  // Signing in over a live session ends that one.
  const previous = await currentSession(context);
  if (previous !== null) await context.catalog.deleteSession(previous);
  const value = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    principal.user.login,
    { patId: principal.pat.id },
  );
  context.logger.info("session.created", { login: principal.user.login });
  return redirect(next, sessionCookie(context.url, value));
};

export const logout: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "sign out from ore's own page");
  const session = await currentSession(context);
  if (session !== null) await context.catalog.deleteSession(session);
  return redirect("/", clearedCookie(context.url));
};
