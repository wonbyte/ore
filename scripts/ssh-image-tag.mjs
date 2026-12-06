#!/usr/bin/env node
// Prints the tag of ore-ssh's container image: the first 12 hex digits of
// a SHA-256 over what the image is built from (ssh/Dockerfile, go.mod,
// go.sum and the Go sources), so the tag changes exactly when the image
// would.
//
// GitHub's Deploy workflow builds and pushes
// registry.cloudflare.com/ore-ssh:<tag> before it deploys, and handles
// every commit that changes ssh/; wrangler.jsonc's production environment
// names that tag, and ci/test/ssh-image.test.ts checks the two agree. A
// deploy then only references the image, so ore's own pipeline, which
// has no Docker, can deploy the gateway too.
//
// A change to ssh/ (Dependabot's included) must also set the new tag in
// wrangler.jsonc: run this script and paste its output there.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "ssh");
const hash = createHash("sha256");
for (const name of readdirSync(dir)
  .filter(
    (name) =>
      name === "Dockerfile" ||
      name === "go.mod" ||
      name === "go.sum" ||
      name.endsWith(".go"),
  )
  .sort()) {
  const bytes = readFileSync(join(dir, name));
  hash.update(`${name}\0${bytes.length}\0`);
  hash.update(bytes);
}
console.log(hash.digest("hex").slice(0, 12));
