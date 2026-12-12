// One error type for everything the Worker refuses, carrying the HTTP status
// it maps to. Handlers throw it; the entry point turns it into a response
// with the shape { error, code, reason, requestId }. Anything else that is
// thrown is a bug and becomes a 500 without leaking its message.
//
// `error` is the kind of refusal (ErrorCode, one per status). `code` is
// the stable machine code (StableCode): the kind itself, or a narrower
// code from STABLE_CODES when the refusal has one. Both lists are closed
// and documented (docs/api.md, "Errors", and the OpenAPI description);
// a code is never renamed or reused, only added. `reason` is for people
// and may change.

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "precondition_failed"
  | "payload_too_large"
  | "unprocessable"
  | "rate_limited"
  | "upstream_error"
  | "unavailable"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  precondition_failed: 412,
  payload_too_large: 413,
  unprocessable: 422,
  rate_limited: 429,
  upstream_error: 502,
  unavailable: 503,
  internal: 500,
};

// The narrower codes, each with the kind it belongs to and what it means.
// Add a code here (and to docs/api.md) before throwing it.
export const STABLE_CODES = {
  no_such_route: ["not_found", "no route serves this path"],
  method_not_allowed: [
    "bad_request",
    "a route serves this path, but not with this method",
  ],
  body_required: ["bad_request", "the route needs a JSON body"],
  invalid_json: ["bad_request", "the body is not valid JSON"],
  body_too_large: ["payload_too_large", "the body passed the route's limit"],
  authentication_required: [
    "unauthorized",
    "send a token (Authorization: Bearer ore_...)",
  ],
  token_restricted: [
    "forbidden",
    "the token's repositories or actions do not cover this route",
  ],
  agent_quota_exceeded: [
    "rate_limited",
    "the agent's quota for this is used up (`quota`, `limit`); wait for Retry-After",
  ],
  admin_scope_required: ["forbidden", "the route needs an admin-scoped token"],
  repository_archived: [
    "forbidden",
    "the repository is archived and refuses writes",
  ],
  repository_not_found: [
    "not_found",
    "no such repository, or none the caller may see",
  ],
  concurrent_change: [
    "conflict",
    "the record changed while it was written; retry",
  ],
  rules_changed: [
    "conflict",
    "the branch rules changed since the digest sent (shown)",
  ],
  merge_blocked: [
    "conflict",
    "the pull request cannot merge yet (`blockers` says why)",
  ],
  merge_conflict: [
    "conflict",
    "files changed on both branches (`conflicts` lists them)",
  ],
  idempotency_key_invalid: [
    "bad_request",
    "the Idempotency-Key header is empty, too long or not printable ASCII",
  ],
  idempotency_key_reused: [
    "unprocessable",
    "the Idempotency-Key was used with another request (method, path, body or token)",
  ],
  idempotency_key_in_progress: [
    "conflict",
    "a request with this Idempotency-Key is still running; retry shortly",
  ],
  ci_disabled: [
    "conflict",
    "CI is not set up on this install (no ore-ci): CI routes, push mirrors and rules requiring ore/ci are refused",
  ],
} as const satisfies Record<string, readonly [ErrorCode, string]>;

export type StableCode = ErrorCode | keyof typeof STABLE_CODES;

// Every kind, with what it means, for the documentation.
export const ERROR_KINDS: Readonly<Record<ErrorCode, string>> = {
  bad_request: "the request is malformed",
  unauthorized: "no credentials, or credentials ore does not accept",
  forbidden: "the caller may not do this",
  not_found: "no such thing, or none the caller may see",
  conflict: "the state changed or does not allow this now",
  precondition_failed: "a precondition the request named does not hold",
  payload_too_large: "the body is too large",
  unprocessable: "the request is well formed but its values are refused",
  rate_limited: "too many requests; wait for Retry-After",
  upstream_error: "a service ore depends on failed",
  unavailable: "ore or a service it depends on is busy; retry",
  internal: "a bug in ore",
};

export function statusOf(code: ErrorCode): number {
  return STATUS[code];
}

// The kind a stable code belongs to.
export function kindOf(code: StableCode): ErrorCode {
  return code in STABLE_CODES
    ? STABLE_CODES[code as keyof typeof STABLE_CODES][0]
    : (code as ErrorCode);
}

// The fields every error body carries, for a handler that answers a
// refusal with more fields rather than throwing it.
export function errorFields(
  code: StableCode,
  reason: string,
  requestId: string,
): { error: ErrorCode; code: StableCode; reason: string; requestId: string } {
  return { error: kindOf(code), code, reason, requestId };
}

export class HttpError extends Error {
  readonly code: ErrorCode;
  // The stable machine code sent as `code`: `code` unless narrower.
  readonly stable: StableCode;
  readonly status: number;
  // Extra response headers, for example WWW-Authenticate on a 401 so that a
  // git client knows to retry with credentials.
  readonly headers: Readonly<Record<string, string>>;
  // Internal context for the log line only (an upstream status or
  // message). Never sent to the client, which sees `message` alone.
  readonly detail: string | undefined;
  // Extra fields of the response body beside error, reason and requestId,
  // for a client to act on (an agent quota's name and limit).
  readonly fields: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ErrorCode,
    reason: string,
    headers: Record<string, string> = {},
    detail?: string,
    stable?: keyof typeof STABLE_CODES,
    fields?: Readonly<Record<string, unknown>>,
  ) {
    super(reason);
    this.name = "HttpError";
    this.code = code;
    if (stable !== undefined && STABLE_CODES[stable][0] !== code)
      throw new Error(`${stable} is not a code of ${code}`);
    this.stable = stable ?? code;
    this.status = STATUS[code];
    this.headers = headers;
    this.detail = detail;
    this.fields = fields;
  }
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}

// The git proxy answers 401 with a Basic challenge: that is what makes
// `git clone` prompt for (or look up) credentials and retry.
export function unauthorized(reason = "authentication required"): HttpError {
  return new HttpError(
    "unauthorized",
    reason,
    { "WWW-Authenticate": 'Basic realm="ore"' },
    undefined,
    "authentication_required",
  );
}

// An archived repository's refusal of any write (docs/how-it-works.md, "Creating,
// moving and deleting"); forms match it to say so.
export const ARCHIVED_REASON =
  "this repository is archived and read-only; an admin can unarchive it";

export function archivedError(): HttpError {
  return new HttpError(
    "forbidden",
    ARCHIVED_REASON,
    {},
    undefined,
    "repository_archived",
  );
}
