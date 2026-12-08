// Applying suggestions: the replacement lines that review findings carry
// become one commit on the pull request's head branch, and their threads
// are resolved. An agent that is asked for a change can then apply
// another agent's fix without a checkout, and a person can accept a batch
// of them in one call.
//
// A suggestion replaces the line its thread is on (lines joined with the
// file's own line ending; an empty suggestion deletes the line). It
// applies when the file is as it was at the commit the thread was opened
// on: if a later push changed that file, the line may have moved, and the
// suggestion is refused as outdated. The commit is written by ore, with
// the caller as author and the suggestions' authors as co-authors, and is
// pushed through the head branch's rules like any write to it.

import {
  MAX_PULL_BODY_BYTES,
  MAX_SUGGESTIONS_PER_COMMIT,
  type RepoRecord,
  type ThreadRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { refuseSecrets } from "./secretscanning";
import type { FileEdit } from "../git/secretscan";
import { MAX_PATCH_FILE_BYTES } from "../git/diff";
import { FILE_MODES, lookup, replaceFiles, replaceLines } from "../git/edit";
import { commit as commitObject, gitObject, packfile } from "../git/objects";
import { json, readJson } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import {
  branchTips,
  emit,
  identityOf,
  loadPull,
  readCommitOrFail,
  withArtifacts,
} from "./pulls";
import { applyAsPush } from "./refs";

function parseThreadIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_SUGGESTIONS_PER_COMMIT ||
    !value.every((id) => typeof id === "string" && /^[0-9a-f]{1,32}$/.test(id))
  )
    throw new HttpError(
      "unprocessable",
      `threads must list 1 to ${MAX_SUGGESTIONS_PER_COMMIT} thread ids`,
    );
  const ids = value as string[];
  if (new Set(ids).size !== ids.length)
    throw new HttpError("unprocessable", "threads lists a thread twice");
  return ids;
}

type Suggestion = ThreadRecord & {
  readonly path: string;
  readonly line: number;
  readonly suggestion: string;
};

function isApplicable(thread: ThreadRecord): thread is Suggestion {
  return (
    thread.suggestion !== undefined &&
    thread.path !== undefined &&
    thread.line !== undefined &&
    (thread.side ?? "new") === "new"
  );
}

async function coAuthors(
  context: ApiContext,
  logins: readonly string[],
  by: string,
): Promise<string[]> {
  const trailers: string[] = [];
  for (const login of [...new Set(logins)].filter((entry) => entry !== by)) {
    const identity = await identityOf(context, login, 0);
    if (identity.email !== "")
      trailers.push(`Co-authored-by: ${identity.name} <${identity.email}>`);
  }
  return trailers;
}

export const applySuggestions: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to apply suggestions");
  const by = principal.user.login;
  const pull = await loadPull(context, repo);
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
  const body = await readJson<Record<string, unknown>>(context.request);
  const ids = parseThreadIds(body["threads"]);
  const message = body["message"];
  if (
    message !== undefined &&
    (typeof message !== "string" ||
      message.trim() === "" ||
      new TextEncoder().encode(message).byteLength > MAX_PULL_BODY_BYTES)
  )
    throw new HttpError(
      "unprocessable",
      `message must be non-empty text of at most ${MAX_PULL_BODY_BYTES} bytes`,
    );

  if (pull.headRepo !== undefined)
    throw new HttpError(
      "unprocessable",
      "suggestions cannot be applied to a head branch in a fork",
    );
  const threads: Suggestion[] = [];
  for (const id of ids) {
    const thread = await context.catalog.getThread(repo, pull.number, id);
    if (thread === null)
      throw new HttpError("not_found", `thread ${id} not found`);
    if (!isApplicable(thread))
      throw new HttpError(
        "unprocessable",
        `thread ${id} has no suggestion for a line on the head side`,
      );
    if (thread.applied !== undefined)
      throw new HttpError(
        "conflict",
        `thread ${id} was already applied in ${thread.applied.commit}`,
      );
    threads.push(thread);
  }

  const tips = await branchTips(context, repo, pull.base, pull.head);
  if (tips.head === null)
    throw new HttpError(
      "unprocessable",
      `head branch ${pull.head} no longer exists`,
    );
  const head = tips.head;
  const now = Math.floor(Date.now() / 1000);

  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const headCommit = await readCommitOrFail(artifacts, head);
    const byPath = new Map<string, Suggestion[]>();
    for (const thread of threads)
      byPath.set(thread.path, [...(byPath.get(thread.path) ?? []), thread]);
    const blobs = [];
    const edits = new Map<string, string>();
    const scanned: FileEdit[] = [];
    const trees = new Map<string, string>([[head, headCommit.treeHash]]);
    const treeOf = async (oid: string): Promise<string> => {
      const known = trees.get(oid);
      if (known !== undefined) return known;
      const tree = (await readCommitOrFail(artifacts, oid)).treeHash;
      trees.set(oid, tree);
      return tree;
    };
    for (const [path, group] of byPath) {
      const entry = await lookup(artifacts, headCommit.treeHash, path);
      if (entry === null || !FILE_MODES.has(entry.mode))
        throw new HttpError(
          "unprocessable",
          `${path} is not a regular file on ${pull.head}`,
        );
      for (const thread of group) {
        if (thread.commit === head) continue;
        const then = await lookup(artifacts, await treeOf(thread.commit), path);
        if (then?.hash !== entry.hash)
          throw new HttpError(
            "conflict",
            `the suggestion in thread ${thread.id} is outdated: ${path} changed since ${thread.commit.slice(0, 12)}`,
          );
      }
      const blob = await artifacts.readBlob(entry.hash);
      if (blob === null)
        throw new HttpError(
          "upstream_error",
          "repository storage could not read a file",
        );
      if (blob.size > MAX_PATCH_FILE_BYTES)
        throw new HttpError(
          "unprocessable",
          `${path} is larger than ${MAX_PATCH_FILE_BYTES} bytes; apply this suggestion locally`,
        );
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.includes(0))
        throw new HttpError("unprocessable", `${path} is a binary file`);
      let edited: Uint8Array;
      try {
        edited = replaceLines(
          bytes,
          group.map((thread) => ({
            line: thread.line,
            text: thread.suggestion === "" ? null : thread.suggestion,
          })),
        );
      } catch (error) {
        throw new HttpError(
          "unprocessable",
          `${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const object = await gitObject("blob", edited);
      if (object.oid === entry.hash) continue;
      blobs.push(object);
      edits.set(path, object.oid);
      scanned.push({ path, oldOid: entry.hash, bytes: edited });
    }
    if (edits.size === 0)
      throw new HttpError(
        "unprocessable",
        "the suggestions change nothing: the lines already read that way",
      );
    await refuseSecrets(context, repo, artifacts, scanned);
    const rewritten = await replaceFiles(artifacts, headCommit.treeHash, edits);
    const identity = await identityOf(context, by, now);
    const trailers = await coAuthors(
      context,
      threads.map((thread) => thread.author),
      by,
    );
    const subject =
      threads.length === 1
        ? `Apply suggestion from ${(threads[0] as Suggestion).author}`
        : `Apply ${threads.length} suggestions`;
    const lines = threads.map((thread) => `* ${thread.path}:${thread.line}`);
    const text = [
      message ?? `${subject}\n\n${lines.join("\n")}`,
      ...(trailers.length > 0 ? [trailers.join("\n")] : []),
    ].join("\n\n");
    const commit = await commitObject({
      tree: rewritten.tree,
      parents: [head],
      author: identity,
      committer: identity,
      message: text,
    });
    return {
      commit: commit.oid,
      pack: await packfile([...blobs, ...rewritten.objects, commit]),
    };
  });

  await applyAsPush(
    context,
    repo,
    role,
    by,
    {
      ref: `refs/heads/${pull.head}`,
      oldOid: head,
      newOid: planned.commit,
      kind: "update",
    },
    planned.pack,
  );
  const at = new Date(now * 1000).toISOString();
  const resolved = await resolveApplied(context, repo, pull.number, threads, {
    commit: planned.commit,
    by,
    at,
  });
  // Only threads this call resolved are announced.
  const wasOpen = new Set(
    threads.filter((thread) => !thread.resolved).map((thread) => thread.id),
  );
  for (const thread of resolved.filter((entry) => wasOpen.has(entry.id)))
    await emit(context, repo, pull, "thread_resolved", by, {
      threadId: thread.id,
    });
  return json({ commit: planned.commit, threads: resolved }, 201);
};

// Marks each thread applied and resolved. The commit is already on the
// branch, so a thread that cannot be updated is logged, not failed.
async function resolveApplied(
  context: ApiContext,
  repo: RepoRecord,
  number: number,
  threads: readonly Suggestion[],
  applied: NonNullable<ThreadRecord["applied"]>,
): Promise<ThreadRecord[]> {
  const updated: ThreadRecord[] = [];
  for (const thread of threads) {
    try {
      updated.push(
        await context.catalog.updateThread(
          repo,
          number,
          thread.id,
          // A thread someone already resolved keeps its resolver.
          (current) =>
            current.resolved
              ? { ...current, applied }
              : {
                  ...current,
                  applied,
                  resolved: true,
                  resolvedBy: applied.by,
                  resolvedAt: applied.at,
                },
        ),
      );
    } catch (error) {
      context.logger.error("pull.suggestion_resolve_failed", {
        owner: repo.owner,
        repo: repo.name,
        number,
        thread: thread.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return updated;
}
