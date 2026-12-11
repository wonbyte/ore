// Releases: a tag with a name, notes and attached files. Readers see
// published releases; writers also see and change drafts. A release's
// tag must exist, or `target` names where to create it (through the push
// rules, as POST .../tags does). Asset bytes go to the LFS bucket under
// the repository's prefix (src/git/lfs.ts), which deleting the
// repository purges.

import {
  MAX_ASSETS_PER_RELEASE,
  MAX_RELEASE_ASSET_BYTES,
  MAX_RELEASE_BODY_BYTES,
  MAX_RELEASES_PER_REPO,
  type ReleaseAsset,
  type ReleaseRecord,
  type ReleaseSummary,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast, type Role } from "../git/policy";
import { isValidOid, isValidTagName } from "../git/refs";
import { repoPrefix } from "../git/lfs";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { createRef, exactRefs } from "./refs";

const MAX_NAME = 100;

function releasePrefix(repo: RepoRecord, id: string): string {
  return `${repoPrefix(repo)}releases/${id}/`;
}

// Each upload gets its own key, so replacing a file never touches the
// one it replaces until the new one is recorded.
export function newAssetKey(
  repo: RepoRecord,
  id: string,
  name: string,
): string {
  const nonce = [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${releasePrefix(repo, id)}${nonce}/${name}`;
}

function idParam(context: ApiContext): string {
  const id = param(context, "release");
  if (!/^[0-9a-f]{12}$/.test(id))
    throw new HttpError("not_found", "release not found");
  return id;
}

function assetParam(context: ApiContext): string {
  const name = param(context, "asset");
  if (
    name.length === 0 ||
    name.length > 128 ||
    name === "." ||
    name === ".." ||
    /[\\/\0-\x1f\x7f"]/.test(name)
  )
    throw new HttpError(
      "unprocessable",
      "an asset name is 1 to 128 characters, without slashes, quotes or control characters",
    );
  return name;
}

// Whether the caller sees drafts.
function writes(role: Role): boolean {
  return roleAtLeast(role, "write");
}

function summaryView(release: ReleaseSummary) {
  return {
    id: release.id,
    tag: release.tag,
    name: release.name,
    draft: release.draft,
    prerelease: release.prerelease,
    author: release.author,
    createdAt: release.createdAt,
    publishedAt: release.publishedAt,
  };
}

function releaseView(repo: RepoRecord, env: Env, release: ReleaseRecord) {
  return {
    ...summaryView(release),
    body: release.body,
    // A draft whose tag is made at this target when it is published.
    target: release.target ?? null,
    assets: release.assets.map(({ key: _key, ...asset }) => ({
      ...asset,
      url: `${env.PUBLIC_URL}/api/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/releases/${release.id}/assets/${encodeURIComponent(asset.name)}`,
    })),
  };
}

// A release the caller may see, or 404.
async function visible(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  id: string,
): Promise<ReleaseRecord> {
  const release = await context.catalog.getRelease(repo, id);
  if (release === null || (release.draft && !writes(role)))
    throw new HttpError("not_found", "release not found");
  return release;
}

async function readObject(
  context: ApiContext,
): Promise<Record<string, unknown>> {
  // JSON may spell a character in up to six bytes; parseBody checks the
  // notes' own size.
  const body = await readJson<unknown>(
    context.request,
    6 * MAX_RELEASE_BODY_BYTES + 4096,
  );
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

function parseName(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || [...raw.trim()].length > MAX_NAME)
    throw new HttpError(
      "unprocessable",
      `name must be a string of at most ${MAX_NAME} characters`,
    );
  return raw.trim() === "" ? fallback : raw.trim();
}

function parseBody(raw: unknown): string {
  if (raw === undefined) return "";
  if (
    typeof raw !== "string" ||
    new TextEncoder().encode(raw).byteLength > MAX_RELEASE_BODY_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `body must be a string of at most ${MAX_RELEASE_BODY_BYTES} bytes`,
    );
  return raw;
}

function parseFlag(raw: unknown, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean")
    throw new HttpError("unprocessable", `${name} must be true or false`);
  return raw;
}

// GET /api/repos/:owner/:name/releases: newest first; drafts only to
// writers.
export const listReleases: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "read");
  const releases = await context.catalog.getReleases(repo);
  return json({
    releases: releases
      .filter((release) => !release.draft || writes(role))
      .map(summaryView),
  });
};

// GET /api/repos/:owner/:name/releases/latest: the newest published
// release that is not a prerelease.
export const latestRelease: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "read");
  const latest = (await context.catalog.getReleases(repo)).find(
    (release) => !release.draft && !release.prerelease,
  );
  if (latest === undefined)
    throw new HttpError("not_found", "no published release");
  return json(
    releaseView(
      repo,
      context.env,
      await visible(context, repo, role, latest.id),
    ),
  );
};

// GET /api/repos/:owner/:name/releases/:release
export const getRelease: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "read");
  return json(
    releaseView(
      repo,
      context.env,
      await visible(context, repo, role, idParam(context)),
    ),
  );
};

// POST /api/repos/:owner/:name/releases: `{ tag, target?, name?, body?,
// draft?, prerelease? }`. One release per tag. A missing tag is created
// at `target` after the release is recorded, so a refused release leaves
// no tag (a refused tag removes the release again); a draft keeps the
// target and creates the tag only when it is published.
export const createRelease: ApiHandler = async (context) => {
  const access = await loadRepo(context, "write");
  const { repo, principal } = access;
  const body = await readObject(context);
  const tag = typeof body["tag"] === "string" ? body["tag"].trim() : "";
  if (!isValidTagName(tag))
    throw new HttpError("unprocessable", "tag must be a valid tag name");
  const name = parseName(body["name"], tag);
  const notes = parseBody(body["body"]);
  const draft = parseFlag(body["draft"], "draft") ?? false;
  const prerelease = parseFlag(body["prerelease"], "prerelease") ?? false;
  const rawTarget = body["target"];
  if (
    rawTarget !== undefined &&
    (typeof rawTarget !== "string" ||
      rawTarget.trim() === "" ||
      rawTarget.length > 256)
  )
    throw new HttpError("unprocessable", "target must name a branch or commit");
  const target = typeof rawTarget === "string" ? rawTarget.trim() : undefined;
  const ref = `refs/tags/${tag}`;
  const tagged = (await exactRefs(context, repo, [ref])).has(ref);
  if (!tagged && target === undefined)
    throw new HttpError(
      "unprocessable",
      "the tag does not exist; give a target to create it",
    );
  // A draft keeps its target as the commit it names now: a branch name
  // kept until publishing would make the tag at whatever the branch
  // holds then, which a writer may move after an admin has looked.
  const kept =
    !tagged && draft && target !== undefined
      ? await draftTarget(context, repo, target)
      : undefined;
  const id = [...crypto.getRandomValues(new Uint8Array(6))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const now = new Date().toISOString();
  const release = await context.catalog.updateRelease(
    repo,
    id,
    (_current, index) => {
      if (index.some((entry) => entry.tag === tag))
        throw new HttpError("conflict", "that tag already has a release");
      if (index.length >= MAX_RELEASES_PER_REPO)
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${MAX_RELEASES_PER_REPO} releases`,
        );
      return {
        id,
        tag,
        name,
        body: notes,
        draft,
        prerelease,
        author: principal?.user.login ?? "",
        createdAt: now,
        publishedAt: draft ? null : now,
        ...(kept !== undefined ? { target: kept } : {}),
        assets: [],
      };
    },
  );
  if (!tagged && !draft) {
    try {
      await createRef(context, access, "tag", tag, target);
    } catch (error) {
      await context.catalog
        .updateRelease(repo, id, () => null)
        .catch(() => undefined);
      throw error;
    }
  }
  context.logger.info("release.created", {
    owner: repo.owner,
    repo: repo.name,
    release: id,
    tag,
  });
  return json(releaseView(repo, context.env, release!), 201);
};

// The commit a draft's target names now: a commit id as it is, else the
// branch or tag of that name (a tag first: it is what a reader means by
// a version), peeled.
async function draftTarget(
  context: ApiContext,
  repo: Parameters<typeof exactRefs>[1],
  target: string,
): Promise<string> {
  if (isValidOid(target)) return target;
  const names = [`refs/tags/${target}`, `refs/heads/${target}`];
  const refs = await exactRefs(context, repo, names);
  const named = refs.get(names[0] as string) ?? refs.get(names[1] as string);
  if (named === undefined)
    throw new HttpError(
      "unprocessable",
      "target names no branch or tag of this repository",
    );
  return named.peeled ?? named.oid;
}

// PATCH /api/repos/:owner/:name/releases/:release: any of `{ name, body,
// draft, prerelease }`. Publishing a draft stamps publishedAt, and first
// creates its tag at the kept target if the tag is still missing.
export const updateRelease: ApiHandler = async (context) => {
  const access = await loadRepo(context, "write");
  const { repo } = access;
  const id = idParam(context);
  const body = await readObject(context);
  const notes =
    body["body"] === undefined ? undefined : parseBody(body["body"]);
  const draft = parseFlag(body["draft"], "draft");
  const prerelease = parseFlag(body["prerelease"], "prerelease");
  const before = await context.catalog.getRelease(repo, id);
  if (before === null) throw new HttpError("not_found", "release not found");
  if (draft === false && before.target !== undefined) {
    // A draft from before targets were kept as commits: its name would
    // resolve only now.
    if (!isValidOid(before.target))
      throw new HttpError(
        "conflict",
        "this draft's target is a name, not a commit: delete the draft and make it again",
      );
    const ref = `refs/tags/${before.tag}`;
    if (!(await exactRefs(context, repo, [ref])).has(ref))
      await createRef(context, access, "tag", before.tag, before.target);
  }
  const release = await context.catalog.updateRelease(repo, id, (current) => {
    if (current === null) throw new HttpError("not_found", "release not found");
    const nextDraft = draft ?? current.draft;
    const { target, ...rest } = current;
    return {
      ...rest,
      name: parseName(body["name"], current.name),
      ...(notes !== undefined ? { body: notes } : {}),
      draft: nextDraft,
      ...(prerelease !== undefined ? { prerelease } : {}),
      publishedAt: nextDraft
        ? null
        : (current.publishedAt ?? new Date().toISOString()),
      // Once published the tag exists; a draft keeps where to make it.
      ...(nextDraft && target !== undefined ? { target } : {}),
    };
  });
  return json(releaseView(repo, context.env, release!));
};

// DELETE /api/repos/:owner/:name/releases/:release: the release and its
// files; the tag stays.
export const deleteRelease: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "write");
  const id = idParam(context);
  const gone = await context.catalog.updateRelease(repo, id, (current) => {
    if (current === null) throw new HttpError("not_found", "release not found");
    return null;
  });
  void gone;
  const listed = await context.env.LFS.list({
    prefix: releasePrefix(repo, id),
    limit: MAX_ASSETS_PER_RELEASE * 2,
  });
  if (listed.objects.length > 0)
    await context.env.LFS.delete(listed.objects.map((object) => object.key));
  return noContent();
};

// PUT /api/repos/:owner/:name/releases/:release/assets/:asset: the raw
// bytes, with a Content-Length (up to 100 MB) and a Content-Type. An
// asset of the same name is replaced.
export const uploadAsset: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const id = idParam(context);
  const name = assetParam(context);
  const release = await context.catalog.getRelease(repo, id);
  if (release === null) throw new HttpError("not_found", "release not found");
  if (
    !release.assets.some((asset) => asset.name === name) &&
    release.assets.length >= MAX_ASSETS_PER_RELEASE
  )
    throw new HttpError(
      "unprocessable",
      `a release may have at most ${MAX_ASSETS_PER_RELEASE} assets`,
    );
  const size = Number(context.request.headers.get("content-length") ?? "NaN");
  if (!Number.isSafeInteger(size) || size < 0)
    throw new HttpError("bad_request", "a Content-Length is required");
  if (size > MAX_RELEASE_ASSET_BYTES)
    throw new HttpError(
      "payload_too_large",
      `assets larger than ${MAX_RELEASE_ASSET_BYTES} bytes are refused`,
    );
  const contentType = (
    context.request.headers.get("content-type") ?? "application/octet-stream"
  ).slice(0, 100);
  const body = (context.request.body ?? new Uint8Array(0)) as
    ReadableStream | Uint8Array;
  const key = newAssetKey(repo, id, name);
  await context.env.LFS.put(
    key,
    body instanceof ReadableStream
      ? body.pipeThrough(new FixedLengthStream(size))
      : body,
    { httpMetadata: { contentType } },
  );
  const asset: ReleaseAsset = {
    key,
    name,
    size,
    contentType,
    uploadedAt: new Date().toISOString(),
    uploader: principal?.user.login ?? "",
  };
  let replaced: string | undefined;
  try {
    await context.catalog.updateRelease(repo, id, (current) => {
      if (current === null)
        throw new HttpError("not_found", "release not found");
      const others = current.assets.filter((a) => a.name !== name);
      if (others.length >= MAX_ASSETS_PER_RELEASE)
        throw new HttpError(
          "unprocessable",
          `a release may have at most ${MAX_ASSETS_PER_RELEASE} assets`,
        );
      replaced = current.assets.find((a) => a.name === name)?.key;
      return { ...current, assets: [...others, asset] };
    });
  } catch (error) {
    // Only this upload's bytes go: a file it would have replaced stays.
    await context.env.LFS.delete(key).catch(() => undefined);
    throw error;
  }
  if (replaced !== undefined)
    await context.env.LFS.delete(replaced).catch(() => undefined);
  const { key: _key, ...shown } = asset;
  return json(shown, 201);
};

// The largest file POST .../assets takes, as the release page's upload
// form (src/api/forms.ts uploadReleaseAsset): bigger ones go through PUT,
// which streams up to MAX_RELEASE_ASSET_BYTES.
export const MAX_POSTED_ASSET_BYTES = 25 * 1024 * 1024;

function tooLarge(): HttpError {
  return new HttpError(
    "payload_too_large",
    `a posted asset is at most ${MAX_POSTED_ASSET_BYTES} bytes; PUT takes larger ones`,
    {},
    undefined,
    "body_too_large",
  );
}

// POST /api/repos/:owner/:name/releases/:release/assets: what the upload
// form sends, for a client that has a file rather than a name and bytes:
// multipart/form-data with a `file` part (named by its filename, or by a
// `name` field), or the raw bytes with `?name=`. Either within
// MAX_POSTED_ASSET_BYTES, with a Content-Length checked before the body
// is read; then the same upload as PUT. API writes take a token, never a
// session (src/auth/principal.ts), so there is no CSRF field to check.
export const postAsset: ApiHandler = async (context) => {
  const { principal } = await loadRepo(context, "write");
  idParam(context);
  const declared = Number(
    context.request.headers.get("content-length") ?? "NaN",
  );
  if (!Number.isSafeInteger(declared) || declared < 0) {
    await context.request.body?.cancel();
    throw new HttpError("bad_request", "a Content-Length is required");
  }
  const type = context.request.headers.get("content-type") ?? "";
  const multipart = /^multipart\/form-data\s*;/i.test(type);
  // A multipart body carries its boundaries and field names beside the
  // file: 64 KiB of room for them, as the form has.
  if (declared > MAX_POSTED_ASSET_BYTES + (multipart ? 64 * 1024 : 0)) {
    await context.request.body?.cancel();
    throw tooLarge();
  }
  let name: string;
  let fileType: string;
  let size: number;
  let body: BodyInit | null;
  if (multipart) {
    let form: FormData;
    try {
      // semguard: -multipart-form-checks -- a JSON API route: writes take a token, never a session cookie (src/auth/principal.ts anySessionPrincipal), so there is no session or CSRF field to check; content-length is checked above
      form = await context.request.formData();
    } catch {
      throw new HttpError("bad_request", "the body is not a multipart form");
    }
    const file = form.get("file");
    if (file === null || typeof file === "string")
      throw new HttpError("unprocessable", "a file part is required");
    if (file.size > MAX_POSTED_ASSET_BYTES) throw tooLarge();
    const named = form.get("name");
    name = typeof named === "string" && named !== "" ? named : file.name;
    fileType = file.type || "application/octet-stream";
    size = file.size;
    body = await file.arrayBuffer();
  } else {
    name = context.url.searchParams.get("name") ?? "";
    fileType = type || "application/octet-stream";
    size = declared;
    body = context.request.body;
  }
  return uploadAsset({
    ...context,
    ...(principal === null ? {} : { principal }),
    params: { ...context.params, asset: name },
    request: new Request(context.url.toString(), {
      method: "PUT",
      headers: { "content-type": fileType, "content-length": String(size) },
      body,
    }),
  });
};

// DELETE /api/repos/:owner/:name/releases/:release/assets/:asset
export const deleteAsset: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "write");
  const id = idParam(context);
  const name = assetParam(context);
  let key: string | undefined;
  await context.catalog.updateRelease(repo, id, (current) => {
    key = current?.assets.find((a) => a.name === name)?.key;
    if (current === null || key === undefined)
      throw new HttpError("not_found", "asset not found");
    return {
      ...current,
      assets: current.assets.filter((a) => a.name !== name),
    };
  });
  if (key !== undefined) await context.env.LFS.delete(key);
  return noContent();
};

// GET /api/repos/:owner/:name/releases/:release/assets/:asset: the file,
// as a download.
export const downloadAsset: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "read");
  const id = idParam(context);
  const name = assetParam(context);
  const release = await visible(context, repo, role, id);
  const asset = release.assets.find((a) => a.name === name);
  if (asset === undefined) throw new HttpError("not_found", "asset not found");
  const object = await context.env.LFS.get(asset.key);
  if (object === null) throw new HttpError("not_found", "asset not found");
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      // A download, never a page; rendered anyway, it is sandboxed.
      "content-security-policy": "default-src 'none'; sandbox",
      // A file can be replaced under its name, and a draft's is for
      // writers only: shared caches keep only a published public one,
      // and briefly.
      "cache-control":
        repo.visibility === "public" && !release.draft
          ? "public, max-age=60"
          : "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
};
