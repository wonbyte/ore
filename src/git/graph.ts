// Comparing two commits' histories: their merge base, the commits only
// the head has (what a pull request adds) and how many only the base has.
//
// The walk is git's "paint down to common": both tips are painted, paint
// flows to parents newest commit first (by committer time), a commit that
// carries both paints is a common ancestor, and paint below a common
// ancestor is marked stale. The walk ends when only stale commits are
// left, plus a few steps of slack (git's "slop"), so stale paint still
// reaches commits whose timestamps are out of order. Parents that carry
// only stale paint and cannot be read (the boundary of a shallow import)
// end the walk there instead of failing it. The merge base is the newest common ancestor found; in
// a criss-cross history git may pick a different one of the candidates,
// which changes nothing for the comparisons ore makes.
//
// Reads go through the Artifacts binding, each step's parents in
// parallel, and are bounded: past MAX_GRAPH_COMMITS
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
const PAINT = FROM_BASE | FROM_HEAD;
// Stale commits processed after the last live one, so a commit dated
// earlier than its parent still receives stale paint.
const SLOP = 5;

// Commits waiting to pass their paint on, newest first (a binary heap
// keyed on committer time).
class Queue<C extends GraphCommit> {
  readonly #heap: C[] = [];
  readonly #members = new Set<string>();

  get size(): number {
    return this.#heap.length;
  }

  has(hash: string): boolean {
    return this.#members.has(hash);
  }

  entries(): readonly C[] {
    return this.#heap;
  }

  push(commit: C): void {
    if (this.#members.has(commit.hash)) return;
    this.#members.add(commit.hash);
    const heap = this.#heap;
    heap.push(commit);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if ((heap[parent] as C).committedAt >= commit.committedAt) break;
      heap[index] = heap[parent] as C;
      index = parent;
    }
    heap[index] = commit;
  }

  pop(): C | undefined {
    const heap = this.#heap;
    const top = heap[0];
    if (top === undefined) return undefined;
    this.#members.delete(top.hash);
    const last = heap.pop() as C;
    if (heap.length > 0) {
      let index = 0;
      for (;;) {
        const left = 2 * index + 1;
        const right = left + 1;
        let largest = index;
        const at = (i: number) =>
          i < heap.length ? (heap[i] as C).committedAt : -Infinity;
        const value = (i: number) => (i === index ? last.committedAt : at(i));
        if (value(left) > value(largest)) largest = left;
        if (value(right) > value(largest)) largest = right;
        if (largest === index) break;
        heap[index] = heap[largest] as C;
        index = largest;
      }
      heap[index] = last;
    }
    return top;
  }
}

export async function compareCommits<C extends GraphCommit>(
  reader: GraphReader<C>,
  base: string,
  head: string,
  maxCommits = MAX_GRAPH_COMMITS,
): Promise<Comparison<C>> {
  const commits = new Map<string, C>();
  const flags = new Map<string, number>();
  const queue = new Queue<C>();
  const isLive = (hash: string) => ((flags.get(hash) ?? 0) & STALE) === 0;

  // Reads the commits not read yet; the hashes that could not be read.
  const load = async (hashes: readonly string[]): Promise<string[]> => {
    const missing: string[] = [];
    const wanted = hashes.filter((hash) => !commits.has(hash));
    for (let offset = 0; offset < wanted.length; offset += PARALLEL_READS) {
      const slice = wanted.slice(offset, offset + PARALLEL_READS);
      const read = await Promise.all(
        slice.map((hash) => reader.readCommit(hash)),
      );
      read.forEach((commit, index) => {
        if (commit === null) missing.push(slice[index] as string);
        else commits.set(commit.hash, commit);
      });
    }
    return missing;
  };

  const tips = base === head ? [base] : [base, head];
  const missingTip = (await load(tips))[0];
  if (missingTip !== undefined) return { kind: "unreadable", hash: missingTip };
  if (base === head)
    return { kind: "compared", mergeBase: base, ahead: [], behindBy: 0 };
  flags.set(base, FROM_BASE);
  flags.set(head, FROM_HEAD);
  queue.push(commits.get(base) as C);
  queue.push(commits.get(head) as C);

  let mergeBase: string | null = null;
  let slop = SLOP;
  while (queue.size > 0) {
    if (queue.entries().some((entry) => isLive(entry.hash))) slop = SLOP;
    else if (slop-- <= 0) break;
    if (commits.size > maxCommits) return { kind: "limit" };
    const commit = queue.pop() as C;
    let paint = (flags.get(commit.hash) ?? 0) & (PAINT | STALE);
    if ((paint & PAINT) === PAINT) {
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
    const missing = new Set(await load(next));
    for (const parent of next) {
      if (missing.has(parent)) {
        // Below a common ancestor the walk only spreads stale paint, so
        // the end of a shallow history is the end of the walk there.
        if (isLive(parent)) return { kind: "unreadable", hash: parent };
        continue;
      }
      queue.push(commits.get(parent) as C);
    }
  }

  const ahead: C[] = [];
  let behindBy = 0;
  for (const [hash, flag] of flags) {
    if ((flag & STALE) !== 0) continue;
    const commit = commits.get(hash);
    if (commit === undefined) continue;
    const side = flag & PAINT;
    if (side === FROM_HEAD) ahead.push(commit);
    else if (side === FROM_BASE) behindBy++;
  }
  ahead.sort((a, b) => b.committedAt - a.committedAt);
  return { kind: "compared", mergeBase, ahead, behindBy };
}
