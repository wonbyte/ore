// The control plane: users, tokens, organisations, repositories,
// permissions and read-only views of repository contents. Every handler
// receives an authenticated principal (or throws), checks the role the
// operation needs, then does one unit of catalog or Artifacts work.
//
// Responses are JSON. Errors are HttpError, mapped by the entry point.

import type { Catalog } from "../catalog/catalog";
import {
  artifactsRepoName,
  isValidLogin,
  isValidName,
  type CollaboratorRecord,
  type OrgRole,
  type RepoRecord,
  type UserRecord,
  type Visibility,
} from "../catalog/model";
import { HttpError, unauthorized } from "../errors";
import type { BranchRule, BranchRules, Role } from "../git/policy";
import { roleAtLeast } from "../git/policy";
import { isValidBranchName, isValidBranchPattern } from "../git/refs";
import {
  hashPatSecret,
  isValidScope,
  mintPat,
  type PatRecord,
  type PatScope,
} from "../auth/pat";
import {
  authenticate,
  effectiveRole,
  isAdminRequest,
  type Principal,
} from "../auth/principal";
import { json, noContent, readJson } from "../http";
import type { RequestLogger } from "../log";
import type { RouteParams } from "./router";

export interface ApiContext {
  readonly request: Request;
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
  readonly params: RouteParams;
  readonly url: URL;
}

export type ApiHandler = (context: ApiContext) => Promise<Response>;

// ---- helpers ------------------------------------------------------------

async function requirePrincipal(context: ApiContext): Promise<Principal> {
  const principal = await authenticate(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (principal === null) throw unauthorized();
  return principal;
}

function requireAdmin(context: ApiContext): void {
  if (!isAdminRequest(context.request, context.env.ADMIN_TOKEN)) {
    throw new HttpError("unauthorized", "operator token required");
  }
}

function param(context: ApiContext, name: string): string {
  const value = context.params[name];
  if (value === undefined)
    throw new HttpError("internal", `route parameter ${name} missing`);
  return value;
}

interface RepoAccess {
  readonly principal: Principal | null;
  readonly repo: RepoRecord;
  readonly role: Role;
}

// Loads a repository and the caller's role on it. Callers below `required`
// are told the repository does not exist unless they have at least read
// access, so a private repository is invisible to outsiders.
async function loadRepo(
  context: ApiContext,
  required: Role,
): Promise<RepoAccess> {
  const principal = await authenticate(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  const owner = param(context, "owner");
  const name = param(context, "name");
  const repo = await context.catalog.getRepo(owner, name);
  if (repo === null) {
    if (principal === null) throw unauthorized();
    throw new HttpError("not_found", "repository not found");
  }
  const role = effectiveRole(
    principal,
    await context.catalog.resolveRole(repo, principal?.user ?? null),
  );
  if (!roleAtLeast(role, required)) {
    if (principal === null) throw unauthorized();
    if (role === "none")
      throw new HttpError("not_found", "repository not found");
    throw new HttpError("forbidden", `${required} access required`);
  }
  return { principal, repo, role };
}

function repoView(
  repo: RepoRecord,
  env: Env,
  role: Role,
): Record<string, unknown> {
  return {
    owner: repo.owner,
    name: repo.name,
    fullName: `${repo.owner}/${repo.name}`,
    description: repo.description,
    visibility: repo.visibility,
    defaultBranch: repo.defaultBranch,
    cloneUrl: `${env.PUBLIC_URL}/${repo.owner}/${repo.name}.git`,
    createdAt: repo.createdAt,
    updatedAt: repo.updatedAt,
    lastPushAt: repo.lastPushAt,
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
  };
}

function userView(user: UserRecord): Record<string, unknown> {
  return {
    login: user.login,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
    siteAdmin: user.siteAdmin,
  };
}

async function newPat(
  context: ApiContext,
  login: string,
  label: string,
  scope: PatScope,
  expiresAt: string | null,
): Promise<{ record: PatRecord; token: string }> {
  const minted = mintPat();
  const record: PatRecord = {
    id: minted.id,
    login,
    label,
    scope,
    hash: await hashPatSecret(context.env.PAT_PEPPER, minted.secret),
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  await context.catalog.createPat(record);
  return { record, token: minted.token };
}

const MAX_LABEL = 100;
const MAX_DESCRIPTION = 1000;

function optionalString(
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

// ---- health -------------------------------------------------------------

export const health: ApiHandler = async () =>
  json({ ok: true, service: "ore" });

// ---- operator -----------------------------------------------------------

interface CreateUserBody {
  login?: unknown;
  name?: unknown;
  email?: unknown;
  siteAdmin?: unknown;
}

// Creates a user and the first token they will use. Operator only: ore
// has no self sign-up in v1.
export const createUser: ApiHandler = async (context) => {
  requireAdmin(context);
  const body = await readJson<CreateUserBody>(context.request);
  if (!isValidLogin(body.login)) {
    throw new HttpError(
      "unprocessable",
      "login must be lower case letters, digits, '.', '_' or '-'",
    );
  }
  const name = optionalString(body.name, "name", MAX_LABEL) ?? body.login;
  const email = optionalString(body.email, "email", 254) ?? "";
  if (body.siteAdmin !== undefined && typeof body.siteAdmin !== "boolean") {
    throw new HttpError("unprocessable", "siteAdmin must be a boolean");
  }
  const user: UserRecord = {
    login: body.login,
    name,
    email,
    createdAt: new Date().toISOString(),
    siteAdmin: body.siteAdmin === true,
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
  return json({ tokens: pats.map(patView) });
};

interface CreateTokenBody {
  label?: unknown;
  scope?: unknown;
  expiresInDays?: unknown;
}

export const createToken: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  // Only an admin-scoped token may mint tokens, and never one above its
  // own scope: a leaked read token cannot bootstrap write access.
  if (principal.pat.scope !== "admin")
    throw new HttpError(
      "forbidden",
      "an admin-scoped token is required to create tokens",
    );
  const body = await readJson<CreateTokenBody>(context.request);
  const label = optionalString(body.label, "label", MAX_LABEL) ?? "";
  if (!isValidScope(body.scope))
    throw new HttpError("unprocessable", "scope must be read, write or admin");
  let expiresAt: string | null = null;
  if (body.expiresInDays !== undefined) {
    if (
      typeof body.expiresInDays !== "number" ||
      !Number.isInteger(body.expiresInDays) ||
      body.expiresInDays < 1 ||
      body.expiresInDays > 365
    ) {
      throw new HttpError(
        "unprocessable",
        "expiresInDays must be an integer from 1 to 365",
      );
    }
    expiresAt = new Date(
      Date.now() + body.expiresInDays * 86_400_000,
    ).toISOString();
  }
  const pat = await newPat(
    context,
    principal.user.login,
    label,
    body.scope,
    expiresAt,
  );
  return json({ token: pat.token, ...patView(pat.record) }, 201);
};

export const deleteToken: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope !== "admin")
    throw new HttpError(
      "forbidden",
      "an admin-scoped token is required to delete tokens",
    );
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
  if (principal.pat.scope !== "admin")
    throw new HttpError("forbidden", "an admin-scoped token is required");
  const body = await readJson<{ name?: unknown }>(context.request);
  if (!isValidLogin(body.name))
    throw new HttpError(
      "unprocessable",
      "name must be lower case letters, digits, '.', '_' or '-'",
    );
  await context.catalog.createOrg({
    name: body.name,
    createdAt: new Date().toISOString(),
    createdBy: principal.user.login,
  });
  return json({ name: body.name }, 201);
};

async function requireOrgAdmin(
  context: ApiContext,
  org: string,
): Promise<Principal> {
  const principal = await requirePrincipal(context);
  if (principal.pat.scope !== "admin")
    throw new HttpError("forbidden", "an admin-scoped token is required");
  if ((await context.catalog.getOrg(org)) === null)
    throw new HttpError("not_found", "organisation not found");
  if (principal.user.siteAdmin) return principal;
  const membership = await context.catalog.getMembership(
    org,
    principal.user.login,
  );
  if (membership?.role !== "admin")
    throw new HttpError("forbidden", "organisation admin required");
  return principal;
}

export const setMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const login = param(context, "login");
  await requireOrgAdmin(context, org);
  const body = await readJson<{ role?: unknown }>(context.request);
  const role = body.role;
  if (role !== "member" && role !== "admin")
    throw new HttpError("unprocessable", "role must be member or admin");
  if ((await context.catalog.getUser(login)) === null)
    throw new HttpError("not_found", "user not found");
  await context.catalog.setMembership(org, login, role as OrgRole);
  return json({ org, login, role });
};

export const removeMember: ApiHandler = async (context) => {
  const org = param(context, "org");
  const login = param(context, "login");
  const principal = await requireOrgAdmin(context, org);
  if (login === principal.user.login)
    throw new HttpError("unprocessable", "an admin cannot remove themselves");
  await context.catalog.removeMembership(org, login);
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

export const createRepo: ApiHandler = async (context) => {
  const principal = await requirePrincipal(context);
  if (!roleAtLeast(principal.pat.scope, "admin"))
    throw new HttpError(
      "forbidden",
      "an admin-scoped token is required to create repositories",
    );
  const body = await readJson<CreateRepoBody>(context.request);
  const owner = body.owner === undefined ? principal.user.login : body.owner;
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

  // Only the owner, an org admin or a site admin may create under an owner.
  if (owner !== principal.user.login && !principal.user.siteAdmin) {
    const ownerRecord = await context.catalog.getOwner(owner);
    if (ownerRecord?.kind !== "org")
      throw new HttpError(
        "forbidden",
        "cannot create repositories for another user",
      );
    const membership = await context.catalog.getMembership(
      owner,
      principal.user.login,
    );
    if (membership?.role !== "admin")
      throw new HttpError("forbidden", "organisation admin required");
  } else if ((await context.catalog.getOwner(owner)) === null) {
    throw new HttpError("not_found", "owner not found");
  }
  if ((await context.catalog.getRepo(owner, name)) !== null)
    throw new HttpError(
      "conflict",
      `repository ${owner}/${name} already exists`,
    );

  // Artifacts first, catalog second. If the catalog write fails after the
  // Artifacts repository exists, a retry finds it (ALREADY_EXISTS) and
  // adopts it instead of failing forever.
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
    if (!isArtifactsError(error, "ALREADY_EXISTS"))
      throw artifactsFailure(error, context.logger);
    using existing = await context.env.ARTIFACTS.get(artifactsName);
    const info = await existing.info();
    artifactsId = info.id;
    artifactsRemote = info.remote;
  }
  const now = new Date().toISOString();
  const repo: RepoRecord = {
    owner,
    name,
    description,
    visibility,
    defaultBranch,
    artifactsName,
    artifactsId,
    artifactsRemote,
    createdAt: now,
    updatedAt: now,
    lastPushAt: null,
  };
  await context.catalog.createRepo(repo);
  context.logger.info("repo.created", {
    owner,
    repo: name,
    visibility,
    by: principal.user.login,
  });
  return json(repoView(repo, context.env, "admin"), 201);
};

export const getRepo: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json(repoView(access.repo, context.env, access.role));
};

interface UpdateRepoBody {
  description?: unknown;
  visibility?: unknown;
  defaultBranch?: unknown;
}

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
  const updated = await context.catalog.updateRepo(
    access.repo.owner,
    access.repo.name,
    (current) => ({
      ...current,
      ...(description !== undefined ? { description } : {}),
      ...(body.visibility !== undefined
        ? { visibility: body.visibility as Visibility }
        : {}),
      ...(body.defaultBranch !== undefined
        ? { defaultBranch: body.defaultBranch as string }
        : {}),
    }),
  );
  return json(repoView(updated, context.env, access.role));
};

export const deleteRepo: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const { repo } = access;
  // Catalog first so the repository disappears from ore at once, then the
  // objects. An Artifacts failure here leaves an orphan upstream, which is
  // logged with its name for the operator to remove.
  await context.catalog.deleteRepo(repo.owner, repo.name);
  context.ctx.waitUntil(
    context.env.TOKEN_CACHE.getByName(repo.artifactsName).clear(),
  );
  try {
    await context.env.ARTIFACTS.delete(repo.artifactsName);
  } catch (error) {
    if (!isArtifactsError(error, "NOT_FOUND")) {
      context.logger.error("repo.artifacts_delete_failed", {
        artifactsName: repo.artifactsName,
        message: errorMessage(error),
      });
    }
  }
  context.logger.info("repo.deleted", {
    owner: repo.owner,
    repo: repo.name,
    by: access.principal?.user.login,
  });
  return noContent();
};

export const listOwnerRepos: ApiHandler = async (context) => {
  const principal = await authenticate(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  const owner = param(context, "owner");
  const names = await context.catalog.listRepos(owner);
  const visible: Record<string, unknown>[] = [];
  for (const name of names) {
    const repo = await context.catalog.getRepo(owner, name);
    if (repo === null) continue;
    const role = effectiveRole(
      principal,
      await context.catalog.resolveRole(repo, principal?.user ?? null),
    );
    if (roleAtLeast(role, "read"))
      visible.push(repoView(repo, context.env, role));
  }
  return json({ repos: visible });
};

// ---- permissions --------------------------------------------------------

export const getBranchRules: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json(
    await context.catalog.getBranchRules(access.repo.owner, access.repo.name),
  );
};

export const setBranchRules: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const body = await readJson<{ rules?: unknown }>(context.request);
  if (!Array.isArray(body.rules) || body.rules.length > 50)
    throw new HttpError(
      "unprocessable",
      "rules must be an array of at most 50 entries",
    );
  const rules: BranchRule[] = body.rules.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null)
      throw new HttpError("unprocessable", "each rule must be an object");
    const rule = entry as Record<string, unknown>;
    if (
      typeof rule["pattern"] !== "string" ||
      !isValidBranchPattern(rule["pattern"])
    ) {
      throw new HttpError(
        "unprocessable",
        "pattern must be a branch name, a prefix ending in /*, or *",
      );
    }
    const out: {
      pattern: string;
      requiredRole?: "write" | "admin";
      allowDelete?: boolean;
    } = { pattern: rule["pattern"] };
    if (rule["requiredRole"] !== undefined) {
      if (rule["requiredRole"] !== "write" && rule["requiredRole"] !== "admin")
        throw new HttpError(
          "unprocessable",
          "requiredRole must be write or admin",
        );
      out.requiredRole = rule["requiredRole"];
    }
    if (rule["allowDelete"] !== undefined) {
      if (typeof rule["allowDelete"] !== "boolean")
        throw new HttpError("unprocessable", "allowDelete must be a boolean");
      out.allowDelete = rule["allowDelete"];
    }
    return out;
  });
  const value: BranchRules = { rules };
  await context.catalog.setBranchRules(
    access.repo.owner,
    access.repo.name,
    value,
  );
  return json(value);
};

export const setCollaborator: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  const login = param(context, "login");
  const body = await readJson<{ role?: unknown }>(context.request);
  if (body.role !== "read" && body.role !== "write" && body.role !== "admin")
    throw new HttpError("unprocessable", "role must be read, write or admin");
  if ((await context.catalog.getUser(login)) === null)
    throw new HttpError("not_found", "user not found");
  const record: CollaboratorRecord = { login, role: body.role };
  await context.catalog.setCollaborator(
    access.repo.owner,
    access.repo.name,
    record,
  );
  return json(record);
};

export const removeCollaborator: ApiHandler = async (context) => {
  const access = await loadRepo(context, "admin");
  await context.catalog.removeCollaborator(
    access.repo.owner,
    access.repo.name,
    param(context, "login"),
  );
  return noContent();
};

// ---- read-only views -----------------------------------------------------

export const listPushes: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  return json({
    pushes: await context.catalog.listPushes(
      access.repo.owner,
      access.repo.name,
    ),
  });
};

export const listCommits: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") ?? access.repo.defaultBranch;
  const limitText = context.url.searchParams.get("limit") ?? "50";
  const limit = Number.parseInt(limitText, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new HttpError("unprocessable", "limit must be from 1 to 200");
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    const commits = await repo.log({ ref, limit });
    return json({ ref, commits });
  } catch (error) {
    throw artifactsFailure(error, context.logger);
  }
};

export const getContents: ApiHandler = async (context) => {
  const access = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") ?? access.repo.defaultBranch;
  const path = param(context, "path");
  if (ref.length === 0 || ref.length > 256)
    throw new HttpError("unprocessable", "invalid ref");
  if (
    path.length === 0 ||
    path.length > 4096 ||
    path.split("/").some((segment) => segment === "..")
  ) {
    throw new HttpError("unprocessable", "invalid path");
  }
  let file: Blob | null;
  try {
    using repo = await context.env.ARTIFACTS.get(access.repo.artifactsName);
    file = await repo.readFile({ ref, path });
  } catch (error) {
    throw artifactsFailure(error, context.logger);
  }
  if (file === null)
    throw new HttpError("not_found", "no file at that path and ref");
  return new Response(file.stream(), {
    status: 200,
    headers: {
      "content-type":
        file.type.length > 0 ? file.type : "application/octet-stream",
      "content-length": String(file.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
};

// ---- Artifacts error mapping --------------------------------------------

function isArtifactsError(error: unknown, code: ArtifactsErrorCode): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ArtifactsError" &&
    (error as { code?: unknown }).code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function artifactsFailure(error: unknown, logger: RequestLogger): HttpError {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ArtifactsError"
  ) {
    const code = (error as { code: ArtifactsErrorCode }).code;
    switch (code) {
      case "NOT_FOUND":
        return new HttpError("not_found", "repository storage not found");
      case "INVALID_INPUT":
      case "INVALID_REPO_NAME":
      case "INVALID_TTL":
      case "INVALID_URL":
        return new HttpError("unprocessable", errorMessage(error));
      case "ALREADY_EXISTS":
        return new HttpError("conflict", errorMessage(error));
      case "CREATE_IN_PROGRESS":
      case "IMPORT_IN_PROGRESS":
      case "FORK_IN_PROGRESS":
        return new HttpError(
          "unavailable",
          "repository is being prepared; retry shortly",
          { "retry-after": "2" },
        );
      case "MEMORY_LIMIT":
        return new HttpError(
          "payload_too_large",
          "object too large to serve through the API",
        );
      default:
        logger.error("artifacts.failed", {
          code,
          message: errorMessage(error),
        });
        return new HttpError("upstream_error", "repository storage failed");
    }
  }
  logger.error("artifacts.crashed", { message: errorMessage(error) });
  return new HttpError("upstream_error", "repository storage failed");
}
