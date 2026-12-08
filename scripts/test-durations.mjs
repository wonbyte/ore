#!/usr/bin/env node
// Refreshes test/durations.json, the time each test file takes, which the
// CI shards split the suite by (test/sequencer.ts).
//
//   npm run test:durations
//
// Runs the whole suite with scripts/durations-reporter.mjs beside the
// default reporter. Only a run that passes is recorded: a failing or
// timed-out file's time says little about its usual one. Files that no
// longer exist are dropped. Times are rounded to 100 ms so a refresh
// changes only the files whose time really moved.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = join(root, "test", "durations.json");

async function measure() {
  const dir = await mkdtemp(join(tmpdir(), "ore-durations-"));
  try {
    const out = join(dir, "times.json");
    const ran = spawnSync(
      "npx",
      [
        "vitest",
        "run",
        "--reporter=default",
        "--reporter=./scripts/durations-reporter.mjs",
      ],
      {
        cwd: root,
        stdio: "inherit",
        env: { ...process.env, ORE_DURATIONS_OUT: out },
      },
    );
    if (ran.error) throw ran.error;
    const report = existsSync(out)
      ? JSON.parse(await readFile(out, "utf8"))
      : null;
    if (ran.status !== 0 || report?.reason !== "passed") {
      console.error(
        "test-durations: the suite did not pass; test/durations.json is unchanged",
      );
      process.exit(ran.status || 1);
    }
    return report.times;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const times = await measure();
  const durations = {};
  for (const [path, ms] of Object.entries(times))
    if (existsSync(join(root, path)))
      durations[path] = Math.max(100, Math.round(ms / 100) * 100);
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
