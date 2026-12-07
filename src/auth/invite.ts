// Invitations to join ore. An invitation is a link,
//
//     https://<ore>/join#inv_<id>_<secret>
//
// whose secret sits in the URL's fragment, so it never reaches a server
// log or a Referer header; the join page's script copies it into the form.
// The catalog keeps HMAC-SHA256(PAT_PEPPER, "invite:" + secret), never the
// secret, and compares in constant time, as for tokens (src/auth/pat.ts).

import { hashPatSecret, mintPat, verifyPatSecret } from "./pat";

const INVITE_PATTERN = /^inv_([a-z0-9]{16})_([a-z0-9]{40})$/;

export interface MintedInvite {
  readonly token: string;
  readonly id: string;
  readonly secret: string;
}

export function mintInvite(): MintedInvite {
  // The same id and secret alphabet and lengths as a token's.
  const { id, secret } = mintPat();
  return { token: `inv_${id}_${secret}`, id, secret };
}

export function parseInvite(
  token: string,
): { readonly id: string; readonly secret: string } | null {
  const match = INVITE_PATTERN.exec(token.trim());
  if (match === null) return null;
  return { id: match[1] as string, secret: match[2] as string };
}

export function hashInviteSecret(pepper: string, secret: string) {
  return hashPatSecret(pepper, `invite:${secret}`);
}

export function verifyInviteSecret(
  pepper: string,
  secret: string,
  hash: string,
): Promise<boolean> {
  return verifyPatSecret(pepper, `invite:${secret}`, hash);
}
