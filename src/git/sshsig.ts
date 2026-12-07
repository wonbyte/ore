// Commit signatures. A signed commit carries its signature in a `gpgsig`
// header (continuation lines start with a space); what was signed is the
// commit object without that header. ore checks SSH signatures (git's
// gpg.format=ssh, OpenSSH's SSHSIG format) itself, with WebCrypto, for
// every key type ore accepts for SSH; OpenPGP and X.509 signatures are
// recognised and reported as not checked.
//
// SSHSIG (openssh PROTOCOL.sshsig): the armored blob is
//   "SSHSIG" uint32(1) string(publickey) string(namespace)
//   string(reserved) string(hash_algorithm) string(signature)
// and the signature covers
//   "SSHSIG" string(namespace) string(reserved) string(hash_algorithm)
//   string(H(message))
// where git's namespace is "git" and H is sha256 or sha512. A security
// key (sk-*) signs SHA-256(application) || flags || counter ||
// SHA-256(that data) instead, and ore asks that the user was present.

export type SignatureFormat = "ssh" | "gpg" | "x509";

export interface SignedCommit {
  readonly format: SignatureFormat;
  // The armored signature as the header held it.
  readonly signature: string;
  // The commit object without its gpgsig header: what was signed.
  readonly payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Splits a commit object's body (without the "commit <size>\0" prefix)
// into its signature and what was signed; null for an unsigned commit.
// Only the header section is searched: a message may quote a signature.
export function splitSignature(body: Uint8Array): SignedCommit | null {
  // Bytes, not text: a commit need not be UTF-8 (its "encoding" header),
  // and what was signed must be the exact bytes.
  const NL = 0x0a;
  let headerEnd = body.length;
  for (let i = 0; i + 1 < body.length; i++)
    if (body[i] === NL && body[i + 1] === NL) {
      headerEnd = i + 1;
      break;
    }
  // The start of the "gpgsig " line: at 0 or after a line break.
  const tag = encoder.encode("gpgsig ");
  let start = -1;
  for (let i = 0; i < headerEnd; i = body.indexOf(NL, i) + 1) {
    if (tag.every((byte, k) => body[i + k] === byte)) {
      start = i;
      break;
    }
    if (body.indexOf(NL, i) === -1) break;
  }
  if (start === -1) return null;
  // Through the last continuation line (each starts with a space).
  let stop = start;
  for (;;) {
    const next = body.indexOf(NL, stop);
    if (next === -1 || next + 1 >= headerEnd) {
      stop = next === -1 ? body.length : next + 1;
      break;
    }
    stop = next + 1;
    if (body[stop] !== 0x20) break;
  }
  const signature = decoder
    .decode(body.subarray(start + tag.length, stop))
    .replace(/\n $/, "")
    .split("\n ")
    .join("\n")
    .replace(/\n$/, "");
  const payload = concat([body.subarray(0, start), body.subarray(stop)]);
  const format: SignatureFormat = signature.startsWith(
    "-----BEGIN SSH SIGNATURE-----",
  )
    ? "ssh"
    : signature.startsWith("-----BEGIN SIGNED MESSAGE-----")
      ? "x509"
      : "gpg";
  return { format, signature, payload };
}

// Reads length-prefixed fields (RFC 4251 strings) from bytes.
class Fields {
  #at = 0;
  constructor(readonly bytes: Uint8Array) {}

  take(length: number): Uint8Array | null {
    if (this.#at + length > this.bytes.length) return null;
    const out = this.bytes.subarray(this.#at, this.#at + length);
    this.#at += length;
    return out;
  }

  uint32(): number | null {
    const raw = this.take(4);
    return raw === null
      ? null
      : new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0);
  }

  string(): Uint8Array | null {
    const length = this.uint32();
    return length === null ? null : this.take(length);
  }

  get done(): boolean {
    return this.#at === this.bytes.length;
  }
}

function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function base64Bytes(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha(
  name: "SHA-256" | "SHA-384" | "SHA-512",
  data: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(name, data));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  return base64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// An mpint as a fixed-size unsigned big-endian integer, or null when it
// does not fit.
function unsigned(mpint: Uint8Array, size: number): Uint8Array | null {
  let start = 0;
  while (start < mpint.length - 1 && mpint[start] === 0) start++;
  const digits = mpint.subarray(start);
  if (digits.length > size) return null;
  const out = new Uint8Array(size);
  out.set(digits, size - digits.length);
  return out;
}

function stripZeros(mpint: Uint8Array): Uint8Array {
  let start = 0;
  while (start < mpint.length - 1 && mpint[start] === 0) start++;
  return mpint.subarray(start);
}

const CURVES = {
  nistp256: { name: "P-256", size: 32, hash: "SHA-256" },
  nistp384: { name: "P-384", size: 48, hash: "SHA-384" },
  nistp521: { name: "P-521", size: 66, hash: "SHA-512" },
} as const;

export interface SshSignatureCheck {
  // Whether the signature verifies with the key it names.
  readonly valid: boolean;
  // The signing key: its type, SHA-256 in hex (as SshKeyRecord.digest)
  // and as ssh-keygen prints it.
  readonly keyType: string;
  readonly digest: string;
  readonly fingerprint: string;
}

// Checks an armored SSH signature over `message`. Null when it is not a
// well-formed git SSH signature at all (then it names no key).
export async function verifySshSignature(
  armored: string,
  message: Uint8Array,
): Promise<SshSignatureCheck | null> {
  const body = armored
    .replace("-----BEGIN SSH SIGNATURE-----", "")
    .replace("-----END SSH SIGNATURE-----", "")
    .replace(/\s+/g, "");
  const blob = base64Bytes(body);
  if (blob === null) return null;
  const fields = new Fields(blob);
  const magic = fields.take(6);
  if (magic === null || decoder.decode(magic) !== "SSHSIG") return null;
  if (fields.uint32() !== 1) return null;
  const publicKey = fields.string();
  const namespace = fields.string();
  const reserved = fields.string();
  const hashName = fields.string();
  const signature = fields.string();
  if (
    publicKey === null ||
    namespace === null ||
    reserved === null ||
    hashName === null ||
    signature === null ||
    !fields.done
  )
    return null;
  const keyFields = new Fields(publicKey);
  const keyTypeBytes = keyFields.string();
  if (keyTypeBytes === null) return null;
  const keyType = decoder.decode(keyTypeBytes);
  const keyDigest = await sha("SHA-256", publicKey);
  const named = {
    keyType,
    digest: hex(keyDigest),
    fingerprint: `SHA256:${base64(keyDigest).replace(/=+$/, "")}`,
  };
  const invalid = { ...named, valid: false };
  const algorithm = decoder.decode(hashName);
  if (
    decoder.decode(namespace) !== "git" ||
    (algorithm !== "sha256" && algorithm !== "sha512")
  )
    return invalid;
  const digest = await sha(
    algorithm === "sha256" ? "SHA-256" : "SHA-512",
    message,
  );
  const signed = concat([
    encoder.encode("SSHSIG"),
    sshString(namespace),
    sshString(reserved),
    sshString(hashName),
    sshString(digest),
  ]);
  const sigFields = new Fields(signature);
  const sigTypeBytes = sigFields.string();
  const sigBlob = sigFields.string();
  if (sigTypeBytes === null || sigBlob === null) return invalid;
  const sigType = decoder.decode(sigTypeBytes);
  try {
    const valid = await check(
      keyType,
      keyFields,
      sigType,
      sigBlob,
      sigFields,
      signed,
    );
    return { ...named, valid };
  } catch {
    return invalid;
  }
}

async function check(
  keyType: string,
  key: Fields,
  sigType: string,
  sigBlob: Uint8Array,
  rest: Fields,
  signed: Uint8Array,
): Promise<boolean> {
  switch (keyType) {
    case "ssh-ed25519": {
      const point = key.string();
      if (point === null || sigType !== keyType || !rest.done) return false;
      return ed25519(point, sigBlob, signed);
    }
    case "sk-ssh-ed25519@openssh.com": {
      const point = key.string();
      const application = key.string();
      if (point === null || application === null || sigType !== keyType)
        return false;
      const data = await securityKeyData(application, rest, signed);
      return data !== null && ed25519(point, sigBlob, data);
    }
    case "ssh-rsa": {
      const exponent = key.string();
      const modulus = key.string();
      if (exponent === null || modulus === null || !rest.done) return false;
      // SHA-1 RSA signatures (plain "ssh-rsa") are refused, as OpenSSH
      // refuses them.
      const hash =
        sigType === "rsa-sha2-512"
          ? "SHA-512"
          : sigType === "rsa-sha2-256"
            ? "SHA-256"
            : null;
      if (hash === null) return false;
      const imported = await crypto.subtle.importKey(
        "jwk",
        {
          kty: "RSA",
          e: base64url(stripZeros(exponent)),
          n: base64url(stripZeros(modulus)),
          alg: hash === "SHA-512" ? "RS512" : "RS256",
          ext: true,
        },
        { name: "RSASSA-PKCS1-v1_5", hash },
        false,
        ["verify"],
      );
      return crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        imported,
        sigBlob,
        signed,
      );
    }
    case "ecdsa-sha2-nistp256":
    case "ecdsa-sha2-nistp384":
    case "ecdsa-sha2-nistp521":
    case "sk-ecdsa-sha2-nistp256@openssh.com": {
      const curveName = decoder.decode(key.string() ?? new Uint8Array());
      const point = key.string();
      const curve = CURVES[curveName as keyof typeof CURVES];
      const sk = keyType.startsWith("sk-");
      if (curve === undefined || point === null || sigType !== keyType)
        return false;
      let data = signed;
      if (sk) {
        const application = key.string();
        if (application === null) return false;
        const built = await securityKeyData(application, rest, signed);
        if (built === null) return false;
        data = built;
      } else if (!rest.done) return false;
      const parts = new Fields(sigBlob);
      const r = parts.string();
      const s = parts.string();
      if (r === null || s === null || !parts.done) return false;
      const rr = unsigned(r, curve.size);
      const ss = unsigned(s, curve.size);
      if (rr === null || ss === null) return false;
      const imported = await crypto.subtle.importKey(
        "raw",
        point,
        { name: "ECDSA", namedCurve: curve.name },
        false,
        ["verify"],
      );
      return crypto.subtle.verify(
        { name: "ECDSA", hash: curve.hash },
        imported,
        concat([rr, ss]),
        data,
      );
    }
  }
  return false;
}

async function ed25519(
  point: Uint8Array,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (point.length !== 32 || signature.length !== 64) return false;
  const imported = await crypto.subtle.importKey(
    "raw",
    point,
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("Ed25519", imported, signature, data);
}

// What a security key signed: SHA-256(application) || flags || counter
// || SHA-256(data), from the flags and counter after the signature. The
// user-presence flag (0x01) must be set.
async function securityKeyData(
  application: Uint8Array,
  rest: Fields,
  data: Uint8Array,
): Promise<Uint8Array | null> {
  const flags = rest.take(1);
  const counter = rest.take(4);
  if (flags === null || counter === null || !rest.done) return null;
  if (((flags[0] as number) & 0x01) === 0) return null;
  return concat([
    await sha("SHA-256", application),
    flags,
    counter,
    await sha("SHA-256", data),
  ]);
}
