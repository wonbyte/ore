// The refs API: branches and tags read from Artifacts with ls-refs, and
// created or deleted through the same policy a push goes through. A
// branch or tag can be created only at a commit the repository already
// holds (an id, or the name of a branch or tag), so no objects move: the
// update is one receive-pack command with an empty packfile. Every
// change becomes a push event, as a push would.

import { artifactsErrorCode, httpErrorForArtifacts } from "../artifacts/errors";
import type { RepoRecord } from "../catalog/model";
import { HttpError } from "../errors";
import { pushedBranches, pushEventsFor } from "../events/push";
import { refusedCommands, type Role } from "../git/policy";
import type { RefCommand } from "../git/receive";
import {
  branchPatternMatches,
  isValidBranchName,
  isValidOid,
  isValidTagName,
  ZERO_OID,
} from "../git/refs";
import {
  acquirePushLock,
  applyRefCommand,
  listRefs,
  isStaleRefRefusal,
  upstreamToken,
  type UpstreamRef,
} from "../git/upstream";
import { ciClient, ciEnabled } from "../ci/client";
import { MAX_STATUS_IDS, type CiRunSummary } from "../ci/contract";
import { json, noContent, readJson } from "../http";
import type { Principal } from "../auth/principal";
import {
  knownCaller,
  loadRepo,
  param,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { chargeQuota, knownProvenance } from "./agents";

export type Kind = "branch" | "tag";

const PREFIX: Record<Kind, string> = {
  branch: "refs/heads/",
  tag: "refs/tags/",
};

// How long a refs API write may hold the repository's push lock. The
// write is two small upstream requests; a holder that dies blocks
// protected pushes for at most this long.
const REF_WRITE_LOCK_MS = 30_000;

// The branch or tag named in the path, validated as git would validate the
// ref. On a read or delete, a name that could not be a ref is answered
// 404, since nothing can have it; on a create it is a bad request.
function refParam(context: ApiContext, kind: Kind, creating = false): string {
  const name = param(context, kind);
  const valid = kind === "branch" ? isValidBranchName : isValidTagName;
  if (valid(name)) return name;
  if (creating) throw new HttpError("unprocessable", `invalid ${kind} name`);
  throw new HttpError("not_found", `${kind} not found`);
}

function view(kind: Kind, repo: RepoRecord, ref: UpstreamRef) {
  const name = ref.name.slice(PREFIX[kind].length);
  return kind === "branch"
    ? { name, oid: ref.oid, default: name === repo.defaultBranch }
    : {
        name,
        oid: ref.oid,
        // What the tag names: itself for a lightweight tag, the peeled
        // object for an annotated one. Usually a commit, but a tag may
        // name a tree or a blob.
        target: ref.peeled ?? ref.oid,
        annotated: ref.peeled !== undefined,
      };
}

type Commit = ArtifactsCommitMetadata;

// A commit's metadata, or null when the object is missing or is not a
// commit. readCommit throws INTERNAL_ERROR for an object of another type,
// which is told apart from a storage failure by finding the object as a
// blob or a tree; only a failure that survives that check is a 502.
export async function commitOrNull(
  context: ApiContext,
  repo: RepoRecord,
  oid: string,
): Promise<Commit | null> {
  try {
    using artifacts = await context.env.ARTIFACTS.get(repo.artifactsName);
    try {
      return await artifacts.readCommit(oid);
    } catch (error) {
      if (artifactsErrorCode(error) !== "INTERNAL_ERROR") throw error;
      if (await isBlobOrTree(artifacts, oid)) return null;
      throw error;
    }
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
}

async function isBlobOrTree(
  artifacts: ArtifactsRepo,
  oid: string,
): Promise<boolean> {
  try {
    if ((await artifacts.readBlob(oid)) !== null) return true;
  } catch (error) {
    // Too large to buffer: it exists, and it is a blob.
    if (artifactsErrorCode(error) === "MEMORY_LIMIT") return true;
  }
  try {
    return (await artifacts.readTree(oid)) !== null;
  } catch {
    return false;
  }
}

// Lists the refs named exactly by `names`, picked out of the prefix
// matches ls-refs returns ("refs/heads/a" also lists "refs/heads/ab").
export async function exactRefs(
  context: ApiContext,
  repo: RepoRecord,
  names: readonly string[],
): Promise<Map<string, UpstreamRef>> {
  const token = await upstreamToken(repo, "read", context);
  const refs = await listRefs(repo, token, names, context);
  const wanted = new Set(names);
  return new Map(
    refs.filter((ref) => wanted.has(ref.name)).map((ref) => [ref.name, ref]),
  );
}

// A branch or tag name resolved to its full ref and the commit it names (a
// branch wins over a tag of the same name, as in git); null when neither
// exists.
export async function resolveRefName(
  context: ApiContext,
  repo: RepoRecord,
  name: string,
): Promise<{ ref: string; oid: string } | null> {
  if (!isValidBranchName(name) && !isValidTagName(name)) return null;
  const branch = `refs/heads/${name}`;
  const tag = `refs/tags/${name}`;
  const refs = await exactRefs(context, repo, [branch, tag]);
  const found = refs.get(branch) ?? refs.get(tag);
  return found === undefined
    ? null
    : { ref: found.name, oid: found.peeled ?? found.oid };
}

// ---- reads ----------------------------------------------------------------

// The CI run for each ref's tip, from the repository's run history and
// one status call to ore-ci: the newest run of that commit for that ref,
// else the newest run of that commit (runs are shared between refs with
// the same steps), never a mirror or scheduled run (a nightly run of a
// tip is not its push's status). Best effort: when ore-ci cannot
// answer, statuses read "unknown".
export async function tipRuns(
  context: ApiContext,
  repo: RepoRecord,
  refs: readonly UpstreamRef[],
): Promise<Map<string, { id: string | null; status: string; error?: string }>> {
  const runs = (await context.catalog.listCiRuns(repo)).filter(
    // A bisect's run tests an old commit without the steps that hold
    // credentials: never the branch's own status.
    (run) =>
      run.trigger !== "mirror" &&
      run.trigger !== "pull-mirror" &&
      run.trigger !== "schedule" &&
      run.trigger !== "bisect",
  );
  const chosen = new Map<string, (typeof runs)[number]>();
  for (const ref of refs) {
    const tip = ref.peeled ?? ref.oid;
    const run =
      runs.find((entry) => entry.sha === tip && entry.ref === ref.name) ??
      runs.find((entry) => entry.sha === tip);
    if (run !== undefined) chosen.set(ref.name, run);
  }
  const ids = [
    ...new Set(
      [...chosen.values()]
        .map((run) => run.id)
        .filter((id): id is string => id !== null),
    ),
  ].slice(0, MAX_STATUS_IDS);
  let statuses = new Map<string, CiRunSummary>();
  try {
    // Without ore-ci, runs kept from when it was there read as unknown.
    if (ciEnabled(context.env))
      statuses = await ciClient(context.env).statuses(ids);
  } catch (error) {
    context.logger.warn("ci.status_unavailable", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const out = new Map<
    string,
    { id: string | null; status: string; error?: string }
  >();
  for (const [name, run] of chosen) {
    // Waiting in its user's CI queue: it starts on its own.
    if (run.id === null && run.queued !== undefined && run.error === undefined)
      out.set(name, { id: null, status: "queued" });
    // Cancelled while it waited there.
    else if (run.cancelled !== undefined)
      out.set(name, {
        id: null,
        status: "cancelled",
        ...(run.error !== undefined ? { error: run.error } : {}),
      });
    else if (run.id === null) {
      out.set(name, {
        id: null,
        status: "not_started",
        ...(run.error !== undefined ? { error: run.error } : {}),
      });
    } else {
      out.set(name, {
        id: run.id,
        status: statuses.get(run.id)?.status ?? "unknown",
      });
    }
  }
  return out;
}

async function list(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo } = await loadRepo(context, "read");
  const token = await upstreamToken(repo, "read", context);
  const refs = await listRefs(repo, token, [PREFIX[kind]], context);
  const ci = await tipRuns(context, repo, refs);
  const items = refs.map((ref) => {
    const run = ci.get(ref.name);
    return run === undefined
      ? view(kind, repo, ref)
      : { ...view(kind, repo, ref), ci: run };
  });
  return kind === "branch"
    ? json({ defaultBranch: repo.defaultBranch, branches: items })
    : json({ tags: items });
}

async function get(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo } = await loadRepo(context, "read");
  const fullName = `${PREFIX[kind]}${refParam(context, kind)}`;
  const ref = (await exactRefs(context, repo, [fullName])).get(fullName);
  if (ref === undefined) throw new HttpError("not_found", `${kind} not found`);
  const [commit, ci] = await Promise.all([
    commitOrNull(context, repo, ref.peeled ?? ref.oid),
    tipRuns(context, repo, [ref]),
  ]);
  const run = ci.get(ref.name);
  return json({
    ...view(kind, repo, ref),
    commit,
    ...(run !== undefined ? { ci: run } : {}),
  });
}

export const listBranches: ApiHandler = (context) => list(context, "branch");
export const getBranch: ApiHandler = (context) => get(context, "branch");
export const listTags: ApiHandler = (context) => list(context, "tag");
export const getTag: ApiHandler = (context) => get(context, "tag");

// ---- writes ---------------------------------------------------------------

const BAD_TARGET = "target must be a commit id or the name of a branch or tag";

// Applies one command as a push by the caller would be applied: refused
// by the same policy (403 with the reason), sent upstream under the push
// lock when a branch rule covers the ref, then recorded as a push event.
// Artifacts refusing a command whose target was checked means the ref
// changed under the caller (409, retry); any other refusal is passed on.
// `pack` carries new objects (a merge commit and its trees); callers only
// send updates that are fast-forwards, so the force-push check a push to
// a protected branch gets after it applies is not needed here. `credit`
// names whose commits these are when not the caller's (a merged pull
// request's author). `ownCode` false says the update brings in no code of
// the caller's (updating a head with its base, a merge), so it does not
// make them a pusher of the pull requests the branch heads.
export async function applyAsPush(
  context: ApiContext,
  repo: RepoRecord,
  role: Role,
  by: string,
  command: RefCommand,
  pack?: Uint8Array,
  credit?: string,
  ownCode = true,
): Promise<void> {
  const rules = await context.catalog.getBranchRules(repo);
  // A caller's token restricted to actions writes unprotected branches
  // only, whichever route writes for it.
  const caller = await knownCaller(context);
  const reason = refusedCommands([command], {
    role,
    defaultBranch: repo.defaultBranch,
    rules,
    queued: context.queued === true,
    unprotectedOnly:
      caller !== null &&
      caller !== undefined &&
      caller.pat.actions !== undefined,
  }).get(command.ref);
  if (reason !== undefined) throw new HttpError("forbidden", reason);
  // An agent's write to a ref counts as a push (pushesPerHour), whichever
  // route makes it; the merge queue landing a pull request later does not.
  if (context.queued !== true && caller?.user.login === by)
    await chargeQuota(context.catalog, caller, "pushesPerHour");

  // A push to a protected branch verifies after it applies and may revert;
  // a write in between would make that revert fail. Hold the same lock.
  const object = context.env.REPO_OBJECT.getByName(repo.artifactsName);
  const guarded = rules.rules.some((rule) =>
    branchPatternMatches(rule.pattern, command.ref),
  );
  const lock = guarded
    ? await acquirePushLock(object, REF_WRITE_LOCK_MS)
    : undefined;
  if (lock === null)
    throw new HttpError(
      "conflict",
      "another push to a protected branch is in progress; retry",
    );
  try {
    const token = await upstreamToken(repo, "write", context);
    const result = await applyRefCommand(repo, token, command, context, pack);
    if (!result.ok) {
      context.logger.info("refs.update_refused", {
        owner: repo.owner,
        repo: repo.name,
        ref: command.ref,
        reason: result.reason,
      });
      if (isStaleRefRefusal(result.reason))
        throw new HttpError(
          "conflict",
          `${command.ref} changed while the request ran; retry`,
        );
      throw new HttpError(
        "unprocessable",
        `the repository refused the update: ${result.reason}`,
      );
    }
  } finally {
    if (lock !== undefined)
      await object.releasePushLock(lock).catch(() => undefined);
  }

  context.logger.info("refs.updated", {
    owner: repo.owner,
    repo: repo.name,
    by,
    ref: command.ref,
    kind: command.kind,
  });
  try {
    if (ownCode)
      await context.catalog.notePullPushers(
        repo,
        pushedBranches([command]),
        by,
      );
    await object.enqueuePushEvents(
      pushEventsFor(
        [command],
        repo,
        by,
        context.logger.requestId,
        credit,
        await knownProvenance(context, by),
      ),
    );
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
  const access = await loadRepo(context, "write");
  const short = refParam(context, kind, true);
  const { target } = await readJson<{ target?: unknown }>(context.request);
  const made = await createRef(context, access, kind, short, target);
  return json(made, 201);
}

// Creates a branch or tag named `short` at `target` (a branch, tag or
// commit id) through the push rules, as a push would. Answers its view.
export async function createRef(
  context: ApiContext,
  access: {
    readonly repo: RepoRecord;
    readonly role: Role;
    readonly principal: Principal | null;
  },
  kind: Kind,
  short: string,
  target: unknown,
) {
  const { repo, role, principal } = access;
  const fullName = `${PREFIX[kind]}${short}`;
  if (typeof target !== "string" || target.length === 0 || target.length > 256)
    throw new HttpError("unprocessable", BAD_TARGET);
  const byId = isValidOid(target);
  if (!byId && !isValidBranchName(target) && !isValidTagName(target))
    throw new HttpError("unprocessable", BAD_TARGET);

  // One ls-refs answers both questions: does the new ref exist, and what
  // does a named target point at.
  const names = byId
    ? [fullName]
    : [fullName, `refs/heads/${target}`, `refs/tags/${target}`];
  const refs = await exactRefs(context, repo, names);
  if (refs.has(fullName))
    throw new HttpError("conflict", `${kind} already exists`);
  let oid = target;
  if (!byId) {
    const named =
      refs.get(`refs/heads/${target}`) ?? refs.get(`refs/tags/${target}`);
    if (named === undefined)
      throw new HttpError(
        "unprocessable",
        "target names no branch or tag of this repository",
      );
    oid = named.peeled ?? named.oid;
  }
  const commit = await commitOrNull(context, repo, oid);
  if (commit === null)
    throw new HttpError(
      "unprocessable",
      "target is not a commit in this repository",
    );

  await applyAsPush(context, repo, role, principal?.user.login ?? "", {
    ref: fullName,
    oldOid: ZERO_OID,
    newOid: oid,
    kind: "create",
  });
  return { ...view(kind, repo, { name: fullName, oid }), commit };
}

async function remove(context: ApiContext, kind: Kind): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "write");
  const fullName = `${PREFIX[kind]}${refParam(context, kind)}`;
  const current = (await exactRefs(context, repo, [fullName])).get(fullName);
  if (current === undefined)
    throw new HttpError("not_found", `${kind} not found`);
  await applyAsPush(context, repo, role, principal?.user.login ?? "", {
    ref: fullName,
    oldOid: current.oid,
    newOid: ZERO_OID,
    kind: "delete",
  });
  return noContent();
}

export const createBranch: ApiHandler = (context) => create(context, "branch");
export const deleteBranch: ApiHandler = (context) => remove(context, "branch");
export const createTag: ApiHandler = (context) => create(context, "tag");
export const deleteTag: ApiHandler = (context) => remove(context, "tag");
