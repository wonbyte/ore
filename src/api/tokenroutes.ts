// What a restricted token (PatRecord.repositories or .actions, src/auth/
// pat.ts) may call in the API, decided once for every route as the caller
// is resolved (callerOf, src/api/handlers.ts), not by each handler. The
// role a token has on a repository, its repository list included, is
// decided where roles are computed (effectiveRole); this table adds what
// a role cannot say:
//
// - a restricted token changes nothing outside a repository: no tokens,
//   SSH keys, passkeys, email, organisations, gists, new repositories or
//   forks (any of which would reach past its list or outlive its
//   restrictions), and reads of the account's own settings are refused
//   too, but for the few account reads listed below;
// - with actions, each write route of a repository needs the action it
//   belongs to, and a route that belongs to none (settings, collaborators,
//   hooks, releases, a merge by hand...) is refused; CI's own reads need
//   ci:read (or ci:write).
//
// A route this table does not know is refused a restricted token's
// writes: a new route is closed until it is listed.

import { hasAction, isRestricted, type PatAction } from "../auth/pat";
import type { PatRecord } from "../catalog/model";

const REPO = "/api/repos/:owner/:name";

// Each repository write route and the action it needs (test/token-restrictions.test.ts checks each is served).
export const ACTION_ROUTES: ReadonlyMap<string, PatAction> = new Map(
  (
    [
      // contents:write: branches and files (policy keeps the token off
      // protected branches and tags: PolicyInput.unprotectedOnly).
      ["PUT", "/branches/*branch", "contents:write"],
      ["DELETE", "/branches/*branch", "contents:write"],
      ["PUT", "/contents/*path", "contents:write"],
      ["DELETE", "/contents/*path", "contents:write"],
      ["POST", "/upload", "contents:write"],
      ["POST", "/commits", "contents:write"],
      // pulls:write: open, edit, review, comment, update and queue; not
      // the merge route.
      ["POST", "/pulls", "pulls:write"],
      ["PATCH", "/pulls/:number", "pulls:write"],
      ["POST", "/pulls/:number/preview", "pulls:write"],
      ["POST", "/pulls/:number/update-branch", "pulls:write"],
      ["PUT", "/pulls/:number/auto-merge", "pulls:write"],
      ["DELETE", "/pulls/:number/auto-merge", "pulls:write"],
      ["POST", "/pulls/:number/reviews", "pulls:write"],
      ["PUT", "/pulls/:number/reviews/:review/dismiss", "pulls:write"],
      ["POST", "/pulls/:number/suggestions", "pulls:write"],
      ["POST", "/pulls/:number/threads", "pulls:write"],
      ["PATCH", "/pulls/:number/threads/:thread", "pulls:write"],
      ["POST", "/pulls/:number/threads/:thread/comments", "pulls:write"],
      [
        "PATCH",
        "/pulls/:number/threads/:thread/comments/:comment",
        "pulls:write",
      ],
      ["PUT", "/pulls/:number/reactions/:reaction", "pulls:write"],
      ["DELETE", "/pulls/:number/reactions/:reaction", "pulls:write"],
      // issues:write: issues, their comments and reactions, labels and
      // milestones.
      ["POST", "/issues", "issues:write"],
      ["PATCH", "/issues/:number", "issues:write"],
      ["POST", "/issues/:number/comments", "issues:write"],
      ["PATCH", "/issues/:number/comments/:comment", "issues:write"],
      ["PUT", "/issues/:number/reactions/:reaction", "issues:write"],
      ["DELETE", "/issues/:number/reactions/:reaction", "issues:write"],
      [
        "PUT",
        "/issues/:number/comments/:comment/reactions/:reaction",
        "issues:write",
      ],
      [
        "DELETE",
        "/issues/:number/comments/:comment/reactions/:reaction",
        "issues:write",
      ],
      ["POST", "/labels", "issues:write"],
      ["PATCH", "/labels/:label", "issues:write"],
      ["DELETE", "/labels/:label", "issues:write"],
      ["POST", "/milestones", "issues:write"],
      ["PATCH", "/milestones/:id", "issues:write"],
      ["DELETE", "/milestones/:id", "issues:write"],
      // ci:write: start, re-run, cancel and bisect runs; post a check.
      ["POST", "/ci/runs", "ci:write"],
      ["POST", "/ci/runs/:run/rerun", "ci:write"],
      ["POST", "/ci/runs/:run/cancel", "ci:write"],
      ["POST", "/ci/bisects", "ci:write"],
      ["POST", "/ci/bisects/:id/stop", "ci:write"],
      ["PUT", "/commits/:sha/checks/:checkName", "ci:write"],
    ] as const
  ).map(([method, path, action]) => [`${method} ${REPO}${path}`, action]),
);

// Repository routes that make another repository: never for a
// restricted token, whose list could not name the new one.
const CREATES: ReadonlySet<string> = new Set([
  `POST ${REPO}/forks`,
  `POST ${REPO}/generate`,
]);

// The reads outside a repository a restricted token may make: who it is,
// and lists that effectiveRole already narrows to what it may read (the
// cross-repository event feed follows only its repositories).
const ACCOUNT_READS: ReadonlySet<string> = new Set([
  "/api/user",
  "/api/events",
  "/api/events/stream",
  "/api/user/notifications",
  "/api/user/work",
  "/api/user/starred",
  "/api/status",
  "/api/explore",
  "/api/featured",
  "/api/search",
  "/api/owners/:owner/repos",
  "/api/orgs/:org",
  "/api/orgs/:org/members",
  "/api/orgs/:org/teams",
  "/api/orgs/:org/teams/:team",
  "/api/users/:login/contributions",
  // An agent's quotas and activity (src/api/agents.ts): its own, to pace
  // itself; the activity is narrowed to what the token may read. Setting
  // quotas is an account write, refused to every restricted token.
  "/api/users/:login/quotas",
  "/api/users/:login/activity",
  "/:owner/:name/number/:number",
]);

function isRead(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

// Why `pat` may not call the route registered as `route` with `method`,
// or null when it may (as far as the token goes: the role still decides).
// `route` is undefined for a request no route table matched.
export function tokenRouteProblem(
  pat: PatRecord,
  method: string,
  route: string | undefined,
): string | null {
  if (!isRestricted(pat)) return null;
  const inRepo = route !== undefined && route.startsWith(`${REPO}/`);
  const repoRoute = inRepo || route === REPO;
  if (isRead(method)) {
    if (route === undefined || repoRoute) {
      const ci = route !== undefined && route.startsWith(`${REPO}/ci/`);
      if (ci && !hasAction(pat, "ci:read") && !hasAction(pat, "ci:write"))
        return "this token's actions do not include ci:read";
      return null;
    }
    return ACCOUNT_READS.has(route)
      ? null
      : "a token restricted to repositories or actions cannot read account or site settings";
  }
  if (route === undefined || !repoRoute)
    return "a token restricted to repositories or actions cannot change account or site settings";
  const key = `${method} ${route}`;
  if (CREATES.has(key))
    return "a token restricted to repositories or actions cannot create repositories";
  if (pat.actions === undefined) return null;
  const action = ACTION_ROUTES.get(key);
  if (action === undefined)
    return `this token's actions (${pat.actions.join(", ")}) do not cover this`;
  return hasAction(pat, action)
    ? null
    : `this token's actions do not include ${action}`;
}
