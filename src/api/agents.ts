// Provenance and limits per agent (docs/how-it-works.md, "Agents' work
// and limits"):
//   GET   /api/users/:login/quotas    an agent's quotas and their use now
//   PATCH /api/users/:login/quotas    { <quota>: number | null }: set or
//                                     clear quotas (its owner or a site
//                                     administrator, admin scope)
//   GET   /api/users/:login/activity  what it did, newest first, in the
//                                     repositories the viewer may read
// Its owner, a site administrator and the agent itself read them; nobody
// else. Quotas are counted where the work is done (chargeQuota, and
// src/ci/active.ts for CI runs); the activity log is written by the event
// consumer from the events an agent's work sends (recordAgentActivity).

import { isAdminRequest, type Principal } from "../auth/principal";
import type { Catalog } from "../catalog/catalog";
import {
  ACTIVITY_CURSOR,
  activityBefore,
  AGENT_QUOTAS,
  SESSION_HEADER,
  SESSION_PROBLEM,
  isValidSession,
  provenanceOfUser,
  quotaMaximum,
  quotaReason,
  usedIn,
  windowEnd,
  type AgentActivityEntry,
  type AgentQuota,
  type AgentQuotas,
  type Provenance,
  type WindowedQuota,
  WHOLE_HOUR,
} from "../catalog/agents";
import {
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
  isValidName,
  type UserRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import {
  callerOf,
  knownCaller,
  param,
  requireAdminScope,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";
import { reader } from "./sitesearch";

// ---- provenance ------------------------------------------------------------

// Who `principal`'s work is done for, when it is an agent's: its owner,
// and the session the request names (X-Ore-Session), checked here. A
// person's work has none, and their session header is ignored.
export function provenanceFor(
  principal: Principal | null | undefined,
  request: Request,
): Provenance | undefined {
  if (principal === null || principal === undefined) return undefined;
  const session = request.headers.get(SESSION_HEADER);
  if (
    principal.user.kind === "agent" &&
    session !== null &&
    !isValidSession(session)
  )
    throw new HttpError("bad_request", SESSION_PROBLEM);
  return provenanceOfUser(principal.user, session);
}

// The caller's provenance (provenanceFor), to put on what it writes.
export async function provenanceOf(
  context: ApiContext,
): Promise<Provenance | undefined> {
  return provenanceFor(await callerOf(context), context.request);
}

// The provenance of work done by `by` in a request whose caller is
// already known (knownCaller): none when `by` is not that caller (the
// merge queue acting later, ore itself) or the request is not at hand.
export async function knownProvenance(
  context: { readonly request?: Request; readonly principal?: Principal },
  by: string,
): Promise<Provenance | undefined> {
  const request = context.request;
  if (request === undefined) return undefined;
  const principal = await knownCaller({
    request,
    ...(context.principal !== undefined
      ? { principal: context.principal }
      : {}),
  });
  if (principal === null || principal === undefined) return undefined;
  if (principal.user.login !== by) return undefined;
  try {
    return provenanceFor(principal, request);
  } catch {
    // A bad session was refused as the caller was known (callerOf); a
    // form's caller sends none.
    return undefined;
  }
}

// `{ provenance }` to spread into a record or an event, or nothing.
export function withProvenance(provenance: Provenance | undefined): {
  provenance?: Provenance;
} {
  return provenance === undefined ? {} : { provenance };
}

// ---- quotas ----------------------------------------------------------------

// The 429 an agent at one of its quotas gets: a stable code
// ("rate_limited"), the quota's name in `quota` and X-Ore-Quota, and when
// to try again.
export function quotaError(
  quota: AgentQuota,
  limit: number,
  retryAfterSeconds: number,
): HttpError {
  return new HttpError(
    "rate_limited",
    quotaReason(quota, limit, retryAfterSeconds),
    { "retry-after": String(retryAfterSeconds), "x-ore-quota": quota },
    undefined,
    "agent_quota_exceeded",
    { quota, limit, retryAfter: retryAfterSeconds },
  );
}

// quotaError for a CI start the agent's quota refused (src/ci/active.ts).
export function quotaRefusal(
  quota: { readonly name: AgentQuota; readonly retryAfterSeconds: number },
  principal: Principal | null,
): HttpError {
  return quotaError(
    quota.name,
    principal?.user.quotas?.[quota.name] ?? 0,
    quota.retryAfterSeconds,
  );
}

// Counts one of `quota` for `principal`, when it is an agent with that
// quota set; refuses with quotaError when the window is full. Called by
// the work itself, just before it is done.
export async function chargeQuota(
  catalog: Catalog,
  principal: Principal | null | undefined,
  quota: WindowedQuota,
): Promise<void> {
  if (principal === null || principal === undefined) return;
  const user = principal.user;
  const limit = user.kind === "agent" ? user.quotas?.[quota] : undefined;
  if (limit === undefined) return;
  const charged = await catalog.chargeAgentQuota(
    user.login,
    quota,
    limit,
    Date.now(),
  );
  if (!charged.ok) throw quotaError(quota, limit, charged.retryAfterSeconds);
}

// The caller's chargeQuota.
export async function chargeCaller(
  context: ApiContext,
  quota: WindowedQuota,
): Promise<void> {
  await chargeQuota(context.catalog, await callerOf(context), quota);
}

// The agent `:login` names, and that the caller may read about it: its
// owner, a site administrator, the agent itself, or the operator (null).
async function agentFor(
  context: ApiContext,
): Promise<{ agent: UserRecord; principal: Principal | null }> {
  const name = param(context, "login");
  const agent = isValidName(name)
    ? await context.catalog.findUser(name.toLowerCase())
    : null;
  if (agent === null || agent.kind !== "agent")
    throw new HttpError("not_found", "agent not found");
  if (
    context.principal === undefined &&
    isAdminRequest(context.request, context.env.ADMIN_TOKEN)
  )
    return { agent, principal: null };
  const principal = await requirePrincipal(context);
  const login = principal.user.login;
  if (
    login !== agent.owner &&
    login !== agent.login &&
    !principal.user.siteAdmin
  )
    throw new HttpError(
      "forbidden",
      "only the agent's owner, a site administrator or the agent itself may see this",
    );
  return { agent, principal };
}

function quotasView(
  agent: UserRecord,
  usage: Awaited<ReturnType<Catalog["getAgentUsage"]>>,
  now: number,
) {
  const quotas: Record<string, number | null> = {};
  const used: Record<string, { used: number; resetsAt: string } | null> = {};
  for (const quota of AGENT_QUOTAS) {
    const limit = agent.quotas?.[quota];
    quotas[quota] = limit ?? null;
    if (quota === "concurrentCiRuns") continue;
    used[quota] = {
      used: usedIn(usage, quota, now),
      resetsAt: new Date(windowEnd(quota, now)).toISOString(),
    };
  }
  return {
    login: agent.login,
    owner: agent.owner ?? null,
    quotas,
    usage: used,
    // Every user's own cap, which concurrentCiRuns can only lower.
    ciPlaces: MAX_ACTIVE_CI_RUNS_PER_OWNER,
  };
}

export const getQuotas: ApiHandler = async (context) => {
  const { agent } = await agentFor(context);
  const usage = await context.catalog.getAgentUsage(agent.login);
  return json(quotasView(agent, usage, Date.now()));
};

// A quota's new value: a whole number from 0 to its maximum, or null to
// clear it.
function parseQuota(quota: AgentQuota, value: unknown): number | null {
  if (value === null) return null;
  const max = quotaMaximum(quota, MAX_ACTIVE_CI_RUNS_PER_OWNER);
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max
  )
    throw new HttpError(
      "unprocessable",
      `${quota} must be a whole number from 0 to ${max}, or null`,
    );
  return value;
}

// Sets an agent's quotas: those the body names, each a number or null
// (off). Its owner or a site administrator, with an admin-scoped token
// (a restricted token reaches no account route: src/api/tokenroutes.ts),
// or the operator. The agent itself never: an agent does not raise its
// own limits.
export const setQuotas: ApiHandler = async (context) => {
  const { agent, principal } = await agentFor(context);
  if (principal !== null) {
    if (principal.user.login === agent.login)
      throw new HttpError(
        "forbidden",
        "an agent cannot change its own quotas; its owner or a site administrator can",
      );
    requireAdminScope(principal, "change an agent's quotas");
  }
  const body = await readJson<Record<string, unknown>>(context.request);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be an object");
  const known = new Set<string>(AGENT_QUOTAS);
  const unknown = Object.keys(body).filter((key) => !known.has(key));
  if (unknown.length > 0)
    throw new HttpError(
      "unprocessable",
      `unknown quota ${unknown[0]}: quotas are ${AGENT_QUOTAS.join(", ")}`,
    );
  const changes = new Map<AgentQuota, number | null>();
  for (const quota of AGENT_QUOTAS)
    if (Object.hasOwn(body, quota))
      changes.set(quota, parseQuota(quota, body[quota]));
  if (changes.size === 0)
    throw new HttpError(
      "unprocessable",
      `give at least one of ${AGENT_QUOTAS.join(", ")}`,
    );
  const updated = await context.catalog.updateUser(agent.login, (current) => {
    if (current.kind !== "agent")
      throw new HttpError("not_found", "agent not found");
    const next: { -readonly [K in AgentQuota]?: number } = {
      ...current.quotas,
    };
    for (const [quota, value] of changes) {
      if (value === null) delete next[quota];
      else next[quota] = value;
    }
    const { quotas: _old, ...rest } = current;
    return Object.keys(next).length === 0
      ? rest
      : { ...rest, quotas: next as AgentQuotas };
  });
  context.logger.info("agent.quotas_set", {
    by: principal?.user.login ?? "operator",
    agent: agent.login,
    quotas: [...changes.keys()].join(","),
  });
  const usage = await context.catalog.getAgentUsage(updated.login);
  return json(quotasView(updated, usage, Date.now()));
};

// ---- activity --------------------------------------------------------------

// Entries a page shows, and how many a page reads looking for ones the
// viewer may see.
export const ACTIVITY_PAGE = 50;
const ACTIVITY_SCAN = 600;
// Hours read from the log at a time.
const HOURS_PER_READ = 6;

// GET /api/users/:login/activity?before=: a page of what the agent did,
// newest first, with `next` for the page after (null at the end). Only
// entries of repositories the viewer may read now are shown, under the
// names they have now; one deleted since is left out.
export const listActivity: ApiHandler = async (context) => {
  const { agent } = await agentFor(context);
  const before = context.url.searchParams.get("before") ?? "";
  const cursor = before === "" ? null : ACTIVITY_CURSOR.exec(before);
  if (before !== "" && cursor === null)
    throw new HttpError("unprocessable", "before is not a cursor");
  const readable = reader(context);
  const repos = new Map<
    string,
    Promise<{ owner: string; name: string } | null>
  >();
  // The repository an entry names, as it is now, if the viewer may read it.
  const visible = (entry: AgentActivityEntry) => {
    let known = repos.get(entry.generation);
    if (known === undefined) {
      known = (async () => {
        const repo = await context.catalog.findRepo(
          entry.owner,
          entry.name,
          entry.generation,
        );
        if (repo === null || repo.generation !== entry.generation) return null;
        return (await readable(repo))
          ? { owner: repo.owner, name: repo.name }
          : null;
      })();
      repos.set(entry.generation, known);
    }
    return known;
  };
  const shown: AgentActivityEntry[] = [];
  let scanned = 0;
  let next: string | null = null;
  let dropped = 0;
  // Walks one hour's entries newest first, from those that sort before
  // (`at`, `id`); answers false once the page is full or the scan is
  // spent, `next` then naming where to go on.
  const walk = async (
    order: string,
    entries: readonly AgentActivityEntry[],
    at: number,
    id: string,
  ): Promise<boolean> => {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (!activityBefore(entry, at, id)) continue;
      if (shown.length === ACTIVITY_PAGE || scanned >= ACTIVITY_SCAN) {
        const last = entries[index + 1];
        next =
          last === undefined
            ? `${order}:${WHOLE_HOUR}`
            : `${order}:${Date.parse(last.at)}:${last.id}`;
        return false;
      }
      scanned++;
      const now = await visible(entry);
      if (now === null) continue;
      shown.push({ ...entry, owner: now.owner, name: now.name });
    }
    return true;
  };
  let after: string | null = null;
  let going = true;
  if (cursor !== null) {
    const [, order = "", at = "0", id = ""] = cursor;
    const bucket = await context.catalog.getAgentActivityHour(
      agent.login,
      order,
    );
    if (bucket !== null)
      going = await walk(order, bucket.entries, Number(at), id);
    after = order;
  }
  while (going) {
    const page = await context.catalog.listAgentActivity(
      agent.login,
      after,
      HOURS_PER_READ,
    );
    for (const { order, bucket } of page.hours) {
      dropped += bucket.dropped;
      going = await walk(order, bucket.entries, Infinity, "");
      if (!going) break;
      after = order;
    }
    if (!page.more || page.hours.length === 0) break;
  }
  return json({
    login: agent.login,
    owner: agent.owner ?? null,
    entries: shown,
    next,
    // Entries past the log's hourly cap in the hours read: done, not kept.
    dropped,
  });
};
