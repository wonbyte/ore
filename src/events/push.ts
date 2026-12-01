// Push events: one per ref the upstream accepted. The proxy publishes them
// to the PUSH_EVENTS queue after the status report confirms the update;
// the consumer in this Worker records them in the catalog, and CI will
// consume the same queue later. A message is small and self-describing so
// that a consumer never needs the request that produced it.

export interface PushEvent {
  readonly type: "push";
  readonly owner: string;
  readonly repo: string;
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
