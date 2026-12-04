// Searching a repository's files at a ref: a literal text, matched in
// file paths and in the lines of text files, read on demand from
// Artifacts (ore keeps no search index). Regular expressions are not
// taken, so a query costs no more than reading the files.
//
// One answer reads at most MAX_SEARCH_TREES trees and MAX_SEARCH_FILES
// files (MAX_SEARCH_BYTES in all, each at most MAX_SEARCH_FILE_BYTES);
// what it could not read is reported as `truncated`.

import { artifactsErrorCode } from "../artifacts/errors";
import { HttpError } from "../errors";
import { textLines } from "../git/diff";
import { json } from "../http";
import { entryType, parsePath, resolve, walk } from "./browse";
import { loadRepo, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";

export const MIN_QUERY = 2;
export const MAX_QUERY = 200;
const MAX_SEARCH_TREES = 500;
const MAX_SEARCH_FILES = 1000;
const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
// Files with matches listed, lines listed per file, and characters kept
// of a long line around its first match.
const MAX_RESULTS = 100;
const MAX_LINES_PER_FILE = 5;
const MAX_LINE_CHARS = 300;
// Blobs read at once.
const PARALLEL = 8;

interface LineMatch {
  // 1-based, as editors count.
  readonly line: number;
  readonly text: string;
}

interface FileResult {
  readonly path: string;
  readonly pathMatch: boolean;
  // Lines that match, the first MAX_LINES_PER_FILE of `count`.
  readonly lines: readonly LineMatch[];
  readonly count: number;
}

// A long line cut to MAX_LINE_CHARS around where the match starts.
function excerpt(line: string, at: number): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const start = Math.max(0, Math.min(at - 100, line.length - MAX_LINE_CHARS));
  return `${start > 0 ? "…" : ""}${line.slice(start, start + MAX_LINE_CHARS)}${
    start + MAX_LINE_CHARS < line.length ? "…" : ""
  }`;
}

// GET /api/repos/:owner/:name/search?q=&ref=&path=&case=: files under
// `path` (the whole tree by default) at `ref` (the default branch by
// default) whose path or lines hold `q`, ignoring case unless `case` is
// "sensitive". Files come in tree order (directories walked in name
// order), at most MAX_RESULTS of them.
export const search: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const params = context.url.searchParams;
  const query = params.get("q") ?? "";
  if (
    query.length < MIN_QUERY ||
    query.length > MAX_QUERY ||
    /[\n\r\0]/.test(query)
  )
    throw new HttpError(
      "unprocessable",
      `q must be ${MIN_QUERY} to ${MAX_QUERY} characters on one line`,
    );
  const caseMode = params.get("case");
  if (
    caseMode !== null &&
    caseMode !== "sensitive" &&
    caseMode !== "insensitive"
  )
    throw new HttpError(
      "unprocessable",
      "case must be sensitive or insensitive",
    );
  const sensitive = caseMode === "sensitive";
  const fold = (text: string) => (sensitive ? text : text.toLowerCase());
  const needle = fold(query);
  const under = parsePath(params.get("path"));

  return withArtifacts(context, repo, async (artifacts) => {
    const at = await resolve(context, repo, params.get("ref"));
    const start = await walk(artifacts, at.tree, under);
    if (start === null)
      throw new HttpError("not_found", `no ${under} at ${at.ref}`);

    // Every file under `under`, in order, within the tree budget.
    const files: { path: string; oid: string }[] = [];
    let trees = 0;
    let truncated = false;
    const visit = async (tree: string, prefix: string): Promise<void> => {
      if (trees >= MAX_SEARCH_TREES) {
        truncated = true;
        return;
      }
      trees += 1;
      const entries = await artifacts.readTree(tree);
      if (entries === null)
        throw new HttpError(
          "upstream_error",
          "repository storage could not read a tree",
          {},
          tree,
        );
      const sorted = [...entries].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const entry of sorted) {
        const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        const type = entryType(entry.mode);
        if (type === "tree") await visit(entry.hash, path);
        else if (type === "blob") files.push({ path, oid: entry.hash });
      }
    };
    if (entryType(start.mode) === "tree") await visit(start.oid, under);
    else if (entryType(start.mode) === "blob")
      files.push({ path: under, oid: start.oid });

    if (files.length > MAX_SEARCH_FILES) {
      files.length = MAX_SEARCH_FILES;
      truncated = true;
    }
    let bytes = 0;
    let read = 0;
    let skipped = 0;
    const found: (FileResult | null)[] = new Array<FileResult | null>(
      files.length,
    ).fill(null);
    // Lines of one file that hold the query.
    const scan = async (index: number): Promise<void> => {
      const file = files[index]!;
      const pathMatch = fold(file.path).includes(needle);
      let blob: Blob | null;
      try {
        blob = await artifacts.readBlob(file.oid);
      } catch (error) {
        if (artifactsErrorCode(error) !== "MEMORY_LIMIT") throw error;
        blob = null;
        skipped += 1;
      }
      const lines: LineMatch[] = [];
      let count = 0;
      if (
        blob !== null &&
        blob.size <= MAX_SEARCH_FILE_BYTES &&
        bytes + blob.size <= MAX_SEARCH_BYTES
      ) {
        bytes += blob.size;
        read += 1;
        const text = textLines(new Uint8Array(await blob.arrayBuffer()));
        for (const [n, line] of (text?.lines ?? []).entries()) {
          const where = fold(line).indexOf(needle);
          if (where === -1) continue;
          count += 1;
          if (lines.length < MAX_LINES_PER_FILE)
            lines.push({ line: n + 1, text: excerpt(line, where) });
        }
      } else if (blob !== null) {
        // Too large on its own, or past the answer's budget.
        skipped += 1;
        if (blob.size <= MAX_SEARCH_FILE_BYTES) truncated = true;
      }
      if (pathMatch || count > 0)
        found[index] = { path: file.path, pathMatch, lines, count };
    };
    // In order, a few at a time, until enough files have matched.
    let matched = 0;
    for (let next = 0; next < files.length && matched < MAX_RESULTS;) {
      const batch = files
        .slice(next, next + PARALLEL)
        .map((_, offset) => next + offset);
      await Promise.all(batch.map(scan));
      next += batch.length;
      matched = found.filter((result) => result !== null).length;
      if (matched >= MAX_RESULTS && next < files.length) truncated = true;
    }
    const results = found
      .filter((result): result is FileResult => result !== null)
      .slice(0, MAX_RESULTS);
    return json({
      ref: at.ref,
      commit: at.commit,
      query,
      path: under,
      caseSensitive: sensitive,
      results,
      truncated,
      // Files whose text was not searched (too large, or past the
      // budget); their paths still were.
      skipped,
      read,
    });
  });
};
