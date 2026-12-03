// Browsing a repository's files: the entries of a directory and the text
// of a file, at a branch, a tag or a commit. These are what the web UI
// reads; the raw bytes of a file stay on the contents route, which always
// serves them as a download.
//
// A ref is a branch or tag name (a branch wins, as in git) or a full
// commit id; without one, the default branch.

import { artifactsErrorCode } from "../artifacts/errors";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import { TREE_MODE } from "../git/objects";
import { json } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { resolveRefName } from "./refs";

// The most text a blob view carries; a larger file is reported without
// its content.
export const MAX_BLOB_TEXT_BYTES = 1024 * 1024;
// Bytes looked at for a NUL when deciding whether a file is text, as git
// does.
const BINARY_PROBE_BYTES = 8000;
const MAX_PATH = 4096;

const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

type EntryType = "tree" | "blob" | "symlink" | "submodule";

function entryType(mode: string): EntryType {
  if (mode === TREE_MODE || mode === "040000") return "tree";
  if (mode === SYMLINK_MODE) return "symlink";
  if (mode === SUBMODULE_MODE) return "submodule";
  return "blob";
}

function parsePath(raw: string | null): string {
  if (raw === null || raw === "" || raw === "/") return "";
  const path = raw.replace(/^\/+|\/+$/g, "");
  if (
    path.length > MAX_PATH ||
    /[\0\n\r]/.test(path) ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw new HttpError("unprocessable", "invalid path");
  return path;
}

interface Resolved {
  readonly ref: string;
  readonly commit: string;
  readonly tree: string;
}

// The commit and root tree a ref names.
async function resolve(
  context: ApiContext,
  repo: RepoRecord,
  artifacts: ArtifactsRepo,
  raw: string | null,
): Promise<Resolved> {
  const ref = raw ?? repo.defaultBranch;
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  let oid: string;
  if (/^[0-9a-f]{40}$/.test(ref)) oid = ref;
  else {
    const found = await resolveRefName(context, repo, ref);
    if (found === null)
      throw new HttpError("not_found", `no branch, tag or commit ${ref}`);
    oid = found.oid;
  }
  let commit: ArtifactsCommitMetadata | null;
  try {
    commit = await artifacts.readCommit(oid);
  } catch (error) {
    // A tag of a tree or a blob, or an id that is not a commit.
    if (artifactsErrorCode(error) === "INTERNAL_ERROR")
      throw new HttpError("unprocessable", `${ref} does not name a commit`);
    throw error;
  }
  if (commit === null)
    throw new HttpError("not_found", `no branch, tag or commit ${ref}`);
  return { ref, commit: oid, tree: commit.treeHash };
}

interface Found {
  readonly mode: string;
  readonly oid: string;
}

// The entry at `path` under `root` ("" is the root itself), or null.
async function walk(
  artifacts: ArtifactsRepo,
  root: string,
  path: string,
): Promise<Found | null> {
  if (path === "") return { mode: TREE_MODE, oid: root };
  let current = root;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    const entries = await artifacts.readTree(current);
    if (entries === null)
      throw new HttpError(
        "upstream_error",
        "repository storage could not read a tree",
        {},
        current,
      );
    const entry = entries.find((candidate) => candidate.name === part);
    if (entry === undefined) return null;
    if (index === parts.length - 1)
      return { mode: entry.mode, oid: entry.hash };
    if (entryType(entry.mode) !== "tree") return null;
    current = entry.hash;
  }
  return null;
}

export const getTree: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const path = parsePath(search.get("path"));
  return withArtifacts(context, repo, async (artifacts) => {
    const at = await resolve(context, repo, artifacts, search.get("ref"));
    const found = await walk(artifacts, at.tree, path);
    if (found === null)
      throw new HttpError("not_found", `no directory ${path} at ${at.ref}`);
    if (entryType(found.mode) !== "tree")
      throw new HttpError("unprocessable", `${path} is not a directory`);
    const entries = await artifacts.readTree(found.oid);
    if (entries === null)
      throw new HttpError(
        "upstream_error",
        "repository storage could not read a tree",
        {},
        found.oid,
      );
    const listed = entries
      .map((entry) => ({
        name: entry.name,
        path: path === "" ? entry.name : `${path}/${entry.name}`,
        type: entryType(entry.mode),
        mode: entry.mode,
        oid: entry.hash,
      }))
      // Directories first, then by name, as a file browser shows them.
      .sort((a, b) =>
        (a.type === "tree") !== (b.type === "tree")
          ? a.type === "tree"
            ? -1
            : 1
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0,
      );
    return json({
      ref: at.ref,
      commit: at.commit,
      path,
      oid: found.oid,
      entries: listed,
    });
  });
};

// Text is UTF-8 without a NUL in its first bytes.
function asText(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

export const getBlob: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const path = parsePath(search.get("path"));
  if (path === "") throw new HttpError("unprocessable", "path is required");
  return withArtifacts(context, repo, async (artifacts) => {
    const at = await resolve(context, repo, artifacts, search.get("ref"));
    const found = await walk(artifacts, at.tree, path);
    if (found === null)
      throw new HttpError("not_found", `no file ${path} at ${at.ref}`);
    const type = entryType(found.mode);
    if (type === "tree")
      throw new HttpError("unprocessable", `${path} is a directory`);
    const base = {
      ref: at.ref,
      commit: at.commit,
      path,
      oid: found.oid,
      type,
      mode: found.mode,
    };
    // A submodule is a commit of another repository: nothing to read.
    if (type === "submodule") return json({ ...base, size: null });
    let blob: Blob | null;
    try {
      blob = await artifacts.readBlob(found.oid);
    } catch (error) {
      if (artifactsErrorCode(error) === "MEMORY_LIMIT")
        return json({ ...base, size: null, binary: null, tooLarge: true });
      throw error;
    }
    if (blob === null)
      throw new HttpError(
        "upstream_error",
        "repository storage could not read a file",
        {},
        found.oid,
      );
    if (blob.size > MAX_BLOB_TEXT_BYTES)
      return json({ ...base, size: blob.size, binary: null, tooLarge: true });
    const text = asText(new Uint8Array(await blob.arrayBuffer()));
    return json({
      ...base,
      size: blob.size,
      binary: text === null,
      ...(text !== null ? { text } : {}),
    });
  });
};
