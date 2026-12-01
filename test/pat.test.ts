import { describe, expect, it } from "vitest";
import { credentialFrom } from "../src/auth/credentials";
import {
  hashPatSecret,
  isExpired,
  mintPat,
  parsePat,
  verifyPatSecret,
} from "../src/auth/pat";

describe("personal access tokens", () => {
  it("mints tokens that parse back and are unique", () => {
    const a = mintPat();
    const b = mintPat();
    expect(a.token).toMatch(/^ore_[a-z0-9]{16}_[a-z0-9]{40}$/);
    expect(parsePat(a.token)).toEqual({ id: a.id, secret: a.secret });
    expect(a.token).not.toBe(b.token);
    expect(parsePat("ore_short_x")).toBeNull();
    expect(parsePat(`ghp_${"a".repeat(57)}`)).toBeNull();
  });

  it("hashes with the pepper and verifies in constant time", async () => {
    const { secret } = mintPat();
    const hash = await hashPatSecret("pepper", secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyPatSecret("pepper", secret, hash)).toBe(true);
    expect(await verifyPatSecret("other-pepper", secret, hash)).toBe(false);
    const flipped = `${secret.slice(0, -1)}${secret.endsWith("a") ? "b" : "a"}`;
    expect(await verifyPatSecret("pepper", flipped, hash)).toBe(false);
    expect(await verifyPatSecret("pepper", secret, "deadbeef")).toBe(false);
  });

  it("knows when a token has expired", () => {
    const base = {
      id: "x",
      login: "u",
      label: "",
      scope: "read" as const,
      hash: "",
      createdAt: "",
    };
    expect(isExpired({ ...base, expiresAt: null }, new Date())).toBe(false);
    expect(
      isExpired({ ...base, expiresAt: "2000-01-01T00:00:00Z" }, new Date()),
    ).toBe(true);
    expect(
      isExpired({ ...base, expiresAt: "2999-01-01T00:00:00Z" }, new Date()),
    ).toBe(false);
  });
});

describe("credentials", () => {
  it("reads Basic (password slot) and Bearer", () => {
    const basic = new Request("https://x", {
      headers: { authorization: `Basic ${btoa("anything:tok")}` },
    });
    expect(credentialFrom(basic)).toEqual({ token: "tok", scheme: "basic" });
    const bearer = new Request("https://x", {
      headers: { authorization: "Bearer tok2" },
    });
    expect(credentialFrom(bearer)).toEqual({ token: "tok2", scheme: "bearer" });
    expect(credentialFrom(new Request("https://x"))).toBeNull();
    expect(
      credentialFrom(
        new Request("https://x", { headers: { authorization: "Digest abc" } }),
      ),
    ).toBeNull();
    expect(
      credentialFrom(
        new Request("https://x", { headers: { authorization: "Basic !!!" } }),
      ),
    ).toBeNull();
    expect(
      credentialFrom(
        new Request("https://x", {
          headers: { authorization: `Basic ${btoa("user:")}` },
        }),
      ),
    ).toBeNull();
  });
});
