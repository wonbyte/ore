// The API's machine-readable description: OpenAPI 3.1, made from the
// route table itself (buildRouter), so a route cannot be served without
// being described or described without being served. GET
// /api/openapi.json answers it to anyone, cacheable by its version (a
// digest of the document).
//
// What the table knows is described exactly: every path and method, its
// path parameters, the action a fine-grained token needs
// (ACTION_ROUTES), whether it takes an Idempotency-Key
// (IDEMPOTENT_ROUTES), and the error shape with its closed lists of
// codes. Bodies are described as JSON without a schema per route;
// docs/api.md says what each takes and answers.

import { PAT_ACTIONS } from "../auth/pat";
import { ERROR_KINDS, STABLE_CODES, statusOf, type ErrorCode } from "../errors";
import { IDEMPOTENT_ROUTES } from "./idempotency";
import { ACTION_ROUTES } from "./tokenroutes";
import type { ApiHandler } from "./handlers";

export interface DescribedRoute {
  readonly method: string;
  readonly pattern: string;
  readonly handler: { readonly name: string };
}

// The routes described: the JSON API, the operator's routes and the
// health check. The rest of the table is the browser's (sign-in, joining,
// pages), which answers with redirects and HTML.
export function isDescribed(pattern: string): boolean {
  return (
    pattern.startsWith("/api/") ||
    pattern.startsWith("/admin/") ||
    pattern === "/health"
  );
}

// "/api/repos/:owner/:name/contents/*path" as OpenAPI writes it.
export function openApiPath(pattern: string): string {
  return pattern
    .split("/")
    .map((segment) =>
      segment.startsWith(":") || segment.startsWith("*")
        ? `{${segment.slice(1)}}`
        : segment,
    )
    .join("/");
}

// Routes whose body is not JSON.
const RAW_BODIES: Readonly<Record<string, readonly string[]>> = {
  "PUT /api/repos/:owner/:name/releases/:release/assets/:asset": [
    "application/octet-stream",
  ],
  "POST /api/repos/:owner/:name/releases/:release/assets": [
    "multipart/form-data",
    "application/octet-stream",
  ],
};

function words(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function tagOf(pattern: string): string {
  const parts = pattern.split("/").filter((part) => part !== "");
  if (parts[0] !== "api") return parts[0] ?? "health";
  if (parts[1] === "repos" && parts.length > 4) return `repos/${parts[4]}`;
  return parts[1] ?? "api";
}

const ERROR_SCHEMA = {
  type: "object",
  required: ["error", "code", "reason", "requestId"],
  properties: {
    error: {
      description:
        "The kind of refusal, one per HTTP status (kept for clients written before `code`).",
      enum: Object.keys(ERROR_KINDS),
    },
    code: {
      description:
        "The stable machine code: the kind itself, or a narrower code. Closed list; codes are added, never renamed or reused.",
      enum: [...Object.keys(ERROR_KINDS), ...Object.keys(STABLE_CODES)],
    },
    reason: {
      type: "string",
      description: "For people; its wording may change.",
    },
    requestId: {
      type: "string",
      description: "The same as the x-request-id header.",
    },
  },
  additionalProperties: true,
} as const;

function errorCodes(): Record<
  string,
  { kind: ErrorCode; status: number; description: string }
> {
  return {
    ...Object.fromEntries(
      (Object.entries(ERROR_KINDS) as [ErrorCode, string][]).map(
        ([kind, description]) => [
          kind,
          { kind, status: statusOf(kind), description },
        ],
      ),
    ),
    ...Object.fromEntries(
      Object.entries(STABLE_CODES).map(([code, [kind, description]]) => [
        code,
        { kind, status: statusOf(kind), description },
      ]),
    ),
  };
}

const DESCRIPTION = `ore's JSON API. docs/api.md describes each route's body and answer.

Authentication: a personal access token as a Bearer token (\`Authorization: Bearer ore_...\`). A token's scope (\`read\`, \`write\`, \`admin\`) caps what it may do; the caller's role on a repository decides the rest. A fine-grained token may be limited to repositories and to actions (${PAT_ACTIONS.join(", ")}): each repository write it may make is marked with \`x-ore-action\`, and a write route without one is refused to a token limited to actions. Routes under /admin take the operator's token.

Errors: every error is JSON with \`error\` (the kind), \`code\` (a stable machine code from a closed list, \`x-ore-error-codes\`), \`reason\` (for people) and \`requestId\`. The npm registry routes (/api/npm) answer as npm expects.

Idempotency: the routes with an \`Idempotency-Key\` parameter take one (up to 255 printable ASCII characters). The same key, caller, token and request within a day answer the first answer again (\`idempotent-replayed\`), another request under the key gets 422 \`idempotency_key_reused\`, and a request racing one under the same key waits for it or gets 409 \`idempotency_key_in_progress\`.`;

// The document for `routes`, its servers at `origin`.
export function describeApi(
  routes: readonly DescribedRoute[],
  origin: string,
): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const ids = new Map<string, number>();
  for (const route of routes) {
    if (!isDescribed(route.pattern)) continue;
    const key = `${route.method} ${route.pattern}`;
    const path = openApiPath(route.pattern);
    const name =
      route.handler.name !== "" && route.handler.name !== "anonymous"
        ? route.handler.name
        : `${route.method.toLowerCase()}${tagOf(route.pattern)}`;
    const seen = (ids.get(name) ?? 0) + 1;
    ids.set(name, seen);
    const parameters: unknown[] = route.pattern
      .split("/")
      .filter((segment) => segment.startsWith(":") || segment.startsWith("*"))
      .map((segment) => ({
        name: segment.slice(1),
        in: "path",
        required: true,
        schema: { type: "string" },
        ...(segment.startsWith("*")
          ? {
              description: "The rest of the path: may hold slashes.",
              "x-ore-wildcard": true,
            }
          : {}),
      }));
    const idempotent = IDEMPOTENT_ROUTES.has(key);
    if (idempotent)
      parameters.push({
        name: "Idempotency-Key",
        in: "header",
        required: false,
        schema: { type: "string", minLength: 1, maxLength: 255 },
        description:
          "Retries with the same key, caller and request answer the first answer; kept a day.",
      });
    const hasBody = ["POST", "PUT", "PATCH"].includes(route.method);
    const bodyTypes = RAW_BODIES[key] ?? ["application/json"];
    const admin = route.pattern.startsWith("/admin/");
    const action = ACTION_ROUTES.get(key);
    const operation: Record<string, unknown> = {
      operationId: seen === 1 ? name : `${name}${seen}`,
      summary: words(name),
      tags: [tagOf(route.pattern)],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(hasBody
        ? {
            requestBody: {
              required: false,
              content: Object.fromEntries(
                bodyTypes.map((type) => [type, { schema: {} }]),
              ),
            },
          }
        : {}),
      responses: {
        "2XX": {
          description: "Done; docs/api.md describes the answer.",
          content: { "application/json": { schema: {} } },
        },
        default: { $ref: "#/components/responses/Error" },
      },
      ...(admin ? { security: [{ operator: [] }] } : {}),
      ...(action !== undefined ? { "x-ore-action": action } : {}),
      ...(idempotent ? { "x-ore-idempotent": true } : {}),
    };
    paths[path] = { ...paths[path], [route.method.toLowerCase()]: operation };
  }
  return {
    openapi: "3.1.0",
    info: { title: "ore", version: "", description: DESCRIPTION },
    servers: [{ url: origin }],
    security: [{ token: [] }, {}],
    paths,
    components: {
      securitySchemes: {
        token: {
          type: "http",
          scheme: "bearer",
          description:
            "A personal access token (ore_...). Fine-grained tokens are limited to repositories and actions; see x-ore-action.",
        },
        operator: {
          type: "http",
          scheme: "bearer",
          description: "The operator's token (ADMIN_TOKEN).",
        },
      },
      schemas: { Error: ERROR_SCHEMA },
      responses: {
        Error: {
          description: "Refused: see `code`.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Error" },
            },
          },
        },
      },
    },
    "x-ore-error-codes": errorCodes(),
    "x-ore-actions": PAT_ACTIONS,
  };
}

async function digestOf(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return [...bytes.slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// The document's text and version, kept per origin for the isolate.
const made = new Map<string, Promise<{ text: string; version: string }>>();

export function serveDescription(
  routes: () => readonly DescribedRoute[],
): ApiHandler {
  return async (context) => {
    const origin = context.url.origin;
    let document = made.get(origin);
    if (document === undefined) {
      document = (async () => {
        const described = describeApi(routes(), origin);
        const version = await digestOf(JSON.stringify(described));
        const info = described["info"] as Record<string, unknown>;
        return {
          text: JSON.stringify({ ...described, info: { ...info, version } }),
          version,
        };
      })();
      // Bounded: an isolate answers a few origins at most.
      if (made.size > 8) made.clear();
      made.set(origin, document);
    }
    const { text, version } = await document;
    const etag = `"${version}"`;
    const headers = {
      "cache-control": "public, max-age=300",
      etag,
      "x-content-type-options": "nosniff",
    };
    if (context.request.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers });
    return new Response(text, {
      headers: { ...headers, "content-type": "application/json" },
    });
  };
}
