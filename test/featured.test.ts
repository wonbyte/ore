// Featured repositories: what the front page offers visitors
// (FEATURED_REPOS, GET /api/featured).

import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { call, createRepo, createUser } from "./helpers/api";

const vars = env as unknown as { FEATURED_REPOS?: string };

async function featured(): Promise<string[]> {
  const response = await call("GET", "/api/featured");
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    repos: { owner: string; name: string }[];
  };
  return body.repos.map((repo) => `${repo.owner}/${repo.name}`);
}

describe("featured repositories", () => {
  afterEach(() => {
    delete vars.FEATURED_REPOS;
  });

  it("lists none while unset", async () => {
    delete vars.FEATURED_REPOS;
    expect(await featured()).toEqual([]);
  });

  it("lists the public ones named, in order, to anyone", async () => {
    const owner = await createUser();
    const first = await createRepo(owner, undefined, { visibility: "public" });
    const second = await createRepo(owner, undefined, {
      visibility: "public",
    });
    const hidden = await createRepo(owner);
    const login = owner.login;
    vars.FEATURED_REPOS = [
      `${login}/${second}`,
      `${login}/${hidden}`,
      `${login}/nothing-here`,
      "not-a-name",
      "a/b/c",
      `${login}/${first},${login}/${second}`,
    ].join(" ");
    // Private, missing, malformed and repeated names are skipped.
    expect(await featured()).toEqual([
      `${login}/${second}`,
      `${login}/${first}`,
    ]);
  });
});
