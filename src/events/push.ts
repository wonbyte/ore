// Push events: one per ref the upstream accepted. The proxy hands them to
// the repository's Durable Object outbox, which delivers them to the
// PUSH_EVENTS queue; the consumer in this Worker records them in the
// catalog, and CI will consume the same queue later. A message is small
// and self-describing so that a consumer never needs the request that
// produced it. Delivery is at least once: consumers must tolerate a
// duplicate.
//
// `generation` names the incarnation of the repository the push went to,
// so an event that arrives after the repository was deleted, or deleted
// and re-created under the same name, is recognised as stale.

export interface PushEvent {
  readonly type: "push";
  readonly owner: string;
  readonly repo: string;
  readonly generation: string;
  readonly by: string;
  readonly at: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly kind: "create" | "update" | "delete";
  readonly requestId: string;
}

export function isPushEvent(value: unknown): value is PushEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    event["type"] === "push" &&
    typeof event["owner"] === "string" &&
    typeof event["repo"] === "string" &&
    typeof event["generation"] === "string" &&
    typeof event["by"] === "string" &&
    typeof event["at"] === "string" &&
    typeof event["ref"] === "string" &&
    typeof event["before"] === "string" &&
    typeof event["after"] === "string" &&
    (event["kind"] === "create" ||
      event["kind"] === "update" ||
      event["kind"] === "delete") &&
    typeof event["requestId"] === "string"
  );
}
