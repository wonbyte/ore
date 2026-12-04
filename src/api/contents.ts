// Writing or deleting one text file from the API (and the web editor):
// the change becomes a commit on a branch, written by ore with the caller
// as author, and pushed through that branch's rules like any push. The
// caller says which version of the file it changed (the blob id it read,
// none for a new file), so a change never silently replaces a newer one.

import { MAX_PULL_BODY_BYTES } from "../catalog/model";
import { HttpError } from "../errors";
import { FILE_MODES, lookup, replaceFiles } from "../git/edit";
import { commit as commitObject, gitObject, packfile } from "../git/objects";
import { isValidBranchName, isValidOid } from "../git/refs";
import { json, readJson } from "../http";
import { MAX_BLOB_TEXT_BYTES, parsePath } from "./browse";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import {
  branchTips,
  identityOf,
  readCommitOrFail,
  withArtifacts,
} from "./pulls";
import { applyAsPush } from "./refs";

// A body with the largest content: every character escaped in JSON (a
// control character is six bytes), plus room for the other fields.
export const MAX_CONTENTS_BODY_BYTES = 6 * MAX_BLOB_TEXT_BYTES + 64 * 1024;

// A path part git refuses to check out as its own directory: ".git" in
// any case, with trailing dots or spaces (NTFS drops them), its 8.3 short
// name, or with characters HFS+ ignores.
function isDotGit(part: string): boolean {
  const folded = part.replace(/[‌-‏‪-‮⁪-⁯﻿]/g, "").toLowerCase();
  return /^\.git[. ]*$/.test(folded) || /^git~\d+$/.test(folded);
}

interface Change {
  // The new bytes, or null to delete the file.
  readonly bytes: Uint8Array | null;
  readonly body: Record<string, unknown>;
}

// Checks the request, then commits `change` to the branch it names (the
// default branch when it names none) and answers with the commit.
async function commitChange(
  context: ApiContext,
  read: (body: Record<string, unknown>) => Uint8Array | null,
): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to write files");
  const by = principal.user.login;
  const path = parsePath(param(context, "path"));
  if (path === "") throw new HttpError("unprocessable", "path is required");
  // Git's own directory is never a path in a tree.
  if (path.split("/").some(isDotGit))
    throw new HttpError("unprocessable", "invalid path");
  const body = await readJson<Record<string, unknown>>(
    context.request,
    MAX_CONTENTS_BODY_BYTES,
  );
  const change: Change = { bytes: read(body), body };
  const { message, sha } = body;
  const branch = body["branch"] ?? repo.defaultBranch;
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
  if (typeof branch !== "string" || !isValidBranchName(branch))
    throw new HttpError("unprocessable", "branch must be a branch name");
  if (sha !== undefined && (typeof sha !== "string" || !isValidOid(sha)))
    throw new HttpError("unprocessable", "sha must be a blob id");
  if (change.bytes === null && sha === undefined)
    throw new HttpError(
      "unprocessable",
      "sha is required: the version of the file to delete",
    );

  const tip = (await branchTips(context, repo, branch, branch)).head;
  if (tip === null)
    throw new HttpError("not_found", `branch ${branch} does not exist`);
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, repo, async (artifacts) => {
    const head = await readCommitOrFail(artifacts, tip);
    const entry = await lookup(artifacts, head.treeHash, path);
    if (entry !== null && !FILE_MODES.has(entry.mode))
      throw new HttpError(
        "unprocessable",
        `${path} is not a regular file on ${branch}`,
      );
    if (entry === null && sha !== undefined)
      throw new HttpError("conflict", `${path} no longer exists on ${branch}`);
    if (entry !== null && sha === undefined)
      throw new HttpError(
        "conflict",
        `${path} already exists on ${branch}; send the sha of the version you changed`,
      );
    if (entry !== null && sha !== entry.hash)
      throw new HttpError(
        "conflict",
        `${path} was changed on ${branch} meanwhile`,
      );
    const blob =
      change.bytes === null ? null : await gitObject("blob", change.bytes);
    if (blob !== null && blob.oid === entry?.hash)
      throw new HttpError("unprocessable", "the content is unchanged");
    let rewritten;
    try {
      rewritten = await replaceFiles(
        artifacts,
        head.treeHash,
        new Map([[path, blob?.oid ?? null]]),
        true,
      );
    } catch (error) {
      // A directory in the way, or a file where a directory would go.
      throw new HttpError(
        "unprocessable",
        error instanceof Error ? error.message : String(error),
      );
    }
    const identity = await identityOf(context, by, now);
    const verb =
      blob === null ? "Delete" : entry === null ? "Create" : "Update";
    const commit = await commitObject({
      tree: rewritten.tree,
      parents: [tip],
      author: identity,
      committer: identity,
      message: message ?? `${verb} ${path}`,
    });
    // After a delete, the deepest directory above the file that is still
    // there (directories left empty went with it); "" is the root.
    const parts = path.split("/").slice(0, -1);
    const dropped = new Set(rewritten.dropped);
    let depth = parts.length;
    while (depth > 0 && dropped.has(parts.slice(0, depth).join("/"))) depth--;
    const dir = parts.slice(0, depth).join("/");
    return {
      dir,
      created: entry === null,
      blob: blob?.oid ?? null,
      commit: commit.oid,
      pack: await packfile([
        ...(blob === null ? [] : [blob]),
        ...rewritten.objects,
        commit,
      ]),
    };
  });
  await applyAsPush(
    context,
    repo,
    role,
    by,
    {
      ref: `refs/heads/${branch}`,
      oldOid: tip,
      newOid: planned.commit,
      kind: "update",
    },
    planned.pack,
  );
  return json(
    {
      commit: planned.commit,
      branch,
      path,
      sha: planned.blob,
      ...(planned.blob === null ? { dir: planned.dir } : {}),
    },
    planned.created ? 201 : 200,
  );
}

// PUT /api/repos/:owner/:name/contents/*path
// { content, message?, branch?, sha? }: `sha` is the blob the change was
// made to, required for a file that exists and absent for a new one.
export const putContents: ApiHandler = (context) =>
  commitChange(context, (body) => {
    const { content } = body;
    if (typeof content !== "string")
      throw new HttpError("unprocessable", "content must be text");
    const bytes = new TextEncoder().encode(content);
    if (bytes.byteLength > MAX_BLOB_TEXT_BYTES)
      throw new HttpError(
        "unprocessable",
        `content must be at most ${MAX_BLOB_TEXT_BYTES} bytes`,
      );
    if (bytes.includes(0))
      throw new HttpError("unprocessable", "content must not hold NUL bytes");
    return bytes;
  });

// DELETE /api/repos/:owner/:name/contents/*path
// { sha, message?, branch? }: removes the file whose version is `sha`
// (a directory left empty goes with it). `sha` answers `null`.
export const deleteContents: ApiHandler = (context) =>
  commitChange(context, () => null);
