// The install site's handler, served under <ore's domain>/install.
//
//   GET  /install            what an install is, the token link, the form
//   POST /install/check      runs ore-cli's read-only preflight on the form
//   GET  /install/style.css  the only stylesheet; the pages run no script
//
// The visitor's API token arrives in the POST body only. It is handed to
// ore-cli's GET-only client (cli/src/http.mjs) for the one preflight, then
// dropped: it is never stored, logged, put in a URL or a cookie, or written
// back into a page (each page is scrubbed of it as a last guard).
// install/README.md and THREAT-MODEL.md (S11) say what this site does and
// never does.

import { createApi } from "../../cli/src/http.mjs";
import {
  createTokenUrl,
  installPermissions,
} from "../../cli/src/permissions.mjs";
import { preflight } from "../../cli/src/preflight.mjs";
import { STYLE, landingPage, problemPage } from "./pages.mjs";

export const BASE = "/install";

const CSRF_COOKIE = "__Host-ore-install-csrf";
const CSRF_MAX_AGE = 3600;
/** A form is a few short fields; anything longer is refused unread. */
const MAX_BODY = 4096;

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
// Cloudflare API tokens are URL-safe text; this keeps a pasted value from
// carrying anything but that, and is long enough that scrubbing a page of
// it cannot hit ordinary text.
const TOKEN = /^[A-Za-z0-9._-]{20,400}$/;

// Scripts: none. Styles: the one stylesheet. Forms post only here; nothing
// may frame the page. The same headers as ore's pages (src/ui/render.ts
// pageHeaders), stricter where a page holding a token form should be.
export const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

/** @param {Record<string, string>} [extra] */
function securityHeaders(extra = {}) {
  return new Headers({
    "content-security-policy": PAGE_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "no-store",
    ...extra,
  });
}

/**
 * @param {number} status
 * @param {string} html
 * @param {Record<string, string>} [extra]
 */
function html(status, html, extra = {}) {
  return new Response(html, {
    status,
    headers: securityHeaders({
      "content-type": "text/html; charset=utf-8",
      ...extra,
    }),
  });
}

/**
 * The Worker's fetch handler. `fetch` is the one that reaches the
 * Cloudflare API; tests pass a fake.
 *
 * @param {{ fetch?: typeof globalThis.fetch }} [options]
 */
export function createHandler({ fetch } = {}) {
  /** @type {typeof globalThis.fetch} */
  const apiFetch = fetch ?? ((input, init) => globalThis.fetch(input, init));

  /** @param {Request} request */
  return async function handle(request) {
    const url = new URL(request.url);
    const path =
      url.pathname.endsWith("/") && url.pathname.length > 1
        ? url.pathname.slice(0, -1)
        : url.pathname;
    const method = request.method;
    const reading = method === "GET" || method === "HEAD";
    try {
      if (path === BASE) {
        if (!reading) return refused("GET, HEAD");
        return landing(request, url);
      }
      if (path === `${BASE}/style.css`) {
        if (!reading) return refused("GET, HEAD");
        return new Response(STYLE, {
          headers: securityHeaders({
            "content-type": "text/css; charset=utf-8",
            "cache-control": "public, max-age=3600",
          }),
        });
      }
      if (path === `${BASE}/check`) {
        if (method !== "POST") return refused("POST");
        return await check(request, apiFetch);
      }
      return html(404, problemPage("Not found", "There is no such page."));
    } catch {
      // No details: an error here could only describe the request, and
      // the request holds the token.
      return html(
        500,
        problemPage("Something went wrong", "Nothing was stored. Try again."),
      );
    }
  };
}

/** @param {string} allow */
function refused(allow) {
  return html(
    405,
    problemPage("Method not allowed", `This page answers ${allow} only.`),
    { allow },
  );
}

/**
 * What the token link asks for: `?domain=on&mail=on&ssh=on`. With no
 * query at all, a custom domain is assumed, as most installs have one.
 *
 * @param {URL} url
 */
function linkOptions(url) {
  if (url.search === "") return { domain: true, mail: false, ssh: false };
  const on = (/** @type {string} */ name) =>
    url.searchParams.get(name) === "on";
  return {
    domain: on("domain"),
    mail: on("mail"),
    ssh: on("domain") && on("ssh"),
  };
}

/**
 * @param {{ domain: boolean, mail: boolean, ssh: boolean }} options
 */
function tokenLink({ domain, mail, ssh }) {
  // Any host stands for "a custom domain": the permissions depend only on
  // whether there is one.
  const permissions = installPermissions({
    domain: domain ? "example.com" : undefined,
    mail,
    ssh,
  });
  return { permissions, url: createTokenUrl(permissions) };
}

/**
 * @param {Request} request
 * @param {URL} url
 */
function landing(request, url) {
  const options = linkOptions(url);
  const csrf = readCsrfCookie(request) ?? newCsrf();
  return html(
    200,
    landingPage({
      options,
      link: tokenLink(options),
      csrf,
      form: { accountId: "", domain: "", mail: options.mail, ssh: options.ssh },
    }),
    { "set-cookie": csrfCookie(csrf) },
  );
}

/**
 * @param {Request} request
 * @param {typeof globalThis.fetch} apiFetch
 */
async function check(request, apiFetch) {
  const url = new URL(request.url);
  // Same origin only: a form posted from anywhere else is refused before
  // its body is read.
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (origin !== url.origin || (site !== null && site !== "same-origin")) {
    return html(
      403,
      problemPage("Refused", "The form must be sent from this site."),
    );
  }
  const type = (request.headers.get("content-type") ?? "").split(";")[0];
  if (type?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    return html(415, problemPage("Refused", "Send the form as a web form."));
  }
  const body = await readLimited(request, MAX_BODY);
  if (body === null) {
    return html(413, problemPage("Refused", "The form is too long."));
  }
  const fields = new URLSearchParams(body);
  const cookie = readCsrfCookie(request);
  const sent = fields.get("csrf") ?? "";
  if (cookie === null || !sameSecret(sent, cookie)) {
    return html(
      403,
      problemPage(
        "Refused",
        "The form expired or was not sent from this site. Open the install page again.",
      ),
    );
  }

  const token = (fields.get("token") ?? "").trim();
  const form = {
    accountId: (fields.get("account") ?? "").trim().toLowerCase(),
    domain: (fields.get("domain") ?? "").trim().toLowerCase(),
    mail: fields.get("mail") === "on",
    ssh: fields.get("ssh") === "on",
  };
  const options = {
    domain: form.domain !== "",
    mail: form.mail,
    ssh: form.ssh,
  };
  const page = (/** @type {number} */ status, /** @type {any} */ extra) =>
    html(
      status,
      scrub(
        landingPage({
          options,
          link: tokenLink(options),
          csrf: cookie,
          form,
          ...extra,
        }),
        token,
      ),
    );

  /** @type {string[]} */
  const problems = [];
  if (!TOKEN.test(token)) {
    problems.push(
      "Paste the API token you created (letters, digits, - and _).",
    );
  }
  if (form.accountId !== "" && !ACCOUNT_ID.test(form.accountId)) {
    problems.push("The account id is 32 hexadecimal characters.");
  }
  if (
    form.domain !== "" &&
    (form.domain.length > 253 || !HOST.test(form.domain))
  ) {
    problems.push("The domain is a host name such as git.example.com.");
  }
  if (problems.length) return page(400, { problems });

  const api = createApi({ apiToken: token, fetch: apiFetch });
  const report = await preflight({
    api,
    accountId: form.accountId || undefined,
    domain: form.domain || undefined,
    mail: form.mail,
    ssh: form.ssh,
    wording: SITE_WORDING,
  });
  return page(200, { report });
}

/** @type {import("../../cli/src/preflight.mjs").Wording} */
const SITE_WORDING = {
  tokenRejected: "Cloudflare rejected the token",
  tokenFix: "create a token with the link above and paste it",
  chooseAccount: "enter one of them as the account id",
  noDomain:
    "no domain: ore would be served on workers.dev, and stratadb's read cache only works behind a custom domain, so every catalog read goes to a shard",
  noDomainFix: "enter a host on a zone in this account as the domain",
  mailNoZone:
    "Email sending answers, but without an active zone for the domain the check cannot look for an onboarded sending domain",
  mailNoZoneFix:
    "enter the domain, or onboard a sending domain before setting mail.from",
  sshNoZone:
    "SSH needs a domain on an active zone: the SSH host is a Spectrum application on that zone",
  sshNoZoneFix: "enter the domain",
  sshFreeZoneFix:
    "upgrade the zone, or install without SSH (git over HTTPS still works)",
};

/**
 * Removes the token from a page, should any answer from the API have
 * repeated it.
 *
 * @param {string} page
 * @param {string} token
 */
export function scrub(page, token) {
  return TOKEN.test(token) ? page.split(token).join("[your token]") : page;
}

/**
 * The body as text, or null when it is longer than `limit` bytes.
 *
 * @param {Request} request
 * @param {number} limit
 */
async function readLimited(request, limit) {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  /** @type {Uint8Array[]} */
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// CSRF: a random value in a __Host- cookie (so no other host can set it)
// that the form repeats. The POST must also come from this origin.

function newCsrf() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** @param {string} value */
function csrfCookie(value) {
  return `${CSRF_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${CSRF_MAX_AGE}`;
}

/** @param {Request} request */
function readCsrfCookie(request) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=", 2);
    if (name === CSRF_COOKIE && value && /^[A-Za-z0-9_-]{32}$/.test(value)) {
      return value;
    }
  }
  return null;
}

/**
 * Compares two secrets in time that depends only on their lengths.
 *
 * @param {string} given
 * @param {string} expected
 */
export function sameSecret(given, expected) {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++)
    diff |= /** @type {number} */ (a[i]) ^ /** @type {number} */ (b[i]);
  return diff === 0;
}
