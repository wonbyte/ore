import { execFileSync } from "node:child_process";

// Keeps a public GitHub repository public on ore, in step with GitHub:
// the demo copies of ember and stratadb at git.wonbyte.dev, run by the
// "demo repositories" workflow (one job per repository). GitHub stays
// where their commits land; ore follows. Safe to run again: each step
// checks what is already there.
//
//   1. Mints a one-day, admin-scoped token for ORE_LOGIN with the operator
//      token (masked in the log at once, revoked at the end).
//   2. Imports github.com/SOURCE_REPO as ORE_LOGIN/<name> unless it exists,
//      public, with GitHub's description, and waits for the copy to finish.
//   2b. Copies its issues and pull requests from GitHub: the whole lot
//      until a first copy has finished, then on each run an update (what
//      is new since the last finished copy, and changes to what was
//      copied).
//   3. Makes it public if it is not, and gives it GitHub's current
//      description.
//   4. Pushes the checkout's default branch and tags to it (never forced:
//      a ref ore has moved on its own is reported, not overwritten).
//
// Required environment: ORE_URL, ADMIN_TOKEN, ORE_LOGIN, SOURCE_REPO
// (owner/name on github.com); optional GITHUB_TOKEN, used only to read the
// repository from GitHub (its description, issues and pull requests). Run from a full clone of SOURCE_REPO with
// its default branch checked out.

const env = process.env;
for (const name of ["ORE_URL", "ADMIN_TOKEN", "ORE_LOGIN", "SOURCE_REPO"]) {
  if (!env[name]) {
    console.error(`demo-repos: ${name} is not set`);
    process.exit(2);
  }
}
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(env.SOURCE_REPO)) {
  console.error("demo-repos: SOURCE_REPO is not owner/name");
  process.exit(2);
}
const base = env.ORE_URL.replace(/\/$/, "");
const login = env.ORE_LOGIN;
const name = env.SOURCE_REPO.split("/")[1];
const repoPath = `/api/repos/${login}/${name}`;

async function call(method, path, { token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON; the status says enough.
  }
  return { status: response.status, json };
}

function fail(step, result) {
  // Error bodies carry a reason and a request id, never a secret.
  console.error(
    `demo-repos: ${step} answered ${result.status}`,
    result.json ?? "",
  );
  throw new Error(step);
}

// GitHub's own view of the repository: its description and default branch.
// With GITHUB_TOKEN (the workflow's own, read-only) GitHub's rate limit is
// the job's, not the runner's shared address's.
const github = await fetch(`https://api.github.com/repos/${env.SOURCE_REPO}`, {
  headers: {
    accept: "application/vnd.github+json",
    ...(env.GITHUB_TOKEN
      ? { authorization: `Bearer ${env.GITHUB_TOKEN}` }
      : {}),
  },
  signal: AbortSignal.timeout(30_000),
});
if (!github.ok) {
  console.error(`demo-repos: GitHub answered ${github.status}`);
  process.exit(1);
}
const source = await github.json();
if (source.private) {
  console.error(`demo-repos: ${env.SOURCE_REPO} is private on GitHub`);
  process.exit(1);
}
const branch = source.default_branch;

const issued = await call("POST", `/admin/users/${login}/tokens`, {
  token: env.ADMIN_TOKEN,
  body: { label: "demo repositories", scope: "admin", expiresInDays: 1 },
});
if (issued.status !== 201) fail("minting a token", issued);
const token = issued.json.token;
// Masked before anything else is printed.
console.log(`::add-mask::${token}`);
console.log(
  `minted token ${issued.json.id} (expires ${issued.json.expiresAt})`,
);

try {
  // 2. Import, unless the repository exists.
  let current = await call("GET", repoPath, { token });
  if (current.status === 404) {
    const imported = await call("POST", "/api/repos/import", {
      token,
      body: {
        name,
        source: { url: `https://github.com/${env.SOURCE_REPO}.git` },
        description: (source.description ?? "").slice(0, 300),
        visibility: "public",
      },
    });
    if (imported.status !== 202 && imported.status !== 201)
      fail("starting the import", imported);
    console.log(`importing ${env.SOURCE_REPO} as ${login}/${name}`);
  } else if (current.status !== 200 && current.status !== 503) {
    fail("reading the repository", current);
  }
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    current = await call("GET", repoPath, { token });
    const state = current.json?.state;
    if (current.status === 200 && state === "active") break;
    if (state === "import_failed") fail("the import", current);
    if (Date.now() > deadline) fail("waiting for the import", current);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  console.log(`${login}/${name} is active`);

  // 2b. Its issues and pull requests from GitHub's API (with this job's
  // token, for its rate limit), waited for, as the token ends with the
  // job: a first copy until one has finished (ore refuses it once the
  // repository has issues of its own), then an update on each run.
  const issuesPath = `${repoPath}/import/github`;
  const before = await call("GET", issuesPath, { token });
  if (before.status !== 200) fail("reading the issue import", before);
  let job = before.json?.import ?? null;
  // A first copy that never finished has no `from`: it is tried again.
  const first =
    job === null || (job.state === "failed" && job.from === undefined);
  if (first || job.state !== "running") {
    const started = await call("POST", issuesPath, {
      token,
      body: {
        source: env.SOURCE_REPO,
        ...(env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : {}),
        ...(first ? {} : { update: true }),
      },
    });
    job = started.status === 202 ? started.json.import : null;
    if (job === null)
      console.log(
        `issues and pull requests not ${first ? "copied" : "updated"} (${started.status}): ${started.json?.reason ?? "no reason given"}`,
      );
  }
  if (job !== null) {
    const until = Date.now() + 15 * 60_000;
    while (job?.state === "running" && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const read = await call("GET", issuesPath, { token });
      job = read.status === 200 ? read.json?.import : null;
    }
    const counts = job?.counts
      ? ` (${job.counts.issues} issues, ${job.counts.pulls} pull requests, ${job.counts.comments} comments added; ${job.counts.updated ?? 0} updated)`
      : "";
    console.log(
      `issues and pull requests${job?.from ? ", updated" : ""}: ${job?.state ?? "unknown"}${counts}${job?.error ? ` (${job.error})` : ""}`,
    );
  }

  // 3. Public, with GitHub's current description.
  const description = (source.description ?? "").slice(0, 300);
  const changes = {
    ...(current.json.visibility !== "public" ? { visibility: "public" } : {}),
    ...(description !== current.json.description ? { description } : {}),
  };
  if (Object.keys(changes).length > 0) {
    const updated = await call("PATCH", repoPath, { token, body: changes });
    if (updated.status !== 200) fail("updating the repository", updated);
    if (changes.visibility) console.log(`${login}/${name} is now public`);
    if (changes.description !== undefined)
      console.log(`${login}/${name} has GitHub's description`);
  }

  // 4. The default branch and tags, as GitHub has them. The token travels
  // in an extra header from git's environment, never on a command line or
  // in a URL.
  const remote = `${base}/${login}/${name}.git`;
  const header = `Authorization: Basic ${Buffer.from(`x:${token}`).toString("base64")}`;
  let output;
  try {
    output = execFileSync(
      "git",
      [
        "push",
        "--porcelain",
        remote,
        `HEAD:refs/heads/${branch}`,
        "refs/tags/*:refs/tags/*",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: header,
        },
      },
    );
  } catch (error) {
    // git's own report: the refused ref and its reason. It never holds the
    // header.
    console.error(`demo-repos: pushing to ${login}/${name} failed`);
    console.error(String(error.stdout ?? "") + String(error.stderr ?? ""));
    throw new Error("push");
  }
  const moved = output
    .split("\n")
    .filter((line) => /^[ +*-]\t/.test(line) && !line.includes("[up to date]"));
  console.log(
    moved.length === 0
      ? `${login}/${name} already matches GitHub`
      : `updated ${moved.length} ref(s) on ${login}/${name}:\n${moved.join("\n")}`,
  );
} finally {
  const revoked = await call("DELETE", `/api/user/tokens/${issued.json.id}`, {
    token,
  });
  console.log(
    revoked.status === 204
      ? `revoked token ${issued.json.id}`
      : `could not revoke token ${issued.json.id} (${revoked.status}); it expires in a day`,
  );
}
