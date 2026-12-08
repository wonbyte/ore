// The CI shards' split by duration (test/sequencer.ts).

import { describe, expect, it } from "vitest";
import { shardByDuration } from "./helpers/shard";

const split = (
  paths: string[],
  durations: Record<string, number>,
  count: number,
) =>
  Array.from({ length: count }, (_, i) =>
    [...shardByDuration(paths, durations, i + 1, count)].sort(),
  );

describe("shardByDuration", () => {
  it("balances time, not file count", () => {
    const durations = { "a.ts": 100, "b.ts": 60, "c.ts": 30, "d.ts": 20 };
    const shards = split(Object.keys(durations), durations, 2);
    expect(shards).toEqual([["a.ts"], ["b.ts", "c.ts", "d.ts"]]);
  });

  it("gives every file to exactly one shard, the same way each time", () => {
    const paths = Array.from({ length: 23 }, (_, i) => `t${i}.ts`);
    const durations = Object.fromEntries(
      paths.map((path, i) => [path, (i * 37) % 11]),
    );
    const shards = split(paths, durations, 3);
    expect(shards.flat().sort()).toEqual([...paths].sort());
    expect(split([...paths].reverse(), durations, 3)).toEqual(shards);
  });

  it("weighs a file it does not know as the median", () => {
    const durations = { "a.ts": 10, "b.ts": 10, "c.ts": 50 };
    const shards = split(["a.ts", "b.ts", "c.ts", "new.ts"], durations, 2);
    expect(shards).toEqual([["c.ts"], ["a.ts", "b.ts", "new.ts"]]);
    // No record at all: an even split by count.
    const even = split(["w", "x", "y", "z"], {}, 2);
    expect(even.map((shard) => shard.length)).toEqual([2, 2]);
  });
});
