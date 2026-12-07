// A commit's object as stored, bytes and all: the Artifacts binding
// decodes commits but drops headers it does not name (a signature among
// them). This asks storage over git's protocol v2 for the commit with
// its parents as "have", so the pack holds that commit and what it
// changed, and reads the pack only as far as the commit: git writes it
// first, and objects before it are skipped. The object found is checked
// to be the commit asked for (its SHA-1).
//
// "unreadable" is for good: the commit is too large, or not within the
// bytes read. A storage failure throws, and may pass.

import type { RepoRecord } from "../catalog/model";
import { inflateStream } from "./inflate";
import { concatBytes, encodePkt, FLUSH_PKT, PktReader } from "../pktline";
import {
  ownHeaders,
  upstreamFetch,
  upstreamToken,
  type UpstreamDeps,
} from "./upstream";

// Pack bytes read in search of the commit: far more than a commit with
// a long message takes compressed.
const MAX_READ_BYTES = 1024 * 1024;
// A commit object larger than this is not read.
const MAX_COMMIT_BYTES = 512 * 1024;
// An object before the commit larger than this is not inflated to skip it.
const MAX_SKIPPED_BYTES = 4 * 1024 * 1024;

export type RawCommit =
  | { readonly kind: "found"; readonly body: Uint8Array }
  | { readonly kind: "unreadable" };

export async function readCommitObject(
  repo: RepoRecord,
  sha: string,
  parents: readonly string[],
  deps: UpstreamDeps,
  signal?: AbortSignal,
): Promise<RawCommit> {
  const token = await upstreamToken(repo, "read", deps);
  const body = concatBytes([
    encodePkt("command=fetch\n"),
    encodePkt("agent=ore/0.1\n"),
    new TextEncoder().encode("0001"),
    encodePkt("no-progress\n"),
    encodePkt(`want ${sha}\n`),
    ...parents.map((parent) => encodePkt(`have ${parent}\n`)),
    encodePkt("done\n"),
    FLUSH_PKT,
  ]);
  const headers = ownHeaders(token, "git-upload-pack");
  headers.set("git-protocol", "version=2");
  const response = await upstreamFetch(
    `${repo.artifactsRemote}/git-upload-pack`,
    { method: "POST", headers, body, ...(signal ? { signal } : {}) },
    repo,
    deps,
  );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    throw new Error(`storage answered ${response.status}`);
  }
  const reader = new PktReader(response.body);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const unreadable = { kind: "unreadable" } as const;
  try {
    let inPack = false;
    for (;;) {
      const pkt = await reader.next();
      if (pkt.kind === "eof" || pkt.kind === "response-end") break;
      if (pkt.kind === "flush") {
        if (inPack) break;
        continue;
      }
      if (pkt.kind === "delim") continue;
      if (!inPack) {
        inPack = new TextDecoder().decode(pkt.payload) === "packfile\n";
        continue;
      }
      if (pkt.payload[0] === 3)
        throw new Error(new TextDecoder().decode(pkt.payload.subarray(1)));
      if (pkt.payload[0] !== 1) continue;
      chunks.push(pkt.payload.subarray(1));
      size += pkt.payload.length - 1;
      const found = await findCommit(concatBytes(chunks), sha);
      if (found === "unreadable") return unreadable;
      if (found !== "more") return { kind: "found", body: found };
      if (size > MAX_READ_BYTES) return unreadable;
    }
    const found = await findCommit(concatBytes(chunks), sha);
    return found === "more" || found === "unreadable"
      ? unreadable
      : { kind: "found", body: found };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function objectId(type: string, body: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`${type} ${body.length}\0`);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-1", concatBytes([header, body])),
  );
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The commit `sha` from a pack's objects, in order; "more" when the bytes
// so far end first, "unreadable" when it is not there or cannot be.
export async function findCommit(
  pack: Uint8Array,
  sha: string,
): Promise<Uint8Array | "more" | "unreadable"> {
  if (pack.length < 12) return "more";
  if (new TextDecoder().decode(pack.subarray(0, 4)) !== "PACK")
    return "unreadable";
  const count = new DataView(pack.buffer, pack.byteOffset + 8, 4).getUint32(0);
  let at = 12;
  for (let n = 0; n < count; n++) {
    // Type in bits 4-6 of the first byte, the inflated size in a varint.
    if (at >= pack.length) return "more";
    let byte = pack[at++] as number;
    const type = (byte >> 4) & 7;
    let length = byte & 15;
    let shift = 4;
    while (byte & 0x80) {
      if (at >= pack.length) return "more";
      byte = pack[at++] as number;
      length += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    }
    // A delta names its base: by offset (a varint) or by id.
    if (type === 6) {
      do {
        if (at >= pack.length) return "more";
      } while ((pack[at++] as number) & 0x80);
    } else if (type === 7) at += 20;
    if (type === 1 && length > MAX_COMMIT_BYTES) return "unreadable";
    if (type !== 1 && length > MAX_SKIPPED_BYTES) return "unreadable";
    const inflated = inflateStream(pack.subarray(at), length);
    // Short input and invalid input look alike: more bytes may tell.
    if (inflated === null || inflated.output.length !== length) return "more";
    at += inflated.consumed;
    if (type === 1 && (await objectId("commit", inflated.output)) === sha)
      return inflated.output;
  }
  return "unreadable";
}
