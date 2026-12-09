#!/usr/bin/env node
// Builds the web UI's browser bundle and its minified stylesheet
// (npm run build:ui) unless those on disk were built from the same inputs.
//
//   node scripts/build-ui.mjs           # build when an input changed
//   node scripts/build-ui.mjs --force   # always build
//
// The inputs are everything the bundle can be built from: ui/ and src/
// (the UI imports shared modules from src/), the package manifests and
// lockfile, the root tsconfig.json, this script and the Node version.
// Their hash is kept beside the build in node_modules/.cache/, so a fresh
// install or a cleaned node_modules rebuilds. In ore's CI the e2e step
// builds the bundle and both test halves start from its workspace
// (.ore/ci.json), so they find it up to date. A deploy always builds
// (scripts/deploy.sh).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = join(root, "public", "ui", "client.js");
// The stylesheet's source is ui/style.css; browsers get it minified.
const styleSource = join(root, "ui", "style.css");
const style = join(root, "public", "ui", "style.css");
const stamp = join(root, "node_modules", ".cache", "ore-ui-build.hash");
const DIRS = ["ui", "src"];
// tsconfig.json: ui/tsconfig.json extends it, and Vite compiles with it.
// This script: it holds the build command.
const FILES = [
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "scripts/build-ui.mjs",
];

async function filesUnder(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

async function inputsHash() {
  const hash = createHash("sha256");
  hash.update(`node ${process.version}\n`);
  const paths = [
    ...(
      await Promise.all(DIRS.map((dir) => filesUnder(join(root, dir))))
    ).flat(),
    ...FILES.map((file) => join(root, file)),
  ]
    .map((path) => relative(root, path).split(sep).join("/"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const path of paths) {
    const bytes = await readFile(join(root, path));
    const digest = createHash("sha256").update(bytes).digest("hex");
    hash.update(`${path}\0${digest}\n`);
  }
  return hash.digest("hex");
}

async function stored() {
  try {
    return (await readFile(stamp, "utf8")).trim();
  } catch {
    return null;
  }
}

async function main() {
  const force = process.argv.includes("--force");
  const want = await inputsHash();
  // The bundle and the chunks it loads (public/ui/chunks/) are one output.
  if (
    !force &&
    existsSync(bundle) &&
    existsSync(join(root, "public", "ui", "chunks")) &&
    existsSync(style) &&
    existsSync(join(root, "public", "ui", "pages.json")) &&
    (await stored()) === want
  ) {
    console.log("build-ui: up to date");
    return;
  }
  // A build that fails part way leaves no hash claiming its output.
  await rm(stamp, { force: true });
  // Chunks are named after their contents, so each build writes new names:
  // the last build's would otherwise pile up and be deployed with it.
  await rm(join(root, "public", "ui", "chunks"), {
    recursive: true,
    force: true,
  });
  const built = spawnSync(
    "npx",
    ["vite", "build", "-c", "ui/vite.config.ts", "--logLevel", "warn"],
    { cwd: root, stdio: "inherit" },
  );
  if (built.error) throw built.error;
  if (built.status !== 0) process.exit(built.status ?? 1);
  await writePageChunks();
  // Comments and white space out; nothing else changes (no targets, so
  // modern syntax such as color-mix() and nesting stays as written).
  const { transform } = await import("lightningcss");
  const minified = transform({
    filename: "style.css",
    code: await readFile(styleSource),
    minify: true,
  });
  for (const warning of minified.warnings)
    console.warn(`build-ui: ui/style.css: ${warning.message}`);
  await writeFile(`${style}.tmp`, minified.code);
  await rename(`${style}.tmp`, style);
  // The inputs as they were when the build started: an edit made during
  // it rebuilds next time.
  await mkdir(join(root, "node_modules", ".cache"), { recursive: true });
  await writeFile(`${stamp}.tmp`, `${want}\n`);
  await rename(`${stamp}.tmp`, stamp);
}

// public/ui/pages.json: for each page component that src/ui/App.ts loads
// lazily, the chunks it needs (its own and the ones it imports), so the
// server can preload them in the page's HTML beside the bundle instead of
// the browser finding them only once the bundle runs. Read from Vite's
// manifest, which is removed after.
async function writePageChunks() {
  const out = join(root, "public", "ui");
  const manifestPath = join(out, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await rm(manifestPath, { force: true });
  const app = await readFile(join(root, "src", "ui", "App.ts"), "utf8");
  const declared = [
    ...app.matchAll(
      /const (\w+) = Component\.lazy\(\s*"\w+",\s*\(\) =>\s*import\("\.\/pages\/(\w+)"\)/g,
    ),
  ];
  if (declared.length === 0)
    throw new Error("build-ui: found no lazy pages in src/ui/App.ts");
  const chunksOf = (key, seen = new Set()) => {
    const entry = manifest[key];
    if (entry === undefined || seen.has(key) || entry.isEntry) return [];
    seen.add(key);
    return [
      entry.file,
      ...(entry.imports ?? []).flatMap((each) => chunksOf(each, seen)),
    ];
  };
  const pages = {};
  for (const [, name, module] of declared) {
    // A page module only App.ts imports is listed by its source path; one
    // other pages import too (Blob, Search) became a shared chunk, listed
    // under its chunk's name.
    const key =
      `src/ui/pages/${module}.ts` in manifest
        ? `src/ui/pages/${module}.ts`
        : Object.keys(manifest).find(
            (each) => each.startsWith("_") && manifest[each].name === module,
          );
    const files = key === undefined ? [] : chunksOf(key);
    if (files.length === 0)
      throw new Error(
        `build-ui: no chunk for ${name} (src/ui/pages/${module}.ts)`,
      );
    pages[name] = files;
  }
  await writeFile(join(out, "pages.json"), `${JSON.stringify(pages)}\n`);
}

await main();
