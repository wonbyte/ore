// Checks on a commit. A user or an agent with write access posts a check
// (a linter, a test suite, a scanner) with a status, a conclusion, a
// summary and annotations on file lines. Its id is "<login>/<name>", so a
// check is always its poster's: nobody posts as another, and "ore/ci" is
// ore's own pipeline, computed from the CI run, never posted.
//
// Branch rules name checks in requiredChecks; a pull request merges once
// each named check has concluded success, neutral or skipped on its head
// commit (see blockers.ts). Posting the same name again updates the
// check; annotations, when given, replace the earlier ones.

import {
  MAX_ANNOTATIONS_PER_CHECK,
  MAX_CHECK_RECORD_BYTES,
  type AnnotationLevel,
  type CheckAnnotation,
  type CheckConclusion,
  type CheckRecord,
  type CheckStatus,
  type CheckSummary,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import type { CheckEvent } from "../events/check";
import { isValidOid } from "../git/refs";
import { json, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { commitOrNull, tipRuns } from "./refs";

export const ORE_CI = "ore/ci";
const CHECK_PART = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const STATUSES: ReadonlySet<CheckStatus> = new Set([
  "queued",
  "in_progress",
  "completed",
]);
const CONCLUSIONS: ReadonlySet<CheckConclusion> = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
]);
const LEVELS: ReadonlySet<AnnotationLevel> = new Set([
  "notice",
  "warning",
  "failure",
]);
const MAX_TITLE = 256;
const MAX_SUMMARY_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 4 * 1024;
const MAX_URL = 2048;
const MAX_LINE = 10_000_000;
const encoder = new TextEncoder();

// The state of a check that the merge decision reads.
export interface CheckState {
  readonly status: CheckStatus;
  readonly conclusion?: CheckConclusion;
}

// ---- parsing -------------------------------------------------------------------

function shaParam(context: ApiContext): string {
  const sha = param(context, "sha");
  if (!isValidOid(sha)) throw new HttpError("not_found", "commit not found");
  return sha;
}

function optionalText(
  value: unknown,
  field: string,
  maxBytes: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || encoder.encode(value).byteLength > maxBytes)
    throw new HttpError(
      "unprocessable",
      `${field} must be text of at most ${maxBytes} bytes`,
    );
  return value;
}

function parseUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let url: URL | null = null;
  try {
    url = typeof value === "string" ? new URL(value) : null;
  } catch {
    url = null;
  }
  if (
    url === null ||
    url.protocol !== "https:" ||
    String(value).length > MAX_URL
  )
    throw new HttpError(
      "unprocessable",
      `detailsUrl must be an https URL of at most ${MAX_URL} characters`,
    );
  return url.toString();
}

function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    !path.startsWith("/") &&
    !/[\0\n\r]/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function lineNumber(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_LINE
  )
    throw new HttpError(
      "unprocessable",
      `${field} must be a positive line number`,
    );
  return value;
}

function parseAnnotations(value: unknown): CheckAnnotation[] {
  if (!Array.isArray(value) || value.length > MAX_ANNOTATIONS_PER_CHECK)
    throw new HttpError(
      "unprocessable",
      `annotations must be a list of at most ${MAX_ANNOTATIONS_PER_CHECK}`,
    );
  return value.map((raw: unknown, index) => {
    const where = `annotations[${index}]`;
    if (typeof raw !== "object" || raw === null)
      throw new HttpError("unprocessable", `${where} must be an object`);
    const entry = raw as Record<string, unknown>;
    const path = entry["path"];
    if (typeof path !== "string" || !validPath(path))
      throw new HttpError("unprocessable", `${where}.path must be a file path`);
    const line = lineNumber(entry["line"], `${where}.line`);
    const level = entry["level"] ?? "failure";
    if (!LEVELS.has(level as AnnotationLevel))
      throw new HttpError(
        "unprocessable",
        `${where}.level must be notice, warning or failure`,
      );
    const message = optionalText(
      entry["message"],
      `${where}.message`,
      MAX_MESSAGE_BYTES,
    );
    if (message === undefined || message.trim() === "")
      throw new HttpError("unprocessable", `${where}.message is required`);
    const title = optionalText(entry["title"], `${where}.title`, MAX_TITLE);
    const annotation: CheckAnnotation = {
      path,
      line,
      level: level as AnnotationLevel,
      message,
      ...(title !== undefined ? { title } : {}),
    };
    if (entry["endLine"] === undefined) return annotation;
    const endLine = lineNumber(entry["endLine"], `${where}.endLine`);
    if (endLine < line)
      throw new HttpError("unprocessable", `${where}.endLine is before line`);
    return { ...annotation, endLine };
  });
}

// ---- ore's own pipeline as a check ------------------------------------------------

// ore/ci for a commit, from the CI run started for it (on any ref).
export function ciCheck(status: string | undefined): CheckState | undefined {
  switch (status) {
    case undefined:
      return undefined;
    case "passed":
      return { status: "completed", conclusion: "success" };
    case "failed":
      return { status: "completed", conclusion: "failure" };
    case "cancelled":
      return { status: "completed", conclusion: "cancelled" };
    case "queued":
      return { status: "queued" };
    case "running":
      return { status: "in_progress" };
    default:
      // not_started (the run could not be dispatched) or unknown (expired,
      // or ore-ci could not be asked): it will not pass by waiting, so it
      // counts as failed until CI is run again.
      return { status: "completed", conclusion: "failure" };
  }
}

// Every check on a commit: ore/ci (when a run exists) and those posted.
// `ciStatus` is the run's status when the caller already has it (null:
// no run).
export async function commitChecks(
  context: ApiContext,
  repo: RepoRecord,
  sha: string,
  ciStatus?: string | null,
): Promise<{ id: string; state: CheckState; summary?: CheckSummary }[]> {
  const [posted, status] = await Promise.all([
    context.catalog.listChecks(repo, sha),
    ciStatus !== undefined
      ? Promise.resolve(ciStatus ?? undefined)
      : tipRuns(context, repo, [{ name: sha, oid: sha }]).then(
          (runs) => runs.get(sha)?.status,
        ),
  ]);
  const ci = ciCheck(status);
  return [
    ...(ci !== undefined ? [{ id: ORE_CI, state: ci }] : []),
    ...posted.map((summary) => ({
      id: summary.id,
      state: {
        status: summary.status,
        ...(summary.conclusion !== undefined
          ? { conclusion: summary.conclusion }
          : {}),
      },
      summary,
    })),
  ];
}

export function checkView(entry: {
  id: string;
  state: CheckState;
  summary?: CheckSummary;
}) {
  return {
    id: entry.id,
    status: entry.state.status,
    ...(entry.state.conclusion !== undefined
      ? { conclusion: entry.state.conclusion }
      : {}),
    ...(entry.summary !== undefined
      ? { updatedAt: entry.summary.updatedAt }
      : {}),
  };
}

export async function checksView(
  context: ApiContext,
  repo: RepoRecord,
  sha: string,
  ciStatus?: string | null,
) {
  return (await commitChecks(context, repo, sha, ciStatus)).map(checkView);
}

// ---- handlers --------------------------------------------------------------------

export const putCheck: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to post a check");
  const sha = shaParam(context);
  const name = param(context, "checkName");
  if (!CHECK_PART.test(name))
    throw new HttpError(
      "unprocessable",
      "a check name is 1 to 63 lower-case letters, digits, '.', '_' or '-'",
    );
  const login = principal.user.login;
  if (login === "ore" || !CHECK_PART.test(login))
    throw new HttpError(
      "forbidden",
      `checks are named after their poster, and "${login}" cannot name one`,
    );
  const id = `${login}/${name}`;
  const body = await readJson<Record<string, unknown>>(context.request);
  const conclusion = body["conclusion"];
  if (
    conclusion !== undefined &&
    !CONCLUSIONS.has(conclusion as CheckConclusion)
  )
    throw new HttpError(
      "unprocessable",
      "conclusion must be success, failure, neutral, cancelled, skipped or timed_out",
    );
  // Neither given: an update keeps the check's status and conclusion (a
  // new check starts in progress).
  const keep = body["status"] === undefined && conclusion === undefined;
  const status =
    body["status"] ?? (conclusion !== undefined ? "completed" : "in_progress");
  if (!STATUSES.has(status as CheckStatus))
    throw new HttpError(
      "unprocessable",
      "status must be queued, in_progress or completed",
    );
  if ((status === "completed") !== (conclusion !== undefined))
    throw new HttpError(
      "unprocessable",
      "a completed check needs a conclusion, and only a completed check has one",
    );
  const title = optionalText(body["title"], "title", MAX_TITLE);
  const summary = optionalText(body["summary"], "summary", MAX_SUMMARY_BYTES);
  const detailsUrl = parseUrl(body["detailsUrl"]);
  const annotations =
    body["annotations"] !== undefined
      ? parseAnnotations(body["annotations"])
      : undefined;

  if ((await commitOrNull(context, repo, sha)) === null)
    throw new HttpError(
      "unprocessable",
      `${sha} is not a commit in this repository`,
    );

  const now = new Date().toISOString();
  // A check some branch rule requires is not kept off a commit that
  // others filled.
  const required = (await context.catalog.getBranchRules(repo)).rules.some(
    (rule) => rule.requiredChecks?.includes(id) === true,
  );
  const { check, previous } = await context.catalog.putCheck(
    repo,
    sha,
    id,
    (current) => {
      const nextStatus =
        keep && current !== null ? current.status : (status as CheckStatus);
      const nextConclusion =
        keep && current !== null
          ? current.conclusion
          : (conclusion as CheckConclusion | undefined);
      const next: CheckRecord = {
        id,
        sha,
        by: login,
        byKind: principal.user.kind ?? "human",
        status: nextStatus,
        ...(nextConclusion !== undefined ? { conclusion: nextConclusion } : {}),
        title: title ?? current?.title,
        summary: summary ?? current?.summary,
        detailsUrl: detailsUrl ?? current?.detailsUrl,
        annotations: annotations ?? current?.annotations ?? [],
        startedAt: current?.startedAt ?? now,
        ...(nextStatus === "completed"
          ? {
              completedAt:
                current?.status === "completed" && current.completedAt
                  ? current.completedAt
                  : now,
            }
          : {}),
        updatedAt: now,
      } as CheckRecord;
      const clean = JSON.parse(JSON.stringify(next)) as CheckRecord;
      if (
        encoder.encode(JSON.stringify(clean)).byteLength >
        MAX_CHECK_RECORD_BYTES
      )
        throw new HttpError(
          "unprocessable",
          `the check is larger than ${MAX_CHECK_RECORD_BYTES} bytes; send fewer or shorter annotations`,
        );
      return clean;
    },
    required,
  );
  if (
    previous === null ||
    previous.status !== check.status ||
    previous.conclusion !== check.conclusion
  )
    await emitCheck(
      context,
      repo,
      check,
      previous === null ? "created" : "updated",
    );
  return json(check, previous === null ? 201 : 200);
};

export const listChecks: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const sha = shaParam(context);
  return json({ sha, checks: await checksView(context, repo, sha) });
};

export const getCheck: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const sha = shaParam(context);
  const id = `${param(context, "checkOwner")}/${param(context, "checkName")}`;
  if (id === ORE_CI) {
    const ci = (await commitChecks(context, repo, sha)).find(
      (entry) => entry.id === ORE_CI,
    );
    if (ci === undefined)
      throw new HttpError("not_found", "no CI run for this commit");
    return json({ id, sha, ...ci.state });
  }
  const check = await context.catalog.getCheck(repo, sha, id);
  if (check === null) throw new HttpError("not_found", "check not found");
  return json(check);
};

async function emitCheck(
  context: ApiContext,
  repo: RepoRecord,
  check: CheckRecord,
  action: CheckEvent["action"],
): Promise<void> {
  const event: CheckEvent = {
    type: "check",
    action,
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    sha: check.sha,
    check: check.id,
    status: check.status,
    ...(check.conclusion !== undefined ? { conclusion: check.conclusion } : {}),
    by: check.by,
    at: check.updatedAt,
    requestId: context.logger.requestId,
  };
  context.logger.info(`check.${action}`, {
    owner: repo.owner,
    repo: repo.name,
    sha: check.sha,
    check: check.id,
    status: check.status,
    conclusion: check.conclusion,
  });
  try {
    await context.env.REPO_OBJECT.getByName(
      repo.artifactsName,
    ).enqueuePushEvents([event]);
  } catch (error) {
    context.logger.error("check.event_failed", {
      owner: repo.owner,
      repo: repo.name,
      check: check.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
