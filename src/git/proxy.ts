// The git smart HTTP proxy (gitprotocol-http). Three routes per repository:
//
//   GET  /<owner>/<repo>.git/info/refs?service=git-upload-pack|git-receive-pack
//   POST /<owner>/<repo>.git/git-upload-pack      clone, fetch, pull
//   POST /<owner>/<repo>.git/git-receive-pack     push
//
// ore authenticates the caller, decides what they may do, then forwards
// the request to the repository's Artifacts remote with a short-lived
// Artifacts token. Bodies stream through in both directions; the packfile
// is never held in memory. Protocol v2 is negotiated by the client through
// the Git-Protocol header, which passes through untouched; Artifacts speaks
// v1 and v2 for fetch and v1 for push.
//
// A push is the one request whose head is inspected: its ref commands are
// parsed and checked against the repository's branch rules before any
// byte goes upstream, and its status report is parsed on the way back so
// that only refs Artifacts actually updated become push events.

import { httpErrorForArtifactsCode } from "../artifacts/errors";
import { reconcileImport } from "../catalog/imports";
import type { ArtifactsScope } from "../artifacts/repo-object";
import type { Catalog } from "../catalog/catalog";
import type { RepoRecord } from "../catalog/model";
import { HttpError, unauthorized } from "../errors";
import type { PushEvent } from "../events/push";
import type { RequestLogger } from "../log";
import {
  concatBytes,
  encodePkt,
  FLUSH_PKT,
  PktReader,
  SIDEBAND_64K_MAX_PAYLOAD,
  SIDEBAND_MAX_PAYLOAD,
  sidebandFrames,
} from "../pktline";
import { authenticate, effectiveRole, type Principal } from "../auth/principal";
import { evaluatePush, roleAtLeast, type Role } from "./policy";
import {
  parsePushReport,
  parseReceivePackBody,
  type PushRequest,
} from "./receive";

export type GitService = "git-upload-pack" | "git-receive-pack";

export interface GitRoute {
  readonly owner: string;
  readonly name: string;
  // "info/refs", "git-upload-pack" or "git-receive-pack".
  readonly endpoint: string;
}

// Matches /<owner>/<name>[.git]/<endpoint>. Anything else is not a git
// route and falls through to the API router.
export function matchGitRoute(pathname: string): GitRoute | null {
  const match =
    /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      pathname,
    );
  if (match === null) return null;
  return {
    owner: match[1] as string,
    name: match[2] as string,
    endpoint: match[3] as string,
  };
}

interface ProxyDeps {
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
}

const GIT_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-cache, max-age=0, must-revalidate",
  expires: "Fri, 01 Jan 1980 00:00:00 GMT",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
};

export async function handleGit(
  request: Request,
  route: GitRoute,
  deps: ProxyDeps,
): Promise<Response> {
  const url = new URL(request.url);
  let service: GitService;
  if (route.endpoint === "info/refs") {
    if (request.method !== "GET")
      throw new HttpError("bad_request", "info/refs is GET only");
    const requested = url.searchParams.get("service");
    if (requested !== "git-upload-pack" && requested !== "git-receive-pack") {
      // The dumb HTTP protocol (no service parameter) needs the loose
      // object layout, which Artifacts does not expose.
      throw new HttpError(
        "not_found",
        "only the smart HTTP protocol is served",
      );
    }
    service = requested;
  } else {
    if (request.method !== "POST")
      throw new HttpError("bad_request", `${route.endpoint} is POST only`);
    service = route.endpoint as GitService;
  }

  const principal = await authenticate(
    request,
    deps.catalog,
    deps.env.PAT_PEPPER,
  );
  let found = await deps.catalog.getRepo(route.owner, route.name);
  if (found?.state === "importing") {
    found = await reconcileImport(deps.env, deps.catalog, found, deps.logger);
  }
  // A repository that is not active is invisible, like a missing one, with
  // one exception: its admins get a 503 while an import is still running,
  // so a clone started early simply retries.
  if (found !== null && found.state === "importing" && principal !== null) {
    const asActive: RepoRecord = { ...found, state: "active" };
    const adminRole = effectiveRole(
      principal,
      await deps.catalog.resolveRole(asActive, principal.user),
    );
    if (roleAtLeast(adminRole, "admin")) {
      throw new HttpError(
        "unavailable",
        "repository is still being imported; retry shortly",
        { "retry-after": "5" },
      );
    }
  }
  const repo = found?.state === "active" ? found : null;
  const required: Role = service === "git-upload-pack" ? "read" : "write";

  // Existence is only revealed to callers who may read the repository.
  // An anonymous caller is challenged, so git retries with credentials.
  if (repo === null) {
    if (principal === null) throw unauthorized();
    throw new HttpError("not_found", "repository not found");
  }
  const role = effectiveRole(
    principal,
    await deps.catalog.resolveRole(repo, principal?.user ?? null),
  );
  if (!roleAtLeast(role, required)) {
    if (principal === null) throw unauthorized();
    if (role === "none")
      throw new HttpError("not_found", "repository not found");
    throw new HttpError("forbidden", `${required} access required`);
  }

  if (route.endpoint === "info/refs") {
    const token = await upstreamToken(
      repo,
      service === "git-upload-pack" ? "read" : "write",
      deps,
    );
    return forward(
      request,
      repo,
      `info/refs?service=${service}`,
      token,
      null,
      deps,
    );
  }
  if (service === "git-upload-pack") {
    const token = await upstreamToken(repo, "read", deps);
    return forward(request, repo, "git-upload-pack", token, request.body, deps);
  }
  if (principal === null) throw unauthorized();
  return receivePack(request, repo, principal, role, deps);
}

// A token from the repository's Durable Object, or the mapped Artifacts
// error (for example 503 while the repository is still being created).
async function upstreamToken(
  repo: RepoRecord,
  scope: ArtifactsScope,
  deps: ProxyDeps,
): Promise<string> {
  const result = await deps.env.REPO_OBJECT.getByName(
    repo.artifactsName,
  ).getToken(repo.artifactsName, scope);
  if (result.ok) return result.token;
  throw httpErrorForArtifactsCode(result.code, deps.logger, result.message);
}

// Headers that carry protocol meaning end to end. Everything else from the
// client (cookies, its Authorization header) stops here.
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "content-encoding",
  "content-length",
  "git-protocol",
];

function upstreamHeaders(request: Request, token: string): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("authorization", `Bearer ${token}`);
  headers.set("user-agent", "ore/0.1");
  return headers;
}

async function upstreamFetch(
  url: string,
  init: RequestInit,
  repo: RepoRecord,
  deps: ProxyDeps,
): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await fetch(url, init);
  } catch (error) {
    throw new HttpError(
      "upstream_error",
      "repository storage unreachable",
      {},
      error instanceof Error ? error.message : String(error),
    );
  }
  if (upstream.status === 401 || upstream.status === 403) {
    // The token ore holds was refused: it was revoked out of band or the
    // repository was replaced. Drop the cache so the next request mints.
    await upstream.body?.cancel();
    deps.ctx.waitUntil(
      deps.env.REPO_OBJECT.getByName(repo.artifactsName).clearTokens(),
    );
    deps.logger.error("git.upstream_rejected_token", {
      status: upstream.status,
      artifactsName: repo.artifactsName,
    });
    throw new HttpError(
      "upstream_error",
      "repository storage refused ore's credentials",
    );
  }
  return upstream;
}

async function forward(
  request: Request,
  repo: RepoRecord,
  suffix: string,
  token: string,
  body: ReadableStream<Uint8Array> | null,
  deps: ProxyDeps,
): Promise<Response> {
  const upstream = await upstreamFetch(
    `${repo.artifactsRemote}/${suffix}`,
    { method: request.method, headers: upstreamHeaders(request, token), body },
    repo,
    deps,
  );
  return passThrough(upstream);
}

// Builds the client's response from the upstream one: status, the git
// content type, and headers that forbid caching, as git-http-backend sends.
function passThrough(
  upstream: Response,
  body: ReadableStream<Uint8Array> | null = upstream.body,
): Response {
  const headers = new Headers(GIT_RESPONSE_HEADERS);
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  return new Response(body, { status: upstream.status, headers });
}

async function receivePack(
  request: Request,
  repo: RepoRecord,
  principal: Principal,
  role: Role,
  deps: ProxyDeps,
): Promise<Response> {
  if (request.body === null)
    throw new HttpError("bad_request", "push has no body");

  // One branch is inspected up to the end of the command list and then
  // cancelled; the other is forwarded whole and untouched. Until the
  // upstream fetch starts, the tee holds whatever the inspection read,
  // which parseReceivePackBody caps at MAX_COMMAND_SECTION_BYTES; after
  // that the inspection branch is cancelled and the forward branch streams
  // with backpressure.
  const [inspectBranch, forwardBranch] = request.body.tee();
  const encoding = request.headers.get("content-encoding");
  let inspect: ReadableStream<Uint8Array> = inspectBranch;
  if (encoding === "gzip" || encoding === "x-gzip") {
    inspect = inspectBranch.pipeThrough(new DecompressionStream("gzip"));
  } else if (encoding !== null && encoding !== "identity") {
    await Promise.all([forwardBranch.cancel(), inspectBranch.cancel()]);
    throw new HttpError(
      "unprocessable",
      `unsupported content-encoding ${encoding}`,
    );
  }

  const reader = new PktReader(inspect);
  let push: PushRequest;
  try {
    const body = await parseReceivePackBody(reader);
    if (body.kind === "probe") {
      // git's postBuffer probe (see ReceivePackBody). The caller is already
      // authenticated and authorised for write, which is all the probe asks.
      await forwardBranch.cancel();
      return new Response(null, {
        status: 200,
        headers: {
          ...GIT_RESPONSE_HEADERS,
          "content-type": "application/x-git-receive-pack-result",
        },
      });
    }
    push = body.push;
  } catch (error) {
    await forwardBranch.cancel();
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const sideband: SidebandMode = push.capabilities.includes("side-band-64k")
    ? "64k"
    : push.capabilities.includes("side-band")
      ? "classic"
      : "none";

  const rules = await deps.catalog.getBranchRules(repo);
  const rejection = evaluatePush(push.commands, {
    role,
    defaultBranch: repo.defaultBranch,
    rules,
  });
  if (rejection !== null) {
    await forwardBranch.cancel();
    deps.logger.info("git.push_rejected", {
      owner: repo.owner,
      repo: repo.name,
      ref: rejection.ref,
      reason: rejection.reason,
    });
    // A status report, not an HTTP error: git then prints the reason next
    // to the ref ("! [remote rejected] main -> main (reason)") instead of
    // a bare "error: 403".
    return new Response(
      rejectionReport(push, rejection.ref, rejection.reason, sideband),
      {
        status: 200,
        headers: {
          ...GIT_RESPONSE_HEADERS,
          "content-type": "application/x-git-receive-pack-result",
        },
      },
    );
  }

  const token = await upstreamToken(repo, "write", deps).catch(
    async (error: unknown) => {
      await forwardBranch.cancel();
      throw error;
    },
  );
  const upstream = await upstreamFetch(
    `${repo.artifactsRemote}/git-receive-pack`,
    {
      method: "POST",
      headers: upstreamHeaders(request, token),
      body: forwardBranch,
    },
    repo,
    deps,
  );
  if (upstream.status !== 200 || upstream.body === null) {
    await upstream.body?.cancel();
    throw new HttpError(
      "upstream_error",
      "repository storage refused the push",
      {},
      `Artifacts answered ${upstream.status}`,
    );
  }

  // The client gets the report as Artifacts wrote it; a copy is parsed in
  // the background to learn which refs really changed.
  const [toClient, toParse] = upstream.body.tee();
  deps.ctx.waitUntil(
    recordPush(toParse, push, repo, principal, sideband !== "none", deps),
  );
  return passThrough(upstream, toClient);
}

type SidebandMode = "none" | "classic" | "64k";

// The report for a refused push. Every command is refused: the push is
// all or nothing, because the packfile cannot be split between the refs.
export function rejectionReport(
  push: PushRequest,
  ref: string,
  reason: string,
  sideband: SidebandMode,
): Uint8Array {
  const lines: Uint8Array[] = [encodePkt("unpack ok\n")];
  for (const command of push.commands) {
    const why =
      command.ref === ref
        ? reason
        : "rejected with the other refs of this push";
    lines.push(encodePkt(`ng ${command.ref} ${why}\n`));
  }
  lines.push(FLUSH_PKT);
  const report = concatBytes(lines);
  if (sideband === "none") return report;
  // The report is band-1 data, split into as many side-band packets as the
  // negotiated packet size needs, then the outer flush.
  const maxPayload =
    sideband === "64k" ? SIDEBAND_64K_MAX_PAYLOAD : SIDEBAND_MAX_PAYLOAD;
  return concatBytes([sidebandFrames(1, report, maxPayload), FLUSH_PKT]);
}

async function recordPush(
  report: ReadableStream<Uint8Array>,
  push: PushRequest,
  repo: RepoRecord,
  principal: Principal,
  sideband: boolean,
  deps: ProxyDeps,
): Promise<void> {
  try {
    const parsed = await parsePushReport(report, sideband);
    const accepted = new Set(
      parsed.results.filter((result) => result.ok).map((result) => result.ref),
    );
    const at = new Date().toISOString();
    const events: PushEvent[] = push.commands
      .filter((command) => accepted.has(command.ref))
      .map((command) => ({
        type: "push",
        owner: repo.owner,
        repo: repo.name,
        generation: repo.generation,
        by: principal.user.login,
        at,
        ref: command.ref,
        before: command.oldOid,
        after: command.newOid,
        kind: command.kind,
        requestId: deps.logger.requestId,
      }));
    deps.logger.info("git.push", {
      owner: repo.owner,
      repo: repo.name,
      by: principal.user.login,
      unpack: parsed.unpackMessage,
      accepted: events.length,
      rejected: parsed.results.length - events.length,
    });
    // One RPC that returns once the events are durable in the repository's
    // Durable Object; delivery to the queue, with retries, happens from
    // its alarm, outside this request's lifetime.
    if (events.length > 0)
      await deps.env.REPO_OBJECT.getByName(
        repo.artifactsName,
      ).enqueuePushEvents(events);
  } catch (error) {
    // The push itself succeeded upstream; only ore's bookkeeping failed.
    deps.logger.error("git.push_record_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
