// Comparing two commits' histories: their merge base, the commits only
// the head has (what a pull request adds) and how many only the base has.
//
// The walk is git's "paint down to common": both tips are painted, paint
// flows to parents newest commit first (by committer time), a commit that
// carries both paints is a common ancestor, and paint below a common
// ancestor is marked stale. The walk ends when only stale commits are
// left, so every commit only one side reaches has been visited and its
// paint is final. The merge base is the newest common ancestor found; in
// a criss-cross history git may pick a different one of the candidates,
// which changes nothing for the comparisons ore makes.
//
// Reads go through the Artifacts binding one commit at a time, a layer
// of the frontier in parallel, and are bounded: past MAX_GRAPH_COMMITS
// the answer is "limit".

export const MAX_GRAPH_COMMITS = 2000;
const PARALLEL_READS = 16;

export interface GraphCommit {
  readonly hash: string;
  readonly parents: readonly string[];
  readonly committedAt: number;
}

export interface GraphReader<C extends GraphCommit> {
  readCommit(hash: string): Promise<C | null>;
}

export type Comparison<C extends GraphCommit> =
  | {
      readonly kind: "compared";
      // Null when the histories share no commit.
      readonly mergeBase: string | null;
      // Commits reachable from the head and not from the base, newest
      // first.
      readonly ahead: readonly C[];
      // How many commits are reachable from the base and not the head.
      readonly behindBy: number;
    }
  | { readonly kind: "limit" }
  | { readonly kind: "unreadable"; readonly hash: string };

const FROM_BASE = 1;
const FROM_HEAD = 2;
const STALE = 4;
const COMMON = 8;

export async function compareCommits<C extends GraphCommit>(
  reader: GraphReader<C>,
  base: string,
  head: string,
  maxCommits = MAX_GRAPH_COMMITS,
): Promise<Comparison<C>> {
  const commits = new Map<string, C>();
  const flags = new Map<string, number>();
  // Commits waiting to pass their paint on, newest first.
  let queue: C[] = [];
  let missing: string | null = null;

  const load = async (hashes: readonly string[]): Promise<C[]> => {
    const wanted = hashes.filter((hash) => !commits.has(hash));
    for (let offset = 0; offset < wanted.length; offset += PARALLEL_READS) {
      const slice = wanted.slice(offset, offset + PARALLEL_READS);
      const read = await Promise.all(
        slice.map((hash) => reader.readCommit(hash)),
      );
      read.forEach((commit, index) => {
        if (commit === null) missing ??= slice[index] as string;
        else commits.set(commit.hash, commit);
      });
    }
    return hashes
      .map((hash) => commits.get(hash))
      .filter((commit): commit is C => commit !== undefined);
  };
  const enqueue = (entries: readonly C[]) => {
    queue.push(...entries);
    queue.sort((a, b) => b.committedAt - a.committedAt);
  };

  const tips = await load(base === head ? [base] : [base, head]);
  if (missing !== null) return { kind: "unreadable", hash: missing };
  if (base === head)
    return { kind: "compared", mergeBase: base, ahead: [], behindBy: 0 };
  flags.set(base, FROM_BASE);
  flags.set(head, FROM_HEAD);
  enqueue(tips);

  let mergeBase: string | null = null;
  while (
    queue.some((commit) => ((flags.get(commit.hash) ?? 0) & STALE) === 0)
  ) {
    if (commits.size > maxCommits) return { kind: "limit" };
    const commit = queue.shift() as C;
    let paint = (flags.get(commit.hash) ?? 0) & (FROM_BASE | FROM_HEAD | STALE);
    if ((paint & (FROM_BASE | FROM_HEAD)) === (FROM_BASE | FROM_HEAD)) {
      const current = flags.get(commit.hash) ?? 0;
      if ((current & COMMON) === 0) {
        flags.set(commit.hash, current | COMMON);
        mergeBase ??= commit.hash;
      }
      paint |= STALE;
    }
    const next: string[] = [];
    for (const parent of commit.parents) {
      const current = flags.get(parent) ?? 0;
      if ((current & paint) === paint) continue;
      flags.set(parent, current | paint);
      next.push(parent);
    }
    const parents = await load(next);
    if (missing !== null) return { kind: "unreadable", hash: missing };
    // A parent already waiting keeps its place; its paint just grew.
    const waiting = new Set(queue.map((entry) => entry.hash));
    enqueue(parents.filter((parent) => !waiting.has(parent.hash)));
    queue = queue.filter(
      (entry, index, all) =>
        all.findIndex((other) => other.hash === entry.hash) === index,
    );
  }

  const ahead: C[] = [];
  let behindBy = 0;
  for (const [hash, flag] of flags) {
    const side = flag & (FROM_BASE | FROM_HEAD);
    if ((flag & STALE) !== 0) continue;
    const commit = commits.get(hash);
    if (commit === undefined) continue;
    if (side === FROM_HEAD) ahead.push(commit);
    else if (side === FROM_BASE) behindBy++;
  }
  ahead.sort((a, b) => b.committedAt - a.committedAt);
  return { kind: "compared", mergeBase, ahead, behindBy };
}
