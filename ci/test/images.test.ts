// Production's settings (deploy/production.json) name ore's container
// images by tags derived from what each image is built from
// (scripts/image-tag.mjs). ore's pipeline builds and pushes those tags
// before it deploys; a change to an image's sources that left the settings
// on the old tag would deploy the old image. (A deployment whose settings
// name no image gets the current tag from scripts/deploy-config.mjs.)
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

const config = "deploy/production.json";
const production: unknown = JSON.parse(
  readFileSync(join(root, config), "utf8"),
);

describe("ore's image tags", () => {
  for (const [image, name] of [
    ["ssh", "ore-ssh"],
    ["ci", "ore-ci"],
  ] as const) {
    it(`name the current sources of ${name} in ${config}`, () => {
      const tag = tagOf(image);
      expect(tag).toMatch(/^[0-9a-f]{12}$/);
      expect(
        production,
        `${config}'s ${image}.image must be ${name}:${tag}; run node scripts/image-tag.mjs ${image} and use its tag`,
      ).toMatchObject({
        [image]: { image: `registry.cloudflare.com/${name}:${tag}` },
      });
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
});
