// One-time setup of ore on ore (README, "ore on ore"), run by the
// "ore on ore setup" workflow so that every secret stays inside GitHub
// Actions. Safe to run again: each step checks what is already there.
//
//   1. Mints a one-day, admin-scoped token for ORE_LOGIN with the operator
//      token (masked in the log at once, revoked at the end).
//   2. Imports SOURCE_URL as ORE_LOGIN/REPO_NAME unless it exists, and
//      waits for the import to finish.
//   3. Adds an admin-only rule for main (keeping any other rules), which
//      also lets main's runs receive secrets.
//   4. Sets the deploy step's secrets from this job's environment.
//   5. Starts a CI run for main and prints its id.
//
// Required environment: ORE_URL, ADMIN_TOKEN, ORE_LOGIN, REPO_NAME,
// SOURCE_URL and the variables named in DEPLOY_SECRETS.

const DEPLOY_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "STRATADB_TOKEN",
  "ADMIN_TOKEN",
  "PAT_PEPPER",
  "CI_SECRETS_KEY",
];

const env = process.env;
for (const name of [
  "ORE_URL",
  "ORE_LOGIN",
  "REPO_NAME",
  "SOURCE_URL",
  ...DEPLOY_SECRETS,
]) {
  if (!env[name]) {
    console.error(`ore-on-ore: ${name} is not set`);
    process.exit(2);
  }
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

  // 3. main restricted to admins, other rules kept.
  const rules = await call("GET", `${repoPath}/branch-rules`, { token });
  if (rules.status !== 200) fail("reading branch rules", rules);
  const existing = rules.json.rules ?? [];
  const others = existing.filter((rule) => rule.pattern !== "main");
  const main = existing.find((rule) => rule.pattern === "main") ?? {
    pattern: "main",
  };
  const next = {
    rules: [...others, { ...main, requiredRole: "admin" }],
    ...(rules.json.tagRules ? { tagRules: rules.json.tagRules } : {}),
  };
  const putRules = await call("PUT", `${repoPath}/branch-rules`, {
    token,
    body: next,
  });
  if (putRules.status !== 200) fail("setting branch rules", putRules);
  console.log("main is admin-only");

  // 4. The deploy step's secrets.
  for (const name of DEPLOY_SECRETS) {
    const set = await call("PUT", `${repoPath}/ci/secrets/${name}`, {
      token,
      body: { value: env[name] },
    });
    if (set.status !== 204) fail(`setting secret ${name}`, set);
    console.log(`secret ${name} set`);
  }

  // 5. A run for main's tip.
  const run = await call("POST", `${repoPath}/ci/runs`, {
    token,
    body: { ref: "main" },
  });
  if (run.status !== 202 && run.status !== 200) fail("starting a CI run", run);
  console.log(
    `CI run for ${run.json.ref} at ${run.json.sha}: ${run.json.id ?? "not started"}${run.json.error ? ` (${run.json.error})` : ""}`,
  );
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
