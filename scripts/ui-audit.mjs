// The web UI's layout, checked in a real browser: every page of a seeded
// repository, at desktop and phone widths and in dark mode, for the faults
// a screenshot shows and a unit test cannot -- a page that scrolls
// sideways, a button whose label wraps, buttons and fields side by side at
// different heights, table rows whose cells end unevenly, script errors.
// It also checks that selecting lines in a file view never moves the page.
//
//   UI_AUDIT_URL=http://127.0.0.1:8797 UI_AUDIT_ADMIN_TOKEN=... node scripts/ui-audit.mjs
//   node scripts/ui-audit.mjs --only=issue,pull --shots=/tmp/shots
//
// UI_AUDIT_ONLY and UI_AUDIT_SHOTS stand for --only and --shots (so
// scripts/e2e.sh passes them on). UI_AUDIT_STABLE takes screenshots two
// runs can compare (scripts/ui-compare.sh): fixed names for what it seeds,
// a wait for ore's event queue to settle, times, hashes and latencies
// drawn as fixed text, no caret or animation.
//
// It seeds its own users, organisation and repository through the API
// (fresh names each run), so it needs a local ore with an admin token and
// nothing else; scripts/e2e.sh runs it when Playwright is installed.
// Exits 1 with a list of findings or when seeding fails, 2 when it cannot run.

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const base = (process.env.UI_AUDIT_URL ?? "http://127.0.0.1:8797").replace(
  /\/$/,
  "",
);
const adminToken = process.env.UI_AUDIT_ADMIN_TOKEN ?? "";
const args = process.argv.slice(2);
const flag = (name) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = (flag("only") ?? process.env.UI_AUDIT_ONLY)?.split(",") ?? null;
const shots = flag("shots") ?? process.env.UI_AUDIT_SHOTS ?? null;
const stable = (process.env.UI_AUDIT_STABLE ?? "") !== "";

if (adminToken === "") {
  console.error("ui-audit: set UI_AUDIT_ADMIN_TOKEN (ore's ADMIN_TOKEN)");
  process.exit(2);
}
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  console.error("ui-audit: needs the playwright package and its Chromium");
  process.exit(2);
}
// axe-core, when it can be found (UI_AUDIT_AXE names its axe.min.js, else
// the package is resolved): each page is also checked against WCAG 2.1 A
// and AA in light and dark. Without it the accessibility check is skipped.
let axeSource = null;
try {
  const path =
    process.env.UI_AUDIT_AXE ??
    createRequire(import.meta.url).resolve("axe-core/axe.min.js");
  axeSource = readFileSync(path, "utf8");
} catch {
  console.log("ui-audit: axe-core not found; skipping the accessibility check");
}

// -- seeding ------------------------------------------------------------------

async function api(token, method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return text === "" ? null : JSON.parse(text);
}

// A file long enough that a line link has to scroll to its line.
// A wordmark in one colour, for the README's picture.
function logo(fill) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40" viewBox="0 0 160 40"><text x="0" y="30" font-family="sans-serif" font-size="30" fill="${fill}">app</text></svg>\n`;
}

function sourceFile() {
  const lines = [
    "// A small module, long enough to scroll.",
    'import { readFile } from "node:fs/promises";',
    "",
  ];
  for (let i = 1; i <= 60; i++)
    lines.push(
      `export async function step${i}(path: string): Promise<number> {`,
      `  const text = await readFile(path, "utf8"); // step ${i}`,
      `  return text.length + ${i};`,
      "}",
    );
  return lines.join("\n") + "\n";
}

function pushFirstCommit(owner, token, files) {
  const dir = mkdtempSync(join(tmpdir(), "ui-audit-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const git = (...rest) =>
      execFileSync(
        "git",
        [
          "-C",
          dir,
          // Whatever the developer's own git does on commit and push.
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "credential.helper=",
          ...rest,
        ],
        { stdio: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      );
    git("init", "--quiet", "--initial-branch=main");
    git("add", ".");
    git(
      "-c",
      "user.name=ui-audit",
      "-c",
      "user.email=ui-audit@example.com",
      "commit",
      "--quiet",
      "-m",
      "First commit",
    );
    const basic = Buffer.from(`x:${token}`).toString("base64");
    git(
      "-c",
      `http.extraHeader=Authorization: Basic ${basic}`,
      "push",
      "--quiet",
      `${base}/${owner}/app.git`,
      "main",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Runs in the page, for screenshots two runs can compare: what differs
// between any two runs of the same code is drawn as fixed text -- how long
// ago (a time element), commit and object hashes (hex with a digit, seven
// characters or more), which the seeded commits' times change, and how
// long a check took.
function steady() {
  for (const time of document.querySelectorAll("time"))
    time.textContent = "a while ago";
  // How long a check took (the status page's "12 ms").
  const took = /\b\d+(?:\.\d+)? ?ms\b/g;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const hex = /\b(?=[0-9a-f]*[0-9])[0-9a-f]{7,64}\b/g;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    // A text field's text is its value, not something drawn.
    if (node.parentElement?.closest("textarea, script, style")) continue;
    const fixed = node.data
      .replace(hex, (found) => "0".repeat(found.length))
      .replace(took, "0 ms");
    if (fixed !== node.data) node.data = fixed;
  }
}

// What seeding did reaches some pages through ore's event queue (your
// work, search, timelines, contributions), which a page shown too soon
// misses, and two runs would then differ by timing. For screenshots to
// compare, waits until the seeded user's work list has stopped changing
// (two reads two seconds apart alike), for at most half a minute.
async function settle(token) {
  const read = async () =>
    JSON.stringify(await api(token, "GET", "/api/user/work?state=open"));
  const until = Date.now() + 30_000;
  let last = await read();
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, 2000));
    const now = await read();
    if (now === last && now.includes('"number"')) return;
    last = now;
  }
}

async function seed() {
  // Fresh names each run, so it can seed a server again; fixed ones for
  // screenshots to compare, which come from a fresh server each time.
  const stamp = stable ? "cmp" : Date.now().toString(36);
  const owner = `ua${stamp}`;
  const other = `ub${stamp}`;
  const org = `uo${stamp}`;
  const admin = (method, path, body) => api(adminToken, method, path, body);
  const { token } = await admin("POST", "/admin/users", {
    login: owner,
    name: "Audit Owner",
    siteAdmin: true,
  });
  const { token: otherToken } = await admin("POST", "/admin/users", {
    login: other,
  });
  const as = (method, path, body) => api(token, method, path, body);
  const asOther = (method, path, body) => api(otherToken, method, path, body);
  const repo = `/api/repos/${owner}/app`;

  await as("POST", "/api/repos", {
    name: "app",
    visibility: "public",
    description: "A repository the layout audit fills",
  });
  // The first commit goes by git: the contents API edits a branch that
  // exists, and an empty repository has none.
  pushFirstCommit(owner, token, {
    // Written as a GitHub README often is: an HTML header with a picture
    // per theme, a <br> and relative links (src/ui/markdownhtml.ts).
    "README.md": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">',
      '    <img alt="app" src="docs/logo.svg" width="160">',
      "  </picture>",
      "</p>",
      "",
      '<p align="center">',
      "  <b>A repository for the layout audit.</b><br>",
      '  <a href="docs/guide.md">Guide</a> &middot; <a href="#tasks">Tasks</a>',
      "</p>",
      "",
      "## Tasks",
      "",
      "- [ ] one\n- [x] two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n",
    ].join("\n"),
    "docs/logo.svg": logo("#1f2328"),
    "docs/logo-dark.svg": logo("#f0f6fc"),
    "src/index.ts": sourceFile(),
    "docs/guide.md": "# Guide\n\nRead this first.\n",
  });
  await as("PUT", `${repo}/branches/feature`, { target: "main" });
  await as("PUT", `${repo}/collaborators/${other}`, { role: "write" });
  // The README's blob id on the branch: an edit names the version it changes.
  const tree = await as("GET", `${repo}/tree?ref=feature&path=`);
  const sha = tree.entries.find((e) => e.name === "README.md").oid;
  await asOther("PUT", `${repo}/contents/README.md`, {
    content: "# app\n\nA repository for the layout audit, with setup notes.\n",
    branch: "feature",
    message: "Add setup notes to the README",
    sha,
  });

  for (const label of [
    { name: "bug", color: "d73a4a", description: "Something is broken" },
    { name: "enhancement", color: "a2eeef", description: "A new feature" },
    { name: "good first issue", color: "7057ff" },
  ])
    await as("POST", `${repo}/labels`, label);
  await as("POST", `${repo}/milestones`, {
    title: "v1.0",
    description: "First stable release",
    dueOn: "2027-01-31",
  });
  await as("POST", `${repo}/issues`, {
    title: "Line numbers jump when clicked in the file view",
    body: "Clicking a line number scrolls the page.\n\n```ts\nconst x = 1;\n```\n\n- [ ] repro\n  - [ ] nested\n- [x] screenshot",
    labels: ["bug"],
  });
  await asOther("POST", `${repo}/issues`, {
    title:
      "Add a dark mode toggle to the header so people can switch without changing their system setting",
    body: "An explicit toggle would help.",
    labels: ["enhancement", "good first issue"],
  });
  await asOther("POST", `${repo}/issues/1/comments`, {
    body: `I can reproduce this too. @${owner} do you want a pull request?`,
  });
  await as("PUT", `${repo}/issues/1/pin`);
  const pull = await asOther("POST", `${repo}/pulls`, {
    title: "Add setup notes to the README",
    head: "feature",
    base: "main",
    body: "This adds setup notes.\n\nFixes #1",
  });
  await as("POST", `${repo}/pulls/${pull.number}/reviews`, {
    verdict: "comment",
    body: "Looks good overall, one nit.",
  });
  const release = await as("POST", `${repo}/releases`, {
    tag: "v0.1.0",
    target: "main",
    name: "First release",
    body: "## Highlights\n\n- Git hosting\n- Pull requests",
  });
  await as("POST", `${repo}/discussions`, {
    title: "Roadmap for next year",
    body: "What should come next?",
    category: "ideas",
  });
  await as("POST", `${repo}/wiki`, {
    title: "Home",
    body: "# Welcome\n\nThis is the **wiki**.\n\n| a | b |\n|---|---|\n| 1 | 2 |",
  });
  const gist = await as("POST", "/api/gists", {
    description: "A small helper",
    public: true,
    files: [
      {
        name: "hello.ts",
        content: "export const hello = (name: string) => `hi ${name}`;\n",
      },
    ],
  });
  const project = await as("POST", `${repo}/projects`, {
    title: "Launch",
    description: "Tracking launch work",
  });
  await as("PUT", `${repo}/star`);
  await asOther("PUT", `${repo}/star`);
  await as("POST", "/api/user/replies", {
    title: "Thanks",
    body: "Thanks for the report!",
  });
  await as("POST", "/api/orgs", { name: org });
  await as("POST", `/api/orgs/${org}/teams`, {
    name: "Core",
    description: "Core maintainers",
  });
  await as("PUT", `/api/orgs/${org}/members/${other}`, { role: "member" });
  const head = (await as("GET", `${repo}/branches/main`)).oid;

  return {
    token,
    owner,
    org,
    head,
    pull: pull.number,
    release: release.id,
    gist: gist.id,
    project: project.id,
  };
}

// -- the pages ----------------------------------------------------------------

function pages(s) {
  const r = `/${s.owner}/app`;
  return {
    home: "/",
    explore: "/explore",
    work: "/work",
    status: "/status",
    "site-search": "/search?q=line",
    gists: "/gists",
    "gist-new": "/gists/new",
    gist: `/gists/${s.owner}/${s.gist}`,
    "gist-revisions": `/gists/${s.owner}/${s.gist}/revisions`,
    settings: "/settings",
    org: `/settings/orgs/${s.org}`,
    "org-audit": `/settings/orgs/${s.org}/audit`,
    team: `/settings/orgs/${s.org}/teams/core`,
    admin: "/settings/admin",
    replies: "/settings/replies",
    stars: "/settings/stars",
    notifications: "/settings/notifications",
    owner: `/${s.owner}`,
    "owner-org": `/${s.org}`,
    repo: r,
    tree: `${r}/tree?path=src`,
    blob: `${r}/blob?path=src/index.ts`,
    "blob-markdown": `${r}/blob?path=README.md`,
    search: `${r}/search?q=readFile`,
    blame: `${r}/blame?path=src/index.ts`,
    "file-edit": `${r}/edit?path=README.md`,
    "file-new": `${r}/new`,
    upload: `${r}/upload`,
    workspace: `${r}/workspace`,
    stargazers: `${r}/stargazers`,
    packages: `${r}/packages`,
    insights: `${r}/insights`,
    discussions: `${r}/discussions`,
    "discussion-new": `${r}/discussions/new`,
    discussion: `${r}/discussions/1`,
    wiki: `${r}/wiki/home`,
    "wiki-edit": `${r}/wiki/home/edit`,
    "wiki-history": `${r}/wiki/home/history`,
    forks: `${r}/forks`,
    fork: `${r}/fork`,
    commits: `${r}/commits`,
    compare: `${r}/compare?base=main&head=feature`,
    commit: `${r}/commit/${s.head}`,
    branches: `${r}/branches`,
    activity: `${r}/activity`,
    ci: `${r}/ci`,
    environments: `${r}/environments`,
    bisect: `${r}/ci/bisect`,
    pulls: `${r}/pulls`,
    pull: `${r}/pulls/${s.pull}`,
    "pull-edit": `${r}/pulls/${s.pull}/edit`,
    "pull-commits": `${r}/pulls/${s.pull}/commits`,
    "pull-files": `${r}/pulls/${s.pull}/files`,
    issues: `${r}/issues`,
    issue: `${r}/issues/1`,
    "issue-edit": `${r}/issues/1/edit`,
    releases: `${r}/releases`,
    release: `${r}/releases/${s.release}`,
    "release-new": `${r}/releases/new`,
    projects: `${r}/projects`,
    project: `${r}/projects/${s.project}`,
    milestones: `${r}/milestones`,
    labels: `${r}/labels`,
    security: `${r}/security`,
    "repo-settings": `${r}/settings`,
    import: `${r}/settings/import`,
    delete: `${r}/delete`,
    "not-found": "/nobody-here/nothing",
  };
}

// -- the checks, run inside the page -----------------------------------------

// Returns one line per fault found on the page as it stands. `desktop` turns
// on the table checks: a phone view stacks some tables' cells on purpose.
function findFaults(desktop) {
  const out = [];
  const name = (e) => {
    const parts = [];
    for (
      let n = e;
      n && n !== document.body && parts.length < 4;
      n = n.parentElement
    ) {
      let s = n.tagName.toLowerCase();
      if (n.id) s += `#${n.id}`;
      else if (n.classList.length)
        s += `.${[...n.classList].slice(0, 2).join(".")}`;
      parts.unshift(s);
    }
    return parts.join(">");
  };
  const text = (e) =>
    (e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40);
  // Laid out and visible. Inside a closed <details> only its own summary
  // shows: Chromium still gives the rest a (squeezed) box.
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    if (getComputedStyle(e).visibility === "hidden") return false;
    // Climb from closed <details> to closed <details>: each must be
    // reached through its own summary.
    let n = e;
    for (;;) {
      const closed = n.parentElement?.closest("details:not([open])");
      if (!closed) return true;
      const own = n.parentElement === closed && n.tagName === "SUMMARY";
      if (!own && !closed.querySelector(":scope > summary")?.contains(n))
        return false;
      n = closed;
    }
  };
  const main = document.querySelector("main") ?? document.body;

  // The page scrolls sideways, or something sticks out past its right edge
  // without a scrolling box to hold it.
  if (document.documentElement.scrollWidth > innerWidth + 1)
    out.push(
      `page scrolls sideways: ${document.documentElement.scrollWidth}px wide in ${innerWidth}px`,
    );
  const held = (e) => {
    for (let n = e.parentElement; n; n = n.parentElement)
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(n).overflowX))
        return true;
    return false;
  };
  for (const e of main.querySelectorAll("*"))
    if (
      shown(e) &&
      e.getBoundingClientRect().right > innerWidth + 1 &&
      !held(e)
    )
      out.push(`off the right edge: ${name(e)} "${text(e)}"`);

  // A short control whose label breaks over two lines.
  for (const e of main.querySelectorAll(
    "button, summary, a.button, .badge, .label, nav a, .tab, th",
  )) {
    // A menu item may carry a second line (a saved reply's preview).
    if (e.matches("[role=menuitem]")) continue;
    const label = e.textContent.trim();
    if (!shown(e) || label === "" || label.length > 40) continue;
    const cs = getComputedStyle(e);
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
    const middles = [];
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!t.textContent.trim() || t.parentElement.closest(".visually-hidden"))
        continue;
      const range = document.createRange();
      range.selectNodeContents(t);
      for (const box of range.getClientRects())
        if (box.width > 0) middles.push((box.top + box.bottom) / 2);
    }
    middles.sort((a, b) => a - b);
    let lines = middles.length > 0 ? 1 : 0;
    for (let i = 1; i < middles.length; i++)
      if (middles[i] - middles[i - 1] > line * 0.6) lines++;
    if (lines > 1) out.push(`label wraps: ${name(e)} "${label}"`);
  }

  // Buttons and fields side by side in a row at different heights, or not
  // centred on one line.
  const controls =
    ":scope > button, :scope > summary, :scope > a.button, :scope > select, " +
    ":scope > input:not([type=hidden], [type=checkbox], [type=radio], [type=file]), " +
    ":scope > form > button, :scope > details > summary, :scope > .button-group, " +
    ":scope > form > input:not([type=hidden], [type=checkbox], [type=radio], [type=file])";
  for (const row of main.querySelectorAll("*")) {
    const cs = getComputedStyle(row);
    if (
      !cs.display.includes("flex") ||
      cs.flexDirection.startsWith("column") ||
      !shown(row)
    )
      continue;
    // Controls on one line: boxes whose vertical spans overlap.
    const lines = [];
    for (const c of row.querySelectorAll(controls)) {
      if (!shown(c)) continue;
      const r = c.getBoundingClientRect();
      const line = lines.find((l) =>
        l.some((b) => r.top < b.bottom && b.top < r.bottom),
      );
      if (line === undefined) lines.push([r]);
      else line.push(r);
    }
    for (const boxes of lines) {
      if (boxes.length < 2) continue;
      const heights = boxes.map((b) => Math.round(b.height));
      const middles = boxes.map((b) => Math.round((b.top + b.bottom) / 2));
      if (Math.max(...heights) - Math.min(...heights) > 2)
        out.push(
          `controls of different heights: ${name(row)} ${heights.join("/")}px`,
        );
      else if (Math.max(...middles) - Math.min(...middles) > 2)
        out.push(`controls off centre: ${name(row)}`);
    }
  }

  // Table cells laid out as something else, or a row whose cells end at
  // different heights (its rule breaks between them).
  if (desktop)
    for (const table of main.querySelectorAll("table")) {
      if (!shown(table) || getComputedStyle(table).display !== "table")
        continue;
      for (const cell of table.querySelectorAll("td, th"))
        if (shown(cell) && getComputedStyle(cell).display !== "table-cell")
          out.push(`table cell not a cell: ${name(cell)}`);
      for (const tr of table.querySelectorAll("tr")) {
        const bottoms = [...tr.children]
          .filter(shown)
          .map((c) => Math.round(c.getBoundingClientRect().bottom));
        if (
          bottoms.length > 1 &&
          Math.max(...bottoms) - Math.min(...bottoms) > 1
        )
          out.push(`table row cells end unevenly: ${name(tr)}`);
      }
    }
  return [...new Set(out)];
}

// -- the run ------------------------------------------------------------------

const views = [
  { tag: "desktop", viewport: { width: 1280, height: 900 }, scheme: "light" },
  { tag: "phone", viewport: { width: 390, height: 844 }, scheme: "light" },
  { tag: "dark", viewport: { width: 1280, height: 900 }, scheme: "dark" },
];

let seeded;
try {
  seeded = await seed();
  if (stable) await settle(seeded.token);
} catch (e) {
  console.error(`ui-audit: seeding the test data failed: ${e.message}`);
  process.exit(1);
}
const all = pages(seeded);
const chosen = Object.entries(all).filter(
  ([key]) => only === null || only.includes(key),
);
if (shots !== null) mkdirSync(shots, { recursive: true });

let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  console.error(
    `ui-audit: cannot start Chromium (npx playwright install chromium): ${e.message.split("\n")[0]}`,
  );
  process.exit(2);
}
const findings = [];
try {
  for (const view of views) {
    const context = await browser.newContext({
      viewport: view.viewport,
      colorScheme: view.scheme,
    });
    const page = await context.newPage();
    let errors = [];
    page.on("pageerror", (e) => errors.push(`script error: ${e.message}`));
    // A missing stylesheet, script, image or font fails the page; a 404 from
    // the API is often expected, and the console reports both alike.
    page.on("response", (r) => {
      const kind = r.request().resourceType();
      if (
        r.status() === 404 &&
        ["stylesheet", "script", "image", "font"].includes(kind)
      )
        errors.push(`missing ${kind}: ${new URL(r.url()).pathname}`);
    });
    page.on("console", (m) => {
      if (m.type() === "error" && !/status of 404/.test(m.text()))
        errors.push(`console error: ${m.text().slice(0, 200)}`);
    });
    await page.goto(`${base}/login`);
    await page.fill("#token", seeded.token);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.startsWith("/login")),
      page.click('form[action="/login"] button[type=submit]'),
    ]);
    for (const [key, path] of chosen) {
      errors = [];
      await page.goto(base + path, { waitUntil: "networkidle" });
      const filled = view.tag === "desktop" ? await checkFilled(page) : [];
      const rendered = await page.evaluate(checkMarkdown);
      // The page as a visitor first sees it: before the checks below tab
      // through it and open its disclosures.
      if (shots !== null) {
        if (stable) await page.evaluate(steady);
        await page.screenshot({
          path: `${shots}/${key}-${view.tag}.png`,
          fullPage: true,
          ...(stable ? { animations: "disabled", caret: "hide" } : {}),
        });
      }
      const faults = await page.evaluate(findFaults, view.tag !== "phone");
      const access =
        axeSource !== null && view.tag !== "phone"
          ? await checkAccess(page)
          : [];
      const focus = view.tag === "desktop" ? await checkFocus(page) : [];
      // Again with every disclosure in the page open, outermost first, so
      // the forms behind "Edit", "Review" or "Delete…" are checked too.
      await page.evaluate(() => {
        for (const d of document.querySelectorAll("main details"))
          d.open = true;
      });
      const opened = await page.evaluate(findFaults, view.tag !== "phone");
      for (const fault of [
        ...faults,
        ...opened
          .filter((f) => !faults.includes(f))
          .map((f) => `${f} (opened)`),
        ...access,
        ...focus,
        ...filled,
        ...rendered,
        ...errors,
      ])
        findings.push(`${view.tag} ${key} (${path}): ${fault}`);
    }
    if (view.tag === "desktop" && (only === null || only.includes("blob")))
      findings.push(...(await checkLines(page, `${base}${all.blob}`)));
    if (view.tag === "desktop" && (only === null || only.includes("repo")))
      findings.push(...(await checkKeyboard(page, all)));
    await context.close();
  }
} finally {
  await browser.close();
}

// Rendered Markdown that shows HTML as text, or a shown image that did not
// load (relative README images come from the repository).
function checkMarkdown() {
  const found = [];
  for (const block of document.querySelectorAll(".markdown")) {
    const tag = /<\/?(?:p|a|img|b|br|picture|div)(?:\s[^<>]*)?>/i.exec(
      block.textContent ?? "",
    );
    if (tag !== null) found.push(`Markdown shows HTML as text: ${tag[0]}`);
    for (const a of block.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href");
      if (
        href.startsWith("#") &&
        document.getElementById(href.slice(1)) === null
      )
        found.push(`a link to no anchor: ${href}`);
      // A README's relative links name files in the repository.
      if (
        block.closest(".readme") !== null &&
        !/^(\/|#|[a-z][a-z0-9+.-]*:)/i.test(href)
      )
        found.push(`a relative link left unresolved: ${href}`);
    }
    for (const img of block.querySelectorAll("img")) {
      if (img.getClientRects().length === 0) continue;
      if (img.complete && img.naturalWidth === 0)
        found.push(`an image did not load: ${img.getAttribute("src")}`);
    }
  }
  return found;
}

// Tabbing through the page: every stop shows where focus is (WCAG 2.4.7),
// as an outline or a ring-like shadow, not only a colour change. The
// first 60 stops: the header, the tabs and the page's own controls.
// Text fields the server filled (an edit form's text, the rules as JSON)
// that are empty once the script has adopted the page: the page as served
// again, beside the page as it stands.
async function checkFilled(page) {
  const served = await (await page.request.get(page.url())).text();
  return page.evaluate((html) => {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const live = [...document.querySelectorAll("textarea")];
    const found = [];
    parsed.querySelectorAll("textarea").forEach((field, i) => {
      if (field.value.trim() === "") return;
      const now = field.id !== "" ? document.getElementById(field.id) : live[i];
      if (now instanceof HTMLTextAreaElement && now.value === "")
        found.push(
          `a text field the server filled is empty: ${field.id !== "" ? `#${field.id}` : `textarea[name=${field.name}]`}`,
        );
    });
    return found;
  }, served);
}

async function checkFocus(page) {
  const out = new Set();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    const fault = await page.evaluate(() => {
      const e = document.activeElement;
      if (!(e instanceof HTMLElement) || e === document.body) return null;
      const cs = getComputedStyle(e);
      const outline =
        cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 1;
      const ring = /0px 0px 0px [2-9](\.\d+)?px/.test(cs.boxShadow);
      if (outline || ring) return null;
      let what = e.tagName.toLowerCase();
      if (e.classList.length) what += `.${[...e.classList].join(".")}`;
      const label = (e.getAttribute("aria-label") ?? e.textContent ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 30);
      return `${what} "${label}"`;
    });
    if (fault !== null) out.add(`focus not shown: ${fault}`);
  }
  return [...out];
}

// The page against WCAG 2.1 A and AA, as axe-core judges it: one line per
// rule broken, with up to three of the elements that break it.
async function checkAccess(page) {
  // Evaluated, not added as a script tag: ore's CSP refuses inline scripts.
  await page.evaluate(axeSource);
  const violations = await page.evaluate(async () => {
    const result = await globalThis.axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
      },
    });
    return result.violations.map((v) => ({
      id: v.id,
      help: v.help,
      targets: v.nodes.map((n) => n.target.join(" ")),
    }));
  });
  return violations.map(
    (v) =>
      `a11y ${v.id}: ${v.help} -- ${v.targets.slice(0, 3).join(", ")}${v.targets.length > 3 ? ` and ${v.targets.length - 3} more` : ""}`,
  );
}

// Selecting lines: a link to a range lands with its first line below the
// sticky header, and clicking or shift-clicking a line number selects
// without moving the page.
async function checkLines(page, url) {
  const out = [];
  await page.goto(`${url}#L120-L130`, { waitUntil: "networkidle" });
  await page.waitForTimeout(200);
  const state = () =>
    page.evaluate(() => {
      const selected = [...document.querySelectorAll(".line.selected")].map(
        (e) => e.id,
      );
      const header = document.querySelector("header.top");
      const first = document.getElementById(selected[0] ?? "");
      return {
        selected,
        hash: location.hash,
        scrollY: Math.round(scrollY),
        firstTop: first ? Math.round(first.getBoundingClientRect().top) : null,
        headerBottom: header
          ? Math.round(header.getBoundingClientRect().bottom)
          : 0,
      };
    });
  let s = await state();
  if (s.selected.length !== 11)
    out.push(`lines: #L120-L130 selected ${s.selected.length} lines`);
  if (s.firstTop === null || s.firstTop < s.headerBottom)
    out.push(
      `lines: #L120-L130 left its first line under the header (top ${s.firstTop}, header ${s.headerBottom})`,
    );
  const before = s.scrollY;
  await page.click('a.ln[href$="#L125"]');
  s = await state();
  if (s.hash !== "#L125" || s.selected.length !== 1)
    out.push(
      `lines: a click on 125 gave ${s.hash} with ${s.selected.length} selected`,
    );
  if (s.scrollY !== before)
    out.push(`lines: a click on 125 moved the page by ${s.scrollY - before}px`);
  await page.click('a.ln[href$="#L121"]', { modifiers: ["Shift"] });
  s = await state();
  if (s.hash !== "#L121-L125" || s.selected.length !== 5)
    out.push(
      `lines: a shift-click on 121 gave ${s.hash} with ${s.selected.length} selected`,
    );
  if (s.scrollY !== before)
    out.push(`lines: a shift-click moved the page by ${s.scrollY - before}px`);
  return out;
}

if (findings.length > 0) {
  console.error(`ui-audit: ${findings.length} findings`);
  for (const f of findings) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  `ui-audit: ${chosen.length} pages at ${views.length} views, no findings`,
);

// Keyboard and screen-reader paths axe cannot see: the skip link, where
// focus lands after the client moves to another page, and the two dialogs
// (command palette, keyboard shortcuts) holding focus while open and
// giving it back when closed.
async function checkKeyboard(page, all) {
  const out = [];
  const active = () =>
    page.evaluate(() => {
      const a = document.activeElement;
      if (a === null || a === document.body) return "body";
      const text = (a.textContent ?? "").trim().replace(/\s+/g, " ");
      return `${a.tagName.toLowerCase()}${a.id ? "#" + a.id : ""}${
        a.className && typeof a.className === "string"
          ? "." + a.className.trim().split(/\s+/).join(".")
          : ""
      }|${text.slice(0, 40)}|${a.closest("dialog[open]")?.id ?? ""}`;
    });

  // The first Tab stop is a skip link, and following it puts focus on the
  // main region.
  await page.goto(`${base}${all.repo}`, { waitUntil: "networkidle" });
  await page.keyboard.press("Tab");
  const first = await active();
  if (!first.startsWith("a") || !first.includes("skip"))
    out.push(`keyboard: the first Tab stop is ${first}, not a skip link`);
  else {
    await page.keyboard.press("Enter");
    const after = await active();
    if (!after.startsWith("main"))
      out.push(`keyboard: the skip link leaves focus on ${after}`);
  }

  // Moving to another page in the client puts focus on its heading, so a
  // screen reader reads where the user arrived.
  await page.goto(`${base}${all.repo}`, { waitUntil: "networkidle" });
  await page.focus(`nav.tabs a[href$="/issues"]`);
  await page.keyboard.press("Enter");
  await page.waitForURL((url) => url.pathname.endsWith("/issues"));
  await page.waitForTimeout(800);
  const landed = await active();
  if (!landed.startsWith("h1") && !landed.startsWith("main"))
    out.push(`keyboard: after moving to Issues, focus is on ${landed}`);

  // Each dialog holds focus while open and returns it on Escape.
  for (const [what, open] of [
    ["command palette", () => page.keyboard.press("Control+k")],
    ["keyboard shortcuts", () => page.keyboard.press("Shift+Slash")],
  ]) {
    await page.goto(`${base}${all.repo}`, { waitUntil: "networkidle" });
    await page.focus(`nav.tabs a[href$="/issues"]`);
    const before = await active();
    await open();
    await page.waitForTimeout(200);
    const inside = await active();
    if (inside.split("|")[2] === "") {
      out.push(`keyboard: opening the ${what} leaves focus on ${inside}`);
      continue;
    }
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press("Tab");
      const now = await active();
      if (now.split("|")[2] === "") {
        out.push(`keyboard: Tab leaves the open ${what} for ${now}`);
        break;
      }
    }
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const back = await active();
    if (back !== before)
      out.push(
        `keyboard: closing the ${what} puts focus on ${back}, not ${before}`,
      );
  }
  return out;
}
