// The JSON API as an MCP tool reaches it: a request in this Worker to the
// same route a client would call, carrying the MCP request's own
// Authorization header and nothing else. The route's handler then runs
// as it does over HTTP: callerOf authenticates the token and holds a
// restricted one to the routes it may call (src/api/tokenroutes.ts),
// loadRepo and effectiveRole decide the role (the token's repository list
// included), and every refusal is the API's own. A tool can therefore
// reach nothing its token could not reach over the API.

import { markForMcp } from "../auth/oauth";
import { HttpError } from "../errors";

// One in-process API request: the Worker's router and handlers, with any
// thrown error already turned into its JSON response.
export type Dispatch = (request: Request) => Promise<Response>;

// An API refusal, as a tool reports it: the status and ore's own reason.
export class ApiRefusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, reason: string) {
    super(reason);
    this.name = "ApiRefusal";
    this.status = status;
    this.code = code;
  }
}

export type Query = Record<string, string | number | boolean | undefined>;

// A path segment from a tool's arguments, encoded. A segment that would
// move up or stay put once the URL is resolved ("..", ".") or is empty
// names no route a tool means to call, and is refused before any request:
// a repository name of ".." must not turn /api/repos/../.. into another
// route.
export function segment(value: string): string {
  if (value === "" || value === "." || value === "..")
    throw new ApiRefusal(400, "bad_request", `invalid path segment "${value}"`);
  return encodeURIComponent(value);
}

// /api/repos/<owner>/<name>, encoded.
export function apiRepoPath(owner: string, name: string): string {
  return `/api/repos/${segment(owner)}/${segment(name)}`;
}

export class Api {
  readonly #dispatch: Dispatch;
  readonly #origin: string;
  readonly #authorization: string;

  constructor(dispatch: Dispatch, origin: string, authorization: string) {
    this.#dispatch = dispatch;
    this.#origin = origin;
    this.#authorization = authorization;
  }

  // The raw response of one API request; non-2xx included.
  async fetch(
    method: string,
    path: string,
    query: Query = {},
    body?: unknown,
  ): Promise<Response> {
    const url = new URL(path, this.#origin);
    // The path as built, never one the URL parser moved (segment refuses
    // dot segments, so this only fails on a bug).
    if (url.origin !== this.#origin || url.pathname !== path)
      throw new HttpError("internal", "tool built an unexpected path");
    for (const [key, value] of Object.entries(query))
      if (value !== undefined && value !== "")
        url.searchParams.set(key, String(value));
    const headers: Record<string, string> = {
      authorization: this.#authorization,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    // Marked as the MCP server's own (markForMcp), so an OAuth access
    // token, good for /mcp only, is taken here too.
    return this.#dispatch(
      markForMcp(
        new Request(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      ),
    );
  }

  // A JSON answer, or the API's refusal thrown as ApiRefusal.
  async json<T = unknown>(
    method: string,
    path: string,
    query: Query = {},
    body?: unknown,
  ): Promise<T> {
    const response = await this.fetch(method, path, query, body);
    await refuseUnlessOk(response);
    if (response.status === 204) return {} as T;
    return (await response.json()) as T;
  }

  get<T = unknown>(path: string, query: Query = {}): Promise<T> {
    return this.json<T>("GET", path, query);
  }

  // A text answer (a CI step's log), or the API's refusal.
  async text(path: string, query: Query = {}): Promise<string> {
    const response = await this.fetch("GET", path, query);
    await refuseUnlessOk(response);
    return response.text();
  }
}

async function refuseUnlessOk(response: Response): Promise<void> {
  if (response.ok) return;
  let code = "error";
  let reason = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as {
      error?: unknown;
      reason?: unknown;
    };
    if (typeof body.error === "string") code = body.error;
    if (typeof body.reason === "string") reason = body.reason;
  } catch {
    // Not ore's JSON error: the status says enough.
  }
  throw new ApiRefusal(response.status, code, reason);
}
