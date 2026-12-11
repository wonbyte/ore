// Watching and notifications. A user watches a repository they can read
// and hears of every issue and pull request in it; they also hear of the
// threads they take part in (src/events/notify.ts writes the inboxes).
// GET /api/user/notifications shows only entries whose repository the
// caller can still read.

import { effectiveRole } from "../auth/principal";
import type { NotificationEntry, RepoRecord } from "../catalog/model";
import { HttpError, isHttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json, noContent, readJson } from "../http";
import {
  loadRepo,
  param,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

// GET /api/repos/:owner/:name/subscription: whether the caller watches it.
export const getSubscription: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const login = access.principal?.user.login;
  const watchers = await context.catalog.getWatchers(access.repo);
  return json({
    watching: login !== undefined && watchers.includes(login),
    watchers: watchers.length,
  });
};

async function watch(
  context: ApiContext,
  watching: boolean,
): Promise<Response> {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token cannot watch");
  const repo = watching
    ? (await loadRepo(context, "read", false, true)).repo
    : await unwatchable(context, principal.user.login);
  // Stopping is always possible: a creator watches an import from its
  // start, and may not want to wait for it, or for a failed one.
  if (watching && repo.state !== "active")
    throw new HttpError("conflict", "the repository is not ready");
  await context.catalog.setWatch(repo, principal.user.login, watching);
  return noContent();
}

// The repository to stop watching: one the caller can read, or one they
// watch from before losing access to it.
async function unwatchable(
  context: ApiContext,
  login: string,
): Promise<RepoRecord> {
  try {
    return (await loadRepo(context, "read", false, true)).repo;
  } catch (error) {
    if (!isHttpError(error) || error.status !== 404) throw error;
    const repo = await context.catalog.getRepo(
      param(context, "owner"),
      param(context, "name"),
    );
    if (
      repo === null ||
      repo.state !== "active" ||
      !(await context.catalog.getWatchers(repo)).includes(login)
    )
      throw error;
    return repo;
  }
}

// PUT /api/repos/:owner/:name/subscription
export const watchRepo: ApiHandler = (context) => watch(context, true);

// DELETE /api/repos/:owner/:name/subscription
export const unwatchRepo: ApiHandler = (context) => watch(context, false);

// GET /api/user/notifications: the caller's inbox, newest first, with how
// many are unread. Entries from repositories they cannot read now (access
// may come back) or that are gone are left out; reading never writes, and
// gone entries age out of the inbox as newer ones arrive.
export const listNotifications: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const login = principal.user.login;
  const entries = await context.catalog.getNotifications(login);
  // The repository's current name too: it may have moved since.
  type Verdict =
    | { readonly state: "gone" | "hidden" }
    | {
        readonly state: "shown";
        readonly owner: string;
        readonly name: string;
      };
  const repos = new Map<string, Promise<Verdict>>();
  const verdict = (entry: NotificationEntry) => {
    const key = `${entry.owner}/${entry.name}/${entry.generation}`;
    let known = repos.get(key);
    if (known === undefined) {
      known = (async () => {
        const repo = await context.catalog.findRepo(
          entry.owner,
          entry.name,
          entry.generation,
        );
        if (
          repo === null ||
          repo.generation !== entry.generation ||
          repo.state === "deleting"
        )
          return { state: "gone" } as const;
        const role = await context.catalog.resolveRole(repo, principal.user);
        return roleAtLeast(effectiveRole(principal, role, repo), "read")
          ? ({ state: "shown", owner: repo.owner, name: repo.name } as const)
          : ({ state: "hidden" } as const);
      })();
      repos.set(key, known);
    }
    return known;
  };
  const verdicts = await Promise.all(entries.map(verdict));
  const shown = entries
    .flatMap((entry, i) => {
      const verdict = verdicts[i]!;
      return verdict.state === "shown"
        ? [{ ...entry, owner: verdict.owner, name: verdict.name }]
        : [];
    })
    .reverse()
    .map((entry) => ({
      id: entry.id,
      repo: `${entry.owner}/${entry.name}`,
      owner: entry.owner,
      name: entry.name,
      kind: entry.kind,
      number: entry.number,
      title: entry.title,
      action: entry.action,
      by: entry.by,
      at: entry.at,
      reason: entry.reason,
      unread: entry.unread,
    }));
  return json({
    unread: shown.filter((entry) => entry.unread).length,
    notifications: shown,
  });
};

// PUT /api/user/notifications: `{ ids?: string[] }` marks those threads
// read, or all of them without `ids`. 204.
export const markNotificationsRead: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot change notifications",
    );
  const body = await readJson<unknown>(context.request, 16 * 1024);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  const raw = (body as Record<string, unknown>)["ids"];
  if (
    raw !== undefined &&
    (!Array.isArray(raw) ||
      raw.length > 100 ||
      raw.some((id) => typeof id !== "string"))
  )
    throw new HttpError(
      "unprocessable",
      "ids must be a list of at most 100 notification ids",
    );
  const ids = raw === undefined ? null : new Set(raw as string[]);
  await context.catalog.updateNotifications(principal.user.login, (current) =>
    current.map((entry) =>
      entry.unread && (ids === null || ids.has(entry.id))
        ? { ...entry, unread: false }
        : entry,
    ),
  );
  return noContent();
};
