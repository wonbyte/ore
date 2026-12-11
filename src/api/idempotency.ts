// Idempotency-Key on the POSTs that create something: a client that
// lost an answer sends the request again with the same key and gets the
// first answer back, instead of a second pull request, issue or run.
//
// - A key belongs to its caller (the account): its records live in the
//   caller's slot of the catalog (Catalog.claimIdempotencyKey). With it
//   is kept a fingerprint of the token, method, path, query and body; a
//   request under a known key with another fingerprint is refused (422
//   idempotency_key_reused), never answered with another request's
//   answer.
// - The first request claims the key in one commit, so of two racing
//   requests one runs and the other waits for its answer (a few seconds,
//   then 409 idempotency_key_in_progress).
// - Only a 2xx answer is kept: one refused or failed made nothing, and
//   the key is let go for the retry to run. A kept answer is replayed
//   with `idempotent-replayed: true`; one past MAX_IDEMPOTENT_BODY_BYTES
//   is replayed as a reference (the made thing's id, number, name...).
// - Keys are kept IDEMPOTENCY_TTL_MS, at most MAX_IDEMPOTENCY_KEYS live
//   per caller (429 past it). A claim whose request died stands
//   IDEMPOTENCY_STALE_MS, then a retry with the same body takes it over.
//
// Neither the key nor the body is stored or logged: the key's digest
// names the record, and the body is only in the fingerprint. Answers that
// carry a secret (a new token) are not on the list, so none is stored.

import {
  MAX_IDEMPOTENT_BODY_BYTES,
  type IdempotencyRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { readBounded } from "../http";
import { callerOf, type ApiContext, type ApiHandler } from "./handlers";

const REPO = "/api/repos/:owner/:name";

// The routes that take an Idempotency-Key ("METHOD pattern"): each makes
// one new thing. buildRouter wraps each with `idempotent`, and refuses to
// start if one names no route.
export const IDEMPOTENT_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/repos",
  "POST /api/repos/import",
  "POST /api/gists",
  ...[
    "/forks",
    "/generate",
    "/pulls",
    "/issues",
    "/issues/:number/comments",
    "/pulls/:number/reviews",
    "/pulls/:number/threads",
    "/pulls/:number/threads/:thread/comments",
    "/discussions",
    "/discussions/:number/comments",
    "/releases",
    "/hooks",
    "/ci/runs",
    "/ci/bisects",
  ].map((path) => `POST ${REPO}${path}`),
]);

// The largest body fingerprinted; the routes' own limits are lower.
const MAX_FINGERPRINT_BODY_BYTES = 1024 * 1024;
// How long a request waits for a racing one with the same key.
const WAIT_MS = 5_000;
const POLL_MS = 100;
// Fields of an answer that name what was made, for a reference.
const REFERENCE_FIELDS = [
  "id",
  "number",
  "owner",
  "name",
  "fullName",
  "login",
  "tag",
  "url",
  "htmlUrl",
  "state",
  "status",
];

function invalidKey(): HttpError {
  return new HttpError(
    "bad_request",
    "Idempotency-Key must be 1 to 255 printable ASCII characters",
    {},
    undefined,
    "idempotency_key_invalid",
  );
}

async function sha256(
  parts: readonly (string | Uint8Array)[],
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks = parts.map((part) =>
    typeof part === "string" ? encoder.encode(part) : part,
  );
  // Each part's length first, so no two lists of parts run together.
  const lengths = encoder.encode(
    chunks.map((chunk) => chunk.byteLength).join(","),
  );
  const all = new Uint8Array(
    lengths.byteLength +
      1 +
      chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  );
  all.set(lengths, 0);
  let at = lengths.byteLength + 1;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// The digest that names a key's record: the first 128 bits.
export async function keyDigest(key: string): Promise<string> {
  return (await sha256(["idempotency-key", key])).slice(0, 22);
}

function replay(record: NonNullable<IdempotencyRecord["response"]>): Response {
  return new Response(record.body, {
    status: record.status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // Stored bytes, served as stored content is.
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": record.contentType,
      "idempotent-replayed": record.reference === true ? "reference" : "true",
      ...(record.location !== undefined ? { location: record.location } : {}),
    },
  });
}

// What is kept of a 2xx answer: the body whole, or a reference.
function kept(
  response: Response,
  body: string,
): NonNullable<IdempotencyRecord["response"]> {
  const contentType =
    response.headers.get("content-type") ?? "application/json";
  const location = response.headers.get("location");
  const base = {
    status: response.status,
    contentType,
    ...(location !== null ? { location } : {}),
  };
  if (new TextEncoder().encode(body).byteLength <= MAX_IDEMPOTENT_BODY_BYTES)
    return { ...base, body };
  let reference: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null)
      reference = Object.fromEntries(
        REFERENCE_FIELDS.flatMap((field) => {
          const value = (parsed as Record<string, unknown>)[field];
          return typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
            ? [[field, value]]
            : [];
        }),
      );
  } catch {
    // Not JSON: the reference is empty, the status still says it was made.
  }
  return {
    ...base,
    contentType: "application/json",
    body: JSON.stringify(reference).slice(0, MAX_IDEMPOTENT_BODY_BYTES),
    reference: true,
  };
}

// `handler`, answering a request with an Idempotency-Key as above. A
// request without one, or from no caller, runs as it is.
export function idempotent(handler: ApiHandler): ApiHandler {
  const wrapped: ApiHandler = async (context) => {
    const key = context.request.headers.get("idempotency-key");
    if (key === null) return handler(context);
    if (!/^[\x20-\x7e]{1,255}$/.test(key) || key.trim() === "")
      throw invalidKey();
    const principal = await callerOf(context);
    if (principal === null) return handler(context);
    const login = principal.user.login;
    const body = await readBounded(
      context.request.clone().body,
      MAX_FINGERPRINT_BODY_BYTES,
    );
    if (body === null)
      throw new HttpError(
        "payload_too_large",
        `body larger than ${MAX_FINGERPRINT_BODY_BYTES} bytes`,
        {},
        undefined,
        "body_too_large",
      );
    const fingerprint = await sha256([
      principal.pat.id,
      context.request.method,
      context.url.pathname,
      context.url.search,
      body,
    ]);
    const digest = await keyDigest(key);
    return answer(context, handler, login, digest, fingerprint);
  };
  Object.defineProperty(wrapped, "name", { value: handler.name });
  return wrapped;
}

async function answer(
  context: ApiContext,
  handler: ApiHandler,
  login: string,
  digest: string,
  fingerprint: string,
): Promise<Response> {
  const { catalog, logger } = context;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const claimed = await catalog.claimIdempotencyKey(
      login,
      digest,
      fingerprint,
    );
    if (claimed.kind === "full")
      throw new HttpError(
        "rate_limited",
        "too many Idempotency-Keys in the last day; send this one without a key, or later",
        { "retry-after": "3600" },
      );
    if (claimed.kind === "held") {
      const { record } = claimed;
      if (record.fingerprint !== fingerprint)
        throw new HttpError(
          "unprocessable",
          "this Idempotency-Key was used with another request",
          {},
          undefined,
          "idempotency_key_reused",
        );
      if (record.response !== undefined) {
        logger.info("idempotency.replayed", { route: context.route });
        return replay(record.response);
      }
      if (Date.now() > deadline)
        throw new HttpError(
          "conflict",
          "a request with this Idempotency-Key is still running; retry shortly",
          { "retry-after": "1" },
          undefined,
          "idempotency_key_in_progress",
        );
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      continue;
    }
    const { claim } = claimed;
    let response: Response;
    try {
      response = await handler(context);
    } catch (error) {
      await catalog
        .releaseIdempotencyKey(login, digest, claim)
        .catch(() => undefined);
      throw error;
    }
    if (!response.ok) {
      await catalog
        .releaseIdempotencyKey(login, digest, claim)
        .catch(() => undefined);
      return response;
    }
    const text = await response.text();
    try {
      await catalog.finishIdempotencyKey(
        login,
        digest,
        claim,
        kept(response, text),
      );
    } catch (error) {
      // The thing was made; its answer goes out. A retry waits out the
      // claim (IDEMPOTENCY_STALE_MS) rather than making another.
      logger.warn("idempotency.unsaved", {
        route: context.route,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return new Response(text, response);
  }
}
