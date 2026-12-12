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
import { assetPath, chunkPath, chunksOfPages } from "./assets";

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
    // OAuth for the MCP server (src/api/oauthserver.ts): metadata, and a
    // consent page of its own outside the app.
    pathname.startsWith("/.well-known/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    // A new token's one showing (src/api/forms.ts), outside the app.
    pathname === "/settings/new-token" ||
    pathname === "/settings/recovery-codes" ||
    // Asked for by browsers and crawlers on their own; they are not
    // owners' pages.
    pathname === "/favicon.ico" ||
    pathname === "/robots.txt" ||
    // A map of ore for language models (src/api/llms.ts).
    pathname === "/llms.txt" ||
    // A "#n" link, redirected to the issue or pull request.
    /^\/[^/]+\/[^/]+\/number\/[^/]+$/.test(pathname)
  );
}

// API reads whose 404 means "none set", not a missing page: a
// repository's push mirror, whether an owner is an organisation or a
// user (with contributions), and whether a wiki has its home page yet
// (without one, /wiki/home shows how to begin, or the list of pages). An
// old version of it is not.
const ABSENT_IS_AN_ANSWER =
  /^\/api\/(repos\/[^/?]+\/[^/?]+\/mirror(\?|$)|repos\/[^/?]+\/[^/?]+\/wiki\/home$|orgs\/[^/?]+(\?|$)|users\/[^/?]+\/contributions(\?|$))/;

export async function renderPage(
  request: Request,
  url: URL,
  apiFetch: (path: string) => Promise<Response>,
  assets?: Fetcher,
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
  // A page whose data the API could not reach (stratadb unavailable) is a
  // 503 with Retry-After, though it renders the page's own message: so
  // monitors, crawlers and caches see an outage, not a page.
  let unavailable = false;
  // A repository's page by an earlier name (it was renamed or
  // transferred): the API answers for it under its current name, and the
  // page moves there.
  const segments = /^\/([^/]+)\/([^/]+)/.exec(url.pathname);
  const repoApi =
    segments === null ? null : `/api/repos/${segments[1]}/${segments[2]}`;
  let moved: string | null = null;
  const recording = async (path: string) => {
    const response = await apiFetch(path);
    if (response.status === 503) unavailable = true;
    if (response.status === 404 && !ABSENT_IS_AN_ANSWER.test(path))
      missing = true;
    if (path === repoApi && response.status === 200 && segments !== null) {
      const { owner, name } = (await response
        .clone()
        .json()
        .catch(() => ({}))) as { owner?: unknown; name?: unknown };
      if (
        typeof owner === "string" &&
        typeof name === "string" &&
        `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` !==
          `/${segments[1]}/${segments[2]}`
      )
        moved = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    }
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
  // Temporary: another repository may take the earlier name.
  if (moved !== null && segments !== null)
    return new Response(null, {
      status: 302,
      headers: {
        location: moved + target.slice(segments[0].length),
        "cache-control": "no-store",
      },
    });
  // The page's own code, preloaded beside the bundle: the page's chunks
  // (src/ui/App.ts loads each page lazily) would otherwise be found only
  // once the bundle runs. The state names each page rendered at the top
  // level ("/App/ExplorePage[/explore]").
  const pages = Object.keys(rendered.state).flatMap((key) => {
    const page = /^\/App\/(\w+)\[/.exec(key);
    return page === null ? [] : [page[1] as string];
  });
  const preloads = (await chunksOfPages(assets, url.origin, pages))
    .map((file) => `<link rel="modulepreload" href="${chunkPath(file)}">\n`)
    .join("");
  const html = `<!doctype html>
<html ${rendered.htmlAttributes}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/ui/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="${assetPath("style.css")}">
<link rel="modulepreload" href="${assetPath("client.js")}">
${preloads}${rendered.head}
</head>
<body ${rendered.bodyAttributes}>
<div id="app">${rendered.html}</div>
<script type="application/json" id="state">${HtmlServer.serializeState(rendered.state)}</script>
<script type="module" src="${assetPath("client.js")}"></script>
</body>
</html>`;
  return new Response(request.method === "HEAD" ? null : html, {
    status: unavailable ? 503 : notFound || missing ? 404 : 200,
    headers: pageHeaders({
      vary: "cookie",
      ...(unavailable ? { "retry-after": "5" } : {}),
    }),
  });
}
