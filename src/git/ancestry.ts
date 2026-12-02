// Is one commit an ancestor of another? Answered by walking the
// descendant's parents through the Artifacts binding, which decodes
// commits one at a time. A fast-forward push of n commits finds the old
// tip after n reads; a force push walks the new tip's whole history (or
// hits the limit) without finding it.
//
// The walk is breadth first by layers, reading each layer's commits in
// parallel, and bounded: past MAX_ANCESTRY_COMMITS the answer is "limit",
// which callers treat as a failure to verify. A legitimate push of more
// commits than that to a protected branch needs the rule's allowForcePush
// switched on for the occasion.

// "limit": the walk reached maxCommits without an answer. "unreadable": a
// commit on the way could not be read, so the graph is not what the push
// claimed. Callers treat both as "not verified".
export type Ancestry = "ancestor" | "not_ancestor" | "limit" | "unreadable";

export const MAX_ANCESTRY_COMMITS = 1000;
const PARALLEL_READS = 16;

export interface CommitReader {
  readCommit(hash: string): Promise<{ parents: string[] } | null>;
}

export async function isAncestor(
  repo: CommitReader,
  ancestor: string,
  descendant: string,
  maxCommits = MAX_ANCESTRY_COMMITS,
): Promise<Ancestry> {
  if (ancestor === descendant) return "ancestor";
  const seen = new Set<string>([descendant]);
  let frontier = [descendant];
  while (frontier.length > 0) {
    if (seen.size > maxCommits) return "limit";
    const next: string[] = [];
    for (let offset = 0; offset < frontier.length; offset += PARALLEL_READS) {
      const slice = frontier.slice(offset, offset + PARALLEL_READS);
      const commits = await Promise.all(
        slice.map((hash) => repo.readCommit(hash)),
      );
      for (const commit of commits) {
        // A commit the walk cannot read means the graph is not what the
        // push said it was; refuse to vouch for it.
        if (commit === null) return "unreadable";
        for (const parent of commit.parents) {
          if (parent === ancestor) return "ancestor";
          if (!seen.has(parent)) {
            seen.add(parent);
            next.push(parent);
          }
        }
      }
    }
    frontier = next;
  }
  return "not_ancestor";
}
