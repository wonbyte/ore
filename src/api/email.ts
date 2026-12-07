// A user's email address and email notifications (docs/how-it-works.md,
// "Email"):
//   GET    /api/user/email          { available, address, verifiedAt,
//                                    notify, pending }
//   PUT    /api/user/email          { address }: sends a 6-digit code to
//                                    it (admin scope)
//   POST   /api/user/email/verify   { code }: the address becomes theirs
//   PATCH  /api/user/email          { notify }: participating, all or off
//   DELETE /api/user/email          forgets the address (admin scope)
// An address is used only once its code is entered: a typo, or someone
// else's address, gets one email and then nothing.

import { hashPatSecret, verifyPatSecret } from "../auth/pat";
import type { EmailNotify, EmailSettings } from "../catalog/model";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { mailerFor, mailFrom, verificationMail } from "../mail";
import {
  requireAdminScope,
  requirePrincipal,
  type ApiHandler,
} from "./handlers";

const CODE_MINUTES = 30;
const RESEND_SECONDS = 60;
const MAX_TRIES = 5;
// Codes a user may have sent in a UTC day: each is an email to an address
// not yet shown to be theirs, from the site's shared daily quota.
const MAX_CODES_PER_DAY = 5;
const MAX_ADDRESS = 254;
// One "@", something on each side, a dot in the domain, no spaces or
// angle brackets: enough to refuse a typo; the code proves the rest.
const ADDRESS = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

function view(env: Env, settings: EmailSettings) {
  return {
    available: mailFrom(env) !== null,
    address: settings.address,
    verifiedAt: settings.verifiedAt,
    notify: settings.notify,
    pending:
      settings.pending === undefined ||
      settings.pending.tries >= MAX_TRIES ||
      Date.parse(settings.pending.expiresAt) <= Date.now()
        ? null
        : {
            address: settings.pending.address,
            expiresAt: settings.pending.expiresAt,
          },
  };
}

function codeHash(
  pepper: string,
  login: string,
  address: string,
  code: string,
): Promise<string> {
  return hashPatSecret(pepper, `email:${login}:${address}:${code}`);
}

function newCode(): string {
  // Uniform over 000000-999999: 2^32 is cut to a multiple of a million.
  const limit = Math.floor(2 ** 32 / 1_000_000) * 1_000_000;
  for (;;) {
    const [value] = crypto.getRandomValues(new Uint32Array(1)) as unknown as [
      number,
    ];
    if (value < limit) return String(value % 1_000_000).padStart(6, "0");
  }
}

export const getEmail: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  return json(
    view(
      context.env,
      await context.catalog.getEmailSettings(principal.user.login),
    ),
  );
};

export const setEmail: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "change your email address");
  const mailer = mailerFor(context.env);
  if (mailer === null)
    throw new HttpError("conflict", "email is not set up on this server");
  const body = await readJson<{ address?: unknown }>(context.request);
  const address = typeof body.address === "string" ? body.address.trim() : "";
  if (address.length > MAX_ADDRESS || !ADDRESS.test(address))
    throw new HttpError("unprocessable", "address must be an email address");
  const login = principal.user.login;
  const code = newCode();
  const hash = await codeHash(context.env.PAT_PEPPER, login, address, code);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  await context.catalog.updateEmailSettings(login, (current) => {
    const codes = current.codes;
    if (
      codes !== undefined &&
      now.getTime() - Date.parse(codes.lastAt) < RESEND_SECONDS * 1_000
    )
      throw new HttpError(
        "rate_limited",
        "a code was just sent; wait a minute before asking again",
      );
    const today = codes?.day === day ? codes.count : 0;
    if (today >= MAX_CODES_PER_DAY)
      throw new HttpError(
        "rate_limited",
        `at most ${MAX_CODES_PER_DAY} codes a day; try again tomorrow`,
      );
    return {
      ...current,
      codes: { day, count: today + 1, lastAt: now.toISOString() },
      pending: {
        address,
        hash,
        expiresAt: new Date(
          now.getTime() + CODE_MINUTES * 60_000,
        ).toISOString(),
        sentAt: now.toISOString(),
        tries: 0,
      },
    };
  });
  try {
    await mailer(verificationMail(address, code, context.env.PUBLIC_URL));
  } catch (error) {
    context.logger.error("email.send_failed", {
      kind: "verification",
      message: error instanceof Error ? error.message : String(error),
    });
    // No code waits for an email that never went; the limits still count
    // it, as the quota may have.
    await context.catalog
      .updateEmailSettings(login, (current) => {
        if (current.pending?.hash !== hash) return current;
        const { pending: _unsent, ...rest } = current;
        return rest;
      })
      .catch(() => undefined);
    throw new HttpError("upstream_error", "the email could not be sent");
  }
  context.logger.info("email.code_sent", { login });
  return json(
    view(context.env, await context.catalog.getEmailSettings(login)),
    202,
  );
};

export const verifyEmail: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "change your email address");
  const body = await readJson<{ code?: unknown }>(context.request);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const login = principal.user.login;
  const current = await context.catalog.getEmailSettings(login);
  const pending = current.pending;
  if (pending === undefined || Date.parse(pending.expiresAt) <= Date.now())
    throw new HttpError("conflict", "no code is waiting; ask for a new one");
  if (pending.tries >= MAX_TRIES)
    throw new HttpError(
      "rate_limited",
      "too many wrong codes; ask for a new one",
    );
  const right =
    /^[0-9]{6}$/.test(code) &&
    (await verifyPatSecret(
      context.env.PAT_PEPPER,
      `email:${login}:${pending.address}:${code}`,
      pending.hash,
    ));
  const written = await context.catalog.updateEmailSettings(login, (now) => {
    // Another request changed it meanwhile: a new code, or this one used.
    if (now.pending?.hash !== pending.hash)
      throw new HttpError("conflict", "that code was replaced; try again");
    // As stored now: guesses sent at once each count.
    if (now.pending.tries >= MAX_TRIES)
      throw new HttpError(
        "rate_limited",
        "too many wrong codes; ask for a new one",
      );
    if (!right)
      return {
        ...now,
        pending: { ...now.pending, tries: now.pending.tries + 1 },
      };
    const { pending: _used, ...rest } = now;
    return {
      ...rest,
      address: pending.address,
      verifiedAt: new Date().toISOString(),
    };
  });
  if (!right) throw new HttpError("unprocessable", "that code is not right");
  context.logger.info("email.verified", { login });
  return json(view(context.env, written));
};

const NOTIFY: ReadonlySet<string> = new Set(["participating", "all", "off"]);

export const setEmailNotify: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot change this");
  const body = await readJson<{ notify?: unknown }>(context.request);
  if (typeof body.notify !== "string" || !NOTIFY.has(body.notify))
    throw new HttpError(
      "unprocessable",
      "notify must be participating, all or off",
    );
  const notify = body.notify as EmailNotify;
  const written = await context.catalog.updateEmailSettings(
    principal.user.login,
    (current) => ({ ...current, notify }),
  );
  return json(view(context.env, written));
};

export const deleteEmail: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "change your email address");
  await context.catalog.updateEmailSettings(
    principal.user.login,
    (current) => ({
      address: null,
      verifiedAt: null,
      notify: current.notify,
      // Kept: removing an address does not lift the limits on codes.
      ...(current.codes === undefined ? {} : { codes: current.codes }),
    }),
  );
  return noContent();
};
