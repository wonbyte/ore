// Maps Artifacts binding failures to HTTP errors, in one place for the API
// and the git proxy.
//
// An ArtifactsError carries a string `code` (see ArtifactsErrorCode in
// worker-configuration.d.ts). Errors that cross a Durable Object RPC
// boundary are not guaranteed to keep custom properties, so the Durable
// Object reports the code as data (TokenResult) and callers map that code
// with httpErrorForArtifactsCode rather than inspecting a rethrown error.

import { HttpError } from "../errors";
import type { RequestLogger } from "../log";

const CODES: readonly ArtifactsErrorCode[] = [
  "ALREADY_EXISTS",
  "NOT_FOUND",
  "CREATE_IN_PROGRESS",
  "IMPORT_IN_PROGRESS",
  "FORK_IN_PROGRESS",
  "INVALID_INPUT",
  "INVALID_REPO_NAME",
  "INVALID_TTL",
  "INVALID_URL",
  "REMOTE_AUTH_REQUIRED",
  "UPSTREAM_UNAVAILABLE",
  "MEMORY_LIMIT",
  "INTERNAL_ERROR",
];

// The Artifacts error code of a thrown value, or null when it is not an
// Artifacts error.
export function artifactsErrorCode(error: unknown): ArtifactsErrorCode | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as { name?: unknown; code?: unknown };
  if (candidate.name !== "ArtifactsError" || typeof candidate.code !== "string")
    return null;
  return (CODES as readonly string[]).includes(candidate.code)
    ? (candidate.code as ArtifactsErrorCode)
    : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The client-facing error for an Artifacts code. Messages are ore's own:
// Artifacts' text can name internal resources and is only logged.
export function httpErrorForArtifactsCode(
  code: ArtifactsErrorCode | null,
  logger: RequestLogger,
  detail: string,
): HttpError {
  switch (code) {
    case "NOT_FOUND":
      // The catalog knows the repository but its storage is gone: an
      // orphaned catalog entry, which an operator must resolve.
      logger.error("artifacts.storage_missing", { detail });
      return new HttpError("upstream_error", "repository storage is missing");
    case "CREATE_IN_PROGRESS":
    case "IMPORT_IN_PROGRESS":
    case "FORK_IN_PROGRESS":
      return new HttpError(
        "unavailable",
        "repository is being prepared; retry shortly",
        { "retry-after": "2" },
      );
    case "INVALID_INPUT":
    case "INVALID_REPO_NAME":
    case "INVALID_TTL":
    case "INVALID_URL":
      return new HttpError(
        "unprocessable",
        "request refused by repository storage",
      );
    case "ALREADY_EXISTS":
      return new HttpError("conflict", "repository storage already exists");
    case "MEMORY_LIMIT":
      return new HttpError(
        "payload_too_large",
        "object too large to serve through the API",
      );
    case "UPSTREAM_UNAVAILABLE":
      return new HttpError(
        "unavailable",
        "repository storage is unavailable; retry shortly",
        { "retry-after": "5" },
      );
    case "REMOTE_AUTH_REQUIRED":
    case "INTERNAL_ERROR":
    case null:
      logger.error("artifacts.failed", { code, detail });
      return new HttpError("upstream_error", "repository storage failed");
  }
}

export function httpErrorForArtifacts(
  error: unknown,
  logger: RequestLogger,
): HttpError {
  return httpErrorForArtifactsCode(
    artifactsErrorCode(error),
    logger,
    errorMessage(error),
  );
}
