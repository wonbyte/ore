// The merge queue: on a branch whose rule turns it on, pull requests with
// auto-merge on land one at a time, each tested on top of the branch as it
// is. A pull request joins the line once nothing blocks it (reviews,
// checks, threads, code owners) and leaves it, back to waiting, if
// something does again. For the first in line the queue:
//
//   1. makes the merge commit its method makes on the branch's tip and
//      keeps it on a hidden ref, refs/ore/queue/<number> (a write ore
//      makes itself: pushes to refs/ore are refused);
//   2. starts a CI run of that commit, for the branch, less the steps that
//      hold credentials (src/ci/config.ts, queueSteps): nothing a commit
//      not yet on the branch runs may deploy, publish or push;
//   3. once the run passes, moves the branch to exactly that commit,
//      provided the branch has not moved since. If it has, the commit is
//      made again on the new tip and tested again.
//
// A failed run, files changed on both branches and a fast-forward the
// branch has moved past take the pull request out of the queue, with the
// reason, and the next one starts. So do the reasons that end any
// auto-merge (new commits, lost access, closing). Each step is an attempt,
// so it happens when auto-merge is turned on, after the events that may
// unblock it (CI's report of the run among them) and on the sweep.

import type { Catalog } from "../catalog/catalog";
import type {
  PullRequestRecord,
  QueueBuild,
  RepoRecord,
} from "../catalog/model";
import { startRun } from "../ci/trigger";
import { HttpError, isHttpError } from "../errors";
import { mergeRequirements } from "../git/policy";
import { applyRefCommand, upstreamToken } from "../git/upstream";
import { json } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { landMerge, mergeDecision, openTips, planMerge } from "./pulls";
import { exactRefs, tipRuns } from "./refs";

// How long a test may go without CI reporting before the queue gives up
// on it: longer than any pipeline may run.
export const QUEUE_BUILD_TIMEOUT_MS = 6 * 60 * 60 * 1000;
// How long one attempt may take to make a test before another may.
const BUILD_LEASE_MS = 2 * 60 * 1000;
// Attempts in a row that fail to start a test (CI unreachable, the hidden
// ref refused) before the pull request leaves the line, so it cannot
// hold up everyone behind it.
export const QUEUE_RETRIES = 10;

const ZERO = "0".repeat(40);

export function queueRef(number: number): string {
  return `refs/ore/queue/${number}`;
}

// Whether pull requests into `branch` merge through a queue.
export async function queues(
  catalog: Catalog,
  repo: RepoRecord,
  branch: string,
): Promise<boolean> {
  const rules = await catalog.getBranchRules(repo);
  return mergeRequirements(rules, `refs/heads/${branch}`).queue;
}

// The queue of `branch`, in order: the open pull requests into it with
// auto-merge on that joined the line, first come first.
export async function queueMembers(
  catalog: Catalog,
  repo: RepoRecord,
  branch: string,
): Promise<PullRequestRecord[]> {
  const entries = (await catalog.listAutoMerges()).filter(
    (entry) => entry.generation === repo.generation,
  );
  const pulls = await Promise.all(
    [...new Set(entries.map((entry) => entry.number))].map((number) =>
      catalog.getPull(repo, number),
    ),
  );
  return pulls
    .filter(
      (pull): pull is PullRequestRecord =>
        pull !== null &&
        pull.state === "open" &&
        pull.autoMerge?.queuedAt !== undefined &&
        pull.base === branch,
    )
    .sort((a, b) => {
      const at = a.autoMerge!.queuedAt!;
      const other = b.autoMerge!.queuedAt!;
      return at === other ? a.number - b.number : at < other ? -1 : 1;
    });
}

// "left": something blocks it again and it left the line (its auto-merge
// stays on); the next in line may go.
export type QueueStep =
  | { readonly outcome: "merged" | "waiting" | "left" }
  | {
      readonly outcome: "dropped";
      readonly status: number;
      readonly reason: string;
    };

const waiting: QueueStep = { outcome: "waiting" };

function dropped(reason: string, status = 422): QueueStep {
  return { outcome: "dropped", status, reason };
}

// One step of the queue for a pull request with auto-merge on, as the
// writer who asked (context.principal). The caller has checked that the
// head is still the one agreed to.
export async function queueStep(
  context: ApiContext,
  repo: RepoRecord,
  initial: PullRequestRecord,
): Promise<QueueStep> {
  let pull = initial;
  if (pull.autoMerge === undefined) return waiting;
  const { role } = await loadRepo(context, "write");
  const tips = await openTips(context, repo, pull);
  // Not in line yet: it joins once nothing blocks it.
  if (pull.autoMerge.queuedAt === undefined) {
    const decided = await mergeDecision(context, repo, role, pull, tips);
    if (decided.kind === "refused") return waiting;
    const at = new Date().toISOString();
    pull = await context.catalog.updatePull(
      repo,
      pull.number,
      (current) =>
        current.state === "open" &&
        current.autoMerge !== undefined &&
        current.autoMerge.queuedAt === undefined
          ? { ...current, autoMerge: { ...current.autoMerge, queuedAt: at } }
          : current,
      { touch: false },
    );
    context.logger.info("pulls.queue.joined", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
    });
  }
  const autoMerge = pull.autoMerge;
  if (autoMerge === undefined) return waiting;
  const members = await queueMembers(context.catalog, repo, pull.base);
  if (members[0]?.number !== pull.number) return waiting;
  const build = autoMerge.queue;

  if (
    build !== undefined &&
    build.base === tips.base &&
    build.head === tips.head
  ) {
    if (build.ci) {
      const status = await runStatus(context, repo, pull.base, build.commit);
      if (status === "failed" || status === "cancelled")
        return dropped(`the merge queue's CI run ${status}`);
      if (status === "not_started")
        return dropped("the merge queue's CI run could not start");
      if (status !== "passed") {
        if (Date.now() - Date.parse(build.at) > QUEUE_BUILD_TIMEOUT_MS)
          return dropped("the merge queue's CI run never reported");
        return waiting;
      }
    }
    return land(context, repo, role, pull, build, tips.head);
  }

  // A test of the branch as it is, made now by one attempt at a time.
  const lease = new Date().toISOString();
  const leased = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      const held = current.autoMerge;
      if (
        current.state !== "open" ||
        held?.head !== autoMerge.head ||
        (held.building !== undefined &&
          Date.now() - Date.parse(held.building) < BUILD_LEASE_MS)
      )
        return current;
      return { ...current, autoMerge: { ...held, building: lease } };
    },
    { touch: false },
  );
  if (leased.autoMerge?.building !== lease) return waiting;
  // Not started this time: the lease goes, and too many in a row take it
  // out of the line.
  const retry = async (): Promise<QueueStep> => {
    const after = await context.catalog.updatePull(
      repo,
      pull.number,
      (current) => {
        if (current.autoMerge?.building !== lease) return current;
        const { building: _lease, ...rest } = current.autoMerge;
        return {
          ...current,
          autoMerge: { ...rest, queueRetries: (rest.queueRetries ?? 0) + 1 },
        };
      },
      { touch: false },
    );
    return (after.autoMerge?.queueRetries ?? 0) >= QUEUE_RETRIES
      ? dropped("the merge queue could not start a test of it", 503)
      : waiting;
  };

  let planned: Awaited<ReturnType<typeof planMerge>>;
  try {
    planned = await planMerge(context, repo, role, pull, tips, {
      method: autoMerge.method,
      by: autoMerge.by,
    });
  } catch (error) {
    // Its head reached the branch some other way: planning recorded it
    // as merged.
    const now = await context.catalog.getPull(repo, pull.number);
    if (now?.state === "merged") {
      if (build !== undefined)
        await release(context, repo, pull.number, build.commit);
      return { outcome: "merged" };
    }
    await retry().catch(() => undefined);
    throw error;
  }
  if (planned.kind === "refused") {
    const answer = (await planned.response.json()) as {
      reason?: string;
      conflicts?: unknown;
    };
    // Files changed on both branches block everyone behind it.
    if (answer.conflicts !== undefined)
      return dropped(answer.reason ?? "files changed on both branches", 409);
    // Blocked again: out of the line, to join it again later.
    await leaveLine(context, repo, pull);
    return { outcome: "left" };
  }
  const { plan } = planned;
  const held = await hold(context, repo, pull.number, plan.newOid, plan.pack);
  if (!held) return retry();
  const run = await startRun(
    context.env,
    context.catalog,
    context.logger,
    repo,
    {
      sha: plan.newOid,
      ref: `refs/heads/${pull.base}`,
      by: autoMerge.by,
      trigger: "queue",
    },
    false,
  );
  if (run.kind === "invalid") {
    await release(context, repo, pull.number, plan.newOid);
    return dropped(
      `the merge queue's CI run could not start: ${run.record.error ?? "invalid pipeline"}`,
    );
  }
  // ore-ci unreachable: made again on the next attempt.
  if (run.kind === "failed") return retry();
  const next: QueueBuild = {
    commit: plan.newOid,
    base: tips.base,
    head: tips.head,
    at: new Date().toISOString(),
    ci: run.kind === "started" || run.kind === "existing",
  };
  const recorded = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      if (current.state !== "open" || current.autoMerge?.building !== lease)
        return current;
      const {
        building: _lease,
        queueRetries: _retries,
        ...rest
      } = current.autoMerge;
      return { ...current, autoMerge: { ...rest, queue: next } };
    },
    { touch: false },
  );
  context.logger.info("pulls.queue.testing", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    commit: next.commit,
    ci: next.ci,
  });
  if (next.ci || recorded.autoMerge?.queue?.commit !== next.commit)
    return waiting;
  // Nothing to run: it lands as made.
  return land(context, repo, role, recorded, next, tips.head);
}

// The status of the queue's run for `commit`.
async function runStatus(
  context: ApiContext,
  repo: RepoRecord,
  branch: string,
  commit: string,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  return (await tipRuns(context, repo, [{ name: ref, oid: commit }])).get(ref)
    ?.status;
}

// Moves the branch to the tested commit, still blocked by nothing; a
// branch that moved since leaves it waiting, to be tested again.
async function land(
  context: ApiContext,
  repo: RepoRecord,
  role: Parameters<typeof landMerge>[2],
  pull: PullRequestRecord,
  build: QueueBuild,
  head: string,
): Promise<QueueStep> {
  const autoMerge = pull.autoMerge!;
  const decided = await mergeDecision(context, repo, role, pull, {
    base: build.base,
    head,
  });
  if (decided.kind === "refused") {
    await leaveLine(context, repo, pull);
    return { outcome: "left" };
  }
  try {
    await landMerge(
      context,
      repo,
      role,
      autoMerge.by,
      pull,
      {
        baseOid: build.base,
        headOid: head,
        newOid: build.commit,
        pack: undefined,
      },
      {
        method: autoMerge.method,
        ...(autoMerge.deleteHeadBranch === true
          ? { deleteHeadBranch: true as const }
          : {}),
      },
    );
  } catch (error) {
    if (isHttpError(error) && error.status === 409) return waiting;
    throw error;
  }
  await release(context, repo, pull.number, build.commit);
  return { outcome: "merged" };
}

// Takes a pull request that something blocks again out of the line (its
// test, if any, goes with it), so the next one goes ahead.
async function leaveLine(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<void> {
  const head = pull.autoMerge?.head;
  const build = pull.autoMerge?.queue;
  await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      if (current.autoMerge === undefined || current.autoMerge.head !== head)
        return current;
      const {
        queuedAt: _at,
        queue: _queue,
        building: _lease,
        queueRetries: _retries,
        ...autoMerge
      } = current.autoMerge;
      return { ...current, autoMerge };
    },
    { touch: false },
  );
  context.logger.info("pulls.queue.left", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
  });
  if (build !== undefined)
    await release(context, repo, pull.number, build.commit);
}

// Points the pull request's hidden ref at `commit`, with its objects;
// false when another attempt moved it meanwhile.
export async function hold(
  context: ApiContext,
  repo: RepoRecord,
  number: number,
  commit: string,
  pack: Uint8Array | undefined,
  ref = queueRef(number),
): Promise<boolean> {
  const current = (await exactRefs(context, repo, [ref])).get(ref)?.oid;
  if (current === commit) return true;
  const token = await upstreamToken(repo, "write", context);
  const result = await applyRefCommand(
    repo,
    token,
    {
      ref,
      oldOid: current ?? ZERO,
      newOid: commit,
      kind: current === undefined ? "create" : "update",
    },
    context,
    pack,
  );
  if (!result.ok)
    context.logger.info("pulls.queue.hold_refused", {
      owner: repo.owner,
      repo: repo.name,
      number,
      reason: result.reason,
    });
  return result.ok;
}

// Deletes the pull request's hidden ref (best effort: a ref left behind
// holds one commit, and the next test of that pull request reuses it).
export async function release(
  context: Pick<ApiContext, "env" | "logger" | "ctx">,
  repo: RepoRecord,
  number: number,
  commit: string,
  ref = queueRef(number),
): Promise<void> {
  try {
    const token = await upstreamToken(repo, "write", context);
    await applyRefCommand(
      repo,
      token,
      { ref, oldOid: commit, newOid: ZERO, kind: "delete" },
      context,
    );
  } catch (error) {
    context.logger.warn("pulls.queue.release_failed", {
      owner: repo.owner,
      repo: repo.name,
      number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// What a pull request's page shows of its base's queue: null when the
// base has none; else its place in line (1 is first) once it joined, and
// whether its test is running.
export async function queueView(
  catalog: Catalog,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<{ readonly position?: number; readonly testing?: true } | null> {
  if (!(await queues(catalog, repo, pull.base))) return null;
  if (pull.autoMerge?.queuedAt === undefined) return {};
  const members = await queueMembers(catalog, repo, pull.base);
  const index = members.findIndex((member) => member.number === pull.number);
  if (index < 0) return {};
  return {
    position: index + 1,
    ...(index === 0 && pull.autoMerge.queue !== undefined
      ? { testing: true as const }
      : {}),
  };
}

// GET /api/repos/:owner/:name/merge-queue?branch=<name>: the branch's
// queue in order (readers). `branch` defaults to the default branch.
export const getMergeQueue: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const branch = context.url.searchParams.get("branch") ?? repo.defaultBranch;
  if (branch.length === 0 || branch.length > 255)
    throw new HttpError("unprocessable", "branch must be a branch name");
  const [enabled, members] = await Promise.all([
    queues(context.catalog, repo, branch),
    queueMembers(context.catalog, repo, branch),
  ]);
  return json({
    branch,
    enabled,
    entries: members.map((pull, index) => {
      const autoMerge = pull.autoMerge!;
      const testing = index === 0 && autoMerge.queue !== undefined;
      return {
        number: pull.number,
        title: pull.title,
        by: autoMerge.by,
        at: autoMerge.at,
        method: autoMerge.method,
        state: testing ? "testing" : "waiting",
        ...(testing ? { commit: autoMerge.queue!.commit } : {}),
      };
    }),
  });
};
