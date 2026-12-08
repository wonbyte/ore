// Stacked pull requests (docs/how-it-works.md, "Stacked pull requests"): a
// pull request may propose into another one's head branch, so a large
// change lands as a stack of small ones, each reviewed alone. The pull
// request page shows the stack (what it is stacked on, and what is
// stacked on it), and when one merges and its head branch is deleted,
// those stacked on it are moved onto the branch it merged into: the stack
// carries on instead of losing its base.

import type { Catalog } from "../catalog/catalog";
import type { OpenPull, PullRequestRecord, RepoRecord } from "../catalog/model";
import { isHttpError } from "../errors";
import { log } from "../log";
import { leftQueue } from "./automerge";
import type { ApiContext } from "./handlers";
import { forkHead } from "./forkhead";
import { checkProposal, emit } from "./pulls";

// Pull requests shown each way from the one viewed.
export const MAX_STACK = 10;
// Pull requests moved onto the new base when one merges.
export const MAX_RETARGET = 100;

export interface StackPull {
  readonly number: number;
  readonly title: string;
  readonly base: string;
  readonly draft?: true;
}

export interface Stack {
  // What the pull request is stacked on, the bottom of the stack first:
  // the open pull request whose head branch is its base, and so on down.
  readonly below: readonly StackPull[];
  // Open pull requests whose base is its head branch.
  readonly above: readonly StackPull[];
}

// The stack an open pull request is part of, or null when it is part of
// none. Only this repository's branches stack: a head branch in a fork is
// no base here. Nor is the default branch: a pull request from it (into a
// release branch, say) is not one that those into it are stacked on.
export async function stackOf(
  catalog: Catalog,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<Stack | null> {
  if (pull.state !== "open") return null;
  const index = await catalog.openPullIndex(repo);
  const seen = new Set([pull.number]);
  const below: number[] = [];
  let base = pull.base;
  while (below.length < MAX_STACK) {
    // Two open pull requests may share a head (into different bases):
    // the first opened is taken.
    const parent = lowest(
      index.filter(
        (entry) =>
          entry.headRepo === undefined &&
          entry.head === base &&
          entry.head !== repo.defaultBranch &&
          !seen.has(entry.number),
      ),
    );
    if (parent === undefined) break;
    seen.add(parent.number);
    below.unshift(parent.number);
    base = parent.base;
  }
  const above =
    pull.headRepo !== undefined || pull.head === repo.defaultBranch
      ? []
      : index
          .filter(
            (entry) => entry.base === pull.head && !seen.has(entry.number),
          )
          .map((entry) => entry.number)
          .sort((a, b) => a - b)
          .slice(0, MAX_STACK);
  if (below.length === 0 && above.length === 0) return null;
  const read = async (numbers: readonly number[]) =>
    (await Promise.all(numbers.map((n) => catalog.getPull(repo, n))))
      .filter(
        (record): record is PullRequestRecord =>
          record !== null && record.state === "open",
      )
      .map((record): StackPull => ({
        number: record.number,
        title: record.title,
        base: record.base,
        ...(record.draft === true ? { draft: true as const } : {}),
      }));
  const [readBelow, readAbove] = await Promise.all([read(below), read(above)]);
  if (readBelow.length === 0 && readAbove.length === 0) return null;
  return { below: readBelow, above: readAbove };
}

function lowest(entries: readonly OpenPull[]): OpenPull | undefined {
  let found: OpenPull | undefined;
  for (const entry of entries)
    if (found === undefined || entry.number < found.number) found = entry;
  return found;
}

// Moves the open pull requests proposing into `merged`'s head branch onto
// the branch it merged into, as an edit by `by`. Called once it merged
// and its head branch was deleted, so a branch that stays (refused
// deletion, or kept) moves nothing. A pull request is moved only when its
// head still has commits the new base lacks, as a change of base by hand
// is (checkProposal); one that has none, or that the catalog will not move
// (another open one already proposes the same head into that base), keeps
// its base and is logged. Never throws: the merge has happened. Returns
// the numbers moved.
export async function retargetStacked(
  context: ApiContext,
  repo: RepoRecord,
  merged: PullRequestRecord,
  by: string,
): Promise<number[]> {
  if (merged.headRepo !== undefined) return [];
  const from = merged.head;
  const to = merged.base;
  const failed = (number: number | null, error: unknown) =>
    log(isHttpError(error) ? "warn" : "error", "pull.retarget_failed", {
      owner: repo.owner,
      repo: repo.name,
      ...(number !== null ? { number } : {}),
      message: error instanceof Error ? error.message : String(error),
    });
  let children: number[];
  try {
    children = (await context.catalog.openPullIndex(repo))
      .filter(
        (entry) =>
          entry.base === from &&
          entry.number !== merged.number &&
          // Its head is the new base itself: it cannot propose into it.
          !(entry.headRepo === undefined && entry.head === to),
      )
      .map((entry) => entry.number)
      .sort((a, b) => a - b)
      .slice(0, MAX_RETARGET);
  } catch (error) {
    failed(null, error);
    return [];
  }
  const moved: number[] = [];
  for (const number of children) {
    let before: PullRequestRecord | undefined;
    let updated: PullRequestRecord;
    try {
      const child = await context.catalog.getPull(repo, number);
      if (child === null || child.state !== "open" || child.base !== from)
        continue;
      const trackedHead = await checkProposal(
        context,
        repo,
        to,
        child.head,
        child.headRepo === undefined
          ? undefined
          : await forkHead(context, repo, child),
      );
      updated = await context.catalog.updatePull(repo, number, (current) => {
        before = undefined;
        if (current.state !== "open" || current.base !== from) return current;
        before = current;
        return { ...current, base: to, trackedHead };
      });
    } catch (error) {
      failed(number, error);
      continue;
    }
    if (before === undefined) continue;
    const was: PullRequestRecord = before;
    moved.push(number);
    try {
      await emit(context, repo, updated, "edited", by);
    } catch (error) {
      failed(number, error);
    }
    // A base change ends auto-merge (catalog.updatePull): the writer who
    // asked meant the old base. It leaves the old base's queue whatever
    // the event did.
    if (was.autoMerge !== undefined && updated.autoMerge === undefined)
      try {
        await emit(context, repo, updated, "auto_merge_disabled", "").catch(
          (error: unknown) => failed(number, error),
        );
        await leftQueue(context, repo, was);
      } catch (error) {
        failed(number, error);
      }
  }
  return moved;
}
