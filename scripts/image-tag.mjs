#!/usr/bin/env node
// Prints the tag of one of ore's container images: the first 12 hex
// digits of a SHA-256 over what the image is built from, so the tag
// changes exactly when the image would.
//
//   node scripts/image-tag.mjs ssh   ore-ssh, the SSH gateway (ssh/: its
//                                    Dockerfile, go.mod, go.sum and Go
//                                    sources)
//   node scripts/image-tag.mjs ci    ore-ci, the image CI steps run in
//                                    (ci/Dockerfile and the files it
//                                    copies in)
//
// ore's own pipeline builds and pushes registry.cloudflare.com/<name>:<tag>
// before it deploys (scripts/build-images.sh, the "images" step in
// .ore/ci.json), and skips a tag the registry already has. Production's
// settings name the tags (deploy/production.json), and
// ci/test/images.test.ts checks they agree; a deployment that names no
// image gets the current tag (scripts/deploy-config.mjs). A deploy then only references the images, so deploying
// needs no Docker.
//
// A change to an image's sources must also set the
// new tag in deploy/production.json: run this script and paste its output
// there.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Each image: its directory and which of its files it is built from. The
// ci image's directory also holds ore-ci's Worker code, which is not in
// the image: only the Dockerfile and what it copies count.
const IMAGES = {
  ssh: {
    dir: "ssh",
    built: (name) =>
      name === "Dockerfile" ||
      name === "go.mod" ||
      name === "go.sum" ||
      name.endsWith(".go"),
  },
  ci: {
    dir: "ci",
    built: (name) => name === "Dockerfile" || name === "ore-docker.sh",
  },
};

export function imageTag(image) {
  const spec = IMAGES[image];
  if (spec === undefined)
    throw new Error(`image-tag: unknown image "${image}" (ssh or ci)`);
  const dir = join(root, spec.dir);
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).filter(spec.built).sort()) {
    const bytes = readFileSync(join(dir, name));
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex").slice(0, 12);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(imageTag(process.argv[2] ?? ""));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}
