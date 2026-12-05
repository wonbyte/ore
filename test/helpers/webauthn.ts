// A software authenticator for tests: makes passkeys (ES256, EdDSA or
// RS256) and answers registration and sign-in ceremonies the way a
// browser and device would, so the server's checks run on real bytes.

import { toBase64Url } from "../../src/auth/webauthn";

type Cbor = number | string | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 0x100) return [(major << 5) | 24, length];
  if (length < 0x10000) return [(major << 5) | 25, length >> 8, length & 0xff];
  return [
    (major << 5) | 26,
    (length >>> 24) & 0xff,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  ];
}

export function encodeCbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const write = (item: Cbor): void => {
    if (typeof item === "number") {
      if (item >= 0) out.push(...head(0, item));
      else out.push(...head(1, -1 - item));
    } else if (typeof item === "string") {
      const bytes = new TextEncoder().encode(item);
      out.push(...head(3, bytes.length), ...bytes);
    } else if (item instanceof Uint8Array) {
      out.push(...head(2, item.length), ...item);
    } else if (Array.isArray(item)) {
      out.push(...head(4, item.length));
      for (const entry of item) write(entry);
    } else {
      out.push(...head(5, item.size));
      for (const [key, entry] of item) {
        write(key);
        write(entry);
      }
    }
  };
  write(value);
  return new Uint8Array(out);
}

function fromB64Url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function u32(n: number): Uint8Array {
  return new Uint8Array([
    n >>> 24,
    (n >> 16) & 0xff,
    (n >> 8) & 0xff,
    n & 0xff,
  ]);
}

// An ECDSA signature as WebAuthn sends it: DER.
function rawToDer(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let body: Uint8Array = bytes.slice(i);
    if ((body[0] as number) & 0x80) body = concat(new Uint8Array([0]), body);
    return concat(new Uint8Array([0x02, body.length]), body);
  };
  const seq = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(new Uint8Array([0x30, seq.length]), seq);
}

export type Algorithm = "ES256" | "EdDSA" | "RS256";

export interface Authenticator {
  readonly id: string;
  readonly algorithm: Algorithm;
  readonly keys: CryptoKeyPair;
  readonly cose: Map<Cbor, Cbor>;
  signCount: number;
  userHandle?: string;
}

export async function makeAuthenticator(
  algorithm: Algorithm = "ES256",
  counts = false,
): Promise<Authenticator> {
  const id = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  let keys: CryptoKeyPair;
  let cose: Map<Cbor, Cbor>;
  if (algorithm === "ES256") {
    keys = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      keys.publicKey,
    )) as JsonWebKey;
    cose = new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, fromB64Url(jwk.x!)],
      [-3, fromB64Url(jwk.y!)],
    ]);
  } else if (algorithm === "EdDSA") {
    keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      keys.publicKey,
    )) as JsonWebKey;
    cose = new Map<Cbor, Cbor>([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, fromB64Url(jwk.x!)],
    ]);
  } else {
    keys = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      keys.publicKey,
    )) as JsonWebKey;
    cose = new Map<Cbor, Cbor>([
      [1, 3],
      [3, -257],
      [-1, fromB64Url(jwk.n!)],
      [-2, fromB64Url(jwk.e!)],
    ]);
  }
  return { id, algorithm, keys, cose, signCount: counts ? 1 : 0 };
}

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

export interface CeremonyOptions {
  readonly origin?: string;
  readonly rpId?: string;
  readonly flags?: number;
  readonly type?: string;
}

function clientData(
  type: string,
  challenge: string,
  origin: string,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ type, challenge, origin, crossOrigin: false }),
  );
}

// The credential a browser would give for navigator.credentials.create.
export async function register(
  authenticator: Authenticator,
  options: { challenge: string; user?: { id: string } },
  origin: string,
  extra: CeremonyOptions = {},
) {
  const rpId = extra.rpId ?? new URL(origin).hostname;
  const idBytes = fromB64Url(authenticator.id);
  const authData = concat(
    await sha256(rpId),
    new Uint8Array([extra.flags ?? UP | UV | AT]),
    u32(authenticator.signCount),
    new Uint8Array(16),
    new Uint8Array([idBytes.length >> 8, idBytes.length & 0xff]),
    idBytes,
    encodeCbor(authenticator.cose),
  );
  if (options.user !== undefined) authenticator.userHandle = options.user.id;
  return {
    id: authenticator.id,
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(
        clientData(
          extra.type ?? "webauthn.create",
          options.challenge,
          extra.origin ?? origin,
        ),
      ),
      attestationObject: toBase64Url(
        encodeCbor(
          new Map<Cbor, Cbor>([
            ["fmt", "none"],
            ["attStmt", new Map()],
            ["authData", authData],
          ]),
        ),
      ),
    },
  };
}

// The credential a browser would give for navigator.credentials.get.
export async function assert(
  authenticator: Authenticator,
  challenge: string,
  origin: string,
  extra: CeremonyOptions & { readonly userHandle?: string | null } = {},
) {
  const rpId = extra.rpId ?? new URL(origin).hostname;
  if (authenticator.signCount !== 0) authenticator.signCount++;
  const authData = concat(
    await sha256(rpId),
    new Uint8Array([extra.flags ?? UP | UV]),
    u32(authenticator.signCount),
  );
  const data = clientData(
    extra.type ?? "webauthn.get",
    challenge,
    extra.origin ?? origin,
  );
  const signed = concat(authData, await sha256(data));
  const params =
    authenticator.algorithm === "ES256"
      ? { name: "ECDSA", hash: "SHA-256" }
      : authenticator.algorithm === "EdDSA"
        ? { name: "Ed25519" }
        : { name: "RSASSA-PKCS1-v1_5" };
  let signature: Uint8Array = new Uint8Array(
    await crypto.subtle.sign(params, authenticator.keys.privateKey, signed),
  );
  if (authenticator.algorithm === "ES256") signature = rawToDer(signature);
  const handle =
    extra.userHandle === undefined
      ? authenticator.userHandle
      : extra.userHandle;
  return {
    id: authenticator.id,
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(data),
      authenticatorData: toBase64Url(authData),
      signature: toBase64Url(signature),
      ...(handle === null || handle === undefined
        ? {}
        : { userHandle: handle }),
    },
  };
}
