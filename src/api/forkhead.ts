// Pull requests from forks: the head branch lives in another repository
// (a fork of this one), so its commits are copied into this repository
// under refs/pull/<number>/head, as GitHub does, and everything that
// reads a pull request's head reads that ref. The copy is brought up to
// date whenever an open pull request is read, so a push to the fork's
// branch shows on the next view.

import type { PullRequestRecord, RepoRecord } from "../catalog/model";
import { roleAtLeast } from "../git/policy";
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

// Fork tips whose copy failed lately (too large, storage trouble), so
// that reads do not fetch them again and again: per isolate, best effort.
const FAILED_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED = 500;
const failed = new Map<string, { tip: string; until: number }>();
// Copies already made while answering a request: one page reads a pull
// request's head several times.
const copies = new WeakMap<Request, Map<string, Promise<string | null>>>();

// Whether pushes to the fork may still be copied in: its author can still
// push to it and still read this repository (an author removed from a
// private repository must not keep writing into it through an open pull
// request), and the fork is no less visible than this repository (a
// private fork's later commits must not land in a public repository on
// someone else's read).
async function mayRefresh(
  context: ApiContext,
  repo: RepoRecord,
  fork: RepoRecord,
  author: string,
): Promise<boolean> {
  if (repo.visibility === "public" && fork.visibility !== "public")
    return false;
  const user = await context.catalog.getUser(author);
  if (user === null) return false;
  const [onFork, onBase] = await Promise.all([
    context.catalog.resolveRole(fork, user),
    context.catalog.resolveRole(repo, user),
  ]);
  return roleAtLeast(onFork, "write") && roleAtLeast(onBase, "read");
}

// The head commit of a pull request from a fork, as this repository has
// it. An open one is copied up to date from the fork first, while its
// author may still push there; a closed or merged one, or one whose fork
// or branch is gone, keeps what was last copied (null if nothing was).
export function forkHead(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<string | null> {
  const key = `${repo.generation}/${pull.number}/${pull.state}`;
  let made = copies.get(context.request);
  if (made === undefined) {
    made = new Map();
    copies.set(context.request, made);
  }
  const known = made.get(key);
  if (known !== undefined) return known;
  const result = refreshedHead(context, repo, pull);
  made.set(key, result);
  return result;
}

async function refreshedHead(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<string | null> {
  const ref = pullHeadRef(pull.number);
  const copied = async () =>
    (await exactRefs(context, repo, [ref])).get(ref)?.oid ?? null;
  // An archived repository takes no writes, this copy included: its pull
  // requests stay on what was copied before it was archived.
  if (pull.state !== "open" || repo.archived !== undefined) return copied();
  const fork = await headRepoOf(context, pull);
  if (fork === null || !(await mayRefresh(context, repo, fork, pull.author)))
    return copied();
  const key = `${repo.generation}/${pull.number}`;
  const last = failed.get(key);
  try {
    if (last !== undefined && last.until > Date.now()) {
      const branchRef = `refs/heads/${pull.head}`;
      const tip = (await exactRefs(context, fork, [branchRef])).get(
        branchRef,
      )?.oid;
      if (tip === last.tip) return copied();
    }
    return (await copyBranch(context, repo, fork, pull.head, ref)) ?? copied();
  } catch (error) {
    // A copy that fails leaves the pull request on what was copied
    // before, rather than unreadable; the same tip is not tried again for
    // a while.
    const branchRef = `refs/heads/${pull.head}`;
    const tip = await exactRefs(context, fork, [branchRef])
      .then((refs) => refs.get(branchRef)?.oid)
      .catch(() => undefined);
    if (tip !== undefined) {
      if (failed.size >= MAX_FAILED) failed.delete(failed.keys().next().value!);
      failed.set(key, { tip, until: Date.now() + FAILED_TTL_MS });
    }
    context.logger.warn("pulls.fork_head_copy_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      message: error instanceof Error ? error.message : String(error),
    });
    return copied();
  }
}
