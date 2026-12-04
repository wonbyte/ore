import { describe, expect, it } from "vitest";
import { lookup, replaceFiles, replaceLines } from "../src/git/edit";
import { gitObject, tree, TREE_MODE, type GitObject } from "../src/git/objects";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const edit = (text: string, edits: { line: number; text: string | null }[]) =>
  decoder.decode(replaceLines(encoder.encode(text), edits));

describe("replaceLines", () => {
  it("replaces, deletes and expands lines", () => {
    expect(edit("a\nb\nc\n", [{ line: 2, text: "B" }])).toBe("a\nB\nc\n");
    expect(edit("a\nb\nc\n", [{ line: 2, text: null }])).toBe("a\nc\n");
    expect(edit("a\nb\nc\n", [{ line: 1, text: "x\ny" }])).toBe("x\ny\nb\nc\n");
    expect(
      edit("a\nb\nc\n", [
        { line: 3, text: "C" },
        { line: 1, text: "A1\nA2" },
      ]),
    ).toBe("A1\nA2\nb\nC\n");
  });

  it("keeps the file's line endings and a missing final newline", () => {
    expect(edit("a\r\nb\r\n", [{ line: 1, text: "x\ny\n" }])).toBe(
      "x\r\ny\r\nb\r\n",
    );
    expect(edit("a\nb", [{ line: 2, text: "B" }])).toBe("a\nB");
    expect(edit("a\r\nb", [{ line: 2, text: "x\ny" }])).toBe("a\r\nx\r\ny");
  });

  it("refuses lines past the end and lines edited twice", () => {
    expect(() => edit("a\n", [{ line: 2, text: "x" }])).toThrow(/past the end/);
    expect(() =>
      edit("a\nb\n", [
        { line: 1, text: "x" },
        { line: 1, text: "y" },
      ]),
    ).toThrow(/twice/);
  });
});

describe("replaceFiles", () => {
  it("rewrites only the trees on the changed paths", async () => {
    const objects = new Map<string, GitObject>();
    const keep = async (object: GitObject) => {
      objects.set(object.oid, object);
      return object;
    };
    const a = await keep(await gitObject("blob", encoder.encode("a")));
    const b = await keep(await gitObject("blob", encoder.encode("b")));
    const lib = await keep(
      await tree([{ name: "b.ts", mode: "100755", oid: b.oid }]),
    );
    const other = await keep(
      await tree([{ name: "a.txt", mode: "100644", oid: a.oid }]),
    );
    const root = await keep(
      await tree([
        { name: "a.txt", mode: "100644", oid: a.oid },
        { name: "lib", mode: TREE_MODE, oid: lib.oid },
        { name: "other", mode: TREE_MODE, oid: other.oid },
      ]),
    );
    const reader = {
      async readTree(hash: string) {
        const object = objects.get(hash);
        if (object === undefined) return null;
        const entries = [];
        const bytes = object.content;
        let at = 0;
        while (at < bytes.length) {
          const space = bytes.indexOf(32, at);
          const nul = bytes.indexOf(0, space);
          const mode = decoder.decode(bytes.subarray(at, space));
          const name = decoder.decode(bytes.subarray(space + 1, nul));
          const id = [...bytes.subarray(nul + 1, nul + 21)]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
          entries.push({ name, mode, hash: id });
          at = nul + 21;
        }
        return entries;
      },
    };
    expect(await lookup(reader, root.oid, "lib/b.ts")).toEqual({
      mode: "100755",
      hash: b.oid,
    });
    expect(await lookup(reader, root.oid, "lib/none")).toBeNull();
    expect(await lookup(reader, root.oid, "a.txt/x")).toBeNull();

    const changed = await gitObject("blob", encoder.encode("b2"));
    const result = await replaceFiles(
      reader,
      root.oid,
      new Map([["lib/b.ts", changed.oid]]),
    );
    // A new lib tree and a new root; "other" is reused.
    expect(result.objects).toHaveLength(2);
    for (const object of result.objects) objects.set(object.oid, object);
    expect(await lookup(reader, result.tree, "lib/b.ts")).toEqual({
      mode: "100755",
      hash: changed.oid,
    });
    expect(await lookup(reader, result.tree, "other")).toEqual({
      mode: TREE_MODE,
      hash: other.oid,
    });
    await expect(
      replaceFiles(reader, root.oid, new Map([["lib", changed.oid]])),
    ).rejects.toThrow(/not a regular file/);
    await expect(
      replaceFiles(reader, root.oid, new Map([["nope.txt", changed.oid]])),
    ).rejects.toThrow(/does not exist/);
    // With create, new files and the directories they need are added.
    const made = await replaceFiles(
      reader,
      root.oid,
      new Map([
        ["new.txt", changed.oid],
        ["lib/deep/c.ts", changed.oid],
      ]),
      true,
    );
    for (const object of made.objects) objects.set(object.oid, object);
    expect(await lookup(reader, made.tree, "new.txt")).toEqual({
      mode: "100644",
      hash: changed.oid,
    });
    expect(await lookup(reader, made.tree, "lib/deep/c.ts")).toEqual({
      mode: "100644",
      hash: changed.oid,
    });
    expect(await lookup(reader, made.tree, "lib/b.ts")).toEqual({
      mode: "100755",
      hash: b.oid,
    });
    // A null edit deletes; a directory left empty goes with it.
    const removed = await replaceFiles(
      reader,
      root.oid,
      new Map([
        ["lib/b.ts", null],
        ["a.txt", null],
      ]),
    );
    for (const object of removed.objects) objects.set(object.oid, object);
    expect(await lookup(reader, removed.tree, "lib")).toBeNull();
    expect(removed.dropped).toEqual(["lib"]);
    expect(await lookup(reader, removed.tree, "a.txt")).toBeNull();
    expect(await lookup(reader, removed.tree, "other/a.txt")).toEqual({
      mode: "100644",
      hash: a.oid,
    });
    await expect(
      replaceFiles(reader, root.oid, new Map([["nope.txt", null]]), true),
    ).rejects.toThrow(/does not exist/);
    // A file still cannot become a directory.
    await expect(
      replaceFiles(reader, root.oid, new Map([["a.txt/x", changed.oid]]), true),
    ).rejects.toThrow(/not a directory/);
  });
});
