// Pull requests from forks: the head branch lives in another repository
// (a fork of this one), so its commits are copied into this repository
// under refs/pull/<number>/head, as GitHub does, and everything that
// reads a pull request's head reads that ref. The copy is brought up to
// date whenever an open pull request is read, so a push to the fork's
// branch shows on the next view.

import type { PullRequestRecord, RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import {
  applyRefCommand,
  fetchPack,
  isStaleRefRefusal,
  listRefs,
  upstreamToken,
} from "../git/upstream";
import type { ApiContext } from "./handlers";
import { exactRefs } from "./refs";

// The most a copy may bring over: a fork's new commits are usually small,
// but a fork that shares no commit with the base sends its whole history.
export const MAX_FORK_PACK_BYTES = 50 * 1024 * 1024;
// Base branch tips offered as commits the base already has.
const MAX_HAVES = 256;
const ZERO = "0".repeat(40);

export function pullHeadRef(number: number): string {
  return `refs/pull/${number}/head`;
}

// The ref a pull request's head is read from in this repository.
export function headRefOf(pull: PullRequestRecord): string {
  return pull.headRepo === undefined
    ? `refs/heads/${pull.head}`
    : pullHeadRef(pull.number);
}

// The fork a pull request proposes from, if it still exists and is active.
export async function headRepoOf(
  context: ApiContext,
  pull: PullRequestRecord,
): Promise<RepoRecord | null> {
  const from = pull.headRepo;
  if (from === undefined) return null;
  const fork = await context.catalog.findRepo(
    from.owner,
    from.name,
    from.generation,
  );
  return fork !== null &&
    fork.generation === from.generation &&
    fork.state === "active"
    ? fork
    : null;
}

// Copies `branch` of `fork` into `repo` at `ref`: its objects, when
// `repo` lacks the commit, then the ref. Answers the commit, or null when
// the branch does not exist. A concurrent copy of the same commit counts
// as success.
export async function copyBranch(
  context: ApiContext,
  repo: RepoRecord,
  fork: RepoRecord,
  branch: string,
  ref: string,
): Promise<string | null> {
  const branchRef = `refs/heads/${branch}`;
  const [tipRefs, currentRefs] = await Promise.all([
    exactRefs(context, fork, [branchRef]),
    exactRefs(context, repo, [ref]),
  ]);
  const tip = tipRefs.get(branchRef)?.oid ?? null;
  if (tip === null) return null;
  const current = currentRefs.get(ref)?.oid ?? null;
  if (current === tip) return tip;
  let pack: Uint8Array | undefined;
  using artifacts = await context.env.ARTIFACTS.get(repo.artifactsName);
  if ((await artifacts.readCommit(tip)) === null) {
    const heads = await listRefs(
      repo,
      await upstreamToken(repo, "read", context),
      ["refs/heads/"],
      context,
    );
    const haves = [...new Set(heads.map((head) => head.oid))].slice(
      0,
      MAX_HAVES,
    );
    pack = await fetchPack(
      fork,
      await upstreamToken(fork, "read", context),
      tip,
      haves,
      context,
      MAX_FORK_PACK_BYTES,
    );
  }
  const result = await applyRefCommand(
    repo,
    await upstreamToken(repo, "write", context),
    {
      ref,
      oldOid: current ?? ZERO,
      newOid: tip,
      kind: current === null ? "create" : "update",
    },
    context,
    pack,
  );
  if (!result.ok) {
    if (isStaleRefRefusal(result.reason)) {
      const now = (await exactRefs(context, repo, [ref])).get(ref)?.oid;
      if (now === tip) return tip;
    }
    throw new HttpError(
      "upstream_error",
      "could not copy the fork's commits",
      {},
      result.reason,
    );
  }
  return tip;
}

// Deletes a ref ore made for itself; a ref already gone is fine.
export async function dropRef(
  context: ApiContext,
  repo: RepoRecord,
  ref: string,
  oid: string,
): Promise<void> {
  const result = await applyRefCommand(
    repo,
    await upstreamToken(repo, "write", context),
    { ref, oldOid: oid, newOid: ZERO, kind: "delete" },
    context,
  );
  if (!result.ok && !isStaleRefRefusal(result.reason))
    context.logger.warn("pulls.ref_cleanup_failed", {
      owner: repo.owner,
      repo: repo.name,
      ref,
      reason: result.reason,
    });
}

// The head commit of a pull request from a fork, as this repository has
// it. An open one is copied up to date from the fork first; a closed or
// merged one, or one whose fork or branch is gone, keeps what was last
// copied (null if nothing was).
export async function forkHead(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<string | null> {
  const ref = pullHeadRef(pull.number);
  const copied = async () =>
    (await exactRefs(context, repo, [ref])).get(ref)?.oid ?? null;
  if (pull.state !== "open") return copied();
  const fork = await headRepoOf(context, pull);
  // The fork or its branch is gone: the head is gone, as for a deleted
  // branch.
  if (fork === null) return null;
  try {
    return await copyBranch(context, repo, fork, pull.head, ref);
  } catch (error) {
    // A copy that fails (too large, storage trouble) leaves the pull
    // request on what was copied before, rather than unreadable.
    context.logger.warn("pulls.fork_head_copy_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      message: error instanceof Error ? error.message : String(error),
    });
    return copied();
  }
}
