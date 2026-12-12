// Each user's share of ore-ci's shared pool (MAX_ACTIVE_CI_RUNS_PER_OWNER
// runs in ore-ci at once, queued there or running). Every run ore starts,
// a pipeline's or a mirror's, asks admit first: with a place free it
// starts, holding the place until settle counts the run ore-ci created
// in its stead; with none, it waits in the user's CI queue
// (src/ci/queue.ts), which starts it when a place comes free. So no kind
// of run gets around the cap, and none is refused for it until the queue
// itself is full.
//
// Runs are charged to a user, not to the repository's owner: a user's own
// repositories and every organisation they created share one pool, so
// making organisations gains no places (chargedUser).

import type { Catalog } from "../catalog/catalog";
import { agentHeld, heldPlaces } from "../catalog/catalog";
import {
  CI_SLOT_PREFIX,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
  MAX_QUEUED_CI_RUNS_PER_USER,
  type CiPool,
  type CiQueuedEntry,
  type CiQueuedStart,
  type RepoRecord,
} from "../catalog/model";
import type { RequestLogger } from "../log";
import { quotaReason, type AgentQuota } from "../catalog/agents";
import { CiClient } from "./client";
import { MAX_STATUS_IDS } from "./contract";

// The user whose pool a run of `owner`'s repositories takes a place in.
// A user's own repositories are theirs; an agent's are its owner's, who
// answers for it. An organisation's are its creator's (OrgRecord
// .createdBy), whoever its admins are now: an organisation may have
// several admins, and charging it to its creator, for good, is the one
// rule that neither making organisations (each is charged to whoever made
// it) nor handing one over (it stays charged to its creator) can get
// around, and that no admin can use to charge another user (making them
// admin and leaving). A name no record explains is its own pool.
export async function chargedUser(
  catalog: Catalog,
  owner: string,
): Promise<string> {
  const record = await catalog.getOwner(owner);
  let login = owner;
  if (record?.kind === "org")
    login = (await catalog.getOrg(owner))?.createdBy ?? owner;
  else if (record?.kind === "user") login = record.user ?? owner;
  const user = await catalog.getUser(login);
  return user?.kind === "agent" && user.owner !== undefined
    ? user.owner
    : login;
}

// The runs a full pool holds that ore-ci says have finished (or no longer
// knows: one that died). Asked only once the pool is full, of the runs
// ore-ci created, not of starts under way. A failure to ask finds none:
// the run waits, and the next drain asks again.
export async function finishedRuns(
  env: Env,
  logger: RequestLogger,
  login: string,
  pool: CiPool,
  // Asked also when the pool is not full: an agent's own cap is reached.
  force = false,
): Promise<string[]> {
  if (!force && heldPlaces(pool) < MAX_ACTIVE_CI_RUNS_PER_OWNER) return [];
  const ids = pool.active
    .filter((entry) => !entry.id.startsWith(CI_SLOT_PREFIX))
    .slice(-MAX_STATUS_IDS)
    .map((entry) => entry.id);
  if (ids.length === 0) return [];
  try {
    const statuses = await new CiClient(env.CI).statuses(ids);
    return ids.filter((id) => {
      const status = statuses.get(id)?.status;
      return status !== "queued" && status !== "running";
    });
  } catch (error) {
    logger.error("ci.active_failed", {
      user: login,
      message: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

// A place in a user's pool held for one start: the slot admit took, or a
// queued run a drain claimed (its token is the queued run's id).
export interface Slot {
  readonly user: string;
  readonly token: string;
}

export type Admission =
  // Start it now, then settle the slot.
  | { readonly kind: "slot"; readonly slot: Slot }
  // Waiting in the queue as `id`; `fresh` when this start queued it (else
  // the same start was already queued). `user` drains it.
  | {
      readonly kind: "queued";
      readonly id: string;
      readonly user: string;
      readonly fresh: boolean;
    }
  // The queue is full: refused, for the run's record.
  | { readonly kind: "full"; readonly error: string }
  // The agent that starts it is at one of its quotas (ciRunsPerDay,
  // concurrentCiRuns): refused, for the run's record, or a 429.
  | {
      readonly kind: "quota";
      readonly error: string;
      readonly quota: AgentQuota;
      readonly retryAfterSeconds: number;
    }
  // The pool could not be read: the run starts uncounted, as it did
  // before there was a pool.
  | { readonly kind: "open" };

// A queued run's id, ore's own (CI_QUEUED_ID).
export function newQueuedId(): string {
  return `q-${crypto.randomUUID().replaceAll("-", "")}`;
}

// Who a start is an agent's act of: a run asked for by `by` (a push, a
// start through the API, a merge queue's or a preview's), or a re-run
// (`restartBy`). A scheduled run is no one's act now, and a mirror's is
// the push's that it copies.
function actorOf(start: CiQueuedStart, restartBy?: string): string | null {
  if (start.kind === "run")
    return start.request.trigger === "schedule" ? null : start.request.by;
  if (start.kind === "restart") return restartBy ?? null;
  return null;
}

// The agent quotas a start of `login`'s is held to, if it is an agent
// with any of them set.
async function agentLimits(
  catalog: Catalog,
  login: string | null,
): Promise<{
  readonly login: string;
  readonly perDay?: number;
  readonly concurrent?: number;
} | null> {
  if (login === null || login === "") return null;
  const user = await catalog.getUser(login);
  if (user?.kind !== "agent") return null;
  return {
    login,
    ...(user.quotas?.ciRunsPerDay !== undefined
      ? { perDay: user.quotas.ciRunsPerDay }
      : {}),
    ...(user.quotas?.concurrentCiRuns !== undefined
      ? { concurrent: user.quotas.concurrentCiRuns }
      : {}),
  };
}

// Asks for a place for a run of `repo`'s, which `start` would start
// again from the queue; `dedupe` makes two such starts one queued run.
// A queued run must be recorded, then readied (readyQueued), before a
// drain takes it. A start that is an agent's act (actorOf; `restartBy`
// names who re-runs) counts against the agent's ciRunsPerDay and
// concurrentCiRuns (src/catalog/agents.ts).
export async function admit(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  start: CiQueuedStart,
  dedupe?: string,
  restartBy?: string,
): Promise<Admission> {
  try {
    const user = await chargedUser(catalog, repo.owner);
    const now = Date.now();
    const agent = await agentLimits(catalog, actorOf(start, restartBy));
    if (agent?.perDay !== undefined) {
      const charged = await catalog.chargeAgentQuota(
        agent.login,
        "ciRunsPerDay",
        agent.perDay,
        now,
      );
      if (!charged.ok)
        return {
          kind: "quota",
          quota: "ciRunsPerDay",
          retryAfterSeconds: charged.retryAfterSeconds,
          error: quotaReason(
            "ciRunsPerDay",
            agent.perDay,
            charged.retryAfterSeconds,
          ),
        };
    }
    // Marked first, always: a mark is never removed while it is fresh
    // (src/ci/queue.ts, sweepCiQueues), so a run queued now keeps it,
    // whatever stops after (specs/ciqueue.spock).
    await catalog.markCiQueue(user, now);
    const pool = await catalog.getCiPool(user, now);
    const done = await finishedRuns(
      env,
      logger,
      user,
      pool,
      agent?.concurrent !== undefined &&
        agentHeld(pool, agent.login) >= agent.concurrent,
    );
    const id = newQueuedId();
    const entry: CiQueuedEntry = {
      id,
      at: now,
      owner: repo.owner,
      name: repo.name,
      generation: repo.generation,
      kind: start.kind,
      // Recorded in the run history before a drain may take it.
      pending: true,
      ...(dedupe !== undefined ? { dedupe } : {}),
      ...(agent !== null ? { agent: agent.login } : {}),
    };
    const admitted = await catalog.admitCiRun(
      user,
      now,
      done,
      id,
      entry,
      start,
      agent?.concurrent,
    );
    if (admitted.kind === "agent_full") {
      // Not started: the day's count gives the start back.
      if (agent?.perDay !== undefined)
        await catalog
          .refundAgentQuota(agent.login, "ciRunsPerDay", now)
          .catch(() => undefined);
      return {
        kind: "quota",
        quota: "concurrentCiRuns",
        retryAfterSeconds: 60,
        error: quotaReason("concurrentCiRuns", agent?.concurrent ?? 0),
      };
    }
    if (admitted.kind === "slot")
      return { kind: "slot", slot: { user, token: id } };
    if (admitted.kind === "full")
      return { kind: "full", error: queueFullError() };
    return { kind: "queued", id: admitted.id, user, fresh: admitted.id === id };
  } catch (error) {
    logger.error("ci.active_failed", {
      owner: repo.owner,
      message: error instanceof Error ? error.message : String(error),
    });
    return { kind: "open" };
  }
}

// Lets a drain take a run just queued, now that the run history shows it.
// A failure is logged: the claim waits for CI_START_CLAIM_MS instead.
export async function readyQueued(
  catalog: Catalog,
  logger: RequestLogger,
  user: string,
  id: string,
): Promise<void> {
  await catalog.readyCiQueued(user, Date.now(), id).catch((error: unknown) =>
    logger.error("ci.active_failed", {
      user,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

// Ends a start: the slot goes, and the run ore-ci created (`run`, absent
// when none was: ore-ci unreachable, the run existed already, or the
// start was refused) takes its place. Answers whether the place came
// free, so the caller drains the queue. A failure is logged: the slot
// runs out after CI_START_CLAIM_MS, and the run goes ahead uncounted.
export async function settle(
  catalog: Catalog,
  logger: RequestLogger,
  slot: Slot | null,
  run?: string,
): Promise<boolean> {
  if (slot === null) return false;
  try {
    await catalog.settleCiStart(slot.user, Date.now(), slot.token, run);
    return run === undefined;
  } catch (error) {
    logger.error("ci.active_failed", {
      user: slot.user,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// Puts a not-started record, saying why, in place of a queued run's.
export async function queuedNotStarted(
  catalog: Catalog,
  repo: RepoRecord,
  queued: string,
  error: string,
): Promise<void> {
  const record = (await catalog.listCiRuns(repo)).find(
    (entry) => entry.queued === queued && entry.id === null,
  );
  if (record === undefined) return;
  const { queued: _queued, ...rest } = record;
  await catalog.replaceQueuedCiRun(repo, queued, { ...rest, error });
}

// Why a run may not start or wait now, for its record. It names no user:
// an organisation's creator is not for every reader to see.
export function queueFullError(): string {
  return `${MAX_QUEUED_CI_RUNS_PER_USER} CI runs already wait for a place in CI, behind ${MAX_ACTIVE_CI_RUNS_PER_OWNER} in progress, charged to the same user as this one (the owner, or an organisation's creator): start it again once some finish`;
}
