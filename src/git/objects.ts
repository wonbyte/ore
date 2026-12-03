// Writing git objects: trees, commits and the packfile that carries them
// to Artifacts. The binding reads objects but cannot write them, so a
// merge made by ore (src/git/merge.ts) is pushed like any other: a
// receive-pack request with a packfile of the new objects. Formats follow
// gitformat-pack and git's object encoding:
//
//   object = "<type> <size>\0" + content, named by the SHA-1 of the whole
//   tree   = entries "<mode> <name>\0<20-byte id>", sorted by name as git
//            sorts them (a subtree sorts as if its name ended in "/")
//   pack   = "PACK", version 2, object count, entries, SHA-1 of all that
//   entry  = varint header (type in bits 4-6, size in 4 bits then 7-bit
//            groups, high bit set while more follow) + zlib(content)
//
// zlib is what the Compression Streams API calls "deflate". Objects are
// stored whole (no deltas); ore only ever writes a handful of small trees
// and one commit.

const encoder = new TextEncoder();

export type ObjectType = "commit" | "tree" | "blob";

const TYPE_CODE: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3 };

export interface GitObject {
  readonly type: ObjectType;
  readonly content: Uint8Array;
  readonly oid: string;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    parts.reduce((total, part) => total + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function sha1(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++)
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

export async function gitObject(
  type: ObjectType,
  content: Uint8Array,
): Promise<GitObject> {
  const header = encoder.encode(`${type} ${content.byteLength}\0`);
  return { type, content, oid: toHex(await sha1(concat([header, content]))) };
}

export interface TreeEntry {
  // Canonical git mode: 100644, 100755, 120000, 160000 or 40000.
  readonly mode: string;
  readonly name: string;
  readonly oid: string;
}

export const TREE_MODE = "40000";

// git's tree order: byte order of the names, where a subtree's name is
// compared as if it ended in "/".
function sortKey(entry: TreeEntry): Uint8Array {
  return encoder.encode(
    entry.mode === TREE_MODE ? `${entry.name}/` : entry.name,
  );
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const difference = (a[index] as number) - (b[index] as number);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export function tree(entries: readonly TreeEntry[]): Promise<GitObject> {
  const sorted = [...entries].sort((a, b) =>
    compareBytes(sortKey(a), sortKey(b)),
  );
  const parts: Uint8Array[] = [];
  for (const entry of sorted)
    parts.push(
      encoder.encode(`${entry.mode} ${entry.name}\0`),
      fromHex(entry.oid),
    );
  return gitObject("tree", concat(parts));
}

export interface Identity {
  readonly name: string;
  readonly email: string;
  // Unix seconds; written with a +0000 offset.
  readonly at: number;
}

// Names and emails cannot carry the characters that delimit them in a
// commit header; git strips them the same way.
function identityLine(identity: Identity): string {
  const clean = (value: string) => value.replace(/[<>\n\r\0]/g, "").trim();
  return `${clean(identity.name)} <${clean(identity.email)}> ${identity.at} +0000`;
}

export interface CommitInput {
  readonly tree: string;
  readonly parents: readonly string[];
  readonly author: Identity;
  readonly committer: Identity;
  readonly message: string;
}

export function commit(input: CommitInput): Promise<GitObject> {
  const lines = [`tree ${input.tree}`];
  for (const parent of input.parents) lines.push(`parent ${parent}`);
  lines.push(
    `author ${identityLine(input.author)}`,
    `committer ${identityLine(input.committer)}`,
    "",
  );
  const message = input.message.replace(/\0/g, "").replace(/\n*$/, "\n");
  return gitObject("commit", encoder.encode(`${lines.join("\n")}\n${message}`));
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function entryHeader(type: ObjectType, size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (TYPE_CODE[type] << 4) | (size & 0x0f);
  let remaining = Math.floor(size / 16);
  while (remaining > 0) {
    bytes.push(byte | 0x80);
    byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(byte);
  return new Uint8Array(bytes);
}

export async function packfile(
  objects: readonly GitObject[],
): Promise<Uint8Array> {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, objects.length);
  const entries: Uint8Array[] = [];
  for (const object of objects)
    entries.push(
      entryHeader(object.type, object.content.byteLength),
      await deflate(object.content),
    );
  const body = concat([header, ...entries]);
  return concat([body, await sha1(body)]);
}
