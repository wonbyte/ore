import type { Provenance } from "../catalog/agents";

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
  // Whose commits these are when not the pusher's: a merged pull
  // request's author (contribution graphs credit them).
  readonly credit?: string;
  // Pushed by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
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
    typeof event["requestId"] === "string" &&
    (event["credit"] === undefined || typeof event["credit"] === "string")
  );
}

// The branches commits were pushed to (created or moved, not deleted), by
// name: whoever pushed them put code in the open pull requests they head
// (Catalog.notePullPushers).
export function pushedBranches(
  commands: readonly { readonly ref: string; readonly kind: string }[],
): string[] {
  return commands
    .filter(
      (command) =>
        command.kind !== "delete" && command.ref.startsWith("refs/heads/"),
    )
    .map((command) => command.ref.slice("refs/heads/".length));
}

// The events for ref commands that took effect, as one push by `by`. The
// proxy and the refs API both build events this way, so a consumer cannot
// tell where a change came from beyond the request id.
export function pushEventsFor(
  commands: readonly {
    readonly ref: string;
    readonly oldOid: string;
    readonly newOid: string;
    readonly kind: PushEvent["kind"];
  }[],
  repo: {
    readonly owner: string;
    readonly name: string;
    readonly generation: string;
  },
  by: string,
  requestId: string,
  credit?: string,
  provenance?: Provenance,
): PushEvent[] {
  const at = new Date().toISOString();
  return commands.map((command) => ({
    type: "push",
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    by,
    at,
    ref: command.ref,
    before: command.oldOid,
    after: command.newOid,
    kind: command.kind,
    requestId,
    ...(credit === undefined || credit === by ? {} : { credit }),
    ...(provenance === undefined ? {} : { provenance }),
  }));
}
