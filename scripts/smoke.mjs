// Read-only smoke test against a deployed ore. Checks that the Worker is
// up, answers health, refuses anonymous API calls with the documented
// error shape, and challenges git clients. Nothing is written.
//
//   SMOKE_URL=https://git.wonbyte.dev node scripts/smoke.mjs
//
// With SMOKE_SSH_HOST (and OpenSSH installed) it also checks git over SSH
// end to end: the host answers with its host key (SMOKE_SSH_HOST_KEY, the
// public key line, if given) and refuses a key that belongs to no one,
// which only happens once the connection has crossed Spectrum, the
// Worker, the gateway container and ore's key lookup.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
// It reads only, and neither a taken name nor a failed audit fails the
// deploy: each is a warning. GitHub shows a "::warning" line as an
// annotation; ore's CI shows it as the plain log line it is, which starts
// with "WARNING" so it stands out there too.
function warn(title, message) {
  console.log(`::warning title=${title}::WARNING: ${message}`);
}
const adminToken = process.env.ADMIN_TOKEN ?? "";
if (adminToken !== "") {
  const audit = await fetch(`${base}/admin/reserved-owners`, {
    headers: { authorization: `Bearer ${adminToken}` },
  }).catch((error) => error);
  const found =
    audit instanceof Response && audit.status === 200
      ? await audit.json().catch(() => null)
      : null;
  if (!Array.isArray(found?.taken) || !Array.isArray(found?.checked)) {
    warn(
      "Reserved-name audit failed",
      `the reserved-name audit did not answer (${
        audit instanceof Response ? `status ${audit.status}` : String(audit)
      }); run it again with GET /admin/reserved-owners.`,
    );
  } else {
    for (const owner of found.taken)
      warn(
        "Reserved name taken",
        `the ${owner.kind} "${owner.name}" holds a name ore reserves for its own pages; its pages are hidden until it is renamed.`,
      );
    console.log(
      `reserved names checked: ${found.checked.length}; taken: ${
        found.taken.map((owner) => owner.name).join(", ") || "none"
      }`,
    );
  }
}

const sshHost = process.env.SMOKE_SSH_HOST ?? "";
const hasOpenSsh = ["ssh", "ssh-keyscan", "ssh-keygen"].every(
  (tool) => spawnSync(tool, ["-V"], { stdio: "ignore" }).error === undefined,
);
if (sshHost !== "" && !hasOpenSsh) {
  // Asked to check SSH and unable to: that is a failure, not a pass.
  check("OpenSSH is installed to check SSH", false, sshHost);
} else if (sshHost !== "") {
  // Right after a deploy the container may not be placed yet: the
  // gateway holds a connection for up to a minute while it waits
  // (src/ssh/container.ts), so each scan waits longer than that, and the
  // host key is asked for twice before the check fails. At worst the
  // whole SSH check takes about three and a half minutes, inside the
  // smoke step's five.
  let scanned = "";
  for (let attempt = 1; attempt <= 2 && scanned === ""; attempt += 1) {
    const scan = spawnSync(
      "ssh-keyscan",
      ["-T", "75", "-t", "ed25519", sshHost],
      { encoding: "utf8", timeout: 80_000 },
    );
    scanned =
      (scan.stdout ?? "")
        .split("\n")
        .find((line) => line.startsWith(`${sshHost} ssh-ed25519 `)) ?? "";
    if (scanned === "" && attempt < 2)
      await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  const hostKey = scanned.split(" ").slice(1, 3).join(" ");
  check("SSH host answers with a host key", hostKey !== "", sshHost);
  const expected = (process.env.SMOKE_SSH_HOST_KEY ?? "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  if (expected !== "" && hostKey !== "")
    check("SSH host key is the expected one", hostKey === expected, hostKey);
  if (hostKey !== "") {
    const dir = mkdtempSync(join(tmpdir(), "smoke-ssh-"));
    try {
      const key = join(dir, "id");
      const made = spawnSync(
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-f", key],
        { stdio: "ignore" },
      );
      check("a throwaway SSH key is made", made.status === 0, key);
      const attempt = spawnSync(
        "ssh",
        [
          "-i",
          key,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          `UserKnownHostsFile=${join(dir, "known_hosts")}`,
          "-o",
          "ConnectTimeout=15",
          `git@${sshHost}`,
          "git-upload-pack 'nobody/nothing.git'",
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      // Refused as unknown, after ore was asked: the gateway sends a
      // "could not check" banner instead when it could not ask ore (a
      // rotated secret, ore unreachable), and that must fail here.
      const said = attempt.stderr ?? "";
      check(
        "SSH asks ore about keys",
        made.status === 0 && !/could not check/.test(said),
        said.trim().split("\n")[0] ?? "",
      );
      check(
        "SSH refuses a key that belongs to no one",
        made.status === 0 && /Permission denied \(publickey\)/.test(said),
        said.trim().split("\n").pop() ?? "",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (failures > 0) {
  console.error(`smoke: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("smoke: all checks passed");
