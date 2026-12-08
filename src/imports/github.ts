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
//   pulls       pull requests, which ore keeps closed or merged, as their
//               branches did not come with them
//   issues      issues (GitHub's issue list also holds the pull requests;
//               those are skipped)
//   comments    conversation comments: on an issue, a comment; on a pull
//               request, a thread on the pull request as a whole
//
// Every record keeps its GitHub number, so "#12" in a text still means the
// same thing. startGithubImport moved the repository's next number past
// the highest on GitHub, so issues opened on ore meanwhile are numbered
// after them; GitHub items opened after the import started are left out.
//
// Each write is idempotent: a record is written only where its number is
// free, and a comment's id is derived from its GitHub id. A page that
// fails part way is fetched and written again whole.
//
// Nothing an import writes notifies anyone or calls a webhook: the people
// in a GitHub conversation are not ore users, and a thousand old issues
// are not news. Records go into the search index as they are written.
//
// Review comments on lines of a diff are not imported: the commits they
// name are often not in the repository, nor the branches.

import { open, seal } from "../ci/sealed";
import type { Catalog } from "../catalog/catalog";
import {
  GITHUB_IMPORT_PHASES,
  MAX_COMMENT_BYTES,
  MAX_ISSUE_BODY_BYTES,
  MAX_ISSUE_TITLE,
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
const PAGE_SIZE = 100;
// Pages one import fetches in one minute, and imports worked on in one
// minute: each page is up to a hundred records of a few catalog writes,
// well inside one invocation's subrequests.
export const PAGES_PER_TICK = 3;
export const IMPORTS_PER_TICK = 2;
// A page that keeps failing (GitHub down, a record ore cannot write) ends
// the import after this many minutes in a row.
export const MAX_IMPORT_RETRIES = 10;
// How long to wait for GitHub's rate limit when it does not say.
const RATE_LIMIT_WAIT_MS = 60_000;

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
    readonly kind: "auth" | "not_found" | "rate" | "gone" | "other",
    readonly wait?: Date,
  ) {
    super(message);
  }
}

interface Page {
  readonly items: readonly unknown[];
  readonly more: boolean;
}

async function github(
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
    });
  } catch (error) {
    throw new GithubRefusal(
      `GitHub could not be reached: ${errorMessage(error)}`,
      "other",
    );
  }
  const remaining = response.headers.get("x-ratelimit-remaining");
  if (
    response.status === 429 ||
    (response.status === 403 &&
      (remaining === "0" || response.headers.has("retry-after")))
  ) {
    await response.body?.cancel();
    const retryAfter = Number(response.headers.get("retry-after"));
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const wait =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? new Date(Date.now() + retryAfter * 1000)
        : Number.isFinite(reset) && reset > 0
          ? new Date(reset * 1000)
          : new Date(Date.now() + RATE_LIMIT_WAIT_MS);
    throw new GithubRefusal(
      "GitHub's rate limit for this import ran out",
      "rate",
      wait,
    );
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new GithubRefusal(
      "GitHub refused the token; give one that can read the repository",
      "auth",
    );
  }
  if (response.status === 404 || response.status === 403) {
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
  const { body, more } = await github(path, token);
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
// pull request number (0 when it has none).
export async function probeGithub(
  source: string,
  token: string | undefined,
): Promise<number> {
  await github(`/repos/${source}`, token);
  const newest = async (list: "issues" | "pulls") => {
    try {
      const { items } = await page(
        `/repos/${source}/${list}?state=all&sort=created&direction=desc&per_page=1`,
        token,
      );
      return integer(record(items[0])["number"]) ?? 0;
    } catch (error) {
      // Issues turned off on GitHub: only pull requests have numbers.
      if (error instanceof GithubRefusal && error.kind === "gone") return 0;
      throw error;
    }
  };
  const [issues, pulls] = await Promise.all([
    newest("issues"),
    newest("pulls"),
  ]);
  return Math.max(issues, pulls);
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
  }: {
    readonly source: string;
    readonly by: string;
    readonly token: string | undefined;
    readonly highest: number;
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
  // Listed first: should the job's write fail, the entry is dropped by
  // the next minute's handler, which finds no running import.
  await catalog.indexGithubImport(repo, true);
  try {
    await catalog.startGithubImport(repo, job);
  } catch (error) {
    await catalog.indexGithubImport(repo, false).catch(() => undefined);
    throw error;
  }
  return job;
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
  await catalog.indexGithubImport(repo, false);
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
}

// The scheduled handler's minute of imports.
export async function runGithubImports(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  now = new Date(),
): Promise<void> {
  let worked = 0;
  for (const entry of await catalog.listGithubImports()) {
    if (worked >= IMPORTS_PER_TICK) break;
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
        await catalog.indexGithubImport(entry, false);
        continue;
      }
      if (await runOne(env, catalog, logger, repo, job, now)) worked += 1;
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
  repo: RepoRecord,
  start: GithubImportJob,
  now: Date,
): Promise<boolean> {
  // The git import is still copying; issues wait for it.
  if (repo.state === "importing") return false;
  if (repo.state !== "active" || repo.archived !== undefined) {
    await finish(
      catalog,
      repo,
      start,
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
      "failed",
      "the token could not be opened; start the import again",
    );
    return false;
  }
  const importer = await catalog.getUser(start.by);
  const run: Run = {
    env,
    catalog,
    logger,
    repo,
    token,
    kind: importer?.kind ?? "human",
  };
  let job = start;
  for (let pages = 0; pages < PAGES_PER_TICK; pages++) {
    let result: { counts: GithubImportCounts; more: boolean };
    try {
      result = await phase(run, job);
    } catch (error) {
      if (error instanceof GithubRefusal && error.kind === "rate") {
        const wait = (
          error.wait ?? new Date(now.getTime() + RATE_LIMIT_WAIT_MS)
        ).toISOString();
        await catalog.updateGithubImport(repo, job.id, (current) =>
          current.state === "running"
            ? {
                ...current,
                notBefore: wait,
                updatedAt: new Date().toISOString(),
              }
            : current,
        );
        logger.warn("github_import.rate_limited", {
          owner: repo.owner,
          repo: repo.name,
          until: wait,
        });
        return true;
      }
      if (
        error instanceof GithubRefusal &&
        (error.kind === "auth" || error.kind === "not_found")
      ) {
        await finish(catalog, repo, job, "failed", error.message);
        return true;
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
          "failed",
          `the ${job.phase} could not be imported: ${error instanceof GithubRefusal ? error.message : "an error in ore"}`,
        );
        return true;
      }
      await catalog.updateGithubImport(repo, job.id, (current) =>
        current.state === "running"
          ? { ...current, retries, updatedAt: new Date().toISOString() }
          : current,
      );
      return true;
    }
    const index = GITHUB_IMPORT_PHASES.indexOf(job.phase);
    const nextPhase = result.more ? job.phase : GITHUB_IMPORT_PHASES[index + 1];
    const at = new Date().toISOString();
    const counted = { ...job, counts: result.counts };
    const next: GithubImportJob | null =
      nextPhase === undefined
        ? await finish(catalog, repo, counted, "done")
        : await catalog.updateGithubImport(repo, job.id, (current) => {
            if (current.state !== "running") return current;
            const {
              notBefore: _notBefore,
              retries: _retries,
              ...rest
            } = current;
            return {
              ...rest,
              counts: result.counts,
              phase: nextPhase,
              page: result.more ? current.page + 1 : 1,
              updatedAt: at,
            };
          });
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

async function finish(
  catalog: Catalog,
  repo: RepoRef,
  job: GithubImportJob,
  state: "done" | "failed",
  error?: string,
): Promise<GithubImportJob | null> {
  const now = new Date().toISOString();
  const next = await catalog.updateGithubImport(repo, job.id, (current) =>
    current.state === "running"
      ? ended({ ...current, counts: job.counts }, state, now, error)
      : current,
  );
  await catalog.indexGithubImport(repo, false);
  return next;
}

// Fetches and writes the job's next page; the counts after it, and
// whether the phase has more pages.
async function phase(
  run: Run,
  job: GithubImportJob,
): Promise<{ counts: GithubImportCounts; more: boolean }> {
  const query = `per_page=${PAGE_SIZE}&page=${job.page}`;
  const base = `/repos/${job.source}`;
  const get = async (path: string): Promise<Page> => {
    try {
      return await page(path, run.token);
    } catch (error) {
      // Issues turned off on GitHub: nothing to import in this phase.
      if (error instanceof GithubRefusal && error.kind === "gone")
        return { items: [], more: false };
      throw error;
    }
  };
  switch (job.phase) {
    case "labels": {
      const { items, more } = await get(`${base}/labels?${query}`);
      return { counts: await labels(run, job.counts, items), more };
    }
    case "milestones": {
      const { items, more } = await get(
        `${base}/milestones?state=all&sort=due_on&direction=asc&${query}`,
      );
      return { counts: await milestones(run, job.counts, items), more };
    }
    case "pulls": {
      const { items, more } = await get(
        `${base}/pulls?state=all&sort=created&direction=asc&${query}`,
      );
      return { counts: await pulls(run, job, items), more };
    }
    case "issues": {
      const { items, more } = await get(
        `${base}/issues?state=all&sort=created&direction=asc&${query}`,
      );
      return { counts: await issues(run, job, items), more };
    }
    case "comments": {
      const { items, more } = await get(
        `${base}/issues/comments?sort=created&direction=asc&${query}`,
      );
      return { counts: await comments(run, job, items), more };
    }
  }
}

async function labels(
  run: Run,
  counts: GithubImportCounts,
  items: readonly unknown[],
): Promise<GithubImportCounts> {
  let added = 0;
  let skipped = 0;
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
  return {
    ...counts,
    labels: counts.labels + added,
    skipped: counts.skipped + skipped,
  };
}

async function milestones(
  run: Run,
  counts: GithubImportCounts,
  items: readonly unknown[],
): Promise<GithubImportCounts> {
  let added = 0;
  let skipped = 0;
  const now = new Date().toISOString();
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
  return {
    ...counts,
    milestones: counts.milestones + added,
    skipped: counts.skipped + skipped,
  };
}

async function reindex(
  run: Run,
  kind: "issue" | "pull",
  number: number,
): Promise<void> {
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

async function pulls(
  run: Run,
  job: GithubImportJob,
  items: readonly unknown[],
): Promise<GithubImportCounts> {
  let { pulls: added, skipped } = job.counts;
  const now = new Date().toISOString();
  for (const item of items) {
    const github = record(item);
    const number = integer(github["number"]);
    if (number === null || number > job.highest) {
      skipped += 1;
      continue;
    }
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
      author: job.by,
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
    if (
      await run.catalog.importRecord(run.repo, { kind: "pull", value: pull })
    ) {
      added += 1;
      await reindex(run, "pull", number);
    }
  }
  return { ...job.counts, pulls: added, skipped };
}

async function issues(
  run: Run,
  job: GithubImportJob,
  items: readonly unknown[],
): Promise<GithubImportCounts> {
  let { issues: added, skipped } = job.counts;
  const now = new Date().toISOString();
  const [labelSet, milestoneSet] = await Promise.all([
    run.catalog.getLabels(run.repo),
    run.catalog.getMilestones(run.repo),
  ]);
  const labelIds = new Map(
    labelSet.map((label) => [label.name.toLowerCase(), label.id]),
  );
  const milestoneIds = new Map(
    milestoneSet.map((each) => [each.title, each.id]),
  );
  for (const item of items) {
    const github = record(item);
    // GitHub's issue list holds pull requests too; the pulls phase took
    // them.
    if (github["pull_request"] !== undefined) continue;
    const number = integer(github["number"]);
    if (number === null || number > job.highest) {
      skipped += 1;
      continue;
    }
    const createdAt = time(github["created_at"], now);
    const closed = github["state"] === "closed";
    const labelsOf = Array.isArray(github["labels"]) ? github["labels"] : [];
    const ids = [
      ...new Set(
        labelsOf.flatMap((label) => {
          const id = labelIds.get(
            labelName(record(label)["name"]).toLowerCase(),
          );
          return id === undefined ? [] : [id];
        }),
      ),
    ].slice(0, MAX_LABELS_PER_ISSUE);
    const milestone = milestoneIds.get(
      milestoneTitle(record(github["milestone"])["title"]),
    );
    const issue: IssueRecord = {
      number,
      title:
        cutChars(oneLine(text(github["title"])), MAX_ISSUE_TITLE) ||
        `Issue ${number}`,
      body: cutBytes(text(github["body"]), MAX_ISSUE_BODY_BYTES),
      state: closed ? "closed" : "open",
      author: job.by,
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
    if (
      await run.catalog.importRecord(run.repo, { kind: "issue", value: issue })
    ) {
      added += 1;
      if (milestone !== undefined)
        await run.catalog.syncMilestoneIssue(run.repo, number, undefined);
      await reindex(run, "issue", number);
    }
  }
  return { ...job.counts, issues: added, skipped };
}

async function comments(
  run: Run,
  job: GithubImportJob,
  items: readonly unknown[],
): Promise<GithubImportCounts> {
  let { comments: added, skipped } = job.counts;
  const now = new Date().toISOString();
  const touched = new Set<number>();
  for (const item of items) {
    const github = record(item);
    const id = integer(github["id"]);
    const number = integer(
      Number(/\/issues\/(\d+)$/.exec(text(github["issue_url"]))?.[1]),
    );
    if (id === null || number === null || number > job.highest) {
      skipped += 1;
      continue;
    }
    const createdAt = time(github["created_at"], now);
    const importedFrom = {
      url: htmlUrl(github["html_url"]),
      author: login(github["user"]),
    };
    let result = await run.catalog.importComment(run.repo, number, {
      kind: "issue",
      value: {
        id: await importedCommentId(job.source, id, "issue", createdAt),
        author: job.by,
        authorKind: run.kind,
        body: cutBytes(text(github["body"]), MAX_COMMENT_BYTES),
        createdAt,
        importedFrom,
      },
    });
    if (result === "missing")
      result = await run.catalog.importComment(run.repo, number, {
        kind: "pull",
        value: {
          id: await importedCommentId(job.source, id, "pull", createdAt),
          author: job.by,
          authorKind: run.kind,
          body: cutBytes(text(github["body"]), MAX_COMMENT_BYTES),
          at: createdAt,
          resolved: false,
          replies: [],
          importedFrom,
        },
      });
    if (result === "added") {
      added += 1;
      touched.add(number);
    } else if (result !== "exists") skipped += 1;
  }
  // An issue's index holds its comments' text.
  for (const number of touched)
    if ((await run.catalog.getIssue(run.repo, number)) !== null)
      await reindex(run, "issue", number);
  return { ...job.counts, comments: added, skipped };
}
