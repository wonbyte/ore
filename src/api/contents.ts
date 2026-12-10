// Writing or deleting one text file from the API (and the web editor):
// the change becomes a commit on a branch, written by ore with the caller
// as author, and pushed through that branch's rules like any push. The
// caller says which version of the file it changed (the blob id it read,
// none for a new file), so a change never silently replaces a newer one.

import { MAX_PULL_BODY_BYTES } from "../catalog/model";
import { HttpError } from "../errors";
import { FILE_MODES, lookup, replaceFiles } from "../git/edit";
import {
  commit as commitObject,
  gitObject,
  packfile,
  TREE_MODE,
} from "../git/objects";
import { isValidBranchName, isValidOid } from "../git/refs";
import { json, readJson } from "../http";
import { MAX_BLOB_TEXT_BYTES, parsePath } from "./browse";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import {
  branchTips,
  identityOf,
  readCommitOrFail,
  withArtifacts,
} from "./pulls";
import { applyAsPush } from "./refs";
import { refuseSecrets } from "./secretscanning";
import type { FileEdit } from "../git/secretscan";

// A body with the largest content: every character escaped in JSON (a
// control character is six bytes), plus room for the other fields.
export const MAX_CONTENTS_BODY_BYTES = 6 * MAX_BLOB_TEXT_BYTES + 64 * 1024;

// A path part git refuses to check out as its own directory: ".git" in
// any case, with trailing dots or spaces (NTFS drops them), its 8.3 short
// name, or with characters HFS+ ignores.
function isDotGit(part: string): boolean {
  const folded = part
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .toLowerCase();
  return /^\.git[. ]*$/.test(folded) || /^git~\d+$/.test(folded);
}

// Checks the request, then commits the file's new bytes (from `read`, or
// null to delete it) to the branch the body names (the default branch
// when it names none) and answers with the commit.
async function commitChange(
  context: ApiContext,
  read: (body: Record<string, unknown>) => Uint8Array | null,
): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to write files");
  const by = principal.user.login;
  const path = parsePath(param(context, "path"));
  if (path === "") throw new HttpError("unprocessable", "path is required");
  // Git's own directory is never a path in a tree.
  if (path.split("/").some(isDotGit))
    throw new HttpError("unprocessable", "invalid path");
  const body = await readJson<Record<string, unknown>>(
    context.request,
    MAX_CONTENTS_BODY_BYTES,
  );
  const bytes = read(body);
  const { message, sha } = body;
  const branch = body["branch"] ?? repo.defaultBranch;
  if (
    message !== undefined &&
    (typeof message !== "string" ||
      message.trim() === "" ||
      new TextEncoder().encode(message).byteLength > MAX_PULL_BODY_BYTES)
  )
    throw new HttpError(
      "unprocessable",
      `message must be non-empty text of at most ${MAX_PULL_BODY_BYTES} bytes`,
    );
  if (typeof branch !== "string" || !isValidBranchName(branch))
    throw new HttpError("unprocessable", "branch must be a branch name");
  if (sha !== undefined && (typeof sha !== "string" || !isValidOid(sha)))
    throw new HttpError("unprocessable", "sha must be a blob id");
  if (bytes === null && sha === undefined)
    throw new HttpError(
      "unprocessable",
      "sha is required: the version of the file to delete",
    );

  const tip = (await branchTips(context, repo, branch, branch)).head;
  if (tip === null)
    throw new HttpError("not_found", `branch ${branch} does not exist`);
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const head = await readCommitOrFail(artifacts, tip);
    const entry = await lookup(artifacts, head.treeHash, path);
    if (entry !== null && !FILE_MODES.has(entry.mode))
      throw new HttpError(
        "unprocessable",
        `${path} is not a regular file on ${branch}`,
      );
    if (entry === null && sha !== undefined)
      throw new HttpError("conflict", `${path} no longer exists on ${branch}`);
    if (entry !== null && sha === undefined)
      throw new HttpError(
        "conflict",
        `${path} already exists on ${branch}; send the sha of the version you changed`,
      );
    if (entry !== null && sha !== entry.hash)
      throw new HttpError(
        "conflict",
        `${path} was changed on ${branch} meanwhile`,
      );
    const blob = bytes === null ? null : await gitObject("blob", bytes);
    if (blob !== null && blob.oid === entry?.hash)
      throw new HttpError("unprocessable", "the content is unchanged");
    if (bytes !== null)
      await refuseSecrets(context, repo, artifacts, [
        { path, oldOid: entry?.hash ?? null, bytes },
      ]);
    let rewritten;
    try {
      rewritten = await replaceFiles(
        artifacts,
        head.treeHash,
        new Map([[path, blob?.oid ?? null]]),
        true,
      );
    } catch (error) {
      // A directory in the way, or a file where a directory would go.
      throw new HttpError(
        "unprocessable",
        error instanceof Error ? error.message : String(error),
      );
    }
    const identity = await identityOf(context, by, now);
    const verb =
      blob === null ? "Delete" : entry === null ? "Create" : "Update";
    const commit = await commitObject({
      tree: rewritten.tree,
      parents: [tip],
      author: identity,
      committer: identity,
      message: message ?? `${verb} ${path}`,
    });
    // After a delete, the deepest directory above the file that is still
    // there (directories left empty went with it); "" is the root.
    const parts = path.split("/").slice(0, -1);
    const dropped = new Set(rewritten.dropped);
    let depth = parts.length;
    while (depth > 0 && dropped.has(parts.slice(0, depth).join("/"))) depth--;
    const dir = parts.slice(0, depth).join("/");
    return {
      dir,
      created: entry === null,
      blob: blob?.oid ?? null,
      commit: commit.oid,
      pack: await packfile([
        ...(blob === null ? [] : [blob]),
        ...rewritten.objects,
        commit,
      ]),
    };
  });
  await applyAsPush(
    context,
    repo,
    role,
    by,
    {
      ref: `refs/heads/${branch}`,
      oldOid: tip,
      newOid: planned.commit,
      kind: "update",
    },
    planned.pack,
  );
  return json(
    {
      commit: planned.commit,
      branch,
      path,
      sha: planned.blob,
      ...(planned.blob === null ? { dir: planned.dir } : {}),
    },
    planned.created ? 201 : 200,
  );
}

// PUT /api/repos/:owner/:name/contents/*path
// { content, message?, branch?, sha? }: `sha` is the blob the change was
// made to, required for a file that exists and absent for a new one.
export const putContents: ApiHandler = (context) =>
  commitChange(context, (body) => {
    const { content } = body;
    if (typeof content !== "string")
      throw new HttpError("unprocessable", "content must be text");
    const bytes = new TextEncoder().encode(content);
    if (bytes.byteLength > MAX_BLOB_TEXT_BYTES)
      throw new HttpError(
        "unprocessable",
        `content must be at most ${MAX_BLOB_TEXT_BYTES} bytes`,
      );
    if (bytes.includes(0))
      throw new HttpError("unprocessable", "content must not hold NUL bytes");
    return bytes;
  });

// DELETE /api/repos/:owner/:name/contents/*path
// { sha, message?, branch? }: removes the file whose version is `sha`
// (a directory left empty goes with it). `sha` answers `null`.
export const deleteContents: ApiHandler = (context) =>
  commitChange(context, () => null);

// ---- several files ---------------------------------------------------------
//
// Text files written, created and deleted together as one commit: the
// browser workspace and POST /api/repos/:owner/:name/commits. Each change
// says which version of its file it was made to, as a single edit does,
// so the commit lands only if none of them was changed meanwhile, whatever
// else moved on the branch.

export const MAX_COMMIT_CHANGES = 100;
// All the changes' text together.
export const MAX_COMMIT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_COMMIT_BODY_BYTES = 6 * MAX_COMMIT_TEXT_BYTES + 256 * 1024;

export interface FileChange {
  readonly path: string;
  // The new text; absent to delete the file.
  readonly content?: string;
  // The version changed: required for a file that exists, absent for a
  // new one.
  readonly sha?: string;
}

function readChanges(value: unknown): FileChange[] {
  if (!Array.isArray(value))
    throw new HttpError("unprocessable", "changes must be a list");
  if (value.length === 0)
    throw new HttpError("unprocessable", "there are no changes to commit");
  if (value.length > MAX_COMMIT_CHANGES)
    throw new HttpError(
      "unprocessable",
      `commit at most ${MAX_COMMIT_CHANGES} files at once`,
    );
  return value.map((change: unknown) => {
    if (typeof change !== "object" || change === null)
      throw new HttpError("unprocessable", "a change must be an object");
    const { path, content, sha } = change as Record<string, unknown>;
    if (typeof path !== "string")
      throw new HttpError("unprocessable", "a change's path must be text");
    if (content !== undefined && typeof content !== "string")
      throw new HttpError("unprocessable", `${path}: content must be text`);
    if (sha !== undefined && (typeof sha !== "string" || !isValidOid(sha)))
      throw new HttpError("unprocessable", `${path}: sha must be a blob id`);
    if (content === undefined && sha === undefined)
      throw new HttpError(
        "unprocessable",
        `${path}: sha is required: the version of the file to delete`,
      );
    return {
      path,
      ...(content !== undefined ? { content } : {}),
      ...(sha !== undefined ? { sha } : {}),
    };
  });
}

// POST /api/repos/:owner/:name/commits
// { changes: [{ path, content?, sha? }], branch?, message? }: one commit
// on the branch (the default branch when none) with every change.
export const commitFiles: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to write files");
  const by = principal.user.login;
  const body = await readJson<Record<string, unknown>>(
    context.request,
    MAX_COMMIT_BODY_BYTES,
  );
  const changes = readChanges(body["changes"]);
  const { message } = body;
  const branch = body["branch"] ?? repo.defaultBranch;
  if (
    message !== undefined &&
    (typeof message !== "string" ||
      message.trim() === "" ||
      new TextEncoder().encode(message).byteLength > MAX_PULL_BODY_BYTES)
  )
    throw new HttpError(
      "unprocessable",
      `message must be non-empty text of at most ${MAX_PULL_BODY_BYTES} bytes`,
    );
  if (typeof branch !== "string" || !isValidBranchName(branch))
    throw new HttpError("unprocessable", "branch must be a branch name");

  // Each path once, inside git's limits; and no file written where
  // another written one needs a directory.
  const byPath = new Map<string, FileChange & { bytes: Uint8Array | null }>();
  let total = 0;
  for (const change of changes) {
    const path = parsePath(change.path);
    if (path === "" || path !== change.path || path.split("/").some(isDotGit))
      throw new HttpError("unprocessable", `invalid path: ${change.path}`);
    if (byPath.has(path))
      throw new HttpError("unprocessable", `${path} is changed twice`);
    let bytes: Uint8Array | null = null;
    if (change.content !== undefined) {
      bytes = new TextEncoder().encode(change.content);
      if (bytes.includes(0))
        throw new HttpError(
          "unprocessable",
          `${path}: content must not hold NUL bytes`,
        );
      if (bytes.byteLength > MAX_BLOB_TEXT_BYTES)
        throw new HttpError(
          "unprocessable",
          `${path}: content must be at most ${MAX_BLOB_TEXT_BYTES} bytes`,
        );
      total += bytes.byteLength;
      if (total > MAX_COMMIT_TEXT_BYTES)
        throw new HttpError(
          "unprocessable",
          `a commit from here carries at most ${MAX_COMMIT_TEXT_BYTES / 1024 / 1024} MB of text; push larger changes with git`,
        );
    }
    byPath.set(path, { ...change, bytes });
  }
  for (const [path, change] of byPath) {
    if (change.bytes === null) continue;
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const above = byPath.get(parts.slice(0, depth).join("/"));
      if (above !== undefined && above.bytes !== null)
        throw new HttpError(
          "unprocessable",
          `${parts.slice(0, depth).join("/")} is written as a file and as a directory`,
        );
    }
  }

  const tip = (await branchTips(context, repo, branch, branch)).head;
  if (tip === null)
    throw new HttpError("not_found", `branch ${branch} does not exist`);
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const head = await readCommitOrFail(artifacts, tip);
    const blobs = [];
    const edits = new Map<string, string | null>();
    const scanned: FileEdit[] = [];
    let created = 0;
    let deleted = 0;
    for (const [path, change] of byPath) {
      // Null when nothing (or a file above it) is there; a tree storage
      // cannot read is ore's failure, not a missing file.
      const found = await lookup(artifacts, head.treeHash, path);
      // A new file where a directory is: only if this commit deletes
      // every file in it, which writing the tree checks.
      const entry =
        found !== null &&
        found.mode === TREE_MODE &&
        change.bytes !== null &&
        change.sha === undefined
          ? null
          : found;
      if (entry !== null && !FILE_MODES.has(entry.mode))
        throw new HttpError(
          "unprocessable",
          `${path} is not a regular file on ${branch}`,
        );
      if (entry === null && change.sha !== undefined)
        throw new HttpError(
          "conflict",
          `${path} no longer exists on ${branch}`,
        );
      if (entry !== null && change.sha === undefined)
        throw new HttpError(
          "conflict",
          `${path} already exists on ${branch}; send the sha of the version you changed`,
        );
      if (entry !== null && change.sha !== entry.hash)
        throw new HttpError(
          "conflict",
          `${path} was changed on ${branch} meanwhile`,
        );
      if (change.bytes === null) {
        edits.set(path, null);
        deleted++;
        continue;
      }
      const blob = await gitObject("blob", change.bytes);
      if (entry === null) created++;
      edits.set(path, blob.oid);
      blobs.push(blob);
      scanned.push({ path, oldOid: entry?.hash ?? null, bytes: change.bytes });
    }
    await refuseSecrets(context, repo, artifacts, scanned);
    let rewritten;
    try {
      rewritten = await replaceFiles(artifacts, head.treeHash, edits, true);
    } catch (error) {
      // A directory in the way, or a file where a directory would go;
      // anything else (a tree storage cannot read) is ore's failure.
      const reason = error instanceof Error ? error.message : String(error);
      if (/ is not a (regular file|directory)$/.test(reason))
        throw new HttpError("unprocessable", reason);
      throw error;
    }
    if (rewritten.tree === head.treeHash)
      throw new HttpError(
        "unprocessable",
        byPath.size === 1
          ? "the file is unchanged"
          : "the files are all unchanged",
      );
    const identity = await identityOf(context, by, now);
    const [only] = byPath.keys();
    const commit = await commitObject({
      tree: rewritten.tree,
      parents: [tip],
      author: identity,
      committer: identity,
      message:
        typeof message === "string"
          ? message.trim()
          : byPath.size === 1
            ? `${deleted === 1 ? "Delete" : created === 1 ? "Create" : "Update"} ${only}`
            : `Update ${byPath.size} files`,
    });
    const unique = new Map(blobs.map((blob) => [blob.oid, blob] as const));
    return {
      commit: commit.oid,
      pack: await packfile([...unique.values(), ...rewritten.objects, commit]),
    };
  });
  await applyAsPush(
    context,
    repo,
    role,
    by,
    {
      ref: `refs/heads/${branch}`,
      oldOid: tip,
      newOid: planned.commit,
      kind: "update",
    },
    planned.pack,
  );
  return json(
    { commit: planned.commit, branch, paths: [...byPath.keys()] },
    201,
  );
};

// ---- uploads ---------------------------------------------------------------
//
// Several files at once, of any kind (text or binary), into one directory
// of a branch, as one commit: the web page's upload form and
// POST /api/repos/:owner/:name/upload. A file that exists is replaced
// (keeping its mode), as an upload means to; anything else in the way (a
// directory, a link, a submodule) refuses the whole upload.

export const MAX_UPLOAD_FILES = 100;
// The most bytes one upload carries, all its files together: the bytes
// are held several times over while they are read, hashed, compressed
// and packed, all within a Worker's memory.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
// The API's body: the files in base64 (four bytes for every three), with
// room for JSON escaping (an encoder may write "/" as "\/") and for the
// paths and other fields.
export const MAX_UPLOAD_BODY_BYTES =
  Math.ceil((Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 * 103) / 100) + 256 * 1024;

export interface UploadedFile {
  // Its name, or a path below the directory ("img/logo.png").
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface Upload {
  readonly branch?: string;
  readonly dir?: string;
  readonly message?: string;
  readonly files: readonly UploadedFile[];
}

// Commits the files to the branch (the default branch when none) under
// `dir`, and answers with the commit and the paths written.
export async function commitUpload(
  context: ApiContext,
  upload: Upload,
): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to upload files");
  const by = principal.user.login;
  const branch = upload.branch ?? repo.defaultBranch;
  if (!isValidBranchName(branch))
    throw new HttpError("unprocessable", "branch must be a branch name");
  const dir = parsePath(upload.dir ?? "");
  const message = upload.message?.trim();
  if (
    message !== undefined &&
    message !== "" &&
    new TextEncoder().encode(message).byteLength > MAX_PULL_BODY_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `message must be at most ${MAX_PULL_BODY_BYTES} bytes`,
    );
  if (upload.files.length === 0)
    throw new HttpError("unprocessable", "choose at least one file");
  if (upload.files.length > MAX_UPLOAD_FILES)
    throw new HttpError(
      "unprocessable",
      `upload at most ${MAX_UPLOAD_FILES} files at once`,
    );
  let total = 0;
  const paths = new Map<string, Uint8Array>();
  for (const file of upload.files) {
    total += file.bytes.byteLength;
    if (total > MAX_UPLOAD_BYTES)
      throw new HttpError(
        "unprocessable",
        `an upload may carry at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB; push larger files with git`,
      );
    const name = parsePath(file.name);
    if (name === "") throw new HttpError("unprocessable", "a file has no name");
    const path = dir === "" ? name : `${dir}/${name}`;
    // Within the longest path, and never into git's own directory.
    if (parsePath(path) !== path || path.split("/").some(isDotGit))
      throw new HttpError("unprocessable", `invalid path: ${name}`);
    if (paths.has(path))
      throw new HttpError("unprocessable", `${path} is chosen twice`);
    paths.set(path, file.bytes);
  }
  // A file cannot also be a directory of another one ("x" and "x/y"):
  // the tree would name "x" twice.
  for (const path of paths.keys()) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const above = parts.slice(0, depth).join("/");
      if (paths.has(above))
        throw new HttpError(
          "unprocessable",
          `${above} is chosen as a file and as a directory`,
        );
    }
  }

  const tip = (await branchTips(context, repo, branch, branch)).head;
  if (tip === null)
    throw new HttpError("not_found", `branch ${branch} does not exist`);
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const head = await readCommitOrFail(artifacts, tip);
    const blobs = new Map<string, Awaited<ReturnType<typeof gitObject>>>();
    for (const [path, bytes] of paths)
      blobs.set(path, await gitObject("blob", bytes));
    const edits: FileEdit[] = [];
    for (const [path, bytes] of paths) {
      const old = await lookup(artifacts, head.treeHash, path).catch(
        () => null,
      );
      edits.push({
        path,
        oldOid: old !== null && FILE_MODES.has(old.mode) ? old.hash : null,
        bytes,
      });
    }
    await refuseSecrets(context, repo, artifacts, edits);
    let rewritten;
    try {
      rewritten = await replaceFiles(
        artifacts,
        head.treeHash,
        new Map([...blobs].map(([path, blob]) => [path, blob.oid])),
        true,
      );
    } catch (error) {
      // A directory in the way, or a file where a directory would go;
      // anything else (a tree storage cannot read) is ore's failure.
      const reason = error instanceof Error ? error.message : String(error);
      if (/ is not a (regular file|directory)$/.test(reason))
        throw new HttpError("unprocessable", reason);
      throw error;
    }
    if (rewritten.tree === head.treeHash)
      throw new HttpError(
        "unprocessable",
        paths.size === 1
          ? "the file is unchanged"
          : "the files are all unchanged",
      );
    const identity = await identityOf(context, by, now);
    const [only] = paths.keys();
    const commit = await commitObject({
      tree: rewritten.tree,
      parents: [tip],
      author: identity,
      committer: identity,
      message:
        message !== undefined && message !== ""
          ? message
          : paths.size === 1
            ? `Upload ${only}`
            : `Upload ${paths.size} files${dir === "" ? "" : ` to ${dir}`}`,
    });
    // One blob for files with the same bytes.
    const unique = new Map(
      [...blobs.values()].map((blob) => [blob.oid, blob] as const),
    );
    return {
      commit: commit.oid,
      pack: await packfile([...unique.values(), ...rewritten.objects, commit]),
    };
  });
  await applyAsPush(
    context,
    repo,
    role,
    by,
    {
      ref: `refs/heads/${branch}`,
      oldOid: tip,
      newOid: planned.commit,
      kind: "update",
    },
    planned.pack,
  );
  return json(
    { commit: planned.commit, branch, dir, paths: [...paths.keys()] },
    201,
  );
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
      bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

// POST /api/repos/:owner/:name/upload
// { files: [{ path, content }], branch?, dir?, message? }: `content` is
// the file's bytes in base64; `path` its name, or a path below `dir`.
export const uploadFiles: ApiHandler = async (context) => {
  // Who may write is settled before a body of megabytes is read and
  // decoded: a reader or a stranger is refused with the body unread.
  const { principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to upload files");
  const body = await readJson<Record<string, unknown>>(
    context.request,
    MAX_UPLOAD_BODY_BYTES,
  );
  const { files, branch, dir, message } = body;
  if (!Array.isArray(files))
    throw new HttpError("unprocessable", "files must be a list");
  for (const [field, value] of [
    ["branch", branch],
    ["dir", dir],
    ["message", message],
  ] as const)
    if (value !== undefined && typeof value !== "string")
      throw new HttpError("unprocessable", `${field} must be text`);
  if (files.length > MAX_UPLOAD_FILES)
    throw new HttpError(
      "unprocessable",
      `upload at most ${MAX_UPLOAD_FILES} files at once`,
    );
  const read = files.map((file: unknown) => {
    const { path, content } = (file ?? {}) as Record<string, unknown>;
    const bytes = typeof content === "string" ? fromBase64(content) : null;
    if (typeof path !== "string" || bytes === null)
      throw new HttpError(
        "unprocessable",
        "each file needs a path and its content in base64",
      );
    return { name: path, bytes };
  });
  return commitUpload(context, {
    files: read,
    ...(typeof branch === "string" ? { branch } : {}),
    ...(typeof dir === "string" ? { dir } : {}),
    ...(typeof message === "string" ? { message } : {}),
  });
};
