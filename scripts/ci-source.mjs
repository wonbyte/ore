#!/usr/bin/env node
// Whether ore-ci needs deploying: prints {"fingerprint", "deployed",
// "exists"} as JSON for one deployment (deploy/<name>.json).
//
//   node scripts/ci-source.mjs <name>
//
// fingerprint: a SHA-256 over what `wrangler deploy` would upload for
//   ore-ci (its bundle, from a dry run) and its generated configuration
//   ci/.wrangler.<name>.jsonc (which names its image tag, bindings and
//   Workflow settings). The bundle is the ground truth: it covers every
//   file ore-ci imports from src/ci without a list to keep up to date.
// deployed: the CI_SOURCE var of the deployed ore-ci Worker, which
//   scripts/deploy.sh sets to the fingerprint on every deploy of ore-ci;
//   "" when it cannot be read (not deployed yet, no permission, the API
//   down), so the caller deploys.
// exists: whether the ore-ci Worker could be read at all. scripts/deploy.sh
//   deploys ore before ore-ci when it exists, and ore-ci first when it
//   does not (ore's CI service binding needs it).
//
// ore's pipeline deploys ore-ci only when the two differ: a run must not
// redeploy the CI Worker it runs on without a reason. Reads
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; the token is sent only
// to api.cloudflare.com and never printed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSettings, writeConfigs } from "./deploy-config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const name = process.argv[2];
if (!name || !/^[a-z0-9-]+$/.test(name)) {
  console.error("usage: node scripts/ci-source.mjs <name>");
  process.exit(2);
}

// The generated configuration (scripts/deploy-config.mjs) names ore-ci's
// image tag, bindings and Workflow settings for this deployment.
const { ci: configPath } = await writeConfigs(name);
const configText = readFileSync(configPath, "utf8");
const worker = readSettings(name).ci.worker;

const out = mkdtempSync(join(tmpdir(), "ore-ci-bundle-"));
let fingerprint;
try {
  execFileSync(
    "npx",
    [
      "wrangler",
      "deploy",
      "-c",
      basename(configPath),
      "--env",
      name,
      "--dry-run",
      "--outdir",
      out,
    ],
    { cwd: join(root, "ci"), stdio: ["ignore", "ignore", "inherit"] },
  );
  const hash = createHash("sha256");
  for (const [label, bytes] of [
    ["index.js", readFileSync(join(out, "index.js"))],
    ["config", Buffer.from(configText)],
  ]) {
    hash.update(`${label}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  fingerprint = hash.digest("hex").slice(0, 32);
} finally {
  rmSync(out, { recursive: true, force: true });
}

async function deployedSource() {
  const none = { deployed: "", exists: false };
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account || !/^[0-9a-f]{32}$/.test(account)) return none;
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${encodeURIComponent(worker)}/settings`,
      {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) return none;
    const body = await response.json();
    const binding = (body.result?.bindings ?? []).find(
      (each) => each.type === "plain_text" && each.name === "CI_SOURCE",
    );
    const deployed = typeof binding?.text === "string" ? binding.text : "";
    return { deployed, exists: true };
  } catch {
    return none;
  }
}

console.log(JSON.stringify({ fingerprint, ...(await deployedSource()) }));
