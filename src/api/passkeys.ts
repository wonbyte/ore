// Passkeys: WebAuthn credentials a user signs in with, without a token,
// and that two-factor sign-in asks for after a token or GitHub sign-in.
//
//   GET    /api/user/passkeys          { passkeys, required }
//   GET    /api/user/passkeys/options  options for navigator.credentials.create
//   POST   /api/user/passkeys          { name?, credential } -> 201 the passkey
//   DELETE /api/user/passkeys/:id      204
//   PUT    /api/user/two-factor        { required } -> { required }
//   GET    /api/auth/passkey-options?purpose=signin|verify
//   POST   /login/passkey              form: credential, next
//   POST   /login/verify               form: credential, next
//
// Adding, deleting and the two-factor switch take an admin-scoped token,
// as minting a token does: a passkey is access as lasting as a token. A
// passkey session writes (through forms) while the token that added the
// passkey lives, else reads (src/auth/principal.ts). A revoke-all ends
// every passkey added before it.
//
// Challenges are kept by no one (src/auth/challenge.ts): each is bound to
// what it serves (the token adding a passkey, a nonce cookie for a
// sign-in, the pending session for a second factor), and a passkey keeps
// the last few it signed so a captured sign-in cannot be sent again.
//
// Two-factor covers the web UI's sign-in only: a token used directly
// against the API or git is a credential on its own, as before.

import {
  challengeExpiry,
  checkChallenge,
  issueChallenge,
} from "../auth/challenge";
import { hashPatSecret, lineageOf } from "../auth/pat";
import { isLineageLive, isPasskeyLive } from "../auth/principal";
import {
  clearedCookie,
  createSession,
  PENDING_TTL_SECONDS,
  readCookie,
  sessionCookie,
  type SessionOrigin,
} from "../auth/session";
import {
  fromBase64Url,
  toBase64Url,
  verifyAssertion,
  verifyRegistration,
  WebAuthnError,
  type Expected,
} from "../auth/webauthn";
import type { Catalog } from "../catalog/catalog";
import { MAX_PASSKEY_NAME } from "../catalog/limits";
import {
  type PasskeyRecord,
  type PasskeySet,
  type UserRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { currentSession, readForm, safeNext, sameOrigin } from "./session";
import { checkCode } from "./totp";

// Credentials are a few hundred bytes; an RSA key's attestation more.
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const TIMEOUT_MS = 5 * 60 * 1000;
// The most fresh signed challenges a passkey keeps: past that, it signs
// no one in until some expire (64 sign-ins in 5 minutes is no person).
const USED_KEPT = 64;
const ALGORITHMS = [-7, -8, -257] as const;
// A credential id: base64url, at most 1023 bytes.
export const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1400}$/;

// ---- shared pieces ---------------------------------------------------------

function nonceCookieName(url: URL): string {
  return url.protocol === "https:" ? "__Secure-ore_webauthn" : "ore_webauthn";
}

function nonceCookie(url: URL, value: string, seconds: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${nonceCookieName(url)}=${value}; Path=/login; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`;
}

function expected(url: URL, challenge: string): Expected {
  return { challenge, origin: url.origin, rpId: url.hostname };
}

// The opaque id WebAuthn keeps for a user: not their login, and the same
// on every passkey they add, so a sign-in names whose passkey it is.
async function userHandle(pepper: string, login: string): Promise<string> {
  const mac = await hashPatSecret(pepper, `webauthn-user:${login}`);
  return toBase64Url(new TextEncoder().encode(mac.slice(0, 32)));
}

// Where a credential id's claim is kept.
export async function credentialDigest(id: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(id),
  );
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

interface Credential {
  readonly id: string;
  readonly response: Record<string, string>;
}

// A PublicKeyCredential as the page sends it: its id and its response's
// fields, base64url.
function parseCredential(
  value: unknown,
  fields: readonly string[],
  optional: readonly string[] = [],
): Credential | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const { id, type, response } = value as Record<string, unknown>;
  if (typeof id !== "string" || !CREDENTIAL_ID.test(id)) return null;
  if (type !== undefined && type !== "public-key") return null;
  if (typeof response !== "object" || response === null) return null;
  const given = response as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const name of [...fields, ...optional]) {
    const field = given[name];
    if (field === undefined || field === null) {
      if (fields.includes(name)) return null;
      continue;
    }
    if (typeof field !== "string" || !/^[A-Za-z0-9_-]*$/.test(field))
      return null;
    out[name] = field;
  }
  return { id, response: out };
}

// The challenge the client data says it signed, to check before the rest.
function challengeOf(clientDataJSON: string): string | null {
  try {
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        fromBase64Url(clientDataJSON),
      ),
    );
    const challenge = (data as { challenge?: unknown } | null)?.challenge;
    return typeof challenge === "string" && challenge.length <= 512
      ? challenge
      : null;
  } catch {
    return null;
  }
}

function passkeyName(value: unknown): string {
  if (value === undefined) return "Passkey";
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "name must be a string");
  const name = value.trim();
  if (/[\0-\x1f\x7f]/.test(name))
    throw new HttpError("unprocessable", "name must be one line");
  if ([...name].length > MAX_PASSKEY_NAME)
    throw new HttpError(
      "unprocessable",
      `name must be at most ${MAX_PASSKEY_NAME} characters`,
    );
  return name || "Passkey";
}

function view(passkey: PasskeyRecord) {
  return {
    id: passkey.id,
    name: passkey.name,
    createdAt: passkey.createdAt,
    ...(passkey.lastUsedAt !== undefined
      ? { lastUsedAt: passkey.lastUsedAt }
      : {}),
  };
}

// Whether the user's factors can answer two-factor sign-in: a live
// passkey or a live authenticator app (recovery codes only stand in).
export function canAnswer(set: PasskeySet, user: UserRecord): boolean {
  return (
    set.passkeys.some((passkey) => isPasskeyLive(passkey, user)) ||
    (set.totp !== undefined && isLineageLive(set.totp.lineageAt, user))
  );
}

// Deletes the user's passkeys a revoke-all ended. Failures are left: those
// passkeys already let no one in, and the next list tries again.
async function pruneDeadPasskeys(
  catalog: Catalog,
  user: UserRecord,
): Promise<PasskeySet> {
  const set = await catalog.getPasskeys(user.login);
  for (const passkey of set.passkeys) {
    if (isPasskeyLive(passkey, user)) continue;
    try {
      await catalog.deletePasskey(
        user.login,
        passkey.id,
        await credentialDigest(passkey.id),
      );
    } catch {
      // Dead already; tried again next time.
    }
  }
  // An app or recovery codes added before a revoke-all go too, and
  // two-factor with nothing left to answer it is off: adding a factor
  // after a recovery does not turn it back on unasked.
  const after = await catalog.updatePasskeys(user.login, (current) => {
    const deadTotp =
      current.totp !== undefined &&
      !isLineageLive(current.totp.lineageAt, user);
    const deadCodes =
      current.recovery !== undefined &&
      !isLineageLive(current.recovery.lineageAt, user);
    const { totp, recovery, ...rest } = current;
    const kept: PasskeySet = {
      ...rest,
      ...(totp !== undefined && !deadTotp ? { totp } : {}),
      ...(recovery !== undefined && !deadCodes ? { recovery } : {}),
    };
    const off = kept.required === true && !canAnswer(kept, user);
    if (!deadTotp && !deadCodes && !off) return current;
    if (!off) return kept;
    const { required: _, ...unrequired } = kept;
    return unrequired;
  });
  return {
    ...after,
    passkeys: after.passkeys.filter((passkey) => isPasskeyLive(passkey, user)),
  };
}

// Whether signing in as `login` with a token or GitHub also takes a
// second factor: two-factor is on and a live factor can answer it.
export async function needsSecondFactor(
  catalog: Catalog,
  user: UserRecord,
): Promise<boolean> {
  const set = await catalog.getPasskeys(user.login);
  return set.required === true && canAnswer(set, user);
}

// A redirect that sets several cookies.
function redirectWith(location: string, cookies: readonly string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

// The page to finish a second factor on, then go to `next`.
export function verifyPage(next: string): string {
  return `/login/verify?next=${encodeURIComponent(next)}`;
}

export function pendingCookie(url: URL, value: string): string {
  return sessionCookie(url, value, PENDING_TTL_SECONDS);
}

// ---- managing passkeys -----------------------------------------------------

// GET /api/user/passkeys
export const listPasskeys: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const set = await pruneDeadPasskeys(context.catalog, principal.user);
  return json({
    passkeys: set.passkeys.map(view),
    required: set.required === true && canAnswer(set, principal.user),
  });
};

// GET /api/user/passkeys/options: what the page passes to
// navigator.credentials.create, its challenge bound to the caller's token.
export const passkeyOptions: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "add passkeys");
  const set = await pruneDeadPasskeys(context.catalog, principal.user);
  const pepper = context.env.PAT_PEPPER;
  const login = principal.user.login;
  return json(
    {
      challenge: await issueChallenge(pepper, "create", principal.pat.id),
      rp: { id: context.url.hostname, name: "ore" },
      user: {
        id: await userHandle(pepper, login),
        name: login,
        displayName: principal.user.name || login,
      },
      pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
      timeout: TIMEOUT_MS,
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
      excludeCredentials: set.passkeys.map((passkey) => ({
        type: "public-key",
        id: passkey.id,
      })),
    },
    200,
    { "cache-control": "no-store" },
  );
};

// POST /api/user/passkeys { name?, credential }
export const addPasskey: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "add passkeys");
  const user = principal.user;
  await pruneDeadPasskeys(context.catalog, user);
  const body = await readJson<unknown>(context.request, MAX_CREDENTIAL_BYTES);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  const fields = body as Record<string, unknown>;
  const name = passkeyName(fields["name"]);
  const credential = parseCredential(fields["credential"], [
    "clientDataJSON",
    "attestationObject",
  ]);
  if (credential === null)
    throw new HttpError("unprocessable", "credential is not a passkey");
  const response = credential.response as {
    clientDataJSON: string;
    attestationObject: string;
  };
  const challenge = challengeOf(response.clientDataJSON);
  if (
    challenge === null ||
    !(await checkChallenge(
      context.env.PAT_PEPPER,
      "create",
      principal.pat.id,
      challenge,
    ))
  )
    throw new HttpError(
      "unprocessable",
      "the passkey's challenge is expired or not yours: try again",
    );
  let registered;
  try {
    registered = await verifyRegistration(
      response,
      expected(context.url, challenge),
    );
  } catch (error) {
    if (!(error instanceof WebAuthnError) && !(error instanceof DOMException))
      throw error;
    throw new HttpError(
      "unprocessable",
      `the passkey could not be checked: ${error.message}`,
    );
  }
  if (registered.id !== credential.id)
    throw new HttpError("unprocessable", "the credential id does not match");
  const record: PasskeyRecord = {
    id: registered.id,
    name,
    key: registered.key,
    signCount: registered.signCount,
    createdAt: new Date().toISOString(),
    lineageAt: lineageOf(principal.pat),
    patId: principal.pat.id,
  };
  const outcome = await context.catalog.addPasskey(
    user.login,
    await credentialDigest(record.id),
    record,
  );
  if (outcome === "taken")
    throw new HttpError("conflict", "that passkey is already in use");
  if (outcome === "full")
    throw new HttpError("conflict", "you have as many passkeys as you may");
  context.logger.info("passkey.added", { login: user.login });
  return json(view(record), 201);
};

// DELETE /api/user/passkeys/:id. The last live passkey stays while
// two-factor sign-in is on.
export const deletePasskey: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "delete passkeys");
  const user = principal.user;
  const id = param(context, "id");
  if (!CREDENTIAL_ID.test(id))
    throw new HttpError("not_found", "passkey not found");
  const removed = await context.catalog.deletePasskey(
    user.login,
    id,
    await credentialDigest(id),
    (current) => {
      const left: PasskeySet = {
        ...current,
        passkeys: current.passkeys.filter((passkey) => passkey.id !== id),
      };
      if (current.required === true && !canAnswer(left, user))
        throw new HttpError("conflict", FACTOR_REQUIRED);
    },
  );
  if (removed === null) throw new HttpError("not_found", "passkey not found");
  context.logger.info("passkey.deleted", { login: user.login });
  return noContent();
};

export const FACTOR_REQUIRED =
  "two-factor sign-in needs a passkey or an authenticator app: turn it off first";

// PUT /api/user/two-factor { required }: whether signing in to the web UI
// with a token or GitHub also takes a second factor. Turning it on takes a
// passkey or an authenticator app.
export const setTwoFactor: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "change two-factor sign-in");
  const user = principal.user;
  const body = await readJson<{ required?: unknown }>(context.request);
  if (typeof body !== "object" || body === null)
    throw new HttpError("unprocessable", "the body must be a JSON object");
  const required = body.required;
  if (typeof required !== "boolean")
    throw new HttpError("unprocessable", "required must be true or false");
  await context.catalog.updatePasskeys(user.login, (current) => {
    if (required && !canAnswer(current, user))
      throw new HttpError(
        "conflict",
        "add a passkey or an authenticator app before turning on two-factor sign-in",
      );
    if ((current.required === true) === required) return current;
    const { required: _, ...rest } = current;
    return required ? { ...rest, required: true } : rest;
  });
  context.logger.info("two_factor.changed", { login: user.login, required });
  return json({ required });
};

// ---- signing in ------------------------------------------------------------

// GET /api/auth/passkey-options?purpose=signin|verify: what the sign-in
// page passes to navigator.credentials.get. A sign-in's challenge is bound
// to a nonce cookie only this browser holds; a second factor's to the
// pending session, whose passkeys it lists.
export const signinOptions: ApiHandler = async (context) => {
  const pepper = context.env.PAT_PEPPER;
  const purpose = context.url.searchParams.get("purpose");
  const base = {
    rpId: context.url.hostname,
    timeout: TIMEOUT_MS,
    userVerification: "required",
  };
  const headers = { "cache-control": "no-store" };
  if (purpose === "signin") {
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const response = json(
      {
        ...base,
        challenge: await issueChallenge(pepper, "signin", nonce),
        allowCredentials: [],
      },
      200,
      headers,
    );
    response.headers.append(
      "set-cookie",
      nonceCookie(context.url, nonce, TIMEOUT_MS / 1000),
    );
    return response;
  }
  if (purpose === "verify") {
    const session = await currentSession(context);
    if (session === null || session.pending !== true)
      throw new HttpError(
        "unauthorized",
        "no sign-in is waiting for a passkey",
      );
    const user = await context.catalog.getUser(session.login);
    if (user === null) throw new HttpError("unauthorized", "no such user");
    const set = await context.catalog.getPasskeys(user.login);
    return json(
      {
        ...base,
        challenge: await issueChallenge(pepper, "verify", session.id),
        allowCredentials: set.passkeys
          .filter((passkey) => isPasskeyLive(passkey, user))
          .map((passkey) => ({ type: "public-key", id: passkey.id })),
      },
      200,
      headers,
    );
  }
  throw new HttpError("unprocessable", "purpose must be signin or verify");
};

// Checks a sign-in's assertion: its challenge (bound to `binding`), whose
// passkey it is (one of `login`'s when given), that the passkey is live
// and the signature good. Records the use. Null when any check fails.
async function checkAssertion(
  context: ApiContext,
  value: string | null,
  purpose: "signin" | "verify",
  binding: string,
  login: string | null,
): Promise<{ user: UserRecord; passkey: PasskeyRecord } | null> {
  const credential = parseCredential(
    value,
    ["clientDataJSON", "authenticatorData", "signature"],
    ["userHandle"],
  );
  if (credential === null) return null;
  const response = credential.response as {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  const pepper = context.env.PAT_PEPPER;
  const challenge = challengeOf(response.clientDataJSON);
  if (
    challenge === null ||
    !(await checkChallenge(pepper, purpose, binding, challenge))
  )
    return null;
  const owner = await context.catalog.passkeyOwner(
    await credentialDigest(credential.id),
  );
  if (owner === null || (login !== null && owner.login !== login)) return null;
  const user = await context.catalog.getUser(owner.login);
  if (user === null || !isPasskeyLive(owner.passkey, user)) return null;
  // A passkey made here names its user; a sign-in with no user named has
  // only that to go on.
  const handle = await userHandle(pepper, user.login);
  if (
    (purpose === "signin" || response.userHandle !== undefined) &&
    response.userHandle !== handle
  )
    return null;
  if (owner.passkey.used?.includes(challenge) === true) return null;
  let signCount: number;
  try {
    ({ signCount } = await verifyAssertion(
      response,
      owner.passkey.key,
      owner.passkey.signCount,
      expected(context.url, challenge),
    ));
  } catch (error) {
    if (error instanceof WebAuthnError || error instanceof DOMException)
      return null;
    throw error;
  }
  // Recorded under the set's version: the same challenge twice, even at
  // once, signs in once.
  let passkey: PasskeyRecord | null = null;
  await context.catalog.updatePasskeys(user.login, (current) => {
    passkey = null;
    const at = current.passkeys.findIndex(
      (entry) => entry.id === credential.id,
    );
    const before = current.passkeys[at];
    if (before === undefined || before.used?.includes(challenge) === true)
      return current;
    // Only challenges that could still pass need remembering.
    const now = Date.now();
    const fresh = (before.used ?? []).filter(
      (used) => (challengeExpiry(used) ?? 0) > now,
    );
    if (fresh.length >= USED_KEPT) return current;
    passkey = {
      ...before,
      signCount: Math.max(before.signCount, signCount),
      lastUsedAt: new Date().toISOString(),
      used: [...fresh, challenge],
    };
    return {
      ...current,
      passkeys: current.passkeys.map((entry, i) =>
        i === at ? passkey! : entry,
      ),
    };
  });
  return passkey === null ? null : { user, passkey };
}

// POST /login/passkey: signs in with a passkey (the passkey is both
// factors: something held, unlocked by the person).
export const passkeyLogin: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "sign in from ore's own page");
  const form = await readForm(context.request, MAX_CREDENTIAL_BYTES);
  const next = safeNext(form.get("next"));
  const cleared = nonceCookie(context.url, "", 0);
  const nonce = readCookie(context.request, nonceCookieName(context.url));
  const checked =
    nonce === null || !/^[A-Za-z0-9_-]{22}$/.test(nonce)
      ? null
      : await checkAssertion(
          context,
          form.get("credential"),
          "signin",
          nonce,
          null,
        );
  if (checked === null)
    return redirectWith(
      `/login?error=passkey&next=${encodeURIComponent(next)}`,
      [cleared],
    );
  // Signing in over a live session ends that one.
  const previous = await currentSession(context);
  if (previous !== null) await context.catalog.deleteSession(previous);
  const value = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    checked.user.login,
    { passkeyId: checked.passkey.id },
  );
  context.logger.info("session.created", {
    login: checked.user.login,
    via: "passkey",
  });
  return redirectWith(next, [cleared, sessionCookie(context.url, value)]);
};

// POST /login/verify: the second factor of a token or GitHub sign-in. The
// pending session gives way to a full one started the same way.
export const verifyLogin: ApiHandler = async (context) => {
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "sign in from ore's own page");
  const form = await readForm(context.request, MAX_CREDENTIAL_BYTES);
  const next = safeNext(form.get("next"));
  const session = await currentSession(context);
  if (session === null || session.pending !== true)
    return redirectWith(
      `/login?error=expired&next=${encodeURIComponent(next)}`,
      [],
    );
  // A code from an authenticator app or a recovery code, else a passkey.
  const code = form.get("code");
  if (code !== null) {
    const outcome = await checkCode(context, session.login, code);
    if (outcome !== "ok")
      return redirectWith(`${verifyPage(next)}&error=${outcome}`, []);
  } else {
    const checked = await checkAssertion(
      context,
      form.get("credential"),
      "verify",
      session.id,
      session.login,
    );
    if (checked === null)
      return redirectWith(`${verifyPage(next)}&error=passkey`, []);
  }
  const origin: SessionOrigin | null =
    session.patId !== undefined
      ? { patId: session.patId }
      : session.githubId !== undefined
        ? { githubId: session.githubId }
        : null;
  await context.catalog.deleteSession(session);
  if (origin === null)
    return redirectWith(`/login?error=expired`, [clearedCookie(context.url)]);
  const value = await createSession(
    context.catalog,
    context.env.PAT_PEPPER,
    session.login,
    origin,
  );
  context.logger.info("session.verified", { login: session.login });
  return redirectWith(next, [sessionCookie(context.url, value)]);
};
