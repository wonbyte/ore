// The control plane: users, tokens, organisations, repositories,
// permissions and read-only views of repository contents. Every handler
// authenticates (or throws), checks the role the operation needs, then
// does one unit of catalog or Artifacts work.
//
// Responses are JSON. Errors are HttpError, mapped by the entry point.

import { rulesDigest } from "../ui/digest";
import { purgeLfs } from "../git/lfs";
import {
  deletedSnapshotName,
  forkWhenFree,
  snapshotBeforeDelete,
} from "../backup/git";
import {
  artifactsErrorCode,
  errorMessage,
  httpErrorForArtifacts,
} from "../artifacts/errors";
import type { Catalog } from "../catalog/catalog";
import {
  artifactsRepoName,
  handleOf,
  isValidLogin,
  namesOf,
  isValidName,
  ownsName,
  MAX_TOPICS,
  repoHome,
  RESERVED_OWNER_NAMES,
  twoFactorOn,
  type OwnerRecord,
  TOPIC_PATTERN,
  type CollaboratorRole,
  type OrgRecord,
  type OrgRole,
  type RepoRecord,
  type SecretHold,
  type UserRecord,
  type Visibility,
} from "../catalog/model";
import { secretsAllowedFor } from "../ci/secrets";
import { ciDisabledError, ciEnabled } from "../ci/client";
import { ORE_CI } from "./checks";
import { listRefs, upstreamToken } from "../git/upstream";
import { tokenRouteProblem } from "./tokenroutes";
import {
  isValidSession,
  SESSION_HEADER,
  SESSION_PROBLEM,
} from "../catalog/agents";
import { archivedError, HttpError, isHttpError, unauthorized } from "../errors";
import type { BranchRule, BranchRules, Role, TagRule } from "../git/policy";
import { MAX_QUEUE_BATCH, roleAtLeast } from "../git/policy";
import { isValidBranchName, isValidBranchPattern } from "../git/refs";
import {
  hashPatSecret,
  isRestricted,
  isRevokedBy,
  isValidAction,
  lineageOf,
  isValidScope,
  mintPat,
  PAT_ACTIONS,
  type PatAction,
  type PatRecord,
  type PatRepository,
  type PatScope,
} from "../auth/pat";
import {
  authenticate,
  effectiveRole,
  isAdminRequest,
  type Principal,
} from "../auth/principal";
import { pruneDeadKeys } from "./sshkeys";
import { sshGatewayConfig } from "../ssh/gateway";
import { json, noContent, readJson } from "../http";
import { reconcileImport } from "../catalog/imports";
import { parseGithubSource } from "../imports/github";
import {
  beginGithubImport,
  githubImportView,
  parseGithubToken,
  probeSource,
} from "./githubimport";
import { parsePath, pathHistory } from "./browse";
import { withVerifications } from "./signatures";
import { recordAudit, recordRepoAudit } from "./audit";
import type { RequestLogger } from "../log";
import type { RouteParams } from "./router";
import { siteUrl } from "../sites/host";

// Whoever creates a repository watches it. Best effort: the repository
// stands without it, and they can watch it themselves.
async function watchByCreator(
  context: ApiContext,
  repo: RepoRecord,
  login: string,
): Promise<void> {
  try {
    await context.catalog.setWatch(repo, login, true);
  } catch (error) {
    context.logger.warn("repo.watch_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface ApiContext {
  readonly request: Request;
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
  readonly params: RouteParams;
  readonly url: URL;
  // Set when the caller was authenticated before the handler ran: a web
  // UI form (src/api/forms.ts) that checked the session and its CSRF
  // token calls the API handler with the session's principal.
  readonly principal?: Principal;
  // Set by the merge queue when it acts for the writer who queued a pull
  // request (src/api/automerge.ts): a branch rule's queueRole then stands
  // in for its requiredRole as the queue decides on and lands the merge
  // (mergeDecision, applyAsPush). Never set for a push or a merge by hand.
  readonly queued?: true;
  // The route the request matched, as registered ("/api/repos/:owner/:name"),
  // for what a restricted token may call (callerOf).
  readonly route?: string;
}

// The caller: the form's principal when one was given, else whoever the
// request's credentials name. A restricted token is held to the routes
// it may call (src/api/tokenroutes.ts) here, once for every handler. The
// answer is kept for the request, so a handler asking again (and
// applyAsPush, through knownCaller) gets the same principal.
export function callerOf(context: ApiContext): Promise<Principal | null> {
  if (context.principal !== undefined)
    return Promise.resolve(context.principal);
  const known = CALLERS.get(context.request);
  if (known !== undefined) return known;
  const caller = (async () => {
    const principal = await authenticate(
      context.request,
      context.catalog,
      context.env.PAT_PEPPER,
    );
    if (principal !== null) {
      const problem = tokenRouteProblem(
        principal.pat,
        context.request.method,
        context.route,
      );
      if (problem !== null)
        throw new HttpError(
          "forbidden",
          problem,
          {},
          undefined,
          "token_restricted",
        );
      // An agent's session reference (src/catalog/agents.ts) is checked
      // here, before any work, so the provenance its work records later
      // never refuses a change already made.
      const session = context.request.headers.get(SESSION_HEADER);
      if (
        principal.user.kind === "agent" &&
        session !== null &&
        !isValidSession(session)
      )
        throw new HttpError("bad_request", SESSION_PROBLEM);
    }
    return principal;
  })();
  CALLERS.set(context.request, caller);
  return caller;
}

const CALLERS = new WeakMap<Request, Promise<Principal | null>>();

// The caller of a request whose handler has already asked (callerOf), or
// the form's principal; undefined when nobody has asked.
export async function knownCaller(
  context: Pick<ApiContext, "request" | "principal">,
): Promise<Principal | null | undefined> {
  if (context.principal !== undefined) return context.principal;
  const known = CALLERS.get(context.request);
  return known === undefined ? undefined : known.catch(() => undefined);
}

export type ApiHandler = (context: ApiContext) => Promise<Response>;

// ---- helpers ------------------------------------------------------------

export async function requirePrincipal(
  context: ApiContext,
): Promise<Principal> {
  const principal = await callerOf(context);
  if (principal === null) throw unauthorized();
  return principal;
}

export function requireAdminScope(principal: Principal, action: string): void {
  if (principal.pat.scope !== "admin")
    throw new HttpError(
      "forbidden",
      `an admin-scoped token is required to ${action}`,
      {},
      undefined,
      "admin_scope_required",
    );
}

export function requireOperator(context: ApiContext): void {
  if (!isAdminRequest(context.request, context.env.ADMIN_TOKEN)) {
    throw new HttpError("unauthorized", "operator token required");
  }
}

// A :login path parameter. Logins become part of catalog keys, so one that
// is not a valid login (for example one containing '{' or '}', which would
// change the key's hash tag) cannot name a user and is answered 404.
// The user a route's :login names, as the login records use (its id):
// the name may be one the account was renamed to (Catalog.findUser). A
// name that finds no user is answered as given, for the caller's own
// "user not found" or for removing what an account left behind.
export async function loginParam(context: ApiContext): Promise<string> {
  const login = param(context, "login");
  if (!isValidLogin(login)) throw new HttpError("not_found", "user not found");
  return (await context.catalog.findUser(login))?.login ?? login;
}

export function param(context: ApiContext, name: string): string {
  const value = context.params[name];
  if (value === undefined)
    throw new HttpError("internal", `route parameter ${name} missing`);
  return value;
}

export interface RepoAccess {
  readonly principal: Principal | null;
  readonly repo: RepoRecord;
  readonly role: Role;
}

// Loads a repository and the caller's role on it. Callers below `required`
// are told the repository does not exist unless they have at least read
// access, so a private repository is invisible to outsiders. A repository
// being deleted is invisible to everyone, except to the delete route
// itself (`allowDeleting`), which must be able to finish an interrupted
// delete.
//
// An archived repository is read-only: any request but a GET or HEAD is
// refused (403), whatever the caller's role, unless the route passes
// `allowArchived` (archiving and unarchiving, deleting, starring,
// watching, forking: nothing that changes the repository's own content).
export async function loadRepo(
  context: ApiContext,
  required: Role,
  allowDeleting = false,
  allowArchived = false,
): Promise<RepoAccess> {
  const principal = await callerOf(context);
  const owner = param(context, "owner");
  const name = param(context, "name");
  let found = await context.catalog.getRepo(owner, name);
  // Bringing an import up to date asks Artifacts, which takes time: only
  // for a caller with a role on it, so that a private repository being
  // imported or forked answers an outsider as fast as a missing one.
  if (
    found?.state === "importing" &&
    effectiveRole(
      principal,
      await context.catalog.resolveRole(
        { ...found, state: "active" },
        principal?.user ?? null,
      ),
      found,
    ) !== "none"
  ) {
    found = await reconcileImport(
      context.env,
      context.catalog,
      found,
      context.logger,
    );
  }
  // Who may see a repository in each state: anyone with a role when it is
  // active; only admins while it is importing or after a failed import;
  // only the deleting route for a tombstone.
  const visibleToAdmins =
    found?.state === "importing" || found?.state === "import_failed";
  const repo =
    found !== null &&
    (found.state === "active" || visibleToAdmins || allowDeleting)
      ? found
      : null;
  if (repo === null) {
    if (principal === null) throw unauthorized();
    throw new HttpError(
      "not_found",
      "repository not found",
      {},
      undefined,
      "repository_not_found",
    );
  }
  // resolveRole answers "none" for anything but an active repository; the
  // owner and admins keep admin so they can watch, delete or retry.
  const active: RepoRecord =
    repo.state === "active" ? repo : { ...repo, state: "active" };
  const role = effectiveRole(
    principal,
    await context.catalog.resolveRole(active, principal?.user ?? null),
    active,
  );
  const needed: Role = repo.state === "active" ? required : "admin";
  if (!roleAtLeast(role, needed)) {
    if (principal === null) throw unauthorized();
    if (role === "none" || repo.state !== "active")
      throw new HttpError(
        "not_found",
        "repository not found",
        {},
        undefined,
        "repository_not_found",
      );
    throw new HttpError("forbidden", `${required} access required`);
  }
  if (
    repo.archived !== undefined &&
    !allowArchived &&
    context.request.method !== "GET" &&
    context.request.method !== "HEAD"
  )
    throw archivedError();
  return { principal, repo, role };
}

// The SSH clone address, while the gateway can answer (it is on and its
// container is bound, as src/ssh/container.ts's handleConnect requires)
// and SSH_HOST names the host clients reach it on (Spectrum's port 22).
function sshCloneUrl(env: Env, repo: RepoRecord): { sshUrl?: string } {
  const { SSH_HOST: host, SSH_GATEWAY_CONTAINER: container } = env as {
    SSH_HOST?: string;
    SSH_GATEWAY_CONTAINER?: unknown;
  };
  if (
    host === undefined ||
    host === "" ||
    container === undefined ||
    sshGatewayConfig(env) === null
  )
    return {};
  return { sshUrl: `ssh://git@${host}/${repo.owner}/${repo.name}.git` };
}

// `forkedFrom` is the source's full name, given only to callers who can
// read the source: a private source's name is not the fork's to tell.
export function repoView(
  repo: RepoRecord,
  env: Env,
  role: Role,
  forkedFrom: string | null = null,
  generatedFrom: string | null = null,
): Record<string, unknown> {
  return {
    owner: repo.owner,
    name: repo.name,
    fullName: `${repo.owner}/${repo.name}`,
    description: repo.description,
    visibility: repo.visibility,
    defaultBranch: repo.defaultBranch,
    cloneUrl: `${env.PUBLIC_URL}/${repo.owner}/${repo.name}.git`,
    ...sshCloneUrl(env, repo),
    createdAt: repo.createdAt,
    updatedAt: repo.updatedAt,
    lastPushAt: repo.lastPushAt,
    state: repo.state,
    // A fork's import names its source: hidden, as forkedFrom is, from
    // callers who cannot read the source.
    ...(repo.importSource !== undefined &&
    (repo.forkedFrom === undefined || forkedFrom !== null)
      ? {
          import: {
            url: repo.importSource.url,
            branch: repo.importSource.branch,
            startedAt: repo.importSource.startedAt,
            ...(repo.importSource.failure !== undefined
              ? { failure: repo.importSource.failure }
              : {}),
          },
        }
      : {}),
    ...(forkedFrom !== null ? { forkedFrom } : {}),
    ...(repo.template === true ? { template: true } : {}),
    ...(generatedFrom !== null ? { generatedFrom } : {}),
    ...(repo.archived !== undefined ? { archived: repo.archived } : {}),
    topics: repo.topics ?? [],
    pinnedIssues: repo.pinnedIssues ?? [],
    // The site's address while it is served (src/sites/serve.ts).
    site:
      repo.site !== undefined && repo.visibility === "public"
        ? siteUrl(env, repo)
        : null,
    // Whether this install runs CI (false without ore-ci): the web UI
    // hides CI where it is not.
    ci: ciEnabled(env),
    yourRole: role,
  };
}

function patView(pat: PatRecord): Record<string, unknown> {
  return {
    id: pat.id,
    label: pat.label,
    scope: pat.scope,
    createdAt: pat.createdAt,
    expiresAt: pat.expiresAt,
    // Restrictions, when it has them (null: none).
    repositories: pat.repositories?.map((entry) => entry.name) ?? null,
    actions: pat.actions ?? null,
  };
}

function userView(user: UserRecord): Record<string, unknown> {
  return {
    login: user.login,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
    siteAdmin: user.siteAdmin,
    kind: user.kind ?? "human",
    ...(user.owner !== undefined ? { owner: user.owner } : {}),
    ...(user.tokenMaxHours !== undefined
      ? { tokenMaxHours: user.tokenMaxHours }
      : {}),
  };
}

// Creates and stores a token. `lineageAt` is the parent token's lineage
// time for a token minted through the API; omitted, the token starts a new
// chain at its own creation time (see PatRecord.lineageAt).
export async function newPat(
  context: ApiContext,
  login: string,
  label: string,
  scope: PatScope,
  expiresAt: string | null,
  lineageAt?: string,
  restrictions: Restrictions = {},
): Promise<{ record: PatRecord; token: string }> {
  const minted = mintPat();
  const createdAt = new Date().toISOString();
  // An agent with a longest token lifetime gets no token that outlives it.
  const max = (await context.catalog.getUser(login))?.tokenMaxHours;
  const latest =
    max === undefined ? null : Date.parse(createdAt) + max * HOUR_MS;
  const expires =
    latest === null
      ? expiresAt
      : new Date(
          expiresAt === null ? latest : Math.min(latest, Date.parse(expiresAt)),
        ).toISOString();
  const record: PatRecord = {
    id: minted.id,
    login,
    label,
    scope,
    hash: await hashPatSecret(context.env.PAT_PEPPER, minted.secret),
    createdAt,
    expiresAt: expires,
    lineageAt: lineageAt ?? createdAt,
    ...(restrictions.repositories !== undefined
      ? { repositories: restrictions.repositories }
      : {}),
    ...(restrictions.actions !== undefined
      ? { actions: restrictions.actions }
      : {}),
  };
  await context.catalog.createPat(record);
  return { record, token: minted.token };
}

const MAX_LABEL = 100;
export const MAX_DESCRIPTION = 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const MAX_TOKEN_DAYS = 365;
const MAX_TOKEN_HOURS = MAX_TOKEN_DAYS * 24;
const MAX_TOKEN_REPOSITORIES = 50;

// A restricted token's restrictions (src/auth/pat.ts), as asked for.
interface Restrictions {
  readonly repositories?: readonly PatRepository[];
  readonly actions?: readonly PatAction[];
}

// When a new token expires, from `expiresInDays` or `expiresInHours`
// (one of them at most): ms since the epoch, or null for no expiry.
function requestedExpiry(body: {
  expiresInDays?: unknown;
  expiresInHours?: unknown;
}): number | null {
  if (body.expiresInDays !== undefined && body.expiresInHours !== undefined)
    throw new HttpError(
      "unprocessable",
      "give expiresInDays or expiresInHours, not both",
    );
  if (body.expiresInHours !== undefined) {
    if (
      typeof body.expiresInHours !== "number" ||
      !Number.isInteger(body.expiresInHours) ||
      body.expiresInHours < 1 ||
      body.expiresInHours > MAX_TOKEN_HOURS
    )
      throw new HttpError(
        "unprocessable",
        `expiresInHours must be an integer from 1 to ${MAX_TOKEN_HOURS}`,
      );
    return Date.now() + body.expiresInHours * HOUR_MS;
  }
  if (body.expiresInDays === undefined) return null;
  if (
    typeof body.expiresInDays !== "number" ||
    !Number.isInteger(body.expiresInDays) ||
    body.expiresInDays < 1 ||
    body.expiresInDays > MAX_TOKEN_DAYS
  )
    throw new HttpError(
      "unprocessable",
      `expiresInDays must be an integer from 1 to ${MAX_TOKEN_DAYS}`,
    );
  return Date.now() + body.expiresInDays * DAY_MS;
}

// An agent's longest token lifetime (UserRecord.tokenMaxHours): hours,
// or null for none.
export function parseTokenMaxHours(value: unknown): number | null {
  if (value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TOKEN_HOURS
  )
    throw new HttpError(
      "unprocessable",
      `tokenMaxHours must be an integer from 1 to ${MAX_TOKEN_HOURS}, or null`,
    );
  return value;
}

// A new token's restrictions from `repositories` ("owner/name", each one
// the user `login` can read now) and `actions` (PAT_ACTIONS). Actions cap
// the token at write, so they go with a read or write scope, and a write
// action with write.
export async function parseRestrictions(
  context: ApiContext,
  login: string,
  scope: PatScope,
  body: { repositories?: unknown; actions?: unknown },
): Promise<Restrictions> {
  const out: { repositories?: PatRepository[]; actions?: PatAction[] } = {};
  if (body.actions !== undefined) {
    if (
      !Array.isArray(body.actions) ||
      body.actions.length === 0 ||
      !body.actions.every(isValidAction)
    )
      throw new HttpError(
        "unprocessable",
        `actions must list some of ${PAT_ACTIONS.join(", ")}`,
      );
    const asked: readonly unknown[] = body.actions;
    const actions = PAT_ACTIONS.filter((action) => asked.includes(action));
    if (scope === "admin")
      throw new HttpError(
        "unprocessable",
        "a token with actions acts at most as a writer: give it scope read or write",
      );
    if (scope === "read" && actions.some((action) => action !== "ci:read"))
      throw new HttpError("unprocessable", "write actions need scope write");
    out.actions = actions;
  }
  if (body.repositories !== undefined) {
    if (
      !Array.isArray(body.repositories) ||
      body.repositories.length === 0 ||
      body.repositories.length > MAX_TOKEN_REPOSITORIES ||
      !body.repositories.every((entry) => typeof entry === "string")
    )
      throw new HttpError(
        "unprocessable",
        `repositories must list 1 to ${MAX_TOKEN_REPOSITORIES} names of the form owner/name`,
      );
    const user = await context.catalog.getUser(login);
    const repositories: PatRepository[] = [];
    const names: readonly string[] = body.repositories.filter(
      (entry): entry is string => typeof entry === "string",
    );
    for (const entry of new Set(names)) {
      const [owner, name, ...rest] = entry.split("/");
      const repo =
        owner === undefined || name === undefined || rest.length > 0
          ? null
          : await context.catalog.getRepo(owner, name);
      // One answer for missing and unreadable, as everywhere.
      if (
        repo === null ||
        repo.state !== "active" ||
        !roleAtLeast(await context.catalog.resolveRole(repo, user), "read")
      )
        throw new HttpError(
          "unprocessable",
          `repositories: no repository ${entry} you can read`,
        );
      repositories.push({
        name: `${repo.owner}/${repo.name}`,
        generation: repo.generation,
      });
    }
    out.repositories = repositories;
  }
  return out;
}

export function optionalString(
  value: unknown,
  name: string,
  max: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) {
    throw new HttpError(
      "unprocessable",
      `${name} must be a string of at most ${max} characters`,
    );
  }
  return value;
}

// Runs `task` over `items` with at most `limit` in flight. A Worker may
// have only six connections waiting for headers at once, so unbounded
// fan-out would only queue inside the runtime.
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

// ---- health -------------------------------------------------------------

export const health: ApiHandler = async () =>
  json({ ok: true, service: "ore" });

// ---- operator -----------------------------------------------------------

interface CreateUserBody {
  login?: unknown;
  name?: unknown;
  email?: unknown;
  siteAdmin?: unknown;
  kind?: unknown;
  owner?: unknown;
  tokenMaxHours?: unknown;
}

// GET /admin/reserved-owners: which reserved names (paths ore's own pages
// use, RESERVED_OWNER_NAMES) an existing user or organisation already
// holds. A name reserved after an owner took it would hide that owner's
// pages behind ore's own, so the deploy's smoke test asks this after each
// deploy and warns about any it finds. Only reads.
export const reservedOwners: ApiHandler = async (context) => {
  requireOperator(context);
  const names = [...RESERVED_OWNER_NAMES].sort();
  const owners = await Promise.all(
    names.map((name) => context.catalog.getOwner(name)),
  );
  return json({
    checked: names,
    taken: owners
      .filter((owner): owner is OwnerRecord => owner !== null)
      .map((owner) => ({ name: owner.name, kind: owner.kind })),
  });
};

// Creates a user and the first token they will use. Operator only: ore
// has no self sign-up in v1.
export const createUser: ApiHandler = async (context) => {
  requireOperator(context);
  const body = await readJson<CreateUserBody>(context.request);
  if (!isValidLogin(body.login)) {
    throw new HttpError(
      "unprocessable",
      "login must be lower case letters, digits, '.', '_' or '-'",
    );
  }
  if (RESERVED_OWNER_NAMES.has(body.login))
    throw new HttpError("unprocessable", `${body.login} is reserved`);
  const name = optionalString(body.name, "name", MAX_LABEL) ?? body.login;
  const email = optionalString(body.email, "email", 254) ?? "";
  if (body.siteAdmin !== undefined && typeof body.siteAdmin !== "boolean") {
    throw new HttpError("unprocessable", "siteAdmin must be a boolean");
  }
  if (body.kind !== undefined && body.kind !== "human" && body.kind !== "agent")
    throw new HttpError("unprocessable", "kind must be human or agent");
  // An agent belongs to a human who answers for it; an agent cannot be a
  // site administrator.
  let agent: Pick<UserRecord, "kind" | "owner" | "tokenMaxHours"> = {};
  if (body.kind === "agent") {
    if (!isValidLogin(body.owner))
      throw new HttpError("unprocessable", "an agent needs an owner login");
    const owner = await context.catalog.findUser(body.owner);
    if (owner === null || owner.kind === "agent")
      throw new HttpError("unprocessable", "owner must be a human user");
    if (body.siteAdmin === true)
      throw new HttpError("unprocessable", "an agent cannot be a site admin");
    const maxHours =
      body.tokenMaxHours === undefined
        ? null
        : parseTokenMaxHours(body.tokenMaxHours);
    agent = {
      kind: "agent",
      owner: owner.login,
      ...(maxHours !== null ? { tokenMaxHours: maxHours } : {}),
    };
  } else if (body.owner !== undefined) {
    throw new HttpError("unprocessable", "only an agent has an owner");
  } else if (body.tokenMaxHours !== undefined) {
    throw new HttpError("unprocessable", "tokenMaxHours is for agent users");
  }
  const user: UserRecord = {
    login: body.login,
    name,
    email,
    createdAt: new Date().toISOString(),
    siteAdmin: body.siteAdmin === true,
    ...agent,
  };
  await context.catalog.createUser(user);
  const pat = await newPat(context, user.login, "initial", "admin", null);
  context.logger.info("user.created", {
    login: user.login,
    siteAdmin: user.siteAdmin,
  });
  return json(
    { user: userView(user), token: pat.token, tokenId: pat.record.id },
    201,
  );
};

interface IssueTokenBody {
  label?: unknown;
  scope?: unknown;
  expiresInDays?: unknown;
  expiresInHours?: unknown;
  repositories?: unknown;
  actions?: unknown;
  revokeExisting?: unknown;
}

// Issues a new token for an existing user. Operator only: this is the way
// back in for a user who lost their last token (a user cannot mint a token
// without already holding an admin-scoped one), and, with revokeExisting,
// the response to a leaked token.
//
// With revokeExisting the order is:
//   1. revoke: one conditional write of the user's tokensValidFrom. Every
//      existing token, and every token any of them mints later, is invalid
//      from this moment, so no concurrent request can race the revocation.
//   2. clean up: delete the old token records and empty the list, which
//      frees the per-user token limit. Failures are reported, not thrown:
//      the tokens are already invalid.
//   3. issue the new token, which starts a new lineage after the cutoff.
// If step 3 fails, the user holds no valid token until the operator
// repeats the call, which is safe to do.
//
// Every use is logged as an audit event with the ids involved; token
// secrets are never logged.
export const issueUserToken: ApiHandler = async (context) => {
  requireOperator(context);
  const login = await loginParam(context);
  const user = await context.catalog.getUser(login);
  if (user === null) throw new HttpError("not_found", "user not found");
  if (user.suspended !== undefined)
    throw new HttpError(
      "conflict",
      "that user is suspended; restore them from /settings/admin",
    );

  const body = await readJson<IssueTokenBody>(context.request);
  const label =
    optionalString(body.label, "label", MAX_LABEL) ?? "issued by operator";
  const scope = body.scope === undefined ? "admin" : body.scope;
  if (!isValidScope(scope))
    throw new HttpError("unprocessable", "scope must be read, write or admin");
  const requested = requestedExpiry(body);
  const expiresAt =
    requested === null ? null : new Date(requested).toISOString();
  const restrictions = await parseRestrictions(context, login, scope, body);
  if (
    body.revokeExisting !== undefined &&
    typeof body.revokeExisting !== "boolean"
  ) {
    throw new HttpError("unprocessable", "revokeExisting must be a boolean");
  }

  let revokedBefore: string | null = null;
  let removed: string[] = [];
  let cleanupFailed: string[] = [];
  let removedKeys: string[] = [];
  let failedKeys: string[] = [];
  if (body.revokeExisting === true) {
    revokedBefore = await context.catalog.revokeAllPats(login);
    const pruned = await context.catalog.pruneAllPats(login);
    removed = pruned.removed;
    cleanupFailed = pruned.failed;
    // SSH keys are access as lasting as tokens: they go too.
    const keys = await pruneDeadKeys(context.catalog, login, revokedBefore);
    removedKeys = keys.removed;
    failedKeys = keys.failed;
    // The address mail goes to may be one an intruder set with a token
    // just revoked: it goes too, and the user verifies one again.
    await context.catalog.updateEmailSettings(login, (current) => {
      const { pending: _pending, ...rest } = current;
      return { ...rest, address: null, verifiedAt: null };
    });
  }

  const pat = await newPat(
    context,
    login,
    label,
    scope,
    expiresAt,
    undefined,
    restrictions,
  );
  context.logger.info("audit.token_issued_by_operator", {
    login,
    tokenId: pat.record.id,
    scope,
    expiresAt,
    revokedBefore,
    removedTokenIds: removed,
    removedSshKeys: removedKeys,
    cleanupFailedTokenIds: cleanupFailed,
    cleanupFailedSshKeys: failedKeys,
  });
  return json(
    {
      token: pat.token,
      ...patView(pat.record),
      // The cutoff: every token whose lineage began earlier is revoked.
      revokedBefore,
      removedTokenIds: removed,
      cleanupFailedTokenIds: cleanupFailed,
      removedSshKeys: removedKeys,
      cleanupFailedSshKeys: failedKeys,
    },
    201,
  );
};

// ---- the caller ---------------------------------------------------------

export const whoami: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  return json({
    user: userView(principal.user),
    token: patView(principal.pat),
  });
};

export const listTokens: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  const pats = await context.catalog.listPats(principal.user.login);
  // Records left behind by an unfinished cleanup after a revoke-all are
  // already invalid; they are not shown as if they still worked.
  const valid = pats.filter(
    (pat) => !isRevokedBy(pat, principal.user.tokensValidFrom),
  );
  // The token this caller is using (a browser session's own), so a page
  // can say that revoking it signs out.
  return json({
    tokens: valid.map((pat) => ({
      ...patView(pat),
      ...(pat.id === principal.pat.id ? { current: true } : {}),
    })),
  });
};

interface CreateTokenBody {
  label?: unknown;
  scope?: unknown;
  expiresInDays?: unknown;
  expiresInHours?: unknown;
  repositories?: unknown;
  actions?: unknown;
}

// Only an admin-scoped token may mint tokens. A new token can never outlive
// the token that minted it: its expiry is clamped to the parent's, and a
// parent that expires cannot mint a token that does not. So a leaked
// short-lived token cannot be turned into permanent access.
export const createToken: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "create tokens");
  // A restricted token mints nothing: a child could drop its restrictions.
  if (isRestricted(principal.pat))
    throw new HttpError(
      "forbidden",
      "a token restricted to repositories or actions cannot create tokens",
    );
  const body = await readJson<CreateTokenBody>(context.request);
  const label = optionalString(body.label, "label", MAX_LABEL) ?? "";
  if (!isValidScope(body.scope))
    throw new HttpError("unprocessable", "scope must be read, write or admin");
  const requested = requestedExpiry(body);
  const restrictions = await parseRestrictions(
    context,
    principal.user.login,
    body.scope,
    body,
  );
  const parent =
    principal.pat.expiresAt === null
      ? null
      : Date.parse(principal.pat.expiresAt);
  const effective =
    parent === null
      ? requested
      : requested === null
        ? parent
        : Math.min(requested, parent);
  const expiresAt =
    effective === null ? null : new Date(effective).toISOString();
  // The child inherits the parent's lineage, so revoking the parent's
  // chain also revokes everything it minted, whenever it was minted.
  const pat = await newPat(
    context,
    principal.user.login,
    label,
    body.scope,
    expiresAt,
    lineageOf(principal.pat),
    restrictions,
  );
  return json({ token: pat.token, ...patView(pat.record) }, 201);
};

export const deleteToken: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "delete tokens");
  const removed = await context.catalog.deletePat(
    principal.user.login,
    param(context, "id"),
  );
  if (!removed) throw new HttpError("not_found", "token not found");
  return noContent();
};

// ---- organisations -------------------------------------------------------

export const createOrg: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "create organisations");
  const body = await readJson<{ name?: unknown }>(context.request);
  if (!isValidLogin(body.name))
    throw new HttpError(
      "unprocessable",
      "name must be lower case letters, digits, '.', '_' or '-'",
    );
  if (RESERVED_OWNER_NAMES.has(body.name))
    throw new HttpError("unprocessable", `${body.name} is reserved`);
  await context.catalog.createOrg({
    name: body.name,
    createdAt: new Date().toISOString(),
    createdBy: principal.user.login,
  });
  await recordAudit(
    context,
    body.name,
    principal.user.login,
    "org.created",
    body.name,
  );
  return json({ name: body.name }, 201);
};

// An organisation: anyone may learn it exists (its repositories page
// already says so); yourRole is the caller's membership, null for none.
export const getOrg: ApiHandler = async (context) => {
  const name = param(context, "org");
  const org = await context.catalog.getOrg(name);
  if (org === null) throw new HttpError("not_found", "organisation not found");
  const principal = await callerOf(context);
  const yourRole =
    principal === null
      ? null
      : await context.catalog.getMembership(name, principal.user.login);
  // A member the two-factor rule holds back keeps the role, but no access.
  const twoFactorBlocked =
    principal !== null &&
    yourRole !== null &&
    (await context.catalog.twoFactorBlocks(org, principal.user));
  // As requireOrgAdmin, short of the token's scope.
  const mayManage =
    principal?.user.siteAdmin === true ||
    (yourRole === "admin" && !twoFactorBlocked);
  return json({
    name: org.name,
    createdAt: org.createdAt,
    yourRole,
    mayManage,
    twoFactorRequired: org.twoFactorRequired !== undefined,
    twoFactorBlocked,
  });
};

export async function requireOrgAdmin(
  context: ApiContext,
  org: string,
): Promise<Principal> {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "manage organisations");
  const record = await context.catalog.getOrg(org);
  if (record === null)
    throw new HttpError("not_found", "organisation not found");
  if (principal.user.siteAdmin) return principal;
  if ((await orgRoleOf(context, record, principal)) !== "admin") {
    throw new HttpError("forbidden", "organisation admin required");
  }
  return principal;
}

export const TWO_FACTOR_REFUSAL =
  "this organisation requires two-factor sign-in: turn it on in your settings to regain access";

// A member's role in an organisation, for access: a member the
// organisation's two-factor rule holds back is refused with a 403 that
// says why; null for anyone outside it.
export async function orgRoleOf(
  context: ApiContext,
  org: string | OrgRecord,
  principal: Principal,
): Promise<OrgRole | null> {
  const role = await context.catalog.getMembership(
    typeof org === "string" ? org : org.name,
    principal.user.login,
  );
  if (
    role !== null &&
    (await context.catalog.twoFactorBlocks(org, principal.user))
  )
    throw new HttpError("forbidden", TWO_FACTOR_REFUSAL);
  return role;
}

const MEMBER_READS = 8;

export const listMembers: ApiHandler = async (context) => {
  const org = param(context, "org");
  // A missing organisation is a 404 even signed out: that one exists is
  // no secret (GET /api/orgs/:org).
  const record = await context.catalog.getOrg(org);
  if (record === null)
    throw new HttpError("not_found", "organisation not found");
  const principal = await requirePrincipal(context);
  const members = await context.catalog.getMembers(org);
  const yours = principal.user.siteAdmin
    ? "admin"
    : await orgRoleOf(context, record, principal);
  if (yours === null) {
    throw new HttpError("not_found", "organisation not found");
  }
  // Its admins see who has two-factor sign-in on, to bring the others in
  // before (or after) requiring it.
  // Read a few at a time: an organisation may have hundreds of members.
  let twoFactor: boolean[] | null = null;
  if (yours === "admin") {
    const logins = Object.keys(members);
    twoFactor = [];
    for (let at = 0; at < logins.length; at += MEMBER_READS) {
      twoFactor.push(
        ...(await Promise.all(
          logins.slice(at, at + MEMBER_READS).map(async (login) => {
            const user = await context.catalog.getUser(login);
            return (
              user !== null &&
              twoFactorOn(await context.catalog.getPasskeys(login), user)
            );
          }),
        )),
      );
    }
  }
  return json({
    members: Object.entries(members).map(([login, role], index) => ({
      login,
      role,
      ...(twoFactor === null ? {} : { twoFactor: twoFactor[index] === true }),
    })),
  });
};

// The catalog keeps at least one admin in every organisation, so neither
// a demotion nor a removal can leave it unmanageable.
export const setMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const login = await loginParam(context);
  const principal = await requireOrgAdmin(context, org);
  const body = await readJson<{ role?: unknown }>(context.request);
  const role = body.role;
  if (role !== "member" && role !== "admin")
    throw new HttpError("unprocessable", "role must be member or admin");
  if ((await context.catalog.getUser(login)) === null)
    throw new HttpError("not_found", "user not found");
  const before = await context.catalog.setMembership(
    org,
    login,
    role as OrgRole,
  );
  if (before !== role)
    await recordAudit(
      context,
      org,
      principal.user.login,
      before === null ? "member.added" : "member.role_changed",
      login,
      role as string,
    );
  return json({ org, login, role });
};

export const removeMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const principal = await requireOrgAdmin(context, org);
  const login = await loginParam(context);
  const before = await context.catalog.setMembership(org, login, null);
  if (before !== null)
    await recordAudit(
      context,
      org,
      principal.user.login,
      "member.removed",
      login,
      before,
    );
  return noContent();
};

// ---- repositories --------------------------------------------------------

interface CreateRepoBody {
  owner?: unknown;
  name?: unknown;
  description?: unknown;
  visibility?: unknown;
  defaultBranch?: unknown;
}

// Creation order, and what each crash point leaves:
//   1. reserve the name on the owner's list (limit checked here, before
//      anything exists). Crash: a listed name with no metadata, ignored by
//      readers and reused by the next create.
//   2. create the Artifacts repository. Crash: an empty Artifacts
//      repository, which the next create of the same name adopts.
//   3. write the metadata create-only. Only now does the repository exist.
// An Artifacts repository that already holds data is never adopted: it is
// the storage of a repository whose delete did not finish, and handing it
// to a new owner could resurrect content that was meant to be gone.
export const createRepo: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "create repositories");
  const body = await readJson<CreateRepoBody>(context.request);
  const owner = await ownerFor(context, principal, body.owner);
  if (!isValidName(owner) || !isValidName(body.name)) {
    throw new HttpError(
      "unprocessable",
      "owner and name must be letters, digits, '.', '_' or '-' without '--'",
    );
  }
  const name = body.name;
  const description =
    optionalString(body.description, "description", MAX_DESCRIPTION) ?? "";
  const visibility: Visibility =
    body.visibility === undefined ? "private" : (body.visibility as Visibility);
  if (visibility !== "public" && visibility !== "private")
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );
  const defaultBranch =
    body.defaultBranch === undefined ? "main" : body.defaultBranch;
  if (typeof defaultBranch !== "string" || !isValidBranchName(defaultBranch))
    throw new HttpError("unprocessable", "invalid default branch name");
  const repo = await createEmptyRepo(context, principal, {
    owner,
    name,
    description,
    visibility,
    defaultBranch,
  });
  return json(repoView(repo, context.env, "admin"), 201);
};

// Creates an empty repository (storage and record) under an owner the
// principal may create under, watched by them; createRepo, and generating
// from a template, which then pushes its first commit.
export async function createEmptyRepo(
  context: ApiContext,
  principal: Principal,
  fields: {
    readonly owner: string;
    readonly name: string;
    readonly description: string;
    readonly visibility: Visibility;
    readonly defaultBranch: string;
  },
  extra: Partial<Pick<RepoRecord, "generatedFrom">> = {},
): Promise<RepoRecord> {
  const { owner, name, description, visibility, defaultBranch } = fields;
  await authoriseCreate(context, principal, owner, name);
  await context.catalog.reserveRepoName(owner, name);
  const artifactsName = artifactsRepoName(owner, name);
  let artifactsId: string;
  let artifactsRemote: string;
  try {
    const created = await context.env.ARTIFACTS.create(artifactsName, {
      description,
      setDefaultBranch: defaultBranch,
    });
    artifactsId = created.id;
    artifactsRemote = created.remote;
  } catch (error) {
    if (artifactsErrorCode(error) !== "ALREADY_EXISTS") {
      await context.catalog.releaseRepoName(owner, name).catch(() => undefined);
      throw httpErrorForArtifacts(error, context.logger);
    }
    let info: ArtifactsRepoInfo;
    try {
      using leftover = await context.env.ARTIFACTS.get(artifactsName);
      info = await leftover.info();
    } catch (lookupError) {
      throw httpErrorForArtifacts(lookupError, context.logger);
    }
    if (info.lastPushAt !== null || info.source !== null) {
      await context.catalog.releaseRepoName(owner, name).catch(() => undefined);
      context.logger.error("repo.storage_not_empty", {
        owner,
        repo: name,
        artifactsName,
        artifactsId: info.id,
      });
      throw new HttpError(
        "conflict",
        `storage for ${owner}/${name} still holds data from a deleted repository; an operator must remove it first`,
      );
    }
    artifactsId = info.id;
    artifactsRemote = info.remote;
  }
  const now = new Date().toISOString();
  const repo: RepoRecord = {
    owner,
    name,
    generation: crypto.randomUUID(),
    state: "active",
    description,
    visibility,
    defaultBranch,
    artifactsName,
    artifactsId,
    artifactsRemote,
    createdAt: now,
    updatedAt: now,
    lastPushAt: null,
    ...extra,
  };
  await context.catalog.createRepoRecord(repo);
  await watchByCreator(context, repo, principal.user.login);
  context.logger.info("repo.created", {
    owner,
    repo: name,
    visibility,
    by: principal.user.login,
    ...(extra.generatedFrom !== undefined
      ? {
          template: `${extra.generatedFrom.owner}/${extra.generatedFrom.name}`,
        }
      : {}),
  });
  await recordRepoAudit(
    context,
    owner,
    principal.user.login,
    "repo.created",
    name,
    visibility,
  );
  return repo;
}

// Shared by createRepo and importRepo: who may create under an owner, and
// the name checks.
// Whether the principal may put repositories under an owner: their own
// login, or an organisation they administer (site admins anywhere).
// The owner a new repository gets: the one asked for, or the caller. A
// user's name, its own or one it went by, means the name it goes by now.
export async function ownerFor(
  context: ApiContext,
  principal: Principal,
  asked: unknown,
): Promise<unknown> {
  if (asked === undefined) return handleOf(principal.user);
  if (typeof asked !== "string") return asked;
  if (ownsName(principal.user, asked)) return handleOf(principal.user);
  if (!isValidName(asked)) return asked;
  const user = await context.catalog.findUser(asked);
  return user === null ? asked : handleOf(user);
}

async function authoriseOwner(
  context: ApiContext,
  principal: Principal,
  owner: string,
): Promise<void> {
  const ownerRecord = await context.catalog.getOwner(owner);
  if (ownerRecord === null) throw new HttpError("not_found", "owner not found");
  if (!ownsName(principal.user, owner) && !principal.user.siteAdmin) {
    if (ownerRecord.kind !== "org")
      throw new HttpError(
        "forbidden",
        "cannot create repositories for another user",
      );
    if ((await orgRoleOf(context, owner, principal)) !== "admin") {
      throw new HttpError("forbidden", "organisation admin required");
    }
  }
}

export async function authoriseCreate(
  context: ApiContext,
  principal: Principal,
  owner: string,
  name: string,
): Promise<void> {
  await authoriseOwner(context, principal, owner);
  const existing = await context.catalog.getRepo(owner, name);
  if (existing === null) return;
  if (existing.owner === owner && existing.name === name) {
    // Repairs a listing a crash lost.
    if (existing.state === "active")
      await context.catalog.reserveRepoName(owner, name);
    throw new HttpError(
      "conflict",
      `repository ${owner}/${name} already exists`,
    );
  }
  // An earlier name of a moved repository: a new repository may take it,
  // except the name it was created under, which holds its records.
  if (repoHome(existing) === `${owner}/${name}`)
    throw new HttpError(
      "conflict",
      `${owner}/${name} still holds the records of ${existing.owner}/${existing.name}, which was moved from it`,
    );
}

interface ImportRepoBody {
  owner?: unknown;
  name?: unknown;
  description?: unknown;
  visibility?: unknown;
  source?: unknown;
  // Also bring the GitHub repository's issues and pull requests
  // (src/imports/github.ts): { token? }.
  github?: unknown;
}

const MAX_IMPORT_DEPTH = 1_000_000;

// Creates a repository by copying a public HTTPS git remote through
// Artifacts' import. Artifacts fetches only public remotes (a private one
// fails with REMOTE_AUTH_REQUIRED) and may still be copying when the call
// returns, so the record is written as "importing" and answered 202. Reads
// move it to "active" once Artifacts hands out the repository, or to
// "import_failed" if the copy did not complete.
//
// Order and crash points are as for createRepo: the name is reserved, then
// Artifacts starts the import, then the record is written. A crash after
// the import started leaves an Artifacts repository with a source, which
// createRepo and importRepo both refuse to adopt; the operator removes it.
export const importRepo: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "import repositories");
  const body = await readJson<ImportRepoBody>(context.request);
  const owner = await ownerFor(context, principal, body.owner);
  if (!isValidName(owner) || !isValidName(body.name)) {
    throw new HttpError(
      "unprocessable",
      "owner and name must be letters, digits, '.', '_' or '-' without '--'",
    );
  }
  const name = body.name;
  const description =
    optionalString(body.description, "description", MAX_DESCRIPTION) ?? "";
  const visibility: Visibility =
    body.visibility === undefined ? "private" : (body.visibility as Visibility);
  if (visibility !== "public" && visibility !== "private")
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );

  if (typeof body.source !== "object" || body.source === null)
    throw new HttpError("unprocessable", "source is required");
  const source = body.source as Record<string, unknown>;
  let url: URL;
  try {
    url = new URL(typeof source["url"] === "string" ? source["url"] : "");
  } catch {
    throw new HttpError(
      "unprocessable",
      "source.url must be an https:// git remote",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.length > 2048
  ) {
    throw new HttpError(
      "unprocessable",
      "source.url must be an https:// git remote without credentials",
    );
  }
  const branch = source["branch"];
  if (
    branch !== undefined &&
    (typeof branch !== "string" || !isValidBranchName(branch))
  ) {
    throw new HttpError("unprocessable", "source.branch must be a branch name");
  }
  const depth = source["depth"];
  if (
    depth !== undefined &&
    (typeof depth !== "number" ||
      !Number.isInteger(depth) ||
      depth < 1 ||
      depth > MAX_IMPORT_DEPTH)
  ) {
    throw new HttpError(
      "unprocessable",
      `source.depth must be an integer from 1 to ${MAX_IMPORT_DEPTH}`,
    );
  }

  let github:
    { source: string; token: string | undefined; highest: number } | undefined;
  let githubSource: string | undefined;
  let githubToken: string | undefined;
  if (body.github !== undefined) {
    if (typeof body.github !== "object" || body.github === null)
      throw new HttpError(
        "unprocessable",
        "github must be an object: { token? }",
      );
    githubSource = parseGithubSource(url.href) ?? undefined;
    if (githubSource === undefined || branch !== undefined)
      throw new HttpError(
        "unprocessable",
        "issues and pull requests come only with a whole github.com repository (no source.branch)",
      );
    githubToken = parseGithubToken(
      (body.github as Record<string, unknown>)["token"],
    );
  }

  await authoriseCreate(context, principal, owner, name);
  // GitHub is asked only for someone who may create the repository, and
  // before anything is made: a token it refuses stops the import here.
  if (githubSource !== undefined)
    github = {
      source: githubSource,
      token: githubToken,
      highest: await probeSource(githubSource, githubToken),
    };
  await context.catalog.reserveRepoName(owner, name);
  const artifactsName = artifactsRepoName(owner, name);
  const startedAt = new Date().toISOString();
  let created: ArtifactsCreateRepoResult;
  try {
    created = await context.env.ARTIFACTS.import({
      source: {
        url: url.href,
        ...(branch !== undefined ? { branch } : {}),
        ...(depth !== undefined ? { depth } : {}),
      },
      target: { name: artifactsName, opts: { description } },
    });
  } catch (error) {
    const code = artifactsErrorCode(error);
    // As for a fork: existing storage may be a concurrent create's.
    if (code !== "ALREADY_EXISTS")
      await context.catalog.releaseRepoName(owner, name).catch(() => undefined);
    // Problems with the source are the caller's to fix, not ore's.
    if (code === "REMOTE_AUTH_REQUIRED")
      throw new HttpError(
        "unprocessable",
        "the source is private or does not exist; only public https remotes can be imported",
      );
    if (code === "INVALID_URL")
      throw new HttpError(
        "unprocessable",
        "the source is not a git repository",
      );
    if (code === "UPSTREAM_UNAVAILABLE")
      throw new HttpError("unprocessable", "the source could not be reached");
    if (code === "MEMORY_LIMIT")
      throw new HttpError(
        "unprocessable",
        "the source is too large to import (see the repository limits)",
      );
    if (code === "ALREADY_EXISTS") {
      context.logger.error("repo.storage_not_empty", {
        owner,
        repo: name,
        artifactsName,
      });
      throw new HttpError(
        "conflict",
        `storage for ${owner}/${name} already exists; an operator must remove it first`,
      );
    }
    throw httpErrorForArtifacts(error, context.logger);
  }
  const repo: RepoRecord = {
    owner,
    name,
    generation: crypto.randomUUID(),
    state: "importing",
    description,
    visibility,
    defaultBranch: branch ?? created.defaultBranch,
    artifactsName,
    artifactsId: created.id,
    artifactsRemote: created.remote,
    createdAt: startedAt,
    updatedAt: startedAt,
    lastPushAt: null,
    importSource: {
      url: url.href,
      branch: branch ?? null,
      depth: depth ?? null,
      startedAt,
    },
  };
  await context.catalog.createRepoRecord(repo);
  await watchByCreator(context, repo, principal.user.login);
  context.logger.info("repo.import_started", {
    owner,
    repo: name,
    visibility,
    by: principal.user.login,
    sourceHost: url.host,
  });
  await recordRepoAudit(
    context,
    owner,
    principal.user.login,
    "repo.imported",
    name,
    url.host,
  );
  // The issues and pull requests follow once the git import is done. A
  // refusal here (too many imports running) leaves the repository: the
  // answer says why, and the import can be started again from its page.
  let githubImport:
    | { readonly import: ReturnType<typeof githubImportView> }
    | { readonly error: string }
    | undefined;
  if (github !== undefined) {
    try {
      githubImport = {
        import: githubImportView(
          await beginGithubImport(
            context,
            repo,
            principal.user.login,
            github.source,
            github.token,
            github.highest,
          ),
        ),
      };
    } catch (error) {
      if (!isHttpError(error)) throw error;
      githubImport = { error: error.message };
    }
  }
  // The import may already be complete; say so when it is.
  const current = await reconcileImport(
    context.env,
    context.catalog,
    repo,
    context.logger,
  );
  if (current.state === "import_failed") {
    // The storage was gone before the first check; the record stays so the
    // failure is visible, and a DELETE frees the name.
    throw new HttpError(
      "upstream_error",
      `import failed: ${current.importSource?.failure ?? "unknown"}`,
    );
  }
  return json(
    {
      ...repoView(current, context.env, "admin"),
      ...(githubImport !== undefined ? { githubImport } : {}),
    },
    current.state === "importing" ? 202 : 201,
  );
};

interface ForkRepoBody {
  owner?: unknown;
  name?: unknown;
  description?: unknown;
  visibility?: unknown;
  defaultBranchOnly?: unknown;
}

// Copies a repository the caller can read into a new one under an owner
// they may create for, through Artifacts' fork. Like an import, the copy
// may still be running when the call returns: the record is written as
// "importing", with the source as its import source and `forkedFrom`
// naming it, and reads move it on (src/catalog/imports.ts).
//
// A fork keeps the source's visibility unless asked for another, and a
// private source never gives a public fork: that would publish code its
// owner kept private. Order and crash points are as for importRepo.
export const forkRepo: ApiHandler = async (context) => {
  // Forking an archived repository is allowed: it changes only the copy.
  const source = await loadRepo(context, "read", false, true);
  if (source.repo.state !== "active")
    throw new HttpError("conflict", "only an active repository can be forked");
  const principal = await requirePrincipal(context);
  requireAdminScope(principal, "fork repositories");
  const body = await readJson<ForkRepoBody>(context.request);
  const owner = await ownerFor(context, principal, body.owner);
  const name = body.name === undefined ? source.repo.name : body.name;
  if (!isValidName(owner) || !isValidName(name)) {
    throw new HttpError(
      "unprocessable",
      "owner and name must be letters, digits, '.', '_' or '-' without '--'",
    );
  }
  const description =
    optionalString(body.description, "description", MAX_DESCRIPTION) ??
    source.repo.description;
  const visibility: Visibility =
    body.visibility === undefined
      ? source.repo.visibility
      : (body.visibility as Visibility);
  if (visibility !== "public" && visibility !== "private")
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );
  if (visibility === "public" && source.repo.visibility !== "public")
    throw new HttpError(
      "unprocessable",
      "a fork of a private repository must be private",
    );
  if (
    body.defaultBranchOnly !== undefined &&
    typeof body.defaultBranchOnly !== "boolean"
  )
    throw new HttpError("unprocessable", "defaultBranchOnly must be a boolean");
  const defaultBranchOnly = body.defaultBranchOnly ?? false;

  await authoriseCreate(context, principal, owner, name);
  await context.catalog.reserveRepoName(owner, name);
  const artifactsName = artifactsRepoName(owner, name);
  const startedAt = new Date().toISOString();
  let created: ArtifactsCreateRepoResult;
  try {
    using handle = await context.env.ARTIFACTS.get(source.repo.artifactsName);
    // A snapshot ore is taking holds the source briefly (src/backup/git.ts).
    created = await forkWhenFree(handle, artifactsName, {
      description,
      defaultBranchOnly,
    });
  } catch (error) {
    const code = artifactsErrorCode(error);
    // Storage that exists may be a concurrent create's of the same name,
    // whose record is not written yet: its listed name stays (a name with
    // no record is ignored by readers and reused by the next create).
    if (code !== "ALREADY_EXISTS")
      await context.catalog.releaseRepoName(owner, name).catch(() => undefined);
    // Artifacts runs one fork of a repository at a time.
    if (code === "FORK_IN_PROGRESS")
      throw new HttpError(
        "conflict",
        "the source is already being forked; try again shortly",
      );
    if (code === "ALREADY_EXISTS") {
      context.logger.error("repo.storage_not_empty", {
        owner,
        repo: name,
        artifactsName,
      });
      throw new HttpError(
        "conflict",
        `storage for ${owner}/${name} already exists; an operator must remove it first`,
      );
    }
    throw httpErrorForArtifacts(error, context.logger);
  }
  const repo: RepoRecord = {
    owner,
    name,
    generation: crypto.randomUUID(),
    state: "importing",
    description,
    visibility,
    defaultBranch: source.repo.defaultBranch,
    artifactsName,
    artifactsId: created.id,
    artifactsRemote: created.remote,
    createdAt: startedAt,
    updatedAt: startedAt,
    lastPushAt: null,
    importSource: {
      url: `${context.env.PUBLIC_URL}/${source.repo.owner}/${source.repo.name}.git`,
      branch: defaultBranchOnly ? source.repo.defaultBranch : null,
      depth: null,
      startedAt,
    },
    forkedFrom: {
      owner: source.repo.owner,
      name: source.repo.name,
      ...(source.repo.visibility !== "public" ? { private: true } : {}),
    },
  };
  await context.catalog.createRepoRecord(repo);
  await watchByCreator(context, repo, principal.user.login);
  // Listed under its source; the fork stands even if that write fails.
  try {
    await context.catalog.addFork(source.repo, repo, repo.createdAt);
  } catch (error) {
    context.logger.error("repo.fork_list_failed", {
      source: `${source.repo.owner}/${source.repo.name}`,
      fork: `${owner}/${name}`,
      message: errorMessage(error),
    });
  }
  context.logger.info("repo.fork_started", {
    owner,
    repo: name,
    source: `${source.repo.owner}/${source.repo.name}`,
    visibility,
    by: principal.user.login,
  });
  await recordRepoAudit(
    context,
    owner,
    principal.user.login,
    "repo.forked",
    name,
    `${source.repo.owner}/${source.repo.name}`,
  );
  const current = await reconcileImport(
    context.env,
    context.catalog,
    repo,
    context.logger,
  );
  if (current.state === "import_failed") {
    throw new HttpError(
      "upstream_error",
      `fork failed: ${current.importSource?.failure ?? "unknown"}`,
    );
  }
  return json(
    repoView(
      current,
      context.env,
      "admin",
      `${source.repo.owner}/${source.repo.name}`,
    ),
    current.state === "importing" ? 202 : 201,
  );
};

export const getRepo: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json(
    repoView(
      access.repo,
      context.env,
      access.role,
      ...(await sources(context, access)),
    ),
  );
};

// What a repository view names as its fork source and its template.
async function sources(
  context: ApiContext,
  access: RepoAccess,
): Promise<[string | null, string | null]> {
  return [
    await readableSource(context, access, access.repo.forkedFrom),
    await readableSource(context, access, access.repo.generatedFrom),
  ];
}

// A fork's source (or a generated repository's template) as
// "owner/name", when the caller can read it as it stands now (it may
// since be private, deleted, or another repository under that name: then
// it names nothing).
async function readableSource(
  context: ApiContext,
  access: RepoAccess,
  from: { readonly owner: string; readonly name: string } | undefined,
): Promise<string | null> {
  if (from === undefined) return null;
  const source = await context.catalog.getRepo(from.owner, from.name);
  if (source === null || source.state !== "active") return null;
  const role = effectiveRole(
    access.principal,
    await context.catalog.resolveRole(source, access.principal?.user ?? null),
    source,
  );
  return roleAtLeast(role, "read") ? `${from.owner}/${from.name}` : null;
}

interface UpdateRepoBody {
  description?: unknown;
  visibility?: unknown;
  defaultBranch?: unknown;
  topics?: unknown;
  template?: unknown;
}

// Topics as given: lower-cased, each once, in order.
function parseTopics(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((t) => typeof t !== "string"))
    throw new HttpError("unprocessable", "topics must be an array of strings");
  const topics = [
    ...new Set((value as string[]).map((t) => t.trim().toLowerCase())),
  ].filter((t) => t !== "");
  if (topics.length > MAX_TOPICS)
    throw new HttpError(
      "unprocessable",
      `a repository has at most ${MAX_TOPICS} topics`,
    );
  const bad = topics.find((t) => !TOPIC_PATTERN.test(t));
  if (bad !== undefined)
    throw new HttpError(
      "unprocessable",
      `invalid topic ${JSON.stringify(bad.slice(0, 40))}: use lower-case letters, digits and hyphens, at most 35`,
    );
  return topics;
}

// Archives or unarchives a repository (admins). Archiving changes nothing
// but the flag: the repository stays readable, cloneable and forkable,
// and every write is refused until it is unarchived.
async function setArchived(
  context: ApiContext,
  archived: boolean,
): Promise<Response> {
  const access = await loadRepo(context, "admin", false, true);
  const login = (access.principal as Principal).user.login;
  if (access.repo.state !== "active")
    throw new HttpError("conflict", "the repository is not ready");
  // Whether this request changed it, as the write saw it.
  let changed = false;
  const updated = await context.catalog.updateRepo(access.repo, (current) => {
    if (
      current.state !== "active" ||
      current.generation !== access.repo.generation
    )
      throw new HttpError("not_found", "repository not found");
    changed = (current.archived !== undefined) !== archived;
    if (archived)
      return current.archived !== undefined
        ? current
        : { ...current, archived: { at: new Date().toISOString(), by: login } };
    const { archived: _, ...rest } = current;
    return rest;
  });
  context.logger.info(archived ? "repo.archived" : "repo.unarchived", {
    owner: updated.owner,
    repo: updated.name,
    by: login,
  });
  if (changed)
    await recordRepoAudit(
      context,
      updated.owner,
      login,
      archived ? "repo.archived" : "repo.unarchived",
      updated.name,
    );
  return json(
    repoView(
      updated,
      context.env,
      access.role,
      ...(await sources(context, access)),
    ),
  );
}

// PUT /api/repos/:owner/:name/archive
export const archiveRepo: ApiHandler = (context) => setArchived(context, true);

// DELETE /api/repos/:owner/:name/archive
export const unarchiveRepo: ApiHandler = (context) =>
  setArchived(context, false);

export const updateRepo: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const body = await readJson<UpdateRepoBody>(context.request);
  const description = optionalString(
    body.description,
    "description",
    MAX_DESCRIPTION,
  );
  if (
    body.visibility !== undefined &&
    body.visibility !== "public" &&
    body.visibility !== "private"
  ) {
    throw new HttpError(
      "unprocessable",
      "visibility must be public or private",
    );
  }
  if (
    body.defaultBranch !== undefined &&
    (typeof body.defaultBranch !== "string" ||
      !isValidBranchName(body.defaultBranch))
  ) {
    throw new HttpError("unprocessable", "invalid default branch name");
  }
  const topics = parseTopics(body.topics);
  if (body.template !== undefined && typeof body.template !== "boolean")
    throw new HttpError("unprocessable", "template must be a boolean");
  // Whether this request changed its visibility, as the write saw it.
  let madeVisible: Visibility | null = null;
  const updated = await context.catalog.updateRepo(access.repo, (current) => {
    madeVisible = null;
    if (
      current.state === "deleting" ||
      current.generation !== access.repo.generation
    )
      throw new HttpError("not_found", "repository not found");
    // A fork of a private repository holds its code: publishing it
    // would publish what the source's owner kept private.
    if (body.visibility === "public" && current.forkedFrom?.private === true)
      throw new HttpError(
        "unprocessable",
        "a fork of a private repository must be private",
      );
    // Likewise a repository generated from a private template.
    if (body.visibility === "public" && current.generatedFrom?.private === true)
      throw new HttpError(
        "unprocessable",
        "a repository generated from a private template must be private",
      );
    if (body.visibility !== undefined && body.visibility !== current.visibility)
      madeVisible = body.visibility as Visibility;
    const next: RepoRecord = {
      ...current,
      ...(description !== undefined ? { description } : {}),
      ...(body.visibility !== undefined
        ? { visibility: body.visibility as Visibility }
        : {}),
      ...(body.defaultBranch !== undefined
        ? { defaultBranch: body.defaultBranch as string }
        : {}),
      ...(topics !== undefined ? { topics } : {}),
    };
    if (body.template === true) return { ...next, template: true as const };
    if (body.template === false) {
      const { template: _template, ...rest } = next;
      return rest;
    }
    return next;
  });
  if (access.principal !== null && madeVisible !== null)
    await recordRepoAudit(
      context,
      updated.owner,
      access.principal.user.login,
      "repo.visibility_changed",
      updated.name,
      madeVisible,
    );
  return json(
    repoView(
      updated,
      context.env,
      access.role,
      ...(await sources(context, access)),
    ),
  );
};

// POST /api/repos/:owner/:name/rename: `{ name }`, and
// POST /api/repos/:owner/:name/transfer: `{ owner, name? }`, the new
// owner being the caller or an organisation they administer. Admins of
// the repository rename it; only its owner (the user, an admin of the
// owning organisation, or a site admin) transfers it. Both need an
// admin-scoped token. Everything moves with
// it (issues, pull requests, collaborators, rules, CI, hooks, releases);
// clones, links and API calls by an earlier name keep working until
// another repository takes that name.
export const renameRepo: ApiHandler = (context) => moveRepo(context, false);
export const transferRepo: ApiHandler = (context) => moveRepo(context, true);

async function moveRepo(
  context: ApiContext,
  transfer: boolean,
): Promise<Response> {
  const { principal, repo, role } = await loadRepo(context, "admin");
  if (principal === null) throw unauthorized();
  requireAdminScope(
    principal,
    transfer ? "transfer repositories" : "rename repositories",
  );
  const body = await readJson<{ owner?: unknown; name?: unknown }>(
    context.request,
  );
  const owner = transfer ? body.owner : repo.owner;
  const name =
    transfer && body.name === undefined ? repo.name : (body.name ?? "");
  if (
    typeof owner !== "string" ||
    typeof name !== "string" ||
    !isValidName(owner) ||
    !isValidName(name)
  )
    throw new HttpError(
      "unprocessable",
      transfer
        ? "owner must be a user or organisation, and name a valid repository name"
        : "name must be letters, digits, '.', '_' or '-' without '--'",
    );
  if (owner === repo.owner && name === repo.name)
    throw new HttpError(
      "unprocessable",
      `the repository is already ${owner}/${name}`,
    );
  if (owner !== repo.owner) {
    // Giving a repository away is its owner's call: the user, an admin of
    // the owning organisation, or a site admin, not a collaborator with
    // admin, who could otherwise take it into their own account.
    try {
      await authoriseOwner(context, principal, repo.owner);
    } catch (error) {
      if (!isHttpError(error) || error.status !== 403) throw error;
      throw new HttpError(
        "forbidden",
        "only the repository's owner can transfer it",
      );
    }
    await authoriseOwner(context, principal, owner);
  }
  const moved = await context.catalog.moveRepo(repo, owner, name);
  context.logger.info(transfer ? "repo.transferred" : "repo.renamed", {
    from: `${repo.owner}/${repo.name}`,
    to: `${owner}/${name}`,
    home: repoHome(moved),
  });
  const actor = principal.user.login;
  if (owner === repo.owner)
    await recordRepoAudit(
      context,
      owner,
      actor,
      "repo.renamed",
      name,
      repo.name,
    );
  else
    await Promise.all([
      recordRepoAudit(
        context,
        repo.owner,
        actor,
        "repo.transferred_out",
        repo.name,
        `${owner}/${name}`,
      ),
      recordRepoAudit(
        context,
        owner,
        actor,
        "repo.transferred_in",
        name,
        `${repo.owner}/${repo.name}`,
      ),
    ]);
  return json(repoView(moved, context.env, role));
}

// Deletion order, and what each crash point leaves:
//   1. mark the metadata "deleting". From here the repository is invisible
//      and its name cannot be taken. Crash: a tombstone; repeating the
//      DELETE resumes.
//   2. delete the Artifacts repository (already gone is fine). Failure:
//      the client gets the error and the tombstone stays for a retry.
//   3. remove the catalog records and free the name.
export const deleteRepo: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin", true, true);
  const { repo } = access;
  // A snapshot of its last state first (src/backup/git.ts), named in the
  // tombstone, so a retried delete waits for the same one. A site
  // administrator (or the operator) may delete without one, with
  // ?snapshot=skip, when it keeps failing.
  const skip = context.url.searchParams.get("snapshot") === "skip";
  if (
    skip &&
    !(
      (context.principal === undefined &&
        isAdminRequest(context.request, context.env.ADMIN_TOKEN)) ||
      access.principal?.user.siteAdmin === true
    )
  )
    throw new HttpError(
      "forbidden",
      "only site administrators may delete without a snapshot",
    );
  const snapshot =
    repo.deletingSnapshot ?? (await deletedSnapshotName(repo, new Date()));
  if (repo.state !== "deleting" || repo.deletingSnapshot === undefined) {
    await context.catalog.updateRepo(repo, (current) => {
      if (current.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      return { ...current, state: "deleting", deletingSnapshot: snapshot };
    });
  }
  await snapshotBeforeDelete(
    context.env.ARTIFACTS,
    repo,
    context.logger,
    snapshot,
    { skip },
  );
  const object = context.env.REPO_OBJECT.getByName(repo.artifactsName);
  await object.clearTokens();
  // A repository re-created under the name gets the same object; it must
  // not read this one's events.
  await object.clearFeed();
  await object.clearSecretScanning();
  try {
    await context.env.ARTIFACTS.delete(repo.artifactsName);
  } catch (error) {
    if (artifactsErrorCode(error) !== "NOT_FOUND") {
      context.logger.error("repo.artifacts_delete_failed", {
        owner: repo.owner,
        repo: repo.name,
        artifactsName: repo.artifactsName,
        message: errorMessage(error),
      });
      throw httpErrorForArtifacts(error, context.logger);
    }
  }
  await context.catalog.removeRepo(repo);
  // Off the list of scheduled repositories (src/ci/schedule.ts); a
  // failure leaves an entry the next firing drops.
  await context.catalog.indexCiSchedule(repo, null).catch((error: unknown) =>
    context.logger.warn("ci.schedule_index_failed", {
      message: errorMessage(error),
    }),
  );
  // LFS objects go after the response; any left over are unreachable,
  // since their keys carry this generation.
  context.ctx.waitUntil(
    purgeLfs(context.env.LFS, repo).then(
      (removed) => context.logger.info("lfs.purged", { removed }),
      (error: unknown) =>
        context.logger.warn("lfs.purge_failed", {
          message: errorMessage(error),
        }),
    ),
  );
  context.logger.info("repo.deleted", {
    owner: repo.owner,
    repo: repo.name,
    by: access.principal?.user.login,
  });
  if (access.principal !== null)
    await recordRepoAudit(
      context,
      repo.owner,
      access.principal.user.login,
      "repo.deleted",
      repo.name,
    );
  return noContent();
};

export const listOwnerRepos: ApiHandler = async (context) => {
  const principal = await callerOf(context);
  const asked = param(context, "owner");
  // A user's repositories, also when asked by a name it went by before:
  // those under every name it goes or went by (a rename moves them to the
  // newest; one it could not move stays where it was).
  const user = await context.catalog.findUser(asked);
  const owners = user === null ? [asked] : namesOf(user);
  const listed = (
    await Promise.all(
      owners.map(async (owner) =>
        (await context.catalog.listRepos(owner)).map((name) => ({
          owner,
          name,
        })),
      ),
    )
  ).flat();
  // An owner with no repositories may still exist; one that is neither a
  // user nor an organisation is a 404, like a missing repository.
  if (
    listed.length === 0 &&
    user === null &&
    (await context.catalog.getOrg(asked)) === null
  )
    throw new HttpError("not_found", `no user or organisation ${asked}`);
  const views = await mapLimited(listed, 6, async ({ owner, name }) => {
    const repo = await context.catalog.getRepo(owner, name);
    // A name a move left on the list (it crashed before taking it off)
    // answers for the repository under its new name, listed there.
    if (
      repo === null ||
      repo.state === "deleting" ||
      repo.owner !== owner ||
      repo.name !== name
    )
      return null;
    // Importing and failed imports are listed for their admins only, so an
    // owner can find a stuck or failed import without knowing its name.
    if (repo.state !== "active") {
      const asActive: RepoRecord = { ...repo, state: "active" };
      const adminRole = effectiveRole(
        principal,
        await context.catalog.resolveRole(asActive, principal?.user ?? null),
        asActive,
      );
      return roleAtLeast(adminRole, "admin")
        ? repoView(repo, context.env, adminRole)
        : null;
    }
    const role = effectiveRole(
      principal,
      await context.catalog.resolveRole(repo, principal?.user ?? null),
      repo,
    );
    return roleAtLeast(role, "read") ? repoView(repo, context.env, role) : null;
  });
  return json({ repos: views.filter((view) => view !== null) });
};

// ---- permissions --------------------------------------------------------

export const getBranchRules: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json(await context.catalog.getBranchRules(access.repo));
};

function parseRole(
  value: unknown,
  field: string,
): "write" | "admin" | undefined {
  if (value === undefined) return undefined;
  if (value !== "write" && value !== "admin")
    throw new HttpError("unprocessable", `${field} must be write or admin`);
  return value;
}

function parseFlag(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean")
    throw new HttpError("unprocessable", `${field} must be a boolean`);
  return value;
}

// A check id: "ore/ci" or "<login>/<name>".
const CHECK_ID = /^[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_REQUIRED_CHECKS = 20;
const MAX_REQUIRED_APPROVALS = 10;

function parseChecks(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_REQUIRED_CHECKS ||
    !value.every((entry) => typeof entry === "string" && CHECK_ID.test(entry))
  )
    throw new HttpError(
      "unprocessable",
      `requiredChecks must be at most ${MAX_REQUIRED_CHECKS} ids of the form owner/name`,
    );
  return [...new Set(value as string[])];
}

function parseQueueBatch(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_QUEUE_BATCH
  )
    throw new HttpError(
      "unprocessable",
      `mergeQueueBatch must be an integer from 1 to ${MAX_QUEUE_BATCH}`,
    );
  return value;
}

function parseQueueRole(value: unknown): "write" | undefined {
  if (value === undefined) return undefined;
  if (value !== "write")
    throw new HttpError("unprocessable", 'queueRole must be "write"');
  return value;
}

function parseApprovals(
  value: unknown,
): { humans?: number; agents?: number } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null)
    throw new HttpError(
      "unprocessable",
      "requiredApprovals must be { humans?, agents? }",
    );
  const out: { humans?: number; agents?: number } = {};
  for (const field of ["humans", "agents"] as const) {
    const count = (value as Record<string, unknown>)[field];
    if (count === undefined) continue;
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > MAX_REQUIRED_APPROVALS
    )
      throw new HttpError(
        "unprocessable",
        `requiredApprovals.${field} must be an integer from 0 to ${MAX_REQUIRED_APPROVALS}`,
      );
    out[field] = count;
  }
  return out;
}

function parsePattern(value: unknown, what: string): string {
  if (typeof value !== "string" || !isValidBranchPattern(value)) {
    throw new HttpError(
      "unprocessable",
      `pattern must be a ${what} name, a prefix ending in /*, or *`,
    );
  }
  return value;
}

function parseRuleList(
  value: unknown,
  field: string,
): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50)
    throw new HttpError(
      "unprocessable",
      `${field} must be an array of at most 50 entries`,
    );
  return value.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null)
      throw new HttpError(
        "unprocessable",
        `each entry of ${field} must be an object`,
      );
    return entry as Record<string, unknown>;
  });
}

export const setBranchRules: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const body = await readJson<{
    rules?: unknown;
    tagRules?: unknown;
    shown?: unknown;
  }>(context.request);
  if (body.shown !== undefined && typeof body.shown !== "string")
    throw new HttpError("unprocessable", "shown must be a string");
  if (body.rules === undefined)
    throw new HttpError(
      "unprocessable",
      "rules must be an array of at most 50 entries",
    );
  const rules: BranchRule[] = parseRuleList(body.rules, "rules").map((rule) => {
    const out: {
      pattern: string;
      requiredRole?: "write" | "admin";
      allowDelete?: boolean;
      allowForcePush?: boolean;
      requireCiPass?: boolean;
      requiredChecks?: string[];
      requiredApprovals?: { humans?: number; agents?: number };
      requireResolvedThreads?: boolean;
      dismissStaleApprovals?: boolean;
      requireCodeOwnerReview?: boolean;
      requireUpToDate?: boolean;
      mergeQueue?: boolean;
      mergeQueueBatch?: number;
      queueRole?: "write";
    } = {
      pattern: parsePattern(rule["pattern"], "branch"),
    };
    const requiredRole = parseRole(rule["requiredRole"], "requiredRole");
    if (requiredRole !== undefined) out.requiredRole = requiredRole;
    const allowDelete = parseFlag(rule["allowDelete"], "allowDelete");
    if (allowDelete !== undefined) out.allowDelete = allowDelete;
    const allowForcePush = parseFlag(rule["allowForcePush"], "allowForcePush");
    if (allowForcePush !== undefined) out.allowForcePush = allowForcePush;
    const requireCiPass = parseFlag(rule["requireCiPass"], "requireCiPass");
    if (requireCiPass !== undefined) out.requireCiPass = requireCiPass;
    const requiredChecks = parseChecks(rule["requiredChecks"]);
    if (requiredChecks !== undefined) out.requiredChecks = requiredChecks;
    const requiredApprovals = parseApprovals(rule["requiredApprovals"]);
    if (requiredApprovals !== undefined)
      out.requiredApprovals = requiredApprovals;
    const resolved = parseFlag(
      rule["requireResolvedThreads"],
      "requireResolvedThreads",
    );
    if (resolved !== undefined) out.requireResolvedThreads = resolved;
    const dismiss = parseFlag(
      rule["dismissStaleApprovals"],
      "dismissStaleApprovals",
    );
    if (dismiss !== undefined) out.dismissStaleApprovals = dismiss;
    const owners = parseFlag(
      rule["requireCodeOwnerReview"],
      "requireCodeOwnerReview",
    );
    if (owners !== undefined) out.requireCodeOwnerReview = owners;
    const upToDate = parseFlag(rule["requireUpToDate"], "requireUpToDate");
    if (upToDate !== undefined) out.requireUpToDate = upToDate;
    const queue = parseFlag(rule["mergeQueue"], "mergeQueue");
    if (queue !== undefined) out.mergeQueue = queue;
    const batch = parseQueueBatch(rule["mergeQueueBatch"]);
    // 1 is the queue without batches: the default, not stored.
    if (batch !== undefined && batch > 1) out.mergeQueueBatch = batch;
    const queueRole = parseQueueRole(rule["queueRole"]);
    if (queueRole !== undefined) {
      // Writers merging into a branch through the queue: never without a
      // person's review of exactly what lands.
      if (out.mergeQueue !== true)
        throw new HttpError(
          "unprocessable",
          `queueRole needs mergeQueue on "${out.pattern}"`,
        );
      if ((out.requiredApprovals?.humans ?? 0) < 1)
        throw new HttpError(
          "unprocessable",
          `queueRole needs requiredApprovals.humans of at least 1 on "${out.pattern}", so a person approves what writers queue`,
        );
      if (out.dismissStaleApprovals === false)
        throw new HttpError(
          "unprocessable",
          `queueRole needs stale approvals dismissed on "${out.pattern}", so an approval covers the commits that land`,
        );
      out.queueRole = queueRole;
    }
    return out;
  });
  const tagRules: TagRule[] = parseRuleList(body.tagRules, "tagRules").map(
    (rule) => {
      const out: {
        pattern: string;
        requiredRole?: "write" | "admin";
        allowUpdate?: boolean;
        allowDelete?: boolean;
      } = {
        pattern: parsePattern(rule["pattern"], "tag"),
      };
      const requiredRole = parseRole(rule["requiredRole"], "requiredRole");
      if (requiredRole !== undefined) out.requiredRole = requiredRole;
      const allowUpdate = parseFlag(rule["allowUpdate"], "allowUpdate");
      if (allowUpdate !== undefined) out.allowUpdate = allowUpdate;
      const allowDelete = parseFlag(rule["allowDelete"], "allowDelete");
      if (allowDelete !== undefined) out.allowDelete = allowDelete;
      return out;
    },
  );
  // Without ore-ci nothing ever reports ore/ci: a rule requiring it would
  // hold every merge into its branches, so none is set (one kept from
  // when ore-ci was there still holds them: src/api/blockers.ts).
  const needsCi = rules.find(
    (rule) =>
      rule.requireCiPass === true ||
      rule.requiredChecks?.includes(ORE_CI) === true,
  );
  if (needsCi !== undefined && !ciEnabled(context.env))
    throw ciDisabledError(
      `CI is not set up on this install, so the rule for "${needsCi.pattern}" cannot require ${ORE_CI}`,
    );
  // One rule per pattern, so a rule can be named by its pattern.
  for (const [field, list] of [
    ["rules", rules],
    ["tagRules", tagRules],
  ] as const) {
    const seen = new Set<string>();
    for (const { pattern } of list) {
      if (seen.has(pattern))
        throw new HttpError(
          "unprocessable",
          `${field} has more than one entry for "${pattern}"`,
        );
      seen.add(pattern);
    }
  }
  const value: BranchRules =
    tagRules.length > 0 ? { rules, tagRules } : { rules };
  const shown = body.shown;
  const before = await context.catalog.getBranchRules(access.repo);
  // Before the rules take effect, and again after for a push that raced
  // them (once they hold, only admins push there).
  await holdInheritedRefs(context, access.repo, before, value);
  await context.catalog.setBranchRules(
    access.repo,
    value,
    shown === undefined
      ? undefined
      : (current) => rulesDigest(current) === shown,
  );
  await holdInheritedRefs(context, access.repo, before, value);
  return json(value);
};

// Rules that newly restrict existing branches or tags to admins make
// their runs receive secrets (secretsAllowedFor), but the commits already
// there may be any writer's: each is held back from secrets (SecretHold)
// until an admin puts another commit there. Not one whose last recorded
// push was by someone who is an admin now: they vouched for it.
async function holdInheritedRefs(
  context: ApiContext,
  repo: RepoRecord,
  before: BranchRules,
  after: BranchRules,
): Promise<void> {
  const adminPatterns = (rules: BranchRules) =>
    new Set(
      [
        ...rules.rules.map((rule) => [rule, "heads"] as const),
        ...(rules.tagRules ?? []).map((rule) => [rule, "tags"] as const),
      ]
        .filter(([rule]) => rule.requiredRole === "admin")
        .map(([rule, kind]) => `${kind}:${rule.pattern}`),
    );
  const had = adminPatterns(before);
  if ([...adminPatterns(after)].every((pattern) => had.has(pattern))) return;
  const token = await upstreamToken(repo, "read", context);
  const refs = await listRefs(
    repo,
    token,
    ["refs/heads/", "refs/tags/"],
    context,
  );
  const covered = refs.filter(
    (ref) =>
      secretsAllowedFor(after, ref.name) &&
      !secretsAllowedFor(before, ref.name),
  );
  if (covered.length === 0) return;
  const pushes = await context.catalog.listPushes(repo);
  const admins = new Map<string, boolean>();
  const isAdmin = async (login: string): Promise<boolean> => {
    const known = admins.get(login);
    if (known !== undefined) return known;
    const user = await context.catalog.getUser(login);
    const admin =
      user !== null &&
      user.suspended === undefined &&
      roleAtLeast(await context.catalog.resolveRole(repo, user), "admin");
    admins.set(login, admin);
    return admin;
  };
  const holds: SecretHold[] = [];
  for (const ref of covered) {
    const last = pushes.find((push) => push.ref === ref.name);
    if (
      last !== undefined &&
      last.after === ref.oid &&
      (await isAdmin(last.by))
    )
      continue;
    holds.push({ ref: ref.name, sha: ref.peeled ?? ref.oid });
  }
  await context.catalog.addSecretHolds(repo, holds);
}

export const listCollaborators: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const collaborators = await context.catalog.getCollaborators(access.repo);
  return json({
    collaborators: Object.entries(collaborators).map(([login, role]) => ({
      login,
      role,
    })),
  });
};

export const setCollaborator: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const login = await loginParam(context);
  const body = await readJson<{ role?: unknown }>(context.request);
  if (body.role !== "read" && body.role !== "write" && body.role !== "admin")
    throw new HttpError("unprocessable", "role must be read, write or admin");
  if ((await context.catalog.getUser(login)) === null)
    throw new HttpError("not_found", "user not found");
  const role: CollaboratorRole = body.role;
  const changed = await context.catalog.setCollaborator(
    access.repo,
    login,
    role,
  );
  if (changed && access.principal !== null)
    await recordRepoAudit(
      context,
      access.repo.owner,
      access.principal.user.login,
      "repo.collaborator_set",
      access.repo.name,
      `${login}: ${role}`,
    );
  return json({ login, role });
};

export const removeCollaborator: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const login = await loginParam(context);
  const changed = await context.catalog.setCollaborator(
    access.repo,
    login,
    null,
  );
  if (changed && access.principal !== null)
    await recordRepoAudit(
      context,
      access.repo.owner,
      access.principal.user.login,
      "repo.collaborator_removed",
      access.repo.name,
      login,
    );
  return noContent();
};

// ---- read-only views -----------------------------------------------------

export const listPushes: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json({ pushes: await context.catalog.listPushes(access.repo) });
};

export const listCommits: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") ?? access.repo.defaultBranch;
  const limit = Number.parseInt(
    context.url.searchParams.get("limit") ?? "50",
    10,
  );
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new HttpError("unprocessable", "limit must be from 1 to 200");
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  // With a path: only the commits that changed it.
  const rawPath = context.url.searchParams.get("path");
  if (rawPath !== null && rawPath !== "") {
    const path = parsePath(rawPath);
    if (path !== "")
      return pathHistory(context, access.repo, ref, path, Math.min(limit, 100));
  }
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    const commits = await repo.log({ ref, limit });
    return json({
      ref,
      commits: await withVerifications(context, access.repo, commits),
    });
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
};

// Raster images whose bytes a browser renders as an image and nothing else.
// SVG is excluded: it can carry script.
const SAFE_INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  // An SVG can hold scripts, but an <img> never runs them, and opened
  // directly the file is a download under a sandbox policy with no
  // scripts or same-origin access (getContents, getBlob), so it may keep
  // its type and show in a README.
  "image/svg+xml",
]);

// The content type a repository file is served with. Repository contents
// are attacker-controlled (anyone can push to their own public
// repository), so nothing is ever served as something a browser would
// execute on ore's domain: text of any kind is plain text, safe images keep
// their type, everything else is opaque bytes.
export function safeContentType(type: string): string {
  const base = type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (SAFE_INLINE_TYPES.has(base)) return base;
  if (base.startsWith("text/")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

// A file's content type: an image type from its name (what Artifacts
// names an SVG, if anything, may read as text), else its own when safe,
// else opaque bytes. Bytes that are not the image their name says fail
// to decode; with nosniff nothing else is tried.
function contentTypeOf(type: string, path: string): string {
  return imageType(path) ?? safeContentType(type);
}

export const getContents: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") ?? access.repo.defaultBranch;
  const path = param(context, "path");
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  if (
    path.length === 0 ||
    path.length > 4096 ||
    path.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    throw new HttpError("unprocessable", "invalid path");
  }
  let file: Blob | null;
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    file = await repo.readFile({ ref, path });
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
  if (file === null)
    throw new HttpError("not_found", "no file at that path and ref");
  return new Response(file.stream(), {
    status: 200,
    headers: {
      "content-type": contentTypeOf(file.type, path),
      "content-length": String(file.size),
      // A download, never a page: and should a browser render it anyway,
      // the sandbox policy denies it scripts, forms and same-origin access.
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
};

// A repository's AGENTS.md, the instructions it leaves for coding agents
// (docs/how-it-works.md, "AGENTS.md"): the file at the root of the
// default branch (or `ref`), served as the contents route serves it, to
// whoever may read it there.
export const AGENTS_MD = "AGENTS.md";

export const getAgentsMd: ApiHandler = (context) =>
  getContents({ ...context, params: { ...context.params, path: AGENTS_MD } });

// Image types by file extension, for a blob read by its id (which has no
// name of its own): what an image diff shows.
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
};

export function imageType(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  if (dot <= slash + 1) return undefined;
  return IMAGE_TYPES[path.slice(dot + 1).toLowerCase()];
}

// One blob by its object id: a changed file's bytes as they were before or
// after a change (a diff's images). The path names it only for its content
// type; the bytes are served like a file's contents, as a download that
// is never run.
export const getBlob: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const oid = param(context, "oid");
  if (!/^[0-9a-f]{40}$/.test(oid))
    throw new HttpError("unprocessable", "invalid object id");
  const path = context.url.searchParams.get("path") ?? "";
  if (path.length > 4096) throw new HttpError("unprocessable", "invalid path");
  let blob: Blob | null;
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    blob = await repo.readBlob(oid);
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
  if (blob === null) throw new HttpError("not_found", "no such blob");
  return new Response(blob.stream(), {
    status: 200,
    headers: {
      "content-type": imageType(path) ?? "application/octet-stream",
      "content-length": String(blob.size),
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      // An object id names the same bytes forever, but a private
      // repository's are kept nowhere a later reader of the browser could
      // find them after access ends.
      "cache-control":
        access.repo.visibility === "public"
          ? "public, max-age=31536000, immutable"
          : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
};
