// A repository's pull mirror (src/ci/pullmirror.ts): read, set, remove,
// and run now. Repository admins only.

import { lineageOf } from "../auth/pat";
import { isValidSecretName } from "../ci/contract";
import { mirrorUrlProblem, PULL_MIRROR_TOKEN } from "../ci/mirror-command";
import { pullMirrorMinute, startPullMirror } from "../ci/pullmirror";
import { parseGithubSource } from "../imports/github";
import type { PullMirrorEntry } from "../catalog/model";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { loadRepo, type ApiHandler } from "./handlers";

function view(entry: PullMirrorEntry) {
  return {
    url: entry.url,
    tokenSecret: entry.tokenSecret ?? null,
    issues: entry.issues === true,
    minute: entry.minute,
    by: entry.by,
    updatedAt: entry.updatedAt,
  };
}

export const getPullMirror: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const entry = await context.catalog.getPullMirror(repo);
  if (entry === null) throw new HttpError("not_found", "no pull mirror is set");
  return json(view(entry));
};

// { url, tokenSecret?, issues? }: the remote, the repository secret with a
// token for it (a private remote), and whether a github.com remote's
// issues and pull requests are brought up to date too. Runs push as the
// admin who sets it.
export const putPullMirror: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to set a pull mirror");
  const body = await readJson<{
    url?: unknown;
    tokenSecret?: unknown;
    issues?: unknown;
  }>(context.request);
  if (typeof body.url !== "string")
    throw new HttpError(
      "unprocessable",
      "url must be an https URL of a git remote",
    );
  const problem = mirrorUrlProblem(body.url);
  if (problem !== null) throw new HttpError("unprocessable", problem);
  let tokenSecret: string | undefined;
  if (body.tokenSecret !== undefined && body.tokenSecret !== null) {
    if (
      typeof body.tokenSecret !== "string" ||
      !isValidSecretName(body.tokenSecret) ||
      body.tokenSecret === PULL_MIRROR_TOKEN
    )
      throw new HttpError(
        "unprocessable",
        "tokenSecret must name a repository secret",
      );
    const secrets = await context.catalog.listCiSecrets(repo);
    if (secrets[body.tokenSecret] === undefined)
      throw new HttpError(
        "unprocessable",
        `set the secret ${body.tokenSecret} before the pull mirror that uses it`,
      );
    tokenSecret = body.tokenSecret;
  }
  if (body.issues !== undefined && typeof body.issues !== "boolean")
    throw new HttpError("unprocessable", "issues must be true or false");
  if (body.issues === true && parseGithubSource(body.url) === null)
    throw new HttpError(
      "unprocessable",
      "issues are brought up to date only from a github.com remote",
    );
  const entry: PullMirrorEntry = {
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    url: body.url,
    ...(tokenSecret !== undefined ? { tokenSecret } : {}),
    ...(body.issues === true ? { issues: true } : {}),
    minute: pullMirrorMinute(repo.generation),
    by: principal.user.login,
    updatedAt: new Date().toISOString(),
    lineageAt: lineageOf(principal.pat),
  };
  await context.catalog.setPullMirror(repo, entry);
  context.logger.info("ci.pull_mirror_set", {
    owner: repo.owner,
    repo: repo.name,
    url: entry.url,
  });
  return json(view(entry));
};

export const deletePullMirror: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin", false, true);
  if (!(await context.catalog.setPullMirror(repo, null)))
    throw new HttpError("not_found", "no pull mirror is set");
  context.logger.info("ci.pull_mirror_deleted", {
    owner: repo.owner,
    repo: repo.name,
  });
  return noContent();
};

// Runs the pull mirror now, outside its hour, as the admin who asks: the
// run's token is minted in their account, under their token's lineage,
// not in the account of the admin who set the mirror.
export const syncPullMirror: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to run a pull mirror");
  const entry = await context.catalog.getPullMirror(repo);
  if (entry === null) throw new HttpError("not_found", "no pull mirror is set");
  const started = await startPullMirror(
    context.env,
    context.catalog,
    context.logger,
    repo,
    {
      ...entry,
      by: principal.user.login,
      lineageAt: lineageOf(principal.pat),
    },
    `pull-mirror:${repo.generation}:sync:${crypto.randomUUID()}`,
  );
  if (!started.ok) throw new HttpError("unprocessable", started.error);
  // No place free for its user in CI: it waits in their queue.
  return json(
    "id" in started ? { id: started.id } : { queued: started.queued },
    202,
  );
};
