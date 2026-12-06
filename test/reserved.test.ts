// The operator's audit of reserved owner names: an account made before a
// name was reserved would have its pages hidden by the site's own route,
// so the deploy's smoke test asks which reserved names an owner holds.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { reservedOwners } from "../src/api/handlers";
import type { Catalog } from "../src/catalog/catalog";
import { RESERVED_OWNER_NAMES, type OwnerRecord } from "../src/catalog/model";
import { requestLogger } from "../src/log";
import { call } from "./helpers/api";

describe("GET /admin/reserved-owners", () => {
  it("needs the operator token", async () => {
    expect((await call("GET", "/admin/reserved-owners")).status).toBe(401);
  });

  it("checks every reserved name and finds none taken", async () => {
    const response = await call("GET", "/admin/reserved-owners", {
      admin: true,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      checked: [...RESERVED_OWNER_NAMES].sort(),
      taken: [],
    });
  });

  it("lists an owner that holds a reserved name", async () => {
    const owners: Record<string, OwnerRecord> = {
      work: { name: "work", kind: "user" },
      gists: { name: "gists", kind: "org" },
    };
    const catalog = {
      getOwner: async (name: string) => owners[name] ?? null,
    } as unknown as Catalog;
    const url = new URL("http://ore.test/admin/reserved-owners");
    const response = await reservedOwners({
      request: new Request(url, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
      env,
      ctx: {} as ExecutionContext,
      catalog,
      logger: requestLogger("test"),
      params: {},
      url,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { taken: OwnerRecord[] };
    expect(body.taken).toEqual([
      { name: "gists", kind: "org" },
      { name: "work", kind: "user" },
    ]);
  });
});
