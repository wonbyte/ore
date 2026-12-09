// Compares two sets of web UI screenshots, page by page: those
// scripts/ui-audit.mjs took of a base (main) and of a head (this branch),
// as scripts/ui-compare.sh takes them. Writes an HTML report of the pages
// that differ (base, head, and the changed pixels in red over a faded
// base) and exits 1 when any page differs by more than the threshold.
//
//   node scripts/ui-compare.mjs <base dir> <head dir> [--out=dir] [--threshold=0.1]
//
// The threshold is a percentage of a page's pixels. A pixel differs when
// any channel moves by more than a small tolerance, so antialiasing noise
// between two renders of the same page does not count. The images are
// compared in Chromium (Playwright), so no image library is needed.
// Exits 2 when it cannot run.
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [baseDir, headDir] = args.filter((a) => !a.startsWith("--"));
const out = resolve(flag("out") ?? "ui-compare");
const threshold = Number(flag("threshold") ?? "0.1");
// How far a channel (0-255) may move before the pixel counts as changed.
const TOLERANCE = 24;

if (baseDir === undefined || headDir === undefined || !(threshold >= 0)) {
  console.error(
    "usage: node scripts/ui-compare.mjs <base dir> <head dir> [--out=dir] [--threshold=0.1]",
  );
  process.exit(2);
}
for (const dir of [baseDir, headDir])
  if (!existsSync(dir)) {
    console.error(`ui-compare: no such directory: ${dir}`);
    process.exit(2);
  }

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  console.error("ui-compare: needs the playwright package and its Chromium");
  process.exit(2);
}

const pngs = (dir) =>
  new Set(readdirSync(dir).filter((name) => name.endsWith(".png")));
const base = pngs(baseDir);
const head = pngs(headDir);
const names = [...new Set([...base, ...head])].sort();
const dataUrl = (path) =>
  `data:image/png;base64,${readFileSync(path).toString("base64")}`;

// Runs in the page: decodes both images, counts the pixels that differ and
// draws them in red over a faded base, the size of the larger of the two.
async function diff({ a, b, tolerance }) {
  const load = (src) =>
    new Promise((done, fail) => {
      const image = new Image();
      image.onload = () => done(image);
      image.onerror = () => fail(new Error("cannot decode image"));
      image.src = src;
    });
  const [left, right] = await Promise.all([load(a), load(b)]);
  const width = Math.max(left.width, right.width);
  const height = Math.max(left.height, right.height);
  const pixels = (image) => {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  };
  const p = pixels(left);
  const q = pixels(right);
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  const shown = context.createImageData(width, height);
  const o = shown.data;
  let changed = 0;
  for (let i = 0; i < p.length; i += 4) {
    const moved =
      Math.abs(p[i] - q[i]) > tolerance ||
      Math.abs(p[i + 1] - q[i + 1]) > tolerance ||
      Math.abs(p[i + 2] - q[i + 2]) > tolerance ||
      Math.abs(p[i + 3] - q[i + 3]) > tolerance;
    if (moved) {
      changed++;
      o[i] = 230;
      o[i + 1] = 0;
      o[i + 2] = 40;
      o[i + 3] = 255;
    } else {
      const grey = (p[i] + p[i + 1] + p[i + 2]) / 3;
      o[i] = o[i + 1] = o[i + 2] = 255 - (255 - grey) * 0.25;
      o[i + 3] = 255;
    }
  }
  context.putImageData(shown, 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return {
    changed,
    total: width * height,
    resized: left.width !== right.width || left.height !== right.height,
    png: btoa(binary),
  };
}

let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  console.error(
    `ui-compare: cannot start Chromium: ${e.message.split("\n")[0]}`,
  );
  process.exit(2);
}
const rows = [];
try {
  const page = await browser.newPage();
  for (const name of names) {
    if (!base.has(name) || !head.has(name)) {
      rows.push({
        name,
        note: base.has(name) ? "only in base" : "only in head",
      });
      continue;
    }
    const result = await page.evaluate(diff, {
      a: dataUrl(join(baseDir, name)),
      b: dataUrl(join(headDir, name)),
      tolerance: TOLERANCE,
    });
    const share = (result.changed / result.total) * 100;
    if (share > threshold || result.resized)
      rows.push({ name, share, resized: result.resized, png: result.png });
  }
} finally {
  await browser.close();
}

mkdirSync(join(out, "diff"), { recursive: true });
const escape = (text) =>
  text.replace(
    /[&<>"]/g,
    (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`,
  );
const sections = rows.map((row) => {
  if (row.png !== undefined)
    writeFileSync(join(out, "diff", row.name), Buffer.from(row.png, "base64"));
  const label =
    row.note ??
    `${row.share.toFixed(2)}% of pixels${row.resized ? ", size changed" : ""}`;
  const img = (src, alt) =>
    `<figure><figcaption>${alt}</figcaption><img src="${escape(src)}" alt="${alt}"></figure>`;
  const images = [
    base.has(row.name) ? img(resolve(baseDir, row.name), "base") : "",
    head.has(row.name) ? img(resolve(headDir, row.name), "head") : "",
    row.png !== undefined ? img(`diff/${row.name}`, "changed pixels") : "",
  ].join("");
  return `<section><h2>${escape(row.name)} <small>${escape(label)}</small></h2><div class="row">${images}</div></section>`;
});
writeFileSync(
  join(out, "index.html"),
  `<!doctype html><meta charset="utf-8"><title>UI compare</title>
<style>body{font:14px system-ui;margin:24px}small{color:#666;font-weight:normal}.row{display:flex;gap:12px;align-items:flex-start}figure{margin:0;flex:1;min-width:0}img{max-width:100%;border:1px solid #ccc}</style>
<h1>UI compare: ${rows.length} of ${names.length} screenshots differ</h1>
<p>Threshold ${threshold}% of a page's pixels; base ${escape(resolve(baseDir))}, head ${escape(resolve(headDir))}.</p>
${sections.join("\n")}
`,
);
for (const row of rows)
  console.log(
    `ui-compare: ${row.name}: ${row.note ?? `${row.share.toFixed(2)}% of pixels${row.resized ? ", size changed" : ""}`}`,
  );
console.log(
  `ui-compare: ${rows.length} of ${names.length} screenshots differ (report: ${join(out, "index.html")})`,
);
process.exit(rows.length > 0 ? 1 : 0);
