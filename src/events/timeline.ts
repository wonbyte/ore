// Timelines: what happened to each issue and pull request besides its
// comments and reviews (closed, labeled, renamed, locked, merged...),
// written from the event queue's settled events. That step runs once per
// event and never retries, so an entry is written at most once; one lost
// to a failure is only logged.

import type { Catalog } from "../catalog/catalog";
import type { RepoRef, TimelineEntry } from "../catalog/model";
import { log } from "../log";
import type { OreEvent } from "./hooks";
import { isIssueEvent, type IssueEvent } from "./issue";
import { isPullRequestEvent, type PullRequestEvent } from "./pull";

const ISSUE_ACTIONS: ReadonlySet<string> = new Set([
  "closed",
  "reopened",
  "labeled",
  "assigned",
  "milestoned",
  "edited",
  "locked",
  "unlocked",
  "pinned",
  "unpinned",
  "transferred",
]);

const PULL_ACTIONS: ReadonlySet<string> = new Set([
  "closed",
  "reopened",
  "merged",
  "ready_for_review",
  "converted_to_draft",
  "review_dismissed",
  "auto_merge_enabled",
  "auto_merge_disabled",
  "dequeued",
  "review_requested",
  "edited",
  "locked",
  "unlocked",
]);

// The entry an event makes, or null for one a timeline leaves out (an
// edit only counts when it renamed the title).
export function timelineEntry(
  event: IssueEvent | PullRequestEvent,
): TimelineEntry | null {
  const actions = event.type === "issue" ? ISSUE_ACTIONS : PULL_ACTIONS;
  if (!actions.has(event.action)) return null;
  if (event.action === "edited" && event.title === undefined) return null;
  const issue = event.type === "issue" ? event : null;
  const pull = event.type === "pull_request" ? event : null;
  return {
    action: event.action,
    by: event.by,
    at: event.at,
    ...(event.title !== undefined ? { title: event.title } : {}),
    ...(issue?.labels !== undefined ? { labels: issue.labels } : {}),
    ...(issue?.assignees !== undefined ? { assignees: issue.assignees } : {}),
    ...(issue?.milestone !== undefined ? { milestone: issue.milestone } : {}),
    ...(issue?.pull !== undefined ? { pull: issue.pull } : {}),
    ...(pull?.reviewers !== undefined ? { reviewers: pull.reviewers } : {}),
    ...(pull?.teams !== undefined ? { teams: pull.teams } : {}),
    ...(pull?.reason !== undefined ? { reason: pull.reason } : {}),
  };
}

// Entries of what happened before an issue was transferred, recorded
// only after its copy took the timeline, go to the copy too (those it
// already has are skipped).
async function forwardToCopy(
  catalog: Catalog,
  repo: RepoRef,
  number: number,
  entries: readonly TimelineEntry[],
): Promise<void> {
  const issue = await catalog.getIssue(repo, number);
  const moved = issue?.transferred;
  if (moved === undefined) return;
  const early = entries.filter((entry) => entry.at < moved.at);
  if (early.length === 0) return;
  const target = await catalog.findRepo(
    moved.owner,
    moved.name,
    moved.generation,
  );
  if (target === null || target.generation !== moved.generation) return;
  const known = new Set(
    (await catalog.getTimeline(target, "issue", moved.number)).map((entry) =>
      JSON.stringify([entry.action, entry.by, entry.at]),
    ),
  );
  const missing = early.filter(
    (entry) => !known.has(JSON.stringify([entry.action, entry.by, entry.at])),
  );
  if (missing.length > 0)
    await catalog.appendTimeline(target, "issue", moved.number, missing);
}

export async function recordTimelines(
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  const groups = new Map<
    string,
    {
      readonly event: IssueEvent | PullRequestEvent;
      readonly entries: TimelineEntry[];
    }
  >();
  for (const event of events) {
    if (!isIssueEvent(event) && !isPullRequestEvent(event)) continue;
    const entry = timelineEntry(event);
    if (entry === null) continue;
    const key = JSON.stringify([
      event.owner,
      event.repo,
      event.generation,
      event.type,
      event.number,
    ]);
    const group = groups.get(key) ?? { event, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  for (const { event, entries } of groups.values()) {
    try {
      const repo = await catalog.findRepo(
        event.owner,
        event.repo,
        event.generation,
      );
      if (repo === null || repo.generation !== event.generation) continue;
      await catalog.appendTimeline(
        repo,
        event.type === "issue" ? "issue" : "pull",
        event.number,
        entries,
      );
      if (event.type === "issue")
        await forwardToCopy(catalog, repo, event.number, entries);
    } catch (error) {
      log("error", "timeline.write_failed", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
