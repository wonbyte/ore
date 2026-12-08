// Splits the suite across CI shards by how long each test file takes, not
// by vitest's default (an even count of files in hash order), which put
// the slow files together: one shard of ore's pipeline ran minutes longer
// than the other, and a run waits for its slowest shard.
//
// test/durations.json holds each file's last measured time in ms,
// refreshed with `npm run test:durations` (scripts/test-durations.mjs) from a
// full run's JSON report. Files are dealt longest first, each to the shard
// with the least time so far (ties to the lower shard, files of equal
// time by path), so every shard computes the same split from the same
// list. A file the record does not know counts as the record's median: a
// new test file lands somewhere sensible until the next refresh.

import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { shardByDuration, type Durations } from "./helpers/shard";

function readDurations(file: string): Durations {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    const durations: Record<string, number> = {};
    for (const [path, ms] of Object.entries(parsed))
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0)
        durations[path] = ms;
    return durations;
  } catch {
    // No record (or a broken one): every file weighs the same, which is
    // vitest's own split by count.
    return {};
  }
}

export default class DurationSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const { config } = this.ctx;
    const { index, count } = config.shard!;
    const durations = readDurations(
      join(config.root, "test", "durations.json"),
    );
    const pathOf = (spec: TestSpecification) =>
      relative(config.root, spec.moduleId).split(sep).join("/");
    const mine = shardByDuration(files.map(pathOf), durations, index, count);
    return files.filter((spec) => mine.has(pathOf(spec)));
  }
}
