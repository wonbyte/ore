// Keeps the code index (src/search/code.ts) in step with each repository's
// default branch.
//
// A push to the default branch, a repository search that finds the index
// behind, or the operator's backfill asks for a sync: a "code-index"
// message on the PUSH_EVENTS queue, or a direct call from the settled
// step. A sync takes the repository's lease (one writer at a time), reads
// the branch's head, and plans what to write toward it:
// - from the commit the index was last written toward, the files that
//   changed (a bounded tree diff), applied to the build being written;
// - else, or when the diff is too large, every file of the head's tree,
//   as a new build that replaces the served one once it is complete.
// Then it reads and writes at most PASS_FILES files (PASS_BYTES in all)
// from the pending list; while files remain, it sends itself another
// message. A sync that finds the lease taken sends one a minute later.
//
// Each change is fenced by the lease (src/search/code.ts): a sync that
// outlived its lease stops at its next change (LeaseLost) and changes
// nothing once another has taken it. specs/codeindex.spock models the
// sync and the searches, and checks that only the lease's holder changes
// the index, that a served commit's build holds that commit, and that a
// search never reads a build in the middle of a change.
//
// Failures are logged; the next push or search asks again.

import type { Catalog } from "../catalog/catalog";
import type { RepoRecord } from "../catalog/model";
import { artifactsErrorCode } from "../artifacts/errors";
import { diffTrees, textLines } from "../git/diff";
import { listRefs, upstreamToken } from "../git/upstream";
import { log, requestLogger } from "../log";
import {
  addPending,
  claimLease,
  countFiles,
  deleteCodeFiles,
  dropBuild,
  dropCodeRepo,
  getCodeState,
  LeaseLost,
  putCodeFiles,
  releaseLease,
  takePending,
  updateCodeState,
  type CodeFile,
} from "../search/code";
import type { OreEvent } from "./hooks";
import { isPushEvent } from "./push";

// Files and trees a repository's index takes at most; files over
// MAX_INDEX_FILE_BYTES, and binary ones, are indexed by path alone.
export const MAX_INDEX_FILES = 20_000;
export const MAX_INDEX_TREES = 3_000;
export const MAX_INDEX_FILE_BYTES = 256 * 1024;
// One pass: files read and bytes held, well inside a queue invocation's
// subrequests and memory.
export const PASS_FILES = 300;
const PASS_BYTES = 16 * 1024 * 1024;
// Files read at once, and written per D1 batch.
const PARALLEL = 4;
const WRITE_BATCH = 8;
// How long a writer holds a repository; a crashed one's lease runs out.
const LEASE_MS = 5 * 60_000;
// A sync that finds the lease taken asks again this much later.
const BUSY_DELAY_SECONDS = 60;

export interface CodeIndexMessage {
  readonly type: "code-index";
  readonly owner: string;
  readonly repo: string;
  readonly generation: string;
}

export function isCodeIndexMessage(value: unknown): value is CodeIndexMessage {
  if (typeof value !== "object" || value === null) return false;
  const message = value as Record<string, unknown>;
  return (
    message["type"] === "code-index" &&
    typeof message["owner"] === "string" &&
    typeof message["repo"] === "string" &&
    typeof message["generation"] === "string"
  );
}

export type SyncOutcome = "done" | "more" | "busy" | "gone";

// A tree, a symbolic link or a submodule is not a file to index.
const isTree = (mode: string) => mode === "40000" || mode === "040000";
const isFile = (mode: string) =>
  !isTree(mode) && mode !== "120000" && mode !== "160000";

// The default branch's head, or null when it has none.
async function branchHead(
  env: Env,
  ctx: ExecutionContext,
  repo: RepoRecord,
): Promise<string | null> {
  const deps = { env, ctx, logger: requestLogger(crypto.randomUUID()) };
  const ref = `refs/heads/${repo.defaultBranch}`;
  const token = await upstreamToken(repo, "read", deps);
  const refs = await listRefs(repo, token, [ref], deps);
  return refs.find((found) => found.name === ref)?.oid ?? null;
}

// Every regular file of a tree, in path order, within the bounds.
async function allFiles(
  artifacts: ArtifactsRepo,
  root: string,
): Promise<{ files: CodeFile[]; truncated: boolean }> {
  const files: CodeFile[] = [];
  let trees = 0;
  let truncated = false;
  const visit = async (tree: string, prefix: string): Promise<void> => {
    if (truncated) return;
    if (trees >= MAX_INDEX_TREES) {
      truncated = true;
      return;
    }
    trees += 1;
    const entries = await artifacts.readTree(tree);
    if (entries === null) throw new Error(`tree ${tree} could not be read`);
    const sorted = [...entries].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of sorted) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (isTree(entry.mode)) await visit(entry.hash, path);
      else if (isFile(entry.mode)) {
        if (files.length >= MAX_INDEX_FILES) {
          truncated = true;
          return;
        }
        files.push({ path, oid: entry.hash });
      }
      if (truncated) return;
    }
  };
  await visit(root, "");
  return { files, truncated };
}

async function treeOf(artifacts: ArtifactsRepo, commit: string) {
  const found = await artifacts.readCommit(commit);
  if (found === null) throw new Error(`commit ${commit} could not be read`);
  return found.treeHash;
}

// The text a file is indexed with: empty for a binary or large one (its
// path still is).
async function readText(
  artifacts: ArtifactsRepo,
  oid: string,
): Promise<{ content: string; bytes: number }> {
  let blob: Blob | null;
  try {
    blob = await artifacts.readBlob(oid);
  } catch (error) {
    if (artifactsErrorCode(error) === "MEMORY_LIMIT")
      return { content: "", bytes: 0 };
    throw error;
  }
  if (blob === null) throw new Error(`blob ${oid} could not be read`);
  if (blob.size > MAX_INDEX_FILE_BYTES) return { content: "", bytes: 0 };
  const text = textLines(new Uint8Array(await blob.arrayBuffer()));
  return {
    content: text === null ? "" : text.lines.join("\n"),
    bytes: blob.size,
  };
}

// Brings one repository's index a pass closer to its default branch.
export async function syncCodeIndex(
  env: Env,
  ctx: ExecutionContext,
  catalog: Catalog,
  target: { owner: string; repo: string; generation: string },
  now: () => number = Date.now,
): Promise<SyncOutcome> {
  const db = env.SEARCH;
  if (db === undefined) return "done";
  const repo = await catalog.findRepo(
    target.owner,
    target.repo,
    target.generation,
  );
  if (
    repo === null ||
    repo.generation !== target.generation ||
    repo.state !== "active"
  ) {
    await dropCodeRepo(db, target.generation);
    return "gone";
  }
  const generation = repo.generation;
  const lease = await claimLease(db, repo, now(), now() + LEASE_MS);
  if (lease === null) return "busy";
  let outcome: SyncOutcome = "done";
  try {
    const head = await branchHead(env, ctx, repo);
    if (head === null) {
      // Nothing to search: an empty repository, or no default branch.
      await dropCodeRepo(db, generation, lease);
      return "gone";
    }
    const state = await getCodeState(db, generation);
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    let writing = state?.writing ?? null;
    // A plan is recorded in three steps: the target is cleared (the
    // build being written is in flux), the build is changed, and the
    // target is set. A plan cut short leaves no target, so the next sync
    // plans a new build from scratch rather than diffing onto a build
    // that does not match any commit. A change in place to the served
    // build also clears its commit, until the swap: should this sync
    // stop before then and the next plan a new build, the served build,
    // part changed, claims no commit.
    if (state?.target !== head) {
      const newTree = await treeOf(artifacts, head);
      let planned = false;
      if (writing !== null && state?.target != null) {
        const diff = await diffTrees(
          artifacts,
          await treeOf(artifacts, state.target),
          newTree,
        );
        if (!diff.truncated) {
          await updateCodeState(
            db,
            lease,
            {
              target: null,
              ...(writing === state.build ? { commit: null } : {}),
            },
            now(),
          );
          const gone: string[] = [];
          const changed: CodeFile[] = [];
          for (const file of diff.files)
            if (
              file.newOid !== undefined &&
              file.newMode !== undefined &&
              isFile(file.newMode)
            )
              changed.push({ path: file.path, oid: file.newOid });
            else gone.push(file.path);
          await deleteCodeFiles(db, lease, writing, gone);
          await addPending(db, lease, writing, changed);
          planned = true;
        }
      }
      if (!planned) {
        // A new build beside the served one; a half-written one goes,
        // once the state no longer names it.
        const stale =
          writing !== null && writing !== state?.build ? writing : null;
        writing = crypto.randomUUID();
        await updateCodeState(db, lease, { writing, target: null }, now());
        if (stale !== null) await dropBuild(db, lease, stale);
        const { files, truncated } = await allFiles(artifacts, newTree);
        await addPending(db, lease, writing, files);
        await updateCodeState(
          db,
          lease,
          { writingTruncated: truncated },
          now(),
        );
      }
      await updateCodeState(db, lease, { target: head }, now());
    }
    if (writing === null) return "done";

    // One pass over the pending files.
    const pending = await takePending(db, generation, writing, PASS_FILES);
    let bytes = 0;
    let next = 0;
    while (next < pending.length && bytes < PASS_BYTES) {
      const chunk = pending.slice(next, next + WRITE_BATCH);
      next += chunk.length;
      const read: (CodeFile & { content: string })[] = [];
      for (let at = 0; at < chunk.length; at += PARALLEL) {
        const texts = await Promise.all(
          chunk
            .slice(at, at + PARALLEL)
            .map((file) => readText(artifacts, file.oid)),
        );
        texts.forEach((text, i) => {
          bytes += text.bytes;
          read.push({ ...chunk[at + i]!, content: text.content });
        });
      }
      await putCodeFiles(db, lease, writing, read);
    }
    if ((await takePending(db, generation, writing, 1)).length > 0) {
      outcome = "more";
      return outcome;
    }
    // Complete: the build serves, reflecting the commit it was written
    // toward; the one it replaces goes.
    const current = await getCodeState(db, generation);
    const files = await countFiles(db, generation, writing);
    await updateCodeState(
      db,
      lease,
      {
        build: writing,
        commit: current?.target ?? head,
        files,
        // A new build brings its own; an update in place keeps the old.
        ...(current?.build !== writing
          ? { truncated: current?.writingTruncated ?? false }
          : {}),
      },
      now(),
    );
    if (current?.build != null && current.build !== writing)
      await dropBuild(db, lease, current.build);
    return outcome;
  } catch (error) {
    // Another sync took the lease after this one's ran out: it carries
    // on. Or the repository went, and its index with it.
    if (error instanceof LeaseLost) {
      log(
        error.gone ? "info" : "warn",
        error.gone ? "code_index.dropped" : "code_index.lease_lost",
        {
          owner: target.owner,
          repo: target.repo,
        },
      );
      return "done";
    }
    throw error;
  } finally {
    await releaseLease(db, lease, now()).catch(() => {});
  }
}

// Asks for a sync on the queue, now or after a delay.
export async function requestCodeIndex(
  env: Env,
  repo: { owner: string; name: string; generation: string },
  delaySeconds?: number,
): Promise<void> {
  if (env.SEARCH === undefined) return;
  const message: CodeIndexMessage = {
    type: "code-index",
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
  };
  await env.PUSH_EVENTS.send(
    message,
    delaySeconds === undefined ? undefined : { delaySeconds },
  );
}

// One sync, and another asked for while it is not finished. Never throws.
export async function runCodeIndex(
  env: Env,
  ctx: ExecutionContext,
  catalog: Catalog,
  target: { owner: string; repo: string; generation: string },
): Promise<void> {
  try {
    const outcome = await syncCodeIndex(env, ctx, catalog, target);
    if (outcome === "more" || outcome === "busy")
      await requestCodeIndex(
        env,
        {
          owner: target.owner,
          name: target.repo,
          generation: target.generation,
        },
        outcome === "busy" ? BUSY_DELAY_SECONDS : undefined,
      );
  } catch (error) {
    log("error", "code_index.failed", {
      owner: target.owner,
      repo: target.repo,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// The settled step: a sync asked for on the queue for each repository
// whose default branch a push moved (one per repository, however many
// pushes), so the webhooks after it wait on no index.
export async function recordCodeIndex(
  env: Env,
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  if (env.SEARCH === undefined) return;
  const targets = new Map<
    string,
    { owner: string; repo: string; generation: string; ref: string }
  >();
  for (const event of events)
    if (isPushEvent(event) && event.ref.startsWith("refs/heads/"))
      targets.set(`${event.generation}\n${event.ref}`, {
        owner: event.owner,
        repo: event.repo,
        generation: event.generation,
        ref: event.ref,
      });
  for (const target of targets.values()) {
    try {
      const repo = await catalog.findRepo(
        target.owner,
        target.repo,
        target.generation,
      );
      // Other branches are not indexed; a repository that is gone is
      // dropped by the sync.
      if (repo !== null && target.ref !== `refs/heads/${repo.defaultBranch}`)
        continue;
      await requestCodeIndex(env, {
        owner: target.owner,
        name: target.repo,
        generation: target.generation,
      });
    } catch (error) {
      log("error", "code_index.request_failed", {
        owner: target.owner,
        repo: target.repo,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
