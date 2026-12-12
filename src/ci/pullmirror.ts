// Pull mirrors: ore keeps a repository up to date with another git remote
// (GitHub, while a project still lives there), each hour at a minute of
// its own. A repository admin sets the remote's HTTPS URL and, for a
// private remote, the name of a repository secret holding a token for it.
//
// The copy is a run in ore-ci with one step whose command ore writes
// (pullMirrorCommand): it clones the remote and pushes its branches and
// tags to ore through ore's own git endpoint, so the push is checked and
// recorded like anyone's, and starts the pipeline, the push mirror and
// everything else a push starts. The push is never forced: a branch that
// was moved on ore is refused, and the run fails naming it. It
// authenticates with a token minted for the run: the admin's, capped at
// admin scope, valid for an hour. No code from either repository runs, so
// the tokens may go to it, as with the push mirror (mirror.ts).
//
// With `issues`, a github.com remote's issues and pull requests are
// brought up to date too, by an update of the repository's GitHub import
// (src/imports/github.ts) when the last one has finished.

import type { Catalog } from "../catalog/catalog";
import type {
  CiQueuedStart,
  CiRunRecord,
  PullMirrorEntry,
  RepoRecord,
} from "../catalog/model";
import type { RequestLogger } from "../log";
import { hashPatSecret, mintPat, type PatRecord } from "../auth/pat";
import { errorMessage } from "../artifacts/errors";
import { adminStandingProblem } from "../auth/principal";
import {
  parseGithubSource,
  probeGithub,
  startGithubImport,
} from "../imports/github";
import {
  admit,
  queuedNotStarted,
  readyQueued,
  settle,
  type Slot,
} from "./active";
import { ciClient, ciEnabled } from "./client";
import type { CiStepSpec } from "./contract";
import { PULL_MIRROR_TOKEN, pullMirrorCommand } from "./mirror-command";
import { open, runSecretsContext, seal } from "./sealed";
import { drainCiQueue } from "./queue";
import { catalogContext } from "./secrets";

// The label of the tokens runs push with; expired ones are removed when
// the next is minted, so they do not pile up in the admin's list.
export const PULL_MIRROR_TOKEN_LABEL = "pull mirror (CI run)";
const TOKEN_LIFETIME_MS = 60 * 60 * 1000;

// The minute of the hour a repository's mirror runs at: spread by its
// generation, so mirrors do not all start together.
export function pullMirrorMinute(generation: string): number {
  let hash = 0;
  for (const char of generation) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 60;
}

async function openSecret(
  catalog: Catalog,
  master: string,
  repo: RepoRecord,
  name: string,
): Promise<string | null> {
  const sealed = (await catalog.readCiSecrets(repo, [name])).get(name);
  if (sealed === undefined) return null;
  try {
    return await open(master, "catalog", sealed, catalogContext(repo, name));
  } catch {
    return null;
  }
}

// Why the mirror may no longer run as the admin who set it (removed,
// suspended, or a revoke-all since they set it), or null while it may.
export function pullMirrorStanding(
  catalog: Catalog,
  repo: RepoRecord,
  entry: PullMirrorEntry,
): Promise<string | null> {
  return adminStandingProblem(
    catalog,
    repo,
    entry.by,
    entry.lineageAt ?? entry.updatedAt,
  );
}

// A token for the run to push with, of the lineage of the token that set
// the mirror, so a revoke-all ends it too. The admin's expired run tokens
// go first; a failure there is not the run's.
async function mintRunToken(
  env: Pick<Env, "PAT_PEPPER">,
  catalog: Catalog,
  login: string,
  lineageAt: string,
  now: Date,
): Promise<string> {
  try {
    for (const pat of await catalog.listPats(login))
      if (
        pat.label === PULL_MIRROR_TOKEN_LABEL &&
        pat.expiresAt !== null &&
        Date.parse(pat.expiresAt) <= now.getTime()
      )
        await catalog.deletePat(login, pat.id);
  } catch {
    // The next run tries again.
  }
  const minted = mintPat();
  const record: PatRecord = {
    id: minted.id,
    login,
    label: PULL_MIRROR_TOKEN_LABEL,
    scope: "admin",
    hash: await hashPatSecret(env.PAT_PEPPER, minted.secret),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + TOKEN_LIFETIME_MS).toISOString(),
    lineageAt,
  };
  await catalog.createPat(record);
  return minted.token;
}

export type PullMirrorStart =
  | { readonly ok: true; readonly id: string }
  // Waiting in its user's CI queue (src/ci/queue.ts).
  | { readonly ok: true; readonly queued: string }
  | { readonly ok: false; readonly error: string };

// Starts a pull mirror's run from its user's CI queue, holding the place a
// drain claimed. The mirror is read again: one removed while it waited
// runs no more, and one set again runs with its settings now, as whoever
// it was queued for, while they still could set it.
export async function startQueuedPullMirror(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  job: Extract<CiQueuedStart, { kind: "pull-mirror" }>,
  slot: Slot,
): Promise<void> {
  try {
    const entry = await catalog.getPullMirror(repo);
    if (entry === null) {
      await queuedNotStarted(
        catalog,
        repo,
        slot.token,
        "pull mirror: removed while the run waited",
      );
      return;
    }
    const { lineageAt: _lineageAt, ...current } = entry;
    await startPullMirror(
      env,
      catalog,
      logger,
      repo,
      {
        ...current,
        by: job.by,
        ...(job.lineageAt !== undefined ? { lineageAt: job.lineageAt } : {}),
      },
      job.key,
      new Date(),
      slot,
    );
  } finally {
    // Settled already when ore-ci was asked; otherwise the place goes.
    await settle(catalog, logger, slot);
  }
}

// Starts one run of a repository's pull mirror. `key` makes it once per
// hour for the cron, or once per request for a sync by hand. Failures are
// recorded on the run and returned, never thrown. With no place free in
// its user's share of ore-ci's pool it is queued, once per repository: a
// pull mirror's next hour finds the run already waiting.
export async function startPullMirror(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  entry: PullMirrorEntry,
  key: string,
  now: Date = new Date(),
  // From the queue (startQueuedPullMirror): the place it holds.
  queued?: Slot,
): Promise<PullMirrorStart> {
  using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
  const sha = (await artifacts.log({ ref: repo.defaultBranch, limit: 1 }))[0]
    ?.hash;
  if (sha === undefined) {
    const error = "the repository has no commits to run on";
    if (queued !== undefined)
      await queuedNotStarted(
        catalog,
        repo,
        queued.token,
        `pull mirror: ${error}`,
      );
    return { ok: false, error };
  }
  const head: string = sha;
  const ref = `refs/heads/${repo.defaultBranch}`;
  const base = {
    at: now.toISOString(),
    by: entry.by,
    ref,
    sha,
    trigger: "pull-mirror" as const,
  };
  // From the queue, its record replaces the queued one.
  const save = (record: CiRunRecord) =>
    queued !== undefined
      ? catalog.replaceQueuedCiRun(repo, queued.token, record)
      : catalog.recordCiRun(repo, record).then(() => undefined);
  const fail = async (error: string): Promise<PullMirrorStart> => {
    const record: CiRunRecord = {
      ...base,
      id: null,
      error: `pull mirror: ${error}`,
    };
    await save(record);
    return { ok: false, error };
  };

  // Checked before the remote's token is opened: it would go to a URL
  // the admin chose.
  const problem = await pullMirrorStanding(catalog, repo, entry);
  if (problem !== null) return fail(`${problem}; an admin sets it again`);
  let slot: Slot | null = queued ?? null;
  if (queued === undefined) {
    const admission = await admit(
      env,
      catalog,
      logger,
      repo,
      {
        kind: "pull-mirror",
        key,
        by: entry.by,
        ...(entry.lineageAt !== undefined
          ? { lineageAt: entry.lineageAt }
          : {}),
      },
      `pull-mirror:${repo.generation}`,
    );
    if (admission.kind === "full") return fail(admission.error);
    if (admission.kind === "queued") {
      if (admission.fresh) {
        await save({ ...base, id: null, queued: admission.id });
        await readyQueued(catalog, logger, admission.user, admission.id);
        logger.info("ci.pull_mirror_queued", {
          owner: repo.owner,
          repo: repo.name,
          queued: admission.id,
        });
        await drainCiQueue(env, catalog, logger, admission.user);
      }
      return { ok: true, queued: admission.id };
    }
    if (admission.kind === "slot") slot = admission.slot;
  }
  // Gives the place up when no run started; one given up from a start of
  // its own lets the queue go on.
  const settled = async (created?: string) => {
    if (
      (await settle(catalog, logger, slot, created)) &&
      queued === undefined &&
      slot !== null
    )
      await drainCiQueue(env, catalog, logger, slot.user);
    slot = null;
  };
  try {
    return await launch();
  } finally {
    await settled();
  }

  async function launch(): Promise<PullMirrorStart> {
    const values: Record<string, string> = {};
    if (entry.tokenSecret !== undefined) {
      const value = await openSecret(
        catalog,
        env.CI_SECRETS_KEY,
        repo,
        entry.tokenSecret,
      );
      if (value === null)
        return fail(`secret ${entry.tokenSecret} is not set or cannot be read`);
      values[entry.tokenSecret] = value;
    }
    try {
      values[PULL_MIRROR_TOKEN] = await mintRunToken(
        env,
        catalog,
        entry.by,
        entry.lineageAt ?? entry.updatedAt,
        now,
      );
    } catch (error) {
      return fail(
        `no token could be made for ${entry.by}: ${errorMessage(error)}`,
      );
    }
    const steps: CiStepSpec[] = [
      {
        name: "pull-mirror",
        run: pullMirrorCommand(
          entry.url,
          `${env.PUBLIC_URL}/${repo.owner}/${repo.name}.git`,
          entry.tokenSecret,
        ),
        timeoutMinutes: 30,
        secrets: Object.keys(values).sort(),
      },
    ];
    const secrets = await seal(
      env.CI_SECRETS_KEY,
      "run",
      JSON.stringify(values),
      runSecretsContext(repo.artifactsName, head, ref),
    );
    try {
      const started = await ciClient(env).start({
        artifactsName: repo.artifactsName,
        owner: repo.owner,
        name: repo.name,
        sha: head,
        ref,
        by: entry.by,
        steps,
        secrets,
        key: key.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 100),
      });
      await settled(started.created ? started.id : undefined);
      // Sealed: a rerun would replay the tokens as they were (src/api/ci.ts).
      await save({
        ...base,
        id: started.id,
        sealed: true,
      });
      logger.info("ci.pull_mirror_started", {
        owner: repo.owner,
        repo: repo.name,
        run: started.id,
      });
      return { ok: true, id: started.id };
    } catch (error) {
      logger.error("ci.pull_mirror_failed", {
        owner: repo.owner,
        repo: repo.name,
        message: errorMessage(error),
      });
      return fail("CI could not be reached");
    }
  }
}

// Brings the GitHub import up to date, when the mirror asks for it and the
// last import has finished. Skipped quietly otherwise: the next hour asks
// again.
async function updateIssues(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  entry: PullMirrorEntry,
): Promise<void> {
  const source = parseGithubSource(entry.url);
  if (entry.issues !== true || source === null) return;
  const last = await catalog.getGithubImport(repo);
  if (last === null || last.state === "running" || last.source !== source)
    return;
  const from = last.state === "done" ? last.startedAt : last.from;
  if (from === undefined) return;
  const token =
    entry.tokenSecret === undefined
      ? undefined
      : ((await openSecret(
          catalog,
          env.CI_SECRETS_KEY,
          repo,
          entry.tokenSecret,
        )) ?? undefined);
  const highest = await probeGithub(source, token);
  await startGithubImport(env, catalog, repo, {
    source,
    by: entry.by,
    token,
    highest,
    from,
  });
  logger.info("github_import.started", {
    owner: repo.owner,
    repo: repo.name,
    source,
    by: entry.by,
    highest,
    update: true,
  });
}

// The minute's work: start the mirrors whose minute it is. An entry whose
// repository is gone or made again under its name is dropped. Never throws for
// one repository's failure.
export async function runPullMirrors(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now: Date,
): Promise<void> {
  // Pull mirrors run in CI: without ore-ci none is fetched.
  if (!ciEnabled(env)) return;
  const minute = now.getUTCMinutes();
  const hour = new Date(now);
  hour.setUTCMinutes(0, 0, 0);
  for (const entry of await catalog.listPullMirrors()) {
    if (entry.minute !== minute) continue;
    try {
      const repo = await catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      if (repo === null || repo.generation !== entry.generation) {
        await catalog.setPullMirror(entry, null);
        continue;
      }
      // An archived repository keeps its mirror, and runs again once
      // unarchived.
      if (repo.state !== "active" || repo.archived !== undefined) continue;
      await startPullMirror(
        env,
        catalog,
        logger,
        repo,
        entry,
        `pull-mirror:${entry.generation}:${hour.toISOString()}`,
        now,
      );
      if ((await pullMirrorStanding(catalog, repo, entry)) === null)
        await updateIssues(env, catalog, logger, repo, entry);
    } catch (error) {
      logger.error("ci.pull_mirror_failed", {
        owner: entry.owner,
        repo: entry.name,
        message: errorMessage(error),
      });
    }
  }
}
