// Checks the web UI's built files against their size budgets
// (ui/budget.json), compressed as a browser fetches them, and fails when
// one is over. Run after `npm run build:ui`; `npm test` runs both.

import { existsSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const budget = JSON.parse(
  readFileSync(new URL("../ui/budget.json", import.meta.url), "utf8"),
);
let over = false;
for (const [file, limit] of Object.entries(budget)) {
  if (file.startsWith("/")) continue;
  if (!Number.isFinite(limit) || limit <= 0) {
    over = true;
    console.error(
      `budget: ${file} has no limit in bytes (${JSON.stringify(limit)})`,
    );
    continue;
  }
  const path = new URL(`../public/ui/${file}`, import.meta.url);
  if (!existsSync(path)) {
    over = true;
    console.error(`budget: public/ui/${file} is missing: run npm run build:ui`);
    continue;
  }
  const bytes = readFileSync(path);
  const size = gzipSync(bytes, { level: 9 }).byteLength;
  const share = Math.round((size / limit) * 100);
  const line = `budget: ${file} ${(size / 1024).toFixed(1)} KiB of ${(limit / 1024).toFixed(1)} KiB gzipped (${share}%)`;
  if (size > limit) {
    over = true;
    console.error(`${line}: over budget`);
  } else console.log(line);
}
if (over) {
  console.error(
    "budget: the web UI is over its size budget, or the budget is wrong (ui/budget.json): make it smaller, or raise the limit on purpose in its own commit",
  );
  process.exit(1);
}
