// What stands between a pull request and its merge: the merge decision,
// computed live from the branch rules, the reviews, the threads and the
// head commit's CI run, never stored. The same function answers the pull
// request view (so an agent or a person sees exactly what to do next)
// and the merge handler (so a merge is refused for the same reasons).
//
// Reviews count as GitHub counts them: each reviewer's latest approval or
// request for changes stands, a dismissed review stands for nothing, a
// comment-only review changes no count, and under `dismissStale` an
// approval of a commit the head has moved past no longer counts (a
// request for changes still does, until its author reviews again).
// Humans' and agents' approvals are counted apart: a rule asking for two
// human approvals is not met by any number of agents. The caller marks
// approvals from reviewers who no longer have write access as dismissed.

import type {
  ReviewIndex,
  ReviewSummary,
  ThreadIndex,
  UserKind,
} from "../catalog/model";
import type { MergeRequirements } from "../git/policy";
import type { CheckState } from "./checks";

export type Blocker =
  | { readonly kind: "conflict"; readonly paths: readonly string[] }
  | {
      readonly kind: "approvals_missing";
      readonly humans: { readonly required: number; readonly have: number };
      readonly agents: { readonly required: number; readonly have: number };
    }
  | { readonly kind: "changes_requested"; readonly by: readonly string[] }
  | {
      readonly kind: "check_failed";
      readonly check: string;
      readonly conclusion: string;
    }
  | {
      readonly kind: "check_pending";
      readonly check: string;
      readonly status: string;
    }
  | { readonly kind: "check_missing"; readonly check: string }
  | { readonly kind: "threads_unresolved"; readonly count: number };

export type ReviewDecision =
  "approved" | "changes_requested" | "review_required" | "none";

export interface ReviewState {
  readonly approvals: { readonly humans: number; readonly agents: number };
  // Logins of reviewers whose latest standing review requests changes.
  readonly changesRequested: readonly string[];
  // Whether any approval counts as stale (shown, not a blocker in itself).
  readonly staleApprovals: number;
}

export function reviewState(
  reviews: ReviewIndex,
  head: string,
  dismissStale: boolean,
): ReviewState {
  // A dismissed review stays its author's latest verdict, standing for
  // nothing: dismissing a request for changes does not bring back an
  // approval its author gave before it.
  const latest = new Map<string, ReviewSummary>();
  for (const review of reviews) {
    if (review.verdict === "comment") continue;
    latest.set(review.author, review);
  }
  const approvals = { humans: 0, agents: 0 };
  const changesRequested: string[] = [];
  let staleApprovals = 0;
  for (const review of latest.values()) {
    if (review.dismissed === true) continue;
    if (review.verdict === "request_changes") {
      changesRequested.push(review.author);
      continue;
    }
    if (dismissStale && review.commit !== head) {
      staleApprovals++;
      continue;
    }
    const kind: UserKind = review.authorKind;
    approvals[kind === "agent" ? "agents" : "humans"]++;
  }
  return {
    approvals,
    changesRequested: changesRequested.sort(),
    staleApprovals,
  };
}

export interface BlockerInput {
  readonly requirements: MergeRequirements;
  readonly reviews: ReviewIndex;
  readonly threads: ThreadIndex;
  readonly head: string;
  // The checks on the head commit by id, ore/ci included when it ran.
  readonly checks: ReadonlyMap<string, CheckState>;
  readonly conflicts?: readonly string[];
}

// Conclusions that let a required check pass, as on GitHub.
const PASSING: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

export function blockers(input: BlockerInput): Blocker[] {
  const { requirements } = input;
  const found: Blocker[] = [];
  if (input.conflicts !== undefined && input.conflicts.length > 0)
    found.push({ kind: "conflict", paths: input.conflicts });
  const state = reviewState(
    input.reviews,
    input.head,
    requirements.dismissStale,
  );
  if (state.changesRequested.length > 0)
    found.push({ kind: "changes_requested", by: state.changesRequested });
  if (
    state.approvals.humans < requirements.humans ||
    state.approvals.agents < requirements.agents
  )
    found.push({
      kind: "approvals_missing",
      humans: { required: requirements.humans, have: state.approvals.humans },
      agents: { required: requirements.agents, have: state.approvals.agents },
    });
  for (const check of requirements.checks) {
    const state = input.checks.get(check);
    if (state === undefined) found.push({ kind: "check_missing", check });
    else if (state.status !== "completed")
      found.push({ kind: "check_pending", check, status: state.status });
    else if (!PASSING.has(state.conclusion ?? ""))
      found.push({
        kind: "check_failed",
        check,
        conclusion: state.conclusion ?? "unknown",
      });
  }
  if (requirements.resolvedThreads) {
    const count = input.threads.filter((thread) => !thread.resolved).length;
    if (count > 0) found.push({ kind: "threads_unresolved", count });
  }
  return found;
}

export function reviewDecision(
  state: ReviewState,
  requirements: MergeRequirements,
): ReviewDecision {
  if (state.changesRequested.length > 0) return "changes_requested";
  const have = state.approvals.humans + state.approvals.agents;
  if (
    state.approvals.humans < requirements.humans ||
    state.approvals.agents < requirements.agents
  )
    return "review_required";
  return have > 0 ? "approved" : "none";
}

export function describeBlocker(blocker: Blocker): string {
  switch (blocker.kind) {
    case "conflict":
      return `${blocker.paths.length} file(s) changed on both branches`;
    case "approvals_missing":
      return `approvals: ${blocker.humans.have}/${blocker.humans.required} human, ${blocker.agents.have}/${blocker.agents.required} agent`;
    case "changes_requested":
      return `changes requested by ${blocker.by.join(", ")}`;
    case "check_failed":
      return `check ${blocker.check} concluded ${blocker.conclusion}`;
    case "check_pending":
      return `check ${blocker.check} is ${blocker.status}`;
    case "check_missing":
      return `check ${blocker.check} has not reported`;
    case "threads_unresolved":
      return `${blocker.count} unresolved thread(s)`;
  }
}
