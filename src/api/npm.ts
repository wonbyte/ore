// An npm registry (docs/how-it-works.md, "Packages"), at /api/npm/, for
// packages named `@<owner>/<name>`: an owner's scope is theirs alone.
// Each package is linked to one of the owner's repositories, named by the
// first publish's package.json `repository` (an address on this ore, or
// "owner/name"; the repository named like the package by default), and
// takes its access: anyone who can read the repository installs, its
// writers publish. Versions are immutable once published.
//
//   GET    /api/npm/-/ping, /api/npm/-/whoami
//   GET    /api/npm/:package                   the packument
//   PUT    /api/npm/:package                   npm publish
//   GET    /api/npm/:scope/:name/-/:file       a tarball
//   GET    /api/npm/-/package/:package/dist-tags
//   PUT    /api/npm/-/package/:package/dist-tags/:tag   (body: "1.2.3")
//   DELETE /api/npm/-/package/:package/dist-tags/:tag
//
// npm sends a scoped name in one path segment as "@scope%2fname"; the
// router decodes it. Clients authenticate with a token as a Bearer
// (`//<host>/api/npm/:_authToken=<token>` in .npmrc).

import { repoPrefix } from "../git/lfs";
import {
  MAX_NPM_MANIFEST_BYTES,
  MAX_NPM_README_BYTES,
  MAX_NPM_TARBALL_BYTES,
  MAX_NPM_VERSIONS,
  MAX_REPO_PACKAGES,
  type NpmPackageRecord,
  type RepoRecord,
} from "../catalog/model";
import { HttpError, unauthorized } from "../errors";
import { roleAtLeast, type Role } from "../git/policy";
import { json, readJson } from "../http";
import {
  callerOf,
  loadRepo,
  param,
  type ApiContext,
  type ApiHandler,
  type RepoAccess,
} from "./handlers";

// A package's name within its scope, as npm allows it (lowercase, URL
// safe, at most 214 characters with the scope).
const PACKAGE_NAME = /^[a-z0-9][a-z0-9._~-]*$/;
const MAX_NAME = 214;
// Semantic versions, with prerelease and build parts.
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TAG = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
// Room for the tarball as base64 in the publish's JSON, and the rest.
// The readme comes whole (truncated once read), so it gets its own room.
const MAX_PUBLISH_BYTES =
  Math.ceil((MAX_NPM_TARBALL_BYTES * 4) / 3) + 4 * 1024 * 1024;

interface PackageName {
  readonly scope: string;
  readonly name: string;
  readonly full: string;
}

function parsePackage(raw: string): PackageName {
  const match = /^@([^/]+)\/([^/]+)$/.exec(raw);
  if (match === null)
    throw new HttpError(
      "not_found",
      "only scoped packages (@owner/name) are served",
    );
  const [, scope, name] = match as unknown as [string, string, string];
  if (!PACKAGE_NAME.test(name) || raw.length > MAX_NAME)
    throw new HttpError("unprocessable", "not a valid package name");
  return { scope, name, full: raw };
}

function packageParam(context: ApiContext): PackageName {
  const scoped = context.params["scope"];
  return parsePackage(
    scoped === undefined
      ? param(context, "package")
      : `${scoped}/${param(context, "name")}`,
  );
}

// The repository a package is linked to, while the link holds: the same
// repository (by generation, whatever it is called now) and still the
// scope owner's. Null once it was deleted, or transferred to another
// owner: the package then answers for nothing, and its name is free for
// a new link, since an owner's scope is theirs alone.
async function linkedRepo(
  context: ApiContext,
  record: NpmPackageRecord,
  scope: string,
): Promise<RepoRecord | null> {
  const repo = await context.catalog.findRepo(
    record.repo.owner,
    record.repo.name,
    record.repo.generation,
  );
  // A scope is its owner's for good: an account renamed since still owns
  // its old scope's packages (Catalog.sameOwner).
  return repo !== null &&
    repo.generation === record.repo.generation &&
    (await context.catalog.sameOwner(repo.owner, scope))
    ? repo
    : null;
}

// The linked repository, with the caller's role on it, as loadRepo
// decides (a private one is invisible to those who cannot read it).
async function access(
  context: ApiContext,
  record: NpmPackageRecord,
  scope: string,
  required: Role,
): Promise<RepoAccess> {
  const repo = await linkedRepo(context, record, scope);
  if (repo === null) throw new HttpError("not_found", "package not found");
  return loadRepo(
    { ...context, params: { owner: repo.owner, name: repo.name } },
    required,
  );
}

// A package the caller may read, or 404 (401 for no credential).
async function readable(
  context: ApiContext,
  pkg: PackageName,
): Promise<{ record: NpmPackageRecord; access: RepoAccess }> {
  const record = await context.catalog.getNpmPackage(pkg.scope, pkg.name);
  if (record === null) {
    if ((await callerOf(context)) === null) throw unauthorized();
    throw new HttpError("not_found", "package not found");
  }
  try {
    return {
      record,
      access: await access(context, record, pkg.scope, "read"),
    };
  } catch (error) {
    // A package whose repository was deleted, or is hidden, is not found.
    if (error instanceof HttpError && error.status === 404)
      throw new HttpError("not_found", "package not found");
    throw error;
  }
}

function tarballName(name: string, version: string): string {
  return `${name}-${version}.tgz`;
}

function tarballUrl(context: ApiContext, pkg: PackageName, version: string) {
  return `${context.url.origin}/api/npm/@${pkg.scope}/${pkg.name}/-/${tarballName(pkg.name, version)}`;
}

// GET /api/npm/-/ping
export const ping: ApiHandler = async () => json({});

// GET /api/npm/-/whoami
export const whoami: ApiHandler = async (context) => {
  const principal = await callerOf(context);
  if (principal === null) throw unauthorized();
  return json({ username: principal.user.login });
};

// GET /api/npm/:package: every version's manifest, its dist-tags and
// publish times.
export const packument: ApiHandler = async (context) => {
  const pkg = packageParam(context);
  const { record, access: linked } = await readable(context, pkg);
  const versions = Object.keys(record.versions);
  const manifests = await Promise.all(
    versions.map((version) =>
      context.catalog.getNpmManifest(
        pkg.scope,
        pkg.name,
        version,
        record.versions[version]?.manifest ?? "",
      ),
    ),
  );
  const out: Record<string, unknown> = {};
  versions.forEach((version, index) => {
    const manifest = manifests[index];
    const summary = record.versions[version];
    if (manifest === null || manifest === undefined || summary === undefined)
      return;
    out[version] = {
      ...manifest,
      ...(summary.deprecated !== undefined
        ? { deprecated: summary.deprecated }
        : {}),
      dist: {
        tarball: tarballUrl(context, pkg, version),
        shasum: summary.shasum,
        integrity: summary.integrity,
      },
    };
  });
  const time: Record<string, string> = {
    created: record.createdAt,
    modified: record.updatedAt,
  };
  for (const [version, summary] of Object.entries(record.versions))
    time[version] = summary.publishedAt;
  return json({
    _id: pkg.full,
    name: pkg.full,
    ...(record.description !== undefined
      ? { description: record.description }
      : {}),
    "dist-tags": record.distTags,
    versions: out,
    time,
    ...(record.readme !== undefined ? { readme: record.readme } : {}),
    repository: {
      type: "git",
      url: `${context.url.origin}/${linked.repo.owner}/${linked.repo.name}.git`,
    },
  });
};

// GET /api/npm/:scope/:name/-/:file
export const tarball: ApiHandler = async (context) => {
  const pkg = packageParam(context);
  const { record } = await readable(context, pkg);
  const file = param(context, "file");
  const prefix = `${pkg.name}-`;
  const version =
    file.startsWith(prefix) && file.endsWith(".tgz")
      ? file.slice(prefix.length, -".tgz".length)
      : "";
  const summary = Object.hasOwn(record.versions, version)
    ? record.versions[version]
    : undefined;
  if (summary === undefined)
    throw new HttpError("not_found", "version not found");
  const object = await context.env.LFS.get(summary.key);
  if (object === null) throw new HttpError("not_found", "version not found");
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename="${tarballName(pkg.name, version)}"`,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
};

// The repository a first publish links to: package.json's `repository`
// when it names one of this ore's repositories (by URL on this host, or
// as "owner/name"), else the owner's repository named like the package.
function linkedRepoName(
  context: ApiContext,
  pkg: PackageName,
  manifest: Record<string, unknown>,
): { owner: string; name: string } {
  const field = manifest["repository"];
  const raw =
    typeof field === "string"
      ? field
      : typeof field === "object" &&
          field !== null &&
          typeof (field as Record<string, unknown>)["url"] === "string"
        ? ((field as Record<string, unknown>)["url"] as string)
        : "";
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(raw);
  if (shorthand !== null)
    return { owner: shorthand[1] as string, name: shorthand[2] as string };
  try {
    const url = new URL(raw.replace(/^git\+/, ""));
    if (url.host === context.url.host) {
      const [owner, name] = url.pathname
        .replace(/^\//, "")
        .replace(/\.git$/, "")
        .split("/");
      if (owner !== undefined && name !== undefined && name !== "")
        return { owner, name };
    }
  } catch {
    // Not a URL: the default below.
  }
  return { owner: pkg.scope, name: pkg.name };
}

async function digest(
  algorithm: "SHA-1" | "SHA-512",
  bytes: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    throw new HttpError("bad_request", "the tarball is not base64");
  }
}

function textOf(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= max
    ? value
    : new TextDecoder().decode(bytes.subarray(0, max)).replace(/�$/, "");
}

// PUT /api/npm/:package: npm publish. One version and its tarball; the
// version must be new. The first publish links the package to a
// repository the publisher can write to; later ones need write there.
export const publish: ApiHandler = async (context) => {
  const pkg = packageParam(context);
  const principal = await callerOf(context);
  if (principal === null) throw unauthorized();
  const body = await readJson<Record<string, unknown>>(
    context.request,
    MAX_PUBLISH_BYTES,
  );
  if (body["name"] !== pkg.full)
    throw new HttpError("unprocessable", "the body names another package");
  const versions = body["versions"];
  const attachments = body["_attachments"];
  if (
    typeof versions !== "object" ||
    versions === null ||
    typeof attachments !== "object" ||
    attachments === null
  )
    throw new HttpError(
      "unprocessable",
      "a publish carries versions and _attachments",
    );
  const entries = Object.entries(versions as Record<string, unknown>);
  const files = Object.entries(attachments as Record<string, unknown>);
  if (entries.length !== 1 || files.length !== 1)
    throw new HttpError(
      "unprocessable",
      "publish one version, with one tarball, at a time",
    );
  const [version, rawManifest] = entries[0] as [string, unknown];
  if (!VERSION.test(version) || version.length > 256)
    throw new HttpError("unprocessable", `${version} is not a semver version`);
  if (typeof rawManifest !== "object" || rawManifest === null)
    throw new HttpError("unprocessable", "the version's manifest is missing");
  const manifest = rawManifest as Record<string, unknown>;
  if (manifest["name"] !== pkg.full || manifest["version"] !== version)
    throw new HttpError(
      "unprocessable",
      "the manifest's name and version must match the publish",
    );
  const [file, rawAttachment] = files[0] as [string, unknown];
  if (!file.endsWith(".tgz"))
    throw new HttpError("unprocessable", "the attachment is not a .tgz");
  const data =
    typeof rawAttachment === "object" && rawAttachment !== null
      ? (rawAttachment as Record<string, unknown>)["data"]
      : undefined;
  if (typeof data !== "string")
    throw new HttpError("unprocessable", "the tarball's data is missing");
  const bytes = fromBase64(data);
  if (bytes.length === 0 || bytes.length > MAX_NPM_TARBALL_BYTES)
    throw new HttpError(
      "payload_too_large",
      `tarballs must be 1 to ${MAX_NPM_TARBALL_BYTES} bytes`,
    );
  const shasum = hex(await digest("SHA-1", bytes));
  const integrity = `sha512-${base64(await digest("SHA-512", bytes))}`;
  const dist = manifest["dist"];
  const claimed =
    typeof dist === "object" && dist !== null
      ? (dist as Record<string, unknown>)
      : {};
  if (
    (typeof claimed["integrity"] === "string" &&
      claimed["integrity"] !== integrity) ||
    (typeof claimed["shasum"] === "string" && claimed["shasum"] !== shasum)
  )
    throw new HttpError(
      "unprocessable",
      "the tarball does not match its manifest's integrity",
    );

  // Which repository: the linked one, or for a first publish the one the
  // manifest names, which must be the scope owner's.
  const existing = await context.catalog.getNpmPackage(pkg.scope, pkg.name);
  let repo: RepoRecord;
  // The link a new one replaces: its repository was deleted or left the
  // scope owner, and the package starts over (its versions with it).
  let replacing: string | undefined;
  // For a first publish: the room left for packages, checked again as the
  // name is added to the repository's list.
  let limit:
    { readonly max: number; readonly drop: ReadonlySet<string> } | undefined;
  if (
    existing !== null &&
    (await linkedRepo(context, existing, pkg.scope)) !== null
  ) {
    repo = (await access(context, existing, pkg.scope, "write")).repo;
    // Refused before anything is written: a version is never replaced.
    if (Object.hasOwn(existing.versions, version))
      throw new HttpError(
        "forbidden",
        `cannot publish over the previously published version ${version}`,
      );
  } else {
    replacing = existing?.repo.generation;
    const linked = await firstLink(context, pkg, manifest);
    repo = linked.repo;
    limit = { max: MAX_REPO_PACKAGES, drop: linked.gone };
  }

  const { readme: rawReadme, dist: _dist, ...rest } = manifest;
  const stored: Record<string, unknown> = { ...rest };
  if (
    new TextEncoder().encode(JSON.stringify(stored)).length >
    MAX_NPM_MANIFEST_BYTES
  )
    throw new HttpError(
      "payload_too_large",
      `a manifest (without its readme) must be at most ${MAX_NPM_MANIFEST_BYTES} bytes`,
    );
  const tags = body["dist-tags"];
  const requestedTags =
    typeof tags === "object" && tags !== null
      ? Object.entries(tags as Record<string, unknown>).filter(
          ([tag, target]) => TAG.test(tag) && target === version,
        )
      : [];

  // One id names this publish's tarball and manifest, so a record points
  // at the manifest it was committed with and nothing else overwrites it.
  const id = crypto.randomUUID();
  const key = `${repoPrefix(repo)}npm/${pkg.name}/${version}/${id}.tgz`;
  await context.env.LFS.put(key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
  });
  const now = new Date().toISOString();
  const readme = textOf(rawReadme, MAX_NPM_README_BYTES);
  const description = textOf(manifest["description"], 1000);
  try {
    // The manifest and the repository's list first: a crash before the
    // record leaves them unreachable and the version still free.
    await context.catalog.putNpmManifest(
      pkg.scope,
      pkg.name,
      version,
      id,
      stored,
    );
    await context.catalog.addRepoPackage(repo, pkg.full, limit);
    await context.catalog.updateNpmPackage(pkg.scope, pkg.name, (current) => {
      // Started over only from nothing, or from the link found gone above:
      // a package another publish linked meanwhile is theirs.
      const fresh =
        current === null ||
        (current.repo.generation !== repo.generation &&
          current.repo.generation === replacing);
      if (
        current !== null &&
        !fresh &&
        current.repo.generation !== repo.generation
      )
        throw new HttpError(
          "conflict",
          "the package was linked to another repository meanwhile",
        );
      const base: NpmPackageRecord = fresh
        ? {
            name: pkg.full,
            repo: {
              owner: repo.owner,
              name: repo.name,
              generation: repo.generation,
            },
            distTags: {},
            versions: {},
            createdAt: now,
            updatedAt: now,
          }
        : current;
      if (Object.hasOwn(base.versions, version))
        throw new HttpError(
          "forbidden",
          `cannot publish over the previously published version ${version}`,
        );
      if (Object.keys(base.versions).length >= MAX_NPM_VERSIONS)
        throw new HttpError(
          "unprocessable",
          `a package may have at most ${MAX_NPM_VERSIONS} versions`,
        );
      const distTags: Record<string, string> = { ...base.distTags };
      for (const [tag] of requestedTags) distTags[tag] = version;
      if (distTags["latest"] === undefined) distTags["latest"] = version;
      const latest = distTags["latest"] === version;
      return {
        ...base,
        repo: {
          owner: repo.owner,
          name: repo.name,
          generation: repo.generation,
        },
        distTags,
        versions: {
          ...base.versions,
          [version]: {
            publishedAt: now,
            by: principal.user.login,
            size: bytes.length,
            shasum,
            integrity,
            key,
            manifest: id,
          },
        },
        ...(latest && description !== undefined ? { description } : {}),
        ...(latest && readme !== undefined
          ? { readme, readmeVersion: version }
          : {}),
        updatedAt: now,
      };
    });
  } catch (error) {
    await context.env.LFS.delete(key).catch(() => undefined);
    throw error;
  }
  context.logger.info("npm.published", {
    owner: repo.owner,
    repo: repo.name,
    package: pkg.full,
    version,
  });
  return json({ ok: true, id: pkg.full, version }, 201);
};

// The repository a new package links to: the scope owner's, and one the
// publisher can write to.
async function firstLink(
  context: ApiContext,
  pkg: PackageName,
  manifest: Record<string, unknown>,
): Promise<{ repo: RepoRecord; gone: ReadonlySet<string> }> {
  const named = linkedRepoName(context, pkg, manifest);
  const owner = await context.catalog.getOwner(pkg.scope);
  if (owner === null)
    throw new HttpError("not_found", `there is no owner ${pkg.scope}`);
  const { repo } = await loadRepo(
    { ...context, params: { owner: named.owner, name: named.name } },
    "write",
  );
  if (!(await context.catalog.sameOwner(repo.owner, pkg.scope)))
    throw new HttpError(
      "unprocessable",
      `@${pkg.scope} packages link to a repository of ${pkg.scope}; ${repo.owner}/${repo.name} is not one`,
    );
  // Counting the names still linked here: one relinked elsewhere since
  // takes no room.
  const names = (await context.catalog.listRepoPackages(repo)).filter(
    (full) => full !== pkg.full,
  );
  const records = await Promise.all(
    names.map((full) => {
      const [scope = "", name = ""] = full.slice(1).split("/");
      return context.catalog.getNpmPackage(scope, name);
    }),
  );
  const gone = new Set(
    names.filter(
      (_full, index) => records[index]?.repo.generation !== repo.generation,
    ),
  );
  if (names.length - gone.size >= MAX_REPO_PACKAGES)
    throw new HttpError(
      "unprocessable",
      `a repository may have at most ${MAX_REPO_PACKAGES} packages`,
    );
  // Checked again when the name is added (addRepoPackage), in the same
  // write as the list: parallel first publishes cannot all pass.
  return { repo, gone };
}

// GET /api/npm/-/package/:package/dist-tags
export const distTags: ApiHandler = async (context) => {
  const pkg = packageParam(context);
  const { record } = await readable(context, pkg);
  return json(record.distTags);
};

// PUT /api/npm/-/package/:package/dist-tags/:tag, body "1.2.3"; DELETE
// takes the tag off (never "latest").
export const setDistTag: ApiHandler = async (context) => {
  const pkg = packageParam(context);
  const tag = param(context, "tag");
  if (!TAG.test(tag)) throw new HttpError("unprocessable", "not a valid tag");
  const record = await context.catalog.getNpmPackage(pkg.scope, pkg.name);
  if (record === null) throw new HttpError("not_found", "package not found");
  const { role } = await access(context, record, pkg.scope, "write");
  if (!roleAtLeast(role, "write"))
    throw new HttpError("forbidden", "write access required");
  const removing = context.request.method === "DELETE";
  let version: string | undefined;
  if (!removing) {
    const body = await readJson<unknown>(context.request, 1024);
    if (typeof body !== "string")
      throw new HttpError("unprocessable", "the body is a version string");
    version = body;
  } else if (tag === "latest")
    throw new HttpError("unprocessable", "the latest tag cannot be removed");
  // Moving latest moves what the package shows: that version's
  // description, and its readme if it is the one kept.
  let description: string | undefined;
  if (tag === "latest" && version !== undefined) {
    const summary = Object.hasOwn(record.versions, version)
      ? record.versions[version]
      : undefined;
    const manifest =
      summary === undefined
        ? null
        : await context.catalog.getNpmManifest(
            pkg.scope,
            pkg.name,
            version,
            summary.manifest,
          );
    description = textOf(manifest?.["description"], 1000);
  }
  const updated = await context.catalog.updateNpmPackage(
    pkg.scope,
    pkg.name,
    (current) => {
      if (
        current === null ||
        current.repo.generation !== record.repo.generation
      )
        throw new HttpError("not_found", "package not found");
      const next: Record<string, string> = { ...current.distTags };
      if (version === undefined) {
        if (!Object.hasOwn(next, tag)) return current;
        delete next[tag];
      } else {
        if (!Object.hasOwn(current.versions, version))
          throw new HttpError("not_found", `there is no version ${version}`);
        next[tag] = version;
      }
      if (tag === "latest" && version !== undefined) {
        const {
          description: _description,
          readme,
          readmeVersion,
          ...rest
        } = current;
        return {
          ...rest,
          ...(description !== undefined ? { description } : {}),
          ...(readme !== undefined && readmeVersion === version
            ? { readme, readmeVersion }
            : {}),
          distTags: next,
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        ...current,
        distTags: next,
        updatedAt: new Date().toISOString(),
      };
    },
  );
  return json(updated.distTags);
};

// GET /api/repos/:owner/:name/packages: the packages linked to a
// repository, for its readers, with the registry's address to install
// from.
export const repoPackages: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const names = await context.catalog.listRepoPackages(repo);
  const records = await Promise.all(
    names.map((full) => {
      const parsed = /^@([^/]+)\/([^/]+)$/.exec(full);
      return parsed === null
        ? Promise.resolve(null)
        : context.catalog.getNpmPackage(
            parsed[1] as string,
            parsed[2] as string,
          );
    }),
  );
  // Its container images (src/oci/registry.ts).
  const images = (
    await Promise.all(
      (await context.catalog.listRepoImages(repo)).map((image) =>
        context.catalog.getImage(repo, image),
      ),
    )
  ).filter((record) => record !== null);
  const base = `${repo.owner}/${repo.name}`.toLowerCase();
  return json({
    registry: `${context.url.origin}/api/npm/`,
    // The host `docker pull` names.
    containerRegistry: context.url.host,
    containers: images.map((record) => ({
      name: record.image === "" ? base : `${base}/${record.image}`,
      tags: Object.entries(record.tags)
        .map(([tag, digest]) => ({
          tag,
          digest,
          pushedAt: record.manifests[digest]?.pushedAt ?? record.updatedAt,
        }))
        .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
        .slice(0, 20),
      // "latest" whenever it is a tag, recent or not: the pull command.
      latest: record.tags["latest"] !== undefined ? "latest" : null,
      tagCount: Object.keys(record.tags).length,
      manifestCount: Object.keys(record.manifests).length,
      updatedAt: record.updatedAt,
    })),
    packages: records
      .filter(
        (record): record is NpmPackageRecord =>
          record !== null && record.repo.generation === repo.generation,
      )
      .map((record) => {
        const versions = Object.entries(record.versions)
          .sort(([, a], [, b]) => b.publishedAt.localeCompare(a.publishedAt))
          .slice(0, 20)
          .map(([version, summary]) => ({
            version,
            publishedAt: summary.publishedAt,
            by: summary.by,
            size: summary.size,
          }));
        return {
          name: record.name,
          ...(record.description !== undefined
            ? { description: record.description }
            : {}),
          distTags: record.distTags,
          versionCount: Object.keys(record.versions).length,
          versions,
          updatedAt: record.updatedAt,
        };
      }),
  });
};
