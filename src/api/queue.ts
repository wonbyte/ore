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
  QueueBatchEntry,
  QueueBuild,
  RepoRecord,
} from "../catalog/model";
import { ciEnabled } from "../ci/client";
import { startRun, type RunOutcome } from "../ci/trigger";
import { HttpError, isHttpError } from "../errors";
import { mergeRequirements } from "../git/policy";
import { applyRefCommand, upstreamToken } from "../git/upstream";
import { json } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import {
  compare,
  finishMerge,
  landMerge,
  mergeDecision,
  openTips,
  type MergeOptions,
  planMerge,
  withArtifacts,
} from "./pulls";
import { applyAsPush, exactRefs, tipRuns } from "./refs";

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

// The test run of a commit the queue made. Without ore-ci there is
// nothing to run: the commit lands as made, once nothing else blocks it
// (a rule requiring ore/ci still blocks: src/api/blockers.ts).
function queueRun(
  context: ApiContext,
  repo: RepoRecord,
  branch: string,
  sha: string,
  by: string,
): Promise<RunOutcome> {
  if (!ciEnabled(context.env)) return Promise.resolve({ kind: "no_config" });
  return startRun(
    context.env,
    context.catalog,
    context.logger,
    repo,
    { sha, ref: `refs/heads/${branch}`, by, trigger: "queue" },
    false,
  );
}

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
// stays on); the next in line may go. "merged" names in `also` the pull
// requests of its batch that landed with it.
export type QueueStep =
  | { readonly outcome: "merged"; readonly also?: readonly number[] }
  | { readonly outcome: "waiting" | "left" }
  | {
      readonly outcome: "dropped";
      readonly status: number;
      readonly reason: string;
    };

const waiting: QueueStep = { outcome: "waiting" };

function dropped(reason: string, status = 422): QueueStep {
  return { outcome: "dropped", status, reason };
}

// The context of the writer who turned auto-merge on for `pull`, with
// their access as it stands; null once they may no longer merge it
// (gone, suspended, their token revoked or expired). A batch acts for
// each of its pull requests as its own writer.
export type Requester = (pull: PullRequestRecord) => Promise<ApiContext | null>;

// The pull requests a test holds, the first in line first; a test of one
// holds only it.
function entriesOf(
  build: QueueBuild,
  number: number,
): readonly QueueBatchEntry[] {
  return (
    build.batch ?? [{ number, head: build.head, commit: build.commit }]
  ).slice(0, build.size ?? build.batch?.length ?? 1);
}

// One step of the queue for a pull request with auto-merge on, as the
// writer who asked (context.principal). Only the head they agreed to is
// tested and landed: the tips are read here, once, and a head that moved
// since the caller looked ends it. `requester` gives the others' writers,
// for a batch; without it every test holds one pull request.
export async function queueStep(
  context: ApiContext,
  repo: RepoRecord,
  initial: PullRequestRecord,
  requester?: Requester,
): Promise<QueueStep> {
  let pull = initial;
  if (pull.autoMerge === undefined) return waiting;
  const { role } = await loadRepo(context, "write");
  const tips = await openTips(context, repo, pull);
  // Pushed to between the caller's look and this read: everything below
  // works from these tips.
  if (tips.head !== pull.autoMerge.head)
    return dropped("new commits were pushed to the head branch", 409);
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
    const held = entriesOf(build, pull.number);
    // A pull request of the batch that changed or left the line since:
    // the test is no test of the line as it is, and is made again below.
    if (await batchStands(context, repo, held.slice(1))) {
      if (build.ci) {
        const status = await runStatus(context, repo, pull.base, build.commit);
        if (
          status === "failed" ||
          status === "cancelled" ||
          status === "not_started"
        ) {
          if (held.length > 1)
            return bisect(context, repo, role, pull, build, held, requester);
          await releaseAll(context, repo, build.batch?.slice(1) ?? []);
          return dropped(
            status === "not_started"
              ? "the merge queue's CI run could not start"
              : `the merge queue's CI run ${status}`,
          );
        }
        if (status !== "passed") {
          if (Date.now() - Date.parse(build.at) > QUEUE_BUILD_TIMEOUT_MS) {
            await releaseAll(context, repo, build.batch?.slice(1) ?? []);
            return dropped("the merge queue's CI run never reported");
          }
          return waiting;
        }
      }
      const landed = await land(
        context,
        repo,
        role,
        pull,
        build,
        held,
        tips.head,
        requester,
      );
      if (landed !== "stale") return landed;
    }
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
      if (build !== undefined) {
        await release(
          context,
          repo,
          pull.number,
          build.batch?.[0]?.commit ?? build.commit,
        );
        await releaseAll(context, repo, build.batch?.slice(1) ?? []);
      }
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
  // A batch: the next in line, each merged on top of the one before, as
  // far as each may merge and merges cleanly.
  const batch: QueueBatchEntry[] = [
    { number: pull.number, head: tips.head, commit: plan.newOid },
  ];
  const limit =
    requester === undefined
      ? 1
      : mergeRequirements(
          await context.catalog.getBranchRules(repo),
          `refs/heads/${pull.base}`,
        ).queueBatch;
  for (const member of members.slice(1, limit)) {
    const made = await batchMember(
      context,
      repo,
      member,
      tips.base,
      batch[batch.length - 1]!.commit,
      requester!,
    );
    if (made === null) break;
    batch.push(made);
  }
  const tested = batch[batch.length - 1]!.commit;
  const run = await queueRun(context, repo, pull.base, tested, autoMerge.by);
  // Alone, a pipeline that cannot run takes it out at once; a batch
  // records the test as failed, to be halved on the next attempt.
  if (run.kind === "invalid" && batch.length === 1) {
    await release(context, repo, pull.number, plan.newOid);
    return dropped(
      `the merge queue's CI run could not start: ${run.record.error ?? "invalid pipeline"}`,
    );
  }
  // ore-ci unreachable: made again on the next attempt.
  if (run.kind === "failed") return retry();
  const next: QueueBuild = {
    commit: tested,
    base: tips.base,
    head: tips.head,
    at: new Date().toISOString(),
    // An invalid pipeline in a batch counts as its test failing: the
    // next attempt halves the batch.
    ci:
      run.kind === "started" ||
      run.kind === "existing" ||
      run.kind === "queued" ||
      run.kind === "invalid",
    ...(batch.length > 1 ? { batch, size: batch.length } : {}),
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
  // The hidden refs of pull requests an earlier batch held and this one
  // does not.
  if (recorded.autoMerge?.queue?.commit === next.commit)
    await releaseAll(
      context,
      repo,
      (build?.batch ?? []).filter(
        (entry) => !batch.some((made) => made.number === entry.number),
      ),
    );
  context.logger.info("pulls.queue.testing", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    commit: next.commit,
    ci: next.ci,
    ...(batch.length > 1 ? { batch: batch.map((entry) => entry.number) } : {}),
  });
  if (next.ci || recorded.autoMerge?.queue?.commit !== next.commit)
    return waiting;
  // Nothing to run: it lands as made.
  const landed = await land(
    context,
    repo,
    role,
    recorded,
    next,
    entriesOf(next, pull.number),
    tips.head,
    requester,
  );
  return landed === "stale" ? waiting : landed;
}

// The next pull request of a batch, merged on top of `onto` (the merge
// commit of the one before it) and held by its hidden ref, as its own
// writer: null when it may not merge into the branch as it is (`base`),
// is a fast-forward (which cannot go on top of another merge), adds
// nothing on top of the batch, or does not merge cleanly onto it. The
// batch then ends before it, so the line keeps its order.
async function batchMember(
  context: ApiContext,
  repo: RepoRecord,
  member: PullRequestRecord,
  base: string,
  onto: string,
  requester: Requester,
): Promise<QueueBatchEntry | null> {
  const autoMerge = member.autoMerge;
  if (autoMerge === undefined || autoMerge.method === "fast-forward")
    return null;
  try {
    const own = await requester(member);
    if (own === null) return null;
    const { role } = await loadRepo(own, "write");
    const tips = await openTips(own, repo, member);
    if (tips.base !== base || tips.head !== autoMerge.head) return null;
    const decided = await mergeDecision(own, repo, role, member, tips);
    if (decided.kind === "refused") return null;
    // Nothing to add on top of the batch: planning such a merge would
    // record it as merged into a branch it is not on.
    const added = await withArtifacts(own, repo, (artifacts) =>
      compare(artifacts, onto, tips.head),
    );
    if (added.mergeBase === null || added.ahead.length === 0) return null;
    const planned = await planMerge(
      own,
      repo,
      role,
      member,
      { base: onto, head: tips.head },
      { method: autoMerge.method, by: autoMerge.by },
      false,
    );
    if (planned.kind === "refused") return null;
    const { plan } = planned;
    if (!(await hold(context, repo, member.number, plan.newOid, plan.pack)))
      return null;
    return { number: member.number, head: tips.head, commit: plan.newOid };
  } catch (error) {
    if (!isHttpError(error)) throw error;
    context.logger.info("pulls.queue.batch_ended", {
      owner: repo.owner,
      repo: repo.name,
      number: member.number,
      reason: error.message,
    });
    return null;
  }
}

// Whether every pull request of a batch after the first is still open
// and in line with the head it was merged with.
async function batchStands(
  context: ApiContext,
  repo: RepoRecord,
  entries: readonly QueueBatchEntry[],
): Promise<boolean> {
  const pulls = await Promise.all(
    entries.map((entry) => context.catalog.getPull(repo, entry.number)),
  );
  return pulls.every(
    (member, index) =>
      member !== null &&
      member.state === "open" &&
      member.draft !== true &&
      member.autoMerge?.queuedAt !== undefined &&
      member.autoMerge.head === entries[index]!.head,
  );
}

// A failed test of a batch: the first half of what it held is tested
// next (its last merge commit is already made and held). A half that
// passes lands and the rest are tested again on the new tip; the first
// in line failing alone leaves the line.
async function bisect(
  context: ApiContext,
  repo: RepoRecord,
  role: Parameters<typeof landMerge>[2],
  pull: PullRequestRecord,
  build: QueueBuild,
  held: readonly QueueBatchEntry[],
  requester: Requester | undefined,
): Promise<QueueStep> {
  let size = held.length;
  while (size > 1) {
    size = Math.floor(size / 2);
    const target = held[size - 1]!;
    const run = await queueRun(
      context,
      repo,
      pull.base,
      target.commit,
      pull.autoMerge!.by,
    );
    // ore-ci unreachable: the next attempt halves it again.
    if (run.kind === "failed") return waiting;
    // A pipeline that cannot run on this half fails it too.
    if (run.kind === "invalid") continue;
    const next: QueueBuild = {
      ...build,
      commit: target.commit,
      size,
      at: new Date().toISOString(),
      ci:
        run.kind === "started" ||
        run.kind === "existing" ||
        run.kind === "queued",
    };
    const recorded = await context.catalog.updatePull(
      repo,
      pull.number,
      (current) =>
        current.state === "open" &&
        current.autoMerge?.queue?.commit === build.commit &&
        current.autoMerge.queue.size === build.size
          ? { ...current, autoMerge: { ...current.autoMerge, queue: next } }
          : current,
      { touch: false },
    );
    if (recorded.autoMerge?.queue?.commit !== next.commit) return waiting;
    context.logger.info("pulls.queue.bisecting", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      commit: next.commit,
      batch: held.slice(0, size).map((entry) => entry.number),
    });
    if (next.ci) return waiting;
    const landed = await land(
      context,
      repo,
      role,
      recorded,
      next,
      held.slice(0, size),
      build.head,
      requester,
    );
    return landed === "stale" ? waiting : landed;
  }
  await releaseAll(context, repo, build.batch?.slice(1) ?? []);
  return dropped("the merge queue's CI run failed");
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

// Moves the branch to the tested commit, each pull request it holds
// still blocked by nothing, and records them merged; a branch that moved
// since leaves it waiting, to be tested again. "stale": a pull request of
// the batch after the first may not merge any more, so the test is made
// again without it.
async function land(
  context: ApiContext,
  repo: RepoRecord,
  role: Parameters<typeof landMerge>[2],
  pull: PullRequestRecord,
  build: QueueBuild,
  held: readonly QueueBatchEntry[],
  head: string,
  requester: Requester | undefined,
): Promise<QueueStep | "stale"> {
  const autoMerge = pull.autoMerge!;
  const decided = await mergeDecision(context, repo, role, pull, {
    base: build.base,
    head,
  });
  if (decided.kind === "refused") {
    await leaveLine(context, repo, pull);
    await releaseAll(context, repo, build.batch?.slice(1) ?? []);
    return { outcome: "left" };
  }
  const leader = held[0]!;
  if (held.length === 1) {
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
          newOid: leader.commit,
          pack: undefined,
        },
        optionsOf(autoMerge, decided),
      );
    } catch (error) {
      if (isHttpError(error) && error.status === 409) return waiting;
      throw error;
    }
    await release(context, repo, pull.number, leader.commit);
    await releaseAll(context, repo, build.batch?.slice(1) ?? []);
    return { outcome: "merged" };
  }

  // Each of the others, as its own writer, may still merge into the
  // branch as it was tested.
  const others: {
    readonly pull: PullRequestRecord;
    readonly context: ApiContext;
    readonly role: Parameters<typeof landMerge>[2];
    readonly entry: QueueBatchEntry;
    readonly decided: Decided;
  }[] = [];
  for (const entry of held.slice(1)) {
    const member = await context.catalog.getPull(repo, entry.number);
    const own =
      member !== null &&
      member.state === "open" &&
      member.draft !== true &&
      member.autoMerge?.queuedAt !== undefined &&
      member.autoMerge.head === entry.head &&
      requester !== undefined
        ? await requester(member)
        : null;
    let allowed: Parameters<typeof landMerge>[2] | null = null;
    let decided: Decided | null = null;
    if (own !== null && member !== null) {
      try {
        const { role: theirs } = await loadRepo(own, "write");
        const verdict = await mergeDecision(own, repo, theirs, member, {
          base: build.base,
          head: entry.head,
        });
        if (verdict.kind === "ok") {
          allowed = theirs;
          decided = verdict;
        }
      } catch (error) {
        if (!isHttpError(error)) throw error;
      }
    }
    if (own === null || member === null || allowed === null || decided === null)
      return "stale";
    others.push({ pull: member, context: own, role: allowed, entry, decided });
  }
  // Turned into a draft, or closed, while it was tested.
  const fresh = await context.catalog.getPull(repo, pull.number);
  if (fresh === null || fresh.state !== "open" || fresh.draft === true)
    return waiting;
  const last = held[held.length - 1]!;
  try {
    // One move of the branch, past every merge commit of the batch: a
    // run for the branch starts for the tested commit alone.
    await applyAsPush(
      context,
      repo,
      role,
      autoMerge.by,
      {
        ref: `refs/heads/${pull.base}`,
        oldOid: build.base,
        newOid: last.commit,
        kind: "update",
      },
      undefined,
      pull.author,
      false,
    );
  } catch (error) {
    if (isHttpError(error) && error.status === 409) return waiting;
    throw error;
  }
  // The branch moved: each is recorded as merged, as its own writer. One
  // that fails to be recorded is still on the branch, and its next read
  // finds it merged.
  const records: {
    readonly context: ApiContext;
    readonly role: Parameters<typeof landMerge>[2];
    readonly pull: PullRequestRecord;
    readonly base: string;
    readonly entry: QueueBatchEntry;
    readonly decided: Decided;
  }[] = [
    { context, role, pull, base: build.base, entry: leader, decided },
    ...others.map((other, index) => ({
      ...other,
      base: held[index]!.commit,
    })),
  ];
  for (const record of records) {
    try {
      await finishMerge(
        record.context,
        repo,
        record.role,
        record.pull.autoMerge!.by,
        record.pull,
        {
          baseOid: record.base,
          headOid: record.entry.head,
          newOid: record.entry.commit,
          pack: undefined,
        },
        optionsOf(record.pull.autoMerge!, record.decided),
      );
    } catch (error) {
      context.logger.error("pulls.queue.record_failed", {
        owner: repo.owner,
        repo: repo.name,
        number: record.pull.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  context.logger.info("pulls.queue.landed", {
    owner: repo.owner,
    repo: repo.name,
    commit: last.commit,
    batch: held.map((entry) => entry.number),
  });
  await releaseAll(context, repo, build.batch ?? held);
  return { outcome: "merged", also: others.map((other) => other.pull.number) };
}

// The verdict mergeDecision gave as the queue landed a pull request.
type Decided = {
  readonly approvers: readonly string[];
  readonly byQueueRole: boolean;
};

// How the queue lands a pull request: as its writer asked, with who
// approved it recorded on the merge and its event.
function optionsOf(
  autoMerge: NonNullable<PullRequestRecord["autoMerge"]>,
  decided: Decided,
): MergeOptions {
  return {
    method: autoMerge.method,
    ...(autoMerge.deleteHeadBranch === true
      ? { deleteHeadBranch: true as const }
      : {}),
    queued: {
      approvedBy: decided.approvers,
      ...(decided.byQueueRole ? { byQueueRole: true as const } : {}),
    },
  };
}

// Deletes the hidden refs of batch entries (best effort, as release).
async function releaseAll(
  context: Pick<ApiContext, "env" | "logger" | "ctx">,
  repo: RepoRecord,
  entries: readonly QueueBatchEntry[],
): Promise<void> {
  await Promise.all(
    entries.map((entry) => release(context, repo, entry.number, entry.commit)),
  );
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
    await release(
      context,
      repo,
      pull.number,
      build.batch?.[0]?.commit ?? build.commit,
    );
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
    ...(underTest(members).has(pull.number) ? { testing: true as const } : {}),
  };
}

// The pull requests of a line the first in line's test holds: it alone,
// or the part of its batch being tested; none while it has no test.
function underTest(
  members: readonly PullRequestRecord[],
): Map<number, QueueBatchEntry> {
  const first = members[0];
  const build = first?.autoMerge?.queue;
  if (first === undefined || build === undefined) return new Map();
  return new Map(
    entriesOf(build, first.number).map((entry) => [entry.number, entry]),
  );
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
  const tested = underTest(members);
  return json({
    branch,
    enabled,
    entries: members.map((pull) => {
      const autoMerge = pull.autoMerge!;
      // `commit`: its own merge commit; `tested`: the commit CI tests,
      // the last of its batch (the same commit for a test of one).
      const entry = tested.get(pull.number);
      return {
        number: pull.number,
        title: pull.title,
        by: autoMerge.by,
        at: autoMerge.at,
        method: autoMerge.method,
        state: entry !== undefined ? "testing" : "waiting",
        ...(entry !== undefined
          ? {
              commit: entry.commit,
              tested: members[0]!.autoMerge!.queue!.commit,
            }
          : {}),
      };
    }),
  });
};
