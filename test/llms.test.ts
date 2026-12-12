/// <reference types="vite/client" />
// GET /llms.txt: public, plain text, cacheable, and every link in it (and
// every route its notes name) exists.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DOCS_REPO } from "../src/api/llms";
import { buildRouter } from "../src/api/routes";
import { call } from "./helpers/api";

// The Markdown files of this checkout, by their path from its root.
const FILES = new Set(
  Object.keys(
    import.meta.glob(["../*.md", "../docs/*.md"], {
      query: "?raw",
      import: "default",
    }),
  ).map((path) => path.replace(/^\.\.\//, "")),
);

const router = buildRouter();

function routeExists(path: string): boolean {
  const match = router.match("GET", path.split("?")[0] as string);
  return match !== null && match !== "method_mismatch";
}

describe("llms.txt", () => {
  it("is served to anyone as cacheable plain text", async () => {
    const response = await call("GET", "/llms.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const text = await response.text();
    // The convention: an H1, then a one-line summary as a blockquote.
    const lines = text.split("\n");
    expect(lines[0]).toBe("# ore");
    expect(lines[2]).toMatch(/^> ore is a git forge/);
    expect(text).toMatch(/^## Docs$/m);
    expect(text).toMatch(/^## API$/m);
  });

  it("links only to files and routes that exist", async () => {
    const text = await (await call("GET", "/llms.txt")).text();
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map(
      (match) => match[1] as string,
    );
    expect(links.length).toBeGreaterThan(8);
    const docs = new Set<string>();
    for (const link of links) {
      if (link.startsWith(`${DOCS_REPO}/contents/`)) {
        const file = link.slice(`${DOCS_REPO}/contents/`.length);
        docs.add(file);
        expect(FILES, link).toContain(file);
        expect(routeExists(new URL(link).pathname), link).toBe(true);
      } else {
        expect(link.startsWith(`${env.PUBLIC_URL}/`), link).toBe(true);
        expect(routeExists(new URL(link).pathname), link).toBe(true);
      }
    }
    expect(docs).toContain("docs/api.md");
    expect(docs).toContain("README.md");
    // The routes the notes name, with their placeholders filled in.
    const named = [...text.matchAll(/`(GET|POST) (\/[^`\s]+)`/g)];
    expect(named.length).toBeGreaterThan(3);
    for (const [, method, path] of named) {
      const concrete = (path as string)
        .replace(/\{[a-z]+\}/g, "x")
        .split("?")[0] as string;
      const match = router.match(method as string, concrete);
      expect(match !== null && match !== "method_mismatch", path).toBe(true);
    }
  });

  it("is not an owner's page", async () => {
    const response = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "llms.txt" },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
