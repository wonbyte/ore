// The life of an imported repository after the import call returns.
//
// Artifacts copies the source in the background. Until it is done, get()
// on the storage throws IMPORT_IN_PROGRESS (FORK_IN_PROGRESS for a fork); once done, get() succeeds; if
// the copy was dropped, get() throws NOT_FOUND. Every read of an
// "importing" repository asks, and moves the record on:
//
//   get() succeeds                        -> active
//   IMPORT_IN_PROGRESS, within MAX age    -> still importing
//   IMPORT_IN_PROGRESS, past MAX age      -> import_failed (hung)
//   NOT_FOUND, within the GRACE period    -> still importing (Artifacts may
//                                            not have registered it yet)
//   NOT_FOUND, after the grace period     -> import_failed
//   any other error                       -> import_failed
//
// The grace period exists because the first check runs milliseconds after
// the import call returns, and a transient NOT_FOUND there would otherwise
// mark a running import failed for good, leaving storage that nothing will
// adopt. The maximum age exists so a hung import does not hold a name
// forever: once failed, the owner can delete it and try again.
//
// Concurrent reads converge: the catalog update is conditional on the
// record still being the same importing generation.

import { artifactsErrorCode, errorMessage } from "../artifacts/errors";
import type { RequestLogger } from "../log";
import type { Catalog } from "./catalog";
import type { ImportSource, RepoRecord } from "./model";

export const IMPORT_NOT_FOUND_GRACE_MS = 2 * 60 * 1000;
export const IMPORT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export async function reconcileImport(
  env: Pick<Env, "ARTIFACTS">,
  catalog: Catalog,
  repo: RepoRecord,
  logger: RequestLogger,
  now = Date.now(),
): Promise<RepoRecord> {
  if (repo.state !== "importing") return repo;
  const what = repo.forkedFrom === undefined ? "import" : "fork";
  const age = now - Date.parse(repo.importSource?.startedAt ?? repo.createdAt);

  let info: ArtifactsRepoInfo;
  try {
    using handle = await env.ARTIFACTS.get(repo.artifactsName);
    info = await handle.info();
  } catch (error) {
    const code = artifactsErrorCode(error);
    let failure: string | null = null;
    if (
      code === "IMPORT_IN_PROGRESS" ||
      code === "CREATE_IN_PROGRESS" ||
      code === "FORK_IN_PROGRESS"
    ) {
      if (age <= IMPORT_MAX_AGE_MS) return repo;
      failure = `the ${what} was still running after ${Math.round(IMPORT_MAX_AGE_MS / 3_600_000)} hours and was given up`;
    } else if (code === "NOT_FOUND") {
      if (age <= IMPORT_NOT_FOUND_GRACE_MS) return repo;
      failure =
        what === "import"
          ? "the import did not complete; the source may be too large or unreachable"
          : "the fork did not complete";
    } else {
      failure = `storage failed: ${code ?? "unknown"}`;
    }
    logger.error("repo.import_failed", {
      kind: what,
      owner: repo.owner,
      repo: repo.name,
      code,
      ageMs: age,
      message: errorMessage(error),
    });
    return markFailed(catalog, repo, failure);
  }

  logger.info("repo.import_ready", {
    owner: repo.owner,
    repo: repo.name,
    defaultBranch: info.defaultBranch,
    ageMs: age,
  });
  return catalog.updateRepo(repo.owner, repo.name, (current) =>
    current.state === "importing" && current.generation === repo.generation
      ? {
          ...current,
          state: "active",
          defaultBranch: info.defaultBranch,
          artifactsId: info.id,
          artifactsRemote: info.remote,
        }
      : current,
  );
}

function markFailed(
  catalog: Catalog,
  repo: RepoRecord,
  failure: string,
): Promise<RepoRecord> {
  return catalog.updateRepo(repo.owner, repo.name, (current) => {
    if (current.state !== "importing" || current.generation !== repo.generation)
      return current;
    // A record in this state always came from importRepo and carries its
    // source; should one not, record the failure without inventing one.
    const importSource: ImportSource = current.importSource ?? {
      url: "",
      branch: null,
      depth: null,
      startedAt: current.createdAt,
    };
    return {
      ...current,
      state: "import_failed",
      importSource: { ...importSource, failure },
    };
  });
}
