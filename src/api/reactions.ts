// Reactions on issues, pull requests and issue comments (src/reactions.ts).
// Anyone who can read the repository and is signed in with a token that
// is not read-only reacts; a reaction is not activity, so it leaves the
// record's updatedAt, notifications and the event feed alone.

import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { refuseIfLocked } from "./locks";
import { json, readJson } from "../http";
import {
  isReaction,
  MAX_REACTIONS,
  react,
  type Reaction,
  type Reactions,
} from "../reactions";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

const COMMENT_ID = /^[0-9a-z]{9}[0-9a-f]{8}$/;

type Subject = "issue" | "pull" | "comment";

function numberOf(context: ApiContext, subject: Subject): number {
  const raw = param(context, "number");
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError(
      "not_found",
      subject === "pull" ? "pull request not found" : "issue not found",
    );
  return Number(raw);
}

function reactionOf(raw: unknown): Reaction {
  if (typeof raw !== "string" || !isReaction(raw))
    throw new HttpError("unprocessable", "no such reaction");
  return raw;
}

// Adds or takes away the caller's reaction; answers the subject's
// reactions as they are now.
async function setReaction(
  context: ApiContext,
  subject: Subject,
  reaction: Reaction,
  on: boolean,
  commentId?: string,
): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "read");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to react");
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot react");
  const login = principal.user.login;
  const number = numberOf(context, subject);
  // A locked conversation takes reactions from writers only.
  const writer = roleAtLeast(role, "write");
  const apply = (current: Reactions | undefined): Reactions | undefined => {
    const next = react(current, reaction, login, on);
    if (next === "full")
      throw new HttpError(
        "conflict",
        `it already has ${MAX_REACTIONS} reactions`,
      );
    return next;
  };
  let reactions: Reactions | undefined;
  if (subject === "comment") {
    const id = commentId ?? "";
    if (!COMMENT_ID.test(id))
      throw new HttpError("not_found", "comment not found");
    const issue = await context.catalog.getIssue(repo, number);
    if (issue === null) throw new HttpError("not_found", "issue not found");
    refuseIfLocked(issue, writer);
    const updated = await context.catalog.updateIssueComment(
      repo,
      number,
      id,
      (current) => {
        const next = apply(current.reactions);
        return next === undefined || next === current.reactions
          ? current
          : { ...current, reactions: next };
      },
    );
    reactions = updated.reactions;
  } else if (subject === "issue") {
    const updated = await context.catalog.updateIssue(
      repo,
      number,
      (current) => {
        refuseIfLocked(current, writer);
        const next = apply(current.reactions);
        return next === undefined || next === current.reactions
          ? current
          : { ...current, reactions: next };
      },
      { touch: false },
    );
    reactions = updated.reactions;
  } else {
    const updated = await context.catalog.updatePull(
      repo,
      number,
      (current) => {
        refuseIfLocked(current, writer);
        const next = apply(current.reactions);
        return next === undefined || next === current.reactions
          ? current
          : { ...current, reactions: next };
      },
      { touch: false },
    );
    reactions = updated.reactions;
  }
  return json({
    reactions: reactions ?? {},
    ...(subject === "comment" ? { comment: commentId } : {}),
  });
}

function route(subject: Subject, on: boolean): ApiHandler {
  return (context) =>
    setReaction(
      context,
      subject,
      reactionOf(param(context, "reaction")),
      on,
      subject === "comment" ? param(context, "comment") : undefined,
    );
}

export const reactToIssue = route("issue", true);
export const unreactToIssue = route("issue", false);
export const reactToPull = route("pull", true);
export const unreactToPull = route("pull", false);
export const reactToComment = route("comment", true);
export const unreactToComment = route("comment", false);

// The web form's toggle: `{ reaction, on, comment? }` on an issue (or one
// of its comments) or a pull request.
function toggle(subject: "issue" | "pull"): ApiHandler {
  return async (context) => {
    const raw = await readJson<unknown>(context.request, 1024);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw new HttpError("unprocessable", "the body must be a JSON object");
    const body = raw as Record<string, unknown>;
    const comment = body["comment"];
    const target: Subject =
      subject === "issue" && typeof comment === "string" && comment !== ""
        ? "comment"
        : subject;
    return setReaction(
      context,
      target,
      reactionOf(body["reaction"]),
      body["on"] === true,
      target === "comment" ? (comment as string) : undefined,
    );
  };
}

export const toggleIssueReaction = toggle("issue");
export const togglePullReaction = toggle("pull");
