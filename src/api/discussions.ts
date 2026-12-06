// A repository's discussions: conversations that are not work to do (a
// question, an idea, an announcement). Its readers who are signed in with
// a token that writes take part; only writers start announcements, lock a
// discussion or edit and delete what others wrote. A Q&A discussion's
// author (or a writer) marks one top-level comment as its answer.
//
// Comments are top-level or a reply to one top-level comment. They are
// served by top-level comment, each with its replies, a page at a time.
// Deleting a comment keeps its place (and its replies) without its text.
//
// Records: src/catalog/model.ts (DiscussionRecord, DiscussionCommentRecord,
// DiscussionCommentEntry); writes: the catalog's discussion methods.

import {
  DISCUSSION_CATEGORIES,
  type DiscussionCategory,
  MAX_DISCUSSION_BODY_BYTES,
  MAX_DISCUSSION_BODY_STORED_BYTES,
  MAX_DISCUSSION_COMMENT_BYTES,
  MAX_DISCUSSION_TITLE,
} from "../catalog/limits";
import type {
  DiscussionCommentEntry,
  DiscussionCommentRecord,
  DiscussionRecord,
} from "../catalog/model";
import { byteLength } from "../catalog/stratadb";
import { HttpError } from "../errors";
import { roleAtLeast, type Role } from "../git/policy";
import { json, noContent, readJson } from "../http";
import type { Principal } from "../auth/principal";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { LOCKED_REASON } from "./locks";

export const DISCUSSION_NOT_FOUND = "discussion not found";
export const ANSWER_DELETE =
  "this comment is the discussion's answer: unmark it before deleting it";
// Top-level comments on one page, and the replies shown under each
// there (the rest with ?thread=, which shows one thread whole).
export const DISCUSSION_THREADS_PAGE = 30;
export const DISCUSSION_REPLIES_SHOWN = 5;
const LIST_PAGE = 25;
const MAX_BODY = 6 * MAX_DISCUSSION_BODY_BYTES + 4096;

export function isCategory(value: unknown): value is DiscussionCategory {
  return (
    typeof value === "string" &&
    (DISCUSSION_CATEGORIES as readonly string[]).includes(value)
  );
}

// ---- parsing -----------------------------------------------------------------

function parseTitle(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > MAX_DISCUSSION_TITLE ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new HttpError(
      "unprocessable",
      `title must be one line of 1 to ${MAX_DISCUSSION_TITLE} characters`,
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
  const text = typeof value === "string" ? value.replace(/\r\n?/g, "\n") : "";
  if (
    typeof value !== "string" ||
    (required && text.trim() === "") ||
    byteLength(text) > maxBytes ||
    // As stored, JSON-encoded, an opening post must still fit its record.
    byteLength(JSON.stringify(text)) > MAX_DISCUSSION_BODY_STORED_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `${field} must be ${required ? "non-empty " : ""}text of at most ${maxBytes / 1024} KiB (less with many quotes, backslashes or control characters)`,
    );
  return text;
}

function parseCategory(value: unknown): DiscussionCategory {
  if (!isCategory(value))
    throw new HttpError(
      "unprocessable",
      `category must be one of ${DISCUSSION_CATEGORIES.join(", ")}`,
    );
  return value;
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(request, MAX_BODY);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

function numberParam(context: ApiContext): number {
  const raw = param(context, "number");
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError("not_found", DISCUSSION_NOT_FOUND);
  return Number(raw);
}

function commentParam(context: ApiContext): string {
  const id = param(context, "comment");
  if (!/^[0-9a-z]{9}[0-9a-f]{8}$/.test(id))
    throw new HttpError("not_found", "comment not found");
  return id;
}

// ---- who may do what ---------------------------------------------------------

function participant(principal: Principal | null): Principal {
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to take part in discussions");
  if (principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot take part in discussions",
    );
  return principal;
}

function isWriter(role: Role): boolean {
  return roleAtLeast(role, "write");
}

function refuseLocked(discussion: DiscussionRecord, writer: boolean): void {
  if (discussion.locked !== undefined && !writer)
    throw new HttpError("forbidden", LOCKED_REASON);
}

// What only its author or a writer may change.
function authorOrWriter(
  author: string,
  login: string,
  writer: boolean,
  action: string,
): void {
  if (author !== login && !writer)
    throw new HttpError(
      "forbidden",
      `only its author or a writer may ${action}`,
    );
}

async function participate(context: ApiContext) {
  const { repo, role, principal } = await loadRepo(context, "read");
  const caller = participant(principal);
  return {
    repo,
    login: caller.user.login,
    writer: isWriter(role),
  };
}

async function loadDiscussion(
  context: ApiContext,
  repo: Parameters<ApiContext["catalog"]["getDiscussion"]>[0],
): Promise<DiscussionRecord> {
  const discussion = await context.catalog.getDiscussion(
    repo,
    numberParam(context),
  );
  if (discussion === null)
    throw new HttpError("not_found", DISCUSSION_NOT_FOUND);
  return discussion;
}

function commentId(): string {
  // Time first, so ids sort in the order comments were made.
  const time = Date.now().toString(36).padStart(9, "0");
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `${time}${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function summary(discussion: DiscussionRecord) {
  const { body: _, ...rest } = discussion;
  return rest;
}

function commentView(comment: DiscussionCommentRecord) {
  return comment.deleted === undefined ? comment : { ...comment, body: "" };
}

// ---- discussions -------------------------------------------------------------

// GET /api/repos/:owner/:name/discussions?category=&state=&answered=&before=:
// newest first, 25 a page.
export const listDiscussions: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const search = context.url.searchParams;
  const category = search.get("category");
  if (category !== null && !isCategory(category))
    throw new HttpError(
      "unprocessable",
      `category must be one of ${DISCUSSION_CATEGORIES.join(", ")}`,
    );
  const state = search.get("state") ?? "all";
  if (!["open", "closed", "all"].includes(state))
    throw new HttpError("unprocessable", "state must be open, closed or all");
  const answered = search.get("answered");
  if (answered !== null && answered !== "true" && answered !== "false")
    throw new HttpError("unprocessable", "answered must be true or false");
  const rawBefore = search.get("before");
  if (rawBefore !== null && !/^[1-9][0-9]{0,8}$/.test(rawBefore))
    throw new HttpError("unprocessable", "before must be a positive integer");
  const { discussions, next } = await context.catalog.listDiscussions(
    repo,
    (discussion) =>
      (category === null || discussion.category === category) &&
      (state === "all" ||
        (state === "closed") === (discussion.closed !== undefined)) &&
      (answered === null ||
        (discussion.category === "q-a" &&
          (answered === "true") === (discussion.answer !== undefined))),
    rawBefore === null ? null : Number(rawBefore),
    LIST_PAGE,
  );
  return json({ discussions: discussions.map(summary), next });
};

// GET /api/repos/:owner/:name/discussions/:number: with `upvoted` for the
// signed-in caller.
// `answerAt` says which page of comments holds the answer.
export const getDiscussion: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "read");
  const discussion = await loadDiscussion(context, repo);
  const [upvoters, index] = await Promise.all([
    principal === null || discussion.upvotes === 0
      ? Promise.resolve([])
      : context.catalog.getDiscussionUpvoters(repo, discussion.number),
    discussion.answer === undefined
      ? Promise.resolve([])
      : context.catalog.getDiscussionCommentIndex(repo, discussion.number),
  ]);
  return json({
    ...discussion,
    upvoted: principal !== null && upvoters.includes(principal.user.login),
    ...(discussion.answer === undefined
      ? {}
      : { answerAt: commentPlace(index, discussion.answer.id) }),
  });
};

// Where a comment shows: `after`, the page of top-level comments that
// holds it (null for the first), and `thread` when it is a reply beyond
// those a page shows (its thread's own view).
export function commentPlace(
  index: readonly DiscussionCommentEntry[],
  id: string,
): { after: string | null; thread?: string } {
  const entry = index.find((each) => each.id === id);
  const parent = entry?.replyTo ?? id;
  const top = index.filter((each) => each.replyTo === undefined);
  const position = Math.max(
    0,
    top.findIndex((each) => each.id === parent),
  );
  const start = position - (position % DISCUSSION_THREADS_PAGE);
  const after = start === 0 ? null : (top[start - 1]?.id ?? null);
  if (entry?.replyTo !== undefined) {
    const siblings = index.filter((each) => each.replyTo === parent);
    if (
      siblings.findIndex((each) => each.id === id) >= DISCUSSION_REPLIES_SHOWN
    )
      return { after, thread: parent };
  }
  return { after };
}

// POST /api/repos/:owner/:name/discussions {title, body?, category}.
export const createDiscussion: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const body = await readObject(context.request);
  const title = parseTitle(body["title"]);
  const text = parseText(
    body["body"],
    "body",
    MAX_DISCUSSION_BODY_BYTES,
    false,
  );
  const category = parseCategory(body["category"]);
  if (category === "announcements" && !writer)
    throw new HttpError("forbidden", "only writers may post announcements");
  const now = new Date().toISOString();
  const discussion = await context.catalog.createDiscussion(repo, {
    title,
    body: text,
    category,
    author: login,
    createdAt: now,
    updatedAt: now,
    comments: 0,
    upvotes: 0,
  });
  return json(discussion, 201);
};

// PATCH /api/repos/:owner/:name/discussions/:number {title?, body?,
// category?, state?: "open" | "closed", locked?: boolean}. Its author or
// a writer edits and closes; only writers lock. Leaving Q&A drops the
// answer.
export const updateDiscussion: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const body = await readObject(context.request);
  const title =
    body["title"] === undefined ? undefined : parseTitle(body["title"]);
  const text =
    body["body"] === undefined
      ? undefined
      : parseText(body["body"], "body", MAX_DISCUSSION_BODY_BYTES, false);
  const category =
    body["category"] === undefined
      ? undefined
      : parseCategory(body["category"]);
  const state = body["state"];
  if (state !== undefined && state !== "open" && state !== "closed")
    throw new HttpError("unprocessable", "state must be open or closed");
  const locked = body["locked"];
  if (locked !== undefined && typeof locked !== "boolean")
    throw new HttpError("unprocessable", "locked must be true or false");
  if (locked !== undefined && !writer)
    throw new HttpError("forbidden", "only writers may lock a discussion");
  const editsText =
    title !== undefined || text !== undefined || category !== undefined;
  const updated = await context.catalog.updateDiscussion(
    repo,
    number,
    (current) => {
      refuseLocked(current, writer);
      if (editsText || state !== undefined)
        authorOrWriter(
          current.author,
          login,
          writer,
          editsText ? "edit a discussion" : "close or reopen a discussion",
        );
      if (
        category !== undefined &&
        category !== current.category &&
        (category === "announcements" ||
          current.category === "announcements") &&
        !writer
      )
        throw new HttpError(
          "forbidden",
          "only writers may move a discussion to or from announcements",
        );
      let next: DiscussionRecord = current;
      const now = new Date().toISOString();
      if (
        (title !== undefined && title !== current.title) ||
        (text !== undefined && text !== current.body)
      )
        next = {
          ...next,
          title: title ?? next.title,
          body: text ?? next.body,
          editedAt: now,
        };
      if (category !== undefined && category !== current.category) {
        const { answer: _, ...rest } = next;
        next = { ...(category === "q-a" ? next : rest), category };
      }
      if (state === "closed" && current.closed === undefined)
        next = { ...next, closed: { at: now, by: login } };
      if (state === "open" && current.closed !== undefined) {
        const { closed: _, ...rest } = next;
        next = rest;
      }
      if (locked === true && current.locked === undefined)
        next = { ...next, locked: { at: now, by: login } };
      if (locked === false && current.locked !== undefined) {
        const { locked: _, ...rest } = next;
        next = rest;
      }
      return next;
    },
    // Locking is not activity.
    { touch: editsText || state !== undefined },
  );
  return json(updated);
};

// ---- comments ----------------------------------------------------------------

// GET /api/repos/:owner/:name/discussions/:number/comments?after=: its
// top-level comments, oldest first, 30 a page, each with its replies;
// `after` is the last top-level comment of the page before.
export const listDiscussionComments: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const discussion = await loadDiscussion(context, repo);
  const search = context.url.searchParams;
  const after = search.get("after");
  const only = search.get("thread");
  const index = await context.catalog.getDiscussionCommentIndex(
    repo,
    discussion.number,
  );
  const top = index.filter((entry) => entry.replyTo === undefined);
  let start = 0;
  let page: DiscussionCommentEntry[];
  if (only !== null) {
    // One thread, with every reply.
    page = top.filter((entry) => entry.id === only);
    if (page.length === 0)
      throw new HttpError("not_found", "comment not found");
  } else {
    start =
      after === null ? 0 : top.findIndex((entry) => entry.id === after) + 1;
    if (after !== null && start === 0)
      throw new HttpError("unprocessable", "after names no comment here");
    page = top.slice(start, start + DISCUSSION_THREADS_PAGE);
  }
  const shown = new Set(page.map((entry) => entry.id));
  const counts = new Map<string, number>();
  const replies = index.filter(
    (entry): entry is Required<DiscussionCommentEntry> => {
      if (entry.replyTo === undefined || !shown.has(entry.replyTo))
        return false;
      const count = (counts.get(entry.replyTo) ?? 0) + 1;
      counts.set(entry.replyTo, count);
      return only !== null || count <= DISCUSSION_REPLIES_SHOWN;
    },
  );
  const records = await context.catalog.getDiscussionComments(
    repo,
    discussion.number,
    [...page, ...replies].map((entry) => entry.id),
  );
  const byId = new Map(records.map((record) => [record.id, record]));
  const threads = page.flatMap((entry) => {
    const comment = byId.get(entry.id);
    if (comment === undefined) return [];
    return [
      {
        ...commentView(comment),
        replyCount: counts.get(entry.id) ?? 0,
        replies: replies
          .filter((reply) => reply.replyTo === entry.id)
          .flatMap((reply) => {
            const record = byId.get(reply.id);
            return record === undefined ? [] : [commentView(record)];
          }),
      },
    ];
  });
  const last = page.at(-1);
  return json({
    comments: threads,
    next:
      only === null && last !== undefined && start + page.length < top.length
        ? last.id
        : null,
  });
};

// POST /api/repos/:owner/:name/discussions/:number/comments {body,
// replyTo?}.
export const addDiscussionComment: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const body = await readObject(context.request);
  const replyTo = body["replyTo"];
  if (
    replyTo !== undefined &&
    (typeof replyTo !== "string" || !/^[0-9a-z]{9}[0-9a-f]{8}$/.test(replyTo))
  )
    throw new HttpError("unprocessable", "replyTo must be a comment id");
  const comment: DiscussionCommentRecord = {
    id: commentId(),
    author: login,
    body: parseText(body["body"], "body", MAX_DISCUSSION_COMMENT_BYTES, true),
    createdAt: new Date().toISOString(),
    ...(replyTo === undefined ? {} : { replyTo }),
  };
  const { entries } = await context.catalog.addDiscussionComment(
    repo,
    number,
    comment,
    (discussion) => refuseLocked(discussion, writer),
  );
  // `at`: where it shows (see commentPlace).
  return json({ ...comment, at: commentPlace(entries, comment.id) }, 201);
};

// PATCH /api/repos/:owner/:name/discussions/:number/comments/:comment
// {body}: its author or a writer.
export const editDiscussionComment: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const id = commentParam(context);
  const body = await readObject(context.request);
  const text = parseText(
    body["body"],
    "body",
    MAX_DISCUSSION_COMMENT_BYTES,
    true,
  );
  const updated = await context.catalog.updateDiscussionComment(
    repo,
    number,
    id,
    (current, discussion) => {
      refuseLocked(discussion, writer);
      authorOrWriter(current.author, login, writer, "edit a comment");
      if (current.deleted !== undefined)
        throw new HttpError("not_found", "comment not found");
      if (current.body === text) return current;
      return { ...current, body: text, updatedAt: new Date().toISOString() };
    },
  );
  return json(commentView(updated));
};

// DELETE /api/repos/:owner/:name/discussions/:number/comments/:comment:
// its author or a writer; its replies stay. The answer is unmarked
// first (409 until then).
export const deleteDiscussionComment: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const id = commentParam(context);
  await context.catalog.updateDiscussionComment(
    repo,
    number,
    id,
    (current, discussion) => {
      refuseLocked(discussion, writer);
      authorOrWriter(current.author, login, writer, "delete a comment");
      if (current.deleted !== undefined) return current;
      if (discussion.answer?.id === id)
        throw new HttpError("conflict", ANSWER_DELETE);
      return {
        ...current,
        body: "",
        deleted: { at: new Date().toISOString(), by: login },
      };
    },
  );
  return noContent();
};

// ---- answers and upvotes -----------------------------------------------------

function answerer(login: string, writer: boolean) {
  return (discussion: DiscussionRecord) => {
    refuseLocked(discussion, writer);
    if (discussion.category !== "q-a")
      throw new HttpError(
        "unprocessable",
        "only a Q&A discussion has an answer",
      );
    authorOrWriter(discussion.author, login, writer, "choose the answer");
  };
}

// PUT /api/repos/:owner/:name/discussions/:number/answer {comment}: marks
// a top-level comment as the answer (its author or a writer).
export const markAnswer: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const body = await readObject(context.request);
  const id = body["comment"];
  if (typeof id !== "string" || !/^[0-9a-z]{9}[0-9a-f]{8}$/.test(id))
    throw new HttpError("unprocessable", "comment must be a comment id");
  return json(
    await context.catalog.setDiscussionAnswer(
      repo,
      number,
      id,
      login,
      answerer(login, writer),
    ),
  );
};

// DELETE /api/repos/:owner/:name/discussions/:number/answer.
export const unmarkAnswer: ApiHandler = async (context) => {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  return json(
    await context.catalog.setDiscussionAnswer(
      repo,
      number,
      null,
      login,
      answerer(login, writer),
    ),
  );
};

async function upvote(context: ApiContext, on: boolean): Promise<Response> {
  const { repo, login, writer } = await participate(context);
  const number = numberParam(context);
  const discussion = await context.catalog.setDiscussionUpvote(
    repo,
    number,
    login,
    on,
    // Taking an upvote back is allowed even when locked.
    (current) => {
      if (on) refuseLocked(current, writer);
    },
  );
  return json({ upvotes: discussion.upvotes, upvoted: on });
}

// PUT and DELETE /api/repos/:owner/:name/discussions/:number/upvote.
export const addUpvote: ApiHandler = (context) => upvote(context, true);
export const removeUpvote: ApiHandler = (context) => upvote(context, false);
