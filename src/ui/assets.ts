// The web UI's bundle and stylesheet at addresses that name their
// version, so browsers keep them for a year and never ask again: a new
// deploy names a new version.
//
// scripts/deploy.sh stamps ASSET_VERSION (a hash of the two files) into
// the Worker with `wrangler deploy --define`. Without it (dev and tests)
// pages name the plain files, which browsers check on every load.

declare const ASSET_VERSION: string;

function stamped(): string | null {
  return typeof ASSET_VERSION === "string" &&
    /^[0-9a-f]{8,64}$/.test(ASSET_VERSION)
    ? ASSET_VERSION
    : null;
}

// The bundle, the stylesheet, and the bundle's chunks: a page's code is a
// chunk of its own (src/ui/App.ts), named after a hash of its contents,
// which the bundle imports beside itself (./chunks/<name>.js).
const VERSIONED =
  /^\/ui\/v\/([0-9a-f]{8,64})\/(client\.js|style\.css|chunks\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.js)$/;

// The address of one of the two files (`client.js`, `style.css`).
export function assetPath(
  file: "client.js" | "style.css",
  version: string | null = stamped(),
): string {
  return version === null ? `/ui/${file}` : `/ui/v/${version}/${file}`;
}

// Whether a request names a versioned file (which no static asset is, so
// the Worker answers it).
export function isVersionedAsset(pathname: string): boolean {
  return VERSIONED.test(pathname);
}

// The file a versioned address names, from the static assets, kept a year.
// Only the version deployed is served: another (a page from before a
// deploy, or one from a newer version that reached this older isolate
// first) is not found, so a page never runs a bundle built for different
// server state, and stays a plain server-rendered page instead. Not found
// is cheap, too: no file is read for a made-up version.
export async function serveVersionedAsset(
  request: Request,
  url: URL,
  assets: Fetcher,
  version: string | null = stamped(),
): Promise<Response> {
  const match = VERSIONED.exec(url.pathname);
  if (
    match === null ||
    match[1] !== version ||
    (request.method !== "GET" && request.method !== "HEAD")
  )
    return new Response("Not found\n", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  const file = await assets.fetch(new URL(`/ui/${match[2]}`, url.origin), {
    method: request.method,
  });
  if (!file.ok) return file;
  const headers = new Headers(file.headers);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.delete("etag");
  // semguard: -sandboxed-user-content -- ore's own bundle and stylesheet from its static assets, never repository or user bytes
  return new Response(request.method === "HEAD" ? null : file.body, {
    status: 200,
    headers,
  });
}
