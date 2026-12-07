// The production config names ore-ssh's image by a tag derived from what
// the image is built from (scripts/ssh-image-tag.mjs). GitHub's Deploy
// workflow pushes that tag; a change to ssh/ that left the config on the
// old tag would deploy the old gateway.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("ore-ssh's image tag", () => {
  it("is the tag of the current ssh/ sources", () => {
    const tag = execFileSync(
      process.execPath,
      [join(root, "scripts/ssh-image-tag.mjs")],
      { encoding: "utf8" },
    ).trim();
    expect(tag).toMatch(/^[0-9a-f]{12}$/);
    const config = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    const named = [
      ...config.matchAll(/"registry\.cloudflare\.com\/ore-ssh:([^"]+)"/g),
    ].map((match) => match[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const each of named)
      expect(
        each,
        `wrangler.jsonc names ore-ssh:${each}; run node scripts/ssh-image-tag.mjs and use its tag`,
      ).toBe(tag);
  });

  it("has a container for every gateway in the pool", () => {
    const config = readFileSync(join(root, "wrangler.jsonc"), "utf8");
    const pool = /"SSH_GATEWAY_INSTANCES":\s*"(\d+)"/.exec(config);
    const max =
      /"class_name":\s*"SshGateway",[^}]*?"max_instances":\s*(\d+)/s.exec(
        config,
      );
    expect(pool).not.toBeNull();
    expect(max).not.toBeNull();
    expect(Number(max![1])).toBeGreaterThanOrEqual(Number(pool![1]));
  });
});
