// SSH public keys as users paste them: one line of an authorized_keys or
// id_*.pub file, "<type> <base64 blob> [comment]".
//
// The blob is the key in SSH wire format (RFC 4253 section 6.6): a
// length-prefixed string naming the type, then the type's own fields.
// Parsing checks that the blob's type matches the line's, that every
// field is present and nothing trails, and that RSA keys are at least
// 2048 bits. The fingerprint is OpenSSH's: "SHA256:" and the unpadded
// base64 of the blob's SHA-256 (what `ssh-keygen -lf` prints).

// The key types ore accepts. DSA (ssh-dss) is refused: OpenSSH dropped
// it, and its keys are 1024 bits.
const TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

const MIN_RSA_BITS = 2048;
// Longer than any key ore accepts (an RSA-16384 blob is about 2 KiB).
const MAX_BLOB_BYTES = 4096;

export interface SshPublicKey {
  readonly type: string;
  // The blob, base64 as pasted (canonical: re-encoded from the bytes).
  readonly blob: string;
  // "SHA256:..." as ssh-keygen prints it.
  readonly fingerprint: string;
  // The same digest in hex: a catalog key without "/" or "+".
  readonly digest: string;
  // The line's comment, if any (often user@host).
  readonly comment: string;
  // RSA modulus size; absent for other types.
  readonly bits?: number;
}

export type ParsedKey =
  | { readonly ok: true; readonly key: SshPublicKey }
  | { readonly ok: false; readonly reason: string };

// Reads length-prefixed fields from a blob.
class Reader {
  #offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  field(): Uint8Array | null {
    if (this.#offset + 4 > this.bytes.length) return null;
    const view = new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset + this.#offset,
      4,
    );
    const length = view.getUint32(0);
    const start = this.#offset + 4;
    if (start + length > this.bytes.length) return null;
    this.#offset = start + length;
    return this.bytes.subarray(start, start + length);
  }

  get done(): boolean {
    return this.#offset === this.bytes.length;
  }
}

const decoder = new TextDecoder();

function text(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : decoder.decode(bytes);
}

function decodeBase64(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0)
    return null;
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// The bit length of an SSH mpint (big-endian, possibly a leading zero).
function mpintBits(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + (32 - Math.clz32(bytes[i] as number));
}

// Checks the fields after the type name; answers an error or, for RSA,
// the modulus size.
function checkFields(
  type: string,
  reader: Reader,
): { error: string } | { bits?: number } {
  const missing = { error: "the key is incomplete" };
  switch (type) {
    case "ssh-ed25519": {
      const point = reader.field();
      if (point === null) return missing;
      if (point.length !== 32) return { error: "not a valid Ed25519 key" };
      return {};
    }
    case "sk-ssh-ed25519@openssh.com": {
      const point = reader.field();
      if (point === null || reader.field() === null) return missing;
      if (point.length !== 32) return { error: "not a valid Ed25519 key" };
      return {};
    }
    case "ssh-rsa": {
      const exponent = reader.field();
      const modulus = reader.field();
      if (exponent === null || modulus === null) return missing;
      const bits = mpintBits(modulus);
      if (bits < MIN_RSA_BITS)
        return {
          error: `RSA keys must be at least ${MIN_RSA_BITS} bits (this one is ${bits})`,
        };
      return { bits };
    }
    case "ecdsa-sha2-nistp256":
    case "ecdsa-sha2-nistp384":
    case "ecdsa-sha2-nistp521":
    case "sk-ecdsa-sha2-nistp256@openssh.com": {
      const curve = text(reader.field());
      const point = reader.field();
      if (curve === null || point === null) return missing;
      if (`ecdsa-sha2-${curve}` !== type.replace(/^sk-|@openssh\.com$/g, ""))
        return { error: "the key's curve does not match its type" };
      // An uncompressed point: 0x04, then x and y, each the curve's size.
      const size = { nistp256: 32, nistp384: 48, nistp521: 66 }[curve];
      if (size === undefined || point[0] !== 4 || point.length !== 1 + 2 * size)
        return { error: "not a valid ECDSA key" };
      if (type.startsWith("sk-") && reader.field() === null) return missing;
      return {};
    }
  }
  return { error: "unsupported key type" };
}

export async function parseSshPublicKey(line: string): Promise<ParsedKey> {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] === "")
    return {
      ok: false,
      reason:
        'paste one public key line, such as "ssh-ed25519 AAAA... you@host"',
    };
  const [type, encoded, ...rest] = parts as [string, string, ...string[]];
  if (/PRIVATE KEY/.test(line))
    return {
      ok: false,
      reason: "that is a private key: paste the .pub file instead",
    };
  if (!TYPES.has(type))
    return {
      ok: false,
      reason:
        type === "ssh-dss"
          ? "DSA keys are not accepted: use an Ed25519 key"
          : "unsupported key type: use ssh-ed25519, ecdsa-sha2-nistp256/384/521, ssh-rsa (2048 bits or more) or a security key type",
    };
  if (encoded.length > (MAX_BLOB_BYTES * 4) / 3 + 4)
    return { ok: false, reason: "the key is too long" };
  const bytes = decodeBase64(encoded);
  if (bytes === null)
    return { ok: false, reason: "the key's base64 is not valid" };
  const reader = new Reader(bytes);
  const inner = text(reader.field());
  if (inner !== type)
    return {
      ok: false,
      reason: "the key's data does not match its type",
    };
  const checked = checkFields(type, reader);
  if ("error" in checked) return { ok: false, reason: checked.error };
  if (!reader.done)
    return { ok: false, reason: "the key has extra data after its fields" };
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const fingerprint = `SHA256:${encodeBase64(hash).replace(/=+$/, "")}`;
  const digest = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    ok: true,
    key: {
      type,
      blob: encodeBase64(bytes),
      fingerprint,
      digest,
      comment: rest.join(" ").slice(0, 200),
      ...(checked.bits !== undefined ? { bits: checked.bits } : {}),
    },
  };
}
