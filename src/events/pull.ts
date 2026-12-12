// Pull request events: opened, edited, closed, reopened and merged, and
// the review activity on one (reviewed, review_dismissed, commented,
// comment_edited when an edit adds mentions,
// thread_resolved, thread_reopened) and auto-merge being turned on or off
// (auto_merge_enabled, auto_merge_disabled; `by` is empty when ore ended
// it), and a merge queue taking one out (dequeued, with the reason). They
// travel through the repository's Durable Object outbox to the same queue
// as push events, so later consumers (notifications, webhooks, the web
// UI's activity) read one ordered stream per repository. The consumer
// logs them and turns them into notifications. A merge also produces the push event of the
// base branch moving, as any other write to a branch does.

import type { ReviewVerdict } from "../catalog/model";
import type { Provenance } from "../catalog/agents";

export type PullRequestAction =
  | "opened"
  | "edited"
  | "closed"
  | "reopened"
  | "merged"
  | "ready_for_review"
  | "converted_to_draft"
  | "reviewed"
  | "review_dismissed"
  | "commented"
  | "comment_edited"
  | "thread_resolved"
  | "thread_reopened"
  | "auto_merge_enabled"
  | "auto_merge_disabled"
  | "dequeued"
  | "locked"
  | "unlocked"
  | "review_requested";

export interface PullRequestEvent {
  readonly type: "pull_request";
  readonly action: PullRequestAction;
  readonly owner: string;
  readonly repo: string;
  readonly generation: string;
  readonly number: number;
  readonly by: string;
  readonly at: string;
  readonly base: string;
  readonly head: string;
  // A pull request from a fork: the fork ("owner/name" when the event
  // happened); its head is read here from refs/pull/<number>/head.
  readonly headRepo?: string;
  // The pull request was a draft when the event happened.
  readonly draft?: true;
  readonly requestId: string;
  // For review activity: the review or thread concerned.
  readonly reviewId?: string;
  // For "reviewed": the review's verdict (approve, request_changes or
  // comment).
  readonly review?: ReviewVerdict;
  // Logins and teams ("org/team") the text this event wrote mentions (an
  // edit: those it added).
  readonly mentions?: readonly string[];
  readonly threadId?: string;
  // For "review_requested": the users newly asked to review.
  readonly reviewers?: readonly string[];
  // For "review_requested": the repository owner's teams (slugs) newly
  // asked to review.
  readonly teams?: readonly string[];
  // For "dequeued": why the merge queue took the pull request out (its
  // auto-merge ends with it).
  readonly reason?: string;
  // For "edited": a renamed title.
  readonly title?: { readonly from: string; readonly to: string };
  // For "merged" through the merge queue: `by` is the writer who queued
  // it; approvedBy the approvals that counted when it landed, and
  // byQueueRole whether only the rule's queueRole let that writer merge.
  readonly queued?: {
    readonly approvedBy: readonly string[];
    readonly byQueueRole?: true;
  };
  // Done by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
}

export function isPullRequestEvent(value: unknown): value is PullRequestEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    event["type"] === "pull_request" &&
    typeof event["action"] === "string" &&
    typeof event["owner"] === "string" &&
    typeof event["repo"] === "string" &&
    typeof event["generation"] === "string" &&
    typeof event["number"] === "number" &&
    typeof event["by"] === "string"
  );
}
