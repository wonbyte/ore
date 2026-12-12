// Fetches the source of one release of ore and stratadb into the install's
// work directory, and installs their build dependencies.
//
// A release is a tag of each repository. ore serves git over HTTPS but no
// tarball of a tag, so the default source is a shallow `git clone --branch
// <tag>` from git.wonbyte.dev. The source is a setting
// (`release.source`), so an install can use a mirror, a `file://` URL, or
// (type "dir") a local checkout, which is copied as it is, whatever the
// version says: that is for trying out unreleased code.
//
// Each repository lands in <work>/releases/<version>/<repo>. A marker
// file beside it records that it is complete, so a fetch that failed
// half-way starts over and a finished one is reused.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** @typedef {import("./settings.mjs").Source} Source */
/** @typedef {import("./runner.mjs").Runner} Runner */

/**
 * @typedef {{
 *   runner: Runner,
 *   env: Record<string, string | undefined>,
 *   dryRun: boolean,
 *   say: (line: string) => void,
 *   run: (cmd: { command: string, args: string[], cwd: string, what: string }) => Promise<void>,
 *   prepared?: Set<string>,
 * }} ReleaseContext
 */

/** Directories never copied from a local checkout. */
const SKIP = new Set(["node_modules", ".git", ".wrangler"]);

/**
 * Where a release's two repositories go.
 * @param {string} work
 * @param {string} version
 */
export function releasePaths(work, version) {
  const dir = join(work, "releases", version.replace(/[^A-Za-z0-9._-]/g, "_"));
  return { dir, ore: join(dir, "ore"), stratadb: join(dir, "stratadb") };
}

/**
 * Fetches both repositories of `version` (unless already there).
 *
 * @param {ReleaseContext} ctx
 * @param {{ source: Source, version: string, work: string }} release
 */
export async function fetchRelease(ctx, { source, version, work }) {
  const paths = releasePaths(work, version);
  for (const repo of /** @type {const} */ (["stratadb", "ore"])) {
    const dest = paths[repo];
    const marker = `${dest}.fetched`;
    if (existsSync(marker)) {
      ctx.say(`${repo} ${version}: already fetched (${dest})`);
      continue;
    }
    if (ctx.dryRun) {
      ctx.say(
        source.type === "git"
          ? `would run git clone --depth 1 --branch ${version} ${source[repo]} ${dest}`
          : `would copy ${source[repo]} to ${dest} (without node_modules, .git, .wrangler)`,
      );
      continue;
    }
    rmSync(dest, { recursive: true, force: true });
    rmSync(`${dest}.prepared`, { force: true });
    mkdirSync(paths.dir, { recursive: true });
    if (source.type === "git") {
      await ctx.run({
        command: "git",
        args: [
          "clone",
          "--quiet",
          "--depth",
          "1",
          "--branch",
          version,
          "--",
          source[repo],
          dest,
        ],
        cwd: paths.dir,
        what: `fetch ${repo} ${version}`,
      });
    } else {
      ctx.say(`copying ${source[repo]} to ${dest}`);
      cpSync(source[repo], dest, {
        recursive: true,
        filter: (path) => !SKIP.has(basename(path)),
      });
    }
    writeFileSync(marker, `${version}\n`);
  }
  return paths;
}

/**
 * `npm ci` in each directory that needs it, once per release.
 *
 * @param {ReleaseContext} ctx
 * @param {{ dir: string, label: string }[]} dirs
 */
export async function prepare(ctx, dirs) {
  for (const { dir, label } of dirs) {
    const marker = `${dir}.prepared`;
    if (existsSync(marker) || ctx.prepared?.has(dir)) continue;
    await ctx.run({
      command: "npm",
      args: ["ci", "--no-audit", "--no-fund"],
      cwd: dir,
      what: `install ${label}'s build dependencies`,
    });
    ctx.prepared?.add(dir);
    if (!ctx.dryRun) writeFileSync(marker, "");
  }
}
