// POST /api/repos/:owner/:name/generate: a new repository from a template
// repository's default branch. The files are copied, not the history: the
// new repository starts with one commit by the caller holding the
// template's tree as it is now. Only the objects of that tree are read and
// packed (never a fork of storage), so nothing else the template's storage
// holds reaches the copy. The tree is read and checked against the limits
// before the repository is created; if its first push fails, the new
// repository is removed again.
//
// Git LFS objects are not copied: pointer files arrive as they are.

import { artifactsErrorCode, errorMessage } from "../artifacts/errors";
import type { RepoRecord, Visibility } from "../catalog/model";
import { isValidName } from "../catalog/model";
import { HttpError } from "../errors";
import {
  commit as commitObject,
  gitObject,
  packfile,
  tree,
  TREE_MODE,
  type GitObject,
} from "../git/objects";
import { ZERO_OID } from "../git/refs";
import { json, readJson } from "../http";
import {
  createEmptyRepo,
  loadRepo,
  MAX_DESCRIPTION,
  optionalString,
  repoView,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { branchTips, identityOf, withArtifacts } from "./pulls";
import { applyAsPush } from "./refs";

export const MAX_TEMPLATE_FILES = 1000;
export const MAX_TEMPLATE_BYTES = 20 * 1024 * 1024;
export const MAX_TEMPLATE_TREES = 1000;

const SUBMODULE_MODE = "160000";

interface GenerateBody {
  owner?: unknown;
  name?: unknown;
  description?: unknown;
  visibility?: unknown;
}

// The objects of a tree, read from storage and written again (trees and
// blobs, each once), and the root tree's id.
async function copyTree(
  artifacts: ArtifactsRepo,
  root: string,
): Promise<{ tree: string; objects: GitObject[] }> {
  const objects = new Map<string, GitObject>();
  let files = 0;
  let bytes = 0;
  let trees = 0;
  const tooLarge = () =>
    new HttpError(
      "unprocessable",
      `the template is too large to generate from (at most ${MAX_TEMPLATE_FILES} files and ${MAX_TEMPLATE_BYTES / 1024 / 1024} MB)`,
    );
  const blobs = new Map<string, string>();
  async function copy(hash: string): Promise<string> {
    trees += 1;
    if (trees > MAX_TEMPLATE_TREES) throw tooLarge();
    const entries = await artifacts.readTree(hash);
    if (entries === null) throw new Error(`tree ${hash} is missing`);
    const written = [];
    for (const entry of entries) {
      const mode = entry.mode.replace(/^0+/, "");
      if (mode === TREE_MODE) {
        written.push({ mode, name: entry.name, oid: await copy(entry.hash) });
        continue;
      }
      // A submodule names a commit elsewhere: kept as it is.
      if (mode === SUBMODULE_MODE) {
        written.push({ mode, name: entry.name, oid: entry.hash });
        continue;
      }
      files += 1;
      if (files > MAX_TEMPLATE_FILES) throw tooLarge();
      let oid = blobs.get(entry.hash);
      if (oid === undefined) {
        const blob = await artifacts.readBlob(entry.hash);
        if (blob === null) throw new Error(`blob ${entry.hash} is missing`);
        bytes += blob.size;
        if (bytes > MAX_TEMPLATE_BYTES) throw tooLarge();
        const object = await gitObject(
          "blob",
          new Uint8Array(await blob.arrayBuffer()),
        );
        objects.set(object.oid, object);
        oid = object.oid;
        blobs.set(entry.hash, oid);
      }
      written.push({ mode, name: entry.name, oid });
    }
    const object = await tree(written);
    objects.set(object.oid, object);
    return object.oid;
  }
  const top = await copy(root);
  return { tree: top, objects: [...objects.values()] };
}

// Removes a repository this request created and could not fill; a
// failure is logged (the record's state says it is being deleted, and an
// operator's delete finishes it).
async function discard(context: ApiContext, repo: RepoRecord): Promise<void> {
  try {
    await context.catalog.updateRepo(repo, (current) => ({
      ...current,
      state: "deleting",
    }));
    try {
      await context.env.ARTIFACTS.delete(repo.artifactsName);
    } catch (error) {
      if (artifactsErrorCode(error) !== "NOT_FOUND") throw error;
    }
    await context.catalog.removeRepo(repo);
  } catch (error) {
    context.logger.error("repo.generate_cleanup_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: errorMessage(error),
    });
  }
}

export const generateRepo: ApiHandler = async (context) => {
  // An archived template still generates: only the copy changes.
  const source = await loadRepo(context, "read", false, true);
  const template = source.repo;
  if (template.template !== true)
    throw new HttpError("unprocessable", "the repository is not a template");
  if (template.state !== "active")
    throw new HttpError(
      "conflict",
      "only an active repository can be generated from",
    );
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "create repositories");
  const body = await readJson<GenerateBody>(context.request);
  const owner = body.owner === undefined ? principal.user.login : body.owner;
  if (
    typeof owner !== "string" ||
    typeof body.name !== "string" ||
    !isValidName(owner) ||
    !isValidName(body.name)
  )
    throw new HttpError(
      "unprocessable",
      "owner and name must be letters, digits, '.', '_' or '-' without '--'",
    );
  const name = body.name;
  const description =
    optionalString(body.description, "description", MAX_DESCRIPTION) ??
    template.description;
  const visibility: Visibility =
    body.visibility === undefined ? "private" : (body.visibility as Visibility);
  if (visibility !== "public" && visibility !== "private")
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );
  const isPrivate = template.visibility !== "public";
  if (visibility === "public" && isPrivate)
    throw new HttpError(
      "unprocessable",
      "a repository generated from a private template must be private",
    );

  // Read and checked before anything is created.
  const branch = template.defaultBranch;
  const tip = (await branchTips(context, template, branch, branch)).head;
  if (tip === null)
    throw new HttpError("unprocessable", "the template has no files yet");
  const now = Math.floor(Date.now() / 1000);
  const planned = await withArtifacts(context, template, async (artifacts) => {
    const head = await artifacts.readCommit(tip);
    if (head === null) throw new Error(`commit ${tip} is missing`);
    const copied = await copyTree(artifacts, head.treeHash);
    const identity = await identityOf(context, principal.user.login, now);
    const first = await commitObject({
      tree: copied.tree,
      parents: [],
      author: identity,
      committer: identity,
      message: "Initial commit",
    });
    return {
      commit: first.oid,
      pack: await packfile([...copied.objects, first]),
    };
  });

  const repo = await createEmptyRepo(
    context,
    principal,
    { owner, name, description, visibility, defaultBranch: branch },
    {
      generatedFrom: {
        owner: template.owner,
        name: template.name,
        ...(isPrivate ? { private: true as const } : {}),
      },
    },
  );
  try {
    await applyAsPush(
      context,
      repo,
      "admin",
      principal.user.login,
      {
        ref: `refs/heads/${branch}`,
        oldOid: ZERO_OID,
        newOid: planned.commit,
        kind: "create",
      },
      planned.pack,
    );
  } catch (error) {
    await discard(context, repo);
    throw error;
  }
  return json(
    repoView(
      repo,
      context.env,
      "admin",
      null,
      `${template.owner}/${template.name}`,
    ),
    201,
  );
};
