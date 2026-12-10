// The SSH gateway's side of ore (docs/how-it-works.md, "SSH gateway"). Git over SSH
// reaches ore as raw TCP: Spectrum hands the connection to this Worker's
// connect handler, which passes it to a container running ore's SSH server
// (ssh/ in this repository). That server checks the client's key and
// replays git's requests over ore's own smart HTTP endpoints, acting as
// the key's owner.
//
// It is off unless both are set:
//   SSH_GATEWAY         var, "on"
//   SSH_GATEWAY_SECRET  secret shared with the container, 32+ characters
// With either missing, a TCP connection is closed at once and gateway
// requests are refused as if the scheme did not exist.
//
// The container speaks for a key, never a token: each request it makes
// carries
//   Authorization: OreSSH <digest>.<unix seconds>.<signature>
// where digest is the key's SHA-256 in hex (as the catalog keys it) and
// signature is the hex HMAC-SHA256, under SSH_GATEWAY_SECRET, of
//   "ore-ssh-v1\n" digest "\n" seconds "\n" METHOD "\n" path and query
// A signature lives five minutes and names one method, path and query, so
// one that leaks cannot be turned on another repository, endpoint or
// service.

import type { Catalog } from "../catalog/catalog";
import type { DeployKeyRecord, SshKeyRecord } from "../catalog/model";
import { unauthorized } from "../errors";
import type { PatRecord } from "../auth/pat";
import type { Principal } from "../auth/principal";
import { keyIsLive } from "../api/sshkeys";

export const GATEWAY_SCHEME = "OreSSH";
export const MIN_SECRET_LENGTH = 32;
// How far a signature's time may stray from the Worker's clock. The
// gateway signs each request as it sends it, and the signature does not
// cover the body, so the window is kept short: a header seen in transit
// is of use for a minute at most.
export const SIGNATURE_WINDOW_SECONDS = 60;

export interface SshGatewayConfig {
  readonly secret: string;
}

export function sshGatewayConfig(env: Env): SshGatewayConfig | null {
  const { SSH_GATEWAY: flag, SSH_GATEWAY_SECRET: secret } = env as Partial<
    Record<"SSH_GATEWAY" | "SSH_GATEWAY_SECRET", string>
  >;
  if (flag !== "on" || secret === undefined) return null;
  if (secret.length < MIN_SECRET_LENGTH) return null;
  return { secret };
}

// Whether a request claims to come from the gateway.
export function isGatewayRequest(request: Request): boolean {
  const header = request.headers.get("authorization");
  return (
    header !== null &&
    header.slice(0, GATEWAY_SCHEME.length + 1).toLowerCase() ===
      `${GATEWAY_SCHEME.toLowerCase()} `
  );
}

function signedText(
  digest: string,
  seconds: string,
  method: string,
  target: string,
): Uint8Array {
  return new TextEncoder().encode(
    `ore-ssh-v1\n${digest}\n${seconds}\n${method.toUpperCase()}\n${target}`,
  );
}

function hmacKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(text)) return null;
  return Uint8Array.from(text.match(/../g) as string[], (pair) =>
    parseInt(pair, 16),
  );
}

// The header the container sends; here for tests and for reference (the
// Go server computes the same). target is the path with its query.
export async function gatewayAuthorization(
  secret: string,
  digest: string,
  method: string,
  target: string,
  now = new Date(),
): Promise<string> {
  const seconds = String(Math.floor(now.getTime() / 1000));
  const key = await hmacKey(secret, "sign");
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      signedText(digest, seconds, method, target),
    ),
  );
  return `${GATEWAY_SCHEME} ${digest}.${seconds}.${hex(signature)}`;
}

// The key a gateway request speaks for, once its signature checks out;
// refused (401) otherwise, including while the gateway is off.
export async function verifyGatewayRequest(
  request: Request,
  env: Env,
  now = new Date(),
): Promise<string> {
  const config = sshGatewayConfig(env);
  if (config === null) throw unauthorized("unsupported authorization scheme");
  const header = request.headers.get("authorization") ?? "";
  const value = header.slice(GATEWAY_SCHEME.length + 1).trim();
  const match = /^([0-9a-f]{64})\.(\d{1,12})\.([0-9a-f]{64})$/.exec(value);
  if (match === null) throw unauthorized("malformed gateway credential");
  const [, digest, seconds, signatureHex] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  const skew = Math.abs(now.getTime() / 1000 - Number(seconds));
  if (skew > SIGNATURE_WINDOW_SECONDS)
    throw unauthorized("expired gateway credential");
  const signature = fromHex(signatureHex) as Uint8Array;
  const key = await hmacKey(config.secret, "verify");
  const url = new URL(request.url);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    signedText(digest, seconds, request.method, url.pathname + url.search),
  );
  if (!valid) throw unauthorized("invalid gateway credential");
  return digest;
}

// The token an SSH key acts through: write scope (a key is added only with
// an admin-scoped token), never stored, and revoked with the key's lineage
// by the user's revoke-all.
function sshKeyPat(login: string, key: SshKeyRecord): PatRecord {
  return {
    id: `ssh-${key.id}`,
    login,
    label: `SSH key ${key.fingerprint}`,
    scope: "write",
    hash: "",
    createdAt: key.createdAt,
    expiresAt: null,
    lineageAt: key.lineageAt ?? key.createdAt,
  };
}

// The token a deploy key acts through: read scope, or write for a key
// that pushes; never more (admin), so a deploy key cannot change branch
// rules or bypass them as its adder could.
function deployKeyPat(key: DeployKeyRecord): PatRecord {
  return {
    id: `deploy-${key.id}`,
    login: key.by,
    label: `Deploy key ${key.fingerprint}`,
    scope: key.write === true ? "write" : "read",
    hash: "",
    createdAt: key.createdAt,
    expiresAt: null,
    lineageAt: key.lineageAt ?? key.createdAt,
  };
}

// The principal behind a gateway request: the owner of the key it speaks
// for, while that key is theirs and live; or, for a deploy key, the admin
// who added it, confined to that key's repository (Principal.repo) and
// to the key's access, while that admin's account and token lineage
// live.
export async function gatewayPrincipal(
  request: Request,
  env: Env,
  catalog: Catalog,
  now = new Date(),
): Promise<Principal> {
  const digest = await verifyGatewayRequest(request, env, now);
  const owner = await catalog.sshKeyOwner(digest);
  if (owner === null) {
    const deploy = await catalog.deployKeyHolder(digest);
    if (deploy === null) throw unauthorized("unknown SSH key");
    const adder = await catalog.getUser(deploy.key.by);
    if (adder === null)
      throw unauthorized("deploy key added by a deleted user");
    if (!keyIsLive(deploy.key, adder)) throw unauthorized("revoked SSH key");
    return {
      user: adder,
      pat: deployKeyPat(deploy.key),
      repo: deploy.repo.generation,
    };
  }
  const user = await catalog.getUser(owner.login);
  if (user === null) throw unauthorized("SSH key belongs to a deleted user");
  if (!keyIsLive(owner.key, user)) throw unauthorized("revoked SSH key");
  await catalog.ensureListed(user);
  return { user, pat: sshKeyPat(user.login, owner.key) };
}
