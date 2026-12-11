// Repository secrets for CI. A secret is set by a repository admin,
// stored sealed in the catalog, and handed only to the steps that name it,
// in runs for refs that only admins can change.
//
// That last rule is the security model. A pipeline runs whatever code the
// pushed commit holds, so anyone who can push to a ref can make a step
// print or send away the secrets it receives. Secrets therefore go only to
// runs for a branch or tag that a rule restricts to admins (requiredRole
// "admin"): the people who can change that code are the people who can
// read and change the secrets anyway. A commit that was already on the
// ref when a rule first restricted it to admins is held back
// (SecretHold): a writer may have put it there. A run for any other ref that has a
// step naming a secret is not started, and says why. A deployment
// environment that requires approval is the one other way: see
// sealRunSecrets.

import type { Catalog } from "../catalog/catalog";
import {
  environmentOf,
  repoHome,
  type EnvironmentIndex,
  type RepoRef,
} from "../catalog/model";
import type { BranchRules } from "../git/policy";
import { branchPatternMatches, tagPatternMatches } from "../git/refs";
import { secretKey, type CiStepSpec } from "./contract";
import { open, runSecretsContext, seal, type Sealed } from "./sealed";

// The additional data for a secret at rest: its repository incarnation and
// its name, so a sealed value cannot be replayed under another. Bound to
// its home, which a rename or transfer does not change.
export function catalogContext(repo: RepoRef, name: string): string {
  return `catalog\n${repoHome(repo)}\n${repo.generation}\n${name}`;
}

// Whether runs for `ref` may receive secrets: some rule that matches it
// requires admin.
export function secretsAllowedFor(rules: BranchRules, ref: string): boolean {
  if (ref.startsWith("refs/heads/"))
    return rules.rules.some(
      (rule) =>
        rule.requiredRole === "admin" &&
        branchPatternMatches(rule.pattern, ref),
    );
  if (ref.startsWith("refs/tags/"))
    return (rules.tagRules ?? []).some(
      (rule) =>
        rule.requiredRole === "admin" && tagPatternMatches(rule.pattern, ref),
    );
  return false;
}

export function secretNamesOf(steps: readonly CiStepSpec[]): string[] {
  return [...new Set(steps.flatMap((step) => step.secrets ?? []))].sort();
}

export type RunSecrets =
  | { readonly ok: true; readonly sealed?: Sealed }
  | { readonly ok: false; readonly error: string };

// The additional data for an environment's secret at rest.
export function environmentContext(
  repo: RepoRef,
  environment: string,
  name: string,
): string {
  return `environment\n${repoHome(repo)}\n${repo.generation}\n${environment}\n${name}`;
}

// One secret a run's step receives: where it goes in the run's opened
// secrets (secretKey) and where it is stored.
interface Wanted {
  readonly key: string;
  readonly name: string;
  readonly environment?: string;
}

// The secrets a run's steps name, opened from the catalog and sealed for
// ore-ci. Refused, with the reason recorded on the run, when the ref may
// not have them or a named secret is not set.
//
// A step deploying to an environment gets each secret from the
// environment when it has one of that name, else from the repository.
// The repository's go only to refs that a rule restricts to admins. An
// environment's go there too, and also to any ref the environment takes
// when it requires approval: a reviewer then decides, for this commit,
// that its code may have them (the run waits for that before it gets
// here; src/ci/environments.ts).
export async function sealRunSecrets(
  catalog: Catalog,
  master: string,
  repo: RepoRef & { readonly artifactsName: string },
  steps: readonly CiStepSpec[],
  ref: string,
  sha: string,
  environments: EnvironmentIndex = {},
): Promise<RunSecrets> {
  const plan = await planRunSecrets(
    catalog,
    repo,
    steps,
    ref,
    sha,
    environments,
  );
  if (!plan.ok) return plan;
  if (plan.wanted.length === 0) return { ok: true };
  return openAndSeal(catalog, master, repo, plan.wanted, ref, sha);
}

// Which secrets a run's steps get and from where, or why the ref may not
// have them: checked before a run is held for approval too, so a run its
// secrets would refuse never asks a reviewer.
export async function planRunSecrets(
  catalog: Catalog,
  repo: RepoRef,
  steps: readonly CiStepSpec[],
  ref: string,
  sha: string,
  environments: EnvironmentIndex,
): Promise<
  | { readonly ok: true; readonly wanted: readonly Wanted[] }
  | { readonly ok: false; readonly error: string }
> {
  const wanted = new Map<string, Wanted>();
  for (const step of steps)
    for (const name of step.secrets ?? []) {
      const config =
        step.environment === undefined
          ? undefined
          : environmentOf(environments, step.environment);
      const environment =
        config !== undefined && Object.hasOwn(config.secrets, name)
          ? step.environment
          : undefined;
      const key = secretKey(step.environment, name);
      wanted.set(
        key,
        environment === undefined ? { key, name } : { key, name, environment },
      );
    }
  let rules: BranchRules | null = null;
  let held: boolean | null = null;
  const refused: string[] = [];
  for (const entry of wanted.values()) {
    if (
      entry.environment !== undefined &&
      (environmentOf(environments, entry.environment)?.reviewers.length ?? 0) >
        0
    )
      continue;
    rules ??= await catalog.getBranchRules(repo);
    if (!secretsAllowedFor(rules, ref)) {
      refused.push(entry.name);
      continue;
    }
    // A commit a writer may have put there before the rule did.
    held ??= (await catalog.getSecretHolds(repo)).some(
      (hold) => hold.ref === ref && hold.sha === sha,
    );
    if (held)
      return {
        ok: false,
        error: `steps use secrets, but ${sha.slice(0, 12)} was at ${ref} before a rule restricted it to admins, so a writer may have put it there: its runs receive secrets once an admin puts another commit there`,
      };
  }
  if (refused.length > 0)
    return {
      ok: false,
      error: `steps use secrets (${[...new Set(refused)].sort().join(", ")}), which only runs for refs that a rule restricts to admins receive, or, from an environment, runs a reviewer approved`,
    };
  return { ok: true, wanted: [...wanted.values()] };
}

// The named repository secrets, opened from the catalog and sealed for one
// run, with no check of which ref may have them. Only for steps ore writes
// itself (the mirror), whose command no pushed commit can change.
export async function sealSecrets(
  catalog: Catalog,
  master: string,
  repo: RepoRef & { readonly artifactsName: string },
  names: readonly string[],
  ref: string,
  sha: string,
): Promise<RunSecrets> {
  return openAndSeal(
    catalog,
    master,
    repo,
    names.map((name) => ({ key: name, name })),
    ref,
    sha,
  );
}

async function openAndSeal(
  catalog: Catalog,
  master: string,
  repo: RepoRef & { readonly artifactsName: string },
  wanted: readonly Wanted[],
  ref: string,
  sha: string,
): Promise<RunSecrets> {
  const fromRepo = wanted.filter((entry) => entry.environment === undefined);
  const stored = await catalog.readCiSecrets(repo, [
    ...new Set(fromRepo.map((entry) => entry.name)),
  ]);
  const byEnvironment = new Map<string, Map<string, Sealed>>();
  for (const environment of new Set(
    wanted.flatMap((entry) =>
      entry.environment === undefined ? [] : [entry.environment],
    ),
  ))
    byEnvironment.set(
      environment,
      await catalog.readEnvironmentSecrets(
        repo,
        environment,
        wanted
          .filter((entry) => entry.environment === environment)
          .map((entry) => entry.name),
      ),
    );
  const missing: string[] = [];
  const unreadable: string[] = [];
  const values: Record<string, string> = {};
  for (const entry of wanted) {
    const sealed =
      entry.environment === undefined
        ? stored.get(entry.name)
        : byEnvironment.get(entry.environment)?.get(entry.name);
    if (sealed === undefined) {
      missing.push(entry.key);
      continue;
    }
    try {
      values[entry.key] = await open(
        master,
        "catalog",
        sealed,
        entry.environment === undefined
          ? catalogContext(repo, entry.name)
          : environmentContext(repo, entry.environment, entry.name),
      );
    } catch {
      // Sealed under another CI_SECRETS_KEY, or damaged: the run is not
      // started and says which secrets to set again.
      unreadable.push(entry.key);
    }
  }
  if (missing.length > 0)
    return {
      ok: false,
      error: `secrets not set for this repository: ${[...new Set(missing)].sort().join(", ")}`,
    };
  if (unreadable.length > 0)
    return {
      ok: false,
      error: `secrets could not be decrypted (was CI_SECRETS_KEY changed?); set them again: ${unreadable.sort().join(", ")}`,
    };
  return {
    ok: true,
    sealed: await seal(
      master,
      "run",
      JSON.stringify(values),
      runSecretsContext(repo.artifactsName, sha, ref),
    ),
  };
}
