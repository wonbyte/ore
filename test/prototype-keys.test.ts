import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  isValidLogin,
  ownEntries,
  type UserRecord,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { call, createRepo, createUser } from "./helpers/api";

// Logins are keys of plain JSON objects (collaborators, org members, team
// grants). A login that names an Object.prototype property must never
// read as a role.
describe("logins that name Object.prototype properties", () => {
  it("refuses them as logins", async () => {
    expect(isValidLogin("constructor")).toBe(false);
    expect(isValidLogin("greg")).toBe(true);
    const response = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "constructor" },
    });
    expect(response.status).toBe(422);
  });

  it("reads role maps without inherited properties", () => {
    const roles = ownEntries<string>({ greg: "write" });
    expect(roles["constructor"]).toBeUndefined();
    expect(roles["toString"]).toBeUndefined();
    expect(roles["greg"]).toBe("write");
    expect("constructor" in roles).toBe(false);
  });

  it("gives a stored 'constructor' user no role on a private repository", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "private" });
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const repo = await catalog.getRepo(owner.login, name);
    expect(repo).not.toBeNull();
    // A record as an older release could have stored it: the login check
    // did not refuse the name then.
    const intruder = {
      login: "constructor",
      siteAdmin: false,
    } as unknown as UserRecord;
    expect(await catalog.resolveRole(repo!, intruder)).toBe("none");
  });
});
