#!/usr/bin/env node
// Refreshes test/durations.json, the time each test file takes, which the
// CI shards split the suite by (test/sequencer.ts).
//
//   npm run test:durations                      # runs the whole suite
//   node scripts/test-durations.mjs report.json # from an existing report
//
// The report is vitest's JSON reporter's (--reporter=json). Files the
// report does not cover keep their old time; files that no longer exist
// are dropped. Times are rounded to 100 ms so a refresh changes only the
// files whose time really moved.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = join(root, "test", "durations.json");

async function report(given) {
  if (given !== undefined) return JSON.parse(await readFile(given, "utf8"));
  const dir = await mkdtemp(join(tmpdir(), "ore-durations-"));
  try {
    const out = join(dir, "report.json");
    const ran = spawnSync(
      "npx",
      [
        "vitest",
        "run",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${out}`,
      ],
      { cwd: root, stdio: "inherit" },
    );
    if (ran.error) throw ran.error;
    if (!existsSync(out)) {
      console.error("test-durations: vitest wrote no report");
      process.exit(ran.status || 1);
    }
    return JSON.parse(await readFile(out, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { testResults } = await report(process.argv[2]);
  if (!Array.isArray(testResults)) {
    console.error("test-durations: not a vitest JSON report");
    process.exit(1);
  }
  let old = {};
  try {
    old = JSON.parse(await readFile(target, "utf8"));
  } catch {
    // None yet.
  }
  const durations = {};
  for (const [path, ms] of Object.entries(old))
    if (existsSync(join(root, path))) durations[path] = ms;
  for (const file of testResults) {
    const ms = file.endTime - file.startTime;
    if (typeof file.name !== "string" || !Number.isFinite(ms) || ms < 0)
      continue;
    const path = relative(root, file.name).split(sep).join("/");
    durations[path] = Math.max(100, Math.round(ms / 100) * 100);
  }
  const sorted = Object.fromEntries(
    Object.entries(durations).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  await writeFile(target, `${JSON.stringify(sorted, null, 2)}\n`);
  const total = Object.values(sorted).reduce((sum, ms) => sum + ms, 0);
  console.log(
    `test-durations: ${Object.keys(sorted).length} files, ${Math.round(total / 1000)} s in all`,
  );
}

await main();
