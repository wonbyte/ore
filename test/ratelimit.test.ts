// Rate limits per client: sign-in attempts, requests with a token, and
// everything else. Requests with no client address (these tests,
// elsewhere) are not limited.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { checkRateLimit, clientOf, rateTier } from "../src/ratelimit";
import { gatewayAuthorization } from "../src/ssh/gateway";
import { BASE, call, waitFor } from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";
const TOKEN_SHAPED = `ore_${"a".repeat(16)}_${"b".repeat(40)}`;

let next = 0;
// A fresh documentation address (RFC 5737) for each use.
function address(): string {
  next += 1;
  return next < 250 ? `198.51.100.${next}` : `203.0.113.${next - 249}`;
}

// The local limiter counts in windows on minute boundaries: a burst
// starts with at least 20 s of its window left.
async function freshWindow(): Promise<void> {
  const into = Date.now() % 60_000;
  if (into > 40_000)
    await new Promise((resolve) => setTimeout(resolve, 60_100 - into));
}

describe("rate limits", () => {
  it("sorts requests into tiers and clients", () => {
    const tier = (method: string, path: string, headers = {}) =>
      rateTier(
        new Request(`${BASE}${path}`, { method, headers }),
        new URL(`${BASE}${path}`),
      );
    expect(tier("POST", "/login")).toBe("signin");
    expect(tier("POST", "/login/verify")).toBe("signin");
    expect(tier("POST", "/join")).toBe("signin");
    expect(tier("GET", "/login/oauth/callback")).toBe("signin");
    expect(tier("GET", "/login")).toBe("anonymous");
    expect(
      tier("GET", "/api/user", { authorization: `Bearer ${TOKEN_SHAPED}` }),
    ).toBe("token");
    expect(
      tier("GET", "/a/b.git/info/refs", {
        authorization: `Basic ${btoa(`x:${TOKEN_SHAPED}`)}`,
      }),
    ).toBe("token");
    // Any other Authorization header buys nothing.
    expect(tier("GET", "/api/user", { authorization: "Bearer junk" })).toBe(
      "anonymous",
    );
    expect(tier("GET", "/a/b")).toBe("anonymous");

    expect(clientOf("198.51.100.7")).toBe("198.51.100.7");
    expect(clientOf("2001:db8:0:1:2:3:4:5")).toBe("2001:db8:0:1::/64");
    expect(clientOf("2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(clientOf("2001:db8:a:b::")).toBe("2001:db8:a:b::/64");
  });

  it("refuses the 21st sign-in attempt in a minute, with a page for the form", async () => {
    await freshWindow();
    const from = address();
    const attempt = (ip: string) =>
      call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE, "cf-connecting-ip": ip },
        rawBody: new URLSearchParams({ token: "ore_pat_nope" }).toString(),
      });
    for (let n = 0; n < 20; n++) {
      const response = await attempt(from);
      await response.arrayBuffer();
      expect(response.status).not.toBe(429);
    }
    const refused = await attempt(from);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(refused.headers.get("content-type")).toContain("text/html");
    expect(await refused.text()).toContain("Slow down");
    // The JSON API's sign-in check answers in JSON.
    const api = await call("POST", "/api/join/check", {
      headers: { "cf-connecting-ip": from },
      body: { code: "x" },
    });
    expect(api.status).toBe(429);
    expect(await api.json()).toMatchObject({
      error: "rate_limited",
      reason: "too many sign-in attempts; try again in a minute",
    });
    // Another address, and the same /64 seen from IPv6, are separate.
    const other = await attempt(address());
    await other.arrayBuffer();
    expect(other.status).not.toBe(429);
  });

  it("counts an IPv6 /64 as one client", async () => {
    await freshWindow();
    const attempt = (n: number) =>
      call("POST", "/login", {
        headers: {
          "content-type": FORM,
          origin: BASE,
          "cf-connecting-ip": `2001:db8:77:${next + 1}::${n.toString(16)}`,
        },
        rawBody: new URLSearchParams({ token: "x" }).toString(),
      });
    const statuses = [];
    for (let n = 1; n <= 21; n++) {
      const response = await attempt(n);
      await response.arrayBuffer();
      statuses.push(response.status);
    }
    next += 1;
    expect(statuses.slice(0, 20)).not.toContain(429);
    expect(statuses[20]).toBe(429);
  });

  it("counts refused tokens as sign-in attempts", async () => {
    await freshWindow();
    const from = address();
    const headers = {
      "cf-connecting-ip": from,
      authorization: `Bearer ${TOKEN_SHAPED}`,
    };
    for (let n = 0; n < 21; n++) {
      const response = await call("GET", "/api/user", { headers });
      await response.arrayBuffer();
      expect(response.status).toBe(401);
    }
    // Held back once the refusals are counted.
    const held = await waitFor(async () => {
      const response = await call("GET", "/api/user", { headers });
      await response.arrayBuffer();
      return response.status === 429 ? response : undefined;
    }, 5_000);
    expect(held.headers.get("retry-after")).toBe("60");
  });

  it("counts the SSH gateway's signed requests by key, not by address", async () => {
    const secret = "s".repeat(40);
    const keys: string[] = [];
    const counting = (success: boolean) => ({
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success };
      },
    });
    const gated = {
      ...env,
      SSH_GATEWAY: "on",
      SSH_GATEWAY_SECRET: secret,
      // The container's address is long over its limit.
      RATE_ANON: counting(false),
      RATE_TOKEN: counting(true),
    } as unknown as Env;
    const digest = "d".repeat(64);
    const target = "/a/b.git/info/refs?service=git-upload-pack";
    const signed = new Request(`${BASE}${target}`, {
      headers: {
        "cf-connecting-ip": "203.0.113.200",
        authorization: await gatewayAuthorization(
          secret,
          digest,
          "GET",
          target,
        ),
      },
    });
    expect(await checkRateLimit(signed, new URL(signed.url), gated)).toEqual({
      tier: "gateway",
      client: `ssh:${digest}`,
    });
    expect(keys).toEqual([`token:ssh:${digest}`]);
    // A forged signature is the container's address like anyone's.
    const forged = new Request(`${BASE}${target}`, {
      headers: {
        "cf-connecting-ip": "203.0.113.200",
        authorization: `OreSSH ${digest}.${Math.floor(Date.now() / 1000)}.${"0".repeat(64)}`,
      },
    });
    await expect(
      checkRateLimit(forged, new URL(forged.url), gated),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("holds back an address over the general limit, with a page for browsers", async () => {
    await freshWindow();
    const from = address();
    const headers = { "cf-connecting-ip": from };
    const statuses = await Promise.all(
      Array.from({ length: 600 }, async () => {
        const response = await call("GET", "/api/no-such-route", { headers });
        await response.arrayBuffer();
        return response.status;
      }),
    );
    expect(statuses.filter((s) => s === 429)).toEqual([]);
    const api = await call("GET", "/api/no-such-route", { headers });
    expect(api.status).toBe(429);
    await api.arrayBuffer();
    // A junk Authorization header is the same client's anonymous tier.
    const junk = await call("GET", "/api/no-such-route", {
      headers: { ...headers, authorization: "Bearer junk" },
    });
    expect(junk.status).toBe(429);
    await junk.arrayBuffer();
    const page = await call("GET", "/explore", { headers });
    expect(page.status).toBe(429);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("retry-after")).toBe("60");
    expect(await page.text()).toContain(
      "Too many requests came from your address",
    );
    // A token's requests count apart, against a higher limit.
    const withToken = await call("GET", "/api/no-such-route", {
      headers: { ...headers, authorization: `Bearer ${TOKEN_SHAPED}` },
    });
    await withToken.arrayBuffer();
    expect(withToken.status).not.toBe(429);
  });
});
