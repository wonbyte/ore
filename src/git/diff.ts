// What changed between two trees: the files added, deleted or modified,
// found by walking both trees together and skipping every subtree whose
// id is unchanged, and a unified diff of each text file.
//
// Both halves are bounded so a large change answers with a partial list
// rather than an unbounded walk: at most MAX_DIFF_FILES files and
// MAX_TREE_READS tree reads, and no line diff for a file over
// MAX_PATCH_FILE_BYTES, a binary file, or a diff past MAX_DIFF_EDITS.
// Renames are not detected: a moved file is one deletion and one addition.

import { TREE_MODE } from "./objects";

export const MAX_DIFF_FILES = 300;
export const MAX_TREE_READS = 1000;
export const MAX_PATCH_FILE_BYTES = 512 * 1024;
export const MAX_DIFF_EDITS = 2000;
const CONTEXT_LINES = 3;

export interface TreeReader {
  readTree(
    hash: string,
  ): Promise<readonly { name: string; mode: string; hash: string }[] | null>;
}

export type ChangeStatus = "added" | "deleted" | "modified";

export interface FileChange {
  readonly path: string;
  readonly status: ChangeStatus;
  // Absent on the side where the file does not exist.
  readonly oldOid?: string;
  readonly newOid?: string;
  readonly oldMode?: string;
  readonly newMode?: string;
}

export interface TreeDiff {
  readonly files: FileChange[];
  // True when a bound cut the walk short: more files changed than listed.
  readonly truncated: boolean;
}

interface Entry {
  readonly name: string;
  readonly mode: string;
  readonly hash: string;
}

export async function diffTrees(
  reader: TreeReader,
  oldTree: string | null,
  newTree: string | null,
): Promise<TreeDiff> {
  const files: FileChange[] = [];
  let reads = 0;
  let truncated = false;

  const entries = async (hash: string | null): Promise<Entry[]> => {
    if (hash === null) return [];
    reads++;
    const read = await reader.readTree(hash);
    if (read === null) throw new Error(`tree ${hash} is missing`);
    return read.map((entry) => ({
      name: entry.name,
      mode: entry.mode,
      hash: entry.hash,
    }));
  };

  const add = (change: FileChange): boolean => {
    if (files.length >= MAX_DIFF_FILES) {
      truncated = true;
      return false;
    }
    files.push(change);
    return true;
  };

  // Every file under one side of a subtree that exists on that side only.
  const whole = async (
    hash: string,
    prefix: string,
    status: "added" | "deleted",
  ): Promise<void> => {
    if (truncated) return;
    if (reads >= MAX_TREE_READS) {
      truncated = true;
      return;
    }
    for (const entry of await entries(hash)) {
      const path = `${prefix}${entry.name}`;
      if (entry.mode === TREE_MODE) await whole(entry.hash, `${path}/`, status);
      else if (!add(side(path, status, entry))) return;
    }
  };

  const walk = async (
    oldHash: string | null,
    newHash: string | null,
    prefix: string,
  ): Promise<void> => {
    if (truncated || oldHash === newHash) return;
    if (reads + 2 > MAX_TREE_READS) {
      truncated = true;
      return;
    }
    const [before, after] = await Promise.all([
      entries(oldHash),
      entries(newHash),
    ]);
    const oldByName = new Map(before.map((entry) => [entry.name, entry]));
    const newByName = new Map(after.map((entry) => [entry.name, entry]));
    const names = [
      ...new Set([...oldByName.keys(), ...newByName.keys()]),
    ].sort();
    for (const name of names) {
      if (truncated) return;
      const path = `${prefix}${name}`;
      const was = oldByName.get(name);
      const now = newByName.get(name);
      if (
        was !== undefined &&
        now !== undefined &&
        was.hash === now.hash &&
        was.mode === now.mode
      )
        continue;
      const wasTree = was?.mode === TREE_MODE;
      const nowTree = now?.mode === TREE_MODE;
      if (wasTree && nowTree) {
        await walk(was!.hash, now!.hash, `${path}/`);
        continue;
      }
      // A file replaced by a directory (or the reverse) is a deletion of
      // one and an addition of the other.
      if (was !== undefined) {
        if (wasTree) await whole(was.hash, `${path}/`, "deleted");
        else if (now !== undefined && !nowTree) {
          if (
            !add({
              path,
              status: "modified",
              oldOid: was.hash,
              newOid: now.hash,
              oldMode: was.mode,
              newMode: now.mode,
            })
          )
            return;
          continue;
        } else if (!add(side(path, "deleted", was))) return;
      }
      if (now !== undefined) {
        if (nowTree) await whole(now.hash, `${path}/`, "added");
        else if (!add(side(path, "added", now))) return;
      }
    }
  };

  await walk(oldTree, newTree, "");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, truncated };
}

function side(
  path: string,
  status: "added" | "deleted",
  entry: Entry,
): FileChange {
  return status === "added"
    ? { path, status, newOid: entry.hash, newMode: entry.mode }
    : { path, status, oldOid: entry.hash, oldMode: entry.mode };
}

// ---- line diffs -------------------------------------------------------------

export type PatchResult =
  | {
      readonly kind: "patch";
      readonly patch: string;
      readonly additions: number;
      readonly deletions: number;
    }
  | { readonly kind: "binary" }
  | { readonly kind: "too_large" };

export interface Lines {
  readonly lines: readonly string[];
  // False when the text does not end with a newline.
  readonly endsWithNewline: boolean;
}

// Text as lines, or null for content that is not text: a NUL byte in the
// first 8000 bytes (git's test) or bytes that are not UTF-8.
export function textLines(bytes: Uint8Array): Lines | null {
  if (bytes.subarray(0, 8000).includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
  if (text.length === 0) return { lines: [], endsWithNewline: true };
  const endsWithNewline = text.endsWith("\n");
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split("\n");
  return { lines, endsWithNewline };
}

type Edit = {
  readonly op: " " | "-" | "+";
  readonly line: string;
  readonly last: boolean;
};

// The unified diff of two texts (null for a side that does not exist),
// with three lines of context, as `git diff` prints it after the header.
export function unifiedDiff(
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null,
): PatchResult {
  if (
    (oldBytes?.byteLength ?? 0) > MAX_PATCH_FILE_BYTES ||
    (newBytes?.byteLength ?? 0) > MAX_PATCH_FILE_BYTES
  )
    return { kind: "too_large" };
  const before =
    oldBytes === null
      ? { lines: [], endsWithNewline: true }
      : textLines(oldBytes);
  const after =
    newBytes === null
      ? { lines: [], endsWithNewline: true }
      : textLines(newBytes);
  if (before === null || after === null) return { kind: "binary" };
  const edits = diffLines(before, after);
  if (edits === null) return { kind: "too_large" };
  let additions = 0;
  let deletions = 0;
  for (const edit of edits) {
    if (edit.op === "+") additions++;
    else if (edit.op === "-") deletions++;
  }
  return { kind: "patch", patch: hunks(edits), additions, deletions };
}

// For each line of `after`, the index of the line of `before` it is kept
// from, or -1 for a line the change added; null past `maxEdits` lines
// added and removed. What blame follows from one version of a file to the
// one before.
export function lineOrigins(
  before: Lines,
  after: Lines,
  maxEdits = MAX_DIFF_EDITS,
): number[] | null {
  const edits = diffLines(before, after, maxEdits);
  if (edits === null) return null;
  const origins: number[] = [];
  let from = 0;
  for (const edit of edits) {
    if (edit.op === " ") origins.push(from++);
    else if (edit.op === "-") from++;
    else origins.push(-1);
  }
  return origins;
}

// Myers' O((N+M)D) diff on the lines between the common prefix and
// suffix. Null past `maxEdits` (at most MAX_DIFF_EDITS).
function diffLines(
  before: Lines,
  after: Lines,
  maxEdits = MAX_DIFF_EDITS,
): Edit[] | null {
  // The last line of a text without a final newline differs from the same
  // line with one; marking it keeps that difference visible to the diff.
  const mark = (text: Lines) =>
    text.lines.map((line, index) =>
      index === text.lines.length - 1 && !text.endsWithNewline
        ? `${line}\0`
        : line,
    );
  const a = mark(before);
  const b = mark(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const middle = myers(a.slice(start, endA), b.slice(start, endB), maxEdits);
  if (middle === null) return null;
  const edits: { op: Edit["op"]; line: string }[] = [
    ...a.slice(0, start).map((line) => ({ op: " " as const, line })),
    ...middle,
    ...a.slice(endA).map((line) => ({ op: " " as const, line })),
  ];
  return edits.map((edit) => ({
    op: edit.op,
    line: edit.line.endsWith("\0") ? edit.line.slice(0, -1) : edit.line,
    last: edit.line.endsWith("\0"),
  }));
}

function myers(
  a: readonly string[],
  b: readonly string[],
  maxEdits: number,
): { op: Edit["op"]; line: string }[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return [];
  const limit = Math.min(max, maxEdits, MAX_DIFF_EDITS);
  const offset = limit + 1;
  let v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d ||
        (k !== d &&
          (v[offset + k - 1] as number) < (v[offset + k + 1] as number))
          ? (v[offset + k + 1] as number)
          : (v[offset + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
    if (found >= 0) break;
  }
  if (found < 0) return null;
  // Walk back through the saved frontiers to recover the edit script.
  const out: { op: Edit["op"]; line: string }[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d] as Int32Array;
    const k = x - y;
    const down =
      k === -d ||
      (k !== d &&
        (previous[offset + k - 1] as number) <
          (previous[offset + k + 1] as number));
    const previousK = down ? k + 1 : k - 1;
    const previousX = previous[offset + previousK] as number;
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      out.push({ op: " ", line: a[x - 1] as string });
      x--;
      y--;
    }
    if (down) out.push({ op: "+", line: b[y - 1] as string });
    else out.push({ op: "-", line: a[x - 1] as string });
    x = previousX;
    y = previousY;
  }
  while (x > 0 && y > 0) {
    out.push({ op: " ", line: a[x - 1] as string });
    x--;
    y--;
  }
  return out.reverse();
}

function hunks(edits: readonly Edit[]): string {
  const changed = edits
    .map((edit, index) => (edit.op === " " ? -1 : index))
    .filter((index) => index >= 0);
  if (changed.length === 0) return "";
  // Group changes whose context would touch or overlap into one hunk.
  const groups: [number, number][] = [];
  for (const index of changed) {
    const lastGroup = groups[groups.length - 1];
    if (
      lastGroup !== undefined &&
      index - lastGroup[1] <= 2 * CONTEXT_LINES + 1
    )
      lastGroup[1] = index;
    else groups.push([index, index]);
  }
  // Line numbers before each edit, on both sides.
  const oldLine: number[] = [];
  const newLine: number[] = [];
  let o = 1;
  let n = 1;
  for (const edit of edits) {
    oldLine.push(o);
    newLine.push(n);
    if (edit.op !== "+") o++;
    if (edit.op !== "-") n++;
  }
  const out: string[] = [];
  for (const [first, last] of groups) {
    const from = Math.max(0, first - CONTEXT_LINES);
    const to = Math.min(edits.length - 1, last + CONTEXT_LINES);
    const slice = edits.slice(from, to + 1);
    const oldCount = slice.filter((edit) => edit.op !== "+").length;
    const newCount = slice.filter((edit) => edit.op !== "-").length;
    // git numbers an empty side from the line before it.
    const oldStart =
      oldCount === 0
        ? (oldLine[from] as number) - 1
        : (oldLine[from] as number);
    const newStart =
      newCount === 0
        ? (newLine[from] as number) - 1
        : (newLine[from] as number);
    out.push(
      `@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@`,
    );
    for (const edit of slice) {
      out.push(`${edit.op}${edit.line}`);
      if (edit.last) out.push("\\ No newline at end of file");
    }
  }
  return `${out.join("\n")}\n`;
}

function range(start: number, count: number): string {
  return count === 1 ? `${start}` : `${start},${count}`;
}
