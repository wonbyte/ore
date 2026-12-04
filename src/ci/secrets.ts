// Repository secrets for CI. A secret is set by a repository admin,
// stored sealed in the catalog, and handed only to the steps that name it,
// in runs for refs that only admins can change.
//
// That last rule is the security model. A pipeline runs whatever code the
// pushed commit holds, so anyone who can push to a ref can make a step
// print or send away the secrets it receives. Secrets therefore go only to
// runs for a branch or tag that a rule restricts to admins (requiredRole
// "admin"): the people who can change that code are the people who can
// read and change the secrets anyway. A run for any other ref that has a
// step naming a secret is not started, and says why.

import type { Catalog } from "../catalog/catalog";
import { repoHome, type RepoRef } from "../catalog/model";
import type { BranchRules } from "../git/policy";
import { branchPatternMatches, tagPatternMatches } from "../git/refs";
import type { CiStepSpec } from "./contract";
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

// The secrets a run's steps name, opened from the catalog and sealed for
// ore-ci. Refused, with the reason recorded on the run, when the ref may
// not have secrets or a named secret is not set.
export async function sealRunSecrets(
  catalog: Catalog,
  master: string,
  repo: RepoRef & { readonly artifactsName: string },
  steps: readonly CiStepSpec[],
  ref: string,
  sha: string,
): Promise<RunSecrets> {
  const names = secretNamesOf(steps);
  if (names.length === 0) return { ok: true };
  const rules = await catalog.getBranchRules(repo);
  if (!secretsAllowedFor(rules, ref))
    return {
      ok: false,
      error: `steps use secrets (${names.join(", ")}), which only runs for refs that a rule restricts to admins receive`,
    };
  return sealSecrets(catalog, master, repo, names, ref, sha);
}

// The named secrets, opened from the catalog and sealed for one run, with
// no check of which ref may have them. Only for steps ore writes itself
// (the mirror), whose command no pushed commit can change.
export async function sealSecrets(
  catalog: Catalog,
  master: string,
  repo: RepoRef & { readonly artifactsName: string },
  names: readonly string[],
  ref: string,
  sha: string,
): Promise<RunSecrets> {
  const stored = await catalog.readCiSecrets(repo, names);
  const missing = names.filter((name) => !stored.has(name));
  if (missing.length > 0)
    return {
      ok: false,
      error: `secrets not set for this repository: ${missing.join(", ")}`,
    };
  const values: Record<string, string> = {};
  const unreadable: string[] = [];
  for (const name of names) {
    try {
      values[name] = await open(
        master,
        "catalog",
        stored.get(name) as Sealed,
        catalogContext(repo, name),
      );
    } catch {
      // Sealed under another CI_SECRETS_KEY, or damaged: the run is not
      // started and says which secrets to set again.
      unreadable.push(name);
    }
  }
  if (unreadable.length > 0)
    return {
      ok: false,
      error: `secrets could not be decrypted (was CI_SECRETS_KEY changed?); set them again: ${unreadable.join(", ")}`,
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
