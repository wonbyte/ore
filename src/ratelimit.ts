// Rate limits, per client address, checked before a request is handled
// (Workers rate limiting bindings: counters kept by Cloudflare per
// location, over a minute). Three tiers:
//
// - sign-in: password-free sign-in and joining (a token typed into /login,
//   passkeys, invitations, the GitHub callback), the requests worth
//   guessing at: RATE_SIGNIN, 20 a minute;
// - token: requests that carry an Authorization header (git, LFS and the
//   API with a token; a bad token is refused anyway): RATE_TOKEN, 3,000 a
//   minute;
// - everything else (pages, browser sessions, anonymous reads and clones):
//   RATE_ANON, 600 a minute.
//
// A request with no client address (cf-connecting-ip is set by Cloudflare
// on every request it delivers; local development and the tests have
// none) is not limited, and neither is one whose binding is missing. A
// refused request gets 429 with Retry-After.

import { HttpError } from "./errors";

export type RateTier = "signin" | "token" | "anonymous";

const SIGN_IN =
  /^\/(login|login\/passkey|login\/verify|join|join\/github|api\/join\/check)$/;
const OAUTH_CALLBACK = "/login/oauth/callback";

export const RETRY_AFTER_SECONDS = 60;

export function rateTier(request: Request, url: URL): RateTier {
  if (
    (request.method === "POST" && SIGN_IN.test(url.pathname)) ||
    url.pathname === OAUTH_CALLBACK
  )
    return "signin";
  return request.headers.has("authorization") ? "token" : "anonymous";
}

function bindingFor(env: Env, tier: RateTier): RateLimit | undefined {
  const bindings = env as unknown as Partial<
    Record<"RATE_SIGNIN" | "RATE_TOKEN" | "RATE_ANON", RateLimit>
  >;
  return tier === "signin"
    ? bindings.RATE_SIGNIN
    : tier === "token"
      ? bindings.RATE_TOKEN
      : bindings.RATE_ANON;
}

// What a browser asking for a page sees when over the limit: the site's
// stylesheet and a sentence, not JSON.
export function rateLimitedPage(headers: Headers): Response {
  headers.set("retry-after", String(RETRY_AFTER_SECONDS));
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Slow down · ore</title><link rel="stylesheet" href="/ui/style.css"></head><body><main><section class="blankslate"><h1>Slow down</h1><p class="muted">Too many requests came from your address in the last minute. Try again in a minute.</p></section></main></body></html>`,
    { status: 429, headers },
  );
}

// Throws a 429 when the client is over its tier's limit. A limiter that
// fails lets the request through.
export async function checkRateLimit(
  request: Request,
  url: URL,
  env: Env,
): Promise<RateTier | null> {
  const address = request.headers.get("cf-connecting-ip");
  if (address === null || address === "") return null;
  const tier = rateTier(request, url);
  const binding = bindingFor(env, tier);
  if (binding === undefined) return null;
  let allowed = true;
  try {
    allowed = (await binding.limit({ key: `${tier}:${address}` })).success;
  } catch {
    return null;
  }
  if (!allowed)
    throw new HttpError(
      "rate_limited",
      tier === "signin"
        ? "too many sign-in attempts; try again in a minute"
        : "too many requests; try again in a minute",
      { "retry-after": String(RETRY_AFTER_SECONDS) },
      `tier ${tier}`,
    );
  return tier;
}
