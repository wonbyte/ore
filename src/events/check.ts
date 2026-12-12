// Check events: a check posted on a commit was created, or its status or
// conclusion changed. They travel through the repository's outbox with
// push and pull request events, so the event feed reads one ordered
// stream per repository, and webhooks deliver them. ore's own CI is the
// check "ore/ci": a run that starts is a "created" event (in_progress),
// one that finishes an "updated" event (completed, with its conclusion),
// both naming the run.

import type { CheckConclusion, CheckStatus } from "../catalog/model";

export interface CheckEvent {
  readonly type: "check";
  readonly action: "created" | "updated";
  readonly owner: string;
  readonly repo: string;
  readonly generation: string;
  readonly sha: string;
  readonly check: string;
  readonly status: CheckStatus;
  readonly conclusion?: CheckConclusion;
  // For "ore/ci": the CI run.
  readonly run?: string;
  readonly by: string;
  readonly at: string;
  readonly requestId: string;
}

export function isCheckEvent(value: unknown): value is CheckEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    event["type"] === "check" &&
    typeof event["owner"] === "string" &&
    typeof event["repo"] === "string" &&
    typeof event["sha"] === "string" &&
    typeof event["check"] === "string"
  );
}
