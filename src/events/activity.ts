// An agent's activity log (src/catalog/agents.ts): the event consumer
// (src/events/consumer.ts) writes an entry for each settled event that
// carries provenance, which only an agent's work does. Read by GET
// /api/users/:login/activity (src/api/agents.ts).

import type { RepoEvent } from "../artifacts/repo-object";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_ACTIVITY_REF,
  type AgentActivityEntry,
  type Provenance,
} from "../catalog/agents";
import { log } from "../log";

// The entry an agent's event makes in its log, or null for an event that
// is not an agent's work (no provenance).
export async function activityOf(
  event: RepoEvent,
): Promise<AgentActivityEntry | null> {
  const provenance = (event as { provenance?: Provenance }).provenance;
  if (provenance === undefined || event.type === "check") return null;
  const place =
    event.type === "push"
      ? {
          action: event.kind,
          ref: event.ref.slice(0, MAX_ACTIVITY_REF),
          ...(event.kind === "delete" ? {} : { sha: event.after }),
        }
      : { action: event.action, number: event.number };
  const identity = JSON.stringify([
    event.type,
    event.requestId,
    event.at,
    event.owner,
    event.repo,
    place,
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
  );
  const id = [...digest.slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return {
    id,
    at: event.at,
    type: event.type,
    owner: event.owner,
    name: event.repo,
    generation: event.generation,
    ...place,
    provenance,
  };
}

// Writes the activity of agents among `events` (the event consumer's
// settled events) into each agent's log. Never throws: the log is a
// record of the work, not a condition of it; a failure is logged.
export async function recordAgentActivity(
  catalog: Catalog,
  events: readonly RepoEvent[],
): Promise<void> {
  const byAgent = new Map<string, AgentActivityEntry[]>();
  for (const event of events) {
    const entry = await activityOf(event);
    if (entry === null) continue;
    byAgent.set(event.by, [...(byAgent.get(event.by) ?? []), entry]);
  }
  for (const [agent, entries] of byAgent) {
    try {
      await catalog.appendAgentActivity(agent, entries);
    } catch (error) {
      log("error", "agent.activity_failed", {
        agent,
        count: entries.length,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// The entry for a CI run an agent started outside a push (through the
// API: a start, a re-run, a bisect, a preview), which sends no event of
// its own. Never throws.
export async function recordAgentRun(
  catalog: Catalog,
  repo: {
    readonly owner: string;
    readonly name: string;
    readonly generation: string;
  },
  run: {
    readonly id: string | null;
    readonly at: string;
    readonly by: string;
    readonly ref: string;
    readonly sha: string;
    readonly queued?: string;
    readonly provenance?: Provenance;
  },
  requestId: string,
): Promise<void> {
  if (run.provenance === undefined) return;
  const identity = JSON.stringify(["ci_run", requestId, run.at, run.sha]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
  );
  const entry: AgentActivityEntry = {
    id: [...digest.slice(0, 8)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(""),
    at: run.at,
    type: "ci_run",
    action:
      run.id !== null
        ? "started"
        : run.queued !== undefined
          ? "queued"
          : "refused",
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    ref: run.ref.slice(0, MAX_ACTIVITY_REF),
    sha: run.sha,
    ...(run.id !== null ? { run: run.id } : {}),
    provenance: run.provenance,
  };
  try {
    await catalog.appendAgentActivity(run.by, [entry]);
  } catch (error) {
    log("error", "agent.activity_failed", {
      agent: run.by,
      count: 1,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
