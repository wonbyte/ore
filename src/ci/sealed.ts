// Encryption for CI secrets, shared by ore and ore-ci (Web Crypto only, so
// both Workers can import it). One master key, the CI_SECRETS_KEY secret
// set on both Workers, yields a separate AES-256-GCM key per purpose with
// HKDF-SHA-256:
//
//   "catalog"  secrets at rest in stratadb; the additional data binds a
//              value to its repository incarnation and name, so a stored
//              value cannot be moved to another repository or secret.
//   "run"      the secrets a run needs, sealed by ore into the run's
//              parameters and opened by ore-ci when a step needs them.
//              Workflows keeps a run's parameters, so they only ever hold
//              ciphertext; the additional data binds them to the run's
//              repository, commit and ref.

export type SealPurpose = "catalog" | "run";

export interface Sealed {
  // Base64 of the 12-byte nonce and of the ciphertext with its tag.
  readonly iv: string;
  readonly data: string;
}

// The shortest master key accepted: 32 characters of `openssl rand -hex 32`
// output carry 128 bits, and the recommended 64 carry 256.
export const MIN_SECRETS_KEY_CHARS = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function key(master: string, purpose: SealPurpose): Promise<CryptoKey> {
  if (master.length < MIN_SECRETS_KEY_CHARS)
    throw new Error(
      `CI_SECRETS_KEY must be at least ${MIN_SECRETS_KEY_CHARS} characters`,
    );
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(master),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("ore ci secrets v1"),
      info: encoder.encode(purpose),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(
  master: string,
  purpose: SealPurpose,
  plaintext: string,
  additionalData: string,
): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(additionalData) },
    await key(master, purpose),
    encoder.encode(plaintext),
  );
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
}

// Throws when the key, the additional data or the ciphertext is wrong.
export async function open(
  master: string,
  purpose: SealPurpose,
  sealed: Sealed,
  additionalData: string,
): Promise<string> {
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64(sealed.iv),
      additionalData: encoder.encode(additionalData),
    },
    await key(master, purpose),
    fromBase64(sealed.data),
  );
  return decoder.decode(plain);
}

// The additional data that binds a run's sealed secrets to the run.
export function runSecretsContext(
  artifactsName: string,
  sha: string,
  ref: string,
): string {
  return `run\n${artifactsName}\n${sha}\n${ref}`;
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++)
    bytes[index] = raw.charCodeAt(index);
  return bytes;
}
