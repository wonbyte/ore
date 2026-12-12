// ore-cli's read client for Cloudflare: GET requests to the v4 API.
//
// Preflight must never change an account, so the client refuses every
// method but GET before anything reaches the network. `install` and
// `upgrade` read through it too; their few writes go through a separate
// client, src/write-api.mjs, which preflight never receives. Token verification
// (`/user/tokens/verify`, `/accounts/{id}/tokens/verify`) is a GET too, so
// there is no exception to make.

export const API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * One Cloudflare API error, as the v4 envelope reports it.
 * @typedef {{ code?: number, message: string }} ApiError
 */

/**
 * What a request came back with. `status` 0 means it never got an answer.
 * @typedef {{
 *   ok: boolean,
 *   status: number,
 *   result: any,
 *   resultInfo: any,
 *   errors: ApiError[],
 * }} ApiResponse
 */

/** Thrown for any request that is not a GET; never sent. */
export class ReadOnlyError extends Error {
  /** @param {string} method */
  constructor(method) {
    super(`ore-cli only reads: refused a ${method} request`);
    this.name = "ReadOnlyError";
  }
}

/**
 * A read-only client for the Cloudflare API.
 *
 * @param {{
 *   apiToken: string,
 *   fetch?: typeof globalThis.fetch,
 *   base?: string,
 *   timeoutMs?: number,
 * }} options
 */
export function createApi({
  apiToken,
  fetch = globalThis.fetch,
  base = API_BASE,
  timeoutMs = 15000,
}) {
  /**
   * @param {string} method
   * @param {string} path  starts with "/", relative to the API base
   * @param {Record<string, string>} [query]
   * @returns {Promise<ApiResponse>}
   */
  async function request(method, path, query) {
    if (method !== "GET") throw new ReadOnlyError(method);
    if (!path.startsWith("/")) throw new Error(`not an API path: ${path}`);
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query ?? {})) {
      url.searchParams.set(name, value);
    }
    /** @type {Response} */
    let res;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${apiToken}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failure(0, [{ message: `no answer from the API: ${message}` }]);
    }
    return readResponse(res);
  }

  return {
    request,
    /**
     * @param {string} path
     * @param {Record<string, string>} [query]
     */
    get: (path, query) => request("GET", path, query),
  };
}

/** @typedef {ReturnType<typeof createApi>} Api */

/**
 * Reads a v4 API answer into an ApiResponse. Shared with the write client
 * (`src/write-api.mjs`), which sends its requests itself.
 *
 * @param {Response} res
 * @returns {Promise<ApiResponse>}
 */
export async function readResponse(res) {
  const text = await res.text();
  /** @type {any} */
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return failure(res.status, [
      { message: `HTTP ${res.status}, not JSON: ${text.slice(0, 200)}` },
    ]);
  }
  const errors = Array.isArray(body?.errors) ? body.errors.map(toApiError) : [];
  return {
    ok: res.ok && body?.success !== false,
    status: res.status,
    result: body?.result,
    resultInfo: body?.result_info,
    errors,
  };
}

/**
 * @param {number} status
 * @param {ApiError[]} errors
 * @returns {ApiResponse}
 */
export function failure(status, errors) {
  return {
    ok: false,
    status,
    result: undefined,
    resultInfo: undefined,
    errors,
  };
}

/**
 * @param {any} error
 * @returns {ApiError}
 */
function toApiError(error) {
  const message =
    typeof error?.message === "string" ? error.message : JSON.stringify(error);
  return typeof error?.code === "number"
    ? { code: error.code, message }
    : { message };
}

/**
 * The errors of a response in one line, for "unknown" results.
 * @param {ApiResponse} res
 */
export function rawError(res) {
  const errors = res.errors.length
    ? res.errors
        .map((e) =>
          e.code === undefined ? e.message : `${e.code} ${e.message}`,
        )
        .join("; ")
    : "no error message";
  return res.status ? `HTTP ${res.status}: ${errors}` : errors;
}
