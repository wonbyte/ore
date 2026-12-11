// Git LFS: the batch API and basic transfers, served on the repository's
// own URL (git-lfs derives `<remote>.git/info/lfs` from the clone URL), so
// a clone needs no extra configuration.
//
// The batch request is authenticated exactly as git is (the same PAT, the
// same roles): download needs read, upload needs write. Each action it
// answers carries a short-lived transfer token bound to the repository's
// generation, the object and the operation, so the transfers themselves
// need no credentials and a token cannot fetch or write anything else.
// A transfer may instead carry the repository's own credentials, checked
// as the batch would check them (git-lfs sends `http.extraHeader` there).
// Objects live in R2 under the repository's generation; R2 checks each
// upload's SHA-256 against its oid, so an object is always the content
// its name says.

import { archivedError, HttpError, isHttpError } from "../errors";
import type { RepoRecord } from "../catalog/model";
import type { RequestLogger } from "../log";
import { authorizeRepo, type ProxyDeps } from "./proxy";
import { readBody } from "../http";

// Workers accept request bodies up to 100 MB on ore's plan, and every
// upload streams through the Worker.
export const MAX_LFS_OBJECT_BYTES = 100_000_000;
// The bytes of LFS objects one repository may keep: uploads past it are
// refused with 507, as the batch API specifies for a server out of
// storage. Objects stay until the repository is deleted (nothing removes
// one no commit points to any more), so without a bound one writer could
// store any amount in the operator's bucket. 50 GB is five times the
// largest LFS allowance GitHub includes with a paid plan; a repository
// that needs more is better split or given a dedicated store.
export const MAX_LFS_REPO_BYTES = 50_000_000_000;
// git-lfs sends at most 100 objects per batch by default.
const MAX_BATCH_OBJECTS = 100;
const MAX_BATCH_BODY_BYTES = 64 * 1024;
// How long an action's transfer token is valid. It is checked when the
// transfer starts, so a slow upload that started in time completes.
const TRANSFER_TOKEN_SECONDS = 30 * 60;

const LFS_TYPE = "application/vnd.git-lfs+json";
const TRANSFER_HEADER =
  /(?:^|,\s*)RemoteAuth (\d{1,12})\.(\d{1,12})\.([0-9a-f]{64})(?=,|$)/;
const OID = /^[0-9a-f]{64}$/;

export interface LfsRoute {
  readonly owner: string;
  readonly name: string;
  readonly endpoint: "batch" | "object" | "verify" | "locks";
  readonly oid?: string;
}

export function matchLfsRoute(pathname: string): LfsRoute | null {
  const match =
    /^\/([^/]+)\/([^/]+?)(?:\.git)?\/info\/lfs\/(objects\/batch|objects\/([0-9a-f]{64})|verify|locks(?:\/.*)?)$/.exec(
      pathname,
    );
  if (match === null) return null;
  const owner = match[1] as string;
  const name = match[2] as string;
  const rest = match[3] as string;
  if (rest === "objects/batch") return { owner, name, endpoint: "batch" };
  if (rest === "verify") return { owner, name, endpoint: "verify" };
  if (rest.startsWith("locks")) return { owner, name, endpoint: "locks" };
  return { owner, name, endpoint: "object", oid: match[4] as string };
}

export function objectKey(repo: RepoRecord, oid: string): string {
  return `${repoPrefix(repo)}${oid.slice(0, 2)}/${oid}`;
}

export function repoPrefix(repo: RepoRecord): string {
  return `repos/${repo.artifactsName}/${repo.generation}/`;
}

// ---- transfer tokens -------------------------------------------------------

type Operation = "download" | "upload" | "verify";

// One imported key per pepper for the isolate's life: a batch signs up to
// 200 tokens.
const transferKeys = new Map<string, Promise<CryptoKey>>();

function transferKey(pepper: string): Promise<CryptoKey> {
  let key = transferKeys.get(pepper);
  if (key === undefined) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(`lfs-transfer:${pepper}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    transferKeys.set(pepper, key);
  }
  return key;
}

function claims(
  operation: Operation,
  repo: RepoRecord,
  oid: string,
  size: number,
  expires: number,
): Uint8Array {
  return new TextEncoder().encode(
    [
      operation,
      repo.owner,
      repo.name,
      repo.generation,
      oid,
      size,
      expires,
    ].join("\n"),
  );
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function transferToken(
  pepper: string,
  operation: Operation,
  repo: RepoRecord,
  oid: string,
  size: number,
  expires: number,
): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await transferKey(pepper),
    claims(operation, repo, oid, size, expires),
  );
  return `${size}.${expires}.${hex(mac)}`;
}

// The object size the token was issued for, if the request carries a
// live token for this operation on this object.
async function checkTransfer(
  request: Request,
  pepper: string,
  operation: Operation,
  repo: RepoRecord,
  oid: string,
): Promise<number> {
  const match = TRANSFER_HEADER.exec(
    request.headers.get("authorization") ?? "",
  );
  if (match === null)
    throw new HttpError("unauthorized", "a transfer token is required");
  const size = Number(match[1]);
  const expires = Number(match[2]);
  if (expires < Math.floor(Date.now() / 1000))
    throw new HttpError("unauthorized", "the transfer token has expired");
  const mac = new Uint8Array(
    (match[3] as string).match(/../g)!.map((pair) => parseInt(pair, 16)),
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    await transferKey(pepper),
    mac,
    claims(operation, repo, oid, size, expires),
  );
  if (!valid)
    throw new HttpError("unauthorized", "the transfer token is not valid");
  return size;
}

// ---- handlers --------------------------------------------------------------

interface LfsDeps extends ProxyDeps {
  readonly logger: RequestLogger;
}

function storageFull(deps: LfsDeps): Response {
  return lfsJson(
    {
      message: `this repository's Git LFS storage is full (at most ${MAX_LFS_REPO_BYTES} bytes)`,
      request_id: deps.logger.requestId,
    },
    507,
  );
}

// Errors in the shape git-lfs shows: { message, request_id }.
function lfsJson(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": LFS_TYPE,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

export async function handleLfs(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  try {
    return await dispatch(request, route, deps);
  } catch (error) {
    if (!isHttpError(error) || error.status >= 500) throw error;
    return lfsJson(
      { message: error.message, request_id: deps.logger.requestId },
      error.status,
      error.headers,
    );
  }
}

async function dispatch(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  switch (route.endpoint) {
    case "batch":
      if (request.method !== "POST")
        throw new HttpError("bad_request", "the batch API is POST only");
      return batch(request, route, deps);
    case "object":
      if (request.method === "GET" || request.method === "HEAD")
        return download(request, route, deps);
      if (request.method === "PUT") return upload(request, route, deps);
      throw new HttpError("bad_request", "objects take GET or PUT");
    case "verify":
      if (request.method !== "POST")
        throw new HttpError("bad_request", "verify is POST only");
      return verify(request, route, deps);
    case "locks":
      // git-lfs reports that the remote has no locking and goes on.
      throw new HttpError("not_found", "file locking is not supported");
  }
}

interface BatchObject {
  readonly oid: string;
  readonly size: number;
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBody(
    request,
    limit,
    () => new HttpError("payload_too_large", "request body too large"),
  );
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError("unprocessable", "the body is not JSON");
  }
}

function parseBatch(body: unknown): {
  operation: "download" | "upload";
  objects: BatchObject[];
} {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  const { operation, objects, transfers, hash_algo } = body as Record<
    string,
    unknown
  >;
  if (operation !== "download" && operation !== "upload")
    throw new HttpError(
      "unprocessable",
      "operation must be download or upload",
    );
  if (
    transfers !== undefined &&
    !(Array.isArray(transfers) && transfers.includes("basic"))
  )
    throw new HttpError("unprocessable", "only the basic transfer is served");
  if (hash_algo !== undefined && hash_algo !== "sha256")
    throw new HttpError("unprocessable", "only sha256 objects are served");
  if (!Array.isArray(objects) || objects.length === 0)
    throw new HttpError("unprocessable", "objects must be a non-empty list");
  if (objects.length > MAX_BATCH_OBJECTS)
    throw new HttpError(
      "unprocessable",
      `at most ${MAX_BATCH_OBJECTS} objects per batch`,
    );
  const parsed = objects.map((object): BatchObject => {
    const { oid, size } = (object ?? {}) as Record<string, unknown>;
    if (typeof oid !== "string" || !OID.test(oid))
      throw new HttpError("unprocessable", "each oid must be 64 hex digits");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      throw new HttpError(
        "unprocessable",
        "each size must be a non-negative integer",
      );
    return { oid, size };
  });
  return { operation, objects: parsed };
}

async function batch(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  const { operation, objects } = parseBatch(
    await readJson(request, MAX_BATCH_BODY_BYTES),
  );
  const { repo } = await authorizeRepo(
    request,
    route.owner,
    route.name,
    operation === "download" ? "read" : "write",
    deps,
  );
  const base = `${new URL(request.url).origin}/${repo.owner}/${repo.name}.git/info/lfs`;
  const expires = Math.floor(Date.now() / 1000) + TRANSFER_TOKEN_SECONDS;
  const action = async (op: Operation, oid: string, size: number) => ({
    href: op === "verify" ? `${base}/verify` : `${base}/objects/${oid}`,
    header: {
      Authorization: `RemoteAuth ${await transferToken(deps.env.PAT_PEPPER, op, repo, oid, size, expires)}`,
    },
    expires_in: TRANSFER_TOKEN_SECONDS,
  });
  const answered = await Promise.all(
    objects.map(async ({ oid, size }) => {
      const stored = await deps.env.LFS.head(objectKey(repo, oid));
      if (operation === "download") {
        if (stored === null)
          return {
            oid,
            size,
            error: { code: 404, message: "object does not exist" },
          };
        return {
          oid,
          size: stored.size,
          authenticated: true,
          actions: { download: await action("download", oid, stored.size) },
        };
      }
      // Already stored: nothing to send.
      if (stored !== null && stored.size === size) return { oid, size };
      if (size > MAX_LFS_OBJECT_BYTES)
        return {
          oid,
          size,
          error: {
            code: 422,
            message: `objects larger than ${MAX_LFS_OBJECT_BYTES} bytes are refused`,
          },
        };
      return {
        oid,
        size,
        authenticated: true,
        actions: {
          upload: await action("upload", oid, size),
          verify: await action("verify", oid, size),
        },
      };
    }),
  );
  if (operation === "upload") {
    // Refused whole when the objects to send would not fit; each upload is
    // counted, and checked again, as it lands.
    const sending = answered
      .filter((object) => "actions" in object)
      .reduce((sum, object) => sum + object.size, 0);
    if (
      sending > 0 &&
      (await deps.env.REPO_OBJECT.getByName(repo.artifactsName).storageUsed(
        "lfs",
        repo.generation,
      )) +
        sending >
        MAX_LFS_REPO_BYTES
    ) {
      deps.logger.info("lfs.storage_full", { bytes: sending });
      return storageFull(deps);
    }
  }
  deps.logger.info("lfs.batch", { operation, objects: objects.length });
  return lfsJson({ transfer: "basic", objects: answered, hash_algo: "sha256" });
}

// Who may make a transfer: the holder of the action's transfer token, or
// a caller with the repository's own credentials and the role the batch
// would need (git-lfs sends `http.extraHeader` credentials to transfers
// too, in place of the action's header). With a token, `size` is the
// size it was issued for; with credentials it is not known.
async function authorizeTransfer(
  request: Request,
  route: LfsRoute,
  operation: Operation,
  oid: string,
  deps: LfsDeps,
): Promise<{ repo: RepoRecord; size: number | null }> {
  // git-lfs may send the action's header and an http.extraHeader one
  // together; the runtime joins them with ", ".
  const header = request.headers.get("authorization") ?? "";
  if (!TRANSFER_HEADER.test(header)) {
    const { repo } = await authorizeRepo(
      request,
      route.owner,
      route.name,
      operation === "download" ? "read" : "write",
      deps,
    );
    return { repo, size: null };
  }
  // The repository must still be the one the token was issued for (the
  // generation is in the token's claims).
  const repo = await deps.catalog.getRepo(route.owner, route.name);
  try {
    if (repo === null || repo.state !== "active")
      throw new HttpError("not_found", "repository not found");
    // A token issued before the repository was archived uploads nothing.
    if (operation === "upload" && repo.archived !== undefined)
      throw archivedError();
    return {
      repo,
      size: await checkTransfer(
        request,
        deps.env.PAT_PEPPER,
        operation,
        repo,
        oid,
      ),
    };
  } catch (error) {
    // A stale token beside valid credentials: the credentials decide.
    const credential = header
      .split(/,\s*(?=(?:Basic|Bearer|RemoteAuth) )/)
      .find((part) => /^(?:Basic|Bearer) /.test(part));
    if (!isHttpError(error) || credential === undefined) throw error;
    const { repo: allowed } = await authorizeRepo(
      new Request(request.url, { headers: { authorization: credential } }),
      route.owner,
      route.name,
      operation === "download" ? "read" : "write",
      deps,
    );
    return { repo: allowed, size: null };
  }
}

async function download(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  const oid = route.oid as string;
  const { repo } = await authorizeTransfer(
    request,
    route,
    "download",
    oid,
    deps,
  );
  const key = objectKey(repo, oid);
  const object =
    request.method === "HEAD"
      ? await deps.env.LFS.head(key)
      : await deps.env.LFS.get(key);
  if (object === null)
    throw new HttpError("not_found", "object does not exist");
  return new Response(
    request.method === "HEAD" ? null : (object as R2ObjectBody).body,
    {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        // Bytes for git-lfs; a browser that renders them anyway gets a
        // sandbox.
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, max-age=0",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

async function upload(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  const oid = route.oid as string;
  const allowed = await authorizeTransfer(request, route, "upload", oid, deps);
  const length = Number(request.headers.get("content-length") ?? "NaN");
  const size = allowed.size ?? length;
  const repo = allowed.repo;
  if (!Number.isSafeInteger(size) || size < 0)
    throw new HttpError("bad_request", "a Content-Length is required");
  if (size > MAX_LFS_OBJECT_BYTES)
    throw new HttpError(
      "payload_too_large",
      `objects larger than ${MAX_LFS_OBJECT_BYTES} bytes are refused`,
    );
  if (length !== size)
    throw new HttpError(
      "bad_request",
      `the body must be exactly ${size} bytes, with a matching Content-Length`,
    );
  // The object's bytes count against the repository's storage before
  // they are written, unless the object is stored already (the write
  // then replaces it with the same content).
  const object = deps.env.REPO_OBJECT.getByName(repo.artifactsName);
  const key = objectKey(repo, oid);
  const counted = (await deps.env.LFS.head(key)) === null;
  if (
    counted &&
    !(await object.reserveStorage(
      "lfs",
      repo.generation,
      size,
      MAX_LFS_REPO_BYTES,
    ))
  ) {
    await request.body?.cancel();
    deps.logger.info("lfs.storage_full", { bytes: size });
    return storageFull(deps);
  }
  // The stream ends in an error if the body is longer or shorter than the
  // token's size; R2 refuses a body whose SHA-256 is not the oid.
  const body = (request.body ?? new Uint8Array(0)) as
    ReadableStream | Uint8Array;
  const sized =
    body instanceof ReadableStream
      ? body.pipeThrough(new FixedLengthStream(size))
      : body;
  try {
    await deps.env.LFS.put(key, sized, {
      sha256: oid,
      httpMetadata: { contentType: "application/octet-stream" },
    });
  } catch (error) {
    if (counted)
      await object
        .releaseStorage("lfs", repo.generation, size)
        .catch(() => undefined);
    // Only a body that is not the object is the client's fault (R2's
    // BadDigest, 10037, or a body of the wrong length); anything else is
    // a 5xx git-lfs retries.
    const reason = error instanceof Error ? error.message : String(error);
    if (!/\(10037\)|checksum|FixedLengthStream|length/i.test(reason))
      throw error;
    deps.logger.warn("lfs.upload_refused", { reason });
    throw new HttpError(
      "unprocessable",
      "the object's content does not match its oid and size",
    );
  }
  deps.logger.info("lfs.uploaded", { size });
  return new Response(null, { status: 200 });
}

async function verify(
  request: Request,
  route: LfsRoute,
  deps: LfsDeps,
): Promise<Response> {
  const body = await readJson(request, 4096);
  const { oid, size } = (body ?? {}) as Record<string, unknown>;
  if (typeof oid !== "string" || !OID.test(oid) || typeof size !== "number")
    throw new HttpError("unprocessable", "verify takes { oid, size }");
  const { repo, size: allowed } = await authorizeTransfer(
    request,
    route,
    "verify",
    oid,
    deps,
  );
  if (allowed !== null && allowed !== size)
    throw new HttpError("unprocessable", "the size does not match the upload");
  const stored = await deps.env.LFS.head(objectKey(repo, oid));
  if (stored === null)
    throw new HttpError("not_found", "object does not exist");
  if (stored.size !== size)
    throw new HttpError("unprocessable", "the stored size does not match");
  return lfsJson({ message: "verified" });
}

// Removes a deleted repository's objects, as far as one invocation gets;
// anything left is unreachable, since keys carry the generation.
export async function purgeLfs(
  bucket: R2Bucket,
  repo: RepoRecord,
  maxPages = 10,
): Promise<number> {
  let removed = 0;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const listed = await bucket.list({
      prefix: repoPrefix(repo),
      limit: 1000,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length > 0) await bucket.delete(keys);
    removed += keys.length;
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return removed;
}
