// ore-ci's call back when a run ends: taken only for a run the
// repository recorded, under the name and Artifacts repository it ran for.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { reportRunFinished } from "../src/ci/callback";
import type { CiRunFinished } from "../src/ci/contract";
import { requestLogger } from "../src/log";
import { createRepo, createUser } from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const SHA = "c".repeat(40);
const ID = `ci-ore-${"d".repeat(48)}`;

describe("the CI callback", () => {
  it("takes a recorded run and refuses anything else", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = (await catalog.getRepo(owner.login, name))!;
    await catalog.recordCiRun(repo, {
      id: ID,
      at: new Date().toISOString(),
      by: owner.login,
      ref: "refs/heads/main",
      sha: SHA,
      trigger: "push",
    });
    const run = {
      id: ID,
      artifactsName: repo.artifactsName,
      owner: owner.login,
      name,
      sha: SHA,
      status: "passed",
    } satisfies CiRunFinished as CiRunFinished;
    const report = (value: CiRunFinished) =>
      reportRunFinished(env, catalog, requestLogger("test"), value);
    expect(await report(run)).toBe(true);
    expect(await report({ ...run, status: "failed" })).toBe(true);
    // Not this repository's run, or not this repository.
    expect(await report({ ...run, id: `ci-ore-${"e".repeat(48)}` })).toBe(
      false,
    );
    expect(await report({ ...run, sha: "f".repeat(40) })).toBe(false);
    expect(await report({ ...run, artifactsName: "other" })).toBe(false);
    expect(await report({ ...run, name: "missing" })).toBe(false);
    expect(
      await report({ ...run, status: "running" as CiRunFinished["status"] }),
    ).toBe(false);
  });

  it("refuses a push mirror's run, which has no ore/ci check", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = (await catalog.getRepo(owner.login, name))!;
    const mirror = `ci-ore-${"9".repeat(48)}`;
    await catalog.recordCiRun(repo, {
      id: mirror,
      at: new Date().toISOString(),
      by: owner.login,
      ref: "refs/heads/main",
      sha: SHA,
      trigger: "mirror",
    });
    expect(
      await reportRunFinished(env, catalog, requestLogger("test"), {
        id: mirror,
        artifactsName: repo.artifactsName,
        owner: owner.login,
        name,
        sha: SHA,
        status: "passed",
      }),
    ).toBe(false);
  });
});
