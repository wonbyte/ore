// Issues: bugs, tasks and questions, with labels, assignees and comments.
// They share one number sequence with pull requests, so "#12" names one
// thing in a repository, and a pull request whose title or body says
// "closes #12" (or fixes, resolves) closes issue 12 when it is merged
// into the default branch.
//
// Who may do what:
//   read       see issues, labels and comments
//   signed in  open an issue, comment (any reader with a token that is
//              not read-only)
//   author     edit the title and body, close and reopen their own issue;
//              edit their own comments
//   write      all of the above on any issue, set labels and assignees,
//              manage the label set
//
// A read-scoped token never writes, even where the role would allow it.

import { refuseIfLocked } from "./locks";
import { editMentions, mentionField, mentions } from "../mentions";
import { effectiveRole, type Principal } from "../auth/principal";
import {
  isValidName,
  MAX_ASSIGNEES_PER_ISSUE,
  MAX_CLOSED_BY_PULL,
  MAX_COMMENT_BYTES,
  MAX_ISSUE_BODY_BYTES,
  MAX_ISSUE_TITLE,
  MAX_LABEL_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_LABELS_PER_ISSUE,
  MAX_LABELS_PER_REPO,
  MAX_ISSUES_PER_MILESTONE,
  transferBlock,
  type IssueCloseReason,
  type IssueCommentRecord,
  type IssueRecord,
  type IssueState,
  type IssueTransfer,
  type LabelRecord,
  type MilestoneRecord,
  type PullRequestRecord,
  type RepoRecord,
} from "../catalog/model";
import type { IssueAction, IssueEvent } from "../events/issue";
import { HttpError } from "../errors";
import { roleAtLeast, type Role } from "../git/policy";
import { json, noContent, readJson } from "../http";
import type { RequestLogger } from "../log";
import type { Catalog } from "../catalog/catalog";
import { reindexLater } from "../events/search";
import {
  callerOf,
  loadRepo,
  param,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import {
  chargeQuota,
  knownProvenance,
  provenanceFor,
  withProvenance,
} from "./agents";

const encoder = new TextEncoder();
const STATES: ReadonlySet<IssueState> = new Set(["open", "closed"]);
const REASONS: ReadonlySet<IssueCloseReason> = new Set([
  "completed",
  "not_planned",
]);

// ---- parsing -------------------------------------------------------------------

function numberParam(context: ApiContext): number {
  const raw = param(context, "number");
  const number = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(number))
    throw new HttpError("not_found", "issue not found");
  return number;
}

function parseTitle(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_ISSUE_TITLE ||
    /[\n\r]/.test(value)
  )
    throw new HttpError(
      "unprocessable",
      `title must be one line of 1 to ${MAX_ISSUE_TITLE} characters`,
    );
  return value.trim();
}

function parseText(
  value: unknown,
  field: string,
  maxBytes: number,
  required: boolean,
): string {
  if (value === undefined && !required) return "";
  if (
    typeof value !== "string" ||
    (required && value.trim().length === 0) ||
    encoder.encode(value).byteLength > maxBytes
  )
    throw new HttpError(
      "unprocessable",
      `${field} must be ${required ? "non-empty " : ""}text of at most ${maxBytes} bytes`,
    );
  return value;
}

function validLabelName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    value.length >= 1 &&
    value.length <= MAX_LABEL_NAME &&
    !/[,\0-\x1f\x7f]/.test(value)
  );
}

function parseLabelName(value: unknown): string {
  if (!validLabelName(value))
    throw new HttpError(
      "unprocessable",
      `a label name is 1 to ${MAX_LABEL_NAME} characters, without commas, control characters or surrounding spaces`,
    );
  return value;
}

function parseColor(value: unknown): string {
  if (typeof value !== "string" || !/^#?[0-9a-fA-F]{6}$/.test(value))
    throw new HttpError(
      "unprocessable",
      "color must be six hex digits, such as d73a4a",
    );
  return value.replace(/^#/, "").toLowerCase();
}

function parseDescription(value: unknown): string {
  if (value === undefined) return "";
  if (
    typeof value !== "string" ||
    value.length > MAX_LABEL_DESCRIPTION ||
    /[\n\r]/.test(value)
  )
    throw new HttpError(
      "unprocessable",
      `description must be one line of at most ${MAX_LABEL_DESCRIPTION} characters`,
    );
  return value;
}

function parseList(
  value: unknown,
  field: string,
  max: number,
  valid: (item: unknown) => item is string,
): string[] {
  if (!Array.isArray(value) || !value.every(valid))
    throw new HttpError("unprocessable", `${field} must be a list of names`);
  const unique = [...new Set(value)];
  if (unique.length > max)
    throw new HttpError(
      "unprocessable",
      `an issue may have at most ${max} ${field}`,
    );
  return unique;
}

function isLogin(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(value);
}

export async function readObject(
  request: Request,
): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(request);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

// ---- access ----------------------------------------------------------------------

// The caller, who must be signed in with a token that may write.
function participant(principal: Principal | null): Principal {
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to take part in issues");
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot change issues");
  return principal;
}

function mustWrite(role: Role, action: string): void {
  if (!roleAtLeast(role, "write"))
    throw new HttpError("forbidden", `only writers may ${action}`);
}

// The issue named by the route. A transferred copy that its original
// has recorded is completed here if its transfer stopped before doing
// so; one it has not stays hidden. Anything but a read of an issue moved
// or being moved away is refused.
async function loadIssue(
  context: ApiContext,
  repo: RepoRecord,
): Promise<IssueRecord> {
  let issue = await context.catalog.getIssue(repo, numberParam(context));
  if (issue !== null && issue.pendingTransfer !== undefined) {
    issue = await completeTransfer(context.catalog, repo, issue);
    // Completing sends no event: the copy joins the search index here.
    if (issue !== null && issue.pendingTransfer === undefined)
      reindexLater(context, repo, "issue", issue.number);
  }
  if (issue === null) throw new HttpError("not_found", "issue not found");
  const blocked = transferBlock(issue);
  if (
    blocked !== null &&
    context.request.method !== "GET" &&
    context.request.method !== "HEAD"
  )
    throw new HttpError("conflict", blocked);
  return issue;
}

// Labels are named ignoring case and must exist in the repository's set;
// issues store their ids.
function resolveLabels(
  names: readonly string[],
  labels: readonly LabelRecord[],
): string[] {
  const byName = new Map(
    labels.map((label) => [label.name.toLowerCase(), label.id]),
  );
  const resolved = names.map((name) => {
    const found = byName.get(name.toLowerCase());
    if (found === undefined)
      throw new HttpError("unprocessable", `no label named ${name}`);
    return found;
  });
  return [...new Set(resolved)];
}

// The ids of `issue`'s labels that are still in the set.
function liveLabels(
  issue: IssueRecord,
  labels: readonly LabelRecord[],
): string[] {
  const ids = new Set(labels.map((label) => label.id));
  return issue.labels.filter((id) => ids.has(id));
}

// Names people gave for users, as the logins records use (ids): a name
// an account was renamed to finds it. A name that finds no one is kept,
// for the caller's own check to refuse.
export async function resolveLogins(
  context: ApiContext,
  names: readonly string[],
): Promise<string[]> {
  const logins = await Promise.all(
    names.map(
      async (name) => (await context.catalog.findUser(name))?.login ?? name,
    ),
  );
  return [...new Set(logins)];
}

// Assignees must be users who can read the repository.
export async function checkAssignees(
  context: ApiContext,
  repo: RepoRecord,
  logins: readonly string[],
): Promise<void> {
  await Promise.all(
    logins.map(async (login) => {
      const user = await context.catalog.getUser(login);
      const role =
        user === null ? "none" : await context.catalog.resolveRole(repo, user);
      if (!roleAtLeast(role, "read"))
        throw new HttpError(
          "unprocessable",
          `${login} cannot be assigned: no such user with access to this repository`,
        );
    }),
  );
}

// ---- views -----------------------------------------------------------------------

// Labels are shown with their name, color and description; a label
// deleted from the set is no longer shown on the issues that carried it.
// Its milestone likewise, as its id, title, state and due date, or null.
export function issueView(
  record: IssueRecord,
  labels: readonly LabelRecord[],
  milestones: readonly MilestoneRecord[],
) {
  // Where a transfer went or came from is told by getIssue, to readers of
  // the other repository only.
  const {
    transferred,
    transferring: _transferring,
    transferredFrom: _from,
    pendingTransfer: _pending,
    ...issue
  } = record;
  const byId = new Map(labels.map((label) => [label.id, label]));
  const milestone = milestones.find((each) => each.id === issue.milestone);
  return {
    ...issue,
    ...(transferred !== undefined ? { transferred: true } : {}),
    labels: issue.labels.flatMap((id) => {
      const label = byId.get(id);
      return label === undefined ? [] : [label];
    }),
    milestone:
      milestone === undefined
        ? null
        : {
            id: milestone.id,
            title: milestone.title,
            state: milestone.state,
            dueOn: milestone.dueOn,
          },
  };
}

// A milestone named by its title (ignoring case), or null to clear it; a
// full milestone takes no more issues.
async function resolveMilestone(
  context: ApiContext,
  repo: RepoRecord,
  value: unknown,
  milestones: readonly MilestoneRecord[],
  current: string | undefined,
): Promise<string | null> {
  if (value === null) return null;
  if (typeof value !== "string")
    throw new HttpError(
      "unprocessable",
      "milestone must be a milestone's title or null",
    );
  const found = milestones.find(
    (each) => each.title.toLowerCase() === value.trim().toLowerCase(),
  );
  if (found === undefined)
    throw new HttpError("unprocessable", `no milestone titled ${value}`);
  if (found.id !== current) {
    const entries = await context.catalog.getMilestoneIssues(repo, found.id);
    if (entries.length >= MAX_ISSUES_PER_MILESTONE)
      throw new HttpError(
        "unprocessable",
        `a milestone may hold at most ${MAX_ISSUES_PER_MILESTONE} issues`,
      );
  }
  return found.id;
}

// Milestone indexes are kept after the issue is written, after every
// write to an issue with a milestone (an index already right is left
// alone); a failure there leaves the issue right and only the progress
// counts behind, which the next write to the issue repairs.
export async function syncMilestone(
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  before: IssueRecord,
  after: IssueRecord,
): Promise<void> {
  if (before.milestone === undefined && after.milestone === undefined) return;
  try {
    await catalog.syncMilestoneIssue(repo, after.number, before.milestone);
  } catch (error) {
    logger.error("issue.milestone_sync_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: after.number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---- events ----------------------------------------------------------------------

export async function emitIssue(
  env: Env,
  logger: RequestLogger,
  repo: RepoRecord,
  issue: IssueRecord,
  action: IssueAction,
  by: string,
  about: Pick<
    IssueEvent,
    | "commentId"
    | "pull"
    | "mentions"
    | "labels"
    | "assignees"
    | "milestone"
    | "title"
    | "provenance"
  > = {},
): Promise<void> {
  const event: IssueEvent = {
    type: "issue",
    action,
    ...about,
    owner: repo.owner,
    repo: repo.name,
    generation: repo.generation,
    number: issue.number,
    by,
    at: new Date().toISOString(),
    requestId: logger.requestId,
  };
  logger.info(`issue.${action}`, {
    owner: repo.owner,
    repo: repo.name,
    number: issue.number,
    by,
  });
  try {
    await env.REPO_OBJECT.getByName(repo.artifactsName).enqueuePushEvents([
      event,
    ]);
  } catch (error) {
    // The change is recorded; only its event was lost.
    logger.error("issue.event_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: issue.number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---- issues ----------------------------------------------------------------------

export const createIssue: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = participant(maybe);
  const body = await readObject(context.request);
  const title = parseTitle(body["title"]);
  const text = parseText(body["body"], "body", MAX_ISSUE_BODY_BYTES, false);
  const [labelSet, milestones] = await Promise.all([
    context.catalog.getLabels(repo),
    context.catalog.getMilestones(repo),
  ]);
  let labels: string[] = [];
  let assignees: string[] = [];
  if (
    body["labels"] !== undefined ||
    body["assignees"] !== undefined ||
    body["milestone"] !== undefined
  )
    mustWrite(role, "set labels, assignees or a milestone");
  const milestone =
    body["milestone"] === undefined
      ? null
      : await resolveMilestone(
          context,
          repo,
          body["milestone"],
          milestones,
          undefined,
        );
  if (body["labels"] !== undefined)
    labels = resolveLabels(
      parseList(body["labels"], "labels", MAX_LABELS_PER_ISSUE, validLabelName),
      labelSet,
    );
  if (body["assignees"] !== undefined) {
    assignees = await resolveLogins(
      context,
      parseList(
        body["assignees"],
        "assignees",
        MAX_ASSIGNEES_PER_ISSUE,
        isLogin,
      ),
    );
    await checkAssignees(context, repo, assignees);
  }
  const now = new Date().toISOString();
  const by = principal.user.login;
  const provenance = withProvenance(provenanceFor(principal, context.request));
  const issue = await context.catalog.createIssue(repo, {
    title,
    body: text,
    state: "open",
    author: by,
    ...provenance,
    labels,
    assignees,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    ...(milestone !== null ? { milestone } : {}),
  });
  if (milestone !== null)
    await syncMilestone(
      context.catalog,
      context.logger,
      repo,
      (({ milestone: _set, ...rest }) => rest)(issue),
      issue,
    );
  await emitIssue(context.env, context.logger, repo, issue, "opened", by, {
    ...mentionField(mentions(issue.body)),
    ...provenance,
  });
  return json(issueView(issue, labelSet, milestones), 201);
};

export const listIssues: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const state = search.get("state") ?? "open";
  if (state !== "all" && !STATES.has(state as IssueState))
    throw new HttpError("unprocessable", "state must be open, closed or all");
  const limit = Number(search.get("limit") ?? "30");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError("unprocessable", "limit must be from 1 to 100");
  const rawBefore = search.get("before");
  const before = rawBefore === null ? null : Number(rawBefore);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1))
    throw new HttpError("unprocessable", "before must be an issue number");
  const rawLabels = search.get("labels");
  const wanted =
    rawLabels === null
      ? []
      : rawLabels
          .split(",")
          .map((name) => name.trim().toLowerCase())
          .filter((name) => name !== "");
  // Logins are lower-case; a filter typed otherwise still finds them.
  const assignee = search.get("assignee")?.trim().toLowerCase() || null;
  const author = search.get("author")?.trim().toLowerCase() || null;
  const milestoneTitle = search.get("milestone")?.trim().toLowerCase() || null;
  const [labelSet, milestones] = await Promise.all([
    context.catalog.getLabels(repo),
    context.catalog.getMilestones(repo),
  ]);
  // A milestone not in the set matches nothing.
  const milestoneId =
    milestoneTitle === null
      ? null
      : (milestones.find((each) => each.title.toLowerCase() === milestoneTitle)
          ?.id ?? "");
  const byName = new Map(
    labelSet.map((label) => [label.name.toLowerCase(), label.id]),
  );
  // A label not in the set matches nothing.
  const wantedIds = wanted.map((name) => byName.get(name) ?? "");
  const { issues, next } = await context.catalog.listIssues(
    repo,
    (issue) => {
      // Moved away, or a copy not yet complete.
      if (issue.transferred !== undefined) return false;
      if (issue.pendingTransfer !== undefined) return false;
      if (state !== "all" && issue.state !== state) return false;
      if (assignee !== null && !issue.assignees.includes(assignee))
        return false;
      if (author !== null && issue.author !== author) return false;
      if (milestoneId !== null && issue.milestone !== milestoneId) return false;
      return wantedIds.every((id) => issue.labels.includes(id));
    },
    before,
    limit,
  );
  return json({
    issues: issues.map((issue) => issueView(issue, labelSet, milestones)),
    next,
  });
};

// GET /<owner>/<name>/number/<n>: where a "#n" link goes. Issues and
// pull requests share numbers, so this redirects to whichever has it; a
// reader who cannot see the repository lands on the issue page, which
// says it is not found, rather than learning which kind it is.
export const numberPage: ApiHandler = async (context) => {
  const owner = param(context, "owner");
  const name = param(context, "name");
  const raw = param(context, "number");
  if (
    !isValidName(owner) ||
    !isValidName(name) ||
    !/^[1-9][0-9]{0,8}$/.test(raw)
  )
    throw new HttpError("not_found", "no such page");
  let target = `/${owner}/${name}/issues/${raw}`;
  try {
    const { repo } = await loadRepo(context, "read");
    if ((await context.catalog.getPull(repo, Number(raw))) !== null)
      target = `/${repo.owner}/${repo.name}/pulls/${raw}`;
    else target = `/${repo.owner}/${repo.name}/issues/${raw}`;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
  return new Response(null, {
    status: 302,
    headers: { location: target, "cache-control": "no-store" },
  });
};

export const getIssue: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const [issue, labelSet, milestones] = await Promise.all([
    loadIssue(context, repo),
    context.catalog.getLabels(repo),
    context.catalog.getMilestones(repo),
  ]);
  const [to, from] = await Promise.all([
    transferPlace(context, issue.transferred),
    transferPlace(context, issue.transferredFrom),
  ]);
  return json({
    ...issueView(issue, labelSet, milestones),
    ...(to !== null ? { transferredTo: to } : {}),
    ...(from !== null ? { transferredFrom: from } : {}),
  });
};

// The other end of a transfer as `{ owner, name, number }`, under the
// repository's name now, for a caller who can read it; null otherwise.
async function transferPlace(
  context: ApiContext,
  transfer: IssueTransfer | undefined,
): Promise<{ owner: string; name: string; number: number } | null> {
  if (transfer === undefined) return null;
  const other = await context.catalog.findRepo(
    transfer.owner,
    transfer.name,
    transfer.generation,
  );
  if (other === null || other.state !== "active") return null;
  const principal = await callerOf(context);
  const role = effectiveRole(
    principal,
    await context.catalog.resolveRole(other, principal?.user ?? null),
    other,
  );
  if (!roleAtLeast(role, "read")) return null;
  return { owner: other.owner, name: other.name, number: transfer.number };
}

// Completes a copy whose original records the transfer that made it (the
// transfer stopped before completing it); null for any other pending
// copy, which stays hidden.
export async function completeTransfer(
  catalog: Catalog,
  repo: RepoRecord,
  copy: IssueRecord,
): Promise<IssueRecord | null> {
  const id = copy.pendingTransfer;
  const from = copy.transferredFrom;
  if (id === undefined) return copy;
  if (from === undefined) return null;
  const source = await catalog.findRepo(from.owner, from.name, from.generation);
  const original =
    source === null ? null : await catalog.getIssue(source, from.number);
  if (
    original?.transferred?.generation !== repo.generation ||
    original.transferred.number !== copy.number
  )
    return null;
  return catalog.updateIssue(
    repo,
    copy.number,
    (current) => {
      if (current.pendingTransfer !== id) return current;
      const { pendingTransfer: _done, ...rest } = current;
      return rest;
    },
    { touch: false, transfer: id },
  );
}

export const updateIssue: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = participant(maybe);
  const issue = await loadIssue(context, repo);
  const by = principal.user.login;
  const writer = roleAtLeast(role, "write");
  if (issue.author !== by && !writer)
    throw new HttpError(
      "forbidden",
      "only the author or a writer may change an issue",
    );
  const body = await readObject(context.request);
  const title =
    body["title"] === undefined ? undefined : parseTitle(body["title"]);
  const text =
    body["body"] === undefined
      ? undefined
      : parseText(body["body"], "body", MAX_ISSUE_BODY_BYTES, false);
  // A locked conversation's title and text are changed by writers only.
  const editsText = title !== undefined || text !== undefined;
  if (editsText) refuseIfLocked(issue, writer);
  const state = body["state"];
  if (state !== undefined && !STATES.has(state as IssueState))
    throw new HttpError("unprocessable", "state must be open or closed");
  const reason = body["reason"];
  if (reason !== undefined) {
    if (!REASONS.has(reason as IssueCloseReason))
      throw new HttpError(
        "unprocessable",
        "reason must be completed or not_planned",
      );
    if (state !== "closed")
      throw new HttpError("unprocessable", "reason goes with state closed");
  }
  const [labelSet, milestones] = await Promise.all([
    context.catalog.getLabels(repo),
    context.catalog.getMilestones(repo),
  ]);
  let labels: string[] | undefined;
  let assignees: string[] | undefined;
  if (
    body["labels"] !== undefined ||
    body["assignees"] !== undefined ||
    body["milestone"] !== undefined
  )
    mustWrite(role, "set labels, assignees or a milestone");
  // undefined: left as it is; null: cleared.
  const milestone =
    body["milestone"] === undefined
      ? undefined
      : await resolveMilestone(
          context,
          repo,
          body["milestone"],
          milestones,
          issue.milestone,
        );
  if (body["labels"] !== undefined)
    labels = resolveLabels(
      parseList(body["labels"], "labels", MAX_LABELS_PER_ISSUE, validLabelName),
      labelSet,
    );
  if (body["assignees"] !== undefined) {
    assignees = await resolveLogins(
      context,
      parseList(
        body["assignees"],
        "assignees",
        MAX_ASSIGNEES_PER_ISSUE,
        isLogin,
      ),
    );
    // Only newly added assignees are checked: removing one who lost
    // access must stay possible.
    await checkAssignees(
      context,
      repo,
      assignees.filter((login) => !issue.assignees.includes(login)),
    );
  }

  const now = new Date().toISOString();
  const actions: IssueAction[] = [];
  let before: IssueRecord = issue;
  let mentionsAdded: string[] = [];
  const updated = await context.catalog.updateIssue(
    repo,
    issue.number,
    (current) => {
      actions.length = 0;
      mentionsAdded = [];
      before = current;
      if (editsText) refuseIfLocked(current, writer);
      let next: IssueRecord = current;
      if (
        (title !== undefined && title !== current.title) ||
        (text !== undefined && text !== current.body)
      ) {
        const told =
          text !== undefined && text !== current.body
            ? editMentions(current, text)
            : null;
        mentionsAdded = told?.added ?? [];
        next = {
          ...next,
          ...(title !== undefined ? { title } : {}),
          ...(text !== undefined ? { body: text } : {}),
          ...(told !== null ? { mentioned: told.mentioned } : {}),
        };
        actions.push("edited");
      }
      if (
        labels !== undefined &&
        !sameList(labels, liveLabels(current, labelSet))
      ) {
        next = { ...next, labels };
        actions.push("labeled");
      }
      if (assignees !== undefined && !sameList(assignees, current.assignees)) {
        next = { ...next, assignees };
        actions.push("assigned");
      }
      if (
        milestone !== undefined &&
        (milestone ?? undefined) !== current.milestone
      ) {
        if (milestone === null) {
          const { milestone: _gone, ...rest } = next;
          next = rest;
        } else next = { ...next, milestone };
        actions.push("milestoned");
      }
      if (state === "closed" && current.state === "open") {
        next = {
          ...next,
          state: "closed",
          closedAt: now,
          closedBy: by,
          closeReason: (reason as IssueCloseReason | undefined) ?? "completed",
        };
        actions.push("closed");
      } else if (
        state === "closed" &&
        reason !== undefined &&
        current.closeReason !== reason
      ) {
        next = { ...next, closeReason: reason as IssueCloseReason };
        // One "edited" per request, even with the title changed too.
        if (!actions.includes("edited")) actions.push("edited");
      } else if (state === "open" && current.state === "closed") {
        const {
          closedAt: _at,
          closedBy: _by,
          closeReason: _reason,
          closedByPull: _pull,
          ...rest
        } = next;
        next = { ...rest, state: "open" };
        actions.push("reopened");
      }
      return next;
    },
  );
  await syncMilestone(context.catalog, context.logger, repo, before, updated);
  const provenance = withProvenance(await knownProvenance(context, by));
  for (const action of actions)
    await emitIssue(context.env, context.logger, repo, updated, action, by, {
      ...provenance,
      ...(action === "edited"
        ? {
            ...mentionField(mentionsAdded),
            ...(before.title !== updated.title
              ? { title: { from: before.title, to: updated.title } }
              : {}),
          }
        : action === "labeled"
          ? {
              labels: liveLabels(updated, labelSet).map(
                (id) => labelSet.find((label) => label.id === id)?.name ?? id,
              ),
            }
          : action === "assigned"
            ? { assignees: updated.assignees }
            : action === "milestoned"
              ? {
                  milestone:
                    milestones.find((each) => each.id === updated.milestone)
                      ?.title ?? null,
                }
              : {}),
    });
  return json(issueView(updated, labelSet, milestones));
};

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

// ---- comments --------------------------------------------------------------------

const COMMENT_ID = /^[0-9a-z]{9}[0-9a-f]{8}$/;

function commentId(): string {
  // Time first, so ids sort in the order comments were made.
  const time = Date.now().toString(36).padStart(9, "0");
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `${time}${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const listComments: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const issue = await loadIssue(context, repo);
  const search = context.url.searchParams;
  const limit = Number(search.get("limit") ?? "100");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError("unprocessable", "limit must be from 1 to 100");
  const after = search.get("after");
  const ids = await context.catalog.getIssueCommentIds(repo, issue.number);
  const start = after === null ? 0 : ids.indexOf(after) + 1;
  if (after !== null && start === 0)
    throw new HttpError("unprocessable", "after must be a comment id");
  const page = ids.slice(start, start + limit);
  const comments = await context.catalog.getIssueComments(
    repo,
    issue.number,
    page,
  );
  const last = page.at(-1);
  return json({
    comments,
    next: start + limit < ids.length && last !== undefined ? last : null,
  });
};

export const addComment: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = participant(maybe);
  const issue = await loadIssue(context, repo);
  const body = await readObject(context.request);
  const provenance = withProvenance(provenanceFor(principal, context.request));
  const comment: IssueCommentRecord = {
    id: commentId(),
    author: principal.user.login,
    authorKind: principal.user.kind ?? "human",
    ...provenance,
    body: parseText(body["body"], "body", MAX_COMMENT_BYTES, true),
    createdAt: new Date().toISOString(),
  };
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(issue, writer);
  // An agent comments no more than its owner allows (commentsPerHour).
  await chargeQuota(context.catalog, principal, "commentsPerHour");
  const updated = await context.catalog.addIssueComment(
    repo,
    issue.number,
    comment,
    (current) => refuseIfLocked(current, writer),
  );
  await emitIssue(
    context.env,
    context.logger,
    repo,
    updated,
    "commented",
    comment.author,
    {
      commentId: comment.id,
      ...mentionField(mentions(comment.body)),
      ...provenance,
    },
  );
  return json(comment, 201);
};

// GET /api/repos/:owner/:name/issues/:number/timeline: what happened to
// it besides its comments, oldest first (src/events/timeline.ts).
export const getIssueTimeline: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const issue = await loadIssue(context, repo);
  return json({
    events: await context.catalog.getTimeline(repo, "issue", issue.number),
  });
};

export const getComment: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const issue = await loadIssue(context, repo);
  const id = param(context, "comment");
  const comment = COMMENT_ID.test(id)
    ? await context.catalog.getIssueComment(repo, issue.number, id)
    : null;
  if (comment === null) throw new HttpError("not_found", "comment not found");
  return json(comment);
};

export const updateComment: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = participant(maybe);
  const issue = await loadIssue(context, repo);
  // A locked conversation's comments are edited by writers only.
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(issue, writer);
  const id = param(context, "comment");
  if (!COMMENT_ID.test(id))
    throw new HttpError("not_found", "comment not found");
  const body = await readObject(context.request);
  const text = parseText(body["body"], "body", MAX_COMMENT_BYTES, true);
  let added: ReturnType<typeof editMentions> | undefined;
  const updated = await context.catalog.updateIssueComment(
    repo,
    issue.number,
    id,
    (current) => {
      if (current.author !== principal.user.login)
        throw new HttpError("forbidden", "only its author may edit a comment");
      added = editMentions(current, text);
      return {
        ...current,
        body: text,
        mentioned: added.mentioned,
        updatedAt: new Date().toISOString(),
      };
    },
    (current) => refuseIfLocked(current, writer),
  );
  // An edit sends no event unless it mentions someone new, so the search
  // index takes the new text here.
  reindexLater(context, repo, "issue", issue.number);
  // An edit tells only the people it newly mentions.
  const told = added?.added ?? [];
  if (told.length > 0)
    await emitIssue(
      context.env,
      context.logger,
      repo,
      issue,
      "comment_edited",
      principal.user.login,
      {
        commentId: id,
        mentions: told,
        ...withProvenance(provenanceFor(principal, context.request)),
      },
    );
  return json(updated);
};

// ---- labels ----------------------------------------------------------------------

function labelId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const listLabels: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  return json({ labels: await context.catalog.getLabels(repo) });
};

export const createLabel: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  participant(principal);
  const body = await readObject(context.request);
  const label: LabelRecord = {
    id: labelId(),
    name: parseLabelName(body["name"]),
    color: parseColor(body["color"]),
    description: parseDescription(body["description"]),
  };
  await context.catalog.updateLabels(repo, (current) => {
    if (
      current.some(
        (each) => each.name.toLowerCase() === label.name.toLowerCase(),
      )
    )
      throw new HttpError("conflict", `a label named ${label.name} exists`);
    if (current.length >= MAX_LABELS_PER_REPO)
      throw new HttpError(
        "unprocessable",
        `a repository may have at most ${MAX_LABELS_PER_REPO} labels`,
      );
    return [...current, label];
  });
  return json(label, 201);
};

export const updateLabel: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  participant(principal);
  const name = param(context, "label").toLowerCase();
  const body = await readObject(context.request);
  if (body["name"] !== undefined)
    throw new HttpError(
      "unprocessable",
      "a label cannot be renamed; create a new one",
    );
  const color =
    body["color"] === undefined ? undefined : parseColor(body["color"]);
  const description =
    body["description"] === undefined
      ? undefined
      : parseDescription(body["description"]);
  let updated: LabelRecord | undefined;
  await context.catalog.updateLabels(repo, (current) => {
    updated = undefined;
    const next = current.map((label) => {
      if (label.name.toLowerCase() !== name) return label;
      updated = {
        ...label,
        ...(color !== undefined ? { color } : {}),
        ...(description !== undefined ? { description } : {}),
      };
      return updated;
    });
    if (updated === undefined)
      throw new HttpError("not_found", LABEL_NOT_FOUND);
    return next;
  });
  return json(updated);
};

// The answer for a label that is not there, which the web UI's delete
// form takes as done.
export const LABEL_NOT_FOUND = "label not found";

export const deleteLabel: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  participant(principal);
  const name = param(context, "label").toLowerCase();
  await context.catalog.updateLabels(repo, (current) => {
    if (!current.some((label) => label.name.toLowerCase() === name))
      throw new HttpError("not_found", LABEL_NOT_FOUND);
    return current.filter((label) => label.name.toLowerCase() !== name);
  });
  return noContent();
};

// ---- closing issues from a merge -----------------------------------------------------

// The keyword and the number on one line: "close" at the end of a line
// does not reach a "#5" that starts the next.
const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]*:?[ \t]+#([1-9][0-9]{0,8})\b/gi;

// The issue numbers a pull request's title and body say it closes, in
// the order they appear, without repeats, at most MAX_CLOSED_BY_PULL.
export function closingReferences(text: string): number[] {
  const numbers: number[] = [];
  for (const match of text.matchAll(CLOSING)) {
    const number = Number(match[1]);
    if (!numbers.includes(number)) numbers.push(number);
    if (numbers.length >= MAX_CLOSED_BY_PULL) break;
  }
  return numbers;
}

// Closes the open issues a merged pull request names, when it was merged
// into the default branch. `by` is null for a merge ore found made
// outside it. A failure to close one issue is logged and does not undo
// the merge or stop the others.
export async function closeLinkedIssues(
  env: Env,
  catalog: Catalog,
  logger: RequestLogger,
  repo: RepoRecord,
  pull: PullRequestRecord,
  by: string | null,
): Promise<void> {
  if (pull.state !== "merged" || pull.base !== repo.defaultBranch) return;
  const numbers = closingReferences(`${pull.title}\n${pull.body}`).filter(
    (number) => number !== pull.number,
  );
  for (const number of numbers) {
    try {
      const issue = await catalog.getIssue(repo, number);
      if (
        issue === null ||
        issue.state !== "open" ||
        issue.pendingTransfer !== undefined ||
        transferBlock(issue) !== null
      )
        continue;
      let closed = false;
      let before: IssueRecord = issue;
      const now = new Date().toISOString();
      const updated = await catalog.updateIssue(repo, number, (current) => {
        before = current;
        closed = current.state === "open";
        if (!closed) return current;
        return {
          ...current,
          state: "closed",
          closedAt: now,
          ...(by !== null ? { closedBy: by } : {}),
          closeReason: "completed",
          closedByPull: pull.number,
        };
      });
      await syncMilestone(catalog, logger, repo, before, updated);
      if (closed)
        await emitIssue(env, logger, repo, updated, "closed", by ?? "", {
          pull: pull.number,
        });
    } catch (error) {
      logger.error("issue.close_failed", {
        owner: repo.owner,
        repo: repo.name,
        number,
        pull: pull.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
