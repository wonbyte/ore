// The smallest valid packfile: a header announcing zero objects, followed
// by the SHA-1 of that header (gitformat-pack). A receive-pack request
// that only moves refs between objects the server already has must still
// carry a packfile, and this is the one git itself sends in that case.

const encoder = new TextEncoder();

export async function emptyPackfile(): Promise<Uint8Array> {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, 0);
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-1", header));
  const pack = new Uint8Array(32);
  pack.set(header, 0);
  pack.set(checksum, 12);
  return pack;
}
