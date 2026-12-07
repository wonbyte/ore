// A commit's object as stored, bytes and all: the Artifacts binding
// decodes commits but drops headers it does not name (a signature among
// them). This asks storage over git's protocol v2 for the commit with
// its parents as "have", so the pack holds that commit and what it
// changed, reads the pack only as far as its first object, which git
// writes first as the pack's only commit, and checks that the object is
// the commit asked for (its SHA-1). Anything else is "unreadable".

import type { RepoRecord } from "../catalog/model";
import { inflateZlib } from "./inflate";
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

export async function readCommitObject(
  repo: RepoRecord,
  sha: string,
  parents: readonly string[],
  deps: UpstreamDeps,
): Promise<Uint8Array | null> {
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
    { method: "POST", headers, body },
    repo,
    deps,
  );
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    return null;
  }
  const reader = new PktReader(response.body);
  const chunks: Uint8Array[] = [];
  let size = 0;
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
      if (pkt.payload[0] === 3) return null;
      if (pkt.payload[0] !== 1) continue;
      chunks.push(pkt.payload.subarray(1));
      size += pkt.payload.length - 1;
      // Each read past the header tries the object: done once it inflates
      // whole.
      const found = await firstCommit(concatBytes(chunks), sha);
      if (found !== "more") return found;
      if (size > MAX_READ_BYTES) return null;
    }
    const found = await firstCommit(concatBytes(chunks), sha);
    return found === "more" ? null : found;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// The pack's first object, when it is the commit `sha`: null when it is
// something else, "more" when the bytes so far do not hold all of it.
export async function firstCommit(
  pack: Uint8Array,
  sha: string,
): Promise<Uint8Array | null | "more"> {
  // "PACK", version, object count: 12 bytes, then the first object's
  // header: type in bits 4-6 of the first byte, size in a varint.
  if (pack.length < 13) return "more";
  if (new TextDecoder().decode(pack.subarray(0, 4)) !== "PACK") return null;
  let at = 12;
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
  if (type !== 1 || length > MAX_COMMIT_BYTES) return null;
  const inflated = inflateZlib(pack.subarray(at), length);
  // Short input and invalid input look alike: more bytes may tell.
  if (inflated === null || inflated.length !== length) return "more";
  const header = new TextEncoder().encode(`commit ${length}\0`);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-1", concatBytes([header, inflated])),
  );
  const id = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return id === sha ? inflated : null;
}
