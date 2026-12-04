// The PUSH_EVENTS consumer: records each accepted push in its repository's
// history and lastPushAt. Messages for one repository incarnation are
// grouped so a batch costs one catalog transaction per repository.
//
// - Issue and pull request events (src/events/issue.ts, pull.ts) are
//   logged and become notifications (src/events/notify.ts).
// - Any other message that is not a push event (a future producer's
//   mistake) is acknowledged and logged rather than retried forever.
// - Events for a repository that is gone, being deleted, or re-created
//   under the same name are stale: acknowledged and dropped, never written
//   into the new repository's history.
// - A catalog failure retries the group's messages; after max_retries the
//   queue moves them to the dead-letter queue.
// - Once a group is recorded, its events go to `afterRecorded` (CI starts
//   runs there). That step never retries a message: the pushes are already
//   in the history, and its own failures are logged and recorded.

import type { Catalog } from "../catalog/catalog";
import type { PushRecord } from "../catalog/model";
import { log } from "../log";
import { isCheckEvent } from "./check";
import { isIssueEvent } from "./issue";
import { isPullRequestEvent } from "./pull";
import { isPushEvent, type PushEvent } from "./push";
import { notifyThreads, type ThreadMessage } from "./notify";

interface Group {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly messages: Message<unknown>[];
  readonly records: PushRecord[];
  readonly events: PushEvent[];
}

export async function consumePushEvents(
  batch: MessageBatch<unknown>,
  catalog: Catalog,
  afterRecorded: (
    events: readonly PushEvent[],
  ) => Promise<void> = async () => {},
): Promise<void> {
  const groups = new Map<string, Group>();
  const threads: ThreadMessage[] = [];
  for (const message of batch.messages) {
    if (isPullRequestEvent(message.body)) {
      const event = message.body;
      log("info", "events.pull_request", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        action: event.action,
        by: event.by,
      });
      threads.push({ event, message });
      continue;
    }
    if (isIssueEvent(message.body)) {
      const event = message.body;
      log("info", "events.issue", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        action: event.action,
        by: event.by,
      });
      threads.push({ event, message });
      continue;
    }
    if (isCheckEvent(message.body)) {
      const event = message.body;
      log("info", "events.check", {
        owner: event.owner,
        repo: event.repo,
        sha: event.sha,
        check: event.check,
        status: event.status,
        conclusion: event.conclusion,
        by: event.by,
      });
      message.ack();
      continue;
    }
    if (!isPushEvent(message.body)) {
      log("warn", "events.unknown_message", {
        queue: batch.queue,
        id: message.id,
      });
      message.ack();
      continue;
    }
    const event: PushEvent = message.body;
    const key = JSON.stringify([event.owner, event.repo, event.generation]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        owner: event.owner,
        name: event.repo,
        generation: event.generation,
        messages: [],
        records: [],
        events: [],
      };
      groups.set(key, group);
    }
    group.messages.push(message);
    group.events.push(event);
    group.records.push({
      at: event.at,
      by: event.by,
      ref: event.ref,
      before: event.before,
      after: event.after,
      kind: event.kind,
    });
  }
  if (threads.length > 0) await notifyThreads(catalog, threads);
  for (const group of groups.values()) {
    try {
      // Newest first, matching the stored order.
      const records = [...group.records].sort((a, b) =>
        a.at < b.at ? 1 : a.at > b.at ? -1 : 0,
      );
      const outcome = await catalog.recordPushes(
        { owner: group.owner, name: group.name, generation: group.generation },
        records,
      );
      if (outcome === "stale") {
        log("info", "events.stale", {
          owner: group.owner,
          repo: group.name,
          generation: group.generation,
          count: records.length,
        });
      }
      for (const message of group.messages) message.ack();
      if (outcome === "recorded") await afterRecorded(group.events);
    } catch (error) {
      log("error", "events.record_failed", {
        owner: group.owner,
        repo: group.name,
        message: error instanceof Error ? error.message : String(error),
      });
      for (const message of group.messages) message.retry();
    }
  }
}
