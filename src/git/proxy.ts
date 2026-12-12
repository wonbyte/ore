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

import { reconcileImport } from "../catalog/imports";
import type { Catalog } from "../catalog/catalog";
import type { RepoRecord } from "../catalog/model";
import { archivedError, HttpError, unauthorized } from "../errors";
import { pushedBranches, pushEventsFor } from "../events/push";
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
import { hasAction } from "../auth/pat";
import { gatewayPrincipal, isGatewayRequest } from "../ssh/gateway";
import type { RequestLogger } from "../log";
import { isAncestor, MAX_ANCESTRY_COMMITS, type Ancestry } from "./ancestry";
import {
  fastForwardChecks,
  refusedCommands,
  roleAtLeast,
  type FastForwardCheck,
  type Role,
} from "./policy";
import {
  encodeCommandSection,
  parsePushReport,
  parseReceivePackBody,
  type PushReport,
  type PushRequest,
  type RefCommand,
} from "./receive";
import { scanPushedSecrets } from "./pushsecrets";
import { ZERO_OID } from "./refs";
import { prepend, skipBytes } from "./streams";
import {
  acquirePushLock,
  applyRefCommand,
  listRefs,
  upstreamFetch,
  upstreamToken,
  type UpstreamDeps,
} from "./upstream";
import { readBounded } from "../http";
import {
  isValidSession,
  provenanceOfUser,
  quotaReason,
  SESSION_HEADER,
  SESSION_PROBLEM,
} from "../catalog/agents";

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

export interface ProxyDeps extends UpstreamDeps {
  readonly catalog: Catalog;
}

const GIT_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-cache, max-age=0, must-revalidate",
  expires: "Fri, 01 Jan 1980 00:00:00 GMT",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
};

// Who is calling and whether they may act on the repository with the
// given role: git's rules, shared by the smart HTTP proxy and Git LFS.
// Existence is only revealed to callers who may read the repository, and
// an anonymous caller is challenged so the client retries with
// credentials.
export async function authorizeRepo(
  request: Request,
  owner: string,
  name: string,
  required: Role,
  deps: ProxyDeps,
): Promise<{ repo: RepoRecord; principal: Principal | null; role: Role }> {
  // The SSH gateway speaks for a key (src/ssh/gateway.ts); anyone else
  // brings a token, or nothing.
  const principal = isGatewayRequest(request)
    ? await gatewayPrincipal(request, deps.env, deps.catalog)
    : await authenticate(request, deps.catalog, deps.env.PAT_PEPPER);
  let found = await deps.catalog.getRepo(owner, name);
  // Bringing an import up to date asks Artifacts, which takes time: only
  // for a caller with a role on it, so that a private repository being
  // imported or forked answers an outsider as fast as a missing one.
  if (
    found?.state === "importing" &&
    (principal?.repo === undefined || principal.repo === found.generation) &&
    effectiveRole(
      principal,
      await deps.catalog.resolveRole(
        { ...found, state: "active" },
        principal?.user ?? null,
      ),
      found,
    ) !== "none"
  ) {
    found = await reconcileImport(deps.env, deps.catalog, found, deps.logger);
  }
  // A repository that is not active is invisible, like a missing one, with
  // one exception: its admins get a 503 while an import is still running,
  // so a clone started early simply retries.
  if (
    found !== null &&
    found.state === "importing" &&
    principal !== null &&
    principal.repo === undefined
  ) {
    const asActive: RepoRecord = { ...found, state: "active" };
    const adminRole = effectiveRole(
      principal,
      await deps.catalog.resolveRole(asActive, principal.user),
      asActive,
    );
    if (roleAtLeast(adminRole, "admin")) {
      throw new HttpError(
        "unavailable",
        "repository is still being imported; retry shortly",
        { "retry-after": "5" },
      );
    }
  }
  // A deploy key sees its own repository only.
  const repo =
    found?.state === "active" &&
    (principal?.repo === undefined || principal.repo === found.generation)
      ? found
      : null;

  // Existence is only revealed to callers who may read the repository.
  // An anonymous caller is challenged, so git retries with credentials.
  if (repo === null) {
    if (principal === null) throw unauthorized();
    throw new HttpError("not_found", "repository not found");
  }
  const role = effectiveRole(
    principal,
    await deps.catalog.resolveRole(repo, principal?.user ?? null),
    repo,
  );
  if (!roleAtLeast(role, required)) {
    if (principal === null) throw unauthorized();
    if (role === "none")
      throw new HttpError("not_found", "repository not found");
    throw new HttpError("forbidden", `${required} access required`);
  }
  // A token restricted to actions writes only with contents:write.
  if (
    roleAtLeast(required, "write") &&
    principal !== null &&
    !hasAction(principal.pat, "contents:write")
  )
    throw new HttpError(
      "forbidden",
      "this token's actions do not include contents:write",
    );
  // An archived repository takes no pushes and no LFS uploads.
  if (repo.archived !== undefined && roleAtLeast(required, "write"))
    throw archivedError();

  return { repo, principal, role };
}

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

  const required: Role = service === "git-upload-pack" ? "read" : "write";
  const { repo, principal, role } = await authorizeRepo(
    request,
    route.owner,
    route.name,
    required,
    deps,
  );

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

async function forward(
  request: Request,
  repo: RepoRecord,
  suffix: string,
  token: string,
  body: ReadableStream<Uint8Array> | null,
  deps: ProxyDeps,
): Promise<Response> {
  const headers = upstreamHeaders(request, token);
  if (request.method === "POST")
    headers.set("content-type", "application/x-git-upload-pack-request");
  const upstream = await upstreamFetch(
    `${repo.artifactsRemote}/${suffix}`,
    { method: request.method, headers, body },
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
  // An agent's session reference is checked before anything is read.
  const session = request.headers.get(SESSION_HEADER);
  if (
    principal.user.kind === "agent" &&
    session !== null &&
    !isValidSession(session)
  )
    throw new HttpError("bad_request", SESSION_PROBLEM);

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
  let headBytes = 0;
  try {
    const body = await parseReceivePackBody(reader);
    if (body.kind === "probe") {
      // git's postBuffer probe (see ReceivePackBody). The caller is already
      // authenticated and authorised for write, which is all the probe asks.
      await forwardBranch.cancel();
      return reportResponse(null);
    }
    push = body.push;
    // Every verdict below (protected-branch checks, secret scanning, push
    // history) reads storage's per-ref status report, and storage writes
    // one only when the client asks for it. git always asks; a push that
    // does not would land refs the proxy never learns about.
    if (
      !push.capabilities.includes("report-status") &&
      !push.capabilities.includes("report-status-v2")
    ) {
      throw new HttpError(
        "unprocessable",
        "pushes must request the report-status capability",
      );
    }
    // Where the packfile starts in the (decoded) body: everything before
    // it is the command section the proxy may rewrite.
    headBytes = reader.consumed;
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
  const atomic = push.capabilities.includes("atomic");

  const rules = await deps.catalog.getBranchRules(repo);
  const refused = refusedCommands(push.commands, {
    role,
    defaultBranch: repo.defaultBranch,
    rules,
    unprotectedOnly: principal.pat.actions !== undefined,
  });
  if (refused.size > 0) {
    deps.logger.info("git.push_refused", {
      owner: repo.owner,
      repo: repo.name,
      refs: [...refused.keys()],
      reasons: [...refused.values()],
      atomic,
    });
  }
  // Nothing may go upstream when every ref is refused, or when any ref is
  // refused in an atomic push (all or nothing, as the client asked).
  if (refused.size === push.commands.length || (atomic && refused.size > 0)) {
    await forwardBranch.cancel();
    // A status report, not an HTTP error: git then prints the reason next
    // to the ref ("! [remote rejected] main -> main (reason)") instead of
    // a bare "error: 403".
    return reportResponse(rejectionReport(push, refused, sideband));
  }
  // An agent pushes no more than its owner allows (pushesPerHour): past
  // it, every ref is refused, with the reason beside each.
  const pushLimit =
    principal.user.kind === "agent"
      ? principal.user.quotas?.pushesPerHour
      : undefined;
  if (pushLimit !== undefined) {
    const charged = await deps.catalog.chargeAgentQuota(
      principal.user.login,
      "pushesPerHour",
      pushLimit,
      Date.now(),
    );
    if (!charged.ok) {
      await forwardBranch.cancel();
      deps.logger.info("git.push_quota", {
        owner: repo.owner,
        repo: repo.name,
        by: principal.user.login,
      });
      const reason = quotaReason(
        "pushesPerHour",
        pushLimit,
        charged.retryAfterSeconds,
      );
      return reportResponse(
        rejectionReport(
          push,
          new Map(push.commands.map((command) => [command.ref, reason])),
          sideband,
        ),
      );
    }
  }

  // The commands that go upstream. When some were refused, the body is
  // rewritten: a new command section with only these, then the original
  // packfile, which may carry objects for the refused refs too; git keeps
  // unreachable objects and so does Artifacts.
  const forwarded = push.commands.filter(
    (command) => !refused.has(command.ref),
  );
  let body: ReadableStream<Uint8Array> = forwardBranch;
  let rewritten = false;
  if (
    refused.size > 0 &&
    forwarded.every((command) => command.kind === "delete")
  ) {
    // git sends no packfile when every command is a delete, and a server
    // does not read one; forward exactly that.
    await forwardBranch.cancel();
    body = new Blob([encodeCommandSection(push, forwarded)]).stream();
    rewritten = true;
  } else if (refused.size > 0) {
    const decoded =
      encoding === "gzip" || encoding === "x-gzip"
        ? forwardBranch.pipeThrough(new DecompressionStream("gzip"))
        : forwardBranch;
    body = prepend(
      encodeCommandSection(push, forwarded),
      decoded.pipeThrough(skipBytes(headBytes)),
    );
    rewritten = true;
  }

  const checks = fastForwardChecks(forwarded, rules);
  // Every ref the push creates or updates is scanned for secrets once
  // applied, unless an admin turned scanning off. If the setting cannot
  // be read, the push is scanned.
  const scanned = forwarded.filter((command) => command.kind !== "delete");
  const scanning =
    scanned.length > 0 &&
    (await deps.env.REPO_OBJECT.getByName(repo.artifactsName)
      .secretScanningEnabled()
      .catch(() => true));
  const token = await upstreamToken(repo, "write", deps).catch(
    async (error: unknown) => {
      await body.cancel();
      throw error;
    },
  );

  // Updates to protected branches are verified after Artifacts applies
  // them, under the repository's push lock; scanned refs are checked for
  // secrets; and a push with refused refs needs its report completed. All
  // three hold the report back until the verdict is known. Everything else
  // (deletes, or any push with scanning off) streams straight through.
  if (checks.length > 0 || refused.size > 0 || scanning) {
    return guardedReceivePack(
      request,
      repo,
      principal,
      push,
      forwarded,
      checks,
      scanning ? scanned : [],
      refused,
      sideband,
      token,
      body,
      rewritten,
      deps,
    );
  }

  const upstream = await forwardPush(request, repo, token, body, false, deps);
  // The client gets the report as Artifacts wrote it; a copy is parsed in
  // the background to learn which refs really changed.
  const [toClient, toParse] = upstream.body.tee();
  deps.ctx.waitUntil(
    parsePushReport(toParse, sideband !== "none")
      .then((parsed) =>
        recordPush(parsed, push, repo, principal, deps, request),
      )
      .catch((error: unknown) => logRecordFailure(error, repo, deps)),
  );
  return passThrough(upstream, toClient);
}

async function forwardPush(
  request: Request,
  repo: RepoRecord,
  token: string,
  body: ReadableStream<Uint8Array>,
  rewritten: boolean,
  deps: ProxyDeps,
): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  const headers = upstreamHeaders(request, token);
  // The media type is the protocol's, whatever the client sent.
  headers.set("content-type", "application/x-git-receive-pack-request");
  if (rewritten) {
    // The body is no longer the client's bytes: it is decoded and its
    // length has changed.
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const upstream = await upstreamFetch(
    `${repo.artifactsRemote}/git-receive-pack`,
    { method: "POST", headers, body },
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
  return upstream as Response & { body: ReadableStream<Uint8Array> };
}

// How long a push may hold the repository's lock: the upload phase gets
// PUSH_LOCK_TTL_MS, long enough for Artifacts' 64 MiB push cap on a slow
// link, and the lock is renewed for PUSH_LOCK_VERIFY_MS once the upload is
// done. A Worker that dies holding the lock blocks protected pushes for at
// most the remaining TTL. A second push waits PUSH_LOCK_WAIT_MS (in
// upstream.ts) for the lock before being refused with a retry hint.
const PUSH_LOCK_TTL_MS = 5 * 60_000;
const PUSH_LOCK_VERIFY_MS = 60_000;
// A status report is one line per ref plus progress; anything larger is
// not a report the proxy will vouch for. The command section is capped at
// 1 MiB, so a report for every ref of the largest push fits well within.
const MAX_REPORT_BYTES = 4 * 1024 * 1024;

// The guarded path for pushes that update protected branches:
//
//   1. take the repository's push lock, so no other such push interleaves;
//   2. forward the push and hold its status report;
//   3. for each accepted protected update, walk the new tip's ancestry
//      through Artifacts to confirm the old tip is behind it;
//   4. revert every update that was not a fast-forward, or could not be
//      verified (every accepted ref, for an atomic push), by pointing the
//      ref back at its old id;
//   5. send the client the report with those refs marked refused.
//
// Between steps 2 and 4 a reader can observe the force-pushed tip; that
// window is the cost of verifying after the fact, and is a few hundred
// milliseconds for an ordinary push.
async function guardedReceivePack(
  request: Request,
  repo: RepoRecord,
  principal: Principal,
  push: PushRequest,
  forwarded: readonly RefCommand[],
  checks: readonly FastForwardCheck[],
  scanned: readonly RefCommand[],
  refused: ReadonlyMap<string, string>,
  sideband: SidebandMode,
  token: string,
  body: ReadableStream<Uint8Array>,
  rewritten: boolean,
  deps: ProxyDeps,
): Promise<Response> {
  const object = deps.env.REPO_OBJECT.getByName(repo.artifactsName);
  // The lock matters only when a verdict may lead to a revert; a push
  // that only needs its report completed goes without one.
  const lock: string | null | undefined =
    checks.length > 0
      ? await acquirePushLock(object, PUSH_LOCK_TTL_MS)
      : undefined;
  if (lock === null) {
    await body.cancel();
    const ref = checks[0]?.command.ref ?? "";
    deps.logger.info("git.push_lock_busy", {
      owner: repo.owner,
      repo: repo.name,
      ref,
    });
    // The refs policy refused keep their own reasons; the rest are busy.
    const busy = new Map([
      ...forwarded.map((command): [string, string] => [
        command.ref,
        "another push to a protected branch is in progress; retry",
      ]),
      ...refused,
    ]);
    return reportResponse(rejectionReport(push, busy, sideband));
  }

  try {
    const upstream = await forwardPush(
      request,
      repo,
      token,
      body,
      rewritten,
      deps,
    );
    // The upload is over; cover the verification however long it took.
    if (
      lock !== undefined &&
      !(await object.renewPushLock(lock, PUSH_LOCK_VERIFY_MS))
    ) {
      deps.logger.warn("git.push_lock_expired", {
        owner: repo.owner,
        repo: repo.name,
      });
    }
    const reportBytes = await readBounded(upstream.body, MAX_REPORT_BYTES);
    const parsed =
      reportBytes === null
        ? {
            unpackOk: false,
            unpackMessage: "report too large to verify",
            results: [],
          }
        : await parsePushReport(
            new Blob([reportBytes]).stream(),
            sideband !== "none",
          );
    const accepted = new Set(
      parsed.results.filter((result) => result.ok).map((result) => result.ref),
    );

    // A forwarded ref the report does not mention at all (no report, or
    // one that cannot be parsed or leaves it out) may still have landed:
    // it is verified, scanned and reverted as if accepted, so a missing
    // status line never skips a check.
    const reported = new Set(parsed.results.map((result) => result.ref));
    const mayHaveLanded = new Set([
      ...accepted,
      ...forwarded
        .map((command) => command.ref)
        .filter((ref) => !reported.has(ref)),
    ]);
    const violations = await verifyProtectedUpdates(
      deps.env.ARTIFACTS,
      repo,
      checks,
      mayHaveLanded,
      deps.logger,
    );
    // Refs that brought a secret no writer allowed go back with the
    // others. The report is unread when it was too large: nothing is
    // known to have landed, so nothing is scanned.
    const secrets =
      reportBytes === null
        ? { violations: new Map<string, string>(), messages: [] }
        : await scanPushedSecrets(
            () => deps.env.ARTIFACTS.get(repo.artifactsName),
            {
              allowed: async () =>
                new Set(
                  (await object.secretScanningSettings()).allowed.map(
                    (entry) => entry.fingerprint,
                  ),
                ),
              peel: async (ref) => {
                const [found] = (
                  await listRefs(repo, token, [ref], deps)
                ).filter((listed) => listed.name === ref);
                return found?.peeled ?? null;
              },
              // Every ref as it was before the push: the pushed ones at
              // their old ids (none, for those it created).
              tipsBefore: async () => {
                const before = new Map(
                  push.commands.map((command) => [command.ref, command.oldOid]),
                );
                const tips = new Set<string>();
                for (const listed of await listRefs(repo, token, [], deps)) {
                  if (listed.symrefTarget !== undefined) continue;
                  const old = before.get(listed.name);
                  if (old === undefined) tips.add(listed.peeled ?? listed.oid);
                  else if (old !== ZERO_OID) tips.add(old);
                }
                return [...tips];
              },
            },
            repo,
            scanned.filter(
              (command) =>
                mayHaveLanded.has(command.ref) && !violations.has(command.ref),
            ),
            push.commands,
            new URL(request.url).origin,
            deps.logger,
            principal.user.login,
          );
    for (const [ref, reason] of secrets.violations) violations.set(ref, reason);
    if (reportBytes !== null && violations.size === 0 && refused.size === 0) {
      deps.ctx.waitUntil(
        recordPush(parsed, push, repo, principal, deps, request).catch(
          (error: unknown) => logRecordFailure(error, repo, deps),
        ),
      );
      return reportResponse(reportBytes);
    }
    if (reportBytes === null) {
      // Nothing can be trusted: revert every protected update the push
      // may have applied, and say why.
      for (const check of checks)
        violations.set(
          check.command.ref,
          "the storage's status report could not be read; the update was reverted",
        );
    }

    // Revert. An atomic push is all or nothing, so every accepted ref goes
    // back; otherwise only the violating ones.
    const atomic = push.capabilities.includes("atomic");
    const toRevert = forwarded.filter(
      (command) =>
        (reportBytes === null
          ? violations.has(command.ref)
          : mayHaveLanded.has(command.ref)) &&
        (atomic || violations.has(command.ref)),
    );
    const restored = new Map<string, boolean>();
    for (const command of toRevert) {
      restored.set(command.ref, await revertRef(repo, token, command, deps));
    }
    if ([...violations.keys()].some((ref) => !secrets.violations.has(ref)))
      deps.logger.info("git.force_push_reverted", {
        owner: repo.owner,
        repo: repo.name,
        by: principal.user.login,
        refs: [...violations.keys()].filter(
          (ref) => !secrets.violations.has(ref),
        ),
        reverted: [...restored.entries()]
          .filter(([, ok]) => ok)
          .map(([ref]) => ref),
        failed: [...restored.entries()]
          .filter(([, ok]) => !ok)
          .map(([ref]) => ref),
      });

    const { lines, kept } = clientReportLines(
      push,
      parsed,
      violations,
      restored,
      refused,
    );
    const keptReport: PushReport = {
      ...parsed,
      results: parsed.results.filter(
        (result) => result.ok && kept.includes(result.ref),
      ),
    };
    deps.ctx.waitUntil(
      recordPush(keptReport, push, repo, principal, deps, request).catch(
        (error: unknown) => logRecordFailure(error, repo, deps),
      ),
    );
    // Artifacts' progress and error messages go first, as it sent them.
    return reportResponse(
      concatBytes([
        sidebandMessages(reportBytes, sideband),
        progressFrames(secrets.messages, sideband),
        frameReport(lines, sideband),
      ]),
    );
  } finally {
    if (lock !== undefined)
      await object.releasePushLock(lock).catch(() => undefined);
  }
}

// Checks each accepted protected update and returns the refs that must be
// reverted with the reason the client will see. Fails closed: an error
// while reading commits counts as "not verified", never as "fine".
export async function verifyProtectedUpdates(
  artifacts: Pick<Artifacts, "get">,
  repo: Pick<RepoRecord, "owner" | "name" | "artifactsName">,
  checks: readonly FastForwardCheck[],
  accepted: ReadonlySet<string>,
  logger: RequestLogger,
): Promise<Map<string, string>> {
  const violations = new Map<string, string>();
  const pending = checks.filter((check) => accepted.has(check.command.ref));
  if (pending.length === 0) return violations;
  try {
    using handle = await artifacts.get(repo.artifactsName);
    for (const check of pending) {
      const verdict = await isAncestor(
        handle,
        check.command.oldOid,
        check.command.newOid,
      );
      const reason = verdictReason(verdict, check.pattern);
      if (reason !== null) violations.set(check.command.ref, reason);
    }
  } catch (error) {
    logger.error("git.verify_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
    for (const check of pending) {
      if (!violations.has(check.command.ref)) {
        violations.set(
          check.command.ref,
          `fast-forward could not be verified on protected branch (${check.pattern}); the update was reverted, retry`,
        );
      }
    }
  }
  return violations;
}

function verdictReason(verdict: Ancestry, pattern: string): string | null {
  switch (verdict) {
    case "ancestor":
      return null;
    case "not_ancestor":
      return `force push to protected branch (${pattern}) refused`;
    case "limit":
      return `fast-forward could not be verified within ${MAX_ANCESTRY_COMMITS} commits on protected branch (${pattern}); allow force pushes on the rule for this push`;
    case "unreadable":
      return `a commit on protected branch (${pattern}) could not be read, so the update was reverted`;
  }
}

// The report the client sees when the proxy rebuilds it: Artifacts'
// verdict per ref, with refs refused by policy before forwarding and refs
// reverted after it marked refused, each with its reason.
export function clientReportLines(
  push: PushRequest,
  parsed: PushReport,
  violations: ReadonlyMap<string, string>,
  restored: ReadonlyMap<string, boolean>,
  refused: ReadonlyMap<string, string> = new Map(),
): { lines: string[]; kept: string[] } {
  const lines: string[] = [`unpack ${parsed.unpackMessage}`];
  const kept: string[] = [];
  for (const command of push.commands) {
    const result = parsed.results.find(
      (candidate) => candidate.ref === command.ref,
    );
    const refusal = refused.get(command.ref);
    if (refusal !== undefined) {
      // Never forwarded: refused by policy before the push went upstream.
      lines.push(`ng ${command.ref} ${refusal}`);
    } else if (restored.has(command.ref)) {
      const why =
        violations.get(command.ref) ??
        "reverted with the other refs of this atomic push";
      const warning =
        restored.get(command.ref) === true
          ? ""
          : "; WARNING: the ref could not be restored, contact an operator";
      lines.push(`ng ${command.ref} ${why}${warning}`);
    } else if (result === undefined) {
      lines.push(
        `ng ${command.ref} ${violations.get(command.ref) ?? "no status from the repository storage; the update may have been applied"}`,
      );
    } else if (result.ok) {
      lines.push(`ok ${command.ref}`);
      kept.push(command.ref);
    } else {
      lines.push(`ng ${command.ref} ${result.reason ?? "rejected"}`);
    }
  }
  return { lines, kept };
}

// Points a ref back at the id it had before the push: an update from the
// new id to the old one (or a delete, for a ref the push created). True
// when Artifacts confirms the ref is restored.
async function revertRef(
  repo: RepoRecord,
  token: string,
  command: RefCommand,
  deps: ProxyDeps,
): Promise<boolean> {
  const result = await applyRefCommand(
    repo,
    token,
    { ...command, oldOid: command.newOid, newOid: command.oldOid },
    deps,
  );
  if (!result.ok)
    deps.logger.error("git.revert_failed", {
      owner: repo.owner,
      repo: repo.name,
      ref: command.ref,
      reason: result.reason,
    });
  return result.ok;
}

type SidebandMode = "none" | "classic" | "64k";

function reportResponse(body: Uint8Array | null): Response {
  return new Response(body, {
    status: 200,
    headers: {
      ...GIT_RESPONSE_HEADERS,
      "content-type": "application/x-git-receive-pack-result",
    },
  });
}

// The band 2 (progress) and band 3 (error) packets of a buffered
// side-band report, re-framed on band 2 so the client prints them and
// still reads the rebuilt status that follows (band 3 would make it stop).
// Empty without side-band or without a readable report.
export function sidebandMessages(
  report: Uint8Array | null,
  sideband: SidebandMode,
): Uint8Array {
  if (report === null || sideband === "none") return new Uint8Array(0);
  const frames: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 4 <= report.byteLength) {
    const length = Number.parseInt(
      decoder.decode(report.subarray(offset, offset + 4)),
      16,
    );
    if (!Number.isInteger(length) || length < 4) break;
    if (offset + length > report.byteLength) break;
    const payload = report.subarray(offset + 4, offset + length);
    offset += length;
    if (payload[0] === 2 || payload[0] === 3) {
      const framed = new Uint8Array(length);
      framed.set(report.subarray(offset - length, offset));
      framed[4] = 2;
      frames.push(framed);
    }
  }
  return concatBytes(frames);
}

// Frames status-report lines for the client: plain pkt-lines, or band-1
// side-band packets of the negotiated size when the client asked for them.
// Lines the client prints as "remote: ..." (band 2), before the report.
function progressFrames(
  lines: readonly string[],
  sideband: SidebandMode,
): Uint8Array {
  if (lines.length === 0 || sideband === "none") return new Uint8Array(0);
  const maxPayload =
    sideband === "64k" ? SIDEBAND_64K_MAX_PAYLOAD : SIDEBAND_MAX_PAYLOAD;
  return sidebandFrames(
    2,
    new TextEncoder().encode(lines.map((line) => `${line}\n`).join("")),
    maxPayload,
  );
}

function frameReport(
  lines: readonly string[],
  sideband: SidebandMode,
): Uint8Array {
  const report = concatBytes([
    ...lines.map((line) => encodePkt(`${line}\n`)),
    FLUSH_PKT,
  ]);
  if (sideband === "none") return report;
  const maxPayload =
    sideband === "64k" ? SIDEBAND_64K_MAX_PAYLOAD : SIDEBAND_MAX_PAYLOAD;
  return concatBytes([sidebandFrames(1, report, maxPayload), FLUSH_PKT]);
}

// The report for a push refused before forwarding: each ref with its own
// reason, or, when it was refused only because the push was atomic or
// every ref was refused, the reason that it went with the others.
export function rejectionReport(
  push: PushRequest,
  refused: ReadonlyMap<string, string>,
  sideband: SidebandMode,
): Uint8Array {
  const lines = ["unpack ok"];
  for (const command of push.commands) {
    lines.push(
      `ng ${command.ref} ${refused.get(command.ref) ?? "rejected with the other refs of this push"}`,
    );
  }
  return frameReport(lines, sideband);
}

// Turns the refs a report confirmed into push events, handed to the
// repository's Durable Object outbox (one RPC that returns once they are
// durable; delivery to the queue happens from its alarm).
async function recordPush(
  parsed: PushReport,
  push: PushRequest,
  repo: RepoRecord,
  principal: Principal,
  deps: ProxyDeps,
  request: Request,
): Promise<void> {
  const accepted = new Set(
    parsed.results.filter((result) => result.ok).map((result) => result.ref),
  );
  const events = pushEventsFor(
    push.commands.filter((command) => accepted.has(command.ref)),
    repo,
    principal.user.login,
    deps.logger.requestId,
    undefined,
    // An agent's push says for whom (its session checked in receivePack).
    provenanceOfUser(principal.user, request.headers.get(SESSION_HEADER)),
  );
  deps.logger.info("git.push", {
    owner: repo.owner,
    repo: repo.name,
    by: principal.user.login,
    unpack: parsed.unpackMessage,
    accepted: events.length,
    rejected: parsed.results.length - events.length,
  });
  // Who put code in the open pull requests these branches head, before
  // anyone can approve the new head (src/api/reviews.ts).
  const noted = deps.catalog
    .notePullPushers(repo, pushedBranches(events), principal.user.login)
    .catch((error: unknown) => logRecordFailure(error, repo, deps));
  if (events.length > 0)
    await deps.env.REPO_OBJECT.getByName(repo.artifactsName).enqueuePushEvents(
      events,
    );
  await noted;
}

function logRecordFailure(
  error: unknown,
  repo: RepoRecord,
  deps: ProxyDeps,
): void {
  // The push itself succeeded upstream; only ore's bookkeeping failed.
  deps.logger.error("git.push_record_failed", {
    owner: repo.owner,
    repo: repo.name,
    message: error instanceof Error ? error.message : String(error),
  });
}
