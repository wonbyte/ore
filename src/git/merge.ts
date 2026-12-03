// A three-way merge of trees, file by file: for every path, a side that
// left it as the merge base had it takes the other side's version, and
// two sides that agree need no choice. A path both sides changed in
// different ways is a conflict; ore does not merge the lines inside a
// file, so the caller reports the conflicting paths and the user merges
// them locally. Subtrees that both sides changed are merged recursively,
// and only those produce new tree objects; everything else is reused by id.

import {
  gitObject,
  tree,
  TREE_MODE,
  type GitObject,
  type TreeEntry,
} from "./objects";

export const MAX_MERGE_TREE_READS = 1000;
export const MAX_CONFLICTS = 100;

export interface MergeReader {
  readTree(
    hash: string,
  ): Promise<readonly { name: string; mode: string; hash: string }[] | null>;
}

export type TreeMerge =
  | {
      readonly kind: "merged";
      readonly tree: string;
      // New tree objects to send with the merge commit.
      readonly objects: readonly GitObject[];
    }
  | { readonly kind: "conflict"; readonly paths: readonly string[] }
  | { readonly kind: "limit" };

interface Entry {
  readonly mode: string;
  readonly hash: string;
}

// The three-way choice for one field: the side that changed it, or null
// when both changed it differently.
function pick(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  return null;
}

const same = (a: Entry | undefined, b: Entry | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.mode === b.mode &&
    a.hash === b.hash);

export async function mergeTrees(
  reader: MergeReader,
  base: string | null,
  ours: string,
  theirs: string,
): Promise<TreeMerge> {
  const objects: GitObject[] = [];
  const conflicts: string[] = [];
  let reads = 0;

  const entries = async (hash: string | null): Promise<Map<string, Entry>> => {
    if (hash === null) return new Map();
    reads++;
    const read = await reader.readTree(hash);
    if (read === null) throw new Error(`tree ${hash} is missing`);
    return new Map(
      read.map((entry) => [entry.name, { mode: entry.mode, hash: entry.hash }]),
    );
  };

  // The merged tree's id, or null when a conflict or the bound stopped it.
  const merge = async (
    baseHash: string | null,
    ourHash: string,
    theirHash: string,
    prefix: string,
  ): Promise<string | null> => {
    if (ourHash === theirHash || theirHash === baseHash) return ourHash;
    if (ourHash === baseHash) return theirHash;
    if (reads + 3 > MAX_MERGE_TREE_READS) return null;
    const [b, o, t] = await Promise.all([
      entries(baseHash),
      entries(ourHash),
      entries(theirHash),
    ]);
    const result: TreeEntry[] = [];
    let complete = true;
    for (const name of new Set([...b.keys(), ...o.keys(), ...t.keys()])) {
      const was = b.get(name);
      const mine = o.get(name);
      const other = t.get(name);
      let chosen: Entry | undefined;
      if (same(mine, other) || same(other, was)) chosen = mine;
      else if (same(mine, was)) chosen = other;
      else if (mine?.mode === TREE_MODE && other?.mode === TREE_MODE) {
        const merged = await merge(
          was?.mode === TREE_MODE ? was.hash : null,
          mine.hash,
          other.hash,
          `${prefix}${name}/`,
        );
        if (merged === null) {
          complete = false;
          continue;
        }
        if (merged === EMPTY) continue;
        chosen = { mode: TREE_MODE, hash: merged };
      } else if (
        was !== undefined &&
        mine !== undefined &&
        other !== undefined &&
        pick(was.mode, mine.mode, other.mode) !== null &&
        pick(was.hash, mine.hash, other.hash) !== null
      ) {
        // One side changed the mode (chmod +x), the other the content.
        chosen = {
          mode: pick(was.mode, mine.mode, other.mode) as string,
          hash: pick(was.hash, mine.hash, other.hash) as string,
        };
      } else {
        if (conflicts.length < MAX_CONFLICTS)
          conflicts.push(`${prefix}${name}`);
        complete = false;
        continue;
      }
      if (chosen !== undefined)
        result.push({ name, mode: chosen.mode, oid: chosen.hash });
    }
    if (!complete) return null;
    // An empty directory cannot exist in git: a merge that empties one
    // drops it from its parent.
    if (result.length === 0) return EMPTY;
    const object = await tree(result);
    if (object.oid !== ourHash && object.oid !== theirHash)
      objects.push(object);
    return object.oid;
  };

  const merged = await merge(base, ours, theirs, "");
  if (conflicts.length > 0)
    return { kind: "conflict", paths: conflicts.sort() };
  if (merged === null) return { kind: "limit" };
  if (merged === EMPTY) {
    const empty = await gitObject("tree", new Uint8Array());
    return { kind: "merged", tree: empty.oid, objects: [empty] };
  }
  return { kind: "merged", tree: merged, objects };
}

// Marks a subtree the merge emptied; its parent leaves it out.
const EMPTY = "";
