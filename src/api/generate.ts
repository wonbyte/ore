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
  authoriseCreate,
  createEmptyRepo,
  mapLimited,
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
import { recordRepoAudit } from "./audit";
import { applyAsPush } from "./refs";

export const MAX_TEMPLATE_FILES = 1000;
export const MAX_TEMPLATE_BYTES = 20 * 1024 * 1024;
export const MAX_TEMPLATE_TREES = 500;
// Storage reads in flight at once.
const READS = 8;

const SUBMODULE_MODE = "160000";

interface GenerateBody {
  owner?: unknown;
  name?: unknown;
  description?: unknown;
  visibility?: unknown;
}

export const TOO_LARGE = `the template is too large to generate from (at most ${MAX_TEMPLATE_FILES} files, ${MAX_TEMPLATE_TREES} directories and ${MAX_TEMPLATE_BYTES / 1024 / 1024} MB)`;

// The objects of a tree, read from storage and written again (trees and
// blobs, each once), and the root tree's id. The tree is walked a level
// at a time, READS storage reads at once; each distinct tree and blob is
// read once, and every file and directory counts towards the limits.
async function copyTree(
  artifacts: ArtifactsRepo,
  root: string,
): Promise<{ tree: string; objects: GitObject[] }> {
  const tooLarge = () => new HttpError("unprocessable", TOO_LARGE);
  type Listing = readonly { name: string; mode: string; hash: string }[];
  // Every distinct tree, read level by level.
  const listings = new Map<string, Listing>();
  const blobHashes = new Set<string>();
  let files = 0;
  let trees = 1;
  let level = [root];
  while (level.length > 0) {
    const read = await mapLimited(level, READS, async (hash) => {
      const entries = await artifacts.readTree(hash);
      if (entries === null) throw new Error(`tree ${hash} is missing`);
      return [hash, entries] as const;
    });
    const next = new Set<string>();
    for (const [hash, entries] of read) {
      listings.set(hash, entries);
      for (const entry of entries) {
        const mode = entry.mode.replace(/^0+/, "");
        if (mode === TREE_MODE) {
          trees += 1;
          if (trees > MAX_TEMPLATE_TREES) throw tooLarge();
          if (!listings.has(entry.hash)) next.add(entry.hash);
        } else if (mode !== SUBMODULE_MODE) {
          files += 1;
          if (files > MAX_TEMPLATE_FILES) throw tooLarge();
          blobHashes.add(entry.hash);
        }
      }
    }
    level = [...next];
  }
  // Every distinct blob.
  const objects = new Map<string, GitObject>();
  const blobs = new Map<string, string>();
  let bytes = 0;
  await mapLimited([...blobHashes], READS, async (hash) => {
    const blob = await artifacts.readBlob(hash);
    if (blob === null) throw new Error(`blob ${hash} is missing`);
    bytes += blob.size;
    if (bytes > MAX_TEMPLATE_BYTES) throw tooLarge();
    const object = await gitObject(
      "blob",
      new Uint8Array(await blob.arrayBuffer()),
    );
    objects.set(object.oid, object);
    blobs.set(hash, object.oid);
  });
  // The trees, written again bottom up (each once).
  const written = new Map<string, string>();
  async function write(hash: string): Promise<string> {
    const done = written.get(hash);
    if (done !== undefined) return done;
    const entries = [];
    for (const entry of listings.get(hash)!) {
      const mode = entry.mode.replace(/^0+/, "");
      // A submodule names a commit elsewhere: kept as it is.
      const oid =
        mode === TREE_MODE
          ? await write(entry.hash)
          : mode === SUBMODULE_MODE
            ? entry.hash
            : blobs.get(entry.hash)!;
      entries.push({ mode, name: entry.name, oid });
    }
    const object = await tree(entries);
    objects.set(object.oid, object);
    written.set(hash, object.oid);
    return object.oid;
  }
  const top = await write(root);
  return { tree: top, objects: [...objects.values()] };
}

// Removes a repository this request created and could not fill; a
// failure is logged (the record's state says it is being deleted, and an
// operator's delete finishes it).
async function discard(
  context: ApiContext,
  repo: RepoRecord,
  by: string,
): Promise<void> {
  try {
    await context.catalog.updateRepo(repo, (current) => ({
      ...current,
      state: "deleting",
    }));
    // As a delete does: a repository made again under the name gets the
    // same object, which must not hand it this one's tokens or events.
    const object = context.env.REPO_OBJECT.getByName(repo.artifactsName);
    await object.clearTokens();
    await object.clearFeed();
    await object.clearSecretScanning();
    try {
      await context.env.ARTIFACTS.delete(repo.artifactsName);
    } catch (error) {
      if (artifactsErrorCode(error) !== "NOT_FOUND") throw error;
    }
    await context.catalog.removeRepo(repo);
    await recordRepoAudit(context, repo.owner, by, "repo.deleted", repo.name);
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

  // Checked before anything is read (createEmptyRepo checks again).
  await authoriseCreate(context, principal, owner, name);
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
    await discard(context, repo, principal.user.login);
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
