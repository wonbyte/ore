// Issue events: opened, edited, closed, reopened, labeled (the labels
// changed), assigned (the assignees changed), milestoned (the milestone
// changed), commented, comment_edited (only when the edit adds
// mentions), locked, unlocked, pinned, unpinned and transferred (sent by
// both repositories). They travel
// through the repository's outbox with push, pull request and check
// events, so the event feed reads one ordered stream per repository.
// The consumer logs them and turns them into notifications.

import type { Provenance } from "../catalog/agents";

export type IssueAction =
  | "opened"
  | "edited"
  | "closed"
  | "reopened"
  | "labeled"
  | "assigned"
  | "milestoned"
  | "commented"
  | "comment_edited"
  | "locked"
  | "unlocked"
  | "pinned"
  | "unpinned"
  | "transferred";

export interface IssueEvent {
  readonly type: "issue";
  readonly action: IssueAction;
  readonly owner: string;
  readonly repo: string;
  readonly generation: string;
  readonly number: number;
  readonly by: string;
  readonly at: string;
  readonly requestId: string;
  // For "commented": the comment.
  readonly commentId?: string;
  // Logins the text this event wrote mentions (an edit: those it added).
  readonly mentions?: readonly string[];
  // For "closed" by a merged pull request: its number.
  readonly pull?: number;
  // The state after the change: for "labeled" the label names, for
  // "assigned" the assignees, for "milestoned" the milestone's title (null
  // when cleared); for "edited" a renamed title.
  readonly labels?: readonly string[];
  readonly assignees?: readonly string[];
  readonly milestone?: string | null;
  readonly title?: { readonly from: string; readonly to: string };
  // Done by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
}

export function isIssueEvent(value: unknown): value is IssueEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    event["type"] === "issue" &&
    typeof event["action"] === "string" &&
    typeof event["owner"] === "string" &&
    typeof event["repo"] === "string" &&
    typeof event["number"] === "number" &&
    typeof event["by"] === "string"
  );
}
