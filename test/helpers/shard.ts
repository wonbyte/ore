// The split behind test/sequencer.ts, apart from vitest's Node-side
// modules so test/shard.test.ts can check it inside workerd.

export type Durations = Readonly<Record<string, number>>;

function median(values: readonly number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// The paths of shard `index` (1-based) of `count`, from the paths of every
// test file. Pure, for the tests.
export function shardByDuration(
  paths: readonly string[],
  durations: Durations,
  index: number,
  count: number,
): Set<string> {
  const known = paths
    .map((path) => durations[path])
    .filter((ms): ms is number => ms !== undefined);
  const fallback = median(known);
  const weighed = [...new Set(paths)]
    .map((path) => ({ path, ms: durations[path] ?? fallback }))
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : 1));
  const loads = Array.from({ length: count }, () => 0);
  const mine = new Set<string>();
  for (const { path, ms } of weighed) {
    let least = 0;
    for (let shard = 1; shard < count; shard++)
      if (loads[shard]! < loads[least]!) least = shard;
    loads[least]! += ms;
    if (least === index - 1) mine.add(path);
  }
  return mine;
}
