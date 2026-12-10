// The production configs name ore's container images by tags derived from
// what each image is built from (scripts/image-tag.mjs). ore's pipeline
// builds and pushes those tags before it deploys; a change to an image's
// sources that left its config on the old tag would deploy the old image.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function tagOf(image: string): string {
  return execFileSync(
    process.execPath,
    [join(root, "scripts/image-tag.mjs"), image],
    { encoding: "utf8" },
  ).trim();
}

// Every tag `config` names for registry.cloudflare.com/<name>.
function named(config: string, name: string): string[] {
  const text = readFileSync(join(root, config), "utf8");
  return [
    ...text.matchAll(
      new RegExp(`"registry\\.cloudflare\\.com/${name}:([^"]+)"`, "g"),
    ),
  ].map((match) => match[1]!);
}

describe("ore's image tags", () => {
  for (const [image, name, config] of [
    ["ssh", "ore-ssh", "wrangler.jsonc"],
    ["ci", "ore-ci", "ci/wrangler.jsonc"],
  ] as const) {
    it(`name the current sources of ${name} in ${config}`, () => {
      const tag = tagOf(image);
      expect(tag).toMatch(/^[0-9a-f]{12}$/);
      const tags = named(config, name);
      expect(tags.length).toBeGreaterThan(0);
      for (const each of tags)
        expect(
          each,
          `${config} names ${name}:${each}; run node scripts/image-tag.mjs ${image} and use its tag`,
        ).toBe(tag);
    });
  }

  it("change with the files the image copies in", () => {
    // ci/Dockerfile's COPY lines name files the tag must cover.
    const dockerfile = readFileSync(join(root, "ci/Dockerfile"), "utf8");
    const copied = [...dockerfile.matchAll(/^COPY\s+(\S+)\s/gm)].map(
      (match) => match[1]!,
    );
    expect(copied).toEqual(["ore-docker.sh"]);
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
