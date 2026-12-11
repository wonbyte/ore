#!/usr/bin/env node
// Lands the current branch on ore: pushes it to wonbyte/ore, opens a pull
// request into main (or finds the open one), and turns on auto-merge, which
// puts it in main's merge queue. ore is where main lives; GitHub's main is
// ore's mirror.
//
//   node scripts/ore-pull.mjs --title "..." [--body-file FILE] [--wait]
//
// --title      the pull request's title (needed when it opens one)
// --body-file  a file holding its description (Markdown)
// --wait       wait for the pull request to merge (or close), printing the
//              queue's progress; exits 1 if it closes without merging
//
// Environment:
//   ORE_URL    ore's address (default https://git.wonbyte.dev)
//   ORE_REPO   owner/name (default wonbyte/ore)
//   ORE_TOKEN  a personal access token with write on the repository. Left
//              unset where a proxy adds the credential (Claude Code cloud
//              sessions): then no Authorization header is sent and git
//              pushes without one. The token is sent only to ORE_URL, in a
//              header, and never printed.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ORE_URL = (process.env.ORE_URL ?? "https://git.wonbyte.dev").replace(
  /\/+$/,
  "",
);
const ORE_REPO = process.env.ORE_REPO ?? "wonbyte/ore";
const TOKEN = process.env.ORE_TOKEN ?? "";
const BASE = "main";
const WAIT_MINUTES = 90;

// Without a token the credential comes from the HTTPS proxy, but Node's
// fetch goes straight to the host unless NODE_USE_ENV_PROXY is set when
// Node starts: run again with it (git already uses the proxy).
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "";
if (TOKEN === "" && proxy !== "" && process.env.NODE_USE_ENV_PROXY !== "1") {
  try {
    execFileSync(process.execPath, process.argv.slice(1), {
      stdio: "inherit",
      env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
    });
    process.exit(0);
  } catch (error) {
    process.exit(typeof error.status === "number" ? error.status : 1);
  }
}

function usage(message) {
  if (message) console.error(`ore-pull: ${message}`);
  console.error(
    "usage: node scripts/ore-pull.mjs --title TITLE [--body-file FILE] [--wait]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let title;
let body;
let wait = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--title") title = args[++i];
  else if (arg === "--body-file") body = readFileSync(args[++i] ?? "", "utf8");
  else if (arg === "--wait") wait = true;
  else usage(`unknown argument ${arg}`);
}
if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ORE_REPO))
  usage("ORE_REPO must be owner/name");

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { encoding: "utf8" }).trim();
}

async function api(method, path, payload) {
  const headers = { accept: "application/json" };
  if (TOKEN !== "") headers.authorization = `Bearer ${TOKEN}`;
  if (payload !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${ORE_URL}/api/repos/${ORE_REPO}${path}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text === "" ? null : JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  return { status: response.status, data };
}

function fail(step, result) {
  console.error(
    `ore-pull: ${step} failed (${result.status}): ${JSON.stringify(result.data)}`,
  );
  process.exit(1);
}

const branch = git("rev-parse", "--abbrev-ref", "HEAD");
if (branch === "HEAD" || branch === BASE)
  usage(`check out a topic branch first (on ${branch})`);
const sha = git("rev-parse", "HEAD");

// 1. The branch, pushed to ore. Forced: a topic branch is rewritten when
// it is rebased onto a newer main.
const remote = `${ORE_URL}/${ORE_REPO}.git`;
const gitAuth =
  TOKEN === "" ? [] : ["-c", `http.extraHeader=Authorization: Bearer ${TOKEN}`];
try {
  execFileSync(
    "git",
    [
      ...gitAuth,
      "push",
      "--force",
      "--quiet",
      remote,
      `HEAD:refs/heads/${branch}`,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
} catch {
  console.error(`ore-pull: pushing ${branch} to ${ORE_REPO} failed`);
  process.exit(1);
}
console.log(`pushed ${sha.slice(0, 7)} to ${ORE_REPO} ${branch}`);

// 2. The pull request: the open one for this branch, or a new one.
const list = await api("GET", `/pulls?state=open&base=${BASE}&limit=100`);
if (list.status !== 200) fail("listing pull requests", list);
let pull = (list.data.pulls ?? []).find(
  (each) => each.head === branch && each.headRepo === undefined,
);
if (pull === undefined) {
  if (!title) usage("--title is needed to open a pull request");
  const opened = await api("POST", "/pulls", {
    title,
    head: branch,
    base: BASE,
    ...(body !== undefined ? { body } : {}),
  });
  if (opened.status !== 201) fail("opening the pull request", opened);
  pull = opened.data;
  console.log(`opened pull request #${pull.number}`);
} else {
  const changes = {};
  if (title) changes.title = title;
  if (body !== undefined) changes.body = body;
  if (Object.keys(changes).length > 0) {
    const edited = await api("PATCH", `/pulls/${pull.number}`, changes);
    if (edited.status !== 200) fail("updating the pull request", edited);
  }
  console.log(`pull request #${pull.number} is open for ${branch}`);
}
const link = `${ORE_URL}/${ORE_REPO}/pulls/${pull.number}`;
console.log(link);

// 3. Auto-merge at this commit: main has a merge queue, so this queues it.
const auto = await api("PUT", `/pulls/${pull.number}/auto-merge`, {
  method: "squash",
  sha,
});
if (auto.status !== 200) fail("turning on auto-merge", auto);
console.log(
  auto.data?.merged
    ? `merged #${pull.number}`
    : `auto-merge is on: #${pull.number} lands through ${BASE}'s merge queue`,
);
if (!wait || auto.data?.merged) process.exit(0);

// 4. Waiting: the queue tests it (with up to four others), then lands it.
const deadline = Date.now() + WAIT_MINUTES * 60_000;
let last = "";
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  const now = await api("GET", `/pulls/${pull.number}`);
  if (now.status !== 200) continue;
  if (now.data.state === "merged") {
    console.log(`merged #${pull.number}`);
    process.exit(0);
  }
  if (now.data.state === "closed") {
    console.error(`ore-pull: #${pull.number} was closed without merging`);
    process.exit(1);
  }
  const queue = await api("GET", `/merge-queue?branch=${BASE}`);
  const entry = (queue.data?.entries ?? []).find(
    (each) => each.number === pull.number,
  );
  const blockers = (now.data.blockers ?? [])
    .map((each) => each.reason ?? each.kind ?? JSON.stringify(each))
    .join("; ");
  const status = entry
    ? `in the queue: ${entry.state}`
    : blockers !== ""
      ? `blocked: ${blockers}`
      : "waiting to enter the queue";
  if (status !== last) console.log(status);
  last = status;
}
console.error(
  `ore-pull: #${pull.number} did not merge in ${WAIT_MINUTES} minutes`,
);
process.exit(1);
