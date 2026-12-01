// The PUSH_EVENTS consumer: records each accepted push in the repository's
// recent-push list. Messages for one repository are grouped so a batch
// costs one catalog update per repository. A message that is not a push
// event (a future producer's mistake) is acknowledged and logged rather
// than retried forever.

import type { Catalog } from "../catalog/catalog";
import type { PushRecord } from "../catalog/model";
import { log } from "../log";
import { isPushEvent, type PushEvent } from "./push";

export async function consumePushEvents(
  batch: MessageBatch<unknown>,
  catalog: Catalog,
): Promise<void> {
  const byRepo = new Map<
    string,
    { messages: Message<unknown>[]; records: PushRecord[] }
  >();
  for (const message of batch.messages) {
    if (!isPushEvent(message.body)) {
      log("warn", "events.unknown_message", {
        queue: batch.queue,
        id: message.id,
      });
      message.ack();
      continue;
    }
    const event: PushEvent = message.body;
    const key = `${event.owner}/${event.repo}`;
    const group = byRepo.get(key) ?? { messages: [], records: [] };
    group.messages.push(message);
    group.records.push({
      at: event.at,
      by: event.by,
      ref: event.ref,
      before: event.before,
      after: event.after,
      kind: event.kind,
    });
    byRepo.set(key, group);
  }
  for (const [key, group] of byRepo) {
    const [owner, repo] = key.split("/") as [string, string];
    try {
      // Newest first inside the group, matching the stored order.
      await catalog.recordPushes(owner, repo, [...group.records].reverse());
      for (const message of group.messages) message.ack();
    } catch (error) {
      log("error", "events.record_failed", {
        owner,
        repo,
        message: error instanceof Error ? error.message : String(error),
      });
      for (const message of group.messages) message.retry();
    }
  }
}
