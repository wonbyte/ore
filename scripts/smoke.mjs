// Read-only smoke test against a deployed ore. Checks that the Worker is
// up, answers health, refuses anonymous API calls with the documented
// error shape, and challenges git clients. Nothing is written.
//
//   SMOKE_URL=https://git.wonbyte.dev node scripts/smoke.mjs

const base = (process.env.SMOKE_URL ?? "").replace(/\/$/, "");
if (base === "") {
  console.error("smoke: SMOKE_URL is not set");
  process.exit(2);
}

// A first deploy creates the custom domain's DNS record and certificate
// moments before this script runs, so the hostname may not resolve, or TLS
// may not be ready, for a little while. Wait for /health to answer before
// checking anything; only a network failure is retried, never a wrong
// answer. SMOKE_WAIT_SECONDS bounds the wait (default 180).
const waitSeconds = Number(process.env.SMOKE_WAIT_SECONDS ?? "180");
const deadline = Date.now() + waitSeconds * 1000;
for (let attempt = 1; ; attempt += 1) {
  try {
    await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
    break;
  } catch (error) {
    const reason =
      error?.cause?.code ??
      error?.cause?.message ??
      error?.message ??
      String(error);
    if (Date.now() >= deadline) {
      console.error(
        `smoke: ${base} still unreachable after ${waitSeconds}s (${reason})`,
      );
      process.exit(1);
    }
    console.log(
      `wait ${base} not reachable yet (attempt ${attempt}: ${reason}); retrying in 5s`,
    );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) failures += 1;
}

const health = await fetch(`${base}/health`);
check("health answers 200", health.status === 200, `status ${health.status}`);
check(
  "health carries a request id",
  health.headers.get("x-request-id") !== null,
);
const healthBody = await health.json().catch(() => null);
check("health body", healthBody?.ok === true && healthBody?.service === "ore");

const me = await fetch(`${base}/api/user`);
check(
  "anonymous API call is refused",
  me.status === 401,
  `status ${me.status}`,
);
const meBody = await me.json().catch(() => null);
check(
  "error shape",
  meBody?.error === "unauthorized" && typeof meBody?.requestId === "string",
);

const refs = await fetch(
  `${base}/nobody/nothing.git/info/refs?service=git-upload-pack`,
);
check(
  "git route challenges anonymous clients",
  refs.status === 401 &&
    refs.headers.get("www-authenticate") === 'Basic realm="ore"',
  `status ${refs.status}`,
);

const admin = await fetch(`${base}/admin/users`, {
  method: "POST",
  body: "{}",
});
check(
  "operator route needs the operator token",
  admin.status === 401,
  `status ${admin.status}`,
);

const issue = await fetch(`${base}/admin/users/nobody/tokens`, {
  method: "POST",
  body: "{}",
});
check(
  "token recovery route needs the operator token",
  issue.status === 401,
  `status ${issue.status}`,
);

const reserved = await fetch(`${base}/admin/reserved-owners`);
check(
  "reserved-name audit needs the operator token",
  reserved.status === 401,
  `status ${reserved.status}`,
);

// With the operator token (the deploy passes it): warn about any reserved
// name an existing account already holds, whose pages ore's own now hide.
// It reads only, and a warning does not fail the deploy.
const adminToken = process.env.ADMIN_TOKEN ?? "";
if (adminToken !== "") {
  const audit = await fetch(`${base}/admin/reserved-owners`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const found = await audit.json().catch(() => null);
  check(
    "reserved-name audit answers",
    audit.status === 200 && Array.isArray(found?.taken),
    `status ${audit.status}`,
  );
  if (Array.isArray(found?.taken)) {
    for (const owner of found.taken)
      console.log(
        `::warning title=Reserved name taken::The ${owner.kind} "${owner.name}" holds a name ore reserves for its own pages; its pages are hidden until it is renamed.`,
      );
    console.log(
      `reserved names checked: ${found.checked.length}; taken: ${
        found.taken.map((owner) => owner.name).join(", ") || "none"
      }`,
    );
  }
}

if (failures > 0) {
  console.error(`smoke: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("smoke: all checks passed");
