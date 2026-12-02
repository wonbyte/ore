// The refs API: branches and tags read from Artifacts with ls-refs, and
// created or deleted through the same policy a push goes through. A
// branch or tag can be created only at a commit the repository already
// holds (an id, or the name of a branch or tag), so no objects move: the
// update is one receive-pack command with an empty packfile. Every
// change becomes a push event, as a push would.

import { httpErrorForArtifacts } from "../artifacts/errors";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import type { PushEvent } from "../events/push";
import { refusedCommands } from "../git/policy";
import type { RefCommand } from "../git/receive";
import {
  isValidBranchName,
  isValidOid,
  isValidTagName,
  ZERO_OID,
} from "../git/refs";
import {
  applyRefCommand,
  listRefs,
  upstreamToken,
  type UpstreamRef,
} from "../git/upstream";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

type Kind = "branch" | "tag";

const PREFIX: Record<Kind, string> = {
  branch: "refs/heads/",
  tag: "refs/tags/",
};

// The branch or tag named in the path, validated as git would validate the
// ref; a name that could not be a ref is answered 404, since nothing can
// have that name.
function refParam(context: ApiContext, kind: Kind): string {
  const name = param(context, kind);
  const valid = kind === "branch" ? isValidBranchName : isValidTagName;
  if (!valid(name)) throw new HttpError("not_found", `${kind} not found`);
  return name;
}

function view(kind: Kind, repo: RepoRecord, ref: UpstreamRef) {
  const name = ref.name.slice(PREFIX[kind].length);
  return kind === "branch"
    ? { name, oid: ref.oid, default: name === repo.defaultBranch }
    : {
        name,
        oid: ref.oid,
        // The commit the tag names: itself for a lightweight tag, the
        // peeled object for an annotated one.
        target: ref.peeled ?? ref.oid,
        annotated: ref.peeled !== undefined,
      };
}

// Reads a commit's metadata for a single-ref view; null when the ref
// points at something that is not a commit (a tree or blob tag).
async function commitOf(context: ApiContext, repo: RepoRecord, oid: string) {
  try {
    using artifacts = await context.env.ARTIFACTS.get(repo.artifactsName);
    return await artifacts.readCommit(oid);
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
}

async function findRef(
  context: ApiContext,
  repo: RepoRecord,
  fullName: string,
): Promise<UpstreamRef | null> {
  const token = await upstreamToken(repo, "read", context);
  // ref-prefix matches prefixes, so "refs/heads/a" also lists
  // "refs/heads/ab"; the exact name is picked out here.
  const refs = await listRefs(repo, token, [fullName], context);
  return refs.find((ref) => ref.name === fullName) ?? null;
}

// ---- reads ----------------------------------------------------------------

async function list(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo } = await loadRepo(context, "read");
  const token = await upstreamToken(repo, "read", context);
  const refs = await listRefs(repo, token, [PREFIX[kind]], context);
  const items = refs.map((ref) => view(kind, repo, ref));
  return kind === "branch"
    ? json({ defaultBranch: repo.defaultBranch, branches: items })
    : json({ tags: items });
}

async function get(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo } = await loadRepo(context, "read");
  const name = refParam(context, kind);
  const ref = await findRef(context, repo, `${PREFIX[kind]}${name}`);
  if (ref === null) throw new HttpError("not_found", `${kind} not found`);
  const shown = view(kind, repo, ref);
  const commit = await commitOf(
    context,
    repo,
    kind === "tag" ? (ref.peeled ?? ref.oid) : ref.oid,
  );
  return json({ ...shown, commit });
}

export const listBranches: ApiHandler = (context) => list(context, "branch");
export const getBranch: ApiHandler = (context) => get(context, "branch");
export const listTags: ApiHandler = (context) => list(context, "tag");
export const getTag: ApiHandler = (context) => get(context, "tag");

// ---- writes ---------------------------------------------------------------

// The commit a `target` names: a 40-hex id the repository holds, or the
// name of a branch or tag (an annotated tag resolves to its commit).
async function resolveTarget(
  context: ApiContext,
  repo: RepoRecord,
  target: unknown,
): Promise<string> {
  if (typeof target !== "string" || target.length === 0 || target.length > 256)
    throw new HttpError(
      "unprocessable",
      "target must be a commit id or the name of a branch or tag",
    );
  if (isValidOid(target)) {
    if ((await commitOf(context, repo, target)) === null)
      throw new HttpError(
        "unprocessable",
        "target is not a commit in this repository",
      );
    return target;
  }
  if (!isValidBranchName(target) && !isValidTagName(target))
    throw new HttpError(
      "unprocessable",
      "target must be a commit id or the name of a branch or tag",
    );
  const token = await upstreamToken(repo, "read", context);
  const refs = await listRefs(
    repo,
    token,
    [`refs/heads/${target}`, `refs/tags/${target}`],
    context,
  );
  const found =
    refs.find((ref) => ref.name === `refs/heads/${target}`) ??
    refs.find((ref) => ref.name === `refs/tags/${target}`);
  if (found === undefined)
    throw new HttpError(
      "unprocessable",
      "target names no branch or tag of this repository",
    );
  return found.peeled ?? found.oid;
}

// Applies one command as a push by the caller would be applied: refused
// by the same policy (with 403 and the reason), then sent upstream, then
// recorded as a push event. A refusal from Artifacts means the ref changed
// under the caller, which is a conflict to retry.
async function applyAsPush(
  context: ApiContext,
  repo: RepoRecord,
  role: Parameters<typeof refusedCommands>[1]["role"],
  by: string,
  command: RefCommand,
): Promise<void> {
  const rules = await context.catalog.getBranchRules(repo);
  const refused = refusedCommands([command], {
    role,
    defaultBranch: repo.defaultBranch,
    rules,
  });
  const reason = refused.get(command.ref);
  if (reason !== undefined) throw new HttpError("forbidden", reason);

  const token = await upstreamToken(repo, "write", context);
  const result = await applyRefCommand(repo, token, command, context);
  if (!result.ok) {
    context.logger.info("refs.update_refused", {
      owner: repo.owner,
      repo: repo.name,
      ref: command.ref,
      reason: result.reason,
    });
    throw new HttpError(
      "conflict",
      `${command.ref} changed while the request ran; retry`,
      {},
      result.reason,
    );
  }
  context.logger.info("refs.updated", {
    owner: repo.owner,
    repo: repo.name,
    by,
    ref: command.ref,
    kind: command.kind,
  });
  const event: PushEvent = {
    type: "push",
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    by,
    at: new Date().toISOString(),
    ref: command.ref,
    before: command.oldOid,
    after: command.newOid,
    kind: command.kind,
    requestId: context.logger.requestId,
  };
  try {
    await context.env.REPO_OBJECT.getByName(
      repo.artifactsName,
    ).enqueuePushEvents([event]);
  } catch (error) {
    // The ref moved upstream; only ore's bookkeeping failed.
    context.logger.error("git.push_record_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function create(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  const name = refParam(context, kind);
  const body = await readJson<{ target?: unknown }>(context.request);
  const fullName = `${PREFIX[kind]}${name}`;
  const target = await resolveTarget(context, repo, body.target);
  if ((await findRef(context, repo, fullName)) !== null)
    throw new HttpError("conflict", `${kind} already exists`);
  const command: RefCommand = {
    ref: fullName,
    oldOid: ZERO_OID,
    newOid: target,
    kind: "create",
  };
  // loadRepo with "write" never returns an anonymous principal.
  await applyAsPush(context, repo, role, principal?.user.login ?? "", command);
  const shown = view(kind, repo, { name: fullName, oid: target });
  return json({ ...shown, commit: await commitOf(context, repo, target) }, 201);
}

async function remove(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  const name = refParam(context, kind);
  const fullName = `${PREFIX[kind]}${name}`;
  const current = await findRef(context, repo, fullName);
  if (current === null) throw new HttpError("not_found", `${kind} not found`);
  const command: RefCommand = {
    ref: fullName,
    oldOid: current.oid,
    newOid: ZERO_OID,
    kind: "delete",
  };
  await applyAsPush(context, repo, role, principal?.user.login ?? "", command);
  return noContent();
}

export const createBranch: ApiHandler = (context) => create(context, "branch");
export const deleteBranch: ApiHandler = (context) => remove(context, "branch");
export const createTag: ApiHandler = (context) => create(context, "tag");
export const deleteTag: ApiHandler = (context) => remove(context, "tag");
