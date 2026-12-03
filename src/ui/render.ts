// Server rendering of the web UI. A page request resolves to a route,
// the App renders with the API reached in-process, and the HTML carries
// the settled query results so the browser hydrates without fetching
// them again.

import { Effect, Layer, Option } from "effect";
import { Router } from "effect/ui";
import { HtmlServer } from "effect/ui/html";
import { ApiFetch } from "./api";
import { App } from "./App";
import { AppRoute } from "./routes";

// The longest a render waits for the API. Whatever misses it renders its
// loading state, and the browser fetches it after hydration.
const BUDGET = "3 seconds";

// Scripts and stylesheets come only from ore itself; the state is a JSON
// data block, which a script-src policy does not govern. Style attributes
// carry label colours (validated hex values) and Effect UI's own inline
// styles. Images in Markdown may come from any HTTPS host (badges and
// screenshots in READMEs).
export const PAGE_CSP = [
  "default-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: https:",
  "object-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

export function pageHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "content-type": "text/html; charset=utf-8",
    // A page shows what its viewer may see: never cache it in a shared cache.
    "cache-control": "no-store",
    "content-security-policy": PAGE_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    ...extra,
  });
}

// Whether a request is for a UI page rather than the API, the admin
// endpoints or a health check. Git paths are matched before this.
export function isPagePath(method: string, pathname: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return !(
    pathname === "/health" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname.startsWith("/ui/") ||
    // Signing in with GitHub: redirects, not pages.
    pathname.startsWith("/login/oauth/") ||
    // A new token's one showing (src/api/forms.ts), outside the app.
    pathname === "/settings/new-token" ||
    // Asked for by browsers and crawlers on their own; they are not
    // owners' pages.
    pathname === "/favicon.ico" ||
    pathname === "/robots.txt"
  );
}

// API reads whose 404 means "none set", not a missing page: a
// repository's push mirror, and whether an owner is an organisation.
const ABSENT_IS_AN_ANSWER =
  /^\/api\/(repos\/[^/?]+\/[^/?]+\/mirror|orgs\/[^/?]+)(\?|$)/;

export async function renderPage(
  request: Request,
  url: URL,
  apiFetch: (path: string) => Promise<Response>,
): Promise<Response> {
  const target = url.pathname + url.search;
  const resolved = AppRoute.resolve(target);
  if (Option.isNone(resolved))
    return new Response("Not found", { status: 404, headers: pageHeaders() });
  const { route, redirected, invalid, notFound } = resolved.value;
  if (redirected || invalid.length > 0)
    return new Response(null, {
      // Temporary when search values were dropped: they may decode later.
      status: invalid.length > 0 ? 302 : 301,
      headers: { location: AppRoute.print(route), "cache-control": "no-store" },
    });
  // A page whose data the API answered 404 for (no such owner,
  // repository, path or number, or one hidden from this viewer) is a 404
  // too, though it renders the page's own message.
  let missing = false;
  const recording = async (path: string) => {
    const response = await apiFetch(path);
    if (response.status === 404 && !ABSENT_IS_AN_ANSWER.test(path))
      missing = true;
    return response;
  };
  const rendered = await Effect.runPromise(
    HtmlServer.renderToHtml(App, Router.props(AppRoute), {
      budget: BUDGET,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Router.static({ routes: AppRoute, url: target }),
          Layer.succeed(ApiFetch, recording),
        ),
      ),
    ),
  );
  const html = `<!doctype html>
<html ${rendered.htmlAttributes}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/ui/style.css">
${rendered.head}
</head>
<body ${rendered.bodyAttributes}>
<div id="app">${rendered.html}</div>
<script type="application/json" id="state">${HtmlServer.serializeState(rendered.state)}</script>
<script type="module" src="/ui/client.js"></script>
</body>
</html>`;
  return new Response(request.method === "HEAD" ? null : html, {
    status: notFound || missing ? 404 : 200,
    headers: pageHeaders({ vary: "cookie" }),
  });
}
