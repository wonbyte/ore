// The container registry (docs/how-it-works.md, "Container images"): the
// OCI Distribution API at /v2/, which `docker push` and `docker pull` (and
// podman, buildx, crane, oras) speak. An image is named after the
// repository it belongs to, <owner>/<repo>, or a path below it,
// <owner>/<repo>/<image>, and takes that repository's access: anyone who
// can read it pulls, its writers push, as with git.
//
// Blobs (layers and configs) are kept in the LFS bucket under the
// repository, by digest, and shared by its images. An upload arrives in
// any number of PATCH requests of any size: its bytes are cut into
// uniform parts of an R2 multipart upload, with the remainder short of a
// part kept aside until more come; when it ends, the whole is written to
// its digest's key, and R2 refuses it unless its SHA-256 is that digest.
// Manifests are kept per image, by digest, with the image's tags in the
// catalog.
//
// GET    /v2/                                  whether the credentials work
// GET    /v2/<name>/tags/list                  the image's tags
// GET    /v2/<name>/manifests/<tag|digest>     (and HEAD)
// PUT    /v2/<name>/manifests/<tag|digest>
// DELETE /v2/<name>/manifests/<tag|digest>
// GET    /v2/<name>/blobs/<digest>             (and HEAD)
// POST   /v2/<name>/blobs/uploads/             start (?digest= in one go,
//                                              ?mount= for a blob it has)
// GET    /v2/<name>/blobs/uploads/<id>         progress
// PATCH  /v2/<name>/blobs/uploads/<id>         more bytes
// PUT    /v2/<name>/blobs/uploads/<id>?digest= the end
// DELETE /v2/<name>/blobs/uploads/<id>         cancel

import { authenticate } from "../auth/principal";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_IMAGE_MANIFESTS,
  MAX_IMAGE_TAGS,
  MAX_OPEN_UPLOADS,
  MAX_OCI_MANIFEST_BYTES,
  type OciImageRecord,
  type OciUploadRecord,
  type RepoRecord,
} from "../catalog/model";
import { isHttpError } from "../errors";
import { repoPrefix } from "../git/lfs";
import { authorizeRepo, type ProxyDeps } from "../git/proxy";
import type { Role } from "../git/policy";
import { readBody } from "../http";

// One path component of a name, as the distribution spec has it.
const COMPONENT = "[a-z0-9]+(?:(?:\\.|_|__|-+)[a-z0-9]+)*";
const ROUTE = new RegExp(
  `^/v2/(${COMPONENT}(?:/${COMPONENT})+)/(tags/list|manifests/([^/]+)|blobs/uploads/?|blobs/uploads/([0-9a-f-]{36})|blobs/([^/]+))$`,
);
// The shape of a registry endpoint, whatever the name: a path that has it
// with a name that is not one is refused as such; any other /v2/ path is
// not the registry's.
const ENDPOINT =
  /^\/v2\/.+\/(?:tags\/list|manifests\/[^/]+|blobs\/uploads\/?|blobs\/uploads\/[^/]+|blobs\/[^/]+)$/;
// The Distribution spec's bound on a whole name, and ore's on the path
// below the repository.
const MAX_NAME = 255;
const MAX_IMAGE_PATH = 128;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// Every part of an upload but its last is this size (R2 takes 5 MiB at
// least, and the same size for all but the last).
export const OCI_PART_BYTES = 8 * 1024 * 1024;
// R2 writes one object of at most 5 GiB in one put, which the end of an
// upload is.
const MAX_BLOB_BYTES = 5 * 1024 * 1024 * 1024 - 1024 * 1024;
// The bytes of blobs and manifests one repository may keep. They stay
// until the repository is deleted (deleting a manifest keeps its blobs,
// which other images may share), so without a bound one writer could fill
// the operator's bucket 5 GiB at a time. 100 GiB holds dozens of large
// images with all their layers; past it, uploads are refused with the
// Distribution spec's DENIED (403).
export const MAX_OCI_REPO_BYTES = 100 * 1024 * 1024 * 1024;
// An upload not finished within a day is forgotten.
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

const IMAGE_MANIFESTS = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
const INDEX_MANIFESTS = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

export type OciRoute =
  | { readonly endpoint: "base" }
  | { readonly endpoint: "invalid" }
  | {
      readonly endpoint: "tags" | "uploads";
      readonly owner: string;
      readonly repo: string;
      readonly image: string;
    }
  | {
      readonly endpoint: "manifest" | "blob" | "upload";
      readonly owner: string;
      readonly repo: string;
      readonly image: string;
      readonly reference: string;
    };

export function matchOciRoute(pathname: string): OciRoute | null {
  if (pathname === "/v2" || pathname === "/v2/") return { endpoint: "base" };
  if (!pathname.startsWith("/v2/")) return null;
  const match = ROUTE.exec(pathname);
  if (match === null)
    return ENDPOINT.test(pathname) ? { endpoint: "invalid" } : null;
  const parts = (match[1] as string).split("/");
  if (
    (match[1] as string).length > MAX_NAME ||
    parts.slice(2).join("/").length > MAX_IMAGE_PATH
  )
    return { endpoint: "invalid" };
  const named = {
    owner: parts[0] as string,
    repo: parts[1] as string,
    image: parts.slice(2).join("/"),
  };
  const rest = match[2] as string;
  if (rest === "tags/list") return { endpoint: "tags", ...named };
  if (match[3] !== undefined)
    return { endpoint: "manifest", ...named, reference: match[3] };
  if (match[4] !== undefined)
    return { endpoint: "upload", ...named, reference: match[4] };
  if (match[5] !== undefined)
    return { endpoint: "blob", ...named, reference: match[5] };
  return { endpoint: "uploads", ...named };
}

export interface OciDeps extends ProxyDeps {
  readonly catalog: Catalog;
}

class OciError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const BASE_HEADERS = {
  "docker-distribution-api-version": "registry/2.0",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

function errorResponse(error: OciError): Response {
  return new Response(
    JSON.stringify({ errors: [{ code: error.code, message: error.message }] }),
    {
      status: error.status,
      headers: {
        ...BASE_HEADERS,
        "content-type": "application/json",
        ...error.headers,
      },
    },
  );
}

function answer(
  status: number,
  headers: Record<string, string> = {},
  body: BodyInit | null = null,
): Response {
  return new Response(body, {
    status,
    headers: {
      ...BASE_HEADERS,
      ...(body === null ? { "content-length": "0" } : {}),
      ...headers,
    },
  });
}

export async function handleOci(
  request: Request,
  route: OciRoute,
  deps: OciDeps,
): Promise<Response> {
  try {
    return await dispatch(request, route, deps);
  } catch (error) {
    if (error instanceof OciError) return errorResponse(error);
    if (isHttpError(error) && error.status < 500) {
      const code =
        error.status === 401
          ? "UNAUTHORIZED"
          : error.status === 403
            ? "DENIED"
            : error.status === 404
              ? "NAME_UNKNOWN"
              : error.status === 429
                ? "TOOMANYREQUESTS"
                : error.status === 409
                  ? "DENIED"
                  : "UNSUPPORTED";
      return errorResponse(
        new OciError(error.status, code, error.message, error.headers),
      );
    }
    throw error;
  }
}

function nameOf(route: { owner: string; repo: string; image: string }) {
  return `${route.owner}/${route.repo}${route.image === "" ? "" : `/${route.image}`}`;
}

async function dispatch(
  request: Request,
  route: OciRoute,
  deps: OciDeps,
): Promise<Response> {
  const method = request.method;
  if (route.endpoint === "base") {
    if (method !== "GET" && method !== "HEAD")
      throw new OciError(405, "UNSUPPORTED", "GET only");
    // `docker login` asks here: answered only for working credentials.
    const principal = await authenticate(
      request,
      deps.catalog,
      deps.env.PAT_PEPPER,
    );
    if (principal === null)
      throw new OciError(401, "UNAUTHORIZED", "authentication required", {
        "www-authenticate": 'Basic realm="ore"',
      });
    return answer(200, { "content-type": "application/json" }, "{}");
  }
  if (route.endpoint === "invalid")
    throw new OciError(
      404,
      "NAME_INVALID",
      `not an image name: images are named <owner>/<repository>[/<path>], in lowercase, at most ${MAX_NAME} characters (the path at most ${MAX_IMAGE_PATH})`,
    );
  const read = method === "GET" || method === "HEAD";
  const access = (required: Role) =>
    authorizeRepo(request, route.owner, route.repo, required, deps);
  switch (route.endpoint) {
    case "tags": {
      if (!read) throw new OciError(405, "UNSUPPORTED", "GET only");
      const { repo } = await access("read");
      return tagsList(request, repo, route, deps);
    }
    case "manifest": {
      if (read) {
        const { repo } = await access("read");
        return getManifest(request, repo, route, deps);
      }
      if (method !== "PUT" && method !== "DELETE")
        throw new OciError(405, "UNSUPPORTED", "GET, PUT or DELETE");
      const { repo, principal } = await access("write");
      return method === "PUT"
        ? putManifest(request, repo, route, principal!.user.login, deps)
        : deleteManifest(repo, route, deps);
    }
    case "blob": {
      if (!read)
        throw new OciError(
          405,
          "UNSUPPORTED",
          "blobs are shared by images and are not deleted one by one",
        );
      const { repo } = await access("read");
      return getBlob(request, repo, route.reference, deps);
    }
    case "uploads": {
      if (method !== "POST")
        throw new OciError(405, "UNSUPPORTED", "POST only");
      const { repo, principal } = await access("write");
      return startUpload(request, repo, route, principal!.user.login, deps);
    }
    case "upload": {
      const { repo } = await access(read ? "read" : "write");
      return continueUpload(request, repo, route, deps);
    }
  }
}

// ---- stored bytes -------------------------------------------------------------

function storageFull(): OciError {
  return new OciError(
    403,
    "DENIED",
    `this repository's registry storage is full (at most ${MAX_OCI_REPO_BYTES} bytes)`,
  );
}

function storageObject(repo: RepoRecord, deps: OciDeps) {
  return deps.env.REPO_OBJECT.getByName(repo.artifactsName);
}

// Counts `bytes` against the repository's registry storage, or refuses.
async function reserve(
  repo: RepoRecord,
  bytes: number,
  deps: OciDeps,
): Promise<void> {
  if (
    !(await storageObject(repo, deps).reserveStorage(
      "oci",
      repo.generation,
      bytes,
      MAX_OCI_REPO_BYTES,
    ))
  )
    throw storageFull();
}

async function unreserve(
  repo: RepoRecord,
  bytes: number,
  deps: OciDeps,
): Promise<void> {
  await storageObject(repo, deps)
    .releaseStorage("oci", repo.generation, bytes)
    .catch(() => undefined);
}

// ---- keys -------------------------------------------------------------------

function blobKey(repo: RepoRecord, digest: string): string {
  return `${repoPrefix(repo)}oci/blobs/${digest.slice("sha256:".length)}`;
}

function manifestKey(repo: RepoRecord, image: string, digest: string): string {
  // "_" is no image's name ("" is the repository's own).
  const folder = image === "" ? "_" : encodeURIComponent(image);
  return `${repoPrefix(repo)}oci/manifests/${folder}/${digest.slice("sha256:".length)}`;
}

function uploadPrefix(repo: RepoRecord, id: string): string {
  return `${repoPrefix(repo)}oci/uploads/${id}/`;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// ---- blobs -------------------------------------------------------------------

async function getBlob(
  request: Request,
  repo: RepoRecord,
  digest: string,
  deps: OciDeps,
): Promise<Response> {
  if (!DIGEST.test(digest))
    throw new OciError(400, "DIGEST_INVALID", "only sha256 digests are kept");
  const key = blobKey(repo, digest);
  const object =
    request.method === "HEAD"
      ? await deps.env.LFS.head(key)
      : await deps.env.LFS.get(key);
  if (object === null)
    throw new OciError(404, "BLOB_UNKNOWN", "no such blob in this repository");
  return new Response(
    request.method === "HEAD" ? null : (object as R2ObjectBody).body,
    {
      headers: {
        ...BASE_HEADERS,
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        "docker-content-digest": digest,
        etag: `"${digest}"`,
        // Bytes for a container client; a browser that renders them
        // anyway gets a sandbox.
        "content-security-policy": "default-src 'none'; sandbox",
      },
    },
  );
}

function uploadHeaders(
  route: { owner: string; repo: string; image: string },
  upload: OciUploadRecord,
): Record<string, string> {
  return {
    location: `/v2/${nameOf(route)}/blobs/uploads/${upload.id}`,
    range: `0-${Math.max(upload.offset - 1, 0)}`,
    "docker-upload-uuid": upload.id,
  };
}

function expired(createdAt: string, now = Date.now()): boolean {
  return now - Date.parse(createdAt) > UPLOAD_TTL_MS;
}

// Drops the repository's abandoned uploads (older than a day), their
// records and their bytes, and lists a new one. Bounded: a repository has
// at most MAX_OPEN_UPLOADS unfinished uploads.
async function openUpload(
  repo: RepoRecord,
  upload: OciUploadRecord,
  deps: OciDeps,
): Promise<void> {
  const open = await deps.catalog.getOpenUploads(repo);
  const stale = open.filter((entry) => expired(entry.createdAt));
  for (const entry of stale) {
    const found = await deps.catalog.getUpload(repo, entry.id);
    if (found !== null) await discard(repo, found.value, deps);
    await deps.catalog.deleteUpload(repo, entry.id);
  }
  let full = false;
  await deps.catalog.changeOpenUploads(repo, (list) => {
    const live = list.filter((entry) => !expired(entry.createdAt));
    full = live.length >= MAX_OPEN_UPLOADS;
    return full
      ? live
      : [...live, { id: upload.id, createdAt: upload.createdAt }];
  });
  if (full)
    throw new OciError(
      429,
      "TOOMANYREQUESTS",
      `a repository has at most ${MAX_OPEN_UPLOADS} unfinished uploads: finish or cancel some`,
    );
  await deps.catalog.putUpload(repo, upload, null);
}

async function startUpload(
  request: Request,
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string },
  by: string,
  deps: OciDeps,
): Promise<Response> {
  const search = new URL(request.url).searchParams;
  // A blob the repository already has needs no upload: images of one
  // repository share their blobs.
  const mount = search.get("mount");
  if (mount !== null && DIGEST.test(mount)) {
    const found = await deps.env.LFS.head(blobKey(repo, mount));
    if (found !== null)
      return answer(201, {
        location: `/v2/${nameOf(route)}/blobs/${mount}`,
        "docker-content-digest": mount,
      });
  }
  const upload: OciUploadRecord = {
    id: crypto.randomUUID(),
    image: route.image,
    by,
    createdAt: new Date().toISOString(),
    offset: 0,
    carry: 0,
  };
  const digest = search.get("digest");
  // The whole blob in this one request: nothing is kept if it fails.
  if (digest !== null) {
    let appended: OciUploadRecord;
    try {
      appended = await append(repo, upload, request.body, deps);
    } catch (error) {
      await discard(repo, upload, deps, true);
      throw error;
    }
    return finish(repo, route, appended, digest, null, deps);
  }
  await openUpload(repo, upload, deps);
  return answer(202, uploadHeaders(route, upload));
}

async function loadUpload(
  repo: RepoRecord,
  route: { image: string; reference: string },
  deps: OciDeps,
) {
  const found = await deps.catalog.getUpload(repo, route.reference);
  if (found === null || found.value.image !== route.image)
    throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "no such upload");
  if (expired(found.value.createdAt)) {
    await discard(repo, found.value, deps);
    await deps.catalog.deleteUpload(repo, found.value.id);
    throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "the upload expired");
  }
  return found;
}

// How long a request may hold an upload: past this, another may take it
// (the first must have failed without letting go).
const CLAIM_MS = 10 * 60 * 1000;

// Takes the upload for this request, so no other takes bytes into it
// meanwhile. Answers the claimed record's version.
async function claim(
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string },
  upload: OciUploadRecord,
  version: number,
  deps: OciDeps,
): Promise<number> {
  if (
    upload.claimedAt !== undefined &&
    Date.now() - Date.parse(upload.claimedAt) < CLAIM_MS
  )
    throw busy(route, upload);
  try {
    return await deps.catalog.putUpload(
      repo,
      { ...upload, claimedAt: new Date().toISOString() },
      version,
    );
  } catch (error) {
    if (isHttpError(error) && error.status === 409) throw busy(route, upload);
    throw error;
  }
}

function busy(
  route: { owner: string; repo: string; image: string },
  upload: OciUploadRecord,
): OciError {
  return new OciError(
    409,
    "BLOB_UPLOAD_INVALID",
    "another request is sending to this upload: chunks go one at a time",
    uploadHeaders(route, upload),
  );
}

// Lets go of a claim after a failure, leaving the upload as it was saved.
async function release(
  repo: RepoRecord,
  upload: OciUploadRecord,
  version: number,
  deps: OciDeps,
): Promise<void> {
  try {
    await deps.catalog.putUpload(repo, upload, version);
  } catch {
    // The claim lapses by itself.
  }
}

async function continueUpload(
  request: Request,
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string; reference: string },
  deps: OciDeps,
): Promise<Response> {
  const found = await loadUpload(repo, route, deps);
  const upload = found.value;
  switch (request.method) {
    case "GET":
    case "HEAD":
      return answer(204, uploadHeaders(route, upload));
    case "DELETE":
      await claim(repo, route, upload, found.version, deps);
      await discard(repo, upload, deps);
      await deps.catalog.deleteUpload(repo, upload.id);
      return answer(204);
    case "PATCH": {
      // A chunk says where it starts; it must be where the upload is.
      const range = request.headers.get("content-range");
      if (range !== null) {
        const start = /^(?:bytes )?(\d+)-\d+$/.exec(range.trim())?.[1];
        if (start === undefined || Number(start) !== upload.offset)
          throw new OciError(
            416,
            "BLOB_UPLOAD_INVALID",
            "the chunk does not start where the upload is",
            uploadHeaders(route, upload),
          );
      }
      const version = await claim(repo, route, upload, found.version, deps);
      let next: OciUploadRecord;
      try {
        next = await append(repo, upload, request.body, deps);
        await deps.catalog.putUpload(repo, next, version);
      } catch (error) {
        await release(repo, upload, version, deps);
        throw error;
      }
      // The saved state no longer names the carry it replaced.
      if (upload.carryKey !== undefined && upload.carryKey !== next.carryKey)
        await deps.env.LFS.delete(upload.carryKey);
      return answer(202, uploadHeaders(route, next));
    }
    case "PUT": {
      const digest = new URL(request.url).searchParams.get("digest");
      if (digest === null)
        throw new OciError(400, "DIGEST_INVALID", "the digest is required");
      const version = await claim(repo, route, upload, found.version, deps);
      let next: OciUploadRecord;
      try {
        next = await append(repo, upload, request.body, deps);
      } catch (error) {
        await release(repo, upload, version, deps);
        throw error;
      }
      if (upload.carryKey !== undefined && upload.carryKey !== next.carryKey)
        await deps.env.LFS.delete(upload.carryKey);
      return finish(repo, route, next, digest, version, deps);
    }
    default:
      throw new OciError(405, "UNSUPPORTED", "GET, PATCH, PUT or DELETE");
  }
}

// Takes in a request's bytes: whole parts go to the multipart upload, and
// what is short of a part (with what was kept aside before) is kept aside
// under a new key. On failure, what this request wrote of its own is
// removed; parts it sent are numbered after the saved ones, and a retry
// sends the same parts again.
async function append(
  repo: RepoRecord,
  upload: OciUploadRecord,
  body: ReadableStream<Uint8Array> | null,
  deps: OciDeps,
): Promise<OciUploadRecord> {
  if (body === null) return upload;
  if (upload.assembled === true)
    throw new OciError(400, "BLOB_UPLOAD_INVALID", "the upload has ended");
  const bucket = deps.env.LFS;
  const prefix = uploadPrefix(repo, upload.id);
  let buffer = new Uint8Array(OCI_PART_BYTES);
  let fill = 0;
  if (upload.carry > 0) {
    const kept =
      upload.carryKey === undefined ? null : await bucket.get(upload.carryKey);
    if (kept === null || kept.size !== upload.carry)
      throw new OciError(
        404,
        "BLOB_UPLOAD_UNKNOWN",
        "the upload's bytes are gone",
      );
    buffer.set(new Uint8Array(await kept.arrayBuffer()));
    fill = upload.carry;
  }
  const key = upload.multipart?.key ?? `${prefix}blob`;
  const parts = [...(upload.multipart?.parts ?? [])];
  let multipart =
    upload.multipart === undefined
      ? null
      : bucket.resumeMultipartUpload(key, upload.multipart.uploadId);
  let received = 0;
  // A blob that could not fit in what the repository has left is cut off
  // early; it is counted when it is written (finish).
  const used = await storageObject(repo, deps).storageUsed(
    "oci",
    repo.generation,
  );
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    const total = upload.offset + received;
    if (total > MAX_BLOB_BYTES || used + total > MAX_OCI_REPO_BYTES) {
      if (multipart !== null && upload.multipart === undefined)
        await multipart.abort().catch(() => undefined);
      await reader.cancel().catch(() => undefined);
      throw total > MAX_BLOB_BYTES
        ? new OciError(413, "SIZE_INVALID", "the blob is too large")
        : storageFull();
    }
    let at = 0;
    while (at < value.byteLength) {
      const take = Math.min(OCI_PART_BYTES - fill, value.byteLength - at);
      buffer.set(value.subarray(at, at + take), fill);
      fill += take;
      at += take;
      if (fill === OCI_PART_BYTES) {
        multipart ??= await bucket.createMultipartUpload(key);
        const part = await multipart.uploadPart(parts.length + 1, buffer);
        parts.push({ partNumber: part.partNumber, etag: part.etag });
        buffer = new Uint8Array(OCI_PART_BYTES);
        fill = 0;
      }
    }
  }
  const carryKey =
    fill === 0
      ? undefined
      : fill === upload.carry && received === 0
        ? upload.carryKey
        : `${prefix}carry-${crypto.randomUUID()}`;
  if (fill > 0 && carryKey !== upload.carryKey)
    await bucket.put(carryKey!, buffer.subarray(0, fill));
  const { carryKey: _, multipart: __, claimedAt: ___, ...rest } = upload;
  return {
    ...rest,
    offset: upload.offset + received,
    carry: fill,
    ...(carryKey !== undefined ? { carryKey } : {}),
    ...(multipart !== null
      ? { multipart: { key, uploadId: multipart.uploadId, parts } }
      : {}),
  };
}

// Drops an upload's bytes: its multipart upload, its whole object and the
// carry its state names (with `all`, every carry under it, for one that
// was never saved).
async function discard(
  repo: RepoRecord,
  upload: OciUploadRecord,
  deps: OciDeps,
  all = false,
): Promise<void> {
  const bucket = deps.env.LFS;
  const prefix = uploadPrefix(repo, upload.id);
  if (upload.multipart !== undefined && upload.assembled !== true) {
    try {
      await bucket
        .resumeMultipartUpload(upload.multipart.key, upload.multipart.uploadId)
        .abort();
    } catch {
      // Completed already, or gone: the object below goes either way.
    }
  }
  const keys = [`${prefix}blob`];
  if (upload.carryKey !== undefined) keys.push(upload.carryKey);
  if (all) {
    const listed = await bucket.list({ prefix, limit: 1000 });
    keys.push(...listed.objects.map((object) => object.key));
  }
  await bucket.delete(keys);
}

// Ends an upload: the whole blob is written to its digest's key, hashed on
// the way, and R2 checks the SHA-256 too. A blob that does not match is
// dropped; a write that fails otherwise keeps the upload, so the client
// can send the PUT again.
async function finish(
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string },
  upload: OciUploadRecord,
  digest: string,
  version: number | null,
  deps: OciDeps,
): Promise<Response> {
  const bucket = deps.env.LFS;
  const end = async () => {
    await discard(repo, upload, deps, version === null);
    if (version !== null) await deps.catalog.deleteUpload(repo, upload.id);
  };
  // A saved upload is saved again as it stands, unclaimed, when this
  // request fails for any reason but a mismatch.
  let state = upload;
  const keep = async () => {
    if (version === null) await discard(repo, upload, deps, true);
    else await release(repo, state, version, deps);
  };
  if (!DIGEST.test(digest)) {
    await end();
    throw new OciError(400, "DIGEST_INVALID", "only sha256 digests are kept");
  }
  const sha256 = digest.slice("sha256:".length);
  const key = blobKey(repo, digest);
  const mismatch = async () => {
    await end();
    return new OciError(
      400,
      "DIGEST_INVALID",
      "the blob does not match its digest",
    );
  };
  // The blob's bytes count against the repository's storage before it is
  // written, unless it is stored already (images share blobs).
  let counted = 0;
  if ((await bucket.head(key)) === null) {
    try {
      await reserve(repo, upload.offset, deps);
    } catch (error) {
      await end();
      throw error;
    }
    counted = upload.offset;
  }
  try {
    if (upload.multipart === undefined) {
      const kept =
        upload.carryKey === undefined
          ? null
          : await bucket.get(upload.carryKey);
      const bytes =
        kept === null ? new ArrayBuffer(0) : await kept.arrayBuffer();
      if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== sha256)
        throw await mismatch();
      await bucket.put(key, bytes, { sha256 });
    } else {
      const { key: partsKey, uploadId } = upload.multipart;
      if (upload.assembled !== true) {
        const multipart = bucket.resumeMultipartUpload(partsKey, uploadId);
        const parts = [...upload.multipart.parts];
        if (upload.carry > 0) {
          const kept =
            upload.carryKey === undefined
              ? null
              : await bucket.get(upload.carryKey);
          if (kept === null)
            throw new OciError(
              404,
              "BLOB_UPLOAD_UNKNOWN",
              "the upload's bytes are gone",
            );
          const last = await multipart.uploadPart(
            parts.length + 1,
            await kept.arrayBuffer(),
          );
          parts.push({ partNumber: last.partNumber, etag: last.etag });
        }
        await multipart.complete(parts);
        state = { ...upload, assembled: true };
      }
      const whole = await bucket.get(partsKey);
      if (whole === null)
        throw new OciError(
          404,
          "BLOB_UPLOAD_UNKNOWN",
          "the upload's bytes are gone",
        );
      // Hashed as it is copied: a mismatch is told apart from a failed
      // write.
      const [forHash, forCopy] = whole.body.tee();
      const hasher = new crypto.DigestStream("SHA-256");
      const hashed = forHash.pipeTo(hasher).then(() => hasher.digest);
      const sized = new FixedLengthStream(whole.size);
      const copied = forCopy.pipeTo(sized.writable);
      const written = bucket.put(key, sized.readable, { sha256 });
      const actual = hex(await hashed);
      if (actual !== sha256) {
        await Promise.allSettled([written, copied]);
        await bucket.delete(key);
        throw await mismatch();
      }
      await Promise.all([written, copied]);
    }
  } catch (error) {
    if (counted > 0) await unreserve(repo, counted, deps);
    if (!(error instanceof OciError && error.code === "DIGEST_INVALID"))
      await keep();
    throw error;
  }
  await end();
  return answer(201, {
    location: `/v2/${nameOf(route)}/blobs/${digest}`,
    "docker-content-digest": digest,
  });
}

// ---- manifests ---------------------------------------------------------------

function resolveReference(
  record: OciImageRecord | null,
  reference: string,
): string | null {
  if (record === null) return null;
  const digest = DIGEST.test(reference) ? reference : record.tags[reference];
  return digest !== undefined && record.manifests[digest] !== undefined
    ? digest
    : null;
}

async function getManifest(
  request: Request,
  repo: RepoRecord,
  route: { image: string; reference: string },
  deps: OciDeps,
): Promise<Response> {
  const record = await deps.catalog.getImage(repo, route.image);
  const digest = resolveReference(record, route.reference);
  if (digest === null)
    throw new OciError(404, "MANIFEST_UNKNOWN", "no such manifest");
  const summary = record!.manifests[digest]!;
  const object =
    request.method === "HEAD"
      ? null
      : await deps.env.LFS.get(manifestKey(repo, route.image, digest));
  if (request.method !== "HEAD" && object === null)
    throw new OciError(404, "MANIFEST_UNKNOWN", "no such manifest");
  return new Response(object === null ? null : object.body, {
    headers: {
      ...BASE_HEADERS,
      "content-type": summary.mediaType,
      "content-length": String(summary.size),
      "docker-content-digest": digest,
      etag: `"${digest}"`,
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

async function readManifest(request: Request): Promise<Uint8Array> {
  return readBody(
    request,
    MAX_OCI_MANIFEST_BYTES,
    () => new OciError(413, "SIZE_INVALID", "the manifest is too large"),
  );
}

async function putManifest(
  request: Request,
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string; reference: string },
  by: string,
  deps: OciDeps,
): Promise<Response> {
  const reference = route.reference;
  const byDigest = DIGEST.test(reference);
  if (!byDigest && !TAG.test(reference))
    throw new OciError(400, "TAG_INVALID", "not a tag or a sha256 digest");
  const bytes = await readManifest(request);
  const digest = `sha256:${hex(await crypto.subtle.digest("SHA-256", bytes))}`;
  if (byDigest && digest !== reference)
    throw new OciError(
      400,
      "DIGEST_INVALID",
      "the manifest does not match its digest",
    );
  let parsed: {
    mediaType?: unknown;
    config?: { digest?: unknown };
    layers?: { digest?: unknown; urls?: unknown }[];
    manifests?: { digest?: unknown }[];
  };
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as typeof parsed;
  } catch {
    throw new OciError(400, "MANIFEST_INVALID", "the manifest is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null)
    throw new OciError(
      400,
      "MANIFEST_INVALID",
      "the manifest is not an object",
    );
  const declaredType = (request.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim();
  const mediaType =
    typeof parsed.mediaType === "string" ? parsed.mediaType : declaredType;
  const existing = await deps.catalog.getImage(repo, route.image);
  if (IMAGE_MANIFESTS.has(mediaType)) {
    // Everything it names must be here already, pushed first.
    const named = [
      parsed.config?.digest,
      // A layer kept elsewhere ("urls") is not ore's to have.
      ...(parsed.layers ?? [])
        .filter((layer) => layer.urls === undefined)
        .map((layer) => layer.digest),
    ];
    for (const blob of named) {
      if (typeof blob !== "string" || !DIGEST.test(blob))
        throw new OciError(
          400,
          "MANIFEST_INVALID",
          "a blob's digest is not sha256",
        );
      if ((await deps.env.LFS.head(blobKey(repo, blob))) === null)
        throw new OciError(
          400,
          "MANIFEST_BLOB_UNKNOWN",
          `${blob} has not been pushed`,
        );
    }
  } else if (INDEX_MANIFESTS.has(mediaType)) {
    for (const child of parsed.manifests ?? []) {
      if (
        typeof child.digest !== "string" ||
        existing?.manifests[child.digest] === undefined
      )
        throw new OciError(
          400,
          "MANIFEST_BLOB_UNKNOWN",
          `${String(child.digest)} has not been pushed to this image`,
        );
    }
  } else
    throw new OciError(
      400,
      "MANIFEST_INVALID",
      `unsupported media type ${mediaType || "(none)"}`,
    );
  // A new manifest's bytes count against the repository's storage too.
  if (existing?.manifests[digest] === undefined)
    await reserve(repo, bytes.byteLength, deps);
  await deps.env.LFS.put(manifestKey(repo, route.image, digest), bytes, {
    httpMetadata: { contentType: mediaType },
  });
  const now = new Date().toISOString();
  await deps.catalog.updateImage(repo, route.image, (current) => {
    const manifests = { ...current?.manifests };
    if (manifests[digest] === undefined) {
      if (Object.keys(manifests).length >= MAX_IMAGE_MANIFESTS)
        throw new OciError(
          400,
          "DENIED",
          `an image keeps at most ${MAX_IMAGE_MANIFESTS} manifests: delete some first`,
        );
      manifests[digest] = {
        mediaType,
        size: bytes.byteLength,
        pushedAt: now,
        by,
      };
    }
    const tags = { ...current?.tags };
    if (!byDigest) {
      if (
        tags[reference] === undefined &&
        Object.keys(tags).length >= MAX_IMAGE_TAGS
      )
        throw new OciError(
          400,
          "DENIED",
          `an image has at most ${MAX_IMAGE_TAGS} tags`,
        );
      tags[reference] = digest;
    }
    return {
      image: route.image,
      tags,
      manifests,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
  });
  deps.logger.info("oci.manifest_pushed", {
    owner: repo.owner,
    repo: repo.name,
    image: route.image,
    digest,
  });
  return answer(201, {
    location: `/v2/${nameOf(route)}/manifests/${digest}`,
    "docker-content-digest": digest,
  });
}

async function deleteManifest(
  repo: RepoRecord,
  route: { image: string; reference: string },
  deps: OciDeps,
): Promise<Response> {
  const reference = route.reference;
  const byDigest = DIGEST.test(reference);
  await deps.catalog.updateImage(repo, route.image, (current) => {
    if (current === null)
      throw new OciError(404, "MANIFEST_UNKNOWN", "no such manifest");
    const tags = { ...current.tags };
    const manifests = { ...current.manifests };
    if (byDigest) {
      if (manifests[reference] === undefined)
        throw new OciError(404, "MANIFEST_UNKNOWN", "no such manifest");
      delete manifests[reference];
      // Its tags go with it.
      for (const [tag, digest] of Object.entries(tags))
        if (digest === reference) delete tags[tag];
    } else {
      if (tags[reference] === undefined)
        throw new OciError(404, "MANIFEST_UNKNOWN", "no such tag");
      delete tags[reference];
    }
    if (Object.keys(manifests).length === 0 && Object.keys(tags).length === 0)
      return null;
    return { ...current, tags, manifests, updatedAt: new Date().toISOString() };
  });
  // The manifest's bytes stay, as blobs do, until the repository goes: a
  // push of the same manifest meanwhile may be naming them again.
  return answer(202);
}

async function tagsList(
  request: Request,
  repo: RepoRecord,
  route: { owner: string; repo: string; image: string },
  deps: OciDeps,
): Promise<Response> {
  const record = await deps.catalog.getImage(repo, route.image);
  if (record === null) throw new OciError(404, "NAME_UNKNOWN", "no such image");
  const search = new URL(request.url).searchParams;
  const last = search.get("last");
  const n = Number(search.get("n") ?? "1000");
  const limit = Number.isInteger(n) && n >= 0 ? Math.min(n, 1000) : 1000;
  const all = Object.keys(record.tags)
    .sort()
    .filter((tag) => last === null || tag > last);
  const tags = all.slice(0, limit);
  const more = all.length > tags.length && tags.length > 0;
  return answer(
    200,
    {
      "content-type": "application/json",
      ...(more
        ? {
            link: `</v2/${nameOf(route)}/tags/list?n=${limit}&last=${encodeURIComponent(tags[tags.length - 1]!)}>; rel="next"`,
          }
        : {}),
    },
    JSON.stringify({ name: nameOf(route), tags }),
  );
}
