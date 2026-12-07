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
import { lineOrigins, textLines, type Lines } from "../git/diff";
import { MAX_BLAME_BYTES } from "../catalog/limits";
import { TREE_MODE } from "../git/objects";
import { json } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { withVerifications } from "./signatures";
import { commitOrNull, resolveRefName } from "./refs";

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

export function entryType(mode: string): EntryType {
  if (mode === TREE_MODE || mode === "040000") return "tree";
  if (mode === SYMLINK_MODE) return "symlink";
  if (mode === SUBMODULE_MODE) return "submodule";
  return "blob";
}

export function parsePath(raw: string | null): string {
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

export interface Resolved {
  readonly ref: string;
  readonly commit: string;
  readonly tree: string;
  // Whether the ref is a branch: the only kind a file can be written to.
  readonly branch: boolean;
}

// The commit and root tree a ref names.
export async function resolve(
  context: ApiContext,
  repo: RepoRecord,
  raw: string | null,
): Promise<Resolved> {
  // Commit ids are lowercase in git; an uppercase one means the same.
  const given = raw ?? repo.defaultBranch;
  const ref = /^[0-9a-fA-F]{40}$/.test(given) ? given.toLowerCase() : given;
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  const named = !/^[0-9a-f]{40}$/.test(ref);
  let oid = ref;
  let branch = false;
  if (named) {
    const found = await resolveRefName(context, repo, ref);
    if (found === null)
      throw new HttpError("not_found", `no branch, tag or commit ${ref}`);
    oid = found.oid;
    branch = found.ref.startsWith("refs/heads/");
  }
  // Null for a missing object or one that is not a commit (a tag of a
  // tree or a blob); a storage failure is a 502.
  const commit = await commitOrNull(context, repo, oid);
  if (commit === null)
    throw named
      ? new HttpError("unprocessable", `${ref} does not name a commit`)
      : new HttpError("not_found", `no commit ${ref}`);
  return { ref, commit: oid, tree: commit.treeHash, branch };
}

interface Found {
  readonly mode: string;
  readonly oid: string;
}

// The entry at `path` under `root` ("" is the root itself), or null.
export async function walk(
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
  const raw = search.get("ref");
  return withArtifacts(context, repo, async (artifacts) => {
    let at: Resolved;
    try {
      at = await resolve(context, repo, raw);
    } catch (error) {
      // The root of a repository whose default branch does not exist yet
      // (nothing pushed) is an empty listing, not a missing directory.
      if (
        raw === null &&
        path === "" &&
        error instanceof HttpError &&
        error.status === 404
      )
        return json({
          ref: repo.defaultBranch,
          branch: true,
          commit: null,
          path,
          oid: null,
          entries: [],
        });
      throw error;
    }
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
      branch: at.branch,
      commit: at.commit,
      path,
      oid: found.oid,
      entries: listed,
    });
  });
};

// Text is UTF-8 without a NUL in its first bytes. A byte order mark is
// kept, so the text is the file exactly.
function asText(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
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
    const at = await resolve(context, repo, search.get("ref"));
    const found = await walk(artifacts, at.tree, path);
    if (found === null)
      throw new HttpError("not_found", `no file ${path} at ${at.ref}`);
    const type = entryType(found.mode);
    if (type === "tree")
      throw new HttpError("unprocessable", `${path} is a directory`);
    const base = {
      ref: at.ref,
      branch: at.branch,
      commit: at.commit,
      path,
      oid: found.oid,
      type,
      mode: found.mode,
    };
    // A submodule is a commit of another repository: nothing to read.
    if (type === "submodule")
      return json({ ...base, size: null, binary: null });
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
    // Artifacts has no size-only read, so a large file is read whole (up
    // to its own memory limit) before it is reported as too large.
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

// ---- the history of one path ----------------------------------------------

// Commits read per request, and trees read for them (each distinct tree
// once): what bounds one page's work.
const HISTORY_SCAN = 200;
const HISTORY_TREE_READS = 100;
// The deepest path a history is kept for: one commit's comparison reads
// at most twice this many trees, so a page always gets past one commit.
export const MAX_HISTORY_DEPTH = 32;

// The commits on the first-parent line from `ref` that changed what is at
// `path` (a file or a directory: its mode or object changed, it appeared
// or it went), newest first, as `git log --first-parent -- <path>` lists
// them. A page reads at most HISTORY_SCAN commits and about
// HISTORY_TREE_READS trees; `next` is the commit to go on from (the first
// one not compared with its parent), or null at the root commit.
export async function pathHistory(
  context: ApiContext,
  repo: RepoRecord,
  ref: string,
  path: string,
  limit: number,
): Promise<Response> {
  const parts = path.split("/");
  if (parts.length > MAX_HISTORY_DEPTH)
    throw new HttpError(
      "unprocessable",
      `history is kept for paths up to ${MAX_HISTORY_DEPTH} levels deep`,
    );
  return withArtifacts(context, repo, async (artifacts) => {
    const log = await artifacts.log({ ref, limit: HISTORY_SCAN });
    const byHash = new Map(log.map((commit) => [commit.hash, commit]));
    // Only the one entry looked up in each tree is kept, not the tree:
    // a tree that did not change between commits is read once.
    const lookups = new Map<string, ArtifactsTreeEntry | null>();
    let reads = 0;
    const lookup = async (tree: string, name: string) => {
      const key = `${tree} ${name}`;
      const known = lookups.get(key);
      if (known !== undefined) return known;
      reads += 1;
      const entries = await artifacts.readTree(tree);
      if (entries === null)
        throw new HttpError(
          "upstream_error",
          "repository storage could not read a tree",
          {},
          tree,
        );
      const entry = entries.find((e) => e.name === name) ?? null;
      lookups.set(key, entry);
      return entry;
    };
    // What is at `path` under a root tree, as "mode oid", or null.
    const at = async (root: string): Promise<string | null> => {
      let current = root;
      for (const [index, part] of parts.entries()) {
        const entry = await lookup(current, part);
        if (entry === null) return null;
        if (index === parts.length - 1) return `${entry.mode} ${entry.hash}`;
        if (entryType(entry.mode) !== "tree") return null;
        current = entry.hash;
      }
      return null;
    };
    const commits: ArtifactsCommitMetadata[] = [];
    let commit = log[0];
    let next: string | null = null;
    // The entry in the commit being looked at, carried down the line so
    // each tree is walked once.
    let here = commit === undefined ? null : await at(commit.treeHash);
    while (commit !== undefined) {
      const parentHash = commit.parents[0];
      const parent =
        parentHash === undefined ? undefined : byHash.get(parentHash);
      if (
        parentHash !== undefined &&
        parent === undefined &&
        log.length >= HISTORY_SCAN &&
        commit !== log[0]
      ) {
        // The line leaves what this page read: the commit stays to be
        // compared on the next page, which starts from it.
        next = commit.hash;
        break;
      }
      if (
        parent !== undefined &&
        commit !== log[0] &&
        reads + parts.length > HISTORY_TREE_READS
      ) {
        // Comparing it could pass the page's reads: the next page does.
        next = commit.hash;
        break;
      }
      // A parent the log does not hold otherwise is missing (a shallow
      // import): the commit is compared with nothing, as a root is.
      const there = parent === undefined ? null : await at(parent.treeHash);
      if (here !== there) {
        commits.push(commit);
        if (commits.length >= limit) {
          next = parent?.hash ?? null;
          break;
        }
      }
      commit = parent;
      here = there;
    }
    return json({
      ref,
      path,
      commits: await withVerifications(context, repo, commits),
      next,
    });
  });
}

// ---- blame ------------------------------------------------------------------

// The largest file blamed (MAX_BLAME_BYTES), and what one answer may spend: commits read on
// the first-parent line, versions of the file read and compared, and
// tree entries looked up. Lines not traced back within them are given to
// the oldest commit reached, and the answer says it is not complete.
const BLAME_SCAN = 1000;
const BLAME_VERSIONS = 60;
const BLAME_TREE_READS = 400;
// Lines added and removed across all the diffs of one answer: what bounds
// its CPU and memory (each diff also stops at MAX_DIFF_EDITS).
const BLAME_EDITS = 6000;

interface BlameRange {
  // 1-based first line, as editors count.
  readonly start: number;
  readonly count: number;
  readonly commit: string;
}

// GET /api/repos/:owner/:name/blame?ref=&path=: who last changed each
// line of a text file, following the first-parent line from `ref` as
// `git blame --first-parent` does (renames are not followed). The answer
// holds the file's lines, ranges of consecutive lines from one commit,
// and those commits; `complete` is false when a bound stopped the walk.
export const getBlame: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const path = parsePath(search.get("path"));
  if (path === "") throw new HttpError("unprocessable", "path is required");
  const parts = path.split("/");
  if (parts.length > MAX_HISTORY_DEPTH)
    throw new HttpError(
      "unprocessable",
      `blame is kept for paths up to ${MAX_HISTORY_DEPTH} levels deep`,
    );
  return withArtifacts(context, repo, async (artifacts) => {
    const at = await resolve(context, repo, search.get("ref"));
    const found = await walk(artifacts, at.tree, path);
    if (found === null)
      throw new HttpError("not_found", `no file ${path} at ${at.ref}`);
    if (entryType(found.mode) !== "blob")
      throw new HttpError("unprocessable", `${path} is not a file`);

    let versions = 0;
    let edits = BLAME_EDITS;
    // A version's lines, or why there are none to follow.
    const readLines = async (
      oid: string,
    ): Promise<Lines | "too_large" | "not_text"> => {
      versions += 1;
      let blob: Blob | null;
      try {
        blob = await artifacts.readBlob(oid);
      } catch (error) {
        if (artifactsErrorCode(error) === "MEMORY_LIMIT") return "too_large";
        throw error;
      }
      if (blob === null)
        throw new HttpError(
          "upstream_error",
          "repository storage could not read a file",
          {},
          oid,
        );
      if (blob.size > MAX_BLAME_BYTES) return "too_large";
      return textLines(new Uint8Array(await blob.arrayBuffer())) ?? "not_text";
    };
    const text = await readLines(found.oid);
    if (typeof text === "string")
      throw new HttpError(
        "unprocessable",
        `only text files of at most ${MAX_BLAME_BYTES / 1024} KiB are blamed`,
      );

    const log = await artifacts.log({ ref: at.commit, limit: BLAME_SCAN });
    // The log starts at the commit just resolved; anything else is storage
    // trouble, not a history to report.
    if (log[0]?.hash !== at.commit)
      throw new HttpError(
        "upstream_error",
        "repository storage could not read the history",
        {},
        at.commit,
      );
    const byHash = new Map(log.map((commit) => [commit.hash, commit]));
    const lookups = new Map<string, ArtifactsTreeEntry | null>();
    let reads = 0;
    const lookup = async (tree: string, name: string) => {
      const key = `${tree} ${name}`;
      const known = lookups.get(key);
      if (known !== undefined) return known;
      reads += 1;
      const entries = await artifacts.readTree(tree);
      if (entries === null)
        throw new HttpError(
          "upstream_error",
          "repository storage could not read a tree",
          {},
          tree,
        );
      const entry = entries.find((e) => e.name === name) ?? null;
      lookups.set(key, entry);
      return entry;
    };
    // The file's blob under a root tree, or null where it is not a file.
    const blobAt = async (root: string): Promise<string | null> => {
      let current = root;
      for (const [index, part] of parts.entries()) {
        const entry = await lookup(current, part);
        if (entry === null) return null;
        if (index === parts.length - 1)
          return entryType(entry.mode) === "blob" ? entry.hash : null;
        if (entryType(entry.mode) !== "tree") return null;
        current = entry.hash;
      }
      return null;
    };

    const count = text.lines.length;
    // owner[i]: the commit line i (of the file at `ref`) came from;
    // position[i]: where that line is in the version being looked at.
    const owner: (string | null)[] = new Array<string | null>(count).fill(null);
    const position = Array.from({ length: count }, (_, i) => i);
    let open = count;
    let complete = true;
    let commit = log[0];
    let here: { oid: string; lines: Lines } = { oid: found.oid, lines: text };
    const claim = (hash: string, keep: (line: number) => number) => {
      for (let i = 0; i < count; i++) {
        if (owner[i] !== null) continue;
        const from = keep(position[i]!);
        if (from === -1) {
          owner[i] = hash;
          open -= 1;
        } else position[i] = from;
      }
    };
    while (commit !== undefined && open > 0) {
      const parentHash = commit.parents[0];
      const parent =
        parentHash === undefined ? undefined : byHash.get(parentHash);
      if (parent === undefined) {
        // A root commit, or a parent a shallow import lacks, added what is
        // left; a parent past what was read leaves the walk unfinished.
        if (parentHash !== undefined && log.length >= BLAME_SCAN)
          complete = false;
        claim(commit.hash, () => -1);
        break;
      }
      if (
        versions >= BLAME_VERSIONS ||
        reads + parts.length > BLAME_TREE_READS
      ) {
        complete = false;
        claim(commit.hash, () => -1);
        break;
      }
      const there = await blobAt(parent.treeHash);
      if (there === null) {
        // The file did not exist before this commit.
        claim(commit.hash, () => -1);
        break;
      }
      if (there !== here.oid) {
        const before = await readLines(there);
        if (before === "not_text") {
          // Text that replaced a binary file: every line is this commit's.
          claim(commit.hash, () => -1);
          break;
        }
        const origins =
          before === "too_large" || edits <= 0
            ? null
            : lineOrigins(before, here.lines, edits);
        if (before === "too_large" || origins === null) {
          // Too large or too different to follow: the rest stays here.
          complete = false;
          claim(commit.hash, () => -1);
          break;
        }
        const kept = origins.filter((origin) => origin !== -1).length;
        edits -= origins.length - kept + (before.lines.length - kept);
        claim(commit.hash, (line) => origins[line] ?? -1);
        here = { oid: there, lines: before };
      }
      commit = parent;
    }

    const ranges: BlameRange[] = [];
    for (let i = 0; i < count; i++) {
      const hash = owner[i] ?? at.commit;
      const last = ranges[ranges.length - 1];
      if (last !== undefined && last.commit === hash)
        ranges[ranges.length - 1] = { ...last, count: last.count + 1 };
      else ranges.push({ start: i + 1, count: 1, commit: hash });
    }
    const commits: Record<
      string,
      {
        readonly hash: string;
        readonly author: { readonly name: string; readonly email: string };
        readonly authoredAt: number;
        readonly summary: string;
      }
    > = {};
    for (const { commit: hash } of ranges) {
      if (commits[hash] !== undefined) continue;
      const meta = byHash.get(hash);
      commits[hash] = {
        hash,
        author: meta?.author ?? { name: "", email: "" },
        authoredAt: meta?.authoredAt ?? 0,
        summary: (meta?.message ?? "").split("\n")[0] ?? "",
      };
    }
    return json({
      ref: at.ref,
      commit: at.commit,
      path,
      complete,
      lines: text.lines,
      ranges,
      commits,
    });
  });
};
