// Signing in with GitHub: an OAuth app's authorization code flow, with
// PKCE and a state value. ore asks for no scope, so the token GitHub hands
// back reads only the account's public profile; ore uses it once to learn
// the account's id and discards it.
//
// What a flow needs between leaving for GitHub and coming back (the state,
// the PKCE verifier, where to go next, and for a link the user starting
// it) travels in a short-lived cookie signed with a key derived from
// PAT_PEPPER, so nothing is stored for a flow that is never finished.

export interface GithubOAuthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
}

// Both secrets are optional: without them, signing in with GitHub is off.
export function githubOAuthConfig(env: Env): GithubOAuthConfig | null {
  const { OAUTH_CLIENT_ID: clientId, OAUTH_CLIENT_SECRET: clientSecret } =
    env as Partial<Record<"OAUTH_CLIENT_ID" | "OAUTH_CLIENT_SECRET", string>>;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";
export const CALLBACK_PATH = "/login/oauth/callback";

// How long a person has to approve on GitHub.
export const FLOW_TTL_SECONDS = 10 * 60;

export interface OAuthFlow {
  readonly state: string;
  readonly verifier: string;
  readonly next: string;
  // "login" signs in; "link" links the account to `login`, the user who
  // started it from a live session; "join" creates the account `login`
  // (named `name`) with the invitation `invite`, or with open sign-up
  // (src/api/invites.ts).
  readonly mode: "login" | "link" | "join";
  readonly login?: string;
  readonly name?: string;
  readonly invite?: string;
  readonly expiresAt: number;
}

export function flowCookieName(url: URL): string {
  return url.protocol === "https:" ? "__Host-ore_oauth" : "ore_oauth";
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

function safeEqual(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

const keys = new Map<string, Promise<CryptoKey>>();

function flowKey(pepper: string): Promise<CryptoKey> {
  let key = keys.get(pepper);
  if (key === undefined) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(`oauth-flow:${pepper}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    keys.set(pepper, key);
  }
  return key;
}

async function sign(pepper: string, payload: string): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await flowKey(pepper),
    new TextEncoder().encode(payload),
  );
  return base64url(new Uint8Array(mac));
}

export async function sealFlow(
  pepper: string,
  flow: OAuthFlow,
): Promise<string> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify(flow)));
  return `${payload}.${await sign(pepper, payload)}`;
}

// The flow a cookie value holds, or null when it is malformed, forged or
// expired.
export async function openFlow(
  pepper: string,
  value: string,
  now = Date.now(),
): Promise<OAuthFlow | null> {
  const dot = value.indexOf(".");
  if (dot === -1 || value.length > 4096) return null;
  const payload = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), await sign(pepper, payload)))
    return null;
  const bytes = fromBase64url(payload);
  if (bytes === null) return null;
  let flow: OAuthFlow;
  try {
    flow = JSON.parse(new TextDecoder().decode(bytes)) as OAuthFlow;
  } catch {
    return null;
  }
  if (typeof flow.expiresAt !== "number" || flow.expiresAt <= now) return null;
  return flow;
}

export function flowCookie(url: URL, value: string): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${flowCookieName(url)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_SECONDS}${secure}`;
}

export function clearedFlowCookie(url: URL): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${flowCookieName(url)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function authorizeUrl(
  config: GithubOAuthConfig,
  origin: string,
  state: string,
  challenge: string,
): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", `${origin}${CALLBACK_PATH}`);
  // No scope: the public profile is all ore reads.
  url.searchParams.set("scope", "");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

export interface GithubAccount {
  readonly id: string;
  readonly login: string;
}

// Why an exchange failed: GitHub refused the code (expired, used, or not
// this app's), or GitHub could not be reached or answered oddly.
export class GithubExchangeError extends Error {
  constructor(
    readonly kind: "refused" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

const HEADERS = {
  accept: "application/json",
  "user-agent": "ore",
};

// Trades the code for a token, reads the account it belongs to, and
// forgets the token.
export async function exchangeCode(
  config: GithubOAuthConfig,
  origin: string,
  code: string,
  verifier: string,
): Promise<GithubAccount> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        ...HEADERS,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: `${origin}${CALLBACK_PATH}`,
        code_verifier: verifier,
      }).toString(),
    });
  } catch {
    throw new GithubExchangeError("unavailable", "token endpoint unreachable");
  }
  if (!response.ok)
    throw new GithubExchangeError(
      "unavailable",
      `token endpoint answered ${response.status}`,
    );
  const token = (await response.json().catch(() => null)) as {
    access_token?: unknown;
    error?: unknown;
  } | null;
  if (token === null)
    throw new GithubExchangeError("unavailable", "token endpoint sent no JSON");
  // GitHub answers a bad code with 200 and an error field; its code (not
  // its description) is safe to log.
  if (typeof token.access_token !== "string" || token.access_token === "")
    throw new GithubExchangeError(
      "refused",
      typeof token.error === "string" ? token.error.slice(0, 64) : "no token",
    );
  let user: Response;
  try {
    user = await fetch(USER_URL, {
      headers: {
        ...HEADERS,
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token.access_token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch {
    throw new GithubExchangeError("unavailable", "user endpoint unreachable");
  }
  if (!user.ok)
    throw new GithubExchangeError(
      "unavailable",
      `user endpoint answered ${user.status}`,
    );
  const profile = (await user.json().catch(() => null)) as {
    id?: unknown;
    login?: unknown;
  } | null;
  if (
    profile === null ||
    typeof profile.id !== "number" ||
    !Number.isSafeInteger(profile.id) ||
    profile.id <= 0 ||
    // The id is what counts; the login is only shown, as text. Managed
    // accounts' logins carry an underscore, so it is only bounded.
    typeof profile.login !== "string" ||
    profile.login === "" ||
    profile.login.length > 100 ||
    /[\0-\x1f\x7f]/.test(profile.login)
  )
    throw new GithubExchangeError(
      "unavailable",
      "user endpoint sent no account",
    );
  return { id: String(profile.id), login: profile.login };
}
