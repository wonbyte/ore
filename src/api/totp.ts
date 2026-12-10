// Authenticator apps and recovery codes: the second factors besides
// passkeys (src/api/passkeys.ts), for two-factor sign-in.
//
//   GET    /api/user/two-factor         { required, passkeys, totp, recoveryCodes }
//   GET    /api/user/totp/setup         { secret, uri, setup }: a new secret
//   POST   /api/user/totp               { setup, code } -> 201 { recoveryCodes }
//   DELETE /api/user/totp               204
//   POST   /api/user/recovery-codes     -> { recoveryCodes }, replacing any
//   GET    /api/auth/second-factor      { passkey, code }: for the pending session
//
// Setting up, removing and new codes take an admin-scoped token, as adding
// a passkey does. Setting up is stateless: the secret travels sealed in
// `setup`, bound to the token and good for 10 minutes, and is stored only
// once a code from the app proves it was scanned. The stored secret is
// sealed under CI_SECRETS_KEY ("catalog", bound to the user).
//
// Recovery codes are shown once (the setup's answer, or new codes) and
// kept only as HMACs; each signs in once. Ten wrong codes in 15 minutes
// pause code sign-ins for the rest of that time; a passkey still works.

import { open, seal, type Sealed } from "../ci/sealed";
import { hashPatSecret, lineageOf } from "../auth/pat";
import { isLineageLive, isPasskeyLive } from "../auth/principal";
import {
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  normalizeRecoveryCode,
  otpauthUri,
} from "../auth/totp";
import type { PasskeySet, RecoveryCodes, UserRecord } from "../catalog/model";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { canAnswer, FACTOR_REQUIRED } from "./passkeys";
import { currentSession } from "./session";

const SETUP_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_FAILURES = 10;
export const CODE_PAUSE_MS = 15 * 60 * 1000;
const MAX_CODE_PAUSE_MS = 24 * 60 * 60 * 1000;

type Failures = { count: number; since: string; strikes?: number };

// The window of wrong codes still counting, or null. A window lasts
// CODE_PAUSE_MS, doubled for each window before it in a row that ended
// paused (up to a day): a guesser who waits out each pause gets fewer
// tries each time, and a right code starts afresh.
export function codeWindow(
  failures: Failures | undefined,
  now: number,
): Failures | null {
  if (failures === undefined) return null;
  const strikes = failures.strikes ?? 0;
  const span = Math.min(CODE_PAUSE_MS * 2 ** strikes, MAX_CODE_PAUSE_MS);
  if (now - Date.parse(failures.since) < span) return failures;
  if (failures.count < MAX_CODE_FAILURES) return null;
  return {
    count: 0,
    since: new Date(now).toISOString(),
    strikes: strikes + 1,
  };
}

function secretContext(login: string): string {
  return `totp\n${login}`;
}

function setupContext(login: string, patId: string): string {
  return `totp-setup\n${login}\n${patId}`;
}

function packSealed(sealed: Sealed): string {
  return `${sealed.iv}.${sealed.data}`;
}

function unpackSealed(text: string): Sealed | null {
  const match = /^([A-Za-z0-9+/=]{16})\.([A-Za-z0-9+/=]{16,512})$/.exec(text);
  return match === null ? null : { iv: match[1]!, data: match[2]! };
}

function recoveryHash(pepper: string, login: string, code: string) {
  return hashPatSecret(pepper, `recovery:${login}:${code}`);
}

async function newCodes(
  pepper: string,
  user: UserRecord,
  lineageAt: string,
): Promise<{ codes: string[]; record: RecoveryCodes }> {
  const codes = newRecoveryCodes();
  return {
    codes,
    record: {
      hashes: await Promise.all(
        codes.map((code) => recoveryHash(pepper, user.login, code)),
      ),
      createdAt: new Date().toISOString(),
      lineageAt,
    },
  };
}

function liveRecovery(set: PasskeySet, user: UserRecord): number {
  return set.recovery !== undefined &&
    isLineageLive(set.recovery.lineageAt, user)
    ? set.recovery.hashes.length
    : 0;
}

function liveTotp(set: PasskeySet, user: UserRecord) {
  return set.totp !== undefined && isLineageLive(set.totp.lineageAt, user)
    ? set.totp
    : null;
}

// GET /api/user/two-factor
export const getTwoFactor: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const user = principal.user;
  const set = await context.catalog.getPasskeys(user.login);
  const totp = liveTotp(set, user);
  return json({
    required: set.required === true && canAnswer(set, user),
    passkeys: set.passkeys.filter((passkey) => isPasskeyLive(passkey, user))
      .length,
    totp: totp === null ? null : { createdAt: totp.createdAt },
    recoveryCodes: liveRecovery(set, user),
  });
};

// GET /api/user/totp/setup: a new secret for the app, and `setup`, the
// secret sealed for POST /api/user/totp.
export const totpSetup: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "set up an authenticator app");
  const user = principal.user;
  const set = await context.catalog.getPasskeys(user.login);
  if (liveTotp(set, user) !== null)
    throw new HttpError(
      "conflict",
      "an authenticator app is already set up: remove it first",
    );
  const secret = newTotpSecret();
  const setup = await seal(
    context.env.CI_SECRETS_KEY,
    "catalog",
    JSON.stringify({ secret, expires: Date.now() + SETUP_TTL_MS }),
    setupContext(user.login, principal.pat.id),
  );
  return json(
    {
      secret,
      uri: otpauthUri(`ore (${context.url.host})`, user.login, secret),
      setup: packSealed(setup),
    },
    200,
    { "cache-control": "no-store" },
  );
};

// POST /api/user/totp { setup, code }: stores the secret once the app's
// code matches it. Answers recovery codes when the user had none.
export const addTotp: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "set up an authenticator app");
  const user = principal.user;
  const body = await readJson<{ setup?: unknown; code?: unknown }>(
    context.request,
  );
  const sealed =
    typeof body.setup === "string" ? unpackSealed(body.setup) : null;
  if (sealed === null || typeof body.code !== "string")
    throw new HttpError("unprocessable", "send setup and code");
  let secret: string;
  try {
    const opened = JSON.parse(
      await open(
        context.env.CI_SECRETS_KEY,
        "catalog",
        sealed,
        setupContext(user.login, principal.pat.id),
      ),
    ) as { secret?: unknown; expires?: unknown };
    if (
      typeof opened.secret !== "string" ||
      typeof opened.expires !== "number" ||
      opened.expires <= Date.now()
    )
      throw new Error("expired");
    secret = opened.secret;
  } catch {
    throw new HttpError(
      "unprocessable",
      "that setup expired or is not yours: start again",
    );
  }
  const step = await matchTotp(secret, body.code, undefined);
  if (step === null)
    throw new HttpError(
      "unprocessable",
      "that code does not match: check the app's clock and try the next code",
    );
  const lineageAt = lineageOf(principal.pat);
  const stored = await seal(
    context.env.CI_SECRETS_KEY,
    "catalog",
    secret,
    secretContext(user.login),
  );
  const fresh = await newCodes(context.env.PAT_PEPPER, user, lineageAt);
  let gave = false;
  await context.catalog.updatePasskeys(user.login, (current) => {
    if (liveTotp(current, user) !== null)
      throw new HttpError(
        "conflict",
        "an authenticator app is already set up: remove it first",
      );
    gave = liveRecovery(current, user) === 0;
    // Two-factor left on by a revoke-all, with nothing alive to answer
    // it, stays off: adding a factor does not turn it back on unasked.
    const { required, ...rest } = current;
    const keep = required === true && canAnswer(current, user);
    return {
      ...rest,
      ...(keep ? { required: true } : {}),
      totp: {
        sealed: stored,
        createdAt: new Date().toISOString(),
        lineageAt,
        lastStep: step,
      },
      ...(gave ? { recovery: fresh.record } : {}),
    };
  });
  context.logger.info("totp.added", { login: user.login });
  return json({ recoveryCodes: gave ? fresh.codes : null }, 201);
};

// DELETE /api/user/totp. Refused while two-factor would have nothing left
// to answer it.
export const deleteTotp: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "remove an authenticator app");
  const user = principal.user;
  let removed = false;
  await context.catalog.updatePasskeys(user.login, (current) => {
    if (current.totp === undefined) return current;
    const { totp: _, ...rest } = current;
    if (current.required === true && !canAnswer(rest, user))
      throw new HttpError("conflict", FACTOR_REQUIRED);
    removed = true;
    return rest;
  });
  if (!removed)
    throw new HttpError("not_found", "no authenticator app is set up");
  context.logger.info("totp.deleted", { login: user.login });
  return noContent();
};

// POST /api/user/recovery-codes: new codes, the old ones ended. Takes a
// factor they would stand in for.
export const regenerateRecoveryCodes: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "make recovery codes");
  const user = principal.user;
  const fresh = await newCodes(
    context.env.PAT_PEPPER,
    user,
    lineageOf(principal.pat),
  );
  await context.catalog.updatePasskeys(user.login, (current) => {
    if (!canAnswer(current, user))
      throw new HttpError(
        "conflict",
        "add a passkey or an authenticator app before making recovery codes",
      );
    return { ...current, recovery: fresh.record };
  });
  context.logger.info("recovery_codes.made", { login: user.login });
  return json({ recoveryCodes: fresh.codes });
};

// GET /api/auth/second-factor: which factors the pending session's user
// can answer with, for /login/verify.
export const secondFactor: ApiHandler = async (context) => {
  const session = await currentSession(context);
  if (session === null || session.pending !== true)
    throw new HttpError("unauthorized", "no sign-in is waiting");
  const user = await context.catalog.getUser(session.login);
  if (user === null) throw new HttpError("unauthorized", "no such user");
  const set = await context.catalog.getPasskeys(user.login);
  return json(
    {
      passkey: set.passkeys.some((passkey) => isPasskeyLive(passkey, user)),
      code: liveTotp(set, user) !== null || liveRecovery(set, user) > 0,
    },
    200,
    { "cache-control": "no-store" },
  );
};

// Checks a code typed at sign-in: one from the user's authenticator app
// (each accepted once) or one of their recovery codes (each removed once
// used). "paused" after too many wrong codes.
export async function checkCode(
  context: ApiContext,
  login: string,
  typed: string,
): Promise<"ok" | "code" | "paused"> {
  const user = await context.catalog.getUser(login);
  if (user === null) return "code";
  const set = await context.catalog.getPasskeys(login);
  const now = Date.now();
  const failures = codeWindow(set.failures, now);
  if (failures !== null && failures.count >= MAX_CODE_FAILURES) return "paused";

  const totp = liveTotp(set, user);
  const looksTotp = /^[0-9\s]{6,8}$/.test(typed);
  const recovery = normalizeRecoveryCode(typed);
  // Text that cannot be either kind of code is no guess: refused
  // without counting, so stray posts do not pause the real user.
  if (!looksTotp && recovery === null) return "code";
  let step: number | null = null;
  if (totp !== null && looksTotp) {
    let secret: string | null = null;
    try {
      secret = await open(
        context.env.CI_SECRETS_KEY,
        "catalog",
        totp.sealed,
        secretContext(login),
      );
    } catch {
      // A secret that no longer opens (a changed key) matches nothing;
      // recovery codes and passkeys still work.
      context.logger.warn("totp.unreadable", { login });
    }
    if (secret !== null)
      step = await matchTotp(secret, typed, totp.lastStep, now);
  }
  const hash =
    step === null && recovery !== null && liveRecovery(set, user) > 0
      ? await recoveryHash(context.env.PAT_PEPPER, login, recovery)
      : null;

  // Recorded under the set's version: a code accepted twice at once
  // passes once, and every wrong code counts.
  const result: { outcome: "ok" | "code" | "paused" } = { outcome: "code" };
  await context.catalog.updatePasskeys(login, (current) => {
    result.outcome = "code";
    const { failures: before, ...rest } = current;
    const counting = codeWindow(before, now);
    if (counting !== null && counting.count >= MAX_CODE_FAILURES) {
      result.outcome = "paused";
      return current;
    }
    if (
      step !== null &&
      current.totp !== undefined &&
      current.totp.sealed.data === totp?.sealed.data &&
      (current.totp.lastStep === undefined || step > current.totp.lastStep)
    ) {
      result.outcome = "ok";
      return { ...rest, totp: { ...current.totp, lastStep: step } };
    }
    if (hash !== null && current.recovery?.hashes.includes(hash) === true) {
      result.outcome = "ok";
      return {
        ...rest,
        recovery: {
          ...current.recovery,
          hashes: current.recovery.hashes.filter((entry) => entry !== hash),
        },
      };
    }
    return {
      ...rest,
      failures: {
        count: (counting?.count ?? 0) + 1,
        since: counting?.since ?? new Date(now).toISOString(),
        ...(counting?.strikes !== undefined
          ? { strikes: counting.strikes }
          : {}),
      },
    };
  });
  context.logger.info(
    result.outcome === "ok" ? "code.accepted" : "code.refused",
    {
      login,
    },
  );
  return result.outcome;
}
