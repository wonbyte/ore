// Scheduled CI runs. A pipeline's `"on": { "schedule": [...] }` (cron, in
// UTC; src/ci/cron.ts) runs the default branch's head on that schedule.
//
// A push to the default branch records the pipeline's schedules in a
// site-wide list (Catalog.indexCiSchedule, from startRun). Each minute the
// cron reads the list and, for every schedule that fires in that minute,
// starts a run of the default branch's head with trigger "schedule". The
// pipeline is read again from that commit, so a schedule since removed
// (or a repository gone, archived or emptied) runs nothing and its entry
// is updated or dropped.
//
// A scheduled run is keyed by its schedule and minute, so it runs even
// when the commit already ran (a nightly build of an unchanged branch).
// Like a merge queue's run, it leaves out steps that hold credentials
// (secrets, source control): a schedule should not deploy or publish on
// its own; those steps run when the branch is pushed.

import type { Catalog } from "../catalog/catalog";
import type { CiScheduleEntry } from "../catalog/model";
import type { RequestLogger } from "../log";
import { errorMessage } from "../artifacts/errors";
import { cronMatches, parseCron } from "./cron";
import { startRun } from "./trigger";
import { ciEnabled } from "./client";

// The most runs one minute starts; the rest of a busy minute's schedules
// are skipped and logged (ore-ci queues the runs it takes).
export const MAX_SCHEDULED_RUNS_PER_MINUTE = 25;
// One owner's share of a minute's runs.
export const MAX_SCHEDULED_RUNS_PER_OWNER = 5;

// The schedules of `entry` that fire in the minute `at` is in.
export function dueCrons(entry: CiScheduleEntry, at: Date): string[] {
  return entry.crons.filter((source) => {
    try {
      return cronMatches(parseCron(source), at);
    } catch {
      // Recorded before a rule tightened: it runs nothing until the next
      // push records the pipeline again.
      return false;
    }
  });
}

// The minute's work: start every run that is due. Never throws for one
// repository's failure.
export async function runCiSchedules(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now: Date,
): Promise<void> {
  // Without ore-ci no schedule starts (a push records none either).
  if (!ciEnabled(env)) return;
  const minute = new Date(now);
  minute.setUTCSeconds(0, 0);
  const listed = (await catalog.listCiSchedules())
    .map((entry) => ({ entry, crons: dueCrons(entry, minute) }))
    .filter(({ crons }) => crons.length > 0);
  // A busy minute starts from a place that moves each minute, so the same
  // entries do not always come first, and gives each owner a share.
  const shift =
    listed.length === 0
      ? 0
      : Math.floor(minute.getTime() / 60_000) % listed.length;
  const due = [...listed.slice(shift), ...listed.slice(0, shift)];
  const perOwner = new Map<string, number>();
  let started = 0;
  for (const { entry, crons } of due) {
    const owned = perOwner.get(entry.owner) ?? 0;
    if (
      started >= MAX_SCHEDULED_RUNS_PER_MINUTE ||
      owned >= MAX_SCHEDULED_RUNS_PER_OWNER
    ) {
      logger.warn("ci.schedule_skipped", {
        owner: entry.owner,
        repo: entry.name,
        reason:
          started >= MAX_SCHEDULED_RUNS_PER_MINUTE
            ? "too many runs this minute"
            : "too many of the owner's runs this minute",
      });
      continue;
    }
    try {
      if (await runOne(env, catalog, logger, entry, crons, minute)) {
        started += 1;
        perOwner.set(entry.owner, owned + 1);
      }
    } catch (error) {
      logger.error("ci.schedule_failed", {
        owner: entry.owner,
        repo: entry.name,
        message: errorMessage(error),
      });
    }
  }
}

// A run's key in ore-ci (CI_RUN_KEY allows letters, digits and `._:-`, at
// most 100): the schedule by a hash of its text, and the minute.
export async function scheduleKey(cron: string, minute: Date): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(cron),
  );
  const hex = [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `schedule:${hex}:${minute.toISOString()}`;
}

// Starts the repository's runs for this minute: one for each of its due
// schedules the pipeline still lists. Whether ore-ci was asked.
async function runOne(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  entry: CiScheduleEntry,
  crons: readonly string[],
  minute: Date,
): Promise<boolean> {
  const repo = await catalog.findRepo(
    entry.owner,
    entry.name,
    entry.generation,
  );
  if (
    repo === null ||
    repo.generation !== entry.generation ||
    repo.state !== "active" ||
    repo.archived !== undefined
  ) {
    // Gone or made again under the name: the entry is dropped. An archived
    // repository keeps it, and runs again once unarchived.
    if (repo === null || repo.generation !== entry.generation)
      await catalog.indexCiSchedule(entry, null);
    return false;
  }
  let sha: string | undefined;
  {
    using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
    sha = (await artifacts.log({ ref: repo.defaultBranch, limit: 1 }))[0]?.hash;
  }
  if (sha === undefined) return false;
  let asked = false;
  for (const cron of crons) {
    const outcome = await startRun(
      env,
      catalog,
      logger,
      repo,
      {
        sha,
        ref: `refs/heads/${repo.defaultBranch}`,
        by: entry.by,
        trigger: "schedule",
        schedule: cron,
        key: await scheduleKey(cron, minute),
      },
      false,
    );
    logger.info("ci.schedule_fired", {
      owner: repo.owner,
      repo: repo.name,
      cron,
      outcome: outcome.kind,
    });
    // Every due schedule runs: each may name its own steps
    // (scheduledSteps), and each run is keyed by its schedule.
    if (outcome.kind === "no_config") return asked;
    if (outcome.kind !== "filtered" && outcome.kind !== "no_steps")
      asked = true;
  }
  return asked;
}
