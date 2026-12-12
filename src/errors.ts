// One error type for everything the Worker refuses, carrying the HTTP status
// it maps to. Handlers throw it; the entry point turns it into a response
// with the shape { error, reason, requestId }. Anything else that is thrown
// is a bug and becomes a 500 without leaking its message.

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

export class HttpError extends Error {
  readonly code: ErrorCode;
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
    fields?: Readonly<Record<string, unknown>>,
  ) {
    super(reason);
    this.name = "HttpError";
    this.code = code;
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
  return new HttpError("unauthorized", reason, {
    "WWW-Authenticate": 'Basic realm="ore"',
  });
}

// An archived repository's refusal of any write (docs/how-it-works.md, "Creating,
// moving and deleting"); forms match it to say so.
export const ARCHIVED_REASON =
  "this repository is archived and read-only; an admin can unarchive it";

export function archivedError(): HttpError {
  return new HttpError("forbidden", ARCHIVED_REASON);
}
