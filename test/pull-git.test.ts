// The git pieces pull requests are built on, against in-memory objects:
// writing trees and commits, comparing histories, diffing trees and
// lines, and the file-level three-way merge.

import { describe, expect, it } from "vitest";
import { diffTrees, unifiedDiff } from "../src/git/diff";
import { compareCommits, type GraphCommit } from "../src/git/graph";
import { mergeTrees } from "../src/git/merge";
import {
  commit,
  gitObject,
  packfile,
  tree,
  TREE_MODE,
} from "../src/git/objects";

const text = (value: string) => new TextEncoder().encode(value);

// A store of trees that reads like the Artifacts binding.
class Trees {
  readonly #trees = new Map<
    string,
    { name: string; mode: string; hash: string }[]
  >();
  reads = 0;

  async readTree(hash: string) {
    this.reads++;
    return this.#trees.get(hash) ?? null;
  }

  // Builds nested trees from { path: contentId }; returns the root id.
  async build(files: Record<string, string>): Promise<string> {
    const root: Record<string, unknown> = {};
    for (const [path, id] of Object.entries(files)) {
      const parts = path.split("/");
      let node = root;
      for (const part of parts.slice(0, -1))
        node = (node[part] ??= {}) as Record<string, unknown>;
      node[parts[parts.length - 1] as string] = id;
    }
    const write = async (node: Record<string, unknown>): Promise<string> => {
      const entries = [];
      for (const [name, value] of Object.entries(node)) {
        if (typeof value === "string")
          entries.push({ name, mode: "100644", oid: value });
        else
          entries.push({
            name,
            mode: TREE_MODE,
            oid: await write(value as Record<string, unknown>),
          });
      }
      const object = await tree(entries);
      this.#trees.set(
        object.oid,
        entries.map((entry) => ({
          name: entry.name,
          mode: entry.mode,
          hash: entry.oid,
        })),
      );
      return object.oid;
    };
    return write(root);
  }
}

const id = (n: number) => n.toString(16).padStart(40, "0");

describe("writing objects", () => {
  it("name the empty tree as git does", async () => {
    expect((await tree([])).oid).toBe(
      "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    );
  });

  it("sort a subtree as if its name ended in a slash", async () => {
    const blob = await gitObject("blob", text("x\n"));
    // "a.b" (0x2e) sorts before "a/" (0x2f) but after a file named "a".
    const written = await tree([
      { name: "a", mode: TREE_MODE, oid: blob.oid },
      { name: "a.b", mode: "100644", oid: blob.oid },
    ]);
    const decoded = new TextDecoder("latin1").decode(written.content);
    expect(decoded.indexOf("a.b")).toBeLessThan(decoded.indexOf("40000 a\0"));
  });

  it("encode a commit as git does", async () => {
    // `git hash-object -t commit` of the same text gives this id.
    const object = await commit({
      tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      parents: [],
      author: { name: "A", email: "a@example.com", at: 1_700_000_000 },
      committer: { name: "A", email: "a@example.com", at: 1_700_000_000 },
      message: "first",
    });
    expect(new TextDecoder().decode(object.content)).toBe(
      "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n" +
        "author A <a@example.com> 1700000000 +0000\n" +
        "committer A <a@example.com> 1700000000 +0000\n\nfirst\n",
    );
    expect(object.oid).toBe("f5fc6ed24119b8dedc02118b526d0c04e7beb38a");
  });

  it("strip delimiters from names and emails", async () => {
    const object = await commit({
      tree: id(1),
      parents: [id(2)],
      author: { name: "Eve <x>", email: "e@x\n", at: 1 },
      committer: { name: "C", email: "", at: 1 },
      message: "m",
    });
    expect(new TextDecoder().decode(object.content)).toContain(
      "author Eve x <e@x> 1 +0000\ncommitter C <> 1 +0000",
    );
  });

  it("frame a pack with its object count and checksum", async () => {
    const pack = await packfile([await tree([])]);
    expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe("PACK");
    expect(new DataView(pack.buffer).getUint32(8)).toBe(1);
    expect(pack.byteLength).toBeGreaterThan(32);
  });
});

describe("comparing histories", () => {
  // Commits by name, each with parents and a time that grows with its
  // position, as a real history would.
  function graph(edges: Record<string, string[]>) {
    const names = Object.keys(edges);
    const commits = new Map<string, GraphCommit>(
      names.map((name, index) => [
        name,
        { hash: name, parents: edges[name] as string[], committedAt: index },
      ]),
    );
    return { readCommit: async (hash: string) => commits.get(hash) ?? null };
  }

  it("find the fork point and the commits each side added", async () => {
    // a - b - c (base)
    //      \- d - e (head)
    const reader = graph({ a: [], b: ["a"], c: ["b"], d: ["b"], e: ["d"] });
    const result = await compareCommits(reader, "c", "e");
    expect(result).toMatchObject({
      kind: "compared",
      mergeBase: "b",
      behindBy: 1,
    });
    if (result.kind === "compared")
      expect(result.ahead.map((entry) => entry.hash)).toEqual(["e", "d"]);
  });

  it("see a head that contains the base as a fast-forward", async () => {
    const reader = graph({ a: [], b: ["a"], c: ["b"] });
    expect(await compareCommits(reader, "a", "c")).toMatchObject({
      mergeBase: "a",
      behindBy: 0,
    });
  });

  it("see a head already merged into the base as adding nothing", async () => {
    // a - b ------ m (base merged d)
    //  \- d -----/
    const reader = graph({ a: [], b: ["a"], d: ["a"], m: ["b", "d"] });
    const result = await compareCommits(reader, "m", "d");
    expect(result).toMatchObject({ mergeBase: "d", ahead: [], behindBy: 2 });
  });

  it("count a side branch the head merged in as the head's", async () => {
    // a - b (base); a - s, a - h - m(h, s) (head)
    const reader = graph({
      a: [],
      b: ["a"],
      s: ["a"],
      h: ["a"],
      m: ["h", "s"],
    });
    const result = await compareCommits(reader, "b", "m");
    if (result.kind !== "compared") throw new Error(result.kind);
    expect(result.mergeBase).toBe("a");
    expect(result.ahead.map((entry) => entry.hash).sort()).toEqual([
      "h",
      "m",
      "s",
    ]);
  });

  it("stop at the boundary of a shallow history below the merge base", async () => {
    // b's parent was never imported (a depth-limited import).
    const reader = graph({ b: ["gone"], c: ["b"], d: ["b"] });
    expect(await compareCommits(reader, "c", "d")).toMatchObject({
      kind: "compared",
      mergeBase: "b",
      behindBy: 1,
    });
  });

  it("let stale paint reach commits with out-of-order timestamps", async () => {
    // h merges x and c; b builds on c; c -> d -> x. x carries a newer
    // time than its descendants c and d, so it is visited before the
    // stale paint from c gets to it through d.
    const commits: Record<string, GraphCommit> = {
      b: { hash: "b", parents: ["c"], committedAt: 30 },
      h: { hash: "h", parents: ["x", "c"], committedAt: 29 },
      x: { hash: "x", parents: [], committedAt: 20 },
      c: { hash: "c", parents: ["d"], committedAt: 10 },
      d: { hash: "d", parents: ["x"], committedAt: 5 },
    };
    const reader = {
      readCommit: async (hash: string) => commits[hash] ?? null,
    };
    const result = await compareCommits(reader, "b", "h");
    if (result.kind !== "compared") throw new Error(result.kind);
    expect(result.ahead.map((entry) => entry.hash)).toEqual(["h"]);
    expect(result.behindBy).toBe(1);
  });

  it("report unrelated histories, missing commits and the bound", async () => {
    expect(
      await compareCommits(graph({ a: [], b: [] }), "a", "b"),
    ).toMatchObject({
      mergeBase: null,
    });
    expect(
      await compareCommits(graph({ a: ["gone"] }), "a", "a"),
    ).toMatchObject({
      kind: "compared",
    });
    expect(
      await compareCommits(graph({ b: ["gone"], c: [] }), "c", "b"),
    ).toEqual({
      kind: "unreadable",
      hash: "gone",
    });
    const long: Record<string, string[]> = { c0: [] };
    for (let n = 1; n < 50; n++) long[`c${n}`] = [`c${n - 1}`];
    long["x"] = [];
    expect(await compareCommits(graph(long), "x", "c49", 10)).toEqual({
      kind: "limit",
    });
  });
});

describe("diffing", () => {
  it("list files added, deleted and modified, skipping unchanged subtrees", async () => {
    const trees = new Trees();
    const shared: Record<string, string> = {};
    for (let n = 0; n < 20; n++) shared[`lib/deep/f${n}`] = id(n + 100);
    const before = await trees.build({
      ...shared,
      "a.txt": id(1),
      "gone.txt": id(2),
    });
    const after = await trees.build({
      ...shared,
      "a.txt": id(3),
      "new/b.txt": id(4),
    });
    trees.reads = 0;
    const diff = await diffTrees(trees, before, after);
    expect(diff.truncated).toBe(false);
    expect(diff.files.map((file) => [file.path, file.status])).toEqual([
      ["a.txt", "modified"],
      ["gone.txt", "deleted"],
      ["new/b.txt", "added"],
    ]);
    // Both roots and the new directory; lib/ is never opened.
    expect(trees.reads).toBe(3);
  });

  it("print a unified diff with context and line numbers", () => {
    const before = text(
      "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n",
    );
    const after = text(
      "one\ntwo\nthree\nFOUR\nfive\nsix\nseven\neight\nnine\nten\n",
    );
    const result = unifiedDiff(before, after);
    expect(result).toEqual({
      kind: "patch",
      additions: 2,
      deletions: 1,
      patch:
        "@@ -1,9 +1,10 @@\n one\n two\n three\n-four\n+FOUR\n five\n six\n seven\n eight\n nine\n+ten\n",
    });
  });

  it("split distant changes into separate hunks", () => {
    const lines = Array.from({ length: 30 }, (_, n) => `l${n}`);
    const changed = [...lines];
    changed[2] = "X";
    changed[25] = "Y";
    const result = unifiedDiff(
      text(`${lines.join("\n")}\n`),
      text(`${changed.join("\n")}\n`),
    );
    if (result.kind !== "patch") throw new Error(result.kind);
    expect(result.patch.match(/^@@/gm)).toHaveLength(2);
    expect(result.patch).toContain("@@ -1,6 +1,6 @@");
    expect(result.patch).toContain("@@ -23,7 +23,7 @@");
  });

  it("show added and deleted files and a missing final newline", () => {
    expect(unifiedDiff(null, text("a\nb\n"))).toMatchObject({
      patch: "@@ -0,0 +1,2 @@\n+a\n+b\n",
    });
    expect(unifiedDiff(text("a\n"), null)).toMatchObject({
      patch: "@@ -1 +0,0 @@\n-a\n",
    });
    expect(unifiedDiff(text("a\nb"), text("a\nb\n"))).toMatchObject({
      patch: "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n",
    });
  });

  it("decline binary and oversized content", () => {
    expect(unifiedDiff(new Uint8Array([0, 1, 2]), text("a\n"))).toEqual({
      kind: "binary",
    });
    expect(unifiedDiff(new Uint8Array([0xff, 0xfe]), null)).toEqual({
      kind: "binary",
    });
    expect(unifiedDiff(new Uint8Array(600 * 1024).fill(97), null)).toEqual({
      kind: "too_large",
    });
  });
});

describe("merging trees", () => {
  it("take each side's changes to different files", async () => {
    const trees = new Trees();
    const base = await trees.build({
      "a.txt": id(1),
      "src/x.ts": id(2),
      "src/y.ts": id(3),
    });
    const ours = await trees.build({
      "a.txt": id(10),
      "src/x.ts": id(2),
      "src/y.ts": id(3),
    });
    const theirs = await trees.build({
      "a.txt": id(1),
      "src/x.ts": id(20),
      "src/y.ts": id(3),
      "b.txt": id(4),
    });
    const expected = await trees.build({
      "a.txt": id(10),
      "src/x.ts": id(20),
      "src/y.ts": id(3),
      "b.txt": id(4),
    });
    const merged = await mergeTrees(trees, base, ours, theirs);
    expect(merged).toMatchObject({ kind: "merged", tree: expected });
    // Only the root is new: src/ changed on one side and is reused whole.
    if (merged.kind === "merged") expect(merged.objects).toHaveLength(1);
  });

  it("report every file both sides changed differently", async () => {
    const trees = new Trees();
    const base = await trees.build({ "a.txt": id(1), "d/b.txt": id(2) });
    const ours = await trees.build({ "a.txt": id(10), "d/b.txt": id(20) });
    const theirs = await trees.build({ "a.txt": id(11), "d/b.txt": id(21) });
    expect(await mergeTrees(trees, base, ours, theirs)).toEqual({
      kind: "conflict",
      paths: ["a.txt", "d/b.txt"],
    });
  });

  it("accept the same change on both sides and a deletion on one", async () => {
    const trees = new Trees();
    const base = await trees.build({ "a.txt": id(1), "b.txt": id(2) });
    const ours = await trees.build({ "a.txt": id(5), "b.txt": id(2) });
    const theirs = await trees.build({ "a.txt": id(5) });
    const expected = await trees.build({ "a.txt": id(5) });
    expect(await mergeTrees(trees, base, ours, theirs)).toMatchObject({
      kind: "merged",
      tree: expected,
    });
  });

  it("combine a mode change on one side with a content change on the other", async () => {
    // Trees built by hand: Trees.build only writes mode 100644.
    const store = new Map<
      string,
      { name: string; mode: string; hash: string }[]
    >();
    const reader = {
      readTree: async (hash: string) => store.get(hash) ?? null,
    };
    const put = async (mode: string, oid: string) => {
      const object = await tree([{ name: "run.sh", mode, oid }]);
      store.set(object.oid, [{ name: "run.sh", mode, hash: oid }]);
      return object.oid;
    };
    const base = await put("100644", id(1));
    const ours = await put("100755", id(1));
    const theirs = await put("100644", id(2));
    const expected = await put("100755", id(2));
    expect(await mergeTrees(reader, base, ours, theirs)).toMatchObject({
      kind: "merged",
      tree: expected,
    });
    const clash = await put("100755", id(3));
    const other = await put("100644", id(4));
    expect(await mergeTrees(reader, base, clash, other)).toEqual({
      kind: "conflict",
      paths: ["run.sh"],
    });
  });

  it("conflict on a file deleted on one side and changed on the other", async () => {
    const trees = new Trees();
    const base = await trees.build({ "a.txt": id(1), "b.txt": id(2) });
    const ours = await trees.build({ "a.txt": id(1), "b.txt": id(3) });
    const theirs = await trees.build({ "a.txt": id(1) });
    expect(await mergeTrees(trees, base, ours, theirs)).toEqual({
      kind: "conflict",
      paths: ["b.txt"],
    });
  });
});
