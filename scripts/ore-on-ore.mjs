import { execFileSync } from "node:child_process";

// Setup and sync of ore on ore (docs/development.md, "ore on ore"), run by the
// "ore on ore setup" workflow so that every secret stays inside GitHub
// Actions. Safe to run again: each step checks what is already there.
//
//   1. Mints a one-day, admin-scoped token for ORE_LOGIN with the operator
//      token (masked in the log at once, revoked at the end).
//   2. Imports SOURCE_URL as ORE_LOGIN/REPO_NAME unless it exists, and
//      waits for the import to finish.
//   2b. Makes it public, like the GitHub repository, and gives it the
//       GitHub repository's description.
//   3. Adds an admin-only rule for main (keeping any other rules), which
//      also lets main's runs receive secrets, with a batched merge queue.
//   4. Sets the deploy step's secrets from this job's environment.
//   4b. With MIRROR_TOKEN set (a GitHub token that may push to SOURCE_URL),
//      stores it as the repository secret GITHUB_MIRROR_TOKEN and sets the
//      repository's mirror to SOURCE_URL, so pushes to ore are copied back
//      to GitHub.
//   5. Pushes PUSH_SHA (the workflow's commit) to main in ore, so ore holds
//      what GitHub holds; the push starts a CI run through ore's queue as
//      any push does. If main already had that commit, starts a run for
//      main through the API instead.
//   6. Run by hand (RERUN_FAILED=true), restarts that commit's run if it
//      failed (not if it was cancelled).
//
// Required environment: ORE_URL, ADMIN_TOKEN, ORE_LOGIN, REPO_NAME,
// SOURCE_URL, PUSH_SHA and the variables named in DEPLOY_SECRETS. Run from
// a checkout that has PUSH_SHA and its history.

const DEPLOY_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "STRATADB_TOKEN",
  "ADMIN_TOKEN",
  "PAT_PEPPER",
  "CI_SECRETS_KEY",
  "OAUTH_CLIENT_ID",
  "OAUTH_CLIENT_SECRET",
  // ore-ci's R2 keys: ore's pipeline deploys ore-ci too, when it changed.
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
];

// The most pull requests main's merge queue tests in one CI run.
const MERGE_QUEUE_BATCH = 5;

const env = process.env;
for (const name of [
  "ORE_URL",
  "ORE_LOGIN",
  "REPO_NAME",
  "SOURCE_URL",
  "PUSH_SHA",
  "PUSH_REF",
  ...DEPLOY_SECRETS,
]) {
  if (!env[name]) {
    // ore's own deploy step (.ore/ci.json) names every deploy secret, so
    // git.wonbyte.dev runs with GitHub sign-in on. To turn it off, take
    // the OAuth names out of DEPLOY_SECRETS and of that step together.
    console.error(`ore-on-ore: ${name} is not set`);
    process.exit(2);
  }
}
// Only GitHub's main is pushed to ore's main (the workflow checks this
// too): anything else there would be deployed by ore's pipeline.
if (env.PUSH_REF !== "refs/heads/main") {
  console.error(
    `ore-on-ore: refusing to sync ${env.PUSH_REF}; run it from main`,
  );
  process.exit(2);
}
if (!/^[0-9a-f]{40}$/.test(env.PUSH_SHA)) {
  console.error("ore-on-ore: PUSH_SHA is not a commit id");
  process.exit(2);
}
const base = env.ORE_URL.replace(/\/$/, "");
const login = env.ORE_LOGIN;
const repo = env.REPO_NAME;
const repoPath = `/api/repos/${login}/${repo}`;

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

// GitHub's description of SOURCE_URL (public, so no token is needed;
// GITHUB_TOKEN, the workflow's own, only lifts the rate limit). null when
// GitHub cannot be read: the description is then left as it is.
async function githubDescription() {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(
    env.SOURCE_URL,
  );
  if (!match) return null;
  try {
    const response = await fetch(`https://api.github.com/repos/${match[1]}`, {
      headers: {
        accept: "application/vnd.github+json",
        ...(env.GITHUB_TOKEN
          ? { authorization: `Bearer ${env.GITHUB_TOKEN}` }
          : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return null;
    return ((await response.json()).description ?? "").slice(0, 300);
  } catch {
    return null;
  }
}

function fail(step, result) {
  // Error bodies carry a reason and a request id, never a secret.
  console.error(
    `ore-on-ore: ${step} answered ${result.status}`,
    result.json ?? "",
  );
  throw new Error(step);
}

const issued = await call("POST", `/admin/users/${login}/tokens`, {
  token: env.ADMIN_TOKEN,
  body: { label: "ore-on-ore setup", scope: "admin", expiresInDays: 1 },
});
if (issued.status !== 201) fail("minting a setup token", issued);
const token = issued.json.token;
// Masked before anything else is printed.
console.log(`::add-mask::${token}`);
console.log(
  `minted setup token ${issued.json.id} (expires ${issued.json.expiresAt})`,
);

try {
  // 2. Import, unless the repository exists.
  let current = await call("GET", repoPath, { token });
  if (current.status === 404) {
    const imported = await call("POST", "/api/repos/import", {
      token,
      body: { name: repo, source: { url: env.SOURCE_URL } },
    });
    if (imported.status !== 202 && imported.status !== 201)
      fail("starting the import", imported);
    console.log(`importing ${env.SOURCE_URL} as ${login}/${repo}`);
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
  console.log(`${login}/${repo} is active`);

  // 2b. Public, as the GitHub repository is: anyone may browse ore's own
  // code, issues and CI runs on ore without an account. CI secrets, the
  // mirror and settings stay admin-only, and step logs redact secret
  // values, as GitHub's public Actions logs do.
  const description = await githubDescription();
  const changes = {
    ...(current.json.visibility !== "public" ? { visibility: "public" } : {}),
    ...(description !== null && description !== current.json.description
      ? { description }
      : {}),
  };
  if (Object.keys(changes).length > 0) {
    const updated = await call("PATCH", repoPath, { token, body: changes });
    if (updated.status !== 200) fail("updating the repository", updated);
    if (changes.visibility) console.log(`${login}/${repo} is now public`);
    if (changes.description !== undefined)
      console.log(`${login}/${repo} has GitHub's description`);
  }

  // 3. main restricted to admins and merging through a batched merge
  // queue (up to MERGE_QUEUE_BATCH pull requests per CI run), other rules
  // and main's other settings kept.
  const rules = await call("GET", `${repoPath}/branch-rules`, { token });
  if (rules.status !== 200) fail("reading branch rules", rules);
  const existing = rules.json.rules ?? [];
  const others = existing.filter((rule) => rule.pattern !== "main");
  const main = existing.find((rule) => rule.pattern === "main") ?? {
    pattern: "main",
  };
  const next = {
    rules: [
      ...others,
      {
        ...main,
        requiredRole: "admin",
        mergeQueue: true,
        mergeQueueBatch: MERGE_QUEUE_BATCH,
      },
    ],
    ...(rules.json.tagRules ? { tagRules: rules.json.tagRules } : {}),
  };
  const putRules = await call("PUT", `${repoPath}/branch-rules`, {
    token,
    body: next,
  });
  if (putRules.status !== 200) fail("setting branch rules", putRules);
  console.log(
    `main is admin-only, with a merge queue of batches up to ${MERGE_QUEUE_BATCH}`,
  );

  // 4. The deploy step's secrets.
  for (const name of DEPLOY_SECRETS) {
    const set = await call("PUT", `${repoPath}/ci/secrets/${name}`, {
      token,
      body: { value: env[name] },
    });
    if (set.status !== 204) fail(`setting secret ${name}`, set);
    console.log(`secret ${name} set`);
  }

  // 4b. The mirror back to GitHub, when a token for it is given.
  if (env.MIRROR_TOKEN) {
    const token_ = await call(
      "PUT",
      `${repoPath}/ci/secrets/GITHUB_MIRROR_TOKEN`,
      {
        token,
        body: { value: env.MIRROR_TOKEN },
      },
    );
    if (token_.status !== 204) fail("setting the mirror token", token_);
    const mirror = await call("PUT", `${repoPath}/mirror`, {
      token,
      body: { url: env.SOURCE_URL, tokenSecret: "GITHUB_MIRROR_TOKEN" },
    });
    if (mirror.status !== 200) fail("setting the mirror", mirror);
    console.log(`mirror set to ${env.SOURCE_URL}`);
  } else {
    console.log("no MIRROR_TOKEN: mirror left as it is");
  }

  // 5. ore's main brought up to GitHub's commit; the push starts a run.
  // The token travels in an extra header from git's environment, never on
  // a command line or in a URL.
  const remote = `${base}/${login}/${repo}.git`;
  const header = `Authorization: Basic ${Buffer.from(`x:${token}`).toString("base64")}`;
  let output;
  try {
    output = execFileSync(
      "git",
      ["push", "--porcelain", remote, `${env.PUSH_SHA}:refs/heads/main`],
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
    // git's own report: the refused ref and its reason, such as a main in
    // ore that has commits GitHub lacks. It never holds the header.
    console.error(`ore-on-ore: pushing ${env.PUSH_SHA} to ore's main failed`);
    console.error(String(error.stdout ?? "") + String(error.stderr ?? ""));
    throw new Error("push");
  }
  const pushed = !output.includes("[up to date]");
  console.log(
    pushed
      ? `pushed ${env.PUSH_SHA} to ${login}/${repo} main`
      : `${login}/${repo} main is already at ${env.PUSH_SHA}`,
  );

  let run = null;
  if (pushed) {
    // The queue delivers the push within seconds; its run appears then.
    const until = Date.now() + 120_000;
    while (run === null && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const runs = await call("GET", `${repoPath}/ci/runs`, { token });
      run =
        runs.json?.runs?.find(
          // The push also starts a mirror run for the same commit; the CI
          // run is the one to report.
          (entry) => entry.sha === env.PUSH_SHA && entry.trigger !== "mirror",
        ) ?? null;
    }
  }
  if (run === null) {
    const started = await call("POST", `${repoPath}/ci/runs`, {
      token,
      body: { ref: "main" },
    });
    if (started.status !== 202 && started.status !== 200)
      fail("starting a CI run", started);
    run = started.json;
  }
  console.log(
    `CI run for ${run.ref} at ${run.sha}: ${run.id ?? "not started"}${run.error ? ` (${run.error})` : ""}`,
  );

  // 6. Started by hand (RERUN_FAILED=true): a commit has one run, so a run
  //    that failed for a reason outside the commit (a runner that lost its
  //    log stream) is restarted rather than reported again. A cancelled
  //    run was stopped on purpose and is left alone. Best effort: the sync
  //    itself has succeeded by now.
  if (env.RERUN_FAILED === "true" && !pushed && run.id) {
    const current = await call("GET", `${repoPath}/ci/runs/${run.id}`, {
      token,
    });
    const status = current.status === 200 ? current.json.status : null;
    if (status === "failed") {
      const restarted = await call(
        "POST",
        `${repoPath}/ci/runs/${run.id}/rerun`,
        { token },
      );
      console.log(
        restarted.status === 202
          ? `CI run ${run.id} had failed; restarted`
          : `CI run ${run.id} had failed; restarting it was refused (${restarted.status})`,
      );
    } else if (status === "expired") {
      console.log(
        `CI run ${run.id} is past CI's retention and cannot be restarted; push a new commit to run CI again`,
      );
    } else if (status === null) {
      console.log(
        `could not read CI run ${run.id} (${current.status}); not restarting it`,
      );
    } else {
      console.log(`CI run ${run.id} is ${status}; not restarting it`);
    }
  }
} finally {
  const revoked = await call("DELETE", `/api/user/tokens/${issued.json.id}`, {
    token,
  });
  console.log(
    revoked.status === 204
      ? `revoked setup token ${issued.json.id}`
      : `could not revoke setup token ${issued.json.id} (${revoked.status}); it expires in a day`,
  );
}
