// Structured logging: one JSON object per line, so Workers Logs can filter
// on any field. Every line carries the request id when there is one, which
// ties a git proxy request, its catalog calls and its queue message together.
//
// What may be logged: identifiers ore itself assigns or validates (owner,
// repository and user names, token ids, ref names, request ids) and error
// codes. What must never be logged: token secrets or Authorization headers,
// request or response bodies, file paths and contents inside repositories,
// and query strings.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  readonly [key: string]: unknown;
}

export function log(
  level: LogLevel,
  event: string,
  fields: LogFields = {},
): void {
  const line = JSON.stringify({
    level,
    event,
    time: new Date().toISOString(),
    ...fields,
  });
  // console.error goes to the same sink in Workers Logs but is marked as an
  // error, which is what the dashboard filters on by default.
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

// A logger bound to one request's id, so call sites do not repeat it.
export interface RequestLogger {
  readonly requestId: string;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export function requestLogger(requestId: string): RequestLogger {
  const bound =
    (level: LogLevel) =>
    (event: string, fields: LogFields = {}) =>
      log(level, event, { requestId, ...fields });
  return {
    requestId,
    debug: bound("debug"),
    info: bound("info"),
    warn: bound("warn"),
    error: bound("error"),
  };
}
