import { describe, expect, it } from "vitest";
import { blockers, reviewDecision, reviewState } from "../src/api/blockers";
import type { ReviewSummary } from "../src/catalog/model";
import { ciCheck } from "../src/api/checks";
import { mergeRequirements } from "../src/git/policy";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

function review(
  author: string,
  verdict: ReviewSummary["verdict"],
  extra: Partial<ReviewSummary> = {},
): ReviewSummary {
  return {
    id: `${author}-${verdict}`,
    author,
    authorKind: "human",
    verdict,
    commit: HEAD,
    at: "2026-12-03T00:00:00Z",
    ...extra,
  };
}

describe("merge requirements", () => {
  it("take the strictest of the matching rules", () => {
    const requirements = mergeRequirements(
      {
        rules: [
          { pattern: "*", requiredApprovals: { humans: 1 } },
          {
            pattern: "main",
            requireCiPass: true,
            requiredChecks: ["bot/lint"],
            requiredApprovals: { humans: 0, agents: 2 },
            requireResolvedThreads: true,
            dismissStaleApprovals: false,
          },
          { pattern: "release/*", requiredApprovals: { humans: 5 } },
        ],
      },
      "refs/heads/main",
    );
    expect(requirements).toEqual({
      humans: 1,
      agents: 2,
      checks: ["bot/lint", "ore/ci"],
      resolvedThreads: true,
      // The "*" rule leaves dismissStaleApprovals at its default.
      dismissStale: true,
      codeOwners: false,
      upToDate: false,
      queue: false,
      queueBatch: 1,
    });
  });

  it("keep stale approvals only when every matching rule says so", () => {
    expect(
      mergeRequirements(
        { rules: [{ pattern: "main", dismissStaleApprovals: false }] },
        "refs/heads/main",
      ).dismissStale,
    ).toBe(false);
    expect(mergeRequirements({ rules: [] }, "refs/heads/main")).toEqual({
      humans: 0,
      agents: 0,
      checks: [],
      resolvedThreads: false,
      dismissStale: true,
      codeOwners: false,
      upToDate: false,
      queue: false,
      queueBatch: 1,
    });
  });
});

describe("review state", () => {
  it("counts each reviewer's latest standing verdict", () => {
    const state = reviewState(
      [
        review("ann", "request_changes"),
        review("ann", "approve"),
        review("bob", "approve"),
        review("bob", "comment"),
        review("cat", "approve"),
        review("cat", "request_changes"),
        review("dan", "approve", { dismissed: true }),
        review("bot", "approve", { authorKind: "agent" }),
      ],
      HEAD,
      true,
    );
    expect(state).toEqual({
      approvals: { humans: 2, agents: 1 },
      changesRequested: ["cat"],
      staleApprovals: 0,
      approvers: ["ann", "bob", "bot"],
    });
  });

  it("drops approvals of an older commit when stale approvals are dismissed", () => {
    const reviews = [review("ann", "approve", { commit: OLD })];
    expect(reviewState(reviews, HEAD, true)).toMatchObject({
      approvals: { humans: 0, agents: 0 },
      staleApprovals: 1,
    });
    expect(reviewState(reviews, HEAD, false).approvals.humans).toBe(1);
  });

  it("does not bring back an approval when a later review is dismissed", () => {
    const state = reviewState(
      [
        review("ann", "approve"),
        review("ann", "request_changes", { dismissed: true }),
      ],
      HEAD,
      false,
    );
    expect(state).toEqual({
      approvals: { humans: 0, agents: 0 },
      changesRequested: [],
      staleApprovals: 0,
      approvers: [],
    });
  });

  it("keeps a request for changes on an older commit", () => {
    const state = reviewState(
      [review("ann", "request_changes", { commit: OLD })],
      HEAD,
      true,
    );
    expect(state.changesRequested).toEqual(["ann"]);
  });
});

describe("blockers", () => {
  const requirements = {
    humans: 1,
    agents: 1,
    checks: ["ore/ci", "bot/lint"],
    resolvedThreads: true,
    dismissStale: true,
    codeOwners: false,
    upToDate: false,
    queue: false,
    queueBatch: 1,
  };

  it("list everything missing", () => {
    expect(
      blockers({
        requirements,
        reviews: [review("ann", "request_changes")],
        threads: [
          { id: "t1", resolved: false },
          { id: "t2", resolved: true },
        ],
        head: HEAD,
        checks: new Map([
          ["ore/ci", { status: "completed", conclusion: "failure" }],
          ["bot/lint", { status: "in_progress" }],
        ]),
        conflicts: ["a.txt"],
      }),
    ).toEqual([
      { kind: "conflict", paths: ["a.txt"] },
      { kind: "changes_requested", by: ["ann"] },
      {
        kind: "approvals_missing",
        humans: { required: 1, have: 0 },
        agents: { required: 1, have: 0 },
      },
      { kind: "check_failed", check: "ore/ci", conclusion: "failure" },
      { kind: "check_pending", check: "bot/lint", status: "in_progress" },
      { kind: "threads_unresolved", count: 1 },
    ]);
  });

  it("are empty once every requirement is met", () => {
    const met = { ...requirements, checks: ["ore/ci"] };
    const reviews = [
      review("ann", "approve"),
      review("bot", "approve", { authorKind: "agent" }),
    ];
    expect(
      blockers({
        requirements: met,
        reviews,
        threads: [{ id: "t1", resolved: true }],
        head: HEAD,
        checks: new Map([
          ["ore/ci", { status: "completed", conclusion: "success" }],
        ]),
      }),
    ).toEqual([]);
    expect(reviewDecision(reviewState(reviews, HEAD, true), met)).toBe(
      "approved",
    );
  });

  it("do not let agents stand in for humans", () => {
    const reviews = [
      review("bot1", "approve", { authorKind: "agent" }),
      review("bot2", "approve", { authorKind: "agent" }),
    ];
    const found = blockers({
      requirements: { ...requirements, checks: [], resolvedThreads: false },
      reviews,
      threads: [],
      head: HEAD,
      checks: new Map(),
    });
    expect(found).toEqual([
      {
        kind: "approvals_missing",
        humans: { required: 1, have: 0 },
        agents: { required: 1, have: 2 },
      },
    ]);
    expect(reviewDecision(reviewState(reviews, HEAD, true), requirements)).toBe(
      "review_required",
    );
  });
});

describe("required checks", () => {
  const requirements = {
    humans: 0,
    agents: 0,
    checks: ["a/x", "b/y", "c/z", "d/w"],
    resolvedThreads: false,
    dismissStale: true,
    codeOwners: false,
    upToDate: false,
    queue: false,
    queueBatch: 1,
  };
  it("pass on success, neutral and skipped", () => {
    expect(
      blockers({
        requirements,
        reviews: [],
        threads: [],
        head: HEAD,
        checks: new Map([
          ["a/x", { status: "completed", conclusion: "success" }],
          ["b/y", { status: "completed", conclusion: "neutral" }],
          ["c/z", { status: "completed", conclusion: "skipped" }],
          ["d/w", { status: "completed", conclusion: "timed_out" }],
        ]),
      }),
    ).toEqual([
      { kind: "check_failed", check: "d/w", conclusion: "timed_out" },
    ]);
  });
});

describe("ore/ci as a check", () => {
  it("counts a run that cannot pass by waiting as failed", () => {
    expect(ciCheck(undefined)).toBeUndefined();
    expect(ciCheck("passed")).toEqual({
      status: "completed",
      conclusion: "success",
    });
    expect(ciCheck("running")).toEqual({ status: "in_progress" });
    expect(ciCheck("queued")).toEqual({ status: "queued" });
    for (const status of ["not_started", "unknown", "failed"])
      expect(ciCheck(status)).toEqual({
        status: "completed",
        conclusion: "failure",
      });
  });
});

describe("reviewState after a base merge", () => {
  it("counts approvals of a head the base was merged into", () => {
    const reviews = [
      {
        id: "r1",
        author: "ann",
        authorKind: "human",
        verdict: "approve",
        commit: "old",
        at: "2026-01-01T00:00:00Z",
      },
    ] as unknown as Parameters<typeof reviewState>[0];
    expect(reviewState(reviews, "new", true).staleApprovals).toBe(1);
    const state = reviewState(reviews, "new", true, new Set(["old"]));
    expect(state.approvals.humans).toBe(1);
    expect(state.approvers).toEqual(["ann"]);
  });
});
