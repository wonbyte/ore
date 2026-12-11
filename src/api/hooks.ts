// A repository's outgoing webhooks, for its admins. A hook's secret is
// sealed at rest and never returned; deliveries are made by the queue
// consumer (src/events/hooks.ts), or at once for a ping.

import {
  HOOK_EVENTS,
  MAX_HOOKS_PER_REPO,
  type HookEvent,
  type HookRecord,
  type RepoRecord,
} from "../catalog/model";
import { lineageOf } from "../auth/pat";
import type { Principal } from "../auth/principal";
import { seal } from "../ci/sealed";
import { HttpError } from "../errors";
import { deliver, hookSecretContext, hookUrlProblem } from "../events/hooks";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

const MAX_SECRET_BYTES = 256;

function hookView(hook: HookRecord) {
  return {
    id: hook.id,
    url: hook.url,
    events: hook.events,
    active: hook.active,
    hasSecret: hook.secret !== null,
    createdAt: hook.createdAt,
    updatedAt: hook.updatedAt,
    createdBy: hook.createdBy,
    updatedBy: hook.updatedBy ?? hook.createdBy,
  };
}

// Who a hook delivers for from now on: the admin saving it, under their
// token's lineage (src/events/hooks.ts checks both before delivering).
function setBy(principal: Principal | null) {
  return principal === null
    ? {}
    : {
        updatedBy: principal.user.login,
        lineageAt: lineageOf(principal.pat),
      };
}

function hookParam(context: ApiContext): string {
  const id = param(context, "hook");
  if (!/^[0-9a-f]{12}$/.test(id))
    throw new HttpError("not_found", "hook not found");
  return id;
}

async function readObject(
  context: ApiContext,
): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(context.request, 16 * 1024);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

function parseUrl(context: ApiContext, raw: unknown): string {
  const url = typeof raw === "string" ? raw.trim() : "";
  const problem = hookUrlProblem(url, context.env.PUBLIC_URL);
  if (problem !== null) throw new HttpError("unprocessable", problem);
  return url;
}

function parseEvents(raw: unknown): HookEvent[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some(
      (e) => typeof e !== "string" || !HOOK_EVENTS.includes(e as HookEvent),
    )
  )
    throw new HttpError(
      "unprocessable",
      `events must be a non-empty list of ${HOOK_EVENTS.join(", ")}`,
    );
  // In the canonical order, once each.
  return HOOK_EVENTS.filter((e) => raw.includes(e));
}

function parseActive(raw: unknown): boolean {
  if (typeof raw !== "boolean")
    throw new HttpError("unprocessable", "active must be true or false");
  return raw;
}

async function parseSecret(
  context: ApiContext,
  repo: RepoRecord,
  id: string,
  raw: unknown,
): Promise<HookRecord["secret"]> {
  if (raw === null || raw === "") return null;
  if (
    typeof raw !== "string" ||
    new TextEncoder().encode(raw).byteLength > MAX_SECRET_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `secret must be a string of at most ${MAX_SECRET_BYTES} bytes, or null`,
    );
  return seal(
    context.env.CI_SECRETS_KEY,
    "catalog",
    raw,
    hookSecretContext(repo, id),
  );
}

// GET /api/repos/:owner/:name/hooks
export const listHooks: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const hooks = await context.catalog.getHooks(repo);
  const latest = await Promise.all(
    hooks.map(
      async (hook) =>
        (await context.catalog.getHookDeliveries(repo, hook.id))[0] ?? null,
    ),
  );
  return json({
    hooks: hooks.map((hook, i) => ({
      ...hookView(hook),
      lastDelivery: latest[i],
    })),
  });
};

// POST /api/repos/:owner/:name/hooks: `{ url, events?, secret?, active? }`.
// Events default to all.
export const createHook: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const body = await readObject(context);
  const id = [...crypto.getRandomValues(new Uint8Array(6))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const now = new Date().toISOString();
  const hook: HookRecord = {
    id,
    url: parseUrl(context, body["url"]),
    events:
      body["events"] === undefined
        ? [...HOOK_EVENTS]
        : parseEvents(body["events"]),
    active: body["active"] === undefined ? true : parseActive(body["active"]),
    secret: await parseSecret(context, repo, id, body["secret"] ?? null),
    createdAt: now,
    updatedAt: now,
    createdBy: principal?.user.login ?? "",
    ...setBy(principal),
  };
  await context.catalog.updateHooks(repo, (current) => {
    if (current.length >= MAX_HOOKS_PER_REPO)
      throw new HttpError(
        "unprocessable",
        `a repository may have at most ${MAX_HOOKS_PER_REPO} webhooks`,
      );
    return [...current, hook];
  });
  context.logger.info("hook.created", {
    owner: repo.owner,
    repo: repo.name,
    hook: id,
  });
  return json(hookView(hook), 201);
};

// PATCH /api/repos/:owner/:name/hooks/:hook: any of `{ url, events,
// secret, active }`; a null or empty secret removes it. The hook delivers
// for the admin who saves it from now on, even with nothing changed.
export const updateHook: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const id = hookParam(context);
  const body = await readObject(context);
  const url =
    body["url"] === undefined ? undefined : parseUrl(context, body["url"]);
  const events =
    body["events"] === undefined ? undefined : parseEvents(body["events"]);
  const active =
    body["active"] === undefined ? undefined : parseActive(body["active"]);
  const secret =
    body["secret"] === undefined
      ? undefined
      : await parseSecret(context, repo, id, body["secret"]);
  let updated: HookRecord | undefined;
  await context.catalog.updateHooks(repo, (current) => {
    const hook = current.find((h) => h.id === id);
    if (hook === undefined) throw new HttpError("not_found", "hook not found");
    updated = {
      ...hook,
      ...(url !== undefined ? { url } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(secret !== undefined ? { secret } : {}),
      ...setBy(principal),
      updatedAt: new Date().toISOString(),
    };
    return current.map((h) => (h.id === id ? updated! : h));
  });
  return json(hookView(updated!));
};

// DELETE /api/repos/:owner/:name/hooks/:hook
export const deleteHook: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const id = hookParam(context);
  await context.catalog.updateHooks(repo, (current) => {
    if (!current.some((h) => h.id === id))
      throw new HttpError("not_found", "hook not found");
    return current.filter((h) => h.id !== id);
  });
  await context.catalog.deleteHookDeliveries(repo, id);
  context.logger.info("hook.deleted", {
    owner: repo.owner,
    repo: repo.name,
    hook: id,
  });
  return noContent();
};

// GET /api/repos/:owner/:name/hooks/:hook/deliveries: the latest, newest
// first.
export const listHookDeliveries: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const id = hookParam(context);
  const hook = (await context.catalog.getHooks(repo)).find((h) => h.id === id);
  if (hook === undefined) throw new HttpError("not_found", "hook not found");
  return json({
    hook: hookView(hook),
    deliveries: await context.catalog.getHookDeliveries(repo, id),
  });
};

// POST /api/repos/:owner/:name/hooks/:hook/pings: delivers a ping now,
// active or not, and answers how it went.
export const pingHook: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const id = hookParam(context);
  const hook = (await context.catalog.getHooks(repo)).find((h) => h.id === id);
  if (hook === undefined) throw new HttpError("not_found", "hook not found");
  const delivery = await deliver(context.env, repo, hook, "ping", undefined, {
    repository: {
      owner: repo.owner,
      name: repo.name,
      fullName: `${repo.owner}/${repo.name}`,
      visibility: repo.visibility,
      url: `${context.env.PUBLIC_URL}/${repo.owner}/${repo.name}`,
      cloneUrl: `${context.env.PUBLIC_URL}/${repo.owner}/${repo.name}.git`,
    },
    hook: { id: hook.id, events: hook.events },
    by: principal?.user.login ?? "",
    at: new Date().toISOString(),
  });
  await context.catalog.recordHookDeliveries(repo, id, [delivery]);
  return json(delivery);
};
