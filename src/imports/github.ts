// Bringing a GitHub repository's labels, milestones, issues, pull requests
// and their conversation comments into an ore repository.
//
// The git history comes over through Artifacts' import (src/api/handlers.ts
// importRepo); this is the rest. An import is a job record on the
// repository (catalog.startGithubImport) that the scheduled handler works
// through a few pages of GitHub's REST API a minute, phase by phase:
//
//   labels      missing labels added by name
//   milestones  missing milestones added by title
//   items       issues and pull requests; ore keeps a pull request closed
//               or merged, as its branches did not come with it
//   comments    conversation comments: on an issue, a comment; on a pull
//               request, a thread on the pull request as a whole
//   index       the search index of the issues that got comments (their
//               text is part of what an issue is found by)
//
// Items and comments are read in the order GitHub last changed them,
// from the update time the phase reached: a record deleted meanwhile
// shifts nothing, and one changed meanwhile comes again at the end, where
// its write finds it already there. (With GitHub's issues turned off the
// pull requests are listed by page, and their comments fetched one pull
// request at a time.)
//
// Every record keeps its GitHub number, so "#12" in a text still means the
// same thing. startGithubImport moved the repository's next number past
// the highest on GitHub, so issues opened on ore meanwhile are numbered
// after them; GitHub items numbered higher (opened after the import
// started) are left out.
//
// Each write is idempotent: a record is written only where its number is
// free, and a comment's id is derived from its GitHub id. A page that
// fails part way is fetched and written again whole; a record an earlier
// attempt wrote gets its milestone and search entry again.
//
// A minute's work is held to a budget of subrequests (catalog calls,
// GitHub pages, index writes), shared with the rest of the scheduled
// handler's minute.
//
// An update (job.from, the time the last finished import started) runs
// the same phases, with items and comments read from that time: what is
// new on GitHub is added, and issues and pull requests imported before
// that changed there get GitHub's title, text, state and labels again
// (catalog.refreshImported). A comment's later edits are not brought over.
// An update reindexes what it touched as it goes, so it skips the index
// phase.
//
// Nothing an import writes notifies anyone or calls a webhook: the people
// in a GitHub conversation are not ore users, and a thousand old issues
// are not news.
//
// Review comments on lines of a diff are not imported: the commits they
// name are often not in the repository, nor the branches.

import { open, seal } from "../ci/sealed";
import type { Catalog } from "../catalog/catalog";
import { reconcileImport } from "../catalog/imports";
import { roleAtLeast } from "../git/policy";
import {
  GITHUB_IMPORT_PHASES,
  MAX_COMMENT_BYTES,
  MAX_ISSUE_BODY_BYTES,
  MAX_ISSUE_TITLE,
  MAX_ISSUES_PER_MILESTONE,
  MAX_LABEL_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_LABELS_PER_ISSUE,
  MAX_LABELS_PER_REPO,
  MAX_MILESTONE_DESCRIPTION,
  MAX_MILESTONE_TITLE,
  MAX_MILESTONES_PER_REPO,
  MAX_PULL_BODY_BYTES,
  MAX_PULL_TITLE,
  type GithubImportCounts,
  type GithubImportJob,
  type IssueRecord,
  type LabelRecord,
  type MilestoneRecord,
  type PullRequestRecord,
  type RepoRecord,
  type RepoRef,
  type UserKind,
} from "../catalog/model";
import { errorMessage } from "../artifacts/errors";
import { reindexRecord } from "../events/search";
import type { RequestLogger } from "../log";

const API = "https://api.github.com";
// Labels and milestones are small records written in one value; items
// and comments are written one by one.
const LIST_PAGE_SIZE = 100;
const PAGE_SIZE = 25;
// Subrequests one minute's imports may spend, and the most one item or
// comment can cost (a pull request's own GitHub request, the write's
// reads and commit, a milestone's index, the search index).
export const TICK_BUDGET = 500;
const ITEM_COST = 16;
const PAGE_COST = PAGE_SIZE * ITEM_COST + 2;
export const IMPORTS_PER_TICK = 2;
// Issues looked at in one go of the index phase.
const INDEX_BATCH = 50;
// A page that keeps failing (GitHub down, a record ore cannot write) ends
// the import after this many minutes in a row.
export const MAX_IMPORT_RETRIES = 10;
// How long to wait for GitHub's rate limit when it does not say.
const RATE_LIMIT_WAIT_MS = 60_000;
// An entry on the site-wide list with no import written yet is kept this
// long (its import may be committing).
const UNWRITTEN_ENTRY_MS = 5 * 60_000;
// Comments of one pull request, with GitHub's issues turned off.
const MAX_PULL_COMMENT_PAGES = 5;

export const NO_COUNTS: GithubImportCounts = {
  labels: 0,
  milestones: 0,
  issues: 0,
  pulls: 0,
  comments: 0,
  skipped: 0,
};

// The additional data that binds a sealed token to its import.
export function githubImportContext(repo: RepoRef, id: string): string {
  return `github-import\n${repo.generation}\n${id}`;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

// "owner/name", or a github.com URL of one (with or without ".git"), as
// "owner/name"; null for anything else.
export function parseGithubSource(value: string): string | null {
  let path = value.trim();
  const url = /^https:\/\/(?:www\.)?github\.com\/(.*)$/i.exec(path);
  if (url !== null) path = url[1] ?? "";
  else if (/^[a-z]+:/i.test(path)) return null;
  path = path.replace(/\/+$/, "").replace(/\.git$/i, "");
  const [owner, name, ...rest] = path.split("/");
  if (
    rest.length > 0 ||
    owner === undefined ||
    name === undefined ||
    !OWNER.test(owner) ||
    !NAME.test(name) ||
    name === "." ||
    name === ".."
  )
    return null;
  return `${owner}/${name}`;
}

// What GitHub said when it refused, in words for whoever started the
// import. `wait` is set for a rate limit: when to try again.
export class GithubRefusal extends Error {
  constructor(
    message: string,
    readonly kind:
      "auth" | "not_found" | "forbidden" | "rate" | "gone" | "other",
    readonly wait?: Date,
  ) {
    super(message);
  }
}

interface Page {
  readonly items: readonly unknown[];
  readonly more: boolean;
}

async function githubRequest(
  path: string,
  token: string | undefined,
): Promise<{ readonly body: unknown; readonly more: boolean }> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "ore-import",
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new GithubRefusal(
      `GitHub could not be reached: ${errorMessage(error)}`,
      "other",
    );
  }
  if (response.status === 403 || response.status === 429) {
    // A primary limit says so in its headers; a secondary one may say so
    // only in its message.
    const message = await response.text().catch(() => "");
    const retryAfter = Number(response.headers.get("retry-after"));
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    if (
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after") ||
      /rate limit|abuse/i.test(message)
    ) {
      const wait =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? new Date(Date.now() + retryAfter * 1000)
          : response.headers.get("x-ratelimit-remaining") === "0" &&
              Number.isFinite(reset) &&
              reset > 0
            ? new Date(reset * 1000)
            : new Date(Date.now() + RATE_LIMIT_WAIT_MS);
      throw new GithubRefusal(
        "GitHub's rate limit for this import ran out",
        "rate",
        wait,
      );
    }
    throw new GithubRefusal(
      "GitHub refused access; give a token that can read the repository's issues and pull requests",
      "forbidden",
    );
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new GithubRefusal(
      "GitHub refused the token; give one that can read the repository",
      "auth",
    );
  }
  if (response.status === 404) {
    await response.body?.cancel();
    throw new GithubRefusal(
      "the repository was not found on GitHub; for a private one, give a token that can read it",
      "not_found",
    );
  }
  if (response.status === 410) {
    await response.body?.cancel();
    throw new GithubRefusal("turned off on GitHub", "gone");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GithubRefusal(`GitHub answered ${response.status}`, "other");
  }
  const more = /<[^>]*>;\s*rel="next"/.test(response.headers.get("link") ?? "");
  return { body: await response.json(), more };
}

async function page(path: string, token: string | undefined): Promise<Page> {
  const { body, more } = await githubRequest(path, token);
  if (!Array.isArray(body))
    throw new GithubRefusal("GitHub answered something unexpected", "other");
  return { items: body, more };
}

// ---- reading GitHub's records -----------------------------------------

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function time(value: unknown, fallback: string): string {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? fallback : new Date(parsed).toISOString();
}

function login(value: unknown): string {
  return text(record(value)["login"]) || "ghost";
}

function htmlUrl(value: unknown): string {
  const url = text(value);
  return url.startsWith("https://github.com/") ? url : "";
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TRUNCATED =
  "\n\n*(Cut short on import to ore; the full text is on GitHub.)*";

// The text, cut on a character boundary so its UTF-8 fits in `max` bytes.
export function cutBytes(value: string, max: number): string {
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= max) return value;
  const room = max - encoder.encode(TRUNCATED).byteLength;
  // A cut through a character leaves a replacement character; drop it.
  const cut = decoder.decode(bytes.slice(0, room)).replace(/�$/, "");
  return `${cut}${TRUNCATED}`;
}

function cutChars(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

function oneLine(value: string): string {
  return value.replace(/[\0-\x1f\x7f]+/g, " ").trim();
}

// A label name ore accepts: one line, without commas.
function labelName(value: unknown): string {
  return cutChars(oneLine(text(value)).replace(/,/g, " "), MAX_LABEL_NAME)
    .replace(/\s+/g, " ")
    .trim();
}

function milestoneTitle(value: unknown): string {
  return cutChars(oneLine(text(value)), MAX_MILESTONE_TITLE).trim();
}

// A comment's id, made from the GitHub repository and comment id, so a
// page written again finds the comments it already wrote. In ore's own
// shapes: an issue comment's is its time in base 36 and 8 hex digits (so
// ids sort by time), a thread's 12 hex digits.
export async function importedCommentId(
  source: string,
  id: number,
  kind: "issue" | "pull",
  createdAt: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`github:${source.toLowerCase()}:comment:${id}`),
    ),
  );
  const hex = [...digest]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  if (kind === "pull") return hex.slice(0, 12);
  const time = Math.max(0, Date.parse(createdAt) || 0)
    .toString(36)
    .padStart(9, "0")
    .slice(-9);
  return `${time}${hex.slice(0, 8)}`;
}

// ---- starting -------------------------------------------------------------

// Checks the GitHub repository can be read and finds its highest issue or
// pull request number (0 when it has none): the newest opened, or, for an
// issue moved in from another repository (a new number on an old issue),
// the most recently changed.
export async function probeGithub(
  source: string,
  token: string | undefined,
): Promise<number> {
  await githubRequest(`/repos/${source}`, token);
  const first = async (path: string) => {
    try {
      const { items } = await page(`/repos/${source}/${path}`, token);
      return integer(record(items[0])["number"]) ?? 0;
    } catch (error) {
      // Issues turned off on GitHub: only pull requests have numbers.
      if (error instanceof GithubRefusal && error.kind === "gone") return 0;
      throw error;
    }
  };
  const numbers = await Promise.all([
    first("issues?state=all&sort=created&direction=desc&per_page=1"),
    first("issues?state=all&sort=updated&direction=desc&per_page=1"),
    first("pulls?state=all&sort=created&direction=desc&per_page=1"),
  ]);
  return Math.max(...numbers);
}

// Records an import (refused as catalog.startGithubImport refuses) and
// lists it for the scheduled handler.
export async function startGithubImport(
  env: Pick<Env, "CI_SECRETS_KEY">,
  catalog: Catalog,
  repo: RepoRef,
  {
    source,
    by,
    token,
    highest,
    from,
  }: {
    readonly source: string;
    readonly by: string;
    readonly token: string | undefined;
    readonly highest: number;
    readonly from?: string | undefined;
  },
): Promise<GithubImportJob> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const job: GithubImportJob = {
    id,
    source,
    by,
    startedAt: now,
    updatedAt: now,
    state: "running",
    phase: "labels",
    page: 1,
    highest,
    ...(from !== undefined ? { from } : {}),
    counts: NO_COUNTS,
    ...(token !== undefined
      ? {
          token: await seal(
            env.CI_SECRETS_KEY,
            "catalog",
            token,
            githubImportContext(repo, id),
          ),
        }
      : {}),
  };
  // Listed first; the scheduled handler keeps an entry whose import is
  // not written yet for a few minutes, and drops it after.
  await catalog.indexGithubImport(repo, true);
  try {
    await catalog.startGithubImport(repo, job);
  } catch (error) {
    await unlist(catalog, repo);
    throw error;
  }
  return job;
}

// Takes a repository off the site-wide list, unless an import running
// there now needs it (one started since this one ended).
async function unlist(catalog: Catalog, repo: RepoRef): Promise<void> {
  await catalog.indexGithubImport(repo, false);
  if ((await catalog.getGithubImport(repo))?.state === "running")
    await catalog.indexGithubImport(repo, true);
}

// Lists a running import that is missing from the site-wide list (a
// crash between writes); a read of the import calls it.
export async function relistGithubImport(
  catalog: Catalog,
  repo: RepoRef,
  job: GithubImportJob,
): Promise<void> {
  if (job.state !== "running") return;
  const listed = (await catalog.listGithubImports()).some(
    (entry) => entry.generation === repo.generation,
  );
  if (!listed) await catalog.indexGithubImport(repo, true);
}

// Stops a running import; its records so far stay.
export async function cancelGithubImport(
  catalog: Catalog,
  repo: RepoRef,
): Promise<GithubImportJob | null> {
  const current = await catalog.getGithubImport(repo);
  if (current === null || current.state !== "running") return current;
  const now = new Date().toISOString();
  const next = await catalog.updateGithubImport(repo, current.id, (job) =>
    job.state === "running" ? ended(job, "cancelled", now) : job,
  );
  if (next !== null && next.state !== "running") await unlist(catalog, repo);
  return next;
}

function ended(
  job: GithubImportJob,
  state: "done" | "failed" | "cancelled",
  now: string,
  error?: string,
): GithubImportJob {
  const {
    token: _token,
    notBefore: _notBefore,
    retries: _retries,
    ...rest
  } = job;
  return {
    ...rest,
    state,
    updatedAt: now,
    finishedAt: now,
    ...(error !== undefined ? { error } : {}),
  };
}

// ---- running ---------------------------------------------------------------

interface Run {
  readonly env: Env;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
  readonly repo: RepoRecord;
  readonly token: string | undefined;
  readonly kind: UserKind;
  readonly job: GithubImportJob;
  // What the attempt has done so far, kept even when it fails part way.
  counts: GithubImportCounts;
  // Subrequests left in this minute's budget.
  readonly budget: { left: number };
}

type Count = keyof GithubImportCounts;

function count(run: Run, field: Count, by = 1): void {
  run.counts = { ...run.counts, [field]: (run.counts[field] ?? 0) + by };
}

function spend(run: Run, cost: number): void {
  run.budget.left -= cost;
}

// Where the phase goes next: on in the same phase, or to the next one.
type Step =
  | {
      readonly kind: "on";
      readonly page: number;
      readonly since?: string;
      readonly issuesOff?: true;
    }
  | { readonly kind: "next"; readonly issuesOff?: true };

// The scheduled handler's minute of imports.
export async function runGithubImports(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  const budget = { left: TICK_BUDGET };
  let worked = 0;
  // A minute's budget fits about one page, so the list is read from a
  // place that moves each minute: the oldest import does not take every
  // minute while later ones wait.
  const listed = await catalog.listGithubImports();
  const shift =
    listed.length === 0
      ? 0
      : Math.floor(now.getTime() / 60_000) % listed.length;
  for (const entry of [...listed.slice(shift), ...listed.slice(0, shift)]) {
    if (worked >= IMPORTS_PER_TICK || budget.left < PAGE_COST) break;
    budget.left -= 2;
    try {
      const repo = await catalog.findRepo(
        entry.owner,
        entry.name,
        entry.generation,
      );
      const job =
        repo === null || repo.generation !== entry.generation
          ? null
          : await catalog.getGithubImport(repo);
      if (repo === null || job === null || job.state !== "running") {
        // Not written yet: its start may still be committing.
        const fresh =
          repo !== null &&
          job === null &&
          entry.at !== undefined &&
          now.getTime() - Date.parse(entry.at) < UNWRITTEN_ENTRY_MS;
        if (!fresh) await catalog.indexGithubImport(entry, false);
        continue;
      }
      if (await runOne(env, catalog, logger, repo, job, now, budget))
        worked += 1;
    } catch (error) {
      logger.error("github_import.failed", {
        owner: entry.owner,
        repo: entry.name,
        message: errorMessage(error),
      });
    }
  }
}

// Works on one import for a minute. False when it had to wait.
async function runOne(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  found: RepoRecord,
  start: GithubImportJob,
  now: Date,
  budget: { left: number },
): Promise<boolean> {
  // The git import may have finished with nobody reading the repository
  // since: ask, as a read would.
  const repo =
    found.state === "importing"
      ? await reconcileImport(env, catalog, found, logger)
      : found;
  // Still copying; issues wait for it.
  if (repo.state === "importing") return false;
  if (repo.state !== "active" || repo.archived !== undefined) {
    await finish(
      catalog,
      repo,
      start,
      start.counts,
      "failed",
      repo.archived !== undefined
        ? "the repository was archived"
        : "the repository's import failed",
    );
    return false;
  }
  if (
    start.notBefore !== undefined &&
    Date.parse(start.notBefore) > now.getTime()
  )
    return false;
  let token: string | undefined;
  try {
    token =
      start.token === undefined
        ? undefined
        : await open(
            env.CI_SECRETS_KEY,
            "catalog",
            start.token,
            githubImportContext(repo, start.id),
          );
  } catch {
    await finish(
      catalog,
      repo,
      start,
      start.counts,
      "failed",
      "the token could not be opened; start the import again",
    );
    return false;
  }
  // The import writes as its starter, so it goes on only while they
  // could still start it: an admin of the repository, not suspended, and
  // with no revoke of their tokens since it started. A starter who lost
  // admin, or was removed, ends it.
  const starter = await catalog.getUser(start.by);
  if (
    starter === null ||
    starter.suspended !== undefined ||
    (starter.tokensValidFrom !== undefined &&
      Date.parse(starter.tokensValidFrom) > Date.parse(start.startedAt)) ||
    !roleAtLeast(await catalog.resolveRole(repo, starter), "admin")
  ) {
    await finish(
      catalog,
      repo,
      start,
      start.counts,
      "failed",
      "the user who started the import is no longer an admin of the repository",
    );
    return false;
  }
  const kind = starter.kind ?? "human";
  let job = start;
  while (budget.left >= PAGE_COST) {
    const run: Run = {
      env,
      catalog,
      logger,
      repo,
      token,
      kind,
      job,
      counts: job.counts,
      budget,
    };
    let step: Step;
    try {
      step = await phase(run);
    } catch (error) {
      await failedPage(run, error, now);
      return true;
    }
    const index = GITHUB_IMPORT_PHASES.indexOf(job.phase);
    const nextPhase =
      step.kind === "on" ? job.phase : GITHUB_IMPORT_PHASES[index + 1];
    const at = new Date().toISOString();
    const counts = run.counts;
    const issuesOff = step.issuesOff === true || job.issuesOff === true;
    const next: GithubImportJob | null =
      nextPhase === undefined
        ? await finish(catalog, repo, job, counts, "done")
        : await catalog.updateGithubImport(repo, job.id, (current) => {
            if (current.state !== "running") return current;
            const {
              notBefore: _notBefore,
              retries: _retries,
              since: _since,
              ...rest
            } = current;
            return {
              ...rest,
              counts,
              phase: nextPhase,
              page: step.kind === "on" ? step.page : 1,
              ...(step.kind === "on" && step.since !== undefined
                ? { since: step.since }
                : {}),
              ...(issuesOff ? { issuesOff: true as const } : {}),
              updatedAt: at,
            };
          });
    spend(run, 2);
    if (next === null || next.state !== "running") {
      if (next?.state === "done")
        logger.info("github_import.done", {
          owner: repo.owner,
          repo: repo.name,
          ...next.counts,
        });
      return true;
    }
    job = next;
  }
  return true;
}

// A page that failed: wait out a rate limit, end on refused access, or
// try again next minute. What it wrote before failing is counted.
async function failedPage(run: Run, error: unknown, now: Date): Promise<void> {
  const { catalog, repo, job, logger } = run;
  const at = new Date().toISOString();
  if (error instanceof GithubRefusal && error.kind === "rate") {
    const wait = (
      error.wait ?? new Date(now.getTime() + RATE_LIMIT_WAIT_MS)
    ).toISOString();
    await catalog.updateGithubImport(repo, job.id, (current) =>
      current.state === "running"
        ? { ...current, counts: run.counts, notBefore: wait, updatedAt: at }
        : current,
    );
    logger.warn("github_import.rate_limited", {
      owner: repo.owner,
      repo: repo.name,
      until: wait,
    });
    return;
  }
  if (
    error instanceof GithubRefusal &&
    (error.kind === "auth" ||
      error.kind === "not_found" ||
      error.kind === "forbidden")
  ) {
    await finish(catalog, repo, job, run.counts, "failed", error.message);
    return;
  }
  const retries = (job.retries ?? 0) + 1;
  logger.error("github_import.page_failed", {
    owner: repo.owner,
    repo: repo.name,
    phase: job.phase,
    page: job.page,
    retries,
    message: errorMessage(error),
  });
  if (retries >= MAX_IMPORT_RETRIES) {
    await finish(
      catalog,
      repo,
      job,
      run.counts,
      "failed",
      `the ${job.phase} could not be imported: ${error instanceof GithubRefusal ? error.message : "an error in ore"}`,
    );
    return;
  }
  await catalog.updateGithubImport(repo, job.id, (current) =>
    current.state === "running"
      ? { ...current, counts: run.counts, retries, updatedAt: at }
      : current,
  );
}

async function finish(
  catalog: Catalog,
  repo: RepoRef,
  job: GithubImportJob,
  counts: GithubImportCounts,
  state: "done" | "failed",
  error?: string,
): Promise<GithubImportJob | null> {
  const now = new Date().toISOString();
  const next = await catalog.updateGithubImport(repo, job.id, (current) =>
    current.state === "running"
      ? ended({ ...current, counts }, state, now, error)
      : current,
  );
  // Only when this import ended here: another may be running now.
  if (next !== null && next.state !== "running") await unlist(catalog, repo);
  return next;
}

// GitHub's list, empty when turned off there (410).
async function list(run: Run, path: string): Promise<Page | null> {
  spend(run, 1);
  try {
    return await page(path, run.token);
  } catch (error) {
    if (error instanceof GithubRefusal && error.kind === "gone") return null;
    throw error;
  }
}

// After a page read by update time: on from its last record's time, or
// to the next page of records changed at that same time.
function after(
  job: GithubImportJob,
  items: readonly unknown[],
  more: boolean,
): Step {
  if (!more) return { kind: "next" };
  const since = sinceOf(job);
  const last = text(record(items.at(-1))["updated_at"]);
  if (last === "" || last === since)
    return {
      kind: "on",
      page: job.page + 1,
      ...(since !== undefined ? { since } : {}),
    };
  return { kind: "on", page: 1, since: last };
}

// The update time a phase read by update time is at: where it reached,
// or, at an update's start, the time the update reads from.
function sinceOf(job: GithubImportJob): string | undefined {
  return job.since ?? job.from;
}

// Fetches and writes the job's next page (or batch); where the phase
// goes next.
async function phase(run: Run): Promise<Step> {
  const job = run.job;
  const base = `/repos/${job.source}`;
  const pageQuery = `page=${job.page}`;
  const reached = sinceOf(job);
  const since =
    reached === undefined ? "" : `&since=${encodeURIComponent(reached)}`;
  switch (job.phase) {
    case "labels": {
      const got = await list(
        run,
        `${base}/labels?per_page=${LIST_PAGE_SIZE}&${pageQuery}`,
      );
      if (got === null) return { kind: "next" };
      await labels(run, got.items);
      return got.more ? { kind: "on", page: job.page + 1 } : { kind: "next" };
    }
    case "milestones": {
      const got = await list(
        run,
        `${base}/milestones?state=all&per_page=${LIST_PAGE_SIZE}&${pageQuery}`,
      );
      if (got === null) return { kind: "next" };
      await milestones(run, got.items);
      return got.more ? { kind: "on", page: job.page + 1 } : { kind: "next" };
    }
    case "items": {
      if (job.issuesOff !== true) {
        const got = await list(
          run,
          `${base}/issues?state=all&sort=updated&direction=asc&per_page=${PAGE_SIZE}&${pageQuery}${since}`,
        );
        if (got !== null) {
          await items(run, got.items);
          return after(job, got.items, got.more);
        }
        // Issues turned off: the pull requests on their own, from the
        // start.
        const pulls = await list(
          run,
          `${base}/pulls?state=all&sort=created&direction=asc&per_page=${PAGE_SIZE}&page=1`,
        );
        await pullList(run, pulls?.items ?? []);
        return pulls?.more === true
          ? { kind: "on", page: 2, issuesOff: true }
          : { kind: "next", issuesOff: true };
      }
      const got = await list(
        run,
        `${base}/pulls?state=all&sort=created&direction=asc&per_page=${PAGE_SIZE}&${pageQuery}`,
      );
      await pullList(run, got?.items ?? []);
      return got?.more === true
        ? { kind: "on", page: job.page + 1 }
        : { kind: "next" };
    }
    case "comments": {
      if (job.issuesOff !== true) {
        const got = await list(
          run,
          `${base}/issues/comments?sort=updated&direction=asc&per_page=${PAGE_SIZE}&${pageQuery}${since}`,
        );
        if (got !== null) {
          await comments(run, got.items);
          return after(job, got.items, got.more);
        }
        return { kind: "on", page: 1, issuesOff: true };
      }
      return pullComments(run);
    }
    case "index":
      // An update reindexed each record it touched.
      return job.from !== undefined ? { kind: "next" } : reindexCommented(run);
  }
}

async function labels(run: Run, items: readonly unknown[]): Promise<void> {
  let added = 0;
  let skipped = 0;
  spend(run, 2);
  await run.catalog.updateLabels(run.repo, (current) => {
    added = 0;
    skipped = 0;
    const next = [...current];
    const names = new Set(current.map((label) => label.name.toLowerCase()));
    for (const item of items) {
      const github = record(item);
      const name = labelName(github["name"]);
      if (name === "" || names.has(name.toLowerCase())) continue;
      if (next.length >= MAX_LABELS_PER_REPO) {
        skipped += 1;
        continue;
      }
      const color = text(github["color"]).toLowerCase();
      names.add(name.toLowerCase());
      next.push({
        id: crypto.randomUUID(),
        name,
        color: /^[0-9a-f]{6}$/.test(color) ? color : "ededed",
        description: cutChars(
          oneLine(text(github["description"])),
          MAX_LABEL_DESCRIPTION,
        ),
      } satisfies LabelRecord);
      added += 1;
    }
    return added === 0 ? [...current] : next;
  });
  count(run, "labels", added);
  count(run, "skipped", skipped);
}

async function milestones(run: Run, items: readonly unknown[]): Promise<void> {
  let added = 0;
  let skipped = 0;
  const now = new Date().toISOString();
  spend(run, 2);
  await run.catalog.updateMilestones(run.repo, (current) => {
    added = 0;
    skipped = 0;
    const next = [...current];
    const titles = new Set(current.map((each) => each.title));
    for (const item of items) {
      const github = record(item);
      const title = milestoneTitle(github["title"]);
      if (title === "" || titles.has(title)) continue;
      if (next.length >= MAX_MILESTONES_PER_REPO) {
        skipped += 1;
        continue;
      }
      titles.add(title);
      const closed = github["state"] === "closed";
      const due = text(github["due_on"]);
      next.push({
        id: crypto.randomUUID(),
        title,
        description: cutChars(
          text(github["description"]),
          MAX_MILESTONE_DESCRIPTION,
        ),
        dueOn: due === "" ? null : time(due, now).slice(0, 10),
        state: closed ? "closed" : "open",
        createdAt: time(github["created_at"], now),
        ...(closed ? { closedAt: time(github["closed_at"], now) } : {}),
      } satisfies MilestoneRecord);
      added += 1;
    }
    return added === 0 ? [...current] : next;
  });
  count(run, "milestones", added);
  count(run, "skipped", skipped);
}

async function reindex(
  run: Run,
  kind: "issue" | "pull",
  number: number,
): Promise<void> {
  spend(run, 3);
  try {
    await reindexRecord(run.env.SEARCH, run.catalog, run.repo, kind, number);
  } catch (error) {
    run.logger.warn("github_import.reindex_failed", {
      owner: run.repo.owner,
      repo: run.repo.name,
      number,
      message: errorMessage(error),
    });
  }
}

// One page of GitHub's issue list, which holds pull requests too: each
// pull request's own record is asked for.
async function items(run: Run, page: readonly unknown[]): Promise<void> {
  const context = await issueContext(run);
  for (const item of page) {
    const github = record(item);
    const number = integer(github["number"]);
    if (number === null || number > run.job.highest) {
      count(run, "skipped");
      continue;
    }
    if (github["pull_request"] === undefined) {
      await importIssue(run, context, github, number);
      continue;
    }
    spend(run, 1);
    const { body } = await githubRequest(
      `/repos/${run.job.source}/pulls/${number}`,
      run.token,
    );
    await importPull(run, record(body), number);
  }
}

async function pullList(run: Run, page: readonly unknown[]): Promise<void> {
  for (const item of page) {
    const github = record(item);
    const number = integer(github["number"]);
    if (number === null || number > run.job.highest) {
      count(run, "skipped");
      continue;
    }
    await importPull(run, github, number);
  }
}

async function importPull(
  run: Run,
  github: Record<string, unknown>,
  number: number,
): Promise<void> {
  const now = new Date().toISOString();
  const head = record(github["head"]);
  const headSha = text(head["sha"]);
  const createdAt = time(github["created_at"], now);
  const mergedAt = text(github["merged_at"]);
  const merged = mergedAt !== "";
  const state: "open" | "closed" | "merged" = merged
    ? "merged"
    : github["state"] === "open"
      ? "open"
      : "closed";
  const closedAt = time(github["closed_at"], now);
  const mergeCommit = text(github["merge_commit_sha"]);
  const pull: PullRequestRecord = {
    number,
    title:
      cutChars(oneLine(text(github["title"])), MAX_PULL_TITLE) ||
      `Pull request ${number}`,
    body: cutBytes(text(github["body"]), MAX_PULL_BODY_BYTES),
    state: merged ? "merged" : "closed",
    author: run.job.by,
    base: text(record(github["base"])["ref"]) || run.repo.defaultBranch,
    head: text(head["ref"]) || `pull/${number}`,
    trackedHead: headSha,
    createdAt,
    updatedAt: time(github["updated_at"], createdAt),
    ...(merged
      ? {
          merge: {
            at: time(mergedAt, closedAt),
            by: null,
            method: "external" as const,
            commit: mergeCommit || headSha,
            head: headSha,
            base: null,
          },
        }
      : // Open on GitHub: closed here when imported.
        { closedAt: state === "open" ? now : closedAt }),
    importedFrom: {
      url: htmlUrl(github["html_url"]),
      author: login(github["user"]),
      state,
    },
  };
  spend(run, 4);
  const written = await run.catalog.importRecord(run.repo, {
    kind: "pull",
    value: pull,
  });
  if (written === "taken") {
    count(run, "skipped");
    return;
  }
  if (written === "added") count(run, "pulls");
  else if (
    run.job.from !== undefined &&
    !(await refreshed(run, { kind: "pull", value: pull }))
  )
    return;
  await reindex(run, "pull", number);
}

interface IssueContext {
  readonly labelIds: Map<string, string>;
  readonly milestoneIds: Map<string, string>;
  // Issues each milestone holds, as the import adds to them.
  readonly milestoneSizes: Map<string, number>;
}

async function issueContext(run: Run): Promise<IssueContext> {
  spend(run, 2);
  const [labelSet, milestoneSet] = await Promise.all([
    run.catalog.getLabels(run.repo),
    run.catalog.getMilestones(run.repo),
  ]);
  return {
    labelIds: new Map(
      labelSet.map((label) => [label.name.toLowerCase(), label.id]),
    ),
    milestoneIds: new Map(milestoneSet.map((each) => [each.title, each.id])),
    milestoneSizes: new Map(),
  };
}

// The milestone an issue goes in, while it has room (as issues.ts holds
// a milestone to MAX_ISSUES_PER_MILESTONE).
async function milestoneFor(
  run: Run,
  context: IssueContext,
  title: string,
): Promise<string | undefined> {
  const id = context.milestoneIds.get(title);
  if (id === undefined) return undefined;
  let size = context.milestoneSizes.get(id);
  if (size === undefined) {
    spend(run, 1);
    size = (await run.catalog.getMilestoneIssues(run.repo, id)).length;
  }
  if (size >= MAX_ISSUES_PER_MILESTONE) {
    context.milestoneSizes.set(id, size);
    return undefined;
  }
  context.milestoneSizes.set(id, size + 1);
  return id;
}

async function importIssue(
  run: Run,
  context: IssueContext,
  github: Record<string, unknown>,
  number: number,
): Promise<void> {
  const now = new Date().toISOString();
  const createdAt = time(github["created_at"], now);
  const closed = github["state"] === "closed";
  const labelsOf = Array.isArray(github["labels"]) ? github["labels"] : [];
  const ids = [
    ...new Set(
      labelsOf.flatMap((label) => {
        const id = context.labelIds.get(
          labelName(record(label)["name"]).toLowerCase(),
        );
        return id === undefined ? [] : [id];
      }),
    ),
  ].slice(0, MAX_LABELS_PER_ISSUE);
  const title = milestoneTitle(record(github["milestone"])["title"]);
  const milestone =
    title === "" ? undefined : await milestoneFor(run, context, title);
  const issue: IssueRecord = {
    number,
    title:
      cutChars(oneLine(text(github["title"])), MAX_ISSUE_TITLE) ||
      `Issue ${number}`,
    body: cutBytes(text(github["body"]), MAX_ISSUE_BODY_BYTES),
    state: closed ? "closed" : "open",
    author: run.job.by,
    labels: ids,
    assignees: [],
    comments: 0,
    createdAt,
    updatedAt: time(github["updated_at"], createdAt),
    ...(closed
      ? {
          closedAt: time(github["closed_at"], now),
          closeReason:
            github["state_reason"] === "not_planned"
              ? ("not_planned" as const)
              : ("completed" as const),
        }
      : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    importedFrom: {
      url: htmlUrl(github["html_url"]),
      author: login(github["user"]),
    },
  };
  spend(run, 4);
  const written = await run.catalog.importRecord(run.repo, {
    kind: "issue",
    value: issue,
  });
  if (written === "taken") {
    if (milestone !== undefined)
      context.milestoneSizes.set(
        milestone,
        (context.milestoneSizes.get(milestone) ?? 1) - 1,
      );
    count(run, "skipped");
    return;
  }
  if (written === "added") count(run, "issues");
  else if (
    run.job.from !== undefined &&
    !(await refreshed(run, { kind: "issue", value: issue }))
  )
    return;
  // Again for one an earlier attempt wrote: both are idempotent.
  if (milestone !== undefined) {
    spend(run, 5);
    await run.catalog.syncMilestoneIssue(run.repo, number, undefined);
  }
  await reindex(run, "issue", number);
}

// An update's newer copy of a record imported before, written when it
// changed. False when nothing needs writing after it (no change, or the
// number holds something else now).
async function refreshed(
  run: Run,
  record:
    | { readonly kind: "issue"; readonly value: IssueRecord }
    | { readonly kind: "pull"; readonly value: PullRequestRecord },
): Promise<boolean> {
  spend(run, 2);
  const result = await run.catalog.refreshImported(run.repo, record);
  if (result === "updated") count(run, "updated");
  return result === "updated";
}

async function importComment(
  run: Run,
  github: Record<string, unknown>,
  number: number,
): Promise<void> {
  const id = integer(github["id"]);
  if (id === null) {
    count(run, "skipped");
    return;
  }
  const now = new Date().toISOString();
  const createdAt = time(github["created_at"], now);
  const importedFrom = {
    url: htmlUrl(github["html_url"]),
    author: login(github["user"]),
  };
  const body = cutBytes(text(github["body"]), MAX_COMMENT_BYTES);
  spend(run, 4);
  let kind: "issue" | "pull" = "issue";
  let result = await run.catalog.importComment(run.repo, number, {
    kind: "issue",
    value: {
      id: await importedCommentId(run.job.source, id, "issue", createdAt),
      author: run.job.by,
      authorKind: run.kind,
      body,
      createdAt,
      importedFrom,
    },
  });
  if (result === "missing") {
    kind = "pull";
    spend(run, 4);
    result = await run.catalog.importComment(run.repo, number, {
      kind: "pull",
      value: {
        id: await importedCommentId(run.job.source, id, "pull", createdAt),
        author: run.job.by,
        authorKind: run.kind,
        body,
        at: createdAt,
        resolved: false,
        replies: [],
        importedFrom,
      },
    });
  }
  if (result === "added") {
    count(run, "comments");
    // A first import reindexes commented issues in its last phase.
    if (run.job.from !== undefined) await reindex(run, kind, number);
  } else if (result !== "exists") count(run, "skipped");
}

async function comments(run: Run, page: readonly unknown[]): Promise<void> {
  for (const item of page) {
    const github = record(item);
    const number = integer(
      Number(/\/issues\/(\d+)$/.exec(text(github["issue_url"]))?.[1]),
    );
    if (number === null || number > run.job.highest) {
      count(run, "skipped");
      continue;
    }
    await importComment(run, github, number);
  }
}

// With GitHub's issues turned off: each imported pull request's comments,
// from the number the phase reached.
async function pullComments(run: Run): Promise<Step> {
  let number = run.job.page;
  while (number <= run.job.highest) {
    if (run.budget.left < PAGE_COST) return { kind: "on", page: number };
    spend(run, 1);
    const pull = await run.catalog.getPull(run.repo, number);
    if (pull?.importedFrom !== undefined) {
      for (let at = 1; at <= MAX_PULL_COMMENT_PAGES; at++) {
        const got = await list(
          run,
          `/repos/${run.job.source}/issues/${number}/comments?per_page=${PAGE_SIZE}&page=${at}`,
        );
        for (const item of got?.items ?? [])
          await importComment(run, record(item), number);
        if (got?.more !== true) break;
        if (at === MAX_PULL_COMMENT_PAGES) count(run, "skipped");
      }
    }
    number += 1;
  }
  return { kind: "next" };
}

// The search index of imported issues that got comments, from the
// number the phase reached: an issue's comments are part of its text.
async function reindexCommented(run: Run): Promise<Step> {
  let number = run.job.page;
  const end = Math.min(run.job.highest, number + INDEX_BATCH - 1);
  while (number <= end) {
    if (run.budget.left < PAGE_COST) return { kind: "on", page: number };
    spend(run, 1);
    const issue = await run.catalog.getIssue(run.repo, number);
    if (issue?.importedFrom !== undefined && issue.comments > 0) {
      // Reading the issue's text reads each of its comments.
      spend(run, issue.comments);
      await reindex(run, "issue", number);
    }
    number += 1;
  }
  return number > run.job.highest
    ? { kind: "next" }
    : { kind: "on", page: number };
}
