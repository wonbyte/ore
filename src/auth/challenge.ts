// WebAuthn challenges, kept by no one: a challenge carries its expiry and
// a random nonce, signed with an HMAC under PAT_PEPPER (domain-separated
// from token and session hashes) over what it is for and what it is bound
// to: the token adding a passkey, the browser signing in (a nonce cookie)
// or the pending session a second factor completes. Another binding, an
// expired or a changed challenge is refused.

import { hashPatSecret, verifyPatSecret } from "./pat";
import { fromBase64Url, toBase64Url } from "./webauthn";

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type ChallengePurpose = "create" | "signin" | "verify";

function message(
  purpose: ChallengePurpose,
  binding: string,
  expires: number,
  nonce: string,
): string {
  return `webauthn:${purpose}:${binding}:${expires}:${nonce}`;
}

export async function issueChallenge(
  pepper: string,
  purpose: ChallengePurpose,
  binding: string,
  now = Date.now(),
): Promise<string> {
  const expires = now + CHALLENGE_TTL_MS;
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const mac = await hashPatSecret(
    pepper,
    message(purpose, binding, expires, nonce),
  );
  return toBase64Url(new TextEncoder().encode(`${expires}.${nonce}.${mac}`));
}

// When a challenge expires (ms), or null when it is not one of ore's.
export function challengeExpiry(challenge: string): number | null {
  try {
    const match = /^([0-9]{13,16})\./.exec(
      new TextDecoder().decode(fromBase64Url(challenge)),
    );
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

export async function checkChallenge(
  pepper: string,
  purpose: ChallengePurpose,
  binding: string,
  challenge: string,
  now = Date.now(),
): Promise<boolean> {
  let text: string;
  try {
    text = new TextDecoder().decode(fromBase64Url(challenge));
  } catch {
    return false;
  }
  const match = /^([0-9]{13,16})\.([A-Za-z0-9_-]{22})\.([0-9a-f]{64})$/.exec(
    text,
  );
  if (match === null) return false;
  const expires = Number(match[1]);
  if (expires <= now || expires > now + CHALLENGE_TTL_MS) return false;
  return verifyPatSecret(
    pepper,
    message(purpose, binding, expires, match[2] as string),
    match[3] as string,
  );
}
