// Rate limits per client address: sign-in attempts, requests with a
// token, and everything else. Requests with no client address (these
// tests, elsewhere) are not limited.

import { describe, expect, it } from "vitest";
import { rateTier } from "../src/ratelimit";
import { BASE, call } from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

let next = 1;
// A fresh documentation address (RFC 5737) for each test.
function address(): string {
  next += 1;
  return `198.51.${Math.floor(next / 250)}.${next % 250}`;
}

describe("rate limits", () => {
  it("sorts requests into tiers", () => {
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
    expect(tier("GET", "/api/repos/a/b", { authorization: "Bearer x" })).toBe(
      "token",
    );
    expect(tier("GET", "/a/b")).toBe("anonymous");
  });

  it("refuses the 21st sign-in attempt in a minute from one address", async () => {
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
    expect(await refused.json()).toMatchObject({
      error: "rate_limited",
      reason: "too many sign-in attempts; try again in a minute",
    });
    // Another address is not held back.
    const other = await attempt(address());
    await other.arrayBuffer();
    expect(other.status).not.toBe(429);
  });

  it("holds back an address over the general limit, with a page for browsers", async () => {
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
    const page = await call("GET", "/explore", { headers });
    expect(page.status).toBe(429);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("retry-after")).toBe("60");
    expect(await page.text()).toContain(
      "Too many requests came from your address",
    );
    // A token's requests count apart, against a higher limit.
    const withToken = await call("GET", "/api/no-such-route", {
      headers: { ...headers, authorization: "Bearer ore_pat_nope" },
    });
    await withToken.arrayBuffer();
    expect(withToken.status).not.toBe(429);
  });
});
