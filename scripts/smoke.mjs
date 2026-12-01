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

if (failures > 0) {
  console.error(`smoke: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("smoke: all checks passed");
