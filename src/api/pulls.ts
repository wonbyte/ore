// Pull requests: a request to bring a head branch's commits into a base
// branch of the same repository. The record (title, body, state, who and
// when) lives in the catalog; the branches' commits are read live from
// Artifacts, so a push to the head branch updates the pull request.
//
// A merge is a write to the base branch and goes through everything a
// push does: the branch rules, the push lock, the push event (which
// starts CI for the base branch). Three methods:
//
//   fast-forward  the base moves to the head commit; refused when the
//                 base has commits the head lacks.
//   merge         a merge commit with the base and the head as parents.
//   squash        one commit on top of the base with the head's changes.
//
// The merged tree comes from a file-level three-way merge (src/git/
// merge.ts): a file both sides changed differently is a conflict, reported
// with its path, and the user merges it locally. ore writes the new trees
// and commit itself and pushes them in a small packfile, so no container
// is involved.

import { ciEnabled } from "../ci/client";
import { verifyCommit, withVerifications } from "./signatures";
import { editMentions, mentionField, mentions } from "../mentions";
import type { Principal } from "../auth/principal";
import type { Catalog } from "../catalog/catalog";
import { artifactsErrorCode, httpErrorForArtifacts } from "../artifacts/errors";
import {
  MAX_BASE_MERGES,
  MAX_REVIEWERS,
  MAX_TEAM_REVIEWERS,
  TEAM_SLUG,
  MAX_PULL_BODY_BYTES,
  MAX_PULL_TITLE,
  type MergeMethod,
  type PullRequestRecord,
  type PullRequestState,
  type RepoRecord,
  type ReviewIndex,
  partyOf,
} from "../catalog/model";
import { errorFields, HttpError, isHttpError, unauthorized } from "../errors";
import {
  diffTrees,
  MAX_PATCH_FILE_BYTES,
  unifiedDiff,
  type FileChange,
} from "../git/diff";
import { compareCommits, type Comparison } from "../git/graph";
import { mergeTrees } from "../git/merge";
import {
  codeOwnerGaps,
  ownedChanges,
  ownersFileView,
  ownersOfFile,
  readCodeOwners,
} from "./codeowners";
import {
  commit as commitObject,
  packfile,
  type Identity,
} from "../git/objects";
import {
  mergeRequirements,
  refusedCommands,
  roleAtLeast,
  type MergeRequirements,
  type Role,
} from "../git/policy";
import { isValidBranchName, isValidOid } from "../git/refs";
import type { RefCommand } from "../git/receive";
import type { PullRequestAction, PullRequestEvent } from "../events/pull";
import { json, readJson } from "../http";
import { effectiveRole } from "../auth/principal";
import {
  copyBranch,
  dropRef,
  forkHead,
  headRefOf,
  headRepoOf,
  pullHeadRef,
} from "./forkhead";
import {
  callerOf,
  loadRepo,
  param,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { refuseIfLocked } from "./locks";
import {
  chargeQuota,
  knownProvenance,
  provenanceFor,
  withProvenance,
} from "./agents";
import {
  applyAsPush,
  commitOrNull,
  exactRefs,
  resolveRefName,
  tipRuns,
} from "./refs";
import { checkView, checksView, commitChecks, type CheckState } from "./checks";
import { closeLinkedIssues, resolveLogins } from "./issues";
import { queueView } from "./queue";
import { leftQueue } from "./automerge";
import { previewView, releasePreview } from "./preview";
import { retargetStacked, stackOf } from "./stack";
import {
  blockers,
  describeBlocker,
  reviewDecision,
  reviewState,
  type Blocker,
} from "./blockers";

type Commit = ArtifactsCommitMetadata;

// The most commits a pull request's commit list returns, and the most
// bytes of patches its file list carries in one answer.
export const MAX_PULL_COMMITS = 250;
export const MAX_PATCH_TOTAL_BYTES = 1024 * 1024;
// Files whose two sides are read at once, each side at most
// MAX_PATCH_FILE_BYTES: at most 2 MiB of file content in memory.
const PARALLEL_BLOB_READS = 2;

const STATES: ReadonlySet<PullRequestState> = new Set([
  "open",
  "closed",
  "merged",
]);

function numberParam(context: ApiContext): number {
  const raw = param(context, "number");
  const number = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(number))
    throw new HttpError("not_found", "pull request not found");
  return number;
}

export async function loadPull(
  context: ApiContext,
  repo: RepoRecord,
): Promise<PullRequestRecord> {
  const pull = await context.catalog.getPull(repo, numberParam(context));
  if (pull === null) throw new HttpError("not_found", "pull request not found");
  return pull;
}

export function login(principal: Principal | null): string {
  return principal?.user.login ?? "";
}

function parseTitle(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_PULL_TITLE ||
    /[\n\r]/.test(value)
  )
    throw new HttpError(
      "unprocessable",
      `title must be one line of 1 to ${MAX_PULL_TITLE} characters`,
    );
  return value.trim();
}

function parseBody(value: unknown): string {
  if (value === undefined) return "";
  if (
    typeof value !== "string" ||
    new TextEncoder().encode(value).byteLength > MAX_PULL_BODY_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `body must be text of at most ${MAX_PULL_BODY_BYTES} bytes`,
    );
  return value;
}

function parseBranch(value: unknown, field: string): string {
  if (typeof value !== "string" || !isValidBranchName(value))
    throw new HttpError("unprocessable", `${field} must be a branch name`);
  return value;
}

// ---- reading the branches ------------------------------------------------

interface Tips {
  readonly base: string | null;
  readonly head: string | null;
}

export async function branchTips(
  context: ApiContext,
  repo: RepoRecord,
  base: string,
  head: string,
): Promise<Tips> {
  const baseRef = `refs/heads/${base}`;
  const headRef = `refs/heads/${head}`;
  const refs = await exactRefs(context, repo, [baseRef, headRef]);
  return {
    base: refs.get(baseRef)?.oid ?? null,
    head: refs.get(headRef)?.oid ?? null,
  };
}

// A pull request's tips: the head from the fork for a pull request from
// one (copied up to date while it is open), else the head branch.
export async function pullTips(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<Tips> {
  // Its branches stayed on GitHub: a branch here of the same name is
  // another's.
  if (pull.importedFrom !== undefined) return { base: null, head: null };
  if (pull.headRepo === undefined)
    return branchTips(context, repo, pull.base, pull.head);
  const baseRef = `refs/heads/${pull.base}`;
  const [refs, head] = await Promise.all([
    exactRefs(context, repo, [baseRef]),
    forkHead(context, repo, pull),
  ]);
  return { base: refs.get(baseRef)?.oid ?? null, head };
}

// Runs `work` with the repository's Artifacts stub, mapping storage
// failures to HTTP errors.
export async function withArtifacts<T>(
  context: ApiContext,
  repo: RepoRecord,
  work: (artifacts: ArtifactsRepo) => Promise<T>,
): Promise<T> {
  try {
    using artifacts = await context.env.ARTIFACTS.get(repo.artifactsName);
    return await work(artifacts);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw httpErrorForArtifacts(error, context.logger);
  }
}

type Compared = Extract<Comparison<Commit>, { kind: "compared" }>;

function compared(result: Comparison<Commit>): Compared {
  if (result.kind === "limit")
    throw new HttpError(
      "unprocessable",
      "the branches' histories are too large to compare",
    );
  if (result.kind === "unreadable")
    throw new HttpError(
      "upstream_error",
      "repository storage could not read a commit",
      {},
      result.hash,
    );
  return result;
}

export async function compare(
  artifacts: ArtifactsRepo,
  base: string,
  head: string,
): Promise<Compared> {
  return compared(await compareCommits<Commit>(artifacts, base, head));
}

export async function readCommitOrFail(
  artifacts: ArtifactsRepo,
  oid: string,
): Promise<Commit> {
  const commit = await artifacts.readCommit(oid);
  if (commit === null)
    throw new HttpError(
      "upstream_error",
      "repository storage could not read a commit",
      {},
      oid,
    );
  return commit;
}

// ---- mergeability ----------------------------------------------------------

type Mergeability =
  | { readonly state: "clean"; readonly fastForward: boolean }
  | { readonly state: "conflict"; readonly conflicts: readonly string[] }
  | { readonly state: "unknown"; readonly reason: string };

async function mergeability(
  artifacts: ArtifactsRepo,
  tips: { base: string; head: string },
  comparison: Compared,
): Promise<Mergeability> {
  if (comparison.mergeBase === null)
    return { state: "unknown", reason: "the branches share no history" };
  if (comparison.behindBy === 0) return { state: "clean", fastForward: true };
  const [mergeBase, base, head] = await Promise.all([
    readCommitOrFail(artifacts, comparison.mergeBase),
    readCommitOrFail(artifacts, tips.base),
    readCommitOrFail(artifacts, tips.head),
  ]);
  const merged = await mergeTrees(
    artifacts,
    mergeBase.treeHash,
    base.treeHash,
    head.treeHash,
  );
  if (merged.kind === "conflict")
    return { state: "conflict", conflicts: merged.paths };
  if (merged.kind === "limit")
    return { state: "unknown", reason: "the trees are too large to merge" };
  return { state: "clean", fastForward: false };
}

// ---- views -------------------------------------------------------------------

interface Live {
  readonly tips: Tips;
  readonly comparison: Compared | null;
}

// An open pull request whose tracked head commit is now in its base was
// merged outside ore (merged locally and pushed): it is marked merged, as
// GitHub does. A head branch merely reset to a commit the base already
// had adds no commits but is not a merge, so it stays open. Returns the
// record as it now stands.
async function reconcile(
  context: ApiContext,
  repo: RepoRecord,
  artifacts: ArtifactsRepo,
  pull: PullRequestRecord,
  live: Live,
): Promise<PullRequestRecord> {
  if (
    pull.state !== "open" ||
    live.comparison === null ||
    live.tips.head === null ||
    live.tips.base === null ||
    live.comparison.ahead.length > 0 ||
    live.comparison.mergeBase === null
  )
    return pull;
  const head = live.tips.head;
  const base = live.tips.base;
  if (pull.trackedHead !== head) {
    const tracked = await compareCommits<Commit>(
      artifacts,
      base,
      pull.trackedHead,
    );
    if (
      tracked.kind !== "compared" ||
      tracked.mergeBase === null ||
      tracked.ahead.length > 0
    )
      return pull;
  }
  const updated = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) =>
      current.state !== "open"
        ? current
        : {
            ...withoutDraft(current),
            state: "merged",
            merge: {
              at: new Date().toISOString(),
              by: null,
              method: "external",
              commit: base,
              head,
              base: null,
            },
          },
  );
  if (updated.state === "merged" && pull.state === "open") {
    await emit(context, repo, updated, "merged", "");
    await releasePreview(context, repo, updated, true);
    await closeLinkedIssues(
      context.env,
      context.catalog,
      context.logger,
      repo,
      updated,
      null,
    );
  }
  return updated;
}

// A pull request from a fork names the fork as it is called now
// ("owner/name") to a caller who can read it, or as it was when the
// pull request was opened: when the fork is gone, or private to them
// (its name now would tell where a renamed or moved fork went).
async function headRepoName(
  context: ApiContext,
  pull: PullRequestRecord,
): Promise<{ readonly headRepo?: string }> {
  if (pull.headRepo === undefined) return {};
  const fork = await headRepoOf(context, pull);
  const principal = fork === null ? null : await callerOf(context);
  const readable =
    fork !== null &&
    roleAtLeast(
      effectiveRole(
        principal,
        await context.catalog.resolveRole(fork, principal?.user ?? null),
        fork,
      ),
      "read",
    );
  return {
    headRepo: readable
      ? `${fork.owner}/${fork.name}`
      : `${pull.headRepo.owner}/${pull.headRepo.name}`,
  };
}

// The pull request as shown: requested teams since deleted are left out
// (and dropped from the record at its next reviewers change).
async function liveView(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
) {
  const view = await liveViewOf(context, repo, pull);
  const asked = view.teamReviewers ?? [];
  if (asked.length === 0) return view;
  const live = new Set(
    (await context.catalog.listTeams(repo.owner)).map((team) => team.slug),
  );
  const { teamReviewers: _all, ...rest } = view;
  const left = asked.filter((slug) => live.has(slug));
  return left.length === 0 ? rest : { ...rest, teamReviewers: left };
}

async function liveViewOf(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
) {
  const [tips, named] = await Promise.all([
    pullTips(context, repo, pull),
    headRepoName(context, pull),
  ]);
  if (pull.state === "merged" || tips.base === null || tips.head === null) {
    const { preview: _preview, ...rest } = shownPull(pull);
    return {
      ...rest,
      ...named,
      baseSha: tips.base,
      headSha: tips.head,
    };
  }
  const base = tips.base;
  const head = tips.head;
  const result = await withArtifacts(context, repo, async (artifacts) => {
    const comparison = await compare(artifacts, base, head);
    const current = await reconcile(context, repo, artifacts, pull, {
      tips,
      comparison,
    });
    const merge =
      current.state === "open" && comparison.ahead.length > 0
        ? await mergeability(artifacts, { base, head }, comparison)
        : null;
    return { comparison, current, merge };
  });
  const [ci, mergeQueue, stack, preview] = await Promise.all([
    tipRuns(context, repo, [{ name: headRefOf(pull), oid: head }]).then(
      (runs) => runs.get(headRefOf(pull)),
    ),
    result.current.state === "open"
      ? queueView(context.catalog, repo, result.current)
      : null,
    stackOf(context.catalog, repo, result.current),
    result.current.state === "open"
      ? previewView(context, repo, result.current, tips)
      : null,
  ]);
  const { preview: _preview, ...current } = shownPull(result.current);
  const review =
    result.current.state === "open"
      ? await reviewSummary(
          context,
          repo,
          result.current,
          base,
          head,
          ci?.status,
          {
            conflicts:
              result.merge?.state === "conflict" ? result.merge.conflicts : [],
            mergeBase: result.comparison.mergeBase,
            behindBy: result.comparison.behindBy,
          },
        )
      : // A closed pull request still shows its head's checks.
        { checks: await checksView(context, repo, head, ci?.status ?? null) };
  return {
    ...current,
    ...named,
    baseSha: base,
    headSha: head,
    mergeBase: result.comparison.mergeBase,
    commits: result.comparison.ahead.length,
    behindBy: result.comparison.behindBy,
    ...(result.merge !== null ? { mergeable: result.merge } : {}),
    ...(ci !== undefined ? { ci } : {}),
    ...(mergeQueue !== null ? { mergeQueue } : {}),
    ...(stack !== null ? { stack } : {}),
    ...(preview !== null ? { preview } : {}),
    ...review,
  };
}

// ---- the merge decision ---------------------------------------------------------

interface Decision {
  readonly requirements: MergeRequirements;
  readonly blockers: Blocker[];
  readonly reviewDecision: ReturnType<typeof reviewDecision>;
  readonly approvals: { readonly humans: number; readonly agents: number };
  readonly changesRequested: readonly string[];
  readonly staleApprovals: number;
  readonly approvers: readonly string[];
  readonly checks: (ReturnType<typeof checkView> & {
    readonly counted?: false;
  })[];
}

// The earlier heads `head` only merged the base into, through a chain of
// "update branch" merges: approvals of them still count.
function baseMergedFrom(
  pull: PullRequestRecord,
  head: string,
): ReadonlySet<string> {
  const parents = new Map(
    (pull.baseMerges ?? []).map((entry) => [entry.commit, entry.parent]),
  );
  const found = new Set<string>();
  for (let at = parents.get(head); at !== undefined; at = parents.get(at)) {
    if (found.has(at)) break;
    found.add(at);
  }
  return found;
}

// What the rules of the base branch demand of the pull request and what
// of it is still missing; `ci` is the head commit's run status.
async function decide(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  base: string,
  head: string,
  ci: string | undefined,
  // The merge base, when the caller has compared the branches already.
  extra: {
    conflicts?: readonly string[];
    mergeBase?: string | null;
    behindBy?: number;
    // A party whose approvals do not count: the writer's who queued the
    // pull request under a rule's queueRole (an agent stands for its
    // owner), so the approval that lets it land is someone else's.
    notFrom?: string;
  } = {},
): Promise<Decision> {
  const [rules, reviews, threads, checks] = await Promise.all([
    context.catalog.getBranchRules(repo),
    context.catalog.getReviewIndex(repo, pull.number),
    context.catalog.getThreadIndex(repo, pull.number),
    commitChecks(context, repo, head, ci ?? null),
  ]);

  const requirements = mergeRequirements(rules, `refs/heads/${pull.base}`);
  // Up to date: compared here unless the caller has.
  const behindBy = !requirements.upToDate
    ? undefined
    : (extra.behindBy ??
      (
        await withArtifacts(context, repo, (artifacts) =>
          compare(artifacts, base, head),
        )
      ).behindBy);
  // A required check counts only while its poster can still write.
  const posters = [
    ...new Set(
      checks
        .filter(
          (check) =>
            check.summary !== undefined &&
            requirements.checks.includes(check.id),
        )
        .map((check) => check.id.split("/")[0] as string),
    ),
  ];
  const lostPosters = await withoutWrite(context, repo, posters);
  const states = new Map<string, CheckState>(
    checks
      .filter(
        (check) =>
          check.summary === undefined ||
          !lostPosters.has(check.id.split("/")[0] as string),
      )
      .map((check) => [check.id, check.state]),
  );
  const counted = await withoutParty(
    context.catalog,
    await withoutPushers(
      context.catalog,
      pull,
      await withoutLostAccess(context, repo, reviews),
    ),
    extra.notFrom,
  );
  const sameAs = baseMergedFrom(pull, head);
  const state = reviewState(counted, head, requirements.dismissStale, sameAs);
  const codeOwners = requirements.codeOwners
    ? await codeOwnerReview(
        context,
        repo,
        base,
        head,
        state.approvers,
        extra.mergeBase,
      )
    : undefined;
  // Owned files still waiting on their owners leave review required, as
  // on GitHub, whatever the counts say.
  const decision = reviewDecision(state, requirements);
  const ownersWaiting =
    codeOwners !== undefined &&
    ("unchecked" in codeOwners || codeOwners.unapproved.length > 0);
  return {
    requirements,
    blockers: blockers({
      requirements,
      reviews: counted,
      threads,
      head,
      checks: states,
      ...(extra.conflicts !== undefined ? { conflicts: extra.conflicts } : {}),
      ...(codeOwners !== undefined ? { codeOwners } : {}),
      ...(behindBy !== undefined ? { behindBy } : {}),
      sameAs,
      draft: pull.draft === true,
      ciEnabled: ciEnabled(context.env),
    }),
    reviewDecision:
      ownersWaiting && decision !== "changes_requested"
        ? "review_required"
        : decision,
    // A required check whose poster can no longer write does not count.
    checks: checks.map((check) => ({
      ...checkView(check),
      ...(check.summary !== undefined &&
      requirements.checks.includes(check.id) &&
      lostPosters.has(check.id.split("/")[0] as string)
        ? { counted: false }
        : {}),
    })),
    ...state,
  };
}

// The owned files of the head's changes that no owner has approved, under
// the base branch's CODEOWNERS.
async function codeOwnerReview(
  context: ApiContext,
  repo: RepoRecord,
  base: string,
  head: string,
  approvers: readonly string[],
  known?: string | null,
) {
  const { file, changes } = await withArtifacts(
    context,
    repo,
    async (artifacts) => {
      const file = await readCodeOwners(artifacts, base);
      if (file.kind !== "found") return { file, changes: [] };
      return {
        file,
        changes: await ownedChanges(
          artifacts,
          file,
          known === undefined
            ? await mergeBaseTree(artifacts, base, head)
            : known === null
              ? null
              : (await readCommitOrFail(artifacts, known)).treeHash,
          (await readCommitOrFail(artifacts, head)).treeHash,
        ),
      };
    },
  );
  return codeOwnerGaps(context.catalog, file, changes, approvers);
}

// The tree the head forked from: the merge base's, or none when the
// branches share no history.
async function mergeBaseTree(
  artifacts: ArtifactsRepo,
  base: string,
  head: string,
): Promise<string | null> {
  const comparison = await compare(artifacts, base, head);
  return comparison.mergeBase === null
    ? null
    : (await readCommitOrFail(artifacts, comparison.mergeBase)).treeHash;
}

// An approval counts only while its author can still write to the
// repository: approvals from reviewers who were removed or demoted are
// treated as dismissed (so an earlier verdict of theirs does not return).
async function withoutLostAccess(
  context: ApiContext,
  repo: RepoRecord,
  reviews: ReviewIndex,
): Promise<ReviewIndex> {
  const approvers = [
    ...new Set(
      reviews
        .filter((r) => r.verdict === "approve" && r.dismissed !== true)
        .map((r) => r.author),
    ),
  ];
  if (approvers.length === 0) return reviews;
  const lost = await withoutWrite(context, repo, approvers);
  if (lost.size === 0) return reviews;
  return reviews.map((review) =>
    review.verdict === "approve" && lost.has(review.author)
      ? { ...review, dismissed: true as const }
      : review,
  );
}

// The parties (an agent stands for its owner) of everyone who pushed
// commits to the pull request's head while it was open.
export async function pusherParties(
  catalog: Catalog,
  pull: PullRequestRecord,
): Promise<Set<string>> {
  const pushers = pull.pushers ?? [];
  const users = await Promise.all(
    pushers.map((login) => catalog.getUser(login)),
  );
  return new Set(
    pushers.map((login, index) => {
      const user = users[index];
      return user === null || user === undefined ? login : partyOf(user);
    }),
  );
}

// An approval does not count from someone whose code is in the pull
// request: one who pushed to its head, or their party (src/api/reviews.ts
// refuses such an approval; this covers one given before the push was
// recorded). Treated as dismissed, like a lost reviewer's.
async function withoutPushers(
  catalog: Catalog,
  pull: PullRequestRecord,
  reviews: ReviewIndex,
): Promise<ReviewIndex> {
  if ((pull.pushers ?? []).length === 0) return reviews;
  const parties = await pusherParties(catalog, pull);
  const approvers = [
    ...new Set(
      reviews
        .filter((r) => r.verdict === "approve" && r.dismissed !== true)
        .map((r) => r.author),
    ),
  ];
  const users = await Promise.all(
    approvers.map((login) => catalog.getUser(login)),
  );
  const pushed = new Set(
    approvers.filter((login, index) => {
      const user = users[index];
      return parties.has(
        user === null || user === undefined ? login : partyOf(user),
      );
    }),
  );
  if (pushed.size === 0) return reviews;
  return reviews.map((review) =>
    review.verdict === "approve" && pushed.has(review.author)
      ? { ...review, dismissed: true as const }
      : review,
  );
}

// Approvals from one party (decide's notFrom) are treated as dismissed,
// like a pusher's.
async function withoutParty(
  catalog: Catalog,
  reviews: ReviewIndex,
  party: string | undefined,
): Promise<ReviewIndex> {
  if (party === undefined) return reviews;
  const approvers = [
    ...new Set(
      reviews
        .filter((r) => r.verdict === "approve" && r.dismissed !== true)
        .map((r) => r.author),
    ),
  ];
  const users = await Promise.all(
    approvers.map((login) => catalog.getUser(login)),
  );
  const theirs = new Set(
    approvers.filter((login, index) => {
      const user = users[index];
      return (
        (user === null || user === undefined ? login : partyOf(user)) === party
      );
    }),
  );
  if (theirs.size === 0) return reviews;
  return reviews.map((review) =>
    review.verdict === "approve" && theirs.has(review.author)
      ? { ...review, dismissed: true as const }
      : review,
  );
}

// The logins among `logins` that cannot write to the repository now.
async function withoutWrite(
  context: ApiContext,
  repo: RepoRecord,
  logins: readonly string[],
): Promise<Set<string>> {
  const lost = new Set<string>();
  for (let at = 0; at < logins.length; at += 8) {
    await Promise.all(
      logins.slice(at, at + 8).map(async (login) => {
        const user = await context.catalog.getUser(login);
        // A suspended account's approvals and checks count no more.
        const role =
          user === null || user.suspended !== undefined
            ? "none"
            : await context.catalog.resolveRole(repo, user);
        if (!roleAtLeast(role, "write")) lost.add(login);
      }),
    );
  }
  return lost;
}

async function reviewSummary(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  base: string,
  head: string,
  ci: string | undefined,
  extra: {
    conflicts?: readonly string[];
    mergeBase?: string | null;
    behindBy?: number;
  },
) {
  const decision = await decide(context, repo, pull, base, head, ci, extra);
  return {
    reviewDecision: decision.reviewDecision,
    approvals: decision.approvals,
    changesRequested: decision.changesRequested,
    staleApprovals: decision.staleApprovals,
    checks: decision.checks,
    requirements: decision.requirements,
    blockers: decision.blockers,
  };
}

// A merged pull request is no draft, whatever it was.
function withoutDraft(pull: PullRequestRecord): PullRequestRecord {
  const { draft: _draft, ...rest } = pull;
  return rest;
}

// ---- events ------------------------------------------------------------------

export async function emit(
  context: Pick<ApiContext, "env" | "logger"> &
    Partial<Pick<ApiContext, "request" | "principal">>,
  repo: RepoRecord,
  pull: PullRequestRecord,
  action: PullRequestAction,
  by: string,
  about: Pick<
    PullRequestEvent,
    | "reviewId"
    | "review"
    | "threadId"
    | "mentions"
    | "title"
    | "reviewers"
    | "teams"
    | "reason"
    | "queued"
  > = {},
): Promise<void> {
  const event: PullRequestEvent = {
    type: "pull_request",
    action,
    ...about,
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    number: pull.number,
    by,
    at: new Date().toISOString(),
    base: pull.base,
    head: pull.head,
    ...(pull.headRepo !== undefined
      ? { headRepo: `${pull.headRepo.owner}/${pull.headRepo.name}` }
      : {}),
    ...(pull.draft === true ? { draft: true as const } : {}),
    requestId: context.logger.requestId,
    // An agent's work, done in this request, says for whom.
    ...withProvenance(await knownProvenance(context, by)),
  };
  context.logger.info(`pull.${action}`, {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    by,
  });
  try {
    await context.env.REPO_OBJECT.getByName(
      repo.artifactsName,
    ).enqueuePushEvents([event]);
  } catch (error) {
    // The change is recorded; only its event was lost.
    context.logger.error("pull.event_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---- handlers ------------------------------------------------------------------

// Checks that `head` can be proposed into `base`: both exist, they share
// history and the head has commits the base lacks. Returns the head
// commit.
export async function checkProposal(
  context: ApiContext,
  repo: RepoRecord,
  base: string,
  head: string,
  // The head commit, already in this repository, for a head branch in a
  // fork (null when that branch is gone).
  fromFork?: string | null,
): Promise<string> {
  if (base === head && fromFork === undefined)
    throw new HttpError(
      "unprocessable",
      "head and base must be different branches",
    );
  const tips =
    fromFork === undefined
      ? await branchTips(context, repo, base, head)
      : {
          base:
            (await exactRefs(context, repo, [`refs/heads/${base}`])).get(
              `refs/heads/${base}`,
            )?.oid ?? null,
          head: fromFork,
        };
  if (tips.base === null)
    throw new HttpError("unprocessable", `base branch ${base} does not exist`);
  if (tips.head === null)
    throw new HttpError("unprocessable", `head branch ${head} does not exist`);
  const baseOid = tips.base;
  const headOid = tips.head;
  const comparison = await withArtifacts(context, repo, (artifacts) =>
    compare(artifacts, baseOid, headOid),
  );
  if (comparison.mergeBase === null)
    throw new HttpError("unprocessable", "the branches share no history");
  if (comparison.ahead.length === 0)
    throw new HttpError(
      "unprocessable",
      `${head} has no commits that ${base} does not have`,
    );
  return headOid;
}

// POST /api/repos/:owner/:name/pulls: `{ title, body?, head, base?,
// headRepo? }`. Writers propose a branch of this repository; with
// `headRepo` ("owner/name", a fork of this repository the caller can
// push to), anyone who can read this repository proposes a branch of the
// fork, whose commits are copied here (src/api/forkhead.ts).
export const createPull: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const { repo, principal } = access;
  if (principal === null) throw unauthorized();
  const body = await readJson<Record<string, unknown>>(context.request);
  const title = parseTitle(body["title"]);
  const text = parseBody(body["body"]);
  const head = parseBranch(body["head"], "head");
  const base =
    body["base"] === undefined
      ? repo.defaultBranch
      : parseBranch(body["base"], "base");
  const draft = optionalBoolean(body["draft"], "draft");
  const fork =
    body["headRepo"] === undefined
      ? null
      : await proposingFork(context, access, body["headRepo"]);
  if (fork === null && !roleAtLeast(access.role, "write"))
    throw new HttpError("forbidden", "write access required");
  let trackedHead: string;
  let staged: { ref: string; oid: string } | null = null;
  if (fork === null) {
    trackedHead = await checkProposal(context, repo, base, head);
  } else {
    // Copied under a ref of ore's own first, so the proposal can be
    // checked before the pull request (and its number) exists.
    const ref = `refs/ore/proposals/${crypto.randomUUID()}`;
    const oid = await copyBranch(context, repo, fork, head, ref);
    if (oid === null)
      throw new HttpError(
        "unprocessable",
        `head branch ${head} does not exist in ${fork.owner}/${fork.name}`,
      );
    staged = { ref, oid };
  }
  try {
    if (staged !== null)
      trackedHead = await checkProposal(context, repo, base, head, staged.oid);
    // An agent opens no more than its owner allows (pullsPerDay).
    await chargeQuota(context.catalog, principal, "pullsPerDay");
    const now = new Date().toISOString();
    const pull = await context.catalog.createPull(repo, {
      title,
      body: text,
      state: "open",
      author: login(principal),
      ...withProvenance(provenanceFor(principal, context.request)),
      base,
      head,
      ...(fork !== null
        ? {
            headRepo: {
              owner: fork.owner,
              name: fork.name,
              generation: fork.generation,
            },
          }
        : {}),
      trackedHead: trackedHead!,
      ...(draft === true ? { draft: true as const } : {}),
      createdAt: now,
      updatedAt: now,
    });
    if (fork !== null) {
      // The objects are here already; a failure is mended on the next read.
      await copyBranch(
        context,
        repo,
        fork,
        head,
        pullHeadRef(pull.number),
      ).catch((error: unknown) =>
        context.logger.warn("pulls.fork_head_copy_failed", {
          owner: repo.owner,
          repo: repo.name,
          number: pull.number,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    await emit(
      context,
      repo,
      pull,
      "opened",
      login(principal),
      mentionField(mentions(pull.body)),
    );
    return json(await liveView(context, repo, pull), 201);
  } finally {
    if (staged !== null)
      await dropRef(context, repo, staged.ref, staged.oid).catch(
        () => undefined,
      );
  }
};

// The fork a pull request proposes from: a fork of `repo` the caller can
// push to (with a token that may write), active.
async function proposingFork(
  context: ApiContext,
  access: { readonly repo: RepoRecord; readonly principal: Principal | null },
  raw: unknown,
): Promise<RepoRecord> {
  const { repo, principal } = access;
  if (principal === null || principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "proposing from a fork needs a token that may write",
    );
  const [owner, name, extra] = typeof raw === "string" ? raw.split("/") : [];
  if (owner === undefined || name === undefined || extra !== undefined)
    throw new HttpError("unprocessable", "headRepo must be owner/name");
  const fork = await context.catalog.getRepo(owner, name);
  const role =
    fork === null || fork.state !== "active"
      ? "none"
      : effectiveRole(
          principal,
          await context.catalog.resolveRole(fork, principal.user),
          fork,
        );
  if (fork === null || role === "none")
    throw new HttpError("unprocessable", `no repository ${owner}/${name}`);
  if (!roleAtLeast(role, "write"))
    throw new HttpError(
      "forbidden",
      `proposing from ${fork.owner}/${fork.name} needs write access to it`,
    );
  if (fork.generation === repo.generation)
    throw new HttpError(
      "unprocessable",
      "headRepo is this repository; leave it out",
    );
  // forkedFrom keeps the name the source had then, which a rename may
  // since have given to another repository; the source's forks list
  // records each fork by generation.
  const source =
    fork.forkedFrom === undefined
      ? null
      : await context.catalog.getRepo(
          fork.forkedFrom.owner,
          fork.forkedFrom.name,
        );
  // The list is only asked when the name no longer settles it.
  if (
    (source === null || source.generation !== repo.generation) &&
    !(
      fork.forkedFrom !== undefined &&
      (await context.catalog.isForkListed(repo, fork))
    )
  )
    throw new HttpError(
      "unprocessable",
      `${fork.owner}/${fork.name} is not a fork of this repository`,
    );
  return fork;
}

// `reviewers` for a pull request: a list of users who can read the
// repository, the author never among them, replacing the list.
async function parseReviewers(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  value: unknown,
): Promise<{ logins: string[]; writers: ReadonlySet<string> }> {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new HttpError("unprocessable", "reviewers must be a list of logins");
  // A name an account was renamed to asks the account (by its login).
  const logins = await resolveLogins(
    context,
    [...new Set(value.map((login) => login.trim().toLowerCase()))].filter(
      (login) => login !== "",
    ),
  );
  if (logins.length > MAX_REVIEWERS)
    throw new HttpError(
      "unprocessable",
      `at most ${MAX_REVIEWERS} reviewers may be asked`,
    );
  for (const login of logins)
    if (login === pull.author)
      throw new HttpError(
        "unprocessable",
        "the author cannot be asked to review their own pull request",
      );
  // Everyone on the list is checked, as the list replaces the old one
  // whole: an agent and its owner are one party, as for reviews.
  const author = await context.catalog.getUser(pull.author);
  const writers = new Set<string>();
  await Promise.all(
    logins.map(async (login) => {
      const user = /^[a-z0-9][a-z0-9._-]{0,62}$/.test(login)
        ? await context.catalog.getUser(login)
        : null;
      const role =
        user === null ? "none" : await context.catalog.resolveRole(repo, user);
      if (!roleAtLeast(role, "read"))
        throw new HttpError(
          "unprocessable",
          `${login} cannot review: no such user with access to this repository`,
        );
      if (
        user !== null &&
        partyOf(user) === (author === null ? pull.author : partyOf(author))
      )
        throw new HttpError(
          "unprocessable",
          `${login} cannot review: an agent and its owner, or two agents of one owner, cannot review each other's pull requests`,
        );
      if (roleAtLeast(role, "write")) writers.add(login);
    }),
  );
  return { logins, writers };
}

// Whether the caller may see an organisation's teams and their members:
// a member or a site admin, as for its teams list (src/api/teams.ts).
async function seesTeams(
  context: ApiContext,
  org: string,
  principal: Principal | null,
): Promise<boolean> {
  if (principal === null) return false;
  if (principal.user.siteAdmin) return true;
  return (
    (await context.catalog.getMembership(org, principal.user.login)) !== null
  );
}

// `teamReviewers`: slugs of the owning organisation's teams, replacing
// the list. Their members who can read the repository are asked, so a
// team newly asked needs one such member besides the author. A team
// already asked and since deleted is dropped, not refused. Asking a team
// takes write access or sight of the teams: an author who is neither
// could otherwise learn the hidden teams' names from the answers.
async function parseTeamReviewers(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  value: unknown,
  writer: boolean,
): Promise<string[]> {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new HttpError(
      "unprocessable",
      "teamReviewers must be a list of team slugs",
    );
  const slugs = [
    ...new Set(value.map((slug) => slug.trim().toLowerCase())),
  ].filter((slug) => slug !== "");
  if (slugs.length > MAX_TEAM_REVIEWERS)
    throw new HttpError(
      "unprocessable",
      `at most ${MAX_TEAM_REVIEWERS} teams may be asked`,
    );
  if (slugs.length === 0) return slugs;
  const before = new Set(pull.teamReviewers ?? []);
  const visible = await seesTeams(context, repo.owner, await callerOf(context));
  if (!writer && !visible && slugs.some((slug) => !before.has(slug)))
    throw new HttpError(
      "forbidden",
      `asking a team to review takes write access or membership of ${repo.owner}`,
    );
  const members = await context.catalog.teamMembers(
    repo.owner,
    slugs.filter((slug) => TEAM_SLUG.test(slug)),
  );
  const kept: string[] = [];
  const orgMembers = await context.catalog.getMembers(repo.owner);
  for (const slug of slugs) {
    const logins = members.get(slug);
    // A caller who cannot see the teams (a writer from outside the
    // organisation) gets one answer for both refusals.
    const hidden = `${slug} cannot review: no team of ${repo.owner} by that name with a member who can read this repository`;
    if (logins === undefined) {
      if (before.has(slug)) continue;
      throw new HttpError(
        "unprocessable",
        visible
          ? `${slug} cannot review: no such team of ${repo.owner}`
          : hidden,
      );
    }
    if (
      !before.has(slug) &&
      !(await anyReader(context, repo, pull, logins, orgMembers))
    )
      throw new HttpError(
        "unprocessable",
        visible
          ? `${slug} cannot review: none of its members can read this repository`
          : hidden,
      );
    kept.push(slug);
  }
  return kept;
}

// Whether a team member other than the author (still in the
// organisation) can read the repository; a few looked up at a time.
async function anyReader(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  logins: readonly string[],
  orgMembers: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const candidates = logins.filter(
    (login) => login !== pull.author && orgMembers[login] !== undefined,
  );
  for (let at = 0; at < candidates.length; at += 8) {
    const roles = await Promise.all(
      candidates.slice(at, at + 8).map(async (login) => {
        const user = await context.catalog.getUser(login);
        return user === null
          ? "none"
          : await context.catalog.resolveRole(repo, user);
      }),
    );
    if (roles.some((role) => roleAtLeast(role, "read"))) return true;
  }
  return false;
}

export const listPulls: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const state = search.get("state") ?? "open";
  if (state !== "all" && !STATES.has(state as PullRequestState))
    throw new HttpError(
      "unprocessable",
      "state must be open, closed, merged or all",
    );
  const limit = Number(search.get("limit") ?? "30");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError("unprocessable", "limit must be from 1 to 100");
  const rawBefore = search.get("before");
  const before = rawBefore === null ? null : Number(rawBefore);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1))
    throw new HttpError(
      "unprocessable",
      "before must be a pull request number",
    );
  // Logins are lower-case; a filter typed otherwise still finds them.
  // Branch names are kept as typed.
  const author = search.get("author")?.trim().toLowerCase() || null;
  const base = search.get("base")?.trim() || null;
  const reviewer = search.get("reviewer")?.trim().toLowerCase() || null;
  // The open index lists only numbers: filters read the records.
  if (
    state === "open" &&
    author === null &&
    base === null &&
    reviewer === null
  ) {
    const open = await context.catalog.listOpenPulls(repo, before, limit);
    return json({ ...open, pulls: open.pulls.map(listed) });
  }
  // A reviewer is also asked through the teams they are in, while still
  // in the organisation; looked up only for themself or a caller who may
  // see the organisation's members and teams, since the answer would
  // tell who is in which team.
  const reviewerTeams =
    reviewer === null ||
    (reviewer !== principal?.user.login &&
      !(await seesTeams(context, repo.owner, principal))) ||
    (await context.catalog.getMembership(repo.owner, reviewer)) === null
      ? new Set<string>()
      : await context.catalog.teamsOf(repo.owner, reviewer);
  const { pulls, next } = await context.catalog.listPulls(
    repo,
    (pull) =>
      (state === "all" || pull.state === state) &&
      (author === null || pull.author === author) &&
      (base === null || pull.base === base) &&
      (reviewer === null ||
        (pull.reviewers ?? []).includes(reviewer) ||
        (pull.teamReviewers ?? []).some((slug) => reviewerTeams.has(slug))),
    before,
    limit,
  );
  return json({ pulls: pulls.map(listed), next });
};

// A pull request in a list: a fork's head named as it was when opened.
// The record as readers see it: auto-merge without the asking token's
// details, which only the sweep reads.
function shownPull(pull: PullRequestRecord): PullRequestRecord {
  if (pull.autoMerge === undefined) return pull;
  const {
    patId: _patId,
    lineageAt: _lineageAt,
    expiresAt: _expiresAt,
    ...autoMerge
  } = pull.autoMerge;
  return { ...pull, autoMerge };
}

export function listed(pull: PullRequestRecord) {
  // A merge preview is shown live (previewView), not as recorded.
  const { headRepo, preview: _preview, ...rest } = shownPull(pull);
  return headRepo === undefined
    ? rest
    : { ...rest, headRepo: `${headRepo.owner}/${headRepo.name}` };
}

export const getPull: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  // An agent author's owner, so a page can tell who may not review it
  // (an agent and its owner are one party).
  const [view, author] = await Promise.all([
    liveView(context, repo, pull),
    context.catalog.getUser(pull.author),
  ]);
  return json({
    ...view,
    ...(author?.owner !== undefined ? { authorOwner: author.owner } : {}),
  });
};

export const updatePull: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const by = login(principal);
  // The author's own changes too: a read-only token writes nothing.
  if (principal?.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot change a pull request",
    );
  if (pull.author !== by && !roleAtLeast(role, "write"))
    throw new HttpError(
      "forbidden",
      "only the author or a writer may change a pull request",
    );
  const body = await readJson<Record<string, unknown>>(context.request);
  const title =
    body["title"] === undefined ? undefined : parseTitle(body["title"]);
  const text = body["body"] === undefined ? undefined : parseBody(body["body"]);
  // A locked conversation's title and text are changed by writers only.
  const editsText = title !== undefined || text !== undefined;
  const writer = roleAtLeast(role, "write");
  if (editsText) refuseIfLocked(pull, writer);
  const base =
    body["base"] === undefined ? undefined : parseBranch(body["base"], "base");
  const reviewers =
    body["reviewers"] === undefined
      ? undefined
      : await parseReviewers(context, repo, pull, body["reviewers"]);
  const teamReviewers =
    body["teamReviewers"] === undefined
      ? undefined
      : await parseTeamReviewers(
          context,
          repo,
          pull,
          body["teamReviewers"],
          writer,
        );
  const state = body["state"];
  if (state !== undefined && state !== "open" && state !== "closed")
    throw new HttpError("unprocessable", "state must be open or closed");
  if (
    (reviewers !== undefined || teamReviewers !== undefined) &&
    (state ?? pull.state) !== "open"
  )
    throw new HttpError(
      "unprocessable",
      "reviewers are asked only while the pull request is open",
    );
  const draft = optionalBoolean(body["draft"], "draft");
  if (draft !== undefined && (state ?? pull.state) !== "open")
    throw new HttpError(
      "unprocessable",
      "only an open pull request can become a draft or stop being one",
    );
  if (pull.state === "merged" && (state !== undefined || base !== undefined))
    throw new HttpError(
      "unprocessable",
      "a merged pull request cannot be reopened or retargeted",
    );
  // Its branches stayed on GitHub: there is nothing here to reopen.
  if (
    pull.importedFrom !== undefined &&
    (state !== undefined || base !== undefined)
  )
    throw new HttpError(
      "unprocessable",
      "a pull request imported from GitHub cannot be reopened or retargeted; open a new one",
    );

  const reopening = state === "open" && pull.state === "closed";
  const targetBase = base ?? pull.base;
  const stillOpen =
    state === "open" || (state === undefined && pull.state === "open");
  // Reopening or retargeting an open pull request checks the proposal
  // again; the catalog refuses a duplicate and the open limit.
  let trackedHead: string | undefined;
  if (reopening || (base !== undefined && stillOpen))
    trackedHead = await checkProposal(
      context,
      repo,
      targetBase,
      pull.head,
      pull.headRepo === undefined
        ? undefined
        : await forkHead(context, repo, { ...pull, state: "open" }),
    );

  const now = new Date().toISOString();
  let actions: PullRequestAction[] = [];
  let before: PullRequestRecord = pull;
  let mentionsAdded: string[] = [];
  const updated = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => {
      before = current;
      const told =
        text !== undefined && text !== current.body
          ? editMentions(current, text)
          : null;
      mentionsAdded = told?.added ?? [];
      if (editsText) refuseIfLocked(current, writer);
      if (
        current.state === "merged" &&
        (state !== undefined || base !== undefined)
      )
        throw new HttpError(
          "conflict",
          "the pull request was merged meanwhile",
        );
      let next: PullRequestRecord = {
        ...current,
        ...(title !== undefined ? { title } : {}),
        ...(text !== undefined ? { body: text } : {}),
        ...(told !== null ? { mentioned: told.mentioned } : {}),
        ...(base !== undefined ? { base } : {}),
        ...(trackedHead !== undefined ? { trackedHead } : {}),
      };
      if (reviewers !== undefined) {
        if (current.state !== "open")
          throw new HttpError(
            "conflict",
            "the pull request was merged or closed meanwhile",
          );
        // A locked conversation takes reviews from writers only.
        if (
          current.locked !== undefined &&
          reviewers.logins.some((login) => !reviewers.writers.has(login))
        )
          throw new HttpError(
            "unprocessable",
            "the conversation is locked: only collaborators with write access can be asked to review",
          );
        const { reviewers: _old, ...rest } = next;
        next =
          reviewers.logins.length === 0
            ? rest
            : { ...rest, reviewers: reviewers.logins };
      }
      if (teamReviewers !== undefined) {
        if (current.state !== "open")
          throw new HttpError(
            "conflict",
            "the pull request was merged or closed meanwhile",
          );
        // A team's members may not all write: a locked conversation asks
        // writers by name.
        const adds = teamReviewers.some(
          (slug) => !(current.teamReviewers ?? []).includes(slug),
        );
        if (current.locked !== undefined && adds)
          throw new HttpError(
            "unprocessable",
            "the conversation is locked: only collaborators with write access can be asked to review",
          );
        const { teamReviewers: _old, ...rest } = next;
        next = teamReviewers.length === 0 ? rest : { ...rest, teamReviewers };
      }
      // Worked out again on each attempt, from the record as it is.
      actions =
        title !== undefined || text !== undefined || base !== undefined
          ? ["edited"]
          : [];
      if (draft !== undefined && (state ?? current.state) !== "open")
        throw new HttpError(
          "conflict",
          "the pull request was merged or closed meanwhile",
        );
      if (draft === true && current.draft !== true) {
        next = { ...next, draft: true };
        actions.push("converted_to_draft");
      } else if (draft === false && current.draft === true) {
        const { draft: _draft, ...rest } = next;
        next = rest;
        actions.push("ready_for_review");
      }
      if (state === "closed" && current.state === "open") {
        next = { ...next, state: "closed", closedAt: now, closedBy: by };
        actions.push("closed");
      } else if (state === "open" && current.state === "closed") {
        const { closedAt: _at, closedBy: _by, ...rest } = next;
        next = { ...rest, state: "open" };
        actions.push("reopened");
      }
      return next;
    },
  );
  // Those newly asked to review hear of it.
  const asked = (updated.reviewers ?? []).filter(
    (login) => !(before.reviewers ?? []).includes(login),
  );
  const askedTeams = (updated.teamReviewers ?? []).filter(
    (slug) => !(before.teamReviewers ?? []).includes(slug),
  );
  if (asked.length > 0 || askedTeams.length > 0)
    await emit(context, repo, updated, "review_requested", by, {
      ...(asked.length > 0 ? { reviewers: asked } : {}),
      ...(askedTeams.length > 0 ? { teams: askedTeams } : {}),
    });
  for (const action of actions)
    await emit(
      context,
      repo,
      updated,
      action,
      by,
      action === "edited"
        ? {
            ...mentionField(mentionsAdded),
            ...(before.title !== updated.title
              ? { title: { from: before.title, to: updated.title } }
              : {}),
          }
        : {},
    );
  // A verdict was given on the changes against the old base: against a
  // new one the pull request brings other commits, so approvals and
  // requests for changes are dismissed (and the new base's rules ask
  // for reviews afresh).
  if (before.base !== updated.base) {
    const at = new Date().toISOString();
    for (const review of await context.catalog.getReviewIndex(
      repo,
      updated.number,
    ))
      if (review.dismissed !== true && review.verdict !== "comment")
        await context.catalog
          .dismissReview(repo, updated.number, review.id, {
            by,
            at,
            reason: `the base branch changed from ${before.base} to ${updated.base}`,
          })
          .catch((error: unknown) => {
            // Dismissed meanwhile: nothing left to do.
            if (!(isHttpError(error) && error.status === 409)) throw error;
          });
  }
  // Closing it or changing its base ended auto-merge (catalog.updatePull),
  // and took it out of its base's merge queue, if it was in line.
  if (pull.autoMerge !== undefined && updated.autoMerge === undefined) {
    await emit(context, repo, updated, "auto_merge_disabled", "");
    await leftQueue(context, repo, pull);
  }
  if (pull.state === "open" && updated.state === "closed")
    await releasePreview(context, repo, updated, true);
  return json(await liveView(context, repo, updated));
};

// The commits a pull request compares: live branches while it is open or
// closed, the recorded commits once ore merged it.
async function comparedTips(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<{ base: string; head: string }> {
  if (pull.state === "merged") {
    if (pull.merge?.base === null || pull.merge === undefined)
      throw new HttpError(
        "unprocessable",
        `this pull request was merged outside ore; its commits are in ${pull.base}`,
      );
    return { base: pull.merge.base, head: pull.merge.head };
  }
  if (pull.importedFrom !== undefined)
    throw new HttpError(
      "unprocessable",
      "this pull request was imported from GitHub; its commits stayed there",
    );
  const tips = await pullTips(context, repo, pull);
  if (tips.base === null || tips.head === null)
    throw new HttpError(
      "unprocessable",
      `branch ${tips.base === null ? pull.base : pull.head} no longer exists`,
    );
  return { base: tips.base, head: tips.head };
}

export const listPullCommits: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const tips = await comparedTips(context, repo, pull);
  const comparison = await withArtifacts(context, repo, (artifacts) =>
    compare(artifacts, tips.base, tips.head),
  );
  // Oldest first, as a pull request reads.
  const commits = [...comparison.ahead].reverse();
  return json({
    baseSha: tips.base,
    headSha: tips.head,
    mergeBase: comparison.mergeBase,
    commits: await withVerifications(
      context,
      repo,
      commits.slice(0, MAX_PULL_COMMITS),
    ),
    truncated: commits.length > MAX_PULL_COMMITS,
  });
};

// Why a file has no patch, besides binary content and the diff's own
// bounds: a side too large to read into memory, a submodule (a commit in
// another repository), or a read that failed.
type Omitted = "too_large" | "submodule" | "unavailable";

// One side of a file, or null when that side does not exist. The size is
// checked before the bytes are copied out of the blob, so a large file is
// never held as an array.
async function blobBytes(
  artifacts: ArtifactsRepo,
  oid: string | undefined,
  mode: string | undefined,
): Promise<Uint8Array | null | { omitted: Omitted }> {
  if (oid === undefined) return null;
  if (mode === "160000") return { omitted: "submodule" };
  try {
    const blob = await artifacts.readBlob(oid);
    if (blob === null) return { omitted: "unavailable" };
    if (blob.size > MAX_PATCH_FILE_BYTES) return { omitted: "too_large" };
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    return {
      omitted:
        artifactsErrorCode(error) === "MEMORY_LIMIT"
          ? "too_large"
          : "unavailable",
    };
  }
}

// The files changed between two trees (null for none), each with its
// unified diff unless `withPatches` is false, within the answer's budget.
async function patchedFiles(
  artifacts: ArtifactsRepo,
  from: string | null,
  to: string,
  withPatches: boolean,
): Promise<{ files: Record<string, unknown>[]; truncated: boolean }> {
  const diff = await diffTrees(artifacts, from, to);
  let budget = MAX_PATCH_TOTAL_BYTES;
  const files: Record<string, unknown>[] = [];
  for (
    let offset = 0;
    offset < diff.files.length;
    offset += PARALLEL_BLOB_READS
  ) {
    const slice = diff.files.slice(offset, offset + PARALLEL_BLOB_READS);
    const patched = await Promise.all(
      slice.map(async (file) => {
        if (!withPatches) return fileView(file, null);
        // The answer's budget is spent: say so, as for a large patch.
        if (budget <= 0) return fileView(file, { kind: "too_large" });
        // One side is enough to say why: read it before the other.
        const before = await blobBytes(artifacts, file.oldOid, file.oldMode);
        if (before !== null && !(before instanceof Uint8Array))
          return fileView(file, { kind: before.omitted });
        const after = await blobBytes(artifacts, file.newOid, file.newMode);
        if (after !== null && !(after instanceof Uint8Array))
          return fileView(file, { kind: after.omitted });
        return fileView(file, unifiedDiff(before, after));
      }),
    );
    for (const file of patched) {
      const patch = file["patch"];
      if (typeof patch === "string") {
        const size = patch.length;
        if (size > budget) {
          delete file["patch"];
          file["patchOmitted"] = "too_large";
        } else budget -= size;
      }
      files.push(file);
    }
  }
  return { files, truncated: diff.truncated };
}

// One commit: its metadata and the changes it made to its first parent's
// tree (all of its files for a root commit).
export const getCommit: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const sha = param(context, "sha");
  if (!isValidOid(sha)) throw new HttpError("not_found", "commit not found");
  const withPatches = context.url.searchParams.get("patch") !== "false";
  // A blob's or tree's id is no commit either.
  const [commit, runs] = await Promise.all([
    commitOrNull(context, repo, sha),
    tipRuns(context, repo, [{ name: sha, oid: sha }]),
  ]);
  if (commit === null) throw new HttpError("not_found", "commit not found");
  const ci = runs.get(sha);
  // The signature is read alongside the changes (it waits a bounded time).
  const verifying = verifyCommit(context, repo, commit);
  const answer = await withArtifacts(context, repo, async (artifacts) => {
    const first = commit.parents[0];
    // A shallow history's oldest commit names a parent it does not hold:
    // its files are then shown as added.
    const parent =
      first === undefined ? null : await artifacts.readCommit(first);
    return {
      ...(first !== undefined && parent === null
        ? { parentMissing: true }
        : {}),
      ...(await patchedFiles(
        artifacts,
        parent?.treeHash ?? null,
        commit.treeHash,
        withPatches,
      )),
    };
  });
  const verification = await verifying;
  return json({
    commit,
    ...(verification !== null ? { verification } : {}),
    ...(ci !== undefined ? { ci } : {}),
    ...answer,
  });
};

// A compare side: a branch or tag name (a branch first), or a commit id.
// `ref` is the full ref name, null for a commit id.
async function compareSide(
  context: ApiContext,
  repo: RepoRecord,
  field: "base" | "head",
): Promise<{ ref: string | null; oid: string }> {
  const given = context.url.searchParams.get(field)?.trim() ?? "";
  if (given === "")
    throw new HttpError("unprocessable", `${field} is required`);
  const named = await resolveRefName(context, repo, given);
  // A tag may point at a tree or a blob: no side to compare.
  if (named !== null) {
    if ((await commitOrNull(context, repo, named.oid)) === null)
      throw new HttpError("not_found", `${field} names no commit`);
    return named;
  }
  // Ids are lower-case hex; one pasted in capitals still names it.
  const oid = given.toLowerCase();
  if (isValidOid(oid) && (await commitOrNull(context, repo, oid)) !== null)
    return { ref: null, oid };
  throw new HttpError(
    "not_found",
    `${field} names no branch, tag or commit of this repository`,
  );
}

// GET /api/repos/:owner/:name/compare?base=&head=: what the head adds
// since it forked from the base, as a pull request between them would
// show it: its commits (oldest first) and a "three-dot" diff.
export const compareRefs: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const withPatches = context.url.searchParams.get("patch") !== "false";
  const [base, head] = await Promise.all([
    compareSide(context, repo, "base"),
    compareSide(context, repo, "head"),
  ]);
  const answer = await withArtifacts(context, repo, async (artifacts) => {
    const comparison = await compare(artifacts, base.oid, head.oid);
    // Unrelated histories: every file of the head shows as added.
    const from =
      comparison.mergeBase === null
        ? null
        : (await readCommitOrFail(artifacts, comparison.mergeBase)).treeHash;
    const to = (await readCommitOrFail(artifacts, head.oid)).treeHash;
    return {
      comparison,
      ...(await patchedFiles(artifacts, from, to, withPatches)),
    };
  });
  const commits = [...answer.comparison.ahead].reverse();
  return json({
    baseRef: base.ref,
    headRef: head.ref,
    baseSha: base.oid,
    headSha: head.oid,
    mergeBase: answer.comparison.mergeBase,
    aheadBy: commits.length,
    behindBy: answer.comparison.behindBy,
    commits: commits.slice(0, MAX_PULL_COMMITS),
    commitsTruncated: commits.length > MAX_PULL_COMMITS,
    files: answer.files,
    truncated: answer.truncated,
  });
};

export const listPullFiles: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const withPatches = context.url.searchParams.get("patch") !== "false";
  const tips = await comparedTips(context, repo, pull);
  const answer = await withArtifacts(context, repo, async (artifacts) => {
    const comparison = await compare(artifacts, tips.base, tips.head);
    // The changes the head made since it forked: a "three-dot" diff, so
    // commits the base gained meanwhile do not show up as reverted.
    const from =
      comparison.mergeBase === null
        ? null
        : (await readCommitOrFail(artifacts, comparison.mergeBase)).treeHash;
    const to = (await readCommitOrFail(artifacts, tips.head)).treeHash;
    const [{ files, truncated }, owners] = await Promise.all([
      patchedFiles(artifacts, from, to, withPatches),
      // Owners as the base branch's CODEOWNERS names them.
      readCodeOwners(artifacts, tips.base),
    ]);
    return { comparison, files, truncated, owners };
  });
  return json({
    baseSha: tips.base,
    headSha: tips.head,
    mergeBase: answer.comparison.mergeBase,
    files: answer.files.map((file) => ({
      ...file,
      owners: ownersOfFile(answer.owners, file["path"] as string),
    })),
    truncated: answer.truncated,
    codeOwners: ownersFileView(answer.owners),
  });
};

function fileView(
  file: FileChange,
  patch: ReturnType<typeof unifiedDiff> | { kind: Omitted } | null,
): Record<string, unknown> {
  const view: Record<string, unknown> = { ...file };
  if (patch === null) return view;
  if (patch.kind === "patch") {
    view["additions"] = patch.additions;
    view["deletions"] = patch.deletions;
    view["patch"] = patch.patch;
  } else view["patchOmitted"] = patch.kind;
  return view;
}

// ---- merge -------------------------------------------------------------------

const METHODS: ReadonlySet<MergeMethod> = new Set([
  "merge",
  "squash",
  "fast-forward",
]);

// The identity of a commit ore writes. The account email is private to
// its user: it goes only on commits the user makes themself (`self`).
// Another person's identity, such as the author of a squash merge that a
// maintainer makes, gets a per-user noreply address instead.
export async function identityOf(
  context: ApiContext,
  loginName: string,
  at: number,
  self = true,
): Promise<Identity> {
  const user =
    loginName === "" ? null : await context.catalog.getUser(loginName);
  const email = self
    ? (user?.email ?? "")
    : loginName === ""
      ? ""
      : `${loginName}@users.noreply.${new URL(context.env.PUBLIC_URL).host}`;
  return { name: user?.name || loginName || "ore", email, at };
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean")
    throw new HttpError("unprocessable", `${field} must be a boolean`);
  return value;
}

function optionalText(
  value: unknown,
  field: string,
  max: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max)
    throw new HttpError(
      "unprocessable",
      `${field} must be text of at most ${max} characters`,
    );
  return value;
}

// GET /api/repos/:owner/:name/pulls/:number/timeline: what happened to
// it besides its reviews and threads, oldest first.
export const getPullTimeline: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  return json({
    events: await context.catalog.getTimeline(repo, "pull", pull.number),
  });
};

// POST /api/repos/:owner/:name/pulls/:number/update-branch: `{ sha? }`.
// Merges the base branch into the head branch of an open pull request
// whose head lacks some of the base's commits, as a merge commit on the
// head, pushed under the head branch's rules. Not for a fork's branch,
// which ore does not write. `sha`, when given, is the head the caller saw.
export const updateBranch: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const by = login(principal);
  const body = await readJson<Record<string, unknown>>(context.request);
  const expected = body["sha"];
  if (
    expected !== undefined &&
    (typeof expected !== "string" || !isValidOid(expected))
  )
    throw new HttpError("unprocessable", "sha must be a commit id");
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
  if (pull.headRepo !== undefined)
    throw new HttpError(
      "unprocessable",
      "the head branch is in a fork; update it there",
    );
  const headRef = headRefOf(pull);
  const tips = await pullTips(context, repo, pull);
  if (tips.base === null || tips.head === null)
    throw new HttpError(
      "unprocessable",
      `branch ${tips.base === null ? pull.base : pull.head} no longer exists`,
    );
  const baseOid = tips.base;
  const headOid = tips.head;
  if (expected !== undefined && expected !== headOid)
    throw new HttpError(
      "conflict",
      `the head branch is at ${headOid}, not ${expected}`,
    );
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const comparison = await compare(artifacts, baseOid, headOid);
    if (comparison.mergeBase === null)
      throw new HttpError("unprocessable", "the branches share no history");
    if (comparison.behindBy === 0) return { kind: "current" as const };
    const [mergeBase, base, head] = await Promise.all([
      readCommitOrFail(artifacts, comparison.mergeBase),
      readCommitOrFail(artifacts, baseOid),
      readCommitOrFail(artifacts, headOid),
    ]);
    // Nothing of its own yet: the head simply moves to the base.
    if (comparison.ahead.length === 0)
      return { kind: "planned" as const, newOid: baseOid, pack: undefined };
    const merged = await mergeTrees(
      artifacts,
      mergeBase.treeHash,
      head.treeHash,
      base.treeHash,
    );
    if (merged.kind === "conflict")
      return { kind: "conflict" as const, paths: merged.paths };
    if (merged.kind === "limit")
      throw new HttpError("unprocessable", "the trees are too large to merge");
    const committer = await identityOf(context, by, now);
    const object = await commitObject({
      tree: merged.tree,
      parents: [headOid, baseOid],
      author: committer,
      committer,
      message: `Merge branch '${pull.base}' into ${pull.head}`,
    });
    return {
      kind: "planned" as const,
      newOid: object.oid,
      pack: await packfile([...merged.objects, object]),
    };
  });
  if (planned.kind === "current")
    throw new HttpError(
      "unprocessable",
      `${pull.head} already has every commit of ${pull.base}`,
    );
  if (planned.kind === "conflict")
    return json(
      {
        ...errorFields(
          "merge_conflict",
          `${planned.paths.length} file(s) changed on both branches; merge them locally`,
          context.logger.requestId,
        ),
        conflicts: planned.paths,
      },
      409,
    );
  // Closed or merged while the merge was planned: the record is read
  // again just before the head moves.
  const fresh = await context.catalog.getPull(repo, pull.number);
  if (fresh === null || fresh.state !== "open")
    throw new HttpError(
      "conflict",
      "the pull request changed while the update was prepared; reload it and try again",
    );
  await applyAsPush(
    context,
    repo,
    role,
    by,
    { ref: headRef, oldOid: headOid, newOid: planned.newOid, kind: "update" },
    planned.pack,
    undefined,
    false,
  );
  // Only the base came in: approvals of the old head, and an auto-merge
  // agreed to it, carry over to the merge commit.
  if (planned.newOid !== baseOid)
    try {
      await context.catalog.updatePull(
        repo,
        pull.number,
        (current) =>
          current.state !== "open"
            ? current
            : {
                ...current,
                baseMerges: [
                  ...(current.baseMerges ?? []),
                  { commit: planned.newOid, parent: headOid },
                ].slice(-MAX_BASE_MERGES),
                ...(current.autoMerge?.head === headOid
                  ? {
                      autoMerge: { ...current.autoMerge, head: planned.newOid },
                    }
                  : {}),
              },
        { touch: false },
      );
    } catch (error) {
      context.logger.error("pull.base_merge_record_failed", {
        owner: repo.owner,
        repo: repo.name,
        number: pull.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  return json({ head: planned.newOid, base: baseOid });
};

export const mergePull: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  const pull = await loadPull(context, repo);
  const by = login(principal);
  const body = await readJson<Record<string, unknown>>(context.request);
  const method = (body["method"] ?? "merge") as MergeMethod;
  if (!METHODS.has(method))
    throw new HttpError(
      "unprocessable",
      "method must be merge, squash or fast-forward",
    );
  const expected = body["sha"];
  if (
    expected !== undefined &&
    (typeof expected !== "string" || !isValidOid(expected))
  )
    throw new HttpError("unprocessable", "sha must be a commit id");
  const title = optionalText(body["title"], "title", MAX_PULL_TITLE);
  const message = optionalText(body["message"], "message", MAX_PULL_BODY_BYTES);
  const deleteHead = body["deleteHeadBranch"];
  if (deleteHead !== undefined && typeof deleteHead !== "boolean")
    throw new HttpError("unprocessable", "deleteHeadBranch must be a boolean");
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);

  const tips = await openTips(context, repo, pull);
  if (expected !== undefined && expected !== tips.head)
    throw new HttpError(
      "conflict",
      `the head branch is at ${tips.head}, not ${expected}`,
    );
  // A branch with a merge queue takes pull requests only through it.
  const rules = await context.catalog.getBranchRules(repo);
  if (mergeRequirements(rules, `refs/heads/${pull.base}`).queue)
    throw new HttpError(
      "unprocessable",
      `${pull.base} merges through its merge queue; turn on auto-merge to add the pull request to it`,
    );
  const planned = await planMerge(context, repo, role, pull, tips, {
    method,
    by,
    ...(title !== undefined ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
  });
  if (planned.kind === "refused") return planned.response;
  return landMerge(context, repo, role, by, pull, planned.plan, {
    method,
    ...(deleteHead === true ? { deleteHeadBranch: true } : {}),
  });
};

// ---- merging, in steps the merge queue also takes --------------------------

// Both tips of an open pull request, or 422 when a branch is gone.
export async function openTips(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<{ readonly base: string; readonly head: string }> {
  const tips = await pullTips(context, repo, pull);
  if (tips.base === null || tips.head === null)
    throw new HttpError(
      "unprocessable",
      `branch ${tips.base === null ? pull.base : pull.head} no longer exists`,
    );
  return { base: tips.base, head: tips.head };
}

// A merge commit ready to land: the base moves from baseOid to newOid,
// whose objects not yet in the repository are `pack`.
export interface PlannedMerge {
  readonly baseOid: string;
  readonly headOid: string;
  readonly newOid: string;
  readonly pack: Uint8Array | undefined;
}

export interface MergeInput {
  readonly method: MergeMethod;
  readonly by: string;
  readonly title?: string;
  readonly message?: string;
}

// Whether the pull request may merge into the base as it is: the branch
// rules for this caller, then the reviews, checks and threads they demand.
// Answers the comparison, or the 409 naming what blocks it. A pull
// request already in its base (merged outside ore) is not refused for its
// blockers: planMerge reconciles it.
export async function mergeDecision(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  pull: PullRequestRecord,
  tips: { readonly base: string; readonly head: string },
): Promise<
  | {
      readonly kind: "ok";
      readonly comparison: Compared;
      // Who approved, among the approvals that counted.
      readonly approvers: readonly string[];
      // Whether only a rule's queueRole let this caller merge.
      readonly byQueueRole: boolean;
    }
  | { readonly kind: "refused"; readonly response: Response }
> {
  const baseRef = `refs/heads/${pull.base}`;
  const headRef = headRefOf(pull);
  const rules = await context.catalog.getBranchRules(repo);
  const update: RefCommand[] = [
    { ref: baseRef, oldOid: tips.base, newOid: tips.head, kind: "update" },
  ];
  const policy = { role, defaultBranch: repo.defaultBranch, rules };
  const refused = refusedCommands(update, policy).get(baseRef);
  // Below the rule's requiredRole, the merge queue may still land it for
  // a writer the rule's queueRole lets queue: with a human approval from
  // outside the writer's party, which decide counts below.
  const byQueueRole =
    refused !== undefined &&
    context.queued === true &&
    refusedCommands(update, { ...policy, queued: true }).get(baseRef) ===
      undefined;
  if (refused !== undefined && !byQueueRole)
    throw new HttpError("forbidden", refused);
  // The queue acts as the writer who queued: without them, no queueRole.
  const queuer = byQueueRole ? context.principal : undefined;
  if (byQueueRole && queuer === undefined)
    throw new HttpError("forbidden", refused ?? "requiredRole not met");
  const run = (
    await tipRuns(context, repo, [{ name: headRef, oid: tips.head }])
  ).get(headRef);
  const comparison = await withArtifacts(context, repo, (artifacts) =>
    compare(artifacts, tips.base, tips.head),
  );
  const decision = await decide(
    context,
    repo,
    pull,
    tips.base,
    tips.head,
    run?.status,
    {
      mergeBase: comparison.mergeBase,
      behindBy: comparison.behindBy,
      ...(queuer !== undefined ? { notFrom: partyOf(queuer.user) } : {}),
    },
  );
  // setBranchRules keeps a rule with queueRole from asking for no human
  // approval; checked again here, as the merge lands.
  if (byQueueRole && decision.requirements.humans < 1)
    throw new HttpError(
      "forbidden",
      `${pull.base} lets writers queue only with a human approval required`,
    );
  if (decision.blockers.length > 0 && comparison.ahead.length > 0)
    return {
      kind: "refused",
      response: json(
        {
          ...errorFields(
            "merge_blocked",
            `the pull request cannot merge yet: ${decision.blockers.map(describeBlocker).join("; ")}`,
            context.logger.requestId,
          ),
          blockers: decision.blockers,
        },
        409,
      ),
    };
  return { kind: "ok", comparison, approvers: decision.approvers, byQueueRole };
}

// The merge commit `input.method` makes of the pull request on the base
// as it is, once nothing blocks it. Refused (409) for blockers and for
// files changed on both branches; a pull request with nothing left to add
// is reconciled and refused with the reason.
export async function planMerge(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  pull: PullRequestRecord,
  tips: { readonly base: string; readonly head: string },
  input: MergeInput,
  // false for a merge preview: the commit as it would be made, whatever
  // blocks the merge itself.
  gated = true,
): Promise<
  | { readonly kind: "planned"; readonly plan: PlannedMerge }
  | { readonly kind: "refused"; readonly response: Response }
> {
  const { method, by, title, message } = input;
  const baseOid = tips.base;
  const headOid = tips.head;
  let comparison: Compared;
  if (gated) {
    const decided = await mergeDecision(context, repo, role, pull, tips);
    if (decided.kind === "refused") return decided;
    comparison = decided.comparison;
  } else
    comparison = await withArtifacts(context, repo, (artifacts) =>
      compare(artifacts, baseOid, headOid),
    );

  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    if (comparison.mergeBase === null)
      throw new HttpError("unprocessable", "the branches share no history");
    if (comparison.ahead.length === 0) return { kind: "already" as const };
    if (method === "fast-forward") {
      if (comparison.behindBy > 0)
        throw new HttpError(
          "conflict",
          `${pull.base} has ${comparison.behindBy} commit(s) ${pull.head} lacks; fast-forward is not possible`,
        );
      return { kind: "planned" as const, newOid: headOid, pack: undefined };
    }
    const [mergeBase, base, head] = await Promise.all([
      readCommitOrFail(artifacts, comparison.mergeBase),
      readCommitOrFail(artifacts, baseOid),
      readCommitOrFail(artifacts, headOid),
    ]);
    const merged =
      comparison.behindBy === 0
        ? { kind: "merged" as const, tree: head.treeHash, objects: [] }
        : await mergeTrees(
            artifacts,
            mergeBase.treeHash,
            base.treeHash,
            head.treeHash,
          );
    if (merged.kind === "conflict")
      return { kind: "conflict" as const, paths: merged.paths };
    if (merged.kind === "limit")
      throw new HttpError("unprocessable", "the trees are too large to merge");
    const committer = await identityOf(context, by, now);
    const subjects = [...comparison.ahead]
      .reverse()
      .map((entry) => `* ${entry.message.split("\n")[0] ?? ""}`);
    const object =
      method === "merge"
        ? await commitObject({
            tree: merged.tree,
            parents: [baseOid, headOid],
            author: committer,
            committer,
            message: `${title ?? `Merge pull request #${pull.number} from ${pull.head}`}\n\n${message ?? pull.title}`,
          })
        : await commitObject({
            tree: merged.tree,
            parents: [baseOid],
            author: await identityOf(
              context,
              pull.author,
              now,
              pull.author === by,
            ),
            committer,
            message: `${title ?? `${pull.title} (#${pull.number})`}\n\n${message ?? [pull.body, subjects.join("\n")].filter((part) => part.trim() !== "").join("\n\n")}`,
          });
    return {
      kind: "planned" as const,
      newOid: object.oid,
      pack: await packfile([...merged.objects, object]),
    };
  });

  if (planned.kind === "conflict")
    return {
      kind: "refused",
      response: json(
        {
          ...errorFields(
            "merge_conflict",
            `${planned.paths.length} file(s) changed on both branches; merge them locally`,
            context.logger.requestId,
          ),
          conflicts: planned.paths,
        },
        409,
      ),
    };
  if (planned.kind === "already") {
    const current = await withArtifacts(context, repo, (artifacts) =>
      reconcile(context, repo, artifacts, pull, {
        tips,
        comparison: {
          kind: "compared",
          mergeBase: headOid,
          ahead: [],
          behindBy: 0,
        },
      }),
    );
    throw new HttpError(
      "conflict",
      current.state === "merged"
        ? `${pull.head} is already in ${pull.base}; pull request #${current.number} is now merged`
        : `${pull.head} adds no commits to ${pull.base}; nothing to merge`,
    );
  }
  return {
    kind: "planned",
    plan: { baseOid, headOid, newOid: planned.newOid, pack: planned.pack },
  };
}

// How a merge lands: its method, whether the head branch goes, and for
// the merge queue who approved it (recorded on the merge and its event).
export interface MergeOptions {
  readonly method: MergeMethod;
  readonly deleteHeadBranch?: true;
  readonly queued?: {
    readonly approvedBy: readonly string[];
    readonly byQueueRole?: true;
  };
}

// Moves the base to the planned merge commit (refused, 409, if the base
// moved since) and records the pull request as merged: its event, the
// issues it closes, and the head branch deleted when asked.
export async function landMerge(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  by: string,
  pull: PullRequestRecord,
  plan: PlannedMerge,
  options: MergeOptions,
): Promise<Response> {
  const baseRef = `refs/heads/${pull.base}`;
  const { baseOid } = plan;
  // Turned into a draft, or closed, while the merge was planned: the
  // record is read again just before the base moves.
  const fresh = await context.catalog.getPull(repo, pull.number);
  if (fresh === null || fresh.state !== "open" || fresh.draft === true)
    throw new HttpError(
      "conflict",
      "the pull request changed while the merge was prepared; reload it and try again",
    );
  await applyAsPush(
    context,
    repo,
    role,
    by,
    { ref: baseRef, oldOid: baseOid, newOid: plan.newOid, kind: "update" },
    plan.pack,
    pull.author,
    false,
  );
  return finishMerge(context, repo, role, by, pull, plan, options);
}

// Records a pull request whose merge commit is on its base as merged:
// its event, the issues it closes, and the head branch deleted when
// asked. The merge queue calls it for each pull request of a batch once
// the branch moved past all of them.
export async function finishMerge(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  by: string,
  pull: PullRequestRecord,
  plan: PlannedMerge,
  options: MergeOptions,
): Promise<Response> {
  const headRef = headRefOf(pull);
  const { baseOid, headOid } = plan;
  const merged = await context.catalog.updatePull(
    repo,
    pull.number,
    (current) => ({
      ...withoutDraft(current),
      state: "merged",
      merge: {
        at: new Date().toISOString(),
        by,
        method: options.method,
        commit: plan.newOid,
        head: headOid,
        base: baseOid,
        ...(options.queued !== undefined ? { queued: options.queued } : {}),
      },
    }),
  );
  await emit(
    context,
    repo,
    merged,
    "merged",
    by,
    options.queued !== undefined ? { queued: options.queued } : {},
  );
  await releasePreview(context, repo, merged, true);
  await closeLinkedIssues(
    context.env,
    context.catalog,
    context.logger,
    repo,
    merged,
    by,
  );

  let headBranchDeleted: boolean | undefined;
  let headBranchError: string | undefined;
  let retargeted: number[] = [];
  if (options.deleteHeadBranch === true && pull.headRepo !== undefined) {
    // The branch is the fork's to delete, not this repository's.
    headBranchDeleted = false;
    headBranchError = "the head branch is in a fork";
  } else if (options.deleteHeadBranch === true) {
    try {
      await applyAsPush(context, repo, role, by, {
        ref: headRef,
        oldOid: headOid,
        newOid: "0".repeat(40),
        kind: "delete",
      });
      headBranchDeleted = true;
    } catch (error) {
      headBranchDeleted = false;
      headBranchError = error instanceof Error ? error.message : String(error);
    }
    // Pull requests stacked on this one move onto its base once the
    // branch they proposed into is gone; a branch that stays moves none.
    if (headBranchDeleted)
      retargeted = await retargetStacked(context, repo, merged, by);
  }
  return json({
    ...listed(merged),
    ...(headBranchDeleted !== undefined ? { headBranchDeleted } : {}),
    ...(headBranchError !== undefined ? { headBranchError } : {}),
    ...(retargeted.length > 0 ? { retargeted } : {}),
  });
}
