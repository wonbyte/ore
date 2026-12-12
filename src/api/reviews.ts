// Reviews, threads and comments on a pull request.
//
// A review is one reviewer's verdict on the head commit as it stands
// (approve, request changes, or just comment) with a body and findings.
// Each finding opens a thread: on a line of a file at that commit, or on
// the pull request as a whole, with a severity, a category and, where the
// reviewer has one, a replacement for the line. Findings are the shape an
// agent reviewer produces anyway and what another agent (or the author)
// acts on, so they are structured rather than buried in prose. A thread
// can also be opened on its own, by anyone who can read the repository
// and is signed in, and anyone may reply. Threads are resolved by the
// pull request's author, the thread's author or a writer, and a branch
// rule may require every thread resolved before a merge.
//
// Approving or requesting changes needs write access and a reviewer who
// is not the author. Whether an approval still counts once the head moves
// is decided at read time by the rules (see blockers.ts); only an admin
// dismisses a review outright, with a reason, and that is recorded.
//
// A review's commit must be the head as it stands when the review is
// posted: a review of an older commit would never count and its line
// numbers would point nowhere.

import { refuseIfLocked } from "./locks";
import { editMentions, mentionField, mentions } from "../mentions";
import {
  MAX_COMMENT_BYTES,
  MAX_FINDINGS_PER_REVIEW,
  MAX_REVIEW_BODY_BYTES,
  type CommentRecord,
  type FindingSeverity,
  type PullRequestRecord,
  type RepoRecord,
  type ReviewRecord,
  type ReviewVerdict,
  type ThreadRecord,
  type UserKind,
  partyOf,
} from "../catalog/model";
import { artifactsErrorCode } from "../artifacts/errors";
import { HttpError } from "../errors";
import { MAX_PATCH_FILE_BYTES } from "../git/diff";
import { roleAtLeast } from "../git/policy";
import { json, readJson } from "../http";
import type { Principal } from "../auth/principal";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { chargeQuota, provenanceFor, withProvenance } from "./agents";
import {
  compare,
  emit,
  loadPull,
  pullTips,
  pusherParties,
  withArtifacts,
} from "./pulls";

const VERDICTS: ReadonlySet<ReviewVerdict> = new Set([
  "approve",
  "request_changes",
  "comment",
]);
const SEVERITIES: ReadonlySet<FindingSeverity> = new Set([
  "info",
  "warning",
  "error",
]);
const MAX_PATH = 1024;
const MAX_LINE = 10_000_000;
const MAX_CATEGORY = 64;
const MAX_REASON = 1024;
// Files read at once while checking a review's findings.
const PARALLEL_FILE_READS = 4;
// Catalog records read at once when listing.
const PARALLEL_RECORD_READS = 16;
// The most reply records one ?replies=true listing reads.
export const MAX_LISTED_REPLIES = 200;
const encoder = new TextEncoder();

// ---- parsing -----------------------------------------------------------------

function shortId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function text(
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

function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= MAX_PATH &&
    !path.startsWith("/") &&
    !path.endsWith("/") &&
    !/[\0\n\r]/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

interface Finding {
  readonly path?: string;
  readonly line?: number;
  readonly side?: "new" | "old";
  readonly severity?: FindingSeverity;
  readonly category?: string;
  readonly suggestion?: string;
  readonly body: string;
}

// A finding, or a thread opened on its own: a location (path and line on
// a side) is optional, a body is not.
function parseFinding(value: unknown, where: string): Finding {
  if (typeof value !== "object" || value === null)
    throw new HttpError("unprocessable", `${where} must be an object`);
  const raw = value as Record<string, unknown>;
  const finding: {
    -readonly [K in keyof Finding]: Finding[K];
  } = { body: text(raw["body"], `${where}.body`, MAX_COMMENT_BYTES, true) };
  if (raw["path"] !== undefined) {
    if (typeof raw["path"] !== "string" || !validPath(raw["path"]))
      throw new HttpError("unprocessable", `${where}.path must be a file path`);
    finding.path = raw["path"];
    if (raw["line"] !== undefined) {
      const line = raw["line"];
      if (
        typeof line !== "number" ||
        !Number.isInteger(line) ||
        line < 1 ||
        line > MAX_LINE
      )
        throw new HttpError(
          "unprocessable",
          `${where}.line must be a positive line number`,
        );
      finding.line = line;
    }
    const side = raw["side"] ?? "new";
    if (side !== "new" && side !== "old")
      throw new HttpError("unprocessable", `${where}.side must be new or old`);
    finding.side = side;
  } else if (raw["line"] !== undefined || raw["side"] !== undefined)
    throw new HttpError("unprocessable", `${where}.line needs a path`);
  if (raw["severity"] !== undefined) {
    if (!SEVERITIES.has(raw["severity"] as FindingSeverity))
      throw new HttpError(
        "unprocessable",
        `${where}.severity must be info, warning or error`,
      );
    finding.severity = raw["severity"] as FindingSeverity;
  }
  if (raw["category"] !== undefined) {
    const category = raw["category"];
    if (
      typeof category !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(category)
    )
      throw new HttpError(
        "unprocessable",
        `${where}.category must be a short lower-case slug (at most ${MAX_CATEGORY} characters)`,
      );
    finding.category = category;
  }
  if (raw["suggestion"] !== undefined) {
    if (finding.line === undefined)
      throw new HttpError(
        "unprocessable",
        `${where}.suggestion needs a path and a line to replace`,
      );
    finding.suggestion = text(
      raw["suggestion"],
      `${where}.suggestion`,
      MAX_COMMENT_BYTES,
      false,
    );
  }
  return finding;
}

function kindOf(principal: Principal): UserKind {
  return principal.user.kind ?? "human";
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to take part in a review");
  // As for issues: a read-only token writes nothing.
  if (principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot take part in a review",
    );
  return principal;
}

// ---- checking findings against the commit -----------------------------------

// Each located finding must name a file the reviewed side has, and a line
// it has. The new side is the head commit; the old side is the merge base
// (what the diff shows as removed). Files too large to count are taken as
// they are.
async function checkLocations(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  head: string,
  findings: readonly Finding[],
): Promise<void> {
  const located = findings.filter(
    (finding): finding is Finding & { path: string } =>
      finding.path !== undefined,
  );
  if (located.length === 0) return;
  await withArtifacts(context, repo, async (artifacts) => {
    let mergeBase: string | null | undefined;
    const lines = new Map<string, number | null>();
    const refFor = async (side: "new" | "old"): Promise<string> => {
      if (side === "new") return head;
      if (mergeBase === undefined) {
        // Only the old side needs the base branch.
        const tips = await pullTips(context, repo, pull);
        if (tips.base === null)
          throw new HttpError(
            "unprocessable",
            `base branch ${pull.base} no longer exists; the old side cannot be reviewed`,
          );
        mergeBase = (await compare(artifacts, tips.base, head)).mergeBase;
      }
      if (mergeBase === null)
        throw new HttpError(
          "unprocessable",
          "the old side cannot be reviewed: the branches share no history",
        );
      return mergeBase;
    };
    const count = async (finding: Finding & { path: string }) => {
      const side = finding.side ?? "new";
      const key = `${side}:${finding.path}`;
      if (lines.has(key)) return;
      lines.set(key, null);
      const ref = await refFor(side);
      let blob: Blob | null;
      try {
        blob = await artifacts.readFile({ ref, path: finding.path });
      } catch (error) {
        // Too large to buffer: the file exists; its lines go unchecked.
        if (artifactsErrorCode(error) === "MEMORY_LIMIT") return;
        throw error;
      }
      if (blob === null)
        throw new HttpError(
          "unprocessable",
          `${finding.path} is not a file on the ${side} side of the pull request`,
        );
      if (blob.size > MAX_PATCH_FILE_BYTES) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let total = 0;
      for (const byte of bytes) if (byte === 10) total++;
      if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) total++;
      lines.set(key, total);
    };
    for (let at = 0; at < located.length; at += PARALLEL_FILE_READS)
      await Promise.all(located.slice(at, at + PARALLEL_FILE_READS).map(count));
    for (const finding of located) {
      const total = lines.get(`${finding.side ?? "new"}:${finding.path}`);
      if (
        finding.line !== undefined &&
        total !== null &&
        total !== undefined &&
        finding.line > total
      )
        throw new HttpError(
          "unprocessable",
          `${finding.path} has ${total} line(s) on the ${finding.side ?? "new"} side, not ${finding.line}`,
        );
    }
  });
}

function threadFrom(
  finding: Finding,
  author: Principal,
  request: Request,
  commit: string,
  at: string,
  review?: string,
): ThreadRecord {
  return {
    id: shortId(),
    author: author.user.login,
    authorKind: kindOf(author),
    ...withProvenance(provenanceFor(author, request)),
    body: finding.body,
    at,
    ...(review !== undefined ? { review } : {}),
    commit,
    ...(finding.path !== undefined
      ? { path: finding.path, side: finding.side ?? "new" }
      : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
    ...(finding.category !== undefined ? { category: finding.category } : {}),
    ...(finding.suggestion !== undefined
      ? { suggestion: finding.suggestion }
      : {}),
    resolved: false,
    replies: [],
  };
}

async function currentHead(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<string> {
  const tips = await pullTips(context, repo, pull);
  if (tips.head === null)
    throw new HttpError(
      "unprocessable",
      `head branch ${pull.head} no longer exists`,
    );
  return tips.head;
}

const mustBeOpen = (pull: PullRequestRecord): void => {
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
};

// ---- reviews -------------------------------------------------------------------

export const createReview: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  mustBeOpen(pull);
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(pull, writer);
  const body = await readJson<Record<string, unknown>>(context.request);
  const verdict = body["verdict"] ?? "comment";
  if (!VERDICTS.has(verdict as ReviewVerdict))
    throw new HttpError(
      "unprocessable",
      "verdict must be approve, request_changes or comment",
    );
  const by = principal.user.login;
  if (verdict !== "comment") {
    if (!roleAtLeast(role, "write"))
      throw new HttpError(
        "forbidden",
        "approving or requesting changes needs write access; a reader may comment",
      );
    if (by === pull.author)
      throw new HttpError(
        "forbidden",
        "the author of a pull request cannot review it; ask another reviewer",
      );
    // An agent acts for its owner: an agent and its owner, or two agents
    // of one owner, are one party, and none approves another's pull
    // request.
    const author = await context.catalog.getUser(pull.author);
    if (
      partyOf(principal.user) ===
      (author === null ? pull.author : partyOf(author))
    )
      throw new HttpError(
        "forbidden",
        "an agent and its owner, or two agents of one owner, cannot review each other's pull requests; ask another reviewer",
      );
    // Nor does one who pushed commits to it, or their party: the code is
    // then theirs too, and the review would not be another person's.
    if (
      verdict === "approve" &&
      (await pusherParties(context.catalog, pull)).has(partyOf(principal.user))
    )
      throw new HttpError(
        "forbidden",
        "you or your party pushed commits to this pull request, so you cannot approve it; ask another reviewer",
      );
  }
  const reviewBody = text(body["body"], "body", MAX_REVIEW_BODY_BYTES, false);
  const rawFindings = body["findings"] ?? [];
  if (
    !Array.isArray(rawFindings) ||
    rawFindings.length > MAX_FINDINGS_PER_REVIEW
  )
    throw new HttpError(
      "unprocessable",
      `findings must be a list of at most ${MAX_FINDINGS_PER_REVIEW}`,
    );
  const findings = rawFindings.map((raw, index) =>
    parseFinding(raw, `findings[${index}]`),
  );
  if (
    reviewBody.trim() === "" &&
    findings.length === 0 &&
    verdict === "comment"
  )
    throw new HttpError(
      "unprocessable",
      "a comment review needs a body or findings",
    );

  const head = await currentHead(context, repo, pull);
  const commit = body["commit"] ?? head;
  if (commit !== head)
    throw new HttpError(
      "conflict",
      `the head branch is at ${head}, not ${String(commit).slice(0, 40)}; review the current commit`,
    );
  await checkLocations(context, repo, pull, head, findings);
  // An agent reviews no more than its owner allows (commentsPerHour).
  await chargeQuota(context.catalog, principal, "commentsPerHour");

  const at = new Date().toISOString();
  const threads = findings.map((finding) =>
    threadFrom(finding, principal, context.request, head, at),
  );
  const review: ReviewRecord = {
    id: shortId(),
    author: by,
    authorKind: kindOf(principal),
    ...withProvenance(provenanceFor(principal, context.request)),
    verdict: verdict as ReviewVerdict,
    commit: head,
    at,
    body: reviewBody,
    threads: threads.map((thread) => thread.id),
  };
  const withReview = threads.map((thread) => ({
    ...thread,
    review: review.id,
  }));
  await context.catalog.createReview(
    repo,
    pull.number,
    review,
    withReview,
    (current) => {
      mustBeOpen(current);
      refuseIfLocked(current, writer);
    },
  );
  // A requested reviewer who reviewed is no longer waited on, nor is a
  // requested team they are in (while still in the organisation): the
  // teams are matched against the record as it is when written.
  const theirTeams =
    (pull.teamReviewers ?? []).length > 0 &&
    (await context.catalog.membershipFor(repo.owner, principal.user)) !== null
      ? await context.catalog.teamsOf(repo.owner, by)
      : new Set<string>();
  if ((pull.reviewers ?? []).includes(by) || theirTeams.size > 0)
    try {
      await context.catalog.updatePull(
        repo,
        pull.number,
        (current) => {
          const left = (current.reviewers ?? []).filter(
            (login) => login !== by,
          );
          const teamsLeft = (current.teamReviewers ?? []).filter(
            (slug) => !theirTeams.has(slug),
          );
          if (
            left.length === (current.reviewers ?? []).length &&
            teamsLeft.length === (current.teamReviewers ?? []).length
          )
            return current;
          const { reviewers: _all, teamReviewers: _teams, ...rest } = current;
          return {
            ...rest,
            ...(left.length === 0 ? {} : { reviewers: left }),
            ...(teamsLeft.length === 0 ? {} : { teamReviewers: teamsLeft }),
          };
        },
        { touch: false },
      );
    } catch (error) {
      context.logger.error("pull.reviewer_clear_failed", {
        owner: repo.owner,
        repo: repo.name,
        number: pull.number,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  await emit(context, repo, pull, "reviewed", by, {
    reviewId: review.id,
    review: review.verdict,
    ...mentionField(
      mentions(
        [review.body, ...withReview.map((thread) => thread.body)].join("\n\n"),
      ),
    ),
  });
  return json({ ...review, findings: withReview }, 201);
};

export const listReviews: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const index = await context.catalog.getReviewIndex(repo, pull.number);
  const reviews: ReviewRecord[] = [];
  for (let at = 0; at < index.length; at += PARALLEL_RECORD_READS) {
    const read = await Promise.all(
      index
        .slice(at, at + PARALLEL_RECORD_READS)
        .map((entry) => context.catalog.getReview(repo, pull.number, entry.id)),
    );
    for (const review of read) if (review !== null) reviews.push(review);
  }
  return json({ reviews });
};

export const dismissReview: ApiHandler = async (context) => {
  const { repo, principal: maybe } = await loadRepo(context, "admin");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  const id = param(context, "review");
  const body = await readJson<Record<string, unknown>>(context.request);
  const reason = text(body["reason"], "reason", MAX_REASON, true);
  const review = await context.catalog.getReview(repo, pull.number, id);
  if (review === null) throw new HttpError("not_found", "review not found");
  if (review.verdict === "comment")
    throw new HttpError(
      "unprocessable",
      "a comment review counts for nothing; there is nothing to dismiss",
    );
  const dismissed = await context.catalog.dismissReview(repo, pull.number, id, {
    by: principal.user.login,
    at: new Date().toISOString(),
    reason,
  });
  await emit(context, repo, pull, "review_dismissed", principal.user.login, {
    reviewId: id,
  });
  return json(dismissed);
};

// ---- threads -------------------------------------------------------------------

export const listThreads: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const url = new URL(context.request.url);
  const resolved = url.searchParams.get("resolved");
  if (resolved !== null && resolved !== "true" && resolved !== "false")
    throw new HttpError("unprocessable", "resolved must be true or false");
  // With replies=true each thread carries its replies' records instead of
  // their ids: what the web UI shows, in one call.
  const withReplies = url.searchParams.get("replies");
  if (withReplies !== null && withReplies !== "true" && withReplies !== "false")
    throw new HttpError("unprocessable", "replies must be true or false");
  const index = (
    await context.catalog.getThreadIndex(repo, pull.number)
  ).filter(
    (entry) => resolved === null || entry.resolved === (resolved === "true"),
  );
  const threads: ThreadRecord[] = [];
  for (let at = 0; at < index.length; at += PARALLEL_RECORD_READS) {
    const read = await Promise.all(
      index
        .slice(at, at + PARALLEL_RECORD_READS)
        .map((entry) => context.catalog.getThread(repo, pull.number, entry.id)),
    );
    for (const thread of read) if (thread !== null) threads.push(thread);
  }
  if (withReplies !== "true") return json({ threads });
  // A bounded number of reply reads per call: each thread gets its latest
  // replies while the budget lasts, and says how many earlier ones it
  // left out (repliesOmitted), so a busy pull request costs no more than
  // a page of issue comments times a few.
  let budget = MAX_LISTED_REPLIES;
  const wanted = threads.map((thread) => {
    const take = Math.min(budget, thread.replies.length);
    budget -= take;
    return thread.replies.slice(thread.replies.length - take);
  });
  const full = [];
  for (let at = 0; at < threads.length; at += PARALLEL_RECORD_READS)
    full.push(
      ...(await Promise.all(
        threads.slice(at, at + PARALLEL_RECORD_READS).map(async (thread, i) => {
          const ids = wanted[at + i] ?? [];
          return {
            ...thread,
            replies:
              ids.length === 0
                ? []
                : await context.catalog.getComments(
                    repo,
                    pull.number,
                    thread.id,
                    ids,
                  ),
            repliesOmitted: thread.replies.length - ids.length,
          };
        }),
      )),
    );
  return json({ threads: full });
};

export const createThread: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  mustBeOpen(pull);
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(pull, writer);
  const body = await readJson(context.request);
  const finding = parseFinding(body, "thread");
  const head = await currentHead(context, repo, pull);
  // As a review: a thread placed by what a page showed names that head,
  // so it cannot land on a line that has since moved.
  const commit = (body as Record<string, unknown>)["commit"];
  if (commit !== undefined && commit !== head)
    throw new HttpError(
      "conflict",
      `the head branch is at ${head}, not ${String(commit).slice(0, 40)}; comment on the current commit`,
    );
  await checkLocations(context, repo, pull, head, [finding]);
  await chargeQuota(context.catalog, principal, "commentsPerHour");
  const thread = threadFrom(
    finding,
    principal,
    context.request,
    head,
    new Date().toISOString(),
  );
  await context.catalog.createThread(repo, pull.number, thread, (current) => {
    mustBeOpen(current);
    refuseIfLocked(current, writer);
  });
  await emit(context, repo, pull, "commented", principal.user.login, {
    threadId: thread.id,
    ...mentionField(mentions(thread.body)),
  });
  return json(thread, 201);
};

async function loadThread(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
): Promise<ThreadRecord> {
  // A reply's key is its thread's key, ":" and its own id: an id with a
  // ":" would read (and then rewrite) a reply as if it were a thread.
  const id = param(context, "thread");
  if (id.includes(":")) throw new HttpError("not_found", "thread not found");
  const thread = await context.catalog.getThread(repo, pull.number, id);
  if (thread === null || thread.id !== id)
    throw new HttpError("not_found", "thread not found");
  return thread;
}

export const getThread: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const thread = await loadThread(context, repo, pull);
  const replies = await context.catalog.getComments(
    repo,
    pull.number,
    thread.id,
    thread.replies,
  );
  return json({ ...thread, replies });
};

// One reply of a thread, read on its own.
export const getComment: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const pull = await loadPull(context, repo);
  const thread = await loadThread(context, repo, pull);
  const id = param(context, "comment");
  if (!thread.replies.includes(id))
    throw new HttpError("not_found", "comment not found");
  const [reply] = await context.catalog.getComments(
    repo,
    pull.number,
    thread.id,
    [id],
  );
  if (reply === undefined)
    throw new HttpError("not_found", "comment not found");
  return json(reply);
};

// Resolves or reopens a thread (the pull request's author, the thread's
// author or a writer), or edits its opening comment (its author).
export const updateThread: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  const thread = await loadThread(context, repo, pull);
  const body = await readJson<Record<string, unknown>>(context.request);
  const by = principal.user.login;
  const resolved = body["resolved"];
  if (resolved !== undefined && typeof resolved !== "boolean")
    throw new HttpError("unprocessable", "resolved must be a boolean");
  const edited =
    body["body"] !== undefined
      ? text(body["body"], "body", MAX_COMMENT_BYTES, true)
      : undefined;
  if (resolved === undefined && edited === undefined)
    throw new HttpError(
      "unprocessable",
      "nothing to change: give resolved or body",
    );
  if (
    resolved !== undefined &&
    !(roleAtLeast(role, "write") || by === pull.author || by === thread.author)
  )
    throw new HttpError(
      "forbidden",
      "only the pull request's author, the thread's author or a writer resolves a thread",
    );
  if (edited !== undefined && by !== thread.author)
    throw new HttpError("forbidden", "only the author edits a comment");
  // A locked conversation is edited and resolved by writers only.
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(pull, writer);
  const at = new Date().toISOString();
  // Whether this call, in its winning attempt, flipped the flag.
  let flipped = false;
  let added: readonly string[] = [];
  const updated = await context.catalog.updateThread(
    repo,
    pull.number,
    thread.id,
    (current) => {
      flipped = resolved !== undefined && resolved !== current.resolved;
      added = [];
      const { resolvedBy: _by, resolvedAt: _at, ...rest } = current;
      const next: ThreadRecord =
        resolved === undefined || resolved === current.resolved
          ? current
          : resolved
            ? { ...current, resolved: true, resolvedBy: by, resolvedAt: at }
            : { ...rest, resolved: false };
      if (edited === undefined) return next;
      const told = editMentions(current, edited);
      added = told.added;
      const { mentioned } = told;
      return { ...next, body: edited, mentioned, editedAt: at };
    },
    (current) => refuseIfLocked(current, writer),
  );
  if (flipped)
    await emit(
      context,
      repo,
      pull,
      resolved ? "thread_resolved" : "thread_reopened",
      by,
      { threadId: thread.id },
    );
  await mentionEdit(context, repo, pull, by, thread.id, added);
  return json(updated);
};

export const addComment: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(pull, writer);
  const thread = await loadThread(context, repo, pull);
  const body = await readJson<Record<string, unknown>>(context.request);
  const comment: CommentRecord = {
    id: shortId(),
    author: principal.user.login,
    authorKind: kindOf(principal),
    ...withProvenance(provenanceFor(principal, context.request)),
    body: text(body["body"], "body", MAX_COMMENT_BYTES, true),
    at: new Date().toISOString(),
  };
  await chargeQuota(context.catalog, principal, "commentsPerHour");
  await context.catalog.addComment(
    repo,
    pull.number,
    thread.id,
    comment,
    (current) => refuseIfLocked(current, writer),
  );
  await emit(context, repo, pull, "commented", principal.user.login, {
    threadId: thread.id,
    ...mentionField(mentions(comment.body)),
  });
  return json(comment, 201);
};

export const updateComment: ApiHandler = async (context) => {
  const { repo, role, principal: maybe } = await loadRepo(context, "read");
  const principal = requirePrincipal(maybe);
  const pull = await loadPull(context, repo);
  // A locked conversation's replies are edited by writers only.
  const writer = roleAtLeast(role, "write");
  refuseIfLocked(pull, writer);
  const thread = await loadThread(context, repo, pull);
  const id = param(context, "comment");
  if (!thread.replies.includes(id))
    throw new HttpError("not_found", "comment not found");
  const body = await readJson<Record<string, unknown>>(context.request);
  const edited = text(body["body"], "body", MAX_COMMENT_BYTES, true);
  const by = principal.user.login;
  let added: readonly string[] = [];
  const updated = await context.catalog.updateComment(
    repo,
    pull.number,
    thread.id,
    id,
    (current) => {
      if (current.author !== by)
        throw new HttpError("forbidden", "only the author edits a comment");
      const told = editMentions(current, edited);
      added = told.added;
      return {
        ...current,
        body: edited,
        mentioned: told.mentioned,
        editedAt: new Date().toISOString(),
      };
    },
    (current) => refuseIfLocked(current, writer),
  );
  await mentionEdit(context, repo, pull, by, thread.id, added);
  return json(updated);
};

// An edit of a thread's comment tells only the people it newly mentions.
async function mentionEdit(
  context: ApiContext,
  repo: Parameters<typeof emit>[1],
  pull: Parameters<typeof emit>[2],
  by: string,
  threadId: string,
  added: readonly string[],
): Promise<void> {
  if (added.length > 0)
    await emit(context, repo, pull, "comment_edited", by, {
      threadId,
      mentions: added,
    });
}
