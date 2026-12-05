// WebAuthn (passkeys): checking what a browser's navigator.credentials
// returns, with WebCrypto and no dependency.
//
// Registration (create): the attestation object is CBOR; its
// authenticator data carries the new credential's id and public key (a
// COSE key). ore asks for no attestation ("none") and trusts none: a
// passkey is the user's own say-so, like an SSH key, so the attestation
// statement is not checked.
//
// Sign-in (get): the authenticator signs its data followed by the SHA-256
// of the client data, with the credential's key. ES256 (P-256), EdDSA
// (Ed25519) and RS256 keys are taken.
//
// Both: the client data names the ceremony, the challenge ore issued and
// the page's origin; the authenticator data's first 32 bytes are the
// SHA-256 of the relying party id (ore's host name); the user was present
// and verified (a PIN, a fingerprint, a face).

export type CoseAlgorithm = -7 | -8 | -257;

// A credential's public key as stored: a JWK WebCrypto imports, and the
// COSE algorithm it signs with.
export interface StoredKey {
  readonly alg: CoseAlgorithm;
  readonly jwk: JsonWebKey;
}

export class WebAuthnError extends Error {}

const fail = (reason: string): never => {
  throw new WebAuthnError(reason);
};

// ---- base64url -------------------------------------------------------------

export function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) fail("not base64url");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  let binary: string;
  try {
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return fail("not base64url");
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

// ---- CBOR (the subset WebAuthn uses) ---------------------------------------

export type Cbor =
  | number
  | bigint
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | Cbor[]
  | Map<Cbor, Cbor>;

// Decodes one CBOR item at `offset`: its value and where it ends. Definite
// lengths only (what authenticators send); nesting is bounded.
export function decodeCbor(
  bytes: Uint8Array,
  offset = 0,
  depth = 0,
): { value: Cbor; end: number } {
  if (depth > 16) fail("CBOR nested too deeply");
  const at = (i: number): number =>
    i < bytes.length ? (bytes[i] as number) : fail("CBOR ends early");
  const head = at(offset);
  const major = head >> 5;
  const info = head & 0x1f;
  let pos = offset + 1;
  let length: number;
  if (info < 24) length = info;
  else if (info === 24) length = at(pos++);
  else if (info === 25) {
    length = (at(pos) << 8) | at(pos + 1);
    pos += 2;
  } else if (info === 26) {
    length =
      at(pos) * 0x1000000 +
      ((at(pos + 1) << 16) | (at(pos + 2) << 8) | at(pos + 3));
    pos += 4;
  } else if (info === 27 && major <= 1) {
    let big = 0n;
    for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(at(pos + i));
    pos += 8;
    return { value: major === 0 ? big : -1n - big, end: pos };
  } else return fail("CBOR length not supported");
  switch (major) {
    case 0:
      return { value: length, end: pos };
    case 1:
      return { value: -1 - length, end: pos };
    case 2:
    case 3: {
      if (pos + length > bytes.length) fail("CBOR ends early");
      const slice = bytes.slice(pos, pos + length);
      return {
        value:
          major === 2
            ? slice
            : new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: false,
              }).decode(slice),
        end: pos + length,
      };
    }
    case 4: {
      const items: Cbor[] = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(bytes, pos, depth + 1);
        items.push(item.value);
        pos = item.end;
      }
      return { value: items, end: pos };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(bytes, pos, depth + 1);
        const value = decodeCbor(bytes, key.end, depth + 1);
        map.set(key.value, value.value);
        pos = value.end;
      }
      return { value: map, end: pos };
    }
    case 7:
      if (info === 20) return { value: false, end: pos };
      if (info === 21) return { value: true, end: pos };
      if (info === 22) return { value: null, end: pos };
      if (info === 23) return { value: undefined, end: pos };
      return fail("CBOR simple value not supported");
    default:
      return fail("CBOR tags are not supported");
  }
}

// ---- authenticator data ----------------------------------------------------

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED = 0x40;

export interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly flags: number;
  readonly signCount: number;
  readonly credential?: {
    readonly id: Uint8Array;
    readonly key: StoredKey;
  };
}

export function parseAuthenticatorData(bytes: Uint8Array): AuthenticatorData {
  if (bytes.length < 37) fail("authenticator data too short");
  const flags = bytes[32] as number;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const data = {
    rpIdHash: bytes.slice(0, 32),
    flags,
    signCount: view.getUint32(33),
  };
  if ((flags & FLAG_ATTESTED) === 0) return data;
  if (bytes.length < 55) fail("attested credential data too short");
  const idLength = view.getUint16(53);
  if (idLength === 0 || idLength > 1023) fail("credential id length");
  const idEnd = 55 + idLength;
  if (bytes.length < idEnd) fail("attested credential data too short");
  const cose = decodeCbor(bytes, idEnd);
  return {
    ...data,
    credential: { id: bytes.slice(55, idEnd), key: coseToKey(cose.value) },
  };
}

function coseToKey(value: Cbor): StoredKey {
  if (!(value instanceof Map)) return fail("public key is not a COSE map");
  const get = (label: number) => value.get(label);
  const bytes = (label: number): Uint8Array => {
    const item = get(label);
    return item instanceof Uint8Array ? item : fail("COSE key field missing");
  };
  const kty = get(1);
  const alg = get(3);
  if (kty === 2 && alg === -7) {
    if (get(-1) !== 1) fail("only P-256 EC keys are taken");
    const x = bytes(-2);
    const y = bytes(-3);
    if (x.length !== 32 || y.length !== 32) fail("P-256 key size");
    return {
      alg: -7,
      jwk: { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y) },
    };
  }
  if (kty === 1 && alg === -8) {
    if (get(-1) !== 6) fail("only Ed25519 OKP keys are taken");
    const x = bytes(-2);
    if (x.length !== 32) fail("Ed25519 key size");
    return { alg: -8, jwk: { kty: "OKP", crv: "Ed25519", x: toBase64Url(x) } };
  }
  if (kty === 3 && alg === -257) {
    const n = bytes(-1);
    const e = bytes(-2);
    // At least 2048 bits, as for SSH keys.
    const bits = (n.length - (n[0] === 0 ? 1 : 0)) * 8;
    if (bits < 2048 || bits > 8192) fail("RSA key size");
    return {
      alg: -257,
      jwk: { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e) },
    };
  }
  return fail("public key algorithm not supported (ES256, EdDSA or RS256)");
}

// ---- client data -----------------------------------------------------------

export interface Expected {
  // The challenge ore issued, base64url.
  readonly challenge: string;
  // The page's origin ("https://git.example.com") and ore's host name.
  readonly origin: string;
  readonly rpId: string;
}

function checkClientData(
  clientDataJSON: Uint8Array,
  type: "webauthn.create" | "webauthn.get",
  expected: Expected,
): void {
  let data: unknown;
  try {
    data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        clientDataJSON,
      ),
    );
  } catch {
    fail("client data is not JSON");
  }
  if (typeof data !== "object" || data === null) fail("client data");
  const fields = data as Record<string, unknown>;
  if (fields["type"] !== type) fail("wrong ceremony");
  if (fields["challenge"] !== expected.challenge) fail("wrong challenge");
  if (fields["origin"] !== expected.origin) fail("wrong origin");
  // A page embedded in another site's frame is not ore's own.
  if (fields["crossOrigin"] === true) fail("cross-origin ceremony");
}

async function sha256(bytes: Uint8Array | string): Promise<Uint8Array> {
  const data =
    typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++)
    diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

async function checkAuthenticatorData(
  data: AuthenticatorData,
  rpId: string,
): Promise<void> {
  if (!equal(data.rpIdHash, await sha256(rpId))) fail("wrong relying party");
  if ((data.flags & FLAG_USER_PRESENT) === 0) fail("user not present");
  if ((data.flags & FLAG_USER_VERIFIED) === 0) fail("user not verified");
}

// ---- the ceremonies --------------------------------------------------------

export interface Registered {
  // The credential id, base64url.
  readonly id: string;
  readonly key: StoredKey;
  readonly signCount: number;
}

export async function verifyRegistration(
  response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
  },
  expected: Expected,
): Promise<Registered> {
  checkClientData(
    fromBase64Url(response.clientDataJSON),
    "webauthn.create",
    expected,
  );
  const attestation = decodeCbor(
    fromBase64Url(response.attestationObject),
  ).value;
  if (!(attestation instanceof Map)) return fail("attestation is not a map");
  const authData = attestation.get("authData");
  if (!(authData instanceof Uint8Array)) return fail("no authenticator data");
  const data = parseAuthenticatorData(authData);
  await checkAuthenticatorData(data, expected.rpId);
  if (data.credential === undefined)
    return fail("no credential in the response");
  // The key must work: imported now, not first at sign-in.
  await importKey(data.credential.key);
  return {
    id: toBase64Url(data.credential.id),
    key: data.credential.key,
    signCount: data.signCount,
  };
}

export async function verifyAssertion(
  response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
  },
  key: StoredKey,
  storedCount: number,
  expected: Expected,
): Promise<{ readonly signCount: number }> {
  const clientData = fromBase64Url(response.clientDataJSON);
  checkClientData(clientData, "webauthn.get", expected);
  const authData = fromBase64Url(response.authenticatorData);
  const data = parseAuthenticatorData(authData);
  await checkAuthenticatorData(data, expected.rpId);
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData);
  signed.set(await sha256(clientData), authData.length);
  if (!(await verifySignature(key, fromBase64Url(response.signature), signed)))
    fail("bad signature");
  // A counter that did not move on, from an authenticator that counts,
  // means two copies of the key: refused. Passkeys that sync count 0.
  if (
    (data.signCount !== 0 || storedCount !== 0) &&
    data.signCount <= storedCount
  )
    fail("signature counter went back");
  return { signCount: data.signCount };
}

function importParams(
  key: StoredKey,
): Parameters<typeof crypto.subtle.importKey>[2] {
  if (key.alg === -7) return { name: "ECDSA", namedCurve: "P-256" };
  if (key.alg === -8) return { name: "Ed25519" };
  return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
}

function importKey(key: StoredKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", key.jwk, importParams(key), false, [
    "verify",
  ]);
}

async function verifySignature(
  key: StoredKey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const imported = await importKey(key);
  if (key.alg === -7)
    return crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      imported,
      derToRaw(signature),
      data,
    );
  return crypto.subtle.verify(importParams(key), imported, signature, data);
}

// An ECDSA signature as WebAuthn sends it (DER: SEQUENCE of two INTEGERs)
// in the form WebCrypto verifies (r and s, 32 bytes each).
export function derToRaw(der: Uint8Array): Uint8Array {
  const at = (i: number): number =>
    i < der.length ? (der[i] as number) : fail("bad ECDSA signature");
  if (at(0) !== 0x30 || at(1) !== der.length - 2) fail("bad ECDSA signature");
  const raw = new Uint8Array(64);
  let pos = 2;
  for (const half of [0, 32]) {
    if (at(pos) !== 0x02) fail("bad ECDSA signature");
    const length = at(pos + 1);
    let start = pos + 2;
    let size = length;
    if (start + size > der.length) fail("bad ECDSA signature");
    // A leading zero keeps a high bit from reading as negative.
    while (size > 32 && der[start] === 0) {
      start++;
      size--;
    }
    if (size > 32) fail("bad ECDSA signature");
    raw.set(der.slice(start, start + size), half + 32 - size);
    pos += 2 + length;
  }
  if (pos !== der.length) fail("bad ECDSA signature");
  return raw;
}
