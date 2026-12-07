// Searching a repository's files at a ref: a literal text, matched in
// file paths and in the lines of text files. The default branch is
// answered from the code index (src/search/code.ts) once it has the
// branch's head and the text is long enough; otherwise the files are
// read on demand from Artifacts. Regular expressions are not taken, so a
// query costs no more than reading the files.
//
// One answer reads at most MAX_SEARCH_TREES trees and MAX_SEARCH_FILES
// files (MAX_SEARCH_BYTES in all, each at most MAX_SEARCH_FILE_BYTES);
// what it could not read is reported as `truncated`.

import { artifactsErrorCode } from "../artifacts/errors";
import { HttpError } from "../errors";
import { textLines } from "../git/diff";
import { json } from "../http";
import { entryType, parsePath, resolve, walk, type Resolved } from "./browse";
import { loadRepo, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { requestCodeIndex } from "../events/codeindex";
import { log } from "../log";
import {
  getCodeState,
  MIN_INDEXED_QUERY,
  searchCode,
  type CodeState,
} from "../search/code";

export const MIN_QUERY = 2;
export const MAX_QUERY = 200;
// Trees and files together stay well inside a Worker request's
// subrequests and leave Artifacts' request rate to git and pages.
const MAX_SEARCH_TREES = 200;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
// Files with matches listed, lines listed per file, and characters kept
// of a long line around its first match.
const MAX_RESULTS = 100;
const MAX_LINES_PER_FILE = 5;
const MAX_LINE_CHARS = 300;
// Blobs read at once: each is held whole while it is searched.
const PARALLEL = 4;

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
  // How many lines the file has, when its text was read.
  readonly lineCount?: number;
}

// Whether code unit `at` of `text` is the second half of a surrogate
// pair, which a cut must not separate from the first.
function midPair(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return at > 0 && code >= 0xdc00 && code <= 0xdfff;
}

// A long line cut to MAX_LINE_CHARS around `at`, where the match starts
// (an estimate when folding case changed the line's length).
function excerpt(line: string, at: number): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  let start = Math.max(0, Math.min(at - 100, line.length - MAX_LINE_CHARS));
  if (midPair(line, start)) start -= 1;
  let end = Math.min(line.length, start + MAX_LINE_CHARS);
  if (end < line.length && midPair(line, end)) end -= 1;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${
    end < line.length ? "…" : ""
  }`;
}

// The lines of a text that hold the needle: the first MAX_LINES_PER_FILE,
// and how many in all.
export function matchingLines(
  text: readonly string[],
  fold: (line: string) => string,
  needle: string,
): { lines: LineMatch[]; count: number } {
  const lines: LineMatch[] = [];
  let count = 0;
  for (const [n, line] of text.entries()) {
    const folded = fold(line);
    const where = folded.indexOf(needle);
    if (where === -1) continue;
    count += 1;
    if (lines.length < MAX_LINES_PER_FILE)
      lines.push({
        line: n + 1,
        text: excerpt(line, folded.length === line.length ? where : 0),
      });
  }
  return { lines, count };
}

// Index rows read per answer at most, and per query.
const INDEX_ROWS = 1000;
const INDEX_BATCH = 100;
// A sync is asked for when the index has been behind this long with no
// writer at work.
const STALE_MS = 60_000;

// Whether the index can answer for `commit`: its served build reflects
// that commit and is not being changed in place toward another.
export function indexServes(state: CodeState | null, commit: string): boolean {
  return (
    state !== null &&
    state.build !== null &&
    state.commit === commit &&
    (state.writing !== state.build || state.target === state.commit)
  );
}

// Whether the index is worth asking to catch up with `commit`.
export function indexBehind(
  state: CodeState | null,
  commit: string,
  now: number,
): boolean {
  if (state === null) return true;
  if (indexServes(state, commit)) return false;
  return state.leaseUntil <= now && now - state.updatedAt >= STALE_MS;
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

  const raw = params.get("ref");
  const answer = (
    at: { ref: string; commit: string | null },
    results: readonly FileResult[],
    counts: { truncated: boolean; skipped: number; read: number },
    indexed = false,
  ) =>
    json({
      ref: at.ref,
      commit: at.commit,
      query,
      path: under,
      caseSensitive: sensitive,
      results,
      ...counts,
      // Answered from the code index (src/search/code.ts), which reflects
      // this commit, rather than by reading files.
      indexed,
    });

  // A file's result from its path and lines, or null when neither holds
  // the query.
  const resultOf = (
    path: string,
    text: readonly string[] | null,
  ): FileResult | null => {
    // Below the directory searched: the part the caller chose says
    // nothing about one file.
    const relative =
      under === "" || path === under ? path : path.slice(under.length + 1);
    const pathMatch = fold(relative).includes(needle);
    const { lines, count } =
      text === null
        ? { lines: [], count: 0 }
        : matchingLines(text, fold, needle);
    return pathMatch || count > 0
      ? {
          path,
          pathMatch,
          lines,
          count,
          ...(text !== null ? { lineCount: text.length } : {}),
        }
      : null;
  };

  return withArtifacts(context, repo, async (artifacts) => {
    let at: Resolved;
    try {
      at = await resolve(context, repo, raw);
    } catch (error) {
      // Nothing pushed yet: nothing to find, as the tree page shows.
      if (
        raw === null &&
        under === "" &&
        error instanceof HttpError &&
        error.status === 404
      )
        return answer({ ref: repo.defaultBranch, commit: null }, [], {
          truncated: false,
          skipped: 0,
          read: 0,
        });
      throw error;
    }
    const start = await walk(artifacts, at.tree, under);
    if (start === null)
      throw new HttpError("not_found", `no ${under} at ${at.ref}`);

    // The default branch, when the index has its head: every indexed
    // file, not only those a scan reaches. Else the index is asked to
    // catch up, and the files are read.
    const db = context.env.SEARCH;
    if (
      db !== undefined &&
      at.branch &&
      at.ref === repo.defaultBranch &&
      [...query].length >= MIN_INDEXED_QUERY
    ) {
      try {
        let state = await getCodeState(db, repo.generation);
        if (state !== null && indexServes(state, at.commit)) {
          const results: FileResult[] = [];
          let rowsRead = 0;
          let truncated = state.truncated;
          for (;;) {
            // Each page reads only while the build still serves this
            // commit (the condition is in its statement), so no row comes
            // from a build in the middle of a change.
            const rows = await searchCode(
              db,
              query,
              { generation: repo.generation, under, commit: at.commit },
              rowsRead,
              INDEX_BATCH,
            );
            rowsRead += rows.length;
            for (const row of rows) {
              const result = resultOf(
                row.path,
                row.content === "" ? null : row.content.split("\n"),
              );
              if (result !== null) results.push(result);
            }
            if (results.length > MAX_RESULTS) {
              truncated = true;
              break;
            }
            if (rows.length < INDEX_BATCH) break;
            if (rowsRead >= INDEX_ROWS) {
              truncated = true;
              break;
            }
          }
          // A page cut short because a sync began changing the build
          // means rows may be missing: the files are read instead.
          const after = await getCodeState(db, repo.generation);
          if (after !== null && indexServes(after, at.commit))
            return answer(
              at,
              results.slice(0, MAX_RESULTS),
              { truncated, skipped: 0, read: rowsRead },
              true,
            );
          // Whether a sync is asked for turns on what the index is now.
          state = after;
        }
        if (indexBehind(state, at.commit, Date.now()))
          context.ctx.waitUntil(
            requestCodeIndex(context.env, repo).catch(() => {}),
          );
      } catch (error) {
        // The index is out of reach: the files are read instead.
        log("error", "code_index.unavailable", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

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
      let text: readonly string[] | null = null;
      if (bytes >= MAX_SEARCH_BYTES) {
        // The answer's reading budget is spent: paths only from here.
        skipped += 1;
        truncated = true;
      } else {
        let blob: Blob | null;
        let tooLarge = false;
        try {
          blob = await artifacts.readBlob(file.oid);
        } catch (error) {
          if (artifactsErrorCode(error) !== "MEMORY_LIMIT") throw error;
          blob = null;
          tooLarge = true;
          skipped += 1;
        }
        if (blob === null && !tooLarge)
          throw new HttpError(
            "upstream_error",
            "repository storage could not read a file",
            {},
            file.oid,
          );
        if (blob !== null && blob.size <= MAX_SEARCH_FILE_BYTES) {
          bytes += blob.size;
          read += 1;
          text =
            textLines(new Uint8Array(await blob.arrayBuffer()))?.lines ?? null;
        } else if (blob !== null) {
          // Too large to search on its own: its path still counts.
          skipped += 1;
        }
      }
      found[index] = resultOf(file.path, text);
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
    const all = found.filter((result): result is FileResult => result !== null);
    if (all.length > MAX_RESULTS) truncated = true;
    // `skipped`: files whose text was not searched (too large, or past
    // the budget); their paths still were.
    return answer(at, all.slice(0, MAX_RESULTS), { truncated, skipped, read });
  });
};
