// Small HTTP helpers shared by the API and the git proxy: JSON responses,
// request ids, bounded body reading and the error-to-response mapping.

import { HttpError, isHttpError } from "./errors";
import type { RequestLogger } from "./log";

// Every response is private to its caller and must never be cached by a
// shared cache: the same URL answers differently per token.
const BASE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...BASE_HEADERS,
      "content-type": "application/json",
      ...headers,
    },
  });
}

export function noContent(headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 204,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

// JSON request bodies are small control-plane payloads. Reading them with a
// hard cap means a client cannot make the Worker buffer megabytes.
export const MAX_JSON_BODY_BYTES = 64 * 1024;

export async function readJson<T>(request: Request): Promise<T> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_JSON_BODY_BYTES) {
    throw new HttpError(
      "payload_too_large",
      `body larger than ${MAX_JSON_BODY_BYTES} bytes`,
    );
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_JSON_BODY_BYTES) {
    throw new HttpError(
      "payload_too_large",
      `body larger than ${MAX_JSON_BODY_BYTES} bytes`,
    );
  }
  if (bytes.byteLength === 0) {
    throw new HttpError("bad_request", "a JSON body is required");
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new HttpError("bad_request", "body is not valid JSON");
  }
}

// Turns anything thrown by a handler into the response the client sees.
// HttpError is expected; its internal detail goes to the log, never to the
// client. Anything else is a bug.
export function errorResponse(error: unknown, logger: RequestLogger): Response {
  if (isHttpError(error)) {
    if (error.status >= 500) {
      logger.error("request.failed", {
        code: error.code,
        reason: error.message,
        detail: error.detail,
      });
    } else if (error.detail !== undefined) {
      logger.warn("request.refused", {
        code: error.code,
        reason: error.message,
        detail: error.detail,
      });
    }
    return json(
      { error: error.code, reason: error.message, requestId: logger.requestId },
      error.status,
      {
        ...error.headers,
        "x-request-id": logger.requestId,
      },
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  logger.error("request.crashed", { message, stack });
  return json(
    {
      error: "internal",
      reason: "internal error",
      requestId: logger.requestId,
    },
    500,
    {
      "x-request-id": logger.requestId,
    },
  );
}

// A request id is either continued from the caller (so a client can
// correlate retries) or minted here. Only a bounded, printable value is
// accepted from outside, so a log line cannot be forged or blown up.
export function requestIdFrom(request: Request): string {
  const given = request.headers.get("x-request-id");
  if (given !== null && /^[A-Za-z0-9._-]{8,64}$/.test(given)) {
    return given;
  }
  return crypto.randomUUID();
}

// Adds a header to a response, re-wrapping it when its headers are
// immutable. A null-body status (101, 204, 205, 304) keeps a null body;
// passing the old body along makes the runtime warn.
export function withHeader(
  response: Response,
  name: string,
  value: string,
): Response {
  const nullBody = [101, 204, 205, 304].includes(response.status);
  const copy = new Response(nullBody ? null : response.body, response);
  copy.headers.set(name, value);
  return copy;
}
