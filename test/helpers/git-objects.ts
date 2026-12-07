// Builds real git objects and packfiles in TypeScript, so a test can push a
// commit through the proxy into the Artifacts simulator without a git
// binary. Formats follow gitformat-pack:
//
//   object   = "<type> <size>\0" + content, named by SHA-1 of the whole
//   pack     = "PACK" + version 2 + count + entries + SHA-1 of everything
//   entry    = varint header (type in bits 4-6, size continues in
//              7-bit groups, MSB set while more follow) + zlib(content)
//
// zlib is what the web Compression Streams API calls "deflate".

const encoder = new TextEncoder();

export type ObjectType = "commit" | "tree" | "blob" | "tag";

const TYPE_CODE: Record<ObjectType, number> = {
  commit: 1,
  tree: 2,
  blob: 3,
  tag: 4,
};

export interface GitObject {
  readonly type: ObjectType;
  readonly content: Uint8Array;
  readonly oid: string;
}

export async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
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

export async function gitObject(
  type: ObjectType,
  content: Uint8Array,
): Promise<GitObject> {
  const header = encoder.encode(`${type} ${content.byteLength}\0`);
  return { type, content, oid: await sha1Hex(concat([header, content])) };
}

export function blob(text: string): Promise<GitObject> {
  return gitObject("blob", encoder.encode(text));
}

export interface TreeEntry {
  readonly mode: "100644" | "100755" | "40000" | "120000" | "160000";
  readonly name: string;
  readonly oid: string;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

// Entries must be sorted by name as git sorts them (a tree name sorts as
// if it had a trailing slash); callers pass them already sorted.
export function tree(entries: readonly TreeEntry[]): Promise<GitObject> {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    parts.push(
      encoder.encode(`${entry.mode} ${entry.name}\0`),
      hexToBytes(entry.oid),
    );
  }
  return gitObject("tree", concat(parts));
}

export interface CommitInput {
  readonly tree: string;
  readonly parents?: readonly string[];
  readonly message: string;
  readonly author?: string;
  readonly timestamp?: number;
  // Signs what the commit says (its object without the signature) and
  // answers the armored signature, put in a gpgsig header as git does.
  readonly sign?: (payload: Uint8Array) => Promise<string>;
}

export async function commit(input: CommitInput): Promise<GitObject> {
  const author = input.author ?? "Test User <test@example.com>";
  const timestamp = input.timestamp ?? 1_700_000_000;
  const head = [`tree ${input.tree}`];
  for (const parent of input.parents ?? []) head.push(`parent ${parent}`);
  head.push(
    `author ${author} ${timestamp} +0000`,
    `committer ${author} ${timestamp} +0000`,
  );
  const rest = ["", input.message];
  if (input.sign !== undefined) {
    const signature = await input.sign(
      encoder.encode(`${[...head, ...rest].join("\n")}\n`),
    );
    head.push(`gpgsig ${signature.split("\n").join("\n ")}`);
  }
  return gitObject(
    "commit",
    encoder.encode(`${[...head, ...rest].join("\n")}\n`),
  );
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
  let remaining = size >> 4;
  while (remaining > 0) {
    bytes.push(byte | 0x80);
    byte = remaining & 0x7f;
    remaining >>= 7;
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
  for (const object of objects) {
    entries.push(
      entryHeader(object.type, object.content.byteLength),
      await deflate(object.content),
    );
  }
  const body = concat([header, ...entries]);
  const checksum = hexToBytes(await sha1Hex(body));
  return concat([body, checksum]);
}

// A one-file commit: the smallest useful push.
export interface SimpleCommit {
  readonly objects: GitObject[];
  readonly commitOid: string;
}

export async function simpleCommit(
  fileName: string,
  text: string,
  message: string,
  parent?: string,
): Promise<SimpleCommit> {
  const file = await blob(text);
  const root = await tree([{ mode: "100644", name: fileName, oid: file.oid }]);
  const head = await commit({
    tree: root.oid,
    message,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  return { objects: [head, root, file], commitOid: head.oid };
}
