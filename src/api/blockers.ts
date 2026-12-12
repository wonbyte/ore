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
import type { Blocker } from "./blocker";

export { describeBlocker, type Blocker } from "./blocker";

export type ReviewDecision =
  "approved" | "changes_requested" | "review_required" | "none";

export interface ReviewState {
  readonly approvals: { readonly humans: number; readonly agents: number };
  // Logins of reviewers whose latest standing review requests changes.
  readonly changesRequested: readonly string[];
  // Whether any approval counts as stale (shown, not a blocker in itself).
  readonly staleApprovals: number;
  // Logins whose approval counts, sorted.
  readonly approvers: readonly string[];
}

export function reviewState(
  reviews: ReviewIndex,
  head: string,
  dismissStale: boolean,
  // Earlier heads whose approvals still count for `head`: those it only
  // merged the base into (PullRequestRecord.baseMerges).
  sameAs: ReadonlySet<string> = new Set(),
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
  const approvers: string[] = [];
  let staleApprovals = 0;
  for (const review of latest.values()) {
    if (review.dismissed === true) continue;
    if (review.verdict === "request_changes") {
      changesRequested.push(review.author);
      continue;
    }
    if (dismissStale && review.commit !== head && !sameAs.has(review.commit)) {
      staleApprovals++;
      continue;
    }
    const kind: UserKind = review.authorKind;
    approvals[kind === "agent" ? "agents" : "humans"]++;
    approvers.push(review.author);
  }
  return {
    approvals,
    changesRequested: changesRequested.sort(),
    staleApprovals,
    approvers: approvers.sort(),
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
  readonly draft?: boolean;
  // Under requirements.codeOwners: the owned files no owner has approved,
  // or why that could not be worked out.
  readonly codeOwners?:
    | {
        readonly unapproved: readonly {
          readonly path: string;
          readonly owners: readonly string[];
        }[];
      }
    | { readonly unchecked: string };
  // Earlier heads whose approvals count for `head` (see reviewState).
  readonly sameAs?: ReadonlySet<string>;
  // Under requirements.upToDate: how many base commits the head lacks.
  readonly behindBy?: number;
  // False on an install without ore-ci: a rule kept from when it was
  // there still requires ore/ci, and the blocker says how to lift it.
  readonly ciEnabled?: boolean;
}

// The files a code_owners_missing blocker names.
const MAX_BLOCKER_FILES = 20;

// Conclusions that let a required check pass, as on GitHub.
const PASSING: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

export function blockers(input: BlockerInput): Blocker[] {
  const { requirements } = input;
  const found: Blocker[] = [];
  if (input.draft === true) found.push({ kind: "draft" });
  if (input.conflicts !== undefined && input.conflicts.length > 0)
    found.push({ kind: "conflict", paths: input.conflicts });
  const state = reviewState(
    input.reviews,
    input.head,
    requirements.dismissStale,
    input.sameAs,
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
    if (state === undefined)
      found.push(
        check === "ore/ci" && input.ciEnabled === false
          ? {
              kind: "check_missing",
              check,
              reason:
                "CI is not set up on this install; an admin removes ore/ci from the branch rule",
            }
          : { kind: "check_missing", check },
      );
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
  if (requirements.codeOwners) {
    const owners = input.codeOwners;
    if (owners === undefined)
      found.push({
        kind: "code_owners_unchecked",
        reason: "the changed files are not known",
      });
    else if ("unchecked" in owners)
      found.push({ kind: "code_owners_unchecked", reason: owners.unchecked });
    else if (owners.unapproved.length > 0)
      found.push({
        kind: "code_owners_missing",
        files: owners.unapproved.slice(0, MAX_BLOCKER_FILES),
        count: owners.unapproved.length,
      });
  }
  if (requirements.upToDate && (input.behindBy ?? 0) > 0)
    found.push({ kind: "behind", by: input.behindBy ?? 0 });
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
