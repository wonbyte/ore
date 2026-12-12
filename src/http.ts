// Small HTTP helpers shared by the API and the git proxy: JSON responses,
// request ids, bounded body reading and the error-to-response mapping.

import { errorFields, HttpError, isHttpError } from "./errors";
import type { RequestLogger } from "./log";
import { handlesReplacer } from "./catalog/handles";
import { concatBytes } from "./pktline";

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
  return new Response(JSON.stringify(body, handlesReplacer()), {
    status,
    headers: {
      ...BASE_HEADERS,
      "content-type": "application/json",
      ...headers,
    },
  });
}

// json without showing handles: for answers whose user-named fields are
// not ore's users (a linked GitHub account's login).
export function jsonAsIs(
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

// A whole body, or null as soon as it passes `limit` bytes. Content-Length
// is only a hint (a chunked or HTTP/2 body has none, and the runtime does
// not hold a body to it), so the count is kept while reading: a client
// cannot make the Worker buffer more than the limit.
export async function readBounded(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return concatBytes(chunks);
}

// A request's body under `limit` bytes, refused with `tooLarge` (thrown)
// past it, whether or not it declared its length.
export async function readBody(
  request: Request,
  limit: number,
  tooLarge: () => Error = () =>
    new HttpError(
      "payload_too_large",
      `body larger than ${limit} bytes`,
      {},
      undefined,
      "body_too_large",
    ),
): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? "0") > limit)
    throw tooLarge();
  const bytes = await readBounded(request.body, limit);
  if (bytes === null) throw tooLarge();
  return bytes;
}

// JSON request bodies are small control-plane payloads. Reading them with a
// hard cap means a client cannot make the Worker buffer megabytes.
export const MAX_JSON_BODY_BYTES = 64 * 1024;

// `max` is larger only for a route that carries a file's content.
export async function readJson<T>(
  request: Request,
  max = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const bytes = await readBody(request, max);
  if (bytes.byteLength === 0) {
    throw new HttpError(
      "bad_request",
      "a JSON body is required",
      {},
      undefined,
      "body_required",
    );
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new HttpError(
      "bad_request",
      "body is not valid JSON",
      {},
      undefined,
      "invalid_json",
    );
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
      {
        ...error.fields,
        ...errorFields(error.stable, error.message, logger.requestId),
      },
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
    errorFields("internal", "internal error", logger.requestId),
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
