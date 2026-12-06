// Setting something to what it already is writes nothing. scripts/ore-on-ore.mjs
// sets every secret, the branch rules and the mirror on every deploy; before
// this, each run rewrote all of them (a secret re-sealed under a fresh IV is
// a different stored value every time).

import { describe, expect, it } from "vitest";
import { call, createRepo, createUser } from "./helpers/api";

const MIRROR = "https://github.com/example/mirror.git";

describe("unchanged writes", () => {
  it("keeps a secret as it is when set to the value it holds", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}/ci/secrets`;
    const set = (value: string) =>
      call("PUT", `${path}/DEPLOY_TOKEN`, {
        token: owner.token,
        body: { value },
      });
    const updatedAt = async () => {
      const { secrets } = (await (
        await call("GET", path, { token: owner.token })
      ).json()) as { secrets: { name: string; updatedAt: string }[] };
      return secrets.find((secret) => secret.name === "DEPLOY_TOKEN")
        ?.updatedAt;
    };

    expect((await set("one")).status).toBe(204);
    const first = await updatedAt();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await set("one")).status).toBe(204);
    expect(await updatedAt()).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await set("two")).status).toBe(204);
    expect(await updatedAt()).not.toBe(first);
  });

  it("keeps the mirror as it is when set to the same remote and secret", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const base = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${base}/ci/secrets/GITHUB_MIRROR_TOKEN`, {
      token: owner.token,
      body: { value: "ghp_token" },
    });
    const put = async () => {
      const response = await call("PUT", `${base}/mirror`, {
        token: owner.token,
        body: { url: MIRROR, tokenSecret: "GITHUB_MIRROR_TOKEN" },
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { updatedAt: string }).updatedAt;
    };
    const first = await put();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await put()).toBe(first);
  });

  it("answers the same branch rules sent again without changing them", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}/branch-rules`;
    const rules = { rules: [{ pattern: "main", requiredRole: "admin" }] };
    for (let round = 0; round < 2; round++) {
      const response = await call("PUT", path, {
        token: owner.token,
        body: rules,
      });
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    const stored = await (
      await call("GET", path, { token: owner.token })
    ).json();
    expect(stored).toMatchObject(rules);
  });
});
