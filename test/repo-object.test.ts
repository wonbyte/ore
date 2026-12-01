import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  batchForQueue,
  QUEUE_BATCH_MAX_BYTES,
  QUEUE_BATCH_MAX_MESSAGES,
} from "../src/artifacts/repo-object";

describe("outbox batching", () => {
  it("cuts batches by message count", () => {
    const entries = Array.from(
      { length: 250 },
      (_, index) => [`k${index}`, { n: index }] as const,
    );
    const batches = batchForQueue(entries);
    expect(batches.map((batch) => batch.length)).toEqual([
      QUEUE_BATCH_MAX_MESSAGES,
      QUEUE_BATCH_MAX_MESSAGES,
      50,
    ]);
    expect(batches.flat().map(([key]) => key)).toEqual(
      entries.map(([key]) => key),
    );
  });

  it("cuts batches by size", () => {
    const big = "x".repeat(30 * 1024);
    const batches = batchForQueue(
      Array.from({ length: 20 }, (_, index) => [`k${index}`, { big }] as const),
    );
    for (const batch of batches) {
      const bytes = batch.reduce(
        (total, [, value]) => total + JSON.stringify(value).length + 64,
        0,
      );
      expect(bytes).toBeLessThanOrEqual(QUEUE_BATCH_MAX_BYTES);
    }
    expect(batches.flat()).toHaveLength(20);
  });
});

describe("token cache", () => {
  it("mints one token for concurrent cold requests and reuses it", async () => {
    const name = `tok${Date.now().toString(36)}`;
    await env.ARTIFACTS.create(name);
    const stub = env.REPO_OBJECT.getByName(name);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => stub.getToken(name, "read")),
    );
    const tokens = new Set(
      results.map((result) =>
        result.ok ? result.token : `error:${result.code}`,
      ),
    );
    expect(tokens.size).toBe(1);
    expect([...tokens][0]).not.toMatch(/^error/);
    expect((await stub.getToken(name, "read")).ok).toBe(true);
    using repo = await env.ARTIFACTS.get(name);
    // The initial token from create(), plus exactly one minted read token.
    const listed = await repo.listTokens();
    expect(
      listed.tokens.filter((token) => token.scope === "read"),
    ).toHaveLength(1);
  });

  it("returns Artifacts failures as data with their code", async () => {
    const stub = env.REPO_OBJECT.getByName("does-not-exist-anywhere");
    expect(
      await stub.getToken("does-not-exist-anywhere", "write"),
    ).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});
