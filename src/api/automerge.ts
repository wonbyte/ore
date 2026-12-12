// Auto-merge: a writer asks for a pull request to merge on its own once
// nothing blocks it (reviews, checks, threads, code owners, conflicts, a
// draft). The merge is ore's own merge route, run as the writer who asked,
// so it is refused for exactly the reasons a merge by hand would be.
//
// Attempts happen when auto-merge is turned on, after the pull request's
// events (a review, a resolved thread, ready for review, an edit), and on
// a sweep every minute (the scheduled handler), which is what notices a
// CI run or a posted check finishing. Auto-merge ends when the pull
// request closes or merges, when its base changes or new commits reach
// its head (whoever pushed them: the writer meant the commits they saw),
// when it is turned off, when the writer who asked can no longer write
// (or revoked all their tokens since), and when a merge fails for a
// reason waiting will not fix.
//
// On a branch with a merge queue, an attempt is a step of the queue
// (src/api/queue.ts) instead of a merge: the pull request lands once its
// test on top of the branch passes.

import { grantLives, OAUTH_PAT_PREFIX } from "../auth/oauth";
import { sessionStanding, tokenLives, type Principal } from "../auth/principal";
import { lineageOf } from "../auth/pat";
import type { Catalog } from "../catalog/catalog";
import type {
  AutoMerge,
  AutoMergeEntry,
  MergeMethod,
  PatRecord,
  PullRequestRecord,
  RepoRecord,
  UserRecord,
} from "../catalog/model";
import { HttpError, isHttpError } from "../errors";
import type { OreEvent } from "../events/hooks";
import { json, readJson } from "../http";
import type { RequestLogger } from "../log";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { isValidOid } from "../git/refs";
import { emit, listed, loadPull, login, mergePull, pullTips } from "./pulls";
import { queues, queueMembers, queueStep, release } from "./queue";

const METHODS: ReadonlySet<string> = new Set([
  "merge",
  "squash",
  "fast-forward",
]);

// The id of a session's stand-in token (standInPat, src/auth/principal.ts).
const SESSION_PREFIX = "session-";

// The pull request events after which an attempt may succeed.
const RETRY_ACTIONS: ReadonlySet<string> = new Set([
  "reviewed",
  "review_dismissed",
  "thread_resolved",
  "ready_for_review",
  "edited",
]);

// Attempts per sweep, so one sweep stays within a scheduled run's time.
export const SWEEP_BATCH = 25;

function entryOf(repo: RepoRecord, number: number): AutoMergeEntry {
  return {
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    number,
  };
}

// PUT /api/repos/:owner/:name/pulls/:number/auto-merge
// { method?, deleteHeadBranch? }: turn auto-merge on (writers), then try
// at once; the answer says whether it merged.
export const enableAutoMerge: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const body = await readJson<Record<string, unknown>>(context.request);
  const method = body["method"] ?? "merge";
  if (typeof method !== "string" || !METHODS.has(method))
    throw new HttpError(
      "unprocessable",
      "method must be merge, squash or fast-forward",
    );
  const deleteHead = body["deleteHeadBranch"];
  if (deleteHead !== undefined && typeof deleteHead !== "boolean")
    throw new HttpError("unprocessable", "deleteHeadBranch must be a boolean");
  const expected = body["sha"];
  if (
    expected !== undefined &&
    (typeof expected !== "string" || !isValidOid(expected))
  )
    throw new HttpError("unprocessable", "sha must be a commit id");
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
  const tips = await pullTips(context, repo, pull);
  if (tips.base === null || tips.head === null)
    throw new HttpError(
      "unprocessable",
      `branch ${tips.base === null ? pull.base : pull.head} no longer exists`,
    );
  // What the writer looked at: a head that moved since is not agreed to.
  if (expected !== undefined && expected !== tips.head)
    throw new HttpError(
      "conflict",
      `the head branch is at ${tips.head}, not ${expected}`,
    );
  const by = login(principal);
  const autoMerge: AutoMerge = {
    by,
    at: new Date().toISOString(),
    method: method as MergeMethod,
    head: tips.head,
    ...(principal?.pat.scope === "admin" ? { scope: "admin" as const } : {}),
    ...(principal === null
      ? {}
      : {
          lineageAt: lineageOf(principal.pat),
          ...(principal.pat.id.startsWith(SESSION_PREFIX)
            ? {
                sessionId: principal.pat.id.slice(SESSION_PREFIX.length),
                ...(principal.pat.expiresAt === null
                  ? {}
                  : { expiresAt: principal.pat.expiresAt }),
              }
            : principal.pat.id.startsWith(OAUTH_PAT_PREFIX)
              ? // An app's OAuth access token: its grant, which lives
                // longer than the hour-long token (src/auth/oauth.ts).
                { grantId: principal.pat.id.slice(OAUTH_PAT_PREFIX.length) }
              : { patId: principal.pat.id }),
        }),
    ...(deleteHead === true ? { deleteHeadBranch: true as const } : {}),
  };
  // The list first: an entry without a waiting pull request is pruned by
  // the sweep, a waiting pull request the sweep never sees would not be.
  await context.catalog.indexAutoMerge(entryOf(repo, pull.number), true);
  const updated = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      if (current.state !== "open")
        throw new HttpError(
          "unprocessable",
          `the pull request is ${current.state}`,
        );
      // Asked again for the same head: its place in a queue's line stays,
      // and its test too while the method is the same.
      const earlier = current.autoMerge;
      if (earlier?.head !== autoMerge.head || earlier.queuedAt === undefined)
        return { ...current, autoMerge };
      return {
        ...current,
        autoMerge: {
          ...autoMerge,
          queuedAt: earlier.queuedAt,
          ...(earlier.queue !== undefined && earlier.method === autoMerge.method
            ? { queue: earlier.queue }
            : {}),
          ...(earlier.building !== undefined
            ? { building: earlier.building }
            : {}),
        },
      };
    },
  );
  if (pull.autoMerge === undefined)
    await emit(context, repo, updated, "auto_merge_enabled", by);
  context.logger.info("pulls.auto_merge.enabled", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    by,
  });
  let result: Attempt = { outcome: "waiting" };
  try {
    result = await attempt(
      context.env,
      context.catalog,
      context.logger,
      context.ctx,
      repo,
      updated,
    );
  } catch (error) {
    // Auto-merge is on; the sweep tries again.
    context.logger.error("pulls.auto_merge.failed", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // A first attempt refused for good ended auto-merge: say why.
  if (result.outcome === "stopped")
    throw new HttpError(
      result.status === 403
        ? "forbidden"
        : result.status === 404
          ? "not_found"
          : result.status === 409
            ? "conflict"
            : "unprocessable",
      `auto-merge was turned off: ${result.reason}`,
    );
  const current = (await context.catalog.getPull(repo, pull.number)) ?? updated;
  return json({ ...listed(current), merged: result.outcome === "merged" });
};

// DELETE /api/repos/:owner/:name/pulls/:number/auto-merge: turn it off
// (writers).
export const disableAutoMerge: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const by = login(principal);
  // Nothing to turn off: the record is left as it is.
  if (pull.autoMerge === undefined) {
    await context.catalog.indexAutoMerge(entryOf(repo, pull.number), false);
    return json(listed(pull));
  }
  const updated = await stop(context.catalog, repo, pull.number);
  if (updated !== null)
    await emit(context, repo, updated, "auto_merge_disabled", by);
  await leftQueue(context, repo, pull);
  return json(listed(updated ?? pull));
};

// After a pull request's auto-merge ended outside an attempt (turned off,
// the pull request closed or its base changed): its test's hidden ref
// goes, and the next in its queue goes ahead.
export async function leftQueue(
  context: ApiContext,
  repo: RepoRecord,
  before: PullRequestRecord,
): Promise<void> {
  const autoMerge = before.autoMerge;
  if (autoMerge?.queuedAt === undefined) return;
  if (autoMerge.queue !== undefined)
    await release(context, repo, before.number, autoMerge.queue.commit);
  await advance(
    context.env,
    context.catalog,
    context.logger,
    context.ctx,
    repo,
    before.base,
    0,
  );
}

// Drops a pull request's auto-merge and its entry; the record as it now
// stands, or null when it is gone.
async function stop(
  catalog: Catalog,
  repo: RepoRecord,
  number: number,
): Promise<PullRequestRecord | null> {
  let updated: PullRequestRecord | null = null;
  try {
    updated = await catalog.updatePull(repo, number, (current) => {
      const { autoMerge: _autoMerge, ...rest } = current;
      return rest;
    });
  } catch (error) {
    if (!isHttpError(error) || error.status !== 404) throw error;
  }
  await catalog.indexAutoMerge(entryOf(repo, number), false);
  return updated;
}

// A stand-in token for the writer who asked: write scope, issued when
// they asked, so a revoke-all since then ends it.
function standIn(user: UserRecord, autoMerge: AutoMerge): PatRecord {
  return {
    id: `auto-merge-${autoMerge.at}`,
    login: user.login,
    label: "auto-merge",
    scope: autoMerge.scope ?? "write",
    hash: "",
    createdAt: autoMerge.at,
    expiresAt: null,
    lineageAt: autoMerge.lineageAt ?? autoMerge.at,
  };
}

type Attempt =
  | { readonly outcome: "merged" | "waiting" }
  | {
      readonly outcome: "stopped";
      readonly status: number;
      readonly reason: string;
    };

// 409s that waiting can fix: a race with another write, or a pull request
// that changed while the merge was prepared. Blockers and conflicting
// files come as a body naming them.
const TRANSIENT = /retry|try again/;

// How many queued pull requests one attempt moves on to after its own
// lands or leaves (each one with nothing to test lands at once).
const ADVANCE_DEPTH = 3;

// The context of the writer who turned auto-merge on for `pull`, acting
// through a stand-in for the token that asked; the reason instead when
// that writer or token may no longer act.
export async function requesterContext(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<
  | { readonly context: ApiContext }
  | { readonly reason: string; readonly status: number }
> {
  const autoMerge = pull.autoMerge;
  if (autoMerge === undefined)
    return { reason: "the pull request no longer waits", status: 422 };
  const refusal = (reason: string, status = 422) => ({ reason, status });
  const user = await catalog.getUser(autoMerge.by);
  if (user === null) return refusal("the writer who asked is gone", 403);
  if (user.suspended !== undefined)
    return refusal("the writer who asked is suspended", 403);
  if (
    user.tokensValidFrom !== undefined &&
    Date.parse(autoMerge.lineageAt ?? autoMerge.at) <
      Date.parse(user.tokensValidFrom)
  )
    return refusal("the writer who asked revoked their tokens since", 403);
  // It lasts no longer than the token that asked for it.
  if (
    (autoMerge.patId !== undefined &&
      !(await tokenLives(catalog, autoMerge.patId, user, new Date()))) ||
    (autoMerge.expiresAt !== undefined &&
      Date.parse(autoMerge.expiresAt) <= Date.now())
  )
    return refusal("the token that asked for it was deleted or expired", 403);
  // An app connected over OAuth: while its grant acts.
  if (
    autoMerge.grantId !== undefined &&
    !(await grantLives(catalog, autoMerge.grantId, user.login, new Date()))
  )
    return refusal("the app that asked for it was disconnected", 403);
  // A passkey or GitHub session: while it still lets its user in, with
  // write scope (the token behind it lives).
  if (autoMerge.sessionId !== undefined) {
    const session = await catalog.getSession(autoMerge.sessionId);
    const standing =
      session === null ||
      session.login !== user.login ||
      Date.parse(session.expiresAt) <= Date.now()
        ? null
        : await sessionStanding(catalog, session, new Date());
    if (standing === null)
      return refusal("the session that asked for it ended", 403);
    if (standing.scope !== "write")
      return refusal("the session that asked for it can no longer write", 403);
  }
  const principal: Principal = { user, pat: standIn(user, autoMerge) };
  const url = new URL(
    `https://ore.internal/api/repos/${repo.owner}/${repo.name}/pulls/${pull.number}/merge`,
  );
  const context: ApiContext = {
    env,
    ctx,
    catalog,
    logger,
    url,
    principal,
    params: {
      owner: repo.owner,
      name: repo.name,
      number: String(pull.number),
    },
    request: new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: autoMerge.method,
        // Only the commits the writer saw: the merge route refuses a head
        // that moved.
        sha: autoMerge.head,
        ...(autoMerge.deleteHeadBranch === true
          ? { deleteHeadBranch: true }
          : {}),
      }),
    }),
  };
  return { context };
}

// One attempt to merge a pull request with auto-merge on, as the writer
// who asked. Blockers leave it waiting; a lost writer or a refusal that
// waiting will not fix ends it.
export async function attempt(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  depth = 0,
): Promise<Attempt> {
  const autoMerge = pull.autoMerge;
  if (pull.state !== "open" || autoMerge === undefined) {
    await catalog.indexAutoMerge(entryOf(repo, pull.number), false);
    return {
      outcome: "stopped",
      status: 422,
      reason: "the pull request no longer waits",
    };
  }
  const end = async (reason: string, status = 422): Promise<Attempt> => {
    logger.info("pulls.auto_merge.stopped", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      reason,
    });
    // As it stands now: this attempt may have put it in line, or made its
    // test, since `pull` was read.
    const latest =
      (await catalog.getPull(repo, pull.number))?.autoMerge ?? autoMerge;
    const updated = await stop(catalog, repo, pull.number);
    // Out of a queue's line: said as such, with the reason, and the next
    // in line goes ahead. Not when the branch has no queue any more.
    const inLine =
      latest.queuedAt !== undefined && (await queues(catalog, repo, pull.base));
    if (updated !== null)
      await emit(
        { env, logger },
        repo,
        updated,
        inLine ? "dequeued" : "auto_merge_disabled",
        "",
        inLine ? { reason } : {},
      );
    // Its test's hidden refs: its own and, for a batch, the others'.
    const build = latest.queue;
    if (build !== undefined)
      await Promise.all(
        (
          build.batch ?? [
            { number: pull.number, head: build.head, commit: build.commit },
          ]
        ).map((entry) =>
          release({ env, logger, ctx }, repo, entry.number, entry.commit),
        ),
      );
    if (inLine)
      await advance(env, catalog, logger, ctx, repo, pull.base, depth);
    return { outcome: "stopped", status, reason };
  };
  const asked = await requesterContext(env, catalog, logger, ctx, repo, pull);
  if ("reason" in asked) return end(asked.reason, asked.status);
  const { context } = asked;
  const tips = await pullTips(context, repo, pull);
  if (tips.head !== null && tips.head !== autoMerge.head)
    return end("new commits were pushed to the head branch", 409);
  if (await queues(catalog, repo, pull.base)) {
    let step: Awaited<ReturnType<typeof queueStep>>;
    try {
      // As the queue: a rule's queueRole counts for its writers.
      step = await queueStep(
        { ...context, queued: true },
        repo,
        pull,
        async (member) => {
          const theirs = await requesterContext(
            env,
            catalog,
            logger,
            ctx,
            repo,
            member,
          );
          return "context" in theirs
            ? { ...theirs.context, queued: true }
            : null;
        },
      );
    } catch (error) {
      if (!isHttpError(error)) throw error;
      // A race, a busy service: the next attempt. Lost access, a gone
      // branch, a fast-forward the branch moved past: out of the queue.
      if (
        (error.status === 409 && TRANSIENT.test(error.message)) ||
        error.status === 429 ||
        error.status >= 500
      )
        return { outcome: "waiting" };
      return end(error.message, error.status);
    }
    if (step.outcome === "waiting") return { outcome: "waiting" };
    if (step.outcome === "left") {
      await advance(env, catalog, logger, ctx, repo, pull.base, depth);
      return { outcome: "waiting" };
    }
    if (step.outcome === "dropped") return end(step.reason, step.status);
    // Its batch landed with it.
    const also = "also" in step ? (step.also ?? []) : [];
    for (const number of [pull.number, ...also]) {
      await catalog.indexAutoMerge(entryOf(repo, number), false);
      logger.info("pulls.auto_merge.merged", {
        owner: repo.owner,
        repo: repo.name,
        number,
        queue: true,
      });
    }
    await advance(env, catalog, logger, ctx, repo, pull.base, depth);
    return { outcome: "merged" };
  }
  let status: number;
  let reason = "";
  // An answered 409 names what blocks the merge or the files in conflict.
  let blocked = false;
  try {
    const response = await mergePull(context);
    status = response.status;
    if (status !== 200) {
      const answer = (await response.json()) as {
        reason?: string;
        blockers?: unknown;
        conflicts?: unknown;
      };
      reason = answer.reason ?? "refused";
      blocked = answer.blockers !== undefined || answer.conflicts !== undefined;
    }
  } catch (error) {
    if (!isHttpError(error)) throw error;
    status = error.status;
    reason = error.message;
  }
  if (status === 200) {
    await catalog.indexAutoMerge(entryOf(repo, pull.number), false);
    logger.info("pulls.auto_merge.merged", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      by: autoMerge.by,
    });
    return { outcome: "merged" };
  }
  // Blockers, conflicting files (someone may update the branch, as on
  // GitHub), a race or a busy service: try again later.
  if (
    (status === 409 && (blocked || TRANSIENT.test(reason))) ||
    status === 429 ||
    status >= 500
  )
    return { outcome: "waiting" };
  // Lost access (403/404), a head that moved, nothing left to merge, a
  // fast-forward the base has moved past: waiting will not help.
  return end(reason, status);
}

// After a queue's first in line landed or left: an attempt for the next,
// which starts its test (or lands it at once, when there is nothing to
// run). The sweep catches any this misses.
export async function advance(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  repo: RepoRecord,
  branch: string,
  depth: number,
): Promise<void> {
  if (depth >= ADVANCE_DEPTH) return;
  try {
    const [next] = await queueMembers(catalog, repo, branch);
    if (next !== undefined)
      await attempt(env, catalog, logger, ctx, repo, next, depth + 1);
  } catch (error) {
    logger.error("pulls.auto_merge.failed", {
      owner: repo.owner,
      repo: repo.name,
      branch,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// The scheduled sweep: an attempt for each waiting pull request, up to
// SWEEP_BATCH of them, oldest first; entries that no longer wait are
// dropped.
export async function sweepAutoMerges(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
): Promise<void> {
  const entries = await catalog.listAutoMerges();
  const tried = entries.slice(0, SWEEP_BATCH);
  for (const entry of tried) {
    try {
      const repo = await catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      const pull =
        repo === null || repo.generation !== entry.generation
          ? null
          : await catalog.getPull(repo, entry.number);
      if (repo === null || pull === null) {
        await catalog.indexAutoMerge(entry, false);
        continue;
      }
      await attempt(env, catalog, logger, ctx, repo, pull);
    } catch (error) {
      logger.error("pulls.auto_merge.failed", {
        owner: entry.owner,
        repo: entry.name,
        number: entry.number,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // Entries tried go to the back, so a long list is worked through.
  if (entries.length > SWEEP_BATCH) await catalog.rotateAutoMerges(tried);
}

// After the queue settles events: an attempt for each pull request whose
// event may have cleared a blocker.
export async function autoMergeAfterEvents(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  events: readonly OreEvent[],
): Promise<void> {
  const seen = new Set<string>();
  // A check that finished (ore/ci from ore-ci's callback, or a posted
  // one) may unblock any of the repository's waiting pull requests.
  const checked = new Set<string>();
  for (const event of events) {
    if (event.type === "check" && event.status === "completed") {
      const key = `${event.generation}@${event.sha}`;
      if (checked.has(key)) continue;
      checked.add(key);
      await retryRepo(env, catalog, logger, ctx, event, event.sha, seen);
      continue;
    }
    if (event.type !== "pull_request" || !RETRY_ACTIONS.has(event.action))
      continue;
    const key = `${event.generation}#${event.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const repo = await catalog.findRepo(
        event.owner,
        event.repo,
        event.generation,
      );
      if (repo === null || repo.generation !== event.generation) continue;
      const pull = await catalog.getPull(repo, event.number);
      if (pull?.autoMerge === undefined || pull.state !== "open") continue;
      await attempt(env, catalog, logger, ctx, repo, pull);
    } catch (error) {
      logger.error("pulls.auto_merge.failed", {
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// Every waiting pull request of one repository, up to SWEEP_BATCH.
async function retryRepo(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  ctx: ExecutionContext,
  event: { owner: string; repo: string; generation: string },
  sha: string,
  seen: Set<string>,
): Promise<void> {
  try {
    const repo = await catalog.findRepo(
      event.owner,
      event.repo,
      event.generation,
    );
    if (repo === null || repo.generation !== event.generation) return;
    const waiting = (await catalog.listAutoMerges())
      .filter((entry) => entry.generation === event.generation)
      .slice(0, SWEEP_BATCH);
    for (const entry of waiting) {
      const key = `${entry.generation}#${entry.number}`;
      if (seen.has(key)) continue;
      const pull = await catalog.getPull(repo, entry.number);
      if (pull?.autoMerge === undefined || pull.state !== "open") continue;
      // Only the pull requests whose head the check was on, or whose
      // merge queue test it was. Marked seen only then: another check in
      // the batch may be the one for it.
      if (pull.autoMerge.head !== sha && pull.autoMerge.queue?.commit !== sha)
        continue;
      seen.add(key);
      await attempt(env, catalog, logger, ctx, repo, pull);
    }
  } catch (error) {
    logger.error("pulls.auto_merge.failed", {
      owner: event.owner,
      repo: event.repo,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
