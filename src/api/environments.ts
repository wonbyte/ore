// Deployment environments and their history (src/ci/environments.ts).
//
//   GET    /api/repos/:owner/:name/environments                  anyone who can read
//   PUT    /api/repos/:owner/:name/environments/:environment     admin  { refs?, reviewers?, preventSelfReview? }
//   DELETE /api/repos/:owner/:name/environments/:environment     admin
//   PUT    /api/repos/:owner/:name/environments/:environment/secrets/:secret  admin  { value }
//   DELETE /api/repos/:owner/:name/environments/:environment/secrets/:secret  admin
//   GET    /api/repos/:owner/:name/deployments?environment=      anyone who can read
//   POST   /api/repos/:owner/:name/deployments/:id/approve       a reviewer
//   POST   /api/repos/:owner/:name/deployments/:id/reject        a reviewer

import { resolveLogins } from "./issues";
import type {
  DeploymentRecord,
  EnvironmentConfig,
  RepoRecord,
} from "../catalog/model";
import { environmentOf, MAX_CI_SECRET_BYTES } from "../catalog/model";
import { ciClient, type CiClient } from "../ci/client";
import { CI_ENVIRONMENT_NAME } from "../ci/contract";
import {
  environmentRules,
  logReview,
  recordStarted,
  review,
  reviewerGrant,
  type Review,
} from "../ci/environments";
import { standingProblem } from "../auth/principal";
import { seal } from "../ci/sealed";
import { environmentContext } from "../ci/secrets";
import { startRun, type RunOutcome } from "../ci/trigger";
import { errorFields, HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { roleAtLeast } from "../git/policy";
import { recordRepoAudit } from "./audit";
import { openOrNull, secretParam } from "./ci";
import {
  loadRepo,
  param,
  TWO_FACTOR_REFUSAL,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

function environmentParam(context: ApiContext): string {
  const name = param(context, "environment");
  if (!CI_ENVIRONMENT_NAME.test(name))
    throw new HttpError(
      "unprocessable",
      'an environment name is 1 to 40 letters, digits, ".", "-" or "_", starting with a letter or digit',
    );
  return name;
}

// An environment as the API shows it: its secrets' names only to admins.
function environmentView(
  name: string,
  config: EnvironmentConfig | undefined,
  latest: DeploymentRecord | undefined,
  admin: boolean,
) {
  return {
    name,
    configured: config !== undefined,
    refs: config?.refs ?? [],
    reviewers: config?.reviewers ?? [],
    preventSelfReview: config?.preventSelfReview ?? false,
    ...(admin
      ? {
          secrets: Object.entries(config?.secrets ?? {})
            .map(([secret, meta]) => ({ name: secret, ...meta }))
            .sort((a, b) => (a.name < b.name ? -1 : 1)),
        }
      : {}),
    ...(latest !== undefined ? { latest } : {}),
  };
}

// The environments set up, and those only deployments name, each with its
// latest deployment; set-up ones first, then by name.
export const listEnvironments: ApiHandler = async (context) => {
  const { repo, role } = await loadRepo(context, "read");
  const [environments, history] = await Promise.all([
    context.catalog.listEnvironments(repo),
    resolvedHistory(context, repo),
  ]);
  const names = new Set([
    ...Object.keys(environments),
    ...history.map((entry) => entry.environment),
  ]);
  const admin = roleAtLeast(role, "admin");
  const views = [...names]
    .sort((a, b) => {
      const set = Number(environmentOf(environments, b) !== undefined);
      const other = Number(environmentOf(environments, a) !== undefined);
      return set !== other ? set - other : a < b ? -1 : 1;
    })
    .map((name) =>
      environmentView(
        name,
        environmentOf(environments, name),
        history.find((entry) => entry.environment === name),
        admin,
      ),
    );
  return json({ environments: views });
};

export const putEnvironment: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const name = environmentParam(context);
  const given = environmentRules(
    await readJson<{
      refs?: unknown;
      reviewers?: unknown;
      preventSelfReview?: unknown;
    }>(context.request),
  );
  const rules = {
    ...given,
    reviewers: await resolveLogins(context, given.reviewers),
  };
  // Reviewers are people with an account; their access is checked when
  // they review.
  const unknown: string[] = [];
  for (const login of rules.reviewers)
    if ((await context.catalog.getUser(login)) === null) unknown.push(login);
  if (unknown.length > 0)
    throw new HttpError("unprocessable", `no such user: ${unknown.join(", ")}`);
  const config = await context.catalog.putEnvironment(
    repo,
    name,
    rules,
    principal?.user.login ?? "",
  );
  context.logger.info("ci.environment_set", {
    owner: repo.owner,
    repo: repo.name,
    environment: name,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    principal?.user.login ?? "",
    "repo.environment_set",
    repo.name,
    name,
  );
  return json(environmentView(name, config, undefined, true));
};

export const deleteEnvironment: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const name = environmentParam(context);
  if (!(await context.catalog.deleteEnvironment(repo, name)))
    throw new HttpError("not_found", "environment not found");
  context.logger.info("ci.environment_deleted", {
    owner: repo.owner,
    repo: repo.name,
    environment: name,
  });
  await recordRepoAudit(
    context,
    repo.owner,
    principal?.user.login ?? "",
    "repo.environment_removed",
    repo.name,
    name,
  );
  return noContent();
};

export const putEnvironmentSecret: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const environment = environmentParam(context);
  const name = secretParam(context);
  const { value } = await readJson<{ value?: unknown }>(context.request);
  if (
    typeof value !== "string" ||
    value === "" ||
    new TextEncoder().encode(value).byteLength > MAX_CI_SECRET_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `value must be a non-empty string of at most ${MAX_CI_SECRET_BYTES} bytes`,
    );
  const additionalData = environmentContext(repo, environment, name);
  // As for repository secrets: the same value again writes nothing.
  const current = (
    await context.catalog.readEnvironmentSecrets(repo, environment, [name])
  ).get(name);
  if (
    current !== undefined &&
    (await openOrNull(context, current, additionalData)) === value
  )
    return noContent();
  const sealed = await seal(
    context.env.CI_SECRETS_KEY,
    "catalog",
    value,
    additionalData,
  );
  await context.catalog.putEnvironmentSecret(
    repo,
    environment,
    name,
    sealed,
    principal?.user.login ?? "",
  );
  // The name only; never the value.
  context.logger.info("ci.environment_secret_set", {
    owner: repo.owner,
    repo: repo.name,
    environment,
    name,
  });
  return noContent();
};

export const deleteEnvironmentSecret: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const environment = environmentParam(context);
  const name = secretParam(context);
  if (!(await context.catalog.deleteEnvironmentSecret(repo, environment, name)))
    throw new HttpError("not_found", "secret not found");
  context.logger.info("ci.environment_secret_deleted", {
    owner: repo.owner,
    repo: repo.name,
    environment,
    name,
  });
  return noContent();
};

// The history, with a started deployment's state taken from its run when
// ore-ci's callback has not come yet (or was missed). ore-ci being
// unreachable leaves them "started".
async function resolvedHistory(
  context: ApiContext,
  repo: RepoRecord,
): Promise<DeploymentRecord[]> {
  const history = await context.catalog.listDeployments(repo);
  const running = [
    ...new Set(
      history.flatMap((entry) =>
        entry.state === "started" && entry.run !== undefined ? [entry.run] : [],
      ),
    ),
  ];
  if (running.length === 0) return history;
  let statuses: Awaited<ReturnType<CiClient["statuses"]>>;
  try {
    statuses = await ciClient(context.env).statuses(running);
  } catch {
    return history;
  }
  return history.map((entry) => {
    if (entry.state !== "started" || entry.run === undefined) return entry;
    const status = statuses.get(entry.run)?.status;
    return status === "passed"
      ? { ...entry, state: "success" }
      : status === "failed"
        ? { ...entry, state: "failure" }
        : entry;
  });
}

export const listDeployments: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const environment = context.url.searchParams.get("environment");
  const history = await resolvedHistory(context, repo);
  return json({
    deployments:
      environment === null
        ? history
        : history.filter((entry) => entry.environment === environment),
  });
};

// Approving the last deployment its run waits for starts the run, as the
// person who started it, with what it was started with. Approving again a
// group whose start failed starts it again.
export const approveDeployment: ApiHandler = (context) => decide(context, true);

// Rejecting one rejects the run's whole group: it never starts. Its
// reviewers may, and so may an admin (clearing a run whose environment
// went, or whose reviewers left).
export const rejectDeployment: ApiHandler = (context) => decide(context, false);

// A held run that will not start: its deployments and its entry in the
// run list say why.
async function notStarted(
  context: ApiContext,
  repo: RepoRecord,
  deployment: DeploymentRecord,
  error: string,
): Promise<void> {
  await recordStarted(
    context.catalog,
    repo,
    deployment.group,
    deployment.request.environments,
    deployment,
    deployment.request,
    { error },
  );
  await context.catalog.replaceWaitingCiRun(repo, deployment.group, {
    id: null,
    at: deployment.at,
    by: deployment.by,
    ref: deployment.ref,
    sha: deployment.sha,
    trigger: deployment.request.trigger,
    error,
  });
}

async function decide(
  context: ApiContext,
  approve: boolean,
): Promise<Response> {
  const { repo, principal, role } = await loadRepo(context, "read");
  if (principal === null) throw new HttpError("unauthorized", "sign in");
  // A decision starts runs that may get secrets: never a read-only token.
  if (principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot approve or reject deployments",
    );
  if (repo.archived !== undefined)
    throw new HttpError("conflict", "the repository is archived");
  // A reviewer an organisation's two-factor rule holds back decides
  // nothing, even where reading is public.
  if (await context.catalog.twoFactorBlocks(repo.owner, principal.user))
    throw new HttpError("forbidden", TWO_FACTOR_REFUSAL);
  // An approval releases the environment's secrets to the run: only from
  // a reviewer the repository still grants access to, a reader at least.
  // Reading a public repository is anyone's, so that is not asked of it
  // (reviewerGrant); a reviewer whose role was removed approves nothing.
  // Rejecting stops a run, which any reviewer may.
  if (
    approve &&
    !roleAtLeast(
      await context.catalog.resolveRole(reviewerGrant(repo), principal.user),
      "read",
    )
  )
    throw new HttpError(
      "forbidden",
      "approving a deployment needs a role on the repository; reading a public one is not enough",
    );
  const reviewer = principal.user.login;
  const outcome: Review = await review(
    context.catalog,
    repo,
    param(context, "id"),
    reviewer,
    approve,
    roleAtLeast(role, "admin"),
  );
  logReview(context.logger, repo, outcome);
  const { deployment } = outcome;
  await recordRepoAudit(
    context,
    repo.owner,
    reviewer,
    approve ? "repo.deployment_approved" : "repo.deployment_rejected",
    repo.name,
    deployment.environment,
  );
  if (outcome.kind === "rejected") {
    await context.catalog.replaceWaitingCiRun(repo, deployment.group, {
      id: null,
      at: deployment.at,
      by: deployment.by,
      ref: deployment.ref,
      sha: deployment.sha,
      trigger: deployment.request.trigger,
      error: `the deployment to ${deployment.environment} was rejected by ${reviewer}`,
    });
    return json({ deployment: outcome.deployment });
  }
  if (outcome.kind === "approved")
    return json({ deployment: outcome.deployment });
  const { request } = deployment;
  // The run starts as whoever started it, with what they could set then:
  // only while they still exist, are not suspended, have revoked no
  // tokens since and can still write; as an admin only while they still
  // are one. Otherwise it never starts.
  const starter = await standingProblem(
    context.catalog,
    repo,
    deployment.by,
    deployment.at,
    "write",
    { who: "whoever started the run" },
  );
  if (starter !== null) {
    await notStarted(context, repo, deployment, starter);
    return json(
      {
        ...errorFields("conflict", starter, context.logger.requestId),
        deployment: outcome.deployment,
      },
      409,
    );
  }
  const byAdmin =
    request.byAdmin === true &&
    roleAtLeast(
      await context.catalog.resolveRole(
        repo,
        await context.catalog.getUser(deployment.by),
      ),
      "admin",
    );
  const run: RunOutcome = await startRun(
    context.env,
    context.catalog,
    context.logger,
    repo,
    {
      sha: deployment.sha,
      ref: deployment.ref,
      by: deployment.by,
      trigger: request.trigger,
      ...(request.inputs !== undefined ? { inputs: request.inputs } : {}),
      ...(request.key !== undefined ? { key: request.key } : {}),
      ...(byAdmin ? { byAdmin: true } : {}),
      approved: deployment.group,
    },
    false,
  );
  // Inputs set by hand that only an admin may set, from one who is no
  // longer an admin.
  if (run.kind === "bad_inputs") {
    await notStarted(context, repo, deployment, run.error);
    return json(
      {
        ...errorFields("conflict", run.error, context.logger.requestId),
        deployment: outcome.deployment,
      },
      409,
    );
  }
  return json({
    deployment: outcome.deployment,
    ...("record" in run ? { run: run.record } : {}),
  });
}
