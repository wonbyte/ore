// The failure paths of the guarded push, with stubs: verification that
// throws or cannot read, and a revert that did not restore the ref.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  clientReportLines,
  sidebandMessages,
  verifyProtectedUpdates,
} from "../src/git/proxy";
import { concatBytes, encodePkt, FLUSH_PKT } from "../src/pktline";
import type { PushReport, PushRequest } from "../src/git/receive";
import { requestLogger } from "../src/log";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const logger = requestLogger("test");
const repo = { owner: "o", name: "r", artifactsName: "o--r" };
const checks = [
  {
    command: {
      ref: "refs/heads/main",
      oldOid: A,
      newOid: B,
      kind: "update" as const,
    },
    pattern: "main",
  },
  {
    command: {
      ref: "refs/heads/release/1",
      oldOid: A,
      newOid: C,
      kind: "update" as const,
    },
    pattern: "release/*",
  },
];

function artifactsWith(
  readCommit: (hash: string) => Promise<{ parents: string[] } | null>,
): Pick<Artifacts, "get"> {
  const handle = {
    readCommit,
    [Symbol.dispose]: () => undefined,
  } as unknown as ArtifactsRepo;
  return { get: async () => handle };
}

describe("verifyProtectedUpdates", () => {
  it("passes fast-forwards and flags rewrites, only for accepted refs", async () => {
    const graph: Record<string, string[]> = { [B]: [A], [C]: [] };
    const artifacts = artifactsWith(async (hash) =>
      hash in graph ? { parents: graph[hash] as string[] } : null,
    );
    const violations = await verifyProtectedUpdates(
      artifacts,
      repo,
      checks,
      new Set(["refs/heads/main", "refs/heads/release/1"]),
      logger,
    );
    expect([...violations.entries()]).toEqual([
      [
        "refs/heads/release/1",
        "force push to protected branch (release/*) refused",
      ],
    ]);
    expect(
      (
        await verifyProtectedUpdates(
          artifacts,
          repo,
          checks,
          new Set(["refs/heads/main"]),
          logger,
        )
      ).size,
    ).toBe(0);
  });

  it("fails closed when the storage throws, naming every pending ref", async () => {
    const artifacts = artifactsWith(async () => {
      throw new Error("INTERNAL_ERROR");
    });
    const violations = await verifyProtectedUpdates(
      artifacts,
      repo,
      checks,
      new Set(["refs/heads/main", "refs/heads/release/1"]),
      logger,
    );
    expect(violations.get("refs/heads/main")).toMatch(
      /could not be verified on protected branch \(main\); the update was reverted/,
    );
    expect(violations.get("refs/heads/release/1")).toMatch(/release\/\*/);
  });

  it("fails closed when get() itself throws", async () => {
    const artifacts: Pick<Artifacts, "get"> = {
      get: async () => {
        throw new Error("boom");
      },
    };
    expect(
      (
        await verifyProtectedUpdates(
          artifacts,
          repo,
          checks,
          new Set(["refs/heads/main"]),
          logger,
        )
      ).size,
    ).toBe(1);
  });

  it("distinguishes an unreadable commit from the commit limit", async () => {
    const unreadable = artifactsWith(async (hash) =>
      hash === B ? { parents: ["x".repeat(40)] } : null,
    );
    expect(
      (
        await verifyProtectedUpdates(
          unreadable,
          repo,
          [checks[0]!],
          new Set(["refs/heads/main"]),
          logger,
        )
      ).get("refs/heads/main"),
    ).toMatch(/could not be read/);
    // A long chain past the limit never reaches A.
    const deep = artifactsWith(async (hash) => ({
      parents: [
        hash === B
          ? "1".repeat(40)
          : (Number.parseInt(hash.slice(0, 8), 16) + 1)
              .toString(16)
              .padStart(8, "0") + hash.slice(8),
      ],
    }));
    expect(
      (
        await verifyProtectedUpdates(
          deep,
          repo,
          [checks[0]!],
          new Set(["refs/heads/main"]),
          logger,
        )
      ).get("refs/heads/main"),
    ).toMatch(/within 1000 commits/);
  });
});

describe("clientReportLines", () => {
  const push: PushRequest = {
    commands: checks.map((check) => check.command),
    capabilities: ["report-status"],
    pushOptions: [],
    shallow: [],
  };
  const parsed: PushReport = {
    unpackOk: true,
    unpackMessage: "ok",
    results: [
      { ref: "refs/heads/main", ok: true },
      { ref: "refs/heads/release/1", ok: true },
    ],
  };

  it("marks reverted refs refused and warns when a revert failed", () => {
    const violations = new Map([
      [
        "refs/heads/release/1",
        "force push to protected branch (release/*) refused",
      ],
    ]);
    const ok = clientReportLines(
      push,
      parsed,
      violations,
      new Map([["refs/heads/release/1", true]]),
    );
    expect(ok.lines).toEqual([
      "unpack ok",
      "ok refs/heads/main",
      "ng refs/heads/release/1 force push to protected branch (release/*) refused",
    ]);
    expect(ok.kept).toEqual(["refs/heads/main"]);
    const failed = clientReportLines(
      push,
      parsed,
      violations,
      new Map([["refs/heads/release/1", false]]),
    );
    expect(failed.lines[2]).toMatch(
      /WARNING: the ref could not be restored, contact an operator$/,
    );
    expect(failed.kept).toEqual(["refs/heads/main"]);
  });

  it("marks every ref of an atomic revert, and refs the storage gave no status", () => {
    const violations = new Map([
      ["refs/heads/main", "force push to protected branch (main) refused"],
    ]);
    const atomic = clientReportLines(
      push,
      parsed,
      violations,
      new Map([
        ["refs/heads/main", true],
        ["refs/heads/release/1", true],
      ]),
    );
    expect(atomic.lines[2]).toBe(
      "ng refs/heads/release/1 reverted with the other refs of this atomic push",
    );
    expect(atomic.kept).toEqual([]);
    const silent = clientReportLines(
      push,
      { ...parsed, results: [] },
      new Map(),
      new Map(),
    );
    expect(silent.lines.slice(1)).toEqual([
      "ng refs/heads/main no status from the repository storage; the update may have been applied",
      "ng refs/heads/release/1 no status from the repository storage; the update may have been applied",
    ]);
  });
});

describe("push lock renewal", () => {
  it("renews a held lock and refuses a stranger or an expired one", async () => {
    const stub = env.REPO_OBJECT.getByName(
      artifactsRepoName("lock", `renew${Date.now().toString(36)}`),
    );
    const token = (await stub.acquirePushLock(60_000)) as string;
    expect(await stub.renewPushLock("other", 60_000)).toBe(false);
    expect(await stub.renewPushLock(token, 60_000)).toBe(true);
    await stub.releasePushLock(token);
    expect(await stub.renewPushLock(token, 60_000)).toBe(false);
    const short = (await stub.acquirePushLock(1)) as string;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await stub.renewPushLock(short, 60_000)).toBe(false);
  });
});

describe("sidebandMessages", () => {
  const frame = (band: number, text: string) =>
    encodePkt(
      concatBytes([new Uint8Array([band]), new TextEncoder().encode(text)]),
    );
  it("keeps progress and turns errors into progress, dropping status", () => {
    const report = concatBytes([
      frame(2, "Resolving deltas\n"),
      frame(1, "000eunpack ok\n0000"),
      frame(3, "fatal: disk full\n"),
      FLUSH_PKT,
    ]);
    expect(sidebandMessages(report, "64k")).toEqual(
      concatBytes([
        frame(2, "Resolving deltas\n"),
        frame(2, "fatal: disk full\n"),
      ]),
    );
    expect(sidebandMessages(report, "none").byteLength).toBe(0);
    expect(sidebandMessages(null, "64k").byteLength).toBe(0);
  });
});
