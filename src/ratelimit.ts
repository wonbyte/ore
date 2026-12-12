// Rate limits, per client, checked before a request is handled (Workers
// rate limiting bindings: counters kept by Cloudflare per location, over
// a minute). Three tiers:
//
// - sign-in: password-free sign-in and joining (a token typed into /login,
//   passkeys, invitations, the GitHub callback), the requests worth
//   guessing at, and registering an OAuth client (POST /oauth/register,
//   which anyone may call and which stores what it is sent): RATE_SIGNIN,
//   20 a minute. A request whose token is then
//   refused (401) counts here too, and once that is over the limit, this
//   Worker instance refuses the client's token requests for a minute;
// - token: requests that carry a well-formed personal access token (git,
//   LFS and the API with a token) or OAuth access token (/mcp):
//   RATE_TOKEN, 3,000 a minute;
// - everything else (pages, browser sessions, anonymous reads and clones,
//   and any other Authorization header): RATE_ANON, 600 a minute.
//
// The client is its address (cf-connecting-ip, set by Cloudflare on every
// request it delivers), or for IPv6 its /64, which one client usually
// holds whole. A request from the SSH gateway (src/ssh/gateway.ts) whose
// signature checks out comes from the gateway's container on behalf of an
// SSH key: it counts in the token tier against that key, not against the
// container's address, which every SSH user shares. A request with no client address (local development and
// the tests have none) is not limited, and neither is one whose binding
// is missing or fails. A refused request gets 429 with Retry-After.

import { credentialFrom } from "./auth/credentials";
import { parseAccessToken } from "./auth/oauth";
import { parsePat } from "./auth/pat";
import { HttpError } from "./errors";
import { isGatewayRequest, verifyGatewayRequest } from "./ssh/gateway";
import { assetPath } from "./ui/assets";

export type RateTier = "signin" | "token" | "anonymous";

const SIGN_IN =
  /^\/(login|login\/passkey|login\/verify|join|join\/github|api\/join\/check|oauth\/register)$/;
const OAUTH_CALLBACK = "/login/oauth/callback";

export const RETRY_AFTER_SECONDS = 60;
const HELD_MS = RETRY_AFTER_SECONDS * 1000;

export function rateTier(request: Request, url: URL): RateTier {
  if (
    (request.method === "POST" && SIGN_IN.test(url.pathname)) ||
    url.pathname === OAUTH_CALLBACK
  )
    return "signin";
  const credential = credentialFrom(request);
  return credential !== null &&
    (parsePat(credential.token) !== null ||
      parseAccessToken(credential.token) !== null)
    ? "token"
    : "anonymous";
}

// The client a counter is kept for: an IPv4 address as it is, an IPv6
// address by its first four groups (its /64).
export function clientOf(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.toLowerCase().split("::");
  const front = head === "" ? [] : head.split(":");
  const back = tail === "" ? [] : tail.split(":");
  const groups = address.includes("::")
    ? [
        ...front,
        ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"),
        ...back,
      ]
    : front;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

function bindingFor(env: Env, tier: RateTier): RateLimit | undefined {
  const bindings = env as Partial<
    Record<"RATE_SIGNIN" | "RATE_TOKEN" | "RATE_ANON", RateLimit>
  >;
  return tier === "signin"
    ? bindings.RATE_SIGNIN
    : tier === "token"
      ? bindings.RATE_TOKEN
      : bindings.RATE_ANON;
}

// Clients whose refused tokens went over the sign-in limit, until when
// (in this Worker instance).
const held = new Map<string, number>();

async function allowed(
  env: Env,
  tier: RateTier,
  client: string,
): Promise<boolean> {
  const binding = bindingFor(env, tier);
  if (binding === undefined) return true;
  try {
    return (await binding.limit({ key: `${tier}:${client}` })).success;
  } catch {
    return true;
  }
}

function refusal(tier: RateTier): HttpError {
  return new HttpError(
    "rate_limited",
    tier === "signin"
      ? "too many sign-in attempts; try again in a minute"
      : "too many requests; try again in a minute",
    { "retry-after": String(RETRY_AFTER_SECONDS) },
    `tier ${tier}`,
  );
}

export interface RateCheck {
  // "gateway": a signed request from the SSH gateway, counted by key.
  readonly tier: RateTier | "gateway";
  readonly client: string;
}

// Throws a 429 when the client is over its tier's limit; otherwise the
// tier and client, for countRefusedToken. Null when nothing is limited.
export async function checkRateLimit(
  request: Request,
  url: URL,
  env: Env,
  // A static site's host (src/sites/serve.ts): counted apart, so a site's
  // many assets do not spend a visitor's budget for ore itself.
  site = false,
  now: number = Date.now(),
): Promise<RateCheck | null> {
  const address = request.headers.get("cf-connecting-ip");
  if (site && address !== null && address !== "") {
    const client = `site:${clientOf(address)}`;
    if (!(await allowed(env, "anonymous", client))) throw refusal("anonymous");
    return { tier: "anonymous", client };
  }
  if (address === null || address === "") return null;
  if (isGatewayRequest(request)) {
    let digest: string | null = null;
    try {
      digest = await verifyGatewayRequest(request, env, new Date(now));
    } catch {
      // Not the gateway: an address like any other, below.
    }
    if (digest !== null) {
      const client = `ssh:${digest}`;
      if (!(await allowed(env, "token", client))) throw refusal("token");
      return { tier: "gateway", client };
    }
  }
  const client = clientOf(address);
  const tier = rateTier(request, url);
  if (tier === "token") {
    const until = held.get(client);
    if (until !== undefined && until > now) throw refusal("signin");
    if (until !== undefined) held.delete(client);
  }
  if (!(await allowed(env, tier, client))) throw refusal(tier);
  return { tier, client };
}

// After a token request was refused 401: counts it as a sign-in attempt,
// and holds the client's token requests back once that is over the limit.
export async function countRefusedToken(
  env: Env,
  check: RateCheck,
  now: number = Date.now(),
): Promise<void> {
  if (check.tier !== "token") return;
  if (!(await allowed(env, "signin", check.client))) {
    held.set(check.client, now + HELD_MS);
    // Bounded: the oldest holds go first.
    if (held.size > 10_000) held.delete(held.keys().next().value!);
  }
}

// What a browser sees when over the limit: the site's stylesheet and a
// sentence, not JSON.
export function rateLimitedPage(headers: Headers): Response {
  headers.set("retry-after", String(RETRY_AFTER_SECONDS));
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Slow down · ore</title><link rel="stylesheet" href="${assetPath("style.css")}"></head><body><main><section class="blankslate"><h1>Slow down</h1><p class="muted">Too many requests came from your address in the last minute. Try again in a minute.</p></section></main></body></html>`,
    { status: 429, headers },
  );
}

// Whether a refused request came from a browser that wants a page: a
// page, a form post, or anything asking for HTML outside the API.
export function wantsPage(
  request: Request,
  url: URL,
  isPage: boolean,
): boolean {
  if (isPage) return true;
  if (url.pathname.startsWith("/api/")) return false;
  const type = request.headers.get("content-type") ?? "";
  return (
    type.startsWith("application/x-www-form-urlencoded") ||
    type.startsWith("multipart/form-data") ||
    (request.headers.get("accept") ?? "").includes("text/html")
  );
}
