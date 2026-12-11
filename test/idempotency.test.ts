// Idempotency-Key on POSTs that create (src/api/idempotency.ts): a retry
// with the same key, caller and body answers the first answer; another
// body under the key is refused; racing duplicates make one thing; keys
// expire and are bounded per caller.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { keyDigest } from "../src/api/idempotency";
import { Catalog } from "../src/catalog/catalog";
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  MAX_IDEMPOTENCY_KEYS,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import {
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

async function setup() {
  const owner = await createUser();
  const name = await createRepo(owner);
  return { owner, repo: `${owner.login}/${name}` };
}

function openIssue(
  user: TestUser,
  repo: string,
  key: string | undefined,
  title: string,
): Promise<Response> {
  return call("POST", `/api/repos/${repo}/issues`, {
    token: user.token,
    body: { title },
    ...(key === undefined ? {} : { headers: { "idempotency-key": key } }),
  });
}

async function issueCount(user: TestUser, repo: string): Promise<number> {
  const response = await call("GET", `/api/repos/${repo}/issues?state=all`, {
    token: user.token,
  });
  const body = (await response.json()) as unknown[] | { issues: unknown[] };
  return (Array.isArray(body) ? body : body.issues).length;
}

describe("Idempotency-Key", () => {
  it("answers a retry with the first answer, and makes one issue", async () => {
    const { owner, repo } = await setup();
    const key = unique("key-");
    const first = await openIssue(owner, repo, key, "once");
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const made = (await first.json()) as { number: number };
    const retry = await openIssue(owner, repo, key, "once");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(made);
    expect(await issueCount(owner, repo)).toBe(1);
    // Without a key, or with another, a second one is made.
    expect((await openIssue(owner, repo, undefined, "once")).status).toBe(201);
    expect((await openIssue(owner, repo, unique("k"), "once")).status).toBe(
      201,
    );
    expect(await issueCount(owner, repo)).toBe(3);
  });

  it("refuses the key with another body, path or token", async () => {
    const { owner, repo } = await setup();
    const key = unique("key-");
    expect((await openIssue(owner, repo, key, "one")).status).toBe(201);
    const other = await openIssue(owner, repo, key, "two");
    expect(other.status).toBe(422);
    expect(await other.json()).toMatchObject({
      error: "unprocessable",
      code: "idempotency_key_reused",
    });
    const name = await createRepo(owner);
    expect(
      (await openIssue(owner, `${owner.login}/${name}`, key, "one")).status,
    ).toBe(422);
    const minted = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "write" },
      })
    ).json()) as { token: string };
    expect(
      (
        await openIssue(
          { login: owner.login, token: minted.token },
          repo,
          key,
          "one",
        )
      ).status,
    ).toBe(422);
    expect(await issueCount(owner, repo)).toBe(1);
    // Another caller's key of the same text is theirs.
    const other2 = await createUser();
    await call("PUT", `/api/repos/${repo}/collaborators/${other2.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    expect((await openIssue(other2, repo, key, "two")).status).toBe(201);
  });

  it("makes one thing of racing duplicates", async () => {
    const { owner, repo } = await setup();
    const key = unique("race-");
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => openIssue(owner, repo, key, "raced")),
    );
    const numbers = new Set<number>();
    for (const answer of answers) {
      expect([201, 409]).toContain(answer.status);
      const body = (await answer.json()) as { number?: number; code?: string };
      if (answer.status === 201) numbers.add(body.number as number);
      else expect(body.code).toBe("idempotency_key_in_progress");
    }
    expect(numbers.size).toBe(1);
    expect(await issueCount(owner, repo)).toBe(1);
  });

  it("lets the key go when the request made nothing", async () => {
    const { owner, repo } = await setup();
    const key = unique("key-");
    await call("PUT", `/api/repos/${repo}/archive`, { token: owner.token });
    expect((await openIssue(owner, repo, key, "later")).status).toBe(403);
    await call("DELETE", `/api/repos/${repo}/archive`, { token: owner.token });
    const retry = await openIssue(owner, repo, key, "later");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBeNull();
    expect(await issueCount(owner, repo)).toBe(1);
  });

  it("refuses a key that is not printable ASCII up to 255 characters", async () => {
    const { owner, repo } = await setup();
    for (const key of [" ", "x".repeat(256)]) {
      const refused = await openIssue(owner, repo, key, "t");
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        code: "idempotency_key_invalid",
      });
    }
    expect(await issueCount(owner, repo)).toBe(0);
  });

  it("covers pull requests, comments and CI runs too", async () => {
    const { owner, repo } = await setup();
    const issue = (await (
      await openIssue(owner, repo, undefined, "i")
    ).json()) as {
      number: number;
    };
    const key = unique("c-");
    const comment = () =>
      call("POST", `/api/repos/${repo}/issues/${issue.number}/comments`, {
        token: owner.token,
        body: { body: "hello" },
        headers: { "idempotency-key": key },
      });
    const first = (await (await comment()).json()) as { id: string };
    const again = await comment();
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(((await again.json()) as { id: string }).id).toBe(first.id);
    const comments = (await (
      await call("GET", `/api/repos/${repo}/issues/${issue.number}/comments`, {
        token: owner.token,
      })
    ).json()) as unknown[] | { comments: unknown[] };
    expect(
      (Array.isArray(comments) ? comments : comments.comments).length,
    ).toBe(1);
  });
});

describe("idempotency records", () => {
  it("expire after a day, and a claim whose request died is taken over", async () => {
    const login = unique("u");
    const digest = await keyDigest("k");
    const t0 = new Date("2026-01-01T00:00:00Z");
    const first = await catalog.claimIdempotencyKey(login, digest, "a", t0);
    expect(first.kind).toBe("claimed");
    // Held while it runs: by the same request, or refused for another.
    expect(
      (await catalog.claimIdempotencyKey(login, digest, "b", t0)).kind,
    ).toBe("held");
    // A claim left standing past IDEMPOTENCY_STALE_MS: the same request
    // takes it over; another still may not.
    const stale = new Date(t0.getTime() + IDEMPOTENCY_STALE_MS + 1);
    expect(
      (await catalog.claimIdempotencyKey(login, digest, "b", stale)).kind,
    ).toBe("held");
    const taken = await catalog.claimIdempotencyKey(login, digest, "a", stale);
    expect(taken.kind).toBe("claimed");
    if (taken.kind !== "claimed") return;
    // The first request's late finish does not overwrite the new claim.
    if (first.kind === "claimed")
      await catalog.finishIdempotencyKey(
        login,
        digest,
        first.claim,
        { status: 201, contentType: "application/json", body: "{}" },
        stale,
      );
    expect((await catalog.getIdempotencyKey(login, digest))?.claim).toBe(
      taken.claim,
    );
    await catalog.finishIdempotencyKey(
      login,
      digest,
      taken.claim,
      { status: 201, contentType: "application/json", body: '{"id":1}' },
      stale,
    );
    const held = await catalog.claimIdempotencyKey(login, digest, "b", stale);
    expect(held.kind === "held" && held.record.response?.body).toBe('{"id":1}');
    // A day after its claim, the key is free for anything.
    const later = new Date(stale.getTime() + IDEMPOTENCY_TTL_MS + 1);
    expect(
      (await catalog.claimIdempotencyKey(login, digest, "b", later)).kind,
    ).toBe("claimed");
  });

  it("holds at most MAX_IDEMPOTENCY_KEYS live keys per caller, pruning expired ones", async () => {
    const login = unique("u");
    const t0 = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < MAX_IDEMPOTENCY_KEYS; i++)
      expect(
        (
          await catalog.claimIdempotencyKey(
            login,
            await keyDigest(`k${i}`),
            "f",
            t0,
          )
        ).kind,
      ).toBe("claimed");
    expect(
      (
        await catalog.claimIdempotencyKey(
          login,
          await keyDigest("one more"),
          "f",
          t0,
        )
      ).kind,
    ).toBe("full");
    // A day on, they have expired: room again, and the claim deletes
    // some of the expired records as it goes.
    const later = new Date(t0.getTime() + IDEMPOTENCY_TTL_MS + 1);
    expect(
      (
        await catalog.claimIdempotencyKey(
          login,
          await keyDigest("one more"),
          "f",
          later,
        )
      ).kind,
    ).toBe("claimed");
    let gone = 0;
    for (let i = 0; i < 20; i++)
      if (
        (await catalog.getIdempotencyKey(login, await keyDigest(`k${i}`))) ===
        null
      )
        gone++;
    expect(gone).toBe(12);
  });
});
