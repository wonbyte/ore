// Locked conversations: a writer locks an issue or a pull request, and
// from then on only collaborators with write access comment, review or
// react on it until a writer unlocks it.

import type { ConversationLock } from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

export const LOCKED_REASON =
  "the conversation is locked: only collaborators with write access may comment";

// Throws when `record` is locked and the caller does not write.
export function refuseIfLocked(
  record: { readonly locked?: ConversationLock },
  writer: boolean,
): void {
  if (record.locked !== undefined && !writer)
    throw new HttpError("forbidden", LOCKED_REASON);
}

function numberOf(context: ApiContext, what: string): number {
  const raw = param(context, "number");
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError("not_found", `${what} not found`);
  return Number(raw);
}

async function setLock(
  context: ApiContext,
  kind: "issue" | "pull",
  locked: boolean,
): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "read");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to lock a conversation");
  if (principal.pat.scope === "read" || !roleAtLeast(role, "write"))
    throw new HttpError(
      "forbidden",
      "only writers lock and unlock conversations",
    );
  const lock: ConversationLock = {
    at: new Date().toISOString(),
    by: principal.user.login,
  };
  const change = <T extends { readonly locked?: ConversationLock }>(
    current: T,
  ): T => {
    if ((current.locked !== undefined) === locked) return current;
    if (locked) return { ...current, locked: lock };
    const { locked: _gone, ...rest } = current;
    return rest as T;
  };
  const updated =
    kind === "issue"
      ? await context.catalog.updateIssue(
          repo,
          numberOf(context, "issue"),
          change,
          { touch: false },
        )
      : await context.catalog.updatePull(
          repo,
          numberOf(context, "pull request"),
          change,
          { touch: false },
        );
  return json({ locked: updated.locked ?? null });
}

export const lockIssue: ApiHandler = (context) =>
  setLock(context, "issue", true);
export const unlockIssue: ApiHandler = (context) =>
  setLock(context, "issue", false);
export const lockPull: ApiHandler = (context) => setLock(context, "pull", true);
export const unlockPull: ApiHandler = (context) =>
  setLock(context, "pull", false);

// The web form: `{ locked }`.
function toggle(kind: "issue" | "pull"): ApiHandler {
  return async (context) => {
    const body = (await context.request.json()) as { locked?: unknown };
    return setLock(context, kind, body.locked === true);
  };
}
export const toggleIssueLock = toggle("issue");
export const togglePullLock = toggle("pull");
