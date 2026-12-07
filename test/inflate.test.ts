// The inflater for one pack object: it stops at the stream's end, so the
// bytes after it (the pack's next object) do not matter.

import { describe, expect, it } from "vitest";
import { inflateZlib } from "../src/git/inflate";
import { findCommit } from "../src/git/rawcommit";

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("inflate", () => {
  it("reads streams of every block kind, ignoring what follows", async () => {
    const random = crypto.getRandomValues(new Uint8Array(4000));
    const repetitive = new TextEncoder().encode("tree abc\n".repeat(500));
    const mixed = new TextEncoder().encode(
      Array.from({ length: 300 }, (_, i) => `line ${i * 7919}\n`).join(""),
    );
    for (const input of [random, repetitive, mixed, new Uint8Array()]) {
      const packed = await deflate(input);
      const junk = new Uint8Array([...packed, 0x78, 0x9c, 1, 2, 3, 4]);
      expect(inflateZlib(junk, input.length)).toEqual(input);
      // Cut short, it is incomplete.
      if (input.length > 0)
        expect(
          inflateZlib(packed.subarray(0, packed.length >> 1), input.length),
        ).toBeNull();
      // More output than allowed is refused.
      if (input.length > 1)
        expect(inflateZlib(packed, input.length - 1)).toBeNull();
    }
    expect(inflateZlib(new Uint8Array([1, 2, 3]), 10)).toBeNull();
  });

  it("finds a pack's commit, past other objects, and checks its id", async () => {
    const body = new TextEncoder().encode(
      "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n\nmessage\n",
    );
    const header = new TextEncoder().encode(`commit ${body.length}\0`);
    const all = new Uint8Array([...header, ...body]);
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const size = body.length;
    const entry = [0x80 | (1 << 4) | (size & 15), size >> 4];
    const blob = new TextEncoder().encode("a file before the commit\n");
    const blobEntry = [0x80 | (3 << 4) | (blob.length & 15), blob.length >> 4];
    const head = [...new TextEncoder().encode("PACK"), 0, 0, 0, 2, 0, 0, 0, 2];
    const pack = new Uint8Array([
      ...head.slice(0, 11),
      1,
      ...entry,
      ...(await deflate(body)),
      0x33,
      0x00,
    ]);
    expect(await findCommit(pack, sha)).toEqual(body);
    expect(await findCommit(pack, "0".repeat(40))).toBe("unreadable");
    expect(await findCommit(pack.subarray(0, 20), sha)).toBe("more");
    // A blob sent first is skipped.
    const later = new Uint8Array([
      ...head,
      ...blobEntry,
      ...(await deflate(blob)),
      ...entry,
      ...(await deflate(body)),
    ]);
    expect(await findCommit(later, sha)).toEqual(body);
  });
});
