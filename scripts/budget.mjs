// Checks the web UI's built files against their size budgets
// (ui/budget.json), compressed as a browser fetches them, and fails when
// one is over. Run after `npm run build:ui`; `npm test` runs both.
//
// Three limits:
//   client.js  the bundle every page loads first;
//   style.css  the stylesheet;
//   page       the most code any one page loads: the bundle, the page's
//              chunk and every chunk that chunk imports, in all.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";

const ui = new URL("../public/ui/", import.meta.url);
const budget = JSON.parse(
  readFileSync(new URL("../ui/budget.json", import.meta.url), "utf8"),
);
let over = false;
const fail = (message) => {
  over = true;
  console.error(message);
};

const gzipped = new Map();
function size(file) {
  if (!gzipped.has(file))
    gzipped.set(
      file,
      gzipSync(readFileSync(new URL(file, ui)), { level: 9 }).byteLength,
    );
  return gzipped.get(file);
}

// The chunks a file imports, as paths under public/ui/: static imports
// (`from"./x.js"`, `import"./x.js"`) are loaded with it.
function imports(file) {
  const text = readFileSync(new URL(file, ui), "utf8");
  const dir = file.includes("/")
    ? file.slice(0, file.lastIndexOf("/") + 1)
    : "";
  const found = new Set();
  for (const match of text.matchAll(
    /(?:\bfrom\s*|\bimport\s*)["'](\.{1,2}\/[^"']+\.js)["']/g,
  )) {
    const path = new URL(match[1], new URL(dir, "file:///")).pathname.slice(1);
    found.add(path);
  }
  return found;
}

function closure(file) {
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length > 0)
    for (const next of imports(queue.shift()))
      if (!seen.has(next) && existsSync(new URL(next, ui))) {
        seen.add(next);
        queue.push(next);
      }
  return seen;
}

function report(name, bytes, limit, detail = "") {
  if (!Number.isFinite(limit) || limit <= 0) {
    fail(`budget: ${name} has no limit in bytes (${JSON.stringify(limit)})`);
    return;
  }
  const share = Math.round((bytes / limit) * 100);
  const line = `budget: ${name} ${(bytes / 1024).toFixed(1)} KiB of ${(limit / 1024).toFixed(1)} KiB gzipped (${share}%)${detail}`;
  if (bytes > limit) fail(`${line}: over budget`);
  else console.log(line);
}

for (const file of ["client.js", "style.css"]) {
  if (!existsSync(new URL(file, ui))) {
    fail(`budget: public/ui/${file} is missing: run npm run build:ui`);
    continue;
  }
  report(file, size(file), budget[file]);
}

if (existsSync(new URL("client.js", ui))) {
  // The pages: the chunks the bundle loads with import() (src/ui/App.ts),
  // which it names; a chunk it does not name is left from another build.
  const entry = closure("client.js");
  const named = readFileSync(new URL("client.js", ui), "utf8");
  const pages = existsSync(new URL("chunks/", ui))
    ? readdirSync(new URL("chunks/", ui))
        .map((name) => `chunks/${name}`)
        .filter((file) => !entry.has(file) && named.includes(file))
    : [];
  let heaviest = { file: "client.js", bytes: 0 };
  for (const file of pages) {
    const bytes = [...new Set([...entry, ...closure(file)])].reduce(
      (sum, each) => sum + size(each),
      0,
    );
    if (bytes > heaviest.bytes) heaviest = { file, bytes };
  }
  if (pages.length === 0)
    heaviest.bytes = [...entry].reduce((sum, each) => sum + size(each), 0);
  report(
    "page",
    heaviest.bytes,
    budget["page"],
    ` (the heaviest: ${heaviest.file.replace(/^chunks\//, "")})`,
  );
}

if (over) {
  console.error(
    "budget: the web UI is over its size budget, or the budget is wrong (ui/budget.json): make it smaller, or raise the limit on purpose in its own commit",
  );
  process.exit(1);
}
