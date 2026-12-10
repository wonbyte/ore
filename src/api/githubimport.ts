// Importing a GitHub repository's issues and pull requests
// (src/imports/github.ts).
//
//   GET    /api/repos/:owner/:name/import/github   admin  { import: … | null }
//   POST   /api/repos/:owner/:name/import/github   admin  { source, token?, update? }
//   DELETE /api/repos/:owner/:name/import/github   admin  (stops a running one)

import type { GithubImportJob, RepoRef } from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import {
  cancelGithubImport,
  GithubRefusal,
  parseGithubSource,
  probeGithub,
  relistGithubImport,
  startGithubImport,
} from "../imports/github";
import { recordRepoAudit } from "./audit";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";

// GitHub's tokens are no longer all short: an Actions job's installation
// token runs past 255 characters.
const MAX_TOKEN_CHARS = 1024;

// The import as the API shows it: whether a token was given, never the
// token.
export function githubImportView(job: GithubImportJob) {
  const { token, ...rest } = job;
  return { ...rest, token: token !== undefined };
}

export function parseGithubSourceField(value: unknown): string {
  const source = typeof value === "string" ? parseGithubSource(value) : null;
  if (source === null)
    throw new HttpError(
      "unprocessable",
      "source must be a GitHub repository, as owner/name or its https://github.com URL",
    );
  return source;
}

export function parseGithubToken(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (
    typeof value !== "string" ||
    value.length > MAX_TOKEN_CHARS ||
    !/^[\x21-\x7e]+$/.test(value)
  )
    throw new HttpError(
      "unprocessable",
      "token must be a GitHub token: printable characters without spaces",
    );
  return value;
}

// Checks the GitHub repository can be read and finds its highest number;
// GitHub's refusals become the caller's to fix.
export async function probeSource(
  source: string,
  token: string | undefined,
): Promise<number> {
  try {
    return await probeGithub(source, token);
  } catch (error) {
    if (error instanceof GithubRefusal)
      throw new HttpError(
        "unprocessable",
        error.kind === "rate"
          ? "GitHub's rate limit ran out; give a token, or try again later"
          : error.kind === "auth" ||
              error.kind === "not_found" ||
              error.kind === "forbidden"
            ? error.message
            : `GitHub could not be asked: ${error.message}`,
      );
    throw error;
  }
}

// Where an update of the repository's last import reads from: when the
// last finished import started (an update that failed or was stopped
// keeps the time its own run read from). Refused while one runs, for
// another source, and when no import has finished yet.
export function updateFrom(
  existing: GithubImportJob | null,
  source: string,
): string {
  if (existing === null)
    throw new HttpError(
      "conflict",
      "nothing was imported from GitHub here yet; import first",
    );
  if (existing.state === "running")
    throw new HttpError("conflict", "a GitHub import is already running");
  if (existing.source !== source)
    throw new HttpError(
      "conflict",
      `only ${existing.source}, the GitHub repository imported here, can be updated from`,
    );
  const from = existing.state === "done" ? existing.startedAt : existing.from;
  if (from === undefined)
    throw new HttpError(
      "conflict",
      "the first import did not finish; import into a new repository instead",
    );
  return from;
}

// Starts the import (after probeSource) and records a first import in
// the owner's audit log.
export async function beginGithubImport(
  context: ApiContext,
  repo: RepoRef,
  by: string,
  source: string,
  token: string | undefined,
  highest: number,
  from?: string,
): Promise<GithubImportJob> {
  const job = await startGithubImport(context.env, context.catalog, repo, {
    source,
    by,
    token,
    highest,
    from,
  });
  context.logger.info("github_import.started", {
    owner: repo.owner,
    repo: repo.name,
    source,
    by,
    highest,
    update: from !== undefined,
  });
  // An update is routine (a pull mirror with `issues` takes one an hour;
  // src/ci/pullmirror.ts) and would crowd the audit log: it is logged
  // above, not audited.
  if (from === undefined)
    await recordRepoAudit(
      context,
      repo.owner,
      by,
      "repo.github_import_started",
      repo.name,
      source,
    );
  return job;
}

export const getGithubImport: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const job = await context.catalog.getGithubImport(repo);
  if (job !== null) await relistGithubImport(context.catalog, repo, job);
  return json({ import: job === null ? null : githubImportView(job) });
};

export const postGithubImport: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  if (principal === null || principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot start an import",
    );
  const body = await readJson<{
    source?: unknown;
    token?: unknown;
    update?: unknown;
  }>(context.request);
  const source = parseGithubSourceField(body.source);
  const token = parseGithubToken(body.token);
  if (body.update !== undefined && typeof body.update !== "boolean")
    throw new HttpError("unprocessable", "update must be true or false");
  if (body.update === true) {
    // Refused here before GitHub is asked, and again where it commits.
    const from = updateFrom(
      await context.catalog.getGithubImport(repo),
      source,
    );
    const highest = await probeSource(source, token);
    const job = await beginGithubImport(
      context,
      repo,
      principal.user.login,
      source,
      token,
      highest,
      from,
    );
    return json({ import: githubImportView(job) }, 202);
  }
  // Refused here before GitHub is asked, and again where it commits.
  const [existing, next] = await Promise.all([
    context.catalog.getGithubImport(repo),
    context.catalog.nextNumber(repo),
  ]);
  if (existing?.state === "running")
    throw new HttpError("conflict", "a GitHub import is already running");
  if (next > 1)
    throw new HttpError(
      "conflict",
      "the repository already has issues or pull requests; import them into a new repository",
    );
  const highest = await probeSource(source, token);
  const job = await beginGithubImport(
    context,
    repo,
    principal.user.login,
    source,
    token,
    highest,
  );
  return json({ import: githubImportView(job) }, 202);
};

export const deleteGithubImport: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  if (principal === null || principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot stop an import");
  const job = await cancelGithubImport(context.catalog, repo);
  if (job === null)
    throw new HttpError("not_found", "no GitHub import was started here");
  if (job.state === "cancelled")
    context.logger.info("github_import.cancelled", {
      owner: repo.owner,
      repo: repo.name,
      by: principal.user.login,
    });
  return json({ import: githubImportView(job) });
};
