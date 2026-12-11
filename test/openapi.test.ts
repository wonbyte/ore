// The API description (src/api/openapi.ts): every route the API table
// serves is in it, everything in it is served, and it says what the
// tables beside the routes say (actions, idempotency, error codes).

import { describe, expect, it } from "vitest";
import { buildRouter } from "../src/api/routes";
import { IDEMPOTENT_ROUTES } from "../src/api/idempotency";
import { isDescribed, openApiPath } from "../src/api/openapi";
import { ACTION_ROUTES } from "../src/api/tokenroutes";
import { ERROR_KINDS, STABLE_CODES } from "../src/errors";
import { matchLfsRoute } from "../src/git/lfs";
import { matchGitRoute } from "../src/git/proxy";
import { matchOciRoute } from "../src/oci/registry";
import { isPagePath } from "../src/ui/render";
import { call } from "./helpers/api";

interface Operation {
  operationId: string;
  parameters?: { name: string; in: string; required: boolean }[];
  responses: Record<string, unknown>;
  "x-ore-action"?: string;
  "x-ore-idempotent"?: boolean;
}

interface Document {
  openapi: string;
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
  components: {
    schemas: { Error: { properties: { code: { enum: string[] } } } };
  };
  "x-ore-error-codes": Record<string, { kind: string; status: number }>;
}

async function fetchDocument(): Promise<{ response: Response; doc: Document }> {
  const response = await call("GET", "/api/openapi.json");
  return { response, doc: (await response.clone().json()) as Document };
}

// A concrete path for a pattern, as the ACTION_ROUTES test makes them.
function concrete(pattern: string): string {
  return pattern
    .split("/")
    .map((segment) =>
      segment.startsWith("{")
        ? "x1"
        : segment.startsWith("*")
          ? "a/b"
          : segment,
    )
    .join("/");
}

describe("GET /api/openapi.json", () => {
  it("answers anyone, cacheable by its version", async () => {
    const { response, doc } = await fetchDocument();
    expect(response.status).toBe(200);
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toMatch(/^[0-9a-f]{16}$/);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    const etag = response.headers.get("etag");
    expect(etag).toBe(`"${doc.info.version}"`);
    const again = await call("GET", "/api/openapi.json", {
      headers: { "if-none-match": etag ?? "" },
    });
    expect(again.status).toBe(304);
  });

  it("describes every route the API table serves, and only those", async () => {
    const { doc } = await fetchDocument();
    const router = buildRouter();
    const served = router
      .routes()
      .filter((route) => isDescribed(route.pattern))
      .map((route) => `${route.method} ${openApiPath(route.pattern)}`);
    const described = Object.entries(doc.paths).flatMap(([path, operations]) =>
      Object.keys(operations).map(
        (method) => `${method.toUpperCase()} ${path}`,
      ),
    );
    expect(new Set(described)).toEqual(new Set(served));
    expect(described).toHaveLength(served.length);
    // Every /api route of the table is described (the others are pages
    // and sign-in redirects).
    for (const route of router.routes())
      if (route.pattern.startsWith("/api/"))
        expect(described).toContain(
          `${route.method} ${openApiPath(route.pattern)}`,
        );
    // And every described path reaches that table: no earlier matcher of
    // the entry point (git, LFS, the registry, pages) takes it first.
    for (const entry of described) {
      const [method, path] = entry.split(" ") as [string, string];
      const url = concrete(path);
      expect(matchGitRoute(url), entry).toBeNull();
      expect(matchLfsRoute(url), entry).toBeNull();
      expect(matchOciRoute(url), entry).toBeNull();
      expect(isPagePath(method, url), entry).toBe(false);
      const match = router.match(method, url);
      expect(match, entry).not.toBeNull();
      expect(match, entry).not.toBe("method_mismatch");
    }
  });

  it("names paths OpenAPI can tell apart, and unique operation ids", async () => {
    const { doc } = await fetchDocument();
    const shapes = Object.keys(doc.paths).map((path) =>
      path.replace(/\{[^}]+\}/g, "{}"),
    );
    expect(new Set(shapes).size).toBe(shapes.length);
    const ids = Object.values(doc.paths).flatMap((operations) =>
      Object.values(operations).map((operation) => operation.operationId),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("marks each route's action, Idempotency-Key and errors", async () => {
    const { doc } = await fetchDocument();
    const operation = (key: string) => {
      const [method, pattern] = key.split(" ") as [string, string];
      return doc.paths[openApiPath(pattern)]?.[method.toLowerCase()];
    };
    for (const [key, action] of ACTION_ROUTES)
      expect(operation(key)?.["x-ore-action"], key).toBe(action);
    for (const key of IDEMPOTENT_ROUTES) {
      expect(operation(key)?.["x-ore-idempotent"], key).toBe(true);
      expect(
        operation(key)?.parameters?.some(
          (parameter) =>
            parameter.name === "Idempotency-Key" && parameter.in === "header",
        ),
        key,
      ).toBe(true);
    }
    const codes = [...Object.keys(ERROR_KINDS), ...Object.keys(STABLE_CODES)];
    expect(doc.components.schemas.Error.properties.code.enum.sort()).toEqual(
      [...codes].sort(),
    );
    expect(Object.keys(doc["x-ore-error-codes"]).sort()).toEqual(
      [...codes].sort(),
    );
    expect(doc["x-ore-error-codes"]["idempotency_key_reused"]).toEqual({
      kind: "unprocessable",
      status: 422,
      description: expect.any(String),
    });
    for (const operations of Object.values(doc.paths))
      for (const op of Object.values(operations))
        expect(op.responses["default"]).toEqual({
          $ref: "#/components/responses/Error",
        });
  });
});
