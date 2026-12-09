// Talking to Artifacts over git's smart HTTP on ore's behalf: minting the
// short-lived token, the fetch that notices a refused token, listing refs
// with protocol v2 ls-refs, and moving one ref with an empty packfile.
// The proxy and the refs API share these.

import { httpErrorForArtifactsCode } from "../artifacts/errors";
import type { ArtifactsScope, RepoObject } from "../artifacts/repo-object";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import type { RequestLogger } from "../log";
import { concatBytes, encodePkt, FLUSH_PKT, PktReader } from "../pktline";
import { emptyPackfile } from "./pack";
import { parsePushReport, type RefCommand } from "./receive";
import { isValidOid } from "./refs";

// What reaching a repository's storage needs: its Artifacts name and
// remote. A catalog repository has them, and so does a backup snapshot.
export type RepoStorage = Pick<RepoRecord, "artifactsName" | "artifactsRemote">;

export interface UpstreamDeps {
  readonly env: Env;
  // Only waitUntil: callers without a request's context pass their own.
  readonly ctx: Pick<ExecutionContext, "waitUntil">;
  readonly logger: RequestLogger;
}

// A token from the repository's Durable Object, or the mapped Artifacts
// error (for example 503 while the repository is still being created).
export async function upstreamToken(
  repo: RepoRecord,
  scope: ArtifactsScope,
  deps: UpstreamDeps,
): Promise<string> {
  const result = await deps.env.REPO_OBJECT.getByName(
    repo.artifactsName,
  ).getToken(repo.artifactsName, scope);
  if (result.ok) return result.token;
  throw httpErrorForArtifactsCode(result.code, deps.logger, result.message);
}

export async function upstreamFetch(
  url: string,
  init: RequestInit,
  repo: RepoStorage,
  deps: UpstreamDeps,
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

export function ownHeaders(token: string, service: string): Headers {
  return new Headers({
    authorization: `Bearer ${token}`,
    "content-type": `application/x-${service}-request`,
    "user-agent": "ore/0.1",
  });
}

// One ref as ls-refs reports it. `peeled` is the commit an annotated tag
// points at; `symrefTarget` is what a symbolic ref such as HEAD names.
export interface UpstreamRef {
  readonly name: string;
  readonly oid: string;
  readonly peeled?: string;
  readonly symrefTarget?: string;
}

// The most ls-refs output ore reads. 10,000 refs of ordinary length fit in
// well under 1 MiB; a repository beyond this is answered with an error
// rather than buffered without bound.
export const MAX_LS_REFS_BYTES = 4 * 1024 * 1024;

// Lists the refs under `prefixes` (ref-prefix arguments: "refs/heads/",
// "refs/tags/v1", "HEAD") with protocol v2 ls-refs, peeling annotated tags
// and resolving symbolic refs. Sorted by name, as git sends them.
export async function listRefs(
  repo: RepoStorage,
  token: string,
  prefixes: readonly string[],
  deps: UpstreamDeps,
): Promise<UpstreamRef[]> {
  const body = concatBytes([
    encodePkt("command=ls-refs\n"),
    encodePkt("agent=ore/0.1\n"),
    new TextEncoder().encode("0001"),
    encodePkt("symrefs\n"),
    encodePkt("peel\n"),
    ...prefixes.map((prefix) => encodePkt(`ref-prefix ${prefix}\n`)),
    FLUSH_PKT,
  ]);
  const headers = ownHeaders(token, "git-upload-pack");
  headers.set("git-protocol", "version=2");
  const response = await upstreamFetch(
    `${repo.artifactsRemote}/git-upload-pack`,
    { method: "POST", headers, body },
    repo,
    deps,
  );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw new HttpError(
      "upstream_error",
      "repository storage could not list refs",
      {},
      `ls-refs answered ${response.status}`,
    );
  }
  const reader = new PktReader(response.body);
  const refs: UpstreamRef[] = [];
  try {
    for (;;) {
      const pkt = await reader.next();
      if (pkt.kind === "flush" || pkt.kind === "eof") break;
      if (pkt.kind !== "data")
        throw new HttpError(
          "upstream_error",
          "repository storage sent a malformed ref list",
        );
      if (reader.consumed > MAX_LS_REFS_BYTES)
        throw new HttpError(
          "unprocessable",
          "the repository has too many refs to list",
        );
      refs.push(parseLsRefsLine(new TextDecoder().decode(pkt.payload)));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return refs;
}

// "<oid> <name>[ symref-target:<ref>][ peeled:<oid>]\n"
function parseLsRefsLine(text: string): UpstreamRef {
  const [oid, name, ...attributes] = text.replace(/\n$/, "").split(" ");
  if (oid === undefined || name === undefined || !isValidOid(oid))
    throw new HttpError(
      "upstream_error",
      "repository storage sent a malformed ref list",
      {},
      text,
    );
  const ref: { -readonly [K in keyof UpstreamRef]: UpstreamRef[K] } = {
    name,
    oid,
  };
  for (const attribute of attributes) {
    if (attribute.startsWith("peeled:")) ref.peeled = attribute.slice(7);
    else if (attribute.startsWith("symref-target:"))
      ref.symrefTarget = attribute.slice(14);
  }
  return ref;
}

// Fetches the objects `want` needs that `haves` (commits the caller holds
// elsewhere) do not, with protocol v2 fetch: one full (not thin) packfile,
// returned whole. A repository that shares none of `haves` sends the
// whole history, so `maxBytes` bounds what is buffered.
export async function fetchPack(
  repo: RepoRecord,
  token: string,
  want: string,
  haves: readonly string[],
  deps: UpstreamDeps,
  maxBytes: number,
): Promise<Uint8Array> {
  const body = concatBytes([
    encodePkt("command=fetch\n"),
    encodePkt("agent=ore/0.1\n"),
    new TextEncoder().encode("0001"),
    encodePkt("no-progress\n"),
    encodePkt("ofs-delta\n"),
    encodePkt(`want ${want}\n`),
    ...haves.map((have) => encodePkt(`have ${have}\n`)),
    encodePkt("done\n"),
    FLUSH_PKT,
  ]);
  const headers = ownHeaders(token, "git-upload-pack");
  headers.set("git-protocol", "version=2");
  const response = await upstreamFetch(
    `${repo.artifactsRemote}/git-upload-pack`,
    { method: "POST", headers, body },
    repo,
    deps,
  );
  const failed = (detail: string) =>
    new HttpError(
      "upstream_error",
      "repository storage could not send the commits",
      {},
      detail,
    );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw failed(`fetch answered ${response.status}`);
  }
  const reader = new PktReader(response.body);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    // Sections before the packfile (none are asked for) are skipped.
    let inPack = false;
    for (;;) {
      const pkt = await reader.next();
      if (pkt.kind === "eof" || pkt.kind === "response-end") break;
      if (pkt.kind === "flush") {
        if (inPack) break;
        continue;
      }
      if (pkt.kind === "delim") continue;
      if (!inPack) {
        if (new TextDecoder().decode(pkt.payload) === "packfile\n")
          inPack = true;
        continue;
      }
      // Multiplexed: band 1 is pack data, 2 progress, 3 a fatal error.
      const band = pkt.payload[0];
      const data = pkt.payload.subarray(1);
      if (band === 1) {
        size += data.length;
        if (size > maxBytes)
          throw new HttpError(
            "unprocessable",
            `the commits to copy are larger than ${maxBytes} bytes`,
          );
        chunks.push(data);
      } else if (band === 3) {
        throw failed(new TextDecoder().decode(data));
      }
    }
    if (!inPack || size === 0) throw failed("no packfile in the answer");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return concatBytes(chunks);
}

export type RefCommandResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

// Moves one ref with a receive-pack request that carries the command and
// a packfile: empty for updates whose objects already exist upstream (a
// branch or tag created at an existing commit, a delete, the revert of a
// force push), or the new objects of a merge ore made. Artifacts checks
// the old id, so a concurrent change makes it refuse ("failed to update
// ref"), which the caller reports.
export async function applyRefCommand(
  repo: RepoRecord,
  token: string,
  command: RefCommand,
  deps: UpstreamDeps,
  pack?: Uint8Array,
): Promise<RefCommandResult> {
  const body = concatBytes([
    encodePkt(
      `${command.oldOid} ${command.newOid} ${command.ref}\0report-status\n`,
    ),
    FLUSH_PKT,
    pack ?? (await emptyPackfile()),
  ]);
  const response = await upstreamFetch(
    `${repo.artifactsRemote}/git-receive-pack`,
    { method: "POST", headers: ownHeaders(token, "git-receive-pack"), body },
    repo,
    deps,
  );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    return {
      ok: false,
      reason: `repository storage answered ${response.status}`,
    };
  }
  const report = await parsePushReport(response.body, false);
  const result = report.results.find((entry) => entry.ref === command.ref);
  if (result?.ok === true) return { ok: true };
  return {
    ok: false,
    reason:
      result?.reason ??
      (report.unpackOk ? "no status for the ref" : report.unpackMessage),
  };
}

// How long a caller waits for the repository's push lock before giving up
// with a retry hint.
export const PUSH_LOCK_WAIT_MS = 10_000;

// Takes the repository's push lock for `ttlMs`, waiting up to
// PUSH_LOCK_WAIT_MS for another holder; null when it stays busy. Pushes to
// protected branches hold it while they verify, and so do refs API writes
// to refs a branch rule covers, so neither sees the other half done.
export async function acquirePushLock(
  object: DurableObjectStub<RepoObject>,
  ttlMs: number,
): Promise<string | null> {
  const deadline = Date.now() + PUSH_LOCK_WAIT_MS;
  for (;;) {
    const token = await object.acquirePushLock(ttlMs);
    if (token !== null) return token;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// The reasons git's receive-pack gives when a ref is not where the command
// said it was: a stale old id, a create of a ref that now exists, a delete
// of one that is gone. Older git reports all of these (and a branch aimed
// at a non-commit, which callers rule out before sending) as "failed to
// update ref"; git 2.4x and later name the transaction error. Artifacts
// runs some git version behind its remote, so all of them are accepted.
const STALE_REF_REASONS = new Set([
  "failed to update ref",
  "incorrect old value provided",
  "reference already exists",
  "reference does not exist",
]);

export function isStaleRefRefusal(reason: string): boolean {
  return STALE_REF_REASONS.has(reason);
}
