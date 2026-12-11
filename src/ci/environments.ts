// Deployment environments. A pipeline step names the environment it
// deploys to ("environment": "production"); the repository's admins set
// each environment up:
//
//   refs       which refs may deploy there: branch patterns ("main",
//              "release/*") and tag patterns written "tags/<pattern>"
//              ("tags/*", "tags/release/*"). Empty: any ref.
//   reviewers  who must approve a run before it deploys there (up to six
//              logins). A run with a step for such an environment is held
//              ("waiting") until one reviewer of each such environment
//              approves it, and is never started if one rejects it.
//   preventSelfReview  whoever started the run may not approve it.
//   secrets    secrets of the environment's own, which its steps receive
//              in place of repository secrets of the same name.
//
// Every run that deploys is recorded in the repository's deployment
// history, one entry per environment, and its state follows the run
// (started, then success or failure from ore-ci's callback).
//
// An environment a step names but nobody set up has no rules and no
// secrets: its deployments are still recorded. Merge queue and scheduled
// runs leave environment steps out (queueSteps).

import type { Catalog } from "../catalog/catalog";
import type {
  CiRunRecord,
  DeploymentRecord,
  DeploymentRequest,
  EnvironmentConfig,
  EnvironmentIndex,
  RepoRecord,
} from "../catalog/model";
import {
  environmentOf,
  isPendingDeployment,
  partyOf,
  MAX_ENVIRONMENT_REFS,
  MAX_ENVIRONMENT_REVIEWERS,
  MAX_WAITING_DEPLOYMENTS,
} from "../catalog/model";
import { standingProblem } from "../auth/principal";
import { HttpError } from "../errors";
import {
  branchPatternMatches,
  isValidBranchPattern,
  tagPatternMatches,
} from "../git/refs";
import type { RequestLogger } from "../log";
import type { CiStepSpec } from "./contract";

const TAGS = "tags/";

// Whether `ref` may deploy to an environment with these rules.
export function refAllowed(refs: readonly string[], ref: string): boolean {
  return (
    refs.length === 0 ||
    refs.some((pattern) =>
      pattern.startsWith(TAGS)
        ? tagPatternMatches(pattern.slice(TAGS.length), ref)
        : branchPatternMatches(pattern, ref),
    )
  );
}

export function isValidEnvironmentRef(pattern: string): boolean {
  if (pattern.length > 100) return false;
  return isValidBranchPattern(
    pattern.startsWith(TAGS) ? pattern.slice(TAGS.length) : pattern,
  );
}

// The rules as a request gives them, checked (reviewers are checked to be
// users by the caller).
export function environmentRules(body: {
  refs?: unknown;
  reviewers?: unknown;
  preventSelfReview?: unknown;
}): Pick<EnvironmentConfig, "refs" | "reviewers" | "preventSelfReview"> {
  const refs = body.refs ?? [];
  if (
    !Array.isArray(refs) ||
    refs.length > MAX_ENVIRONMENT_REFS ||
    !refs.every(
      (pattern): pattern is string =>
        typeof pattern === "string" && isValidEnvironmentRef(pattern),
    )
  )
    throw new HttpError(
      "unprocessable",
      `refs must be at most ${MAX_ENVIRONMENT_REFS} branch patterns ("main", "release/*") or tag patterns ("tags/*", "tags/release/*")`,
    );
  const reviewers = body.reviewers ?? [];
  if (
    !Array.isArray(reviewers) ||
    reviewers.length > MAX_ENVIRONMENT_REVIEWERS ||
    !reviewers.every(
      (login): login is string =>
        typeof login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(login),
    )
  )
    throw new HttpError(
      "unprocessable",
      `reviewers must be at most ${MAX_ENVIRONMENT_REVIEWERS} logins`,
    );
  const preventSelfReview = body.preventSelfReview ?? false;
  if (typeof preventSelfReview !== "boolean")
    throw new HttpError(
      "unprocessable",
      "preventSelfReview must be true or false",
    );
  return {
    refs: [...new Set(refs)],
    reviewers: [...new Set(reviewers.map((login) => login.toLowerCase()))],
    preventSelfReview,
  };
}

// The environments a run's steps deploy to, in the order they first appear.
export function environmentsOf(steps: readonly CiStepSpec[]): string[] {
  return [
    ...new Set(
      steps.flatMap((step) =>
        step.environment === undefined ? [] : [step.environment],
      ),
    ),
  ];
}

const needsReview = (config: EnvironmentConfig | undefined) =>
  (config?.reviewers.length ?? 0) > 0;

export type Gate =
  | {
      readonly kind: "go";
      readonly environments: EnvironmentIndex;
      readonly names: readonly string[];
    }
  | { readonly kind: "refused"; readonly error: string }
  | {
      readonly kind: "review";
      readonly environments: EnvironmentIndex;
      readonly names: readonly string[];
    };

// What the environments a run deploys to say about it: refused for a ref
// one does not take (and for a fork pull request's copied head, which no
// environment takes: its code is not the repository's); held for review
// when one requires approval and the run has not been approved
// (`approved`); otherwise it may start. The ref rules are checked again
// when an approved run starts.
export async function gate(
  catalog: Catalog,
  repo: RepoRecord,
  steps: readonly CiStepSpec[],
  ref: string,
  approved: boolean,
): Promise<Gate> {
  const names = environmentsOf(steps);
  if (names.length === 0) return { kind: "go", environments: {}, names };
  if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/tags/"))
    return {
      kind: "refused",
      error: `only branches and tags deploy to environments (${names.join(", ")}), not ${ref}`,
    };
  const environments = await catalog.listEnvironments(repo);
  for (const name of names) {
    const config = environmentOf(environments, name);
    if (config !== undefined && !refAllowed(config.refs, ref))
      return {
        kind: "refused",
        error: `the environment ${name} takes deployments only from ${config.refs.join(", ")}`,
      };
  }
  if (
    !approved &&
    names.some((name) => needsReview(environmentOf(environments, name)))
  )
    return { kind: "review", environments, names };
  return { kind: "go", environments, names };
}

// A new group of deployments for a run: one per environment.
export function newDeployments(
  names: readonly string[],
  base: Pick<DeploymentRecord, "ref" | "sha" | "by">,
  state: DeploymentRecord["state"],
  request: DeploymentRequest,
  run?: string,
): DeploymentRecord[] {
  const group = crypto.randomUUID();
  const at = new Date().toISOString();
  return names.map((environment) => ({
    id: crypto.randomUUID(),
    group,
    environment,
    ...base,
    at,
    state,
    request,
    ...(run !== undefined ? { run } : {}),
  }));
}

// Holds a run's deployments for approval; false when MAX_WAITING_DEPLOYMENTS
// runs already wait (pending entries are never trimmed, so they must be
// bounded).
export async function hold(
  catalog: Catalog,
  repo: RepoRecord,
  held: readonly DeploymentRecord[],
): Promise<boolean> {
  let full = false;
  await catalog.updateDeployments(repo, (current) => {
    const waiting = new Set(
      current.filter(isPendingDeployment).map((entry) => entry.group),
    );
    full = waiting.size >= MAX_WAITING_DEPLOYMENTS;
    return full ? null : [...held, ...current];
  });
  return !full;
}

// Records a run's deployments as started (or as not started, with the
// run's error): the group held for approval, or a new group.
export async function recordStarted(
  catalog: Catalog,
  repo: RepoRecord,
  group: string | undefined,
  names: readonly string[],
  base: Pick<DeploymentRecord, "ref" | "sha" | "by">,
  request: DeploymentRequest,
  outcome: { readonly run: string } | { readonly error: string },
): Promise<void> {
  if (names.length === 0) return;
  await catalog.updateDeployments(repo, (current) => {
    if (group !== undefined && current.some((entry) => entry.group === group))
      return current.map((entry) =>
        entry.group !== group
          ? entry
          : "run" in outcome
            ? { ...entry, state: "started", run: outcome.run }
            : { ...entry, state: "error", error: outcome.error },
      );
    const fresh =
      "run" in outcome
        ? newDeployments(names, base, "started", request, outcome.run)
        : newDeployments(names, base, "error", request).map((entry) => ({
            ...entry,
            error: outcome.error,
          }));
    return [...fresh, ...current];
  });
}

// ore-ci's callback: the run's deployments passed or failed.
export async function recordFinished(
  catalog: Catalog,
  repo: RepoRecord,
  run: string,
  passed: boolean,
): Promise<void> {
  await catalog.updateDeployments(repo, (current) =>
    current.some((entry) => entry.run === run && entry.state === "started")
      ? current.map((entry) =>
          entry.run === run && entry.state === "started"
            ? { ...entry, state: passed ? "success" : "failure" }
            : entry,
        )
      : null,
  );
}

// The repository as its reviewers' access is asked of: as if private, so
// that only a role it grants (as collaborator, team, organisation member
// or owner, which an organisation's two-factor rule holds back) counts,
// never the read access a public repository gives anyone.
export function reviewerGrant(repo: RepoRecord): RepoRecord {
  return { ...repo, visibility: "private" };
}

export type Review =
  // Approved, and the run may now start: every environment of its group
  // that needs approval has it.
  | { readonly kind: "ready"; readonly deployment: DeploymentRecord }
  // Approved; others in the group still wait.
  | { readonly kind: "approved"; readonly deployment: DeploymentRecord }
  | { readonly kind: "rejected"; readonly deployment: DeploymentRecord };

// A decision on a held deployment. Approving needs a reviewer of that
// deployment's environment; approving one already approved changes
// nothing but answers "ready" again when the group is, so a run whose
// start failed (ore-ci or the catalog unreachable) can be started by
// approving again. Rejecting needs a reviewer of any environment of the
// group that requires approval, or a repository admin (who can so clear a
// run nobody can approve any more), and rejects the whole group: the run
// never starts.
export async function review(
  catalog: Catalog,
  repo: RepoRecord,
  id: string,
  reviewer: string,
  approve: boolean,
  admin: boolean,
): Promise<Review> {
  const environments = await catalog.listEnvironments(repo);
  const login = reviewer.toLowerCase();
  // Whose each login is: an agent counts as its owner, so that neither
  // approves a run the other started. Looked up beforehand for the group
  // as it stands; a login missing here (or gone) stands for itself.
  const parties = new Map<string, string>();
  const party = (who: string) =>
    parties.get(who.toLowerCase()) ?? who.toLowerCase();
  const known = await catalog.listDeployments(repo);
  const group0 = known.find((entry) => entry.id === id)?.group;
  const logins = new Set([login]);
  for (const entry of known)
    if (entry.group === group0) {
      logins.add(entry.by.toLowerCase());
      if (entry.reviewedBy !== undefined)
        logins.add(entry.reviewedBy.toLowerCase());
    }
  await Promise.all(
    [...logins].map(async (who) => {
      const user = await catalog.getUser(who);
      parties.set(who, (user === null ? who : partyOf(user)).toLowerCase());
    }),
  );
  // The approvals given earlier (by entry and time: one given again now
  // is new) whose reviewer has since lost their
  // standing (gone, suspended, no role on the repository, held back by
  // two-factor, or revoked their tokens since approving): looked up
  // beforehand like the parties. The reviewer deciding now was checked
  // by the caller.
  const lapsed = new Set<string>();
  await Promise.all(
    known
      .filter(
        (entry) =>
          entry.group === group0 &&
          entry.state === "approved" &&
          entry.reviewedBy !== undefined,
      )
      .map(async (entry) => {
        if (
          (await standingProblem(
            catalog,
            reviewerGrant(repo),
            entry.reviewedBy as string,
            entry.reviewedAt ?? entry.at,
            "read",
            { who: "the reviewer" },
          )) !== null
        )
          lapsed.add(`${entry.id} ${entry.reviewedAt ?? ""}`);
      }),
  );
  // An approval counts while its reviewer still reviews the environment,
  // still has their standing, and the environment's rule against
  // self-review still lets them.
  const approvalStands = (entry: DeploymentRecord): boolean => {
    const environment = environmentOf(environments, entry.environment);
    const by = entry.reviewedBy?.toLowerCase();
    return (
      entry.state === "approved" &&
      by !== undefined &&
      !lapsed.has(`${entry.id} ${entry.reviewedAt ?? ""}`) &&
      environment?.reviewers.includes(by) === true &&
      !(environment.preventSelfReview === true && party(by) === party(entry.by))
    );
  };
  let result: Review | undefined;
  await catalog.updateDeployments(repo, (current) => {
    // Set afresh on each attempt: a retried change sees what the last
    // attempt wrote.
    result = undefined;
    const target = current.find((entry) => entry.id === id);
    if (target === undefined)
      throw new HttpError("not_found", "deployment not found");
    const reviews = (entry: DeploymentRecord) =>
      environmentOf(environments, entry.environment)?.reviewers.includes(
        login,
      ) === true;
    const group = current.filter((entry) => entry.group === target.group);
    if (approve) {
      if (target.state !== "waiting" && target.state !== "approved")
        throw new HttpError("conflict", `the deployment is ${target.state}`);
      if (!reviews(target))
        throw new HttpError(
          "forbidden",
          `only a reviewer of the environment ${target.environment} may approve this deployment`,
        );
      if (
        environmentOf(environments, target.environment)?.preventSelfReview ===
          true &&
        party(target.by) === party(login)
      )
        throw new HttpError(
          "forbidden",
          `the environment ${target.environment} does not let whoever started a run approve it`,
        );
      const deployment: DeploymentRecord =
        target.state === "approved" && approvalStands(target)
          ? target
          : {
              ...target,
              state: "approved",
              reviewedBy: reviewer,
              reviewedAt: new Date().toISOString(),
            };
      const decided = group.map((entry) =>
        entry.id === id ? deployment : entry,
      );
      // Every environment the run deploys to must still have its entry,
      // approved or not needing approval.
      const ready = target.request.environments.every((name) => {
        const entry = decided.find((each) => each.environment === name);
        return (
          entry !== undefined &&
          (approvalStands(entry) ||
            (entry.state === "waiting" &&
              !needsReview(environmentOf(environments, name))))
        );
      });
      result = { kind: ready ? "ready" : "approved", deployment };
      return deployment === target
        ? null
        : current.map((entry) => (entry.id === id ? deployment : entry));
    }
    if (!isPendingDeployment(target))
      throw new HttpError("conflict", `the deployment is ${target.state}`);
    if (!admin && !group.some(reviews))
      throw new HttpError(
        "forbidden",
        `only a reviewer of the run's environments, or an admin, may reject this deployment`,
      );
    const at = new Date().toISOString();
    const next = current.map((entry) =>
      entry.group === target.group && isPendingDeployment(entry)
        ? {
            ...entry,
            state: "rejected" as const,
            reviewedBy: reviewer,
            reviewedAt: at,
          }
        : entry,
    );
    const deployment = next.find((entry) => entry.id === id);
    if (deployment === undefined) return null;
    result = { kind: "rejected", deployment };
    return next;
  });
  if (result === undefined)
    throw new HttpError("not_found", "deployment not found");
  return result;
}

// The run record that stands for a run held for approval.
export function waitingRun(
  base: Omit<CiRunRecord, "id" | "waiting">,
  group: string,
): CiRunRecord {
  return { ...base, id: null, waiting: group };
}

export function logReview(
  logger: RequestLogger,
  repo: RepoRecord,
  outcome: Review,
): void {
  logger.info("ci.deployment_reviewed", {
    owner: repo.owner,
    repo: repo.name,
    environment: outcome.deployment.environment,
    deployment: outcome.deployment.id,
    outcome: outcome.kind,
  });
}
