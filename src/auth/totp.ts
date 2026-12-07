// Authenticator app codes (TOTP, RFC 6238 over HOTP, RFC 4226): six
// digits from an HMAC-SHA-1 of the 30-second time step under a 20-byte
// secret the app and ore share. Also the single-use recovery codes that
// stand in when no other factor is at hand.

import { safeEqual } from "./compare";

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
// Steps either side of now accepted, for clocks that drift a little.
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 10;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

// Null for anything but base32 (spaces, hyphens and case are forgiven).
export function base32Decode(text: string): Uint8Array | null {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const value = BASE32.indexOf(char);
    if (value === -1) return null;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function newTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

// The step a time falls in.
export function timeStep(now = Date.now()): number {
  return Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);
}

export async function hotp(
  secret: Uint8Array,
  counter: number,
): Promise<string> {
  const message = new Uint8Array(8);
  let value = counter;
  for (let i = 7; i >= 0; i--) {
    message[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    secret as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  const binary =
    (((mac[offset] as number) & 0x7f) << 24) |
    ((mac[offset + 1] as number) << 16) |
    ((mac[offset + 2] as number) << 8) |
    (mac[offset + 3] as number);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

// The step a code matches, within the window and after `after` (so a
// code, once accepted, never passes again), or null.
export async function matchTotp(
  secret: string,
  code: string,
  after: number | undefined,
  now = Date.now(),
): Promise<number | null> {
  const digits = code.replace(/\s/g, "");
  if (!/^[0-9]{6}$/.test(digits)) return null;
  const key = base32Decode(secret);
  if (key === null || key.length === 0) return null;
  const current = timeStep(now);
  let matched: number | null = null;
  // Every step is computed, matched or not, so timing says nothing.
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step++)
    if (
      safeEqual(await hotp(key, step), digits) &&
      (after === undefined || step > after) &&
      matched === null
    )
      matched = step;
  return matched;
}

// What an app scans: otpauth://totp/<issuer>:<account>?secret=...
export function otpauthUri(issuer: string, account: string, secret: string) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// Recovery codes: ten groups of five from an alphabet without look-alikes,
// "abcde-23456". About 50 bits each.
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

// One letter of the alphabet, uniformly: bytes past the last whole
// multiple of its length are drawn again.
function letters(count: number): string {
  const limit = 256 - (256 % RECOVERY_ALPHABET.length);
  let out = "";
  while (out.length < count)
    for (const byte of crypto.getRandomValues(new Uint8Array(count)))
      if (byte < limit && out.length < count)
        out += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
  return out;
}

export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const code = letters(10);
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

// A recovery code as typed, made comparable; null when it cannot be one.
export function normalizeRecoveryCode(text: string): string | null {
  const clean = text.toLowerCase().replace(/[\s-]/g, "");
  if (!/^[a-z0-9]{10}$/.test(clean)) return null;
  return `${clean.slice(0, 5)}-${clean.slice(5)}`;
}
