// ore's status and its git snapshots (src/status.ts, src/backup/):
//   GET  /api/status                  public: each part's state, backups
//   GET  /api/admin/backups?repo=      snapshots (newest first) and the
//                                      last drill; ?repo=<owner>/<name>
//                                      narrows to one repository's
//   POST /api/admin/backups/drill?repo= runs the daily maintenance now, or
//                                      drills one repository's snapshots
//   POST /api/admin/backups/restore    { snapshot, owner, name,
//                                      visibility? } restores a snapshot
//                                      as a new repository
// The admin routes are for site administrators and the operator.

import { artifactsErrorCode, httpErrorForArtifacts } from "../artifacts/errors";
import { runBackupMaintenance } from "../backup/drill";
import { forkWhenFree, listSnapshots, parseSnapshot } from "../backup/git";
import {
  artifactsRepoName,
  isValidName,
  repoHome,
  type RepoRecord,
  type Visibility,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { currentStatus } from "../status";
import { requireSiteAdmin } from "./admin";
import { repoView, type ApiContext, type ApiHandler } from "./handlers";

export const getStatus: ApiHandler = async (context) =>
  json(await currentStatus(context.env, context.catalog, context.logger));

function repoParam(context: ApiContext): string | null {
  const repo = context.url.searchParams.get("repo");
  if (repo === null) return null;
  const [owner, name, ...rest] = repo.split("/");
  if (!isValidName(owner) || !isValidName(name) || rest.length > 0)
    throw new HttpError("unprocessable", "repo must be <owner>/<name>");
  return repo;
}

export const adminBackups: ApiHandler = async (context) => {
  await requireSiteAdmin(context);
  const repo = repoParam(context);
  // A repository's snapshots name it as it was then; one moved since is
  // found by its storage too.
  let storage: string | null = null;
  if (repo !== null) {
    const [owner = "", name = ""] = repo.split("/");
    const found =
      // semguard: -repo-access-checked -- site administrators and the operator only (requireSiteAdmin above); only the storage name is read
      await context.catalog.getRepo(owner, name);
    storage = found?.artifactsName ?? null;
  }
  const [{ snapshots }, report] = await Promise.all([
    listSnapshots(context.env.ARTIFACTS),
    context.catalog.getDrillReport(),
  ]);
  return json({
    snapshots: snapshots.filter(
      (snapshot) =>
        repo === null ||
        snapshot.of?.repo === repo ||
        (storage !== null && snapshot.of?.storage === storage),
    ),
    drill: report,
  });
};

export const runDrill: ApiHandler = async (context) => {
  const by = await requireSiteAdmin(context);
  const repo = repoParam(context);
  context.logger.info("backup.drill_requested", {
    by: by ?? "operator",
    repo: repo ?? "all",
  });
  const report = await runBackupMaintenance(
    { env: context.env, ctx: context.ctx, logger: context.logger },
    context.catalog,
    new Date(),
    repo === null ? {} : { repo },
  );
  return json(report);
};

interface RestoreBody {
  snapshot?: unknown;
  owner?: unknown;
  name?: unknown;
  visibility?: unknown;
}

// A snapshot becomes a new repository through Artifacts' fork, as a fork
// does: the record is written "importing" and reads move it on
// (src/catalog/imports.ts). It is private unless asked otherwise: a
// snapshot does not say who could read the repository it copies.
export const restoreSnapshot: ApiHandler = async (context) => {
  const by = await requireSiteAdmin(context);
  const body = await readJson<RestoreBody>(context.request);
  const snapshot =
    typeof body.snapshot === "string" ? parseSnapshot(body.snapshot) : null;
  if (snapshot === null)
    throw new HttpError("unprocessable", "snapshot must name a snapshot");
  const { owner, name } = body;
  if (!isValidName(owner) || !isValidName(name))
    throw new HttpError(
      "unprocessable",
      "owner and name must be letters, digits, '.', '_' or '-' without '--'",
    );
  const visibility = (body.visibility ?? "private") as Visibility;
  if (visibility !== "public" && visibility !== "private")
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );
  if ((await context.catalog.getOwner(owner)) === null)
    throw new HttpError("not_found", `owner ${owner} not found`);
  // As for any new repository (authoriseCreate): a name taken now, or the
  // name a moved repository was created under, is refused; another earlier
  // name of a moved repository may be taken.
  // semguard: -repo-access-checked -- site administrators and the operator only (requireSiteAdmin above); only whether the name is taken is read
  const existing = await context.catalog.getRepo(owner, name);
  if (
    existing !== null &&
    ((existing.owner === owner && existing.name === name) ||
      repoHome(existing) === `${owner}/${name}`)
  )
    throw new HttpError(
      "conflict",
      `repository ${owner}/${name} already exists`,
    );

  let defaultBranch: string;
  try {
    using source = await context.env.ARTIFACTS.get(snapshot.name);
    defaultBranch = (await source.info()).defaultBranch;
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code === "NOT_FOUND")
      throw new HttpError("not_found", "snapshot not found");
    if (code === "FORK_IN_PROGRESS")
      throw new HttpError(
        "conflict",
        "the snapshot is still being taken; try again shortly",
      );
    throw httpErrorForArtifacts(error, context.logger);
  }

  // A listed name with no record (a create that crashed) is reused, as
  // creates do.
  await context.catalog.reserveRepoName(owner, name);
  const artifactsName = artifactsRepoName(owner, name);
  const startedAt = new Date().toISOString();
  let created: ArtifactsCreateRepoResult;
  try {
    using source = await context.env.ARTIFACTS.get(snapshot.name);
    created = await forkWhenFree(source, artifactsName, {
      readOnly: false,
      defaultBranchOnly: false,
      description: "",
    });
  } catch (error) {
    const code = artifactsErrorCode(error);
    if (code !== "ALREADY_EXISTS")
      await context.catalog.releaseRepoName(owner, name).catch(() => undefined);
    if (code === "ALREADY_EXISTS")
      throw new HttpError(
        "conflict",
        `storage for ${owner}/${name} already exists; an operator must remove it first`,
      );
    if (code === "FORK_IN_PROGRESS")
      throw new HttpError(
        "conflict",
        "the snapshot is already being restored; try again shortly",
      );
    throw httpErrorForArtifacts(error, context.logger);
  }
  const repo: RepoRecord = {
    owner,
    name,
    generation: crypto.randomUUID(),
    state: "importing",
    description: "",
    visibility,
    defaultBranch,
    artifactsName,
    artifactsId: created.id,
    artifactsRemote: created.remote,
    createdAt: startedAt,
    updatedAt: startedAt,
    lastPushAt: null,
    importSource: {
      // Readers see where a repository came from: a snapshot's name says
      // nothing of whose it was.
      url: `snapshot:${snapshot.name}`,
      branch: null,
      depth: null,
      startedAt,
    },
  };
  await context.catalog.createRepoRecord(repo);
  context.logger.info("backup.restored", {
    snapshot: snapshot.name,
    repo: `${owner}/${name}`,
    by: by ?? "operator",
  });
  return json(repoView(repo, context.env, "admin"), 202);
};
