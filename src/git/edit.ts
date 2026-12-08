// Editing files in a tree without a checkout: look a path up, and write
// new trees with some files' blobs replaced. Only the trees on the path
// to a changed file are rewritten; every other entry is reused by id.

import { tree, TREE_MODE, type GitObject } from "./objects";

export interface EditReader {
  readTree(
    hash: string,
  ): Promise<readonly { name: string; mode: string; hash: string }[] | null>;
}

export interface Entry {
  readonly mode: string;
  readonly hash: string;
}

// Regular files, executable or not: the only entries an edit replaces.
export const FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

async function entries(
  reader: EditReader,
  hash: string,
): Promise<readonly { name: string; mode: string; hash: string }[]> {
  const read = await reader.readTree(hash);
  if (read === null) throw new Error(`tree ${hash} is missing`);
  return read;
}

// The entry at `path` ("dir/file"), or null when there is none.
export async function lookup(
  reader: EditReader,
  root: string,
  path: string,
): Promise<Entry | null> {
  const parts = path.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) {
    const entry = (await entries(reader, current)).find(
      (candidate) => candidate.name === part,
    );
    if (entry === undefined) return null;
    if (index === parts.length - 1)
      return { mode: entry.mode, hash: entry.hash };
    if (entry.mode !== TREE_MODE) return null;
    current = entry.hash;
  }
  return null;
}

// A new root tree with each path in `edits` pointing at its new blob,
// or removed where the edit is null (a directory left empty goes too, as
// git keeps no empty trees). Every path must name an existing regular
// file, whose mode is kept; with `create`, a path that does not exist is
// added as a regular file (with the directories it needs).
export async function replaceFiles(
  reader: EditReader,
  root: string,
  edits: ReadonlyMap<string, string | null>,
  create = false,
): Promise<{
  tree: string;
  objects: GitObject[];
  // Directories removed for being left empty ("dir/sub").
  dropped: string[];
}> {
  const objects: GitObject[] = [];
  const dropped: string[] = [];
  // A null hash is a directory that does not exist yet; null comes back
  // for a directory left empty (never the root).
  const rewrite = async (
    hash: string | null,
    changes: ReadonlyMap<string, string | null>,
    prefix: string,
  ): Promise<string | null> => {
    const here = new Map<string, string | null>();
    const below = new Map<string, Map<string, string | null>>();
    for (const [path, blob] of changes) {
      const slash = path.indexOf("/");
      if (slash === -1) here.set(path, blob);
      else {
        const dir = path.slice(0, slash);
        const group = below.get(dir) ?? new Map<string, string | null>();
        group.set(path.slice(slash + 1), blob);
        below.set(dir, group);
      }
    }
    const current = hash === null ? [] : await entries(reader, hash);
    const next = [];
    for (const entry of current) {
      const group = below.get(entry.name);
      if (here.has(entry.name)) {
        // A directory every file of which goes in this same edit may
        // become a file of that name.
        if (
          create &&
          entry.mode === TREE_MODE &&
          group !== undefined &&
          here.get(entry.name) !== null
        ) {
          const oid = await rewrite(
            entry.hash,
            group,
            `${prefix}${entry.name}/`,
          );
          if (oid !== null)
            throw new Error(`${prefix}${entry.name} is not a regular file`);
          dropped.push(`${prefix}${entry.name}`);
          below.delete(entry.name);
          // Left in `here`: created as a file below.
          continue;
        }
        if (!FILE_MODES.has(entry.mode))
          throw new Error(`${prefix}${entry.name} is not a regular file`);
        const blob = here.get(entry.name) ?? null;
        if (blob !== null)
          next.push({ name: entry.name, mode: entry.mode, oid: blob });
        here.delete(entry.name);
      } else if (group !== undefined) {
        if (entry.mode !== TREE_MODE)
          throw new Error(`${prefix}${entry.name} is not a directory`);
        const oid = await rewrite(entry.hash, group, `${prefix}${entry.name}/`);
        if (oid !== null)
          next.push({ name: entry.name, mode: entry.mode, oid });
        else dropped.push(`${prefix}${entry.name}`);
        below.delete(entry.name);
      } else next.push({ name: entry.name, mode: entry.mode, oid: entry.hash });
    }
    // What is left names nothing that exists: only files to create.
    for (const [name, blob] of here) {
      if (!create || blob === null)
        throw new Error(`${prefix}${name} does not exist`);
      next.push({ name, mode: "100644", oid: blob });
    }
    for (const [name, group] of below) {
      if (!create) throw new Error(`${prefix}${name} does not exist`);
      const oid = await rewrite(null, group, `${prefix}${name}/`);
      if (oid !== null) next.push({ name, mode: TREE_MODE, oid });
    }
    if (next.length === 0 && prefix !== "") return null;
    const object = await tree(next);
    if (object.oid !== hash) objects.push(object);
    return object.oid;
  };
  const rootTree = await rewrite(root, edits, "");
  // The root is never dropped: an empty one is still a tree.
  return { tree: rootTree as string, objects, dropped };
}

// Replaces whole lines of a file's bytes. Each edit names a 1-based line
// and the text to put there: lines joined with the file's line ending,
// or null to delete the line. Edits must name distinct lines that exist.
export function replaceLines(
  bytes: Uint8Array,
  edits: readonly { line: number; text: string | null }[],
): Uint8Array {
  // Each line as [start, end of content, end including its ending].
  const lines: [number, number, number][] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 10) continue;
    const contentEnd =
      index > start && bytes[index - 1] === 13 ? index - 1 : index;
    lines.push([start, contentEnd, index + 1]);
    start = index + 1;
  }
  if (start < bytes.length) lines.push([start, bytes.length, bytes.length]);
  const encoder = new TextEncoder();
  const sorted = [...edits].sort((a, b) => b.line - a.line);
  const parts: Uint8Array[] = [];
  let tail = bytes.length;
  for (const [index, edit] of sorted.entries()) {
    if (index > 0 && (sorted[index - 1] as { line: number }).line === edit.line)
      throw new RangeError(`line ${edit.line} is edited twice`);
    const span = lines[edit.line - 1];
    if (span === undefined)
      throw new RangeError(`line ${edit.line} is past the end of the file`);
    const [lineStart, contentEnd, lineEnd] = span;
    parts.push(bytes.subarray(lineEnd, tail));
    if (edit.text !== null) {
      const ending = bytes.subarray(contentEnd, lineEnd);
      // The line's own ending, or (on a last line without one) the
      // file's first.
      const sample =
        ending.length > 0
          ? ending
          : lines[0] !== undefined
            ? bytes.subarray(lines[0][1], lines[0][2])
            : ending;
      const eol = sample.length === 2 ? "\r\n" : "\n";
      const text = edit.text
        .replace(/\r?\n$/, "")
        .split(/\r?\n/)
        .join(eol);
      parts.push(ending);
      parts.push(encoder.encode(text));
    }
    tail = lineStart;
  }
  parts.push(bytes.subarray(0, tail));
  parts.reverse();
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
