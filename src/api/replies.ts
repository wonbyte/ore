// Saved replies: text a user keeps to put in comment boxes. Each user's
// own, read and changed only by them; a read-only token may list them but
// not change them.
//
//   GET    /api/user/replies        { replies }, in the order saved
//   POST   /api/user/replies        { title, body } -> 201 the reply
//   PATCH  /api/user/replies/:id    { title?, body? } -> the reply
//   DELETE /api/user/replies/:id    204

import {
  MAX_SAVED_REPLIES,
  MAX_SAVED_REPLY_BODY,
  MAX_SAVED_REPLY_TITLE,
} from "../catalog/limits";
import type { SavedReply } from "../catalog/model";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  param,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

// Room for the largest reply's JSON and some.
const BODY_LIMIT = 32 * 1024;

function view(reply: SavedReply) {
  return {
    id: reply.id,
    title: reply.title,
    body: reply.body,
    createdAt: reply.createdAt,
    updatedAt: reply.updatedAt,
  };
}

async function writer(context: ApiContext) {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot change saved replies",
    );
  return principal.user.login;
}

// A title: one line, trimmed, 1 to MAX_SAVED_REPLY_TITLE characters.
function title(value: unknown): string {
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "title must be a string");
  const trimmed = value.trim();
  if (trimmed === "" || /[\r\n]/.test(trimmed))
    throw new HttpError("unprocessable", "title must be one non-blank line");
  if ([...trimmed].length > MAX_SAVED_REPLY_TITLE)
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_SAVED_REPLY_TITLE} characters`,
    );
  return trimmed;
}

// A body: kept as written (line endings made \n), not blank.
function body(value: unknown): string {
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "body must be a string");
  const text = value.replace(/\r\n?/g, "\n");
  if (text.trim() === "")
    throw new HttpError("unprocessable", "body must not be blank");
  if ([...text].length > MAX_SAVED_REPLY_BODY)
    throw new HttpError(
      "unprocessable",
      `body must be at most ${MAX_SAVED_REPLY_BODY} characters`,
    );
  return text;
}

async function readObject(context: ApiContext) {
  const raw = await readJson<unknown>(context.request, BODY_LIMIT);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return raw as Record<string, unknown>;
}

export const listReplies: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const replies = await context.catalog.getSavedReplies(principal.user.login);
  return json({ replies: replies.map(view) });
};

export const createReply: ApiHandler = async (context) => {
  const login = await writer(context);
  const fields = await readObject(context);
  const now = new Date().toISOString();
  const reply: SavedReply = {
    id: crypto.randomUUID(),
    title: title(fields["title"]),
    body: body(fields["body"]),
    createdAt: now,
    updatedAt: now,
  };
  await context.catalog.updateSavedReplies(login, (current) => {
    if (current.length >= MAX_SAVED_REPLIES)
      throw new HttpError(
        "conflict",
        `you have as many saved replies as you may (${MAX_SAVED_REPLIES}): delete one first`,
      );
    return [...current, reply];
  });
  return json(view(reply), 201);
};

export const updateReply: ApiHandler = async (context) => {
  const login = await writer(context);
  const id = param(context, "id");
  const fields = await readObject(context);
  const change: { title?: string; body?: string } = {};
  if (fields["title"] !== undefined) change.title = title(fields["title"]);
  if (fields["body"] !== undefined) change.body = body(fields["body"]);
  let updated: SavedReply | null = null;
  await context.catalog.updateSavedReplies(login, (current) => {
    const at = current.findIndex((reply) => reply.id === id);
    if (at === -1) throw new HttpError("not_found", "saved reply not found");
    const before = current[at]!;
    const after: SavedReply = {
      ...before,
      title: change.title ?? before.title,
      body: change.body ?? before.body,
    };
    const same = after.title === before.title && after.body === before.body;
    updated = same ? before : { ...after, updatedAt: new Date().toISOString() };
    return current.map((reply, i) => (i === at ? updated! : reply));
  });
  return json(view(updated!));
};

export const deleteReply: ApiHandler = async (context) => {
  const login = await writer(context);
  const id = param(context, "id");
  await context.catalog.updateSavedReplies(login, (current) => {
    if (!current.some((reply) => reply.id === id))
      throw new HttpError("not_found", "saved reply not found");
    return current.filter((reply) => reply.id !== id);
  });
  return noContent();
};
