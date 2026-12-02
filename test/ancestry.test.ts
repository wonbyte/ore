import { describe, expect, it } from "vitest";
import { isAncestor, type CommitReader } from "../src/git/ancestry";

// A commit graph as a map from commit to parents.
function graph(
  edges: Record<string, string[]>,
): CommitReader & { reads: number } {
  const reader = {
    reads: 0,
    async readCommit(hash: string) {
      reader.reads += 1;
      const parents = edges[hash];
      return parents === undefined ? null : { parents };
    },
  };
  return reader;
}

describe("ancestry", () => {
  it("finds a direct chain and a merge's second parent", async () => {
    // d -> c -> b -> a, plus m = merge(c, x), x -> a
    const g = graph({
      a: [],
      b: ["a"],
      c: ["b"],
      d: ["c"],
      x: ["a"],
      m: ["c", "x"],
    });
    expect(await isAncestor(g, "a", "d")).toBe("ancestor");
    expect(await isAncestor(g, "x", "m")).toBe("ancestor");
    expect(await isAncestor(g, "d", "d")).toBe("ancestor");
  });

  it("recognises a rewritten history", async () => {
    // Force push: new root n2 -> n1 replaces c -> b -> a.
    const g = graph({ a: [], b: ["a"], c: ["b"], n1: [], n2: ["n1"] });
    expect(await isAncestor(g, "c", "n2")).toBe("not_ancestor");
    // A reset to an older commit: b is not a descendant of c.
    expect(await isAncestor(g, "c", "b")).toBe("not_ancestor");
  });

  it("answers limit past the limit and unreadable at a missing commit", async () => {
    const edges: Record<string, string[]> = { root: [] };
    for (let i = 1; i <= 50; i++)
      edges[`c${i}`] = [i === 1 ? "root" : `c${i - 1}`];
    const g = graph(edges);
    expect(await isAncestor(g, "root", "c50", 10)).toBe("limit");
    expect(await isAncestor(g, "root", "c50", 100)).toBe("ancestor");
    expect(await isAncestor(graph({ top: ["gone"] }), "x", "top")).toBe(
      "unreadable",
    );
  });

  it("stops as soon as the ancestor is found", async () => {
    const edges: Record<string, string[]> = { root: [] };
    for (let i = 1; i <= 500; i++)
      edges[`c${i}`] = [i === 1 ? "root" : `c${i - 1}`];
    const g = graph(edges);
    expect(await isAncestor(g, "c498", "c500")).toBe("ancestor");
    expect(g.reads).toBeLessThanOrEqual(2);
  });
});
