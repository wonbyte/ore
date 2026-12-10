// Static sites (docs/how-it-works.md, "Static sites"): a public
// repository's site is one folder of one branch, served as files at
// https://<owner>.<SITES_DOMAIN>/<repo>/, and a repository named
// "<owner>.<SITES_DOMAIN>" is served at that host's root.
//
// A site host is a different origin from ore's own, and is answered
// before anything else: none of ore's routes (the API, git, the web UI)
// answer there, and nothing is read from a request's cookies or
// credentials. Its pages share ore's registrable domain, so ore keeps
// nothing a sibling host could reach: its cookies are "__Host-" (they
// cannot be set or widened from another host), a session authorizes only
// reads of the API (src/auth/principal.ts), writes need a CSRF token or
// ore's own Origin, and ore sends no CORS headers.

import { artifactsErrorCode } from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import { isValidName, type RepoRecord, type RepoSite } from "../catalog/model";
import { HttpError } from "../errors";
import { entryType, walk } from "../api/browse";
import type { ApiContext } from "../api/handlers";
import { withArtifacts } from "../api/pulls";
import { resolveRefName } from "../api/refs";
import type { RequestLogger } from "../log";
import { sitesDomain } from "./host";

// The largest file a site serves: what one blob read holds.
const MAX_SITE_FILE_BYTES = 25 * 1024 * 1024;

// Whether a repository's site is served: it has one, is public and is
// whole. An archived repository's site stays up.
function serving(
  repo: RepoRecord | null,
  owner: string,
): repo is RepoRecord & {
  readonly site: RepoSite;
} {
  return (
    repo !== null &&
    repo.owner === owner &&
    repo.site !== undefined &&
    repo.visibility === "public" &&
    repo.state === "active"
  );
}

const TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  xml: "application/xml",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

export function contentType(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

interface Services {
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
}

function plain(status: number, text: string, extra: HeadersInit = {}) {
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 301,
    headers: { location, "cache-control": "public, max-age=60" },
  });
}

// The path's segments, decoded; null for one that is not a plain name
// (empty, ".", "..", or holding a NUL or a line break).
function segments(pathname: string): string[] | null {
  const parts = pathname.split("/").slice(1);
  const out: string[] = [];
  for (const [index, raw] of parts.entries()) {
    // A trailing "/" leaves one empty segment, which names a directory.
    if (raw === "" && index === parts.length - 1) break;
    let part: string;
    try {
      part = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (part === "" || part === "." || part === ".." || /[\0\n\r/]/.test(part))
      return null;
    out.push(part);
  }
  return out;
}

// Whether a revalidation names this blob: If-None-Match is a list, and
// compared weakly (RFC 9110, 13.1.2), as Cloudflare weakens an ETag when it
// compresses a response.
function matches(request: Request, oid: string): boolean {
  const header = request.headers.get("if-none-match");
  if (header === null) return false;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === `"${oid}"`);
}

// Answers a request to a site host.
export async function serveSite(
  request: Request,
  url: URL,
  // Null for a host under the domain that is no one's site.
  owner: string | null,
  services: Services,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return plain(405, "Method not allowed\n", { allow: "GET, HEAD" });
  const parts = segments(url.pathname);
  if (parts === null || owner === null) return plain(404, "Not found\n");
  const domain = sitesDomain(services.env)!;
  const { catalog } = services;
  const context: ApiContext = { ...services, request, url, params: {} };

  // A repository's own site wins over a root site's folder of that name.
  const first = parts[0];
  if (first !== undefined && isValidName(first)) {
    // semguard: -repo-access-checked -- a site is public by definition: serving() refuses any repository that is not public, active and the host's owner's, and nothing else of it is read
    const repo = await catalog.getRepo(owner, first);
    if (serving(repo, owner) && repo.name !== `${owner}.${domain}`) {
      const rest = parts.slice(1);
      const trailing = url.pathname.endsWith("/");
      // Renamed: the old name answers by sending the reader to the new.
      if (repo.name !== first || (rest.length === 0 && !trailing))
        return redirect(
          `/${encodeURIComponent(repo.name)}/${rest.map(encodeURIComponent).join("/")}${rest.length > 0 && trailing ? "/" : ""}${url.search}`,
        );
      return serveFile(context, repo, rest, trailing, url);
    }
  }
  // semguard: -repo-access-checked -- as above: only a public repository's site is served
  const root = await catalog.getRepo(owner, `${owner}.${domain}`);
  if (serving(root, owner) && root.name === `${owner}.${domain}`) {
    // Every site of an owner shares the host: a service worker of the
    // root site, scoped to "/", would control each repository's site
    // too, so the root site gets none. (A repository's own worker cannot
    // reach past its /<name>/ without a Service-Worker-Allowed header,
    // which is never sent.)
    if (request.headers.get("service-worker") === "script")
      return plain(403, "A root site cannot register a service worker\n");
    return serveFile(context, root, parts, url.pathname.endsWith("/"), url);
  }
  return plain(404, "Not found\n");
}

async function serveFile(
  context: ApiContext,
  repo: RepoRecord & { readonly site: RepoSite },
  parts: readonly string[],
  trailing: boolean,
  url: URL,
): Promise<Response> {
  const site = repo.site;
  return withArtifacts(context, repo, async (artifacts) => {
    const tip = await resolveRefName(context, repo, site.branch);
    if (tip === null || !tip.ref.startsWith("refs/heads/"))
      return plain(404, "Not found\n");
    const commit = await artifacts.readCommit(tip.oid);
    if (commit === null) return plain(404, "Not found\n");
    const base = site.dir === "" ? [] : [site.dir];
    const path = [...base, ...parts].join("/");
    let found = await walk(artifacts, commit.treeHash, path);
    let file = parts.join("/");
    if (found !== null && entryType(found.mode) === "tree") {
      // A directory: its index.html, reached with a trailing "/" so that
      // the page's relative links resolve inside it.
      if (!trailing && parts.length > 0)
        return redirect(`${url.pathname}/${url.search}`);
      file = [...parts, "index.html"].join("/");
      found = await walk(artifacts, commit.treeHash, [...base, file].join("/"));
    }
    let status = 200;
    if (found === null || entryType(found.mode) !== "blob") {
      // The site's own 404.html, at its root, else a plain answer.
      status = 404;
      file = "404.html";
      found = await walk(artifacts, commit.treeHash, [...base, file].join("/"));
      if (found === null || entryType(found.mode) !== "blob")
        return plain(404, "Not found\n");
    }
    // A blob's id is its content's hash: the strongest validator there is.
    const etag = `"${found.oid}"`;
    const headers = new Headers({
      "content-type": contentType(file),
      etag,
      // Short: a push shows within a minute, and a revalidation is cheap.
      "cache-control": "public, max-age=60",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
    if (status === 200 && matches(context.request, found.oid))
      return new Response(null, { status: 304, headers });
    let blob: Blob | null;
    try {
      blob = await artifacts.readBlob(found.oid);
    } catch (error) {
      if (artifactsErrorCode(error) === "MEMORY_LIMIT")
        return plain(413, "This file is too large to serve\n");
      throw error;
    }
    if (blob === null)
      throw new HttpError(
        "upstream_error",
        "repository storage could not read a file",
        {},
        found.oid,
      );
    if (blob.size > MAX_SITE_FILE_BYTES)
      return plain(413, "This file is too large to serve\n");
    headers.set("content-length", String(blob.size));
    // semguard: -sandboxed-user-content -- a site's pages are meant to run as pages, on the owner's own host: a different origin from ore's, which answers none of ore's routes and reads no credentials (the file's comment says what ore keeps out of a sibling host's reach)
    return new Response(
      context.request.method === "HEAD" ? null : blob.stream(),
      {
        status,
        headers,
      },
    );
  });
}
