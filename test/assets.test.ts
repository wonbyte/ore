// The web UI's files at versioned addresses: kept a year when the
// version is the one deployed, kept by no one otherwise, and pages that
// name them (with a preload of the bundle).

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assetPath,
  isVersionedAsset,
  serveVersionedAsset,
} from "../src/ui/assets";
import { call } from "./helpers/api";

const VERSION = "0123456789abcdef";

// The static assets, as the binding answers: the two files, by path.
const assets = {
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body: Record<string, string> = {
      "/ui/client.js": "console.log(1)",
      "/ui/style.css": "body{}",
      "/ui/chunks/Issues-AbC_12-x.js": "export const a = 1",
    };
    const text = body[url.pathname];
    return text === undefined
      ? new Response("Not found", { status: 404 })
      : new Response(init?.method === "HEAD" ? null : text, {
          headers: {
            "content-type": url.pathname.endsWith(".js")
              ? "text/javascript"
              : "text/css",
            "cache-control": "public, max-age=0, must-revalidate",
            etag: '"x"',
          },
        });
  },
} as unknown as Fetcher;

const get = (path: string, method = "GET") =>
  new Request(`https://ore.test${path}`, { method });

describe("versioned assets", () => {
  it("names the files by version, when there is one", () => {
    expect(assetPath("client.js", VERSION)).toBe(`/ui/v/${VERSION}/client.js`);
    expect(assetPath("style.css", null)).toBe("/ui/style.css");
    // The tests' Worker has no stamp: the plain files.
    expect(assetPath("client.js")).toBe("/ui/client.js");
    expect(isVersionedAsset(`/ui/v/${VERSION}/style.css`)).toBe(true);
    expect(isVersionedAsset(`/ui/v/${VERSION}/chunks/Issues-AbC_12-x.js`)).toBe(
      true,
    );
    expect(isVersionedAsset(`/ui/v/${VERSION}/chunks/foo.bar-x1.js`)).toBe(
      true,
    );
    for (const path of [
      "/ui/client.js",
      `/ui/v/${VERSION}/chunks/.hidden.js`,
      `/ui/v/${VERSION}/chunks/a..b.js`,
      `/ui/v/${VERSION}/chunks/../client.js`,
      `/ui/v/${VERSION}/chunks/a/b.js`,
      `/ui/v/${VERSION}/chunks/x.css`,
      `/ui/v/${VERSION}/logo.svg`,
      `/ui/v/XYZ/client.js`,
      `/ui/v/${VERSION}/../client.js`,
    ])
      expect(isVersionedAsset(path)).toBe(false);
  });

  it("keeps the deployed version a year, and no other", async () => {
    const path = `/ui/v/${VERSION}/client.js`;
    const current = await serveVersionedAsset(
      get(path),
      new URL(`https://ore.test${path}`),
      assets,
      VERSION,
    );
    expect(current.status).toBe(200);
    expect(current.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(current.headers.get("content-type")).toBe("text/javascript");
    expect(await current.text()).toBe("console.log(1)");
    // A page from another deploy names another version: not found, and
    // no file is read for it.
    let reads = 0;
    const counted = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        reads++;
        return assets.fetch(input as Request, init);
      },
    } as unknown as Fetcher;
    const stale = await serveVersionedAsset(
      get(path),
      new URL(`https://ore.test${path}`),
      counted,
      "ffffffffffffffff",
    );
    expect(stale.status).toBe(404);
    expect(stale.headers.get("cache-control")).toBe("no-store");
    expect(reads).toBe(0);
    const head = await serveVersionedAsset(
      get(path, "HEAD"),
      new URL(`https://ore.test${path}`),
      assets,
      VERSION,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await serveVersionedAsset(
      get(path, "POST"),
      new URL(`https://ore.test${path}`),
      assets,
      VERSION,
    );
    expect(post.status).toBe(404);
  });

  it("serves a chunk of the bundle beside it, kept a year", async () => {
    const path = `/ui/v/${VERSION}/chunks/Issues-AbC_12-x.js`;
    const chunk = await serveVersionedAsset(
      get(path),
      new URL(`https://ore.test${path}`),
      assets,
      VERSION,
    );
    expect(chunk.status).toBe(200);
    expect(chunk.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await chunk.text()).toBe("export const a = 1");
    // A chunk the build did not make: the static assets' own not found.
    const missing = `/ui/v/${VERSION}/chunks/Gone-x.js`;
    const gone = await serveVersionedAsset(
      get(missing),
      new URL(`https://ore.test${missing}`),
      assets,
      VERSION,
    );
    expect(gone.status).toBe(404);
  });

  it("is answered by the Worker, as any route is", async () => {
    expect(env.ASSETS).toBeDefined();
    // No version is deployed in tests, so every version is another one.
    const response = await call("GET", `/ui/v/${VERSION}/style.css`);
    expect(response.status).toBe(404);
    expect(response.headers.get("x-request-id")).not.toBeNull();
  });

  it("is named by every page, with the bundle preloaded", async () => {
    const page = await (await call("GET", "/explore")).text();
    expect(page).toContain('<link rel="stylesheet" href="/ui/style.css">');
    expect(page).toContain('<link rel="modulepreload" href="/ui/client.js">');
    expect(page).toContain('<script type="module" src="/ui/client.js">');
  });

  it("preloads the chunks of the page shown, from the build's list", async () => {
    // npm test builds the bundle first, which writes public/ui/pages.json.
    const page = await (await call("GET", "/explore")).text();
    const preloads = [
      ...page.matchAll(/<link rel="modulepreload" href="([^"]+)">/g),
    ].map((match) => match[1]);
    expect(preloads[0]).toBe("/ui/client.js");
    expect(
      preloads.some((href) =>
        /^\/ui\/chunks\/Explore-[\w-]+\.js$/.test(href ?? ""),
      ),
    ).toBe(true);
    // Only that page's: not another page's chunk.
    expect(preloads.some((href) => /\/chunks\/Issues-/.test(href ?? ""))).toBe(
      false,
    );
  });
});
