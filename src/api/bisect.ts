// CI bisect: which commit on a branch broke its pipeline. A writer names
// a good commit (its run passed) and a bad one (the branch's tip unless
// given); ore takes the commits between them on the bad commit's
// first-parent line (each merge counts as one commit, as the branch saw
// it), runs CI at the middle one, keeps the half its outcome points to,
// and repeats until one commit is left: the first whose run fails. The
// bad commit runs first, so a failure that only the dropped steps show
// (or a flaky one) stops the bisect instead of naming the tip. Each
// run is the branch's pipeline less the steps that hold credentials
// (queueSteps): an old commit deploys, publishes and pushes nothing. A
// commit that already ran those steps reuses its run.
//
// The search moves on when ore-ci reports a run (src/ci/callback.ts) and
// whenever the bisects are read; a cancelled run, or a commit whose
// pipeline cannot run, stops it with the reason. One bisect runs at a
// time per repository. It stops once the writer who started it is gone,
// suspended, can no longer write or revoked their tokens since.

import { lineageOf } from "../auth/pat";
import { standingProblem } from "../auth/principal";
import type { Catalog } from "../catalog/catalog";
import {
  MAX_BISECT_COMMITS,
  type BisectRecord,
  type RepoRecord,
} from "../catalog/model";
import { httpErrorForArtifacts } from "../artifacts/errors";
import { CiClient } from "../ci/client";
import { startRun } from "../ci/trigger";
import { HttpError } from "../errors";
import { compareCommits } from "../git/graph";
import { isValidBranchName } from "../git/refs";
import { json, readJson } from "../http";
import type { RequestLogger } from "../log";
import { loadRepo, param, type ApiHandler } from "./handlers";
import { exactRefs } from "./refs";

const OID = /^[0-9a-f]{40}$/;

// How many settled probes one call moves through (a run that already
// existed settles at once): the rest wait for the next report or read.
const MAX_STEPS_PER_ADVANCE = 12;

interface Deps {
  readonly env: Env;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
}

interface LineWords {
  // Refusals when `from` is not an ancestor, or not on the line.
  readonly notAncestor: string;
  readonly offLine: string;
  // The most commits allowed, and the refusal past them.
  readonly cap: number;
  readonly tooMany: string;
}

const BISECT_LINE: LineWords = {
  notAncestor: "the good commit is not an ancestor of the bad one",
  offLine: "the good commit is not on the bad one's first-parent line",
  cap: MAX_BISECT_COMMITS,
  tooMany: `more than ${MAX_BISECT_COMMITS} commits lie between them; choose a later good commit`,
};

// The commits after `good` up to `bad` on bad's first-parent line, oldest
// first; refused when good is not on that line.
async function firstParentLine(
  env: Env,
  logger: RequestLogger,
  repo: RepoRecord,
  good: string,
  bad: string,
  words: LineWords = BISECT_LINE,
): Promise<string[]> {
  let result: Awaited<ReturnType<typeof compareCommits>>;
  try {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    result = await compareCommits(artifacts, good, bad);
  } catch (error) {
    throw httpErrorForArtifacts(error, logger);
  }
  if (result.kind === "limit")
    throw new HttpError(
      "unprocessable",
      "the history between the commits is too large to bisect",
    );
  if (result.kind === "unreadable")
    throw new HttpError("unprocessable", `no commit ${result.hash}`);
  if (result.mergeBase !== good)
    throw new HttpError("unprocessable", words.notAncestor);
  const ahead = new Map(result.ahead.map((commit) => [commit.hash, commit]));
  const line: string[] = [];
  let at: string | undefined = bad;
  while (at !== undefined && at !== good) {
    const commit = ahead.get(at);
    if (commit === undefined) break;
    line.push(at);
    if (line.length > words.cap)
      throw new HttpError("unprocessable", words.tooMany);
    at = commit.parents[0];
  }
  if (at !== good) throw new HttpError("unprocessable", words.offLine);
  return line.reverse();
}

function settle(
  bisect: BisectRecord,
  changes: Partial<BisectRecord>,
): BisectRecord {
  const next = { ...bisect, ...changes };
  if (next.state === "running" && next.confirmed && next.hi - next.lo <= 1) {
    const { probe: _probe, ...rest } = next;
    return {
      ...rest,
      state: "found",
      culprit: next.commits[next.hi] as string,
      finishedAt: new Date().toISOString(),
    };
  }
  return next;
}

function stopped(bisect: BisectRecord, reason: string): BisectRecord {
  const { probe: _probe, ...rest } = bisect;
  return {
    ...rest,
    state: "stopped",
    reason,
    finishedAt: new Date().toISOString(),
  };
}

// Writes `next` in place of the bisect as `seen`, unless another call
// moved it meanwhile (then that call's version stands): whether it did.
async function replace(
  catalog: Catalog,
  repo: RepoRecord,
  seen: BisectRecord,
  next: BisectRecord,
): Promise<boolean> {
  let replaced = false;
  await catalog.updateBisects(repo, (current) => {
    const index = current.findIndex((entry) => entry.id === seen.id);
    const found = current[index];
    if (
      found === undefined ||
      found.state !== seen.state ||
      found.probe?.sha !== seen.probe?.sha ||
      found.probe?.run !== seen.probe?.run ||
      found.probe?.queued !== seen.probe?.queued ||
      found.lo !== seen.lo ||
      found.hi !== seen.hi
    )
      return null;
    replaced = true;
    return current.map((entry, at) => (at === index ? next : entry));
  });
  return replaced;
}

// Moves the repository's running bisect on as far as settled runs allow.
export async function advanceBisects(
  deps: Deps,
  repo: RepoRecord,
): Promise<void> {
  for (let step = 0; step < MAX_STEPS_PER_ADVANCE; step++) {
    const bisect = (await deps.catalog.listBisects(repo)).find(
      (entry) => entry.state === "running",
    );
    if (bisect === undefined) return;
    const next = await nextState(deps, repo, bisect);
    if (next === null) return;
    if (!(await replace(deps.catalog, repo, bisect, next))) return;
    if (next.state === "running" && next.probe !== undefined) {
      deps.logger.info("ci.bisect.probe", {
        owner: repo.owner,
        repo: repo.name,
        bisect: bisect.id,
        sha: next.probe.sha,
      });
    }
  }
}

// The bisect's next state, or null while its probe's run goes (or ore-ci
// cannot be reached: the next report or read tries again).
async function nextState(
  deps: Deps,
  repo: RepoRecord,
  bisect: BisectRecord,
): Promise<BisectRecord | null> {
  let probe = bisect.probe;
  // Its run waited in its user's CI queue: the record that took the
  // queued one's place says what became of it (a run of the commit
  // recorded before, when ore-ci answered with that one).
  if (probe?.queued !== undefined) {
    const queued = probe.queued;
    const sha = probe.sha;
    const records = await deps.catalog.listCiRuns(repo);
    const record =
      records.find((entry) => entry.queued === queued) ??
      records.find((entry) => entry.sha === sha && entry.id !== null);
    if (record === undefined)
      return stopped(bisect, `the run of ${sha.slice(0, 7)} was lost`);
    if (record.id === null && record.error === undefined) return null;
    probe = { sha, run: record.id };
  }
  if (probe !== undefined) {
    if (probe.run === null)
      return stopped(bisect, `the run of ${probe.sha} could not start`);
    let status: string | undefined;
    try {
      status = (await new CiClient(deps.env.CI).statuses([probe.run])).get(
        probe.run,
      )?.status;
    } catch {
      return null;
    }
    if (status === "queued" || status === "running") return null;
    if (status !== "passed" && status !== "failed")
      return stopped(
        bisect,
        `the run of ${probe.sha.slice(0, 7)} ${status ?? "was lost"}`,
      );
    const index = bisect.commits.indexOf(probe.sha);
    const passed = status === "passed";
    const { probe: _probe, ...rest } = bisect;
    const tried = [...bisect.tried, { sha: probe.sha, run: probe.run, passed }];
    if (!bisect.confirmed)
      return passed
        ? stopped(
            { ...(rest as BisectRecord), tried },
            `the bad commit ${probe.sha.slice(0, 7)} passes without the steps that hold credentials: nothing to find`,
          )
        : settle(rest as BisectRecord, { tried, confirmed: true });
    return settle(rest as BisectRecord, {
      tried,
      ...(passed ? { lo: index } : { hi: index }),
    });
  }
  const settled = settle(bisect, {});
  if (settled.state !== "running") return settled;
  const sha = bisect.confirmed
    ? bisect.commits[Math.floor((bisect.lo + bisect.hi) / 2)]
    : bisect.commits[bisect.hi];
  if (sha === undefined) return stopped(bisect, "the search lost its place");
  // Its runs start in the name of the writer who started it: only while
  // they still could.
  const problem = await standingProblem(
    deps.catalog,
    repo,
    bisect.by,
    bisect.lineageAt ?? bisect.at,
    "write",
    { who: "the writer who started it" },
  );
  if (problem !== null) return stopped(bisect, problem);
  const run = await startRun(
    deps.env,
    deps.catalog,
    deps.logger,
    repo,
    {
      sha,
      ref: `refs/heads/${bisect.branch}`,
      by: bisect.by,
      trigger: "bisect",
    },
    false,
  );
  switch (run.kind) {
    case "started":
    case "existing":
      return { ...bisect, probe: { sha, run: run.record.id } };
    // Its user's CI has no place free: it starts on its own, and the
    // bisect finds its run by the queued record.
    case "queued":
      return {
        ...bisect,
        probe: { sha, run: null, queued: run.record.queued ?? "" },
      };
    case "failed":
      return null;
    case "invalid":
      // An agent that started it is at one of its CI quotas.
      if (run.quota !== undefined)
        return stopped(bisect, run.record.error ?? "");
      return stopped(
        bisect,
        `the pipeline at ${sha.slice(0, 7)} is invalid: ${run.record.error ?? ""}`,
      );
    case "no_config":
      return stopped(bisect, `there is no .ore/ci.json at ${sha.slice(0, 7)}`);
    case "no_steps":
    case "filtered":
      return stopped(
        bisect,
        `no step runs at ${sha.slice(0, 7)} without credentials`,
      );
    case "waiting":
    case "bad_inputs":
      return stopped(bisect, `the run of ${sha.slice(0, 7)} could not start`);
  }
}

function view(bisect: BisectRecord) {
  const { commits, lo, hi, ...rest } = bisect;
  return {
    ...rest,
    commits: bisect.state === "running" ? commits.length : undefined,
    // Commits still suspected, and runs left at most.
    ...(bisect.state === "running"
      ? {
          remaining: hi - lo,
          stepsLeft:
            Math.ceil(Math.log2(Math.max(hi - lo, 1))) +
            (bisect.confirmed ? 0 : 1),
        }
      : {}),
  };
}

// Moves the running bisect on when a request reads or starts one; a
// failure is logged and waits for the next report or read, so the page
// (and its Stop button) still loads. An archived repository starts
// nothing.
async function advanceQuietly(deps: Deps, repo: RepoRecord): Promise<void> {
  if (repo.archived) return;
  try {
    await advanceBisects(deps, repo);
  } catch (error) {
    deps.logger.error("ci.bisect_not_advanced", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// GET /api/repos/:owner/:name/ci/bisects (readers): newest first, the
// running one moved on first.
export const listBisects: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  await advanceQuietly(context, repo);
  const bisects = await context.catalog.listBisects(repo);
  return json({ bisects: bisects.map(view) });
};

// POST /api/repos/:owner/:name/ci/bisects (writers): { good, bad?,
// branch? }. bad defaults to the branch's tip, the branch to the default.
export const startBisect: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const body = await readJson<{
    good?: unknown;
    bad?: unknown;
    branch?: unknown;
  }>(context.request);
  const branch = body.branch ?? repo.defaultBranch;
  if (typeof branch !== "string" || !isValidBranchName(branch))
    throw new HttpError("unprocessable", "branch must be a branch name");
  if (typeof body.good !== "string" || !OID.test(body.good))
    throw new HttpError("unprocessable", "good must be a full commit id");
  if (
    body.bad !== undefined &&
    (typeof body.bad !== "string" || !OID.test(body.bad))
  )
    throw new HttpError("unprocessable", "bad must be a full commit id");
  const ref = `refs/heads/${branch}`;
  const tip = (await exactRefs(context, repo, [ref])).get(ref)?.oid;
  if (tip === undefined)
    throw new HttpError("unprocessable", `there is no branch ${branch}`);
  const bad = (body.bad as string | undefined) ?? tip;
  const good = body.good;
  if (good === bad)
    throw new HttpError("unprocessable", "good and bad are the same commit");
  // The bad commit must be on the branch: its tip or behind it.
  if (bad !== tip)
    await firstParentLine(context.env, context.logger, repo, bad, tip, {
      notAncestor: `the bad commit is not on ${branch}`,
      offLine: `the bad commit is not on ${branch}'s first-parent line`,
      cap: Number.POSITIVE_INFINITY,
      tooMany: "",
    });
  const commits = await firstParentLine(
    context.env,
    context.logger,
    repo,
    good,
    bad,
  );
  const bisect = settle(
    {
      id: crypto.randomUUID(),
      branch,
      good,
      bad,
      by: principal?.user.login ?? "",
      at: new Date().toISOString(),
      ...(principal === null ? {} : { lineageAt: lineageOf(principal.pat) }),
      commits,
      lo: -1,
      hi: commits.length - 1,
      tried: [],
      state: "running",
    },
    {},
  );
  await context.catalog.updateBisects(repo, (current) => {
    if (current.some((entry) => entry.state === "running"))
      throw new HttpError(
        "conflict",
        "a bisect is already running; stop it first",
      );
    return [bisect, ...current];
  });
  context.logger.info("ci.bisect.started", {
    owner: repo.owner,
    repo: repo.name,
    bisect: bisect.id,
    commits: commits.length,
  });
  await advanceQuietly(context, repo);
  const saved = (await context.catalog.listBisects(repo)).find(
    (entry) => entry.id === bisect.id,
  );
  return json({ bisect: view(saved ?? bisect) }, 201);
};

// POST /api/repos/:owner/:name/ci/bisects/:id/stop (writers).
export const stopBisect: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const id = param(context, "id");
  let found: BisectRecord | undefined;
  await context.catalog.updateBisects(repo, (current) => {
    const index = current.findIndex((entry) => entry.id === id);
    const entry = current[index];
    if (entry === undefined) return null;
    found =
      entry.state === "running"
        ? stopped(entry, `stopped by ${principal?.user.login ?? "a writer"}`)
        : entry;
    return current.map((each, at) => (at === index ? found! : each));
  });
  if (found === undefined) throw new HttpError("not_found", "no such bisect");
  return json({ bisect: view(found) });
};
