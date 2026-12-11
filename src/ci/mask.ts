// Masking a run's secrets in what ore serves of it, beside the masking
// ore-ci already does. @cloudflare/ci replaces each value of a step's own
// environment with [REDACTED] in the output it reports, and ore-ci cuts
// presigned signatures (ci/src/records.ts). That leaves a value one step
// left in the workspace for a later step to print (a secret written to a
// file, then a step that cats it): the later step never had the value in
// its environment. So for a run that received secrets (`sealed`), ore
// masks every secret of the repository and its environments, as they are
// now, in the step logs, failure messages and test results it serves,
// before paging, so no page boundary splits a value out of the mask.
//
// A value rotated since the run is no longer known: the masking in
// ore-ci, at the time, is what covers a step's own secrets.

import type { Catalog } from "../catalog/catalog";
import type { CiRunRecord, RepoRef } from "../catalog/model";
import { open } from "./sealed";
import { catalogContext, environmentContext } from "./secrets";

export type Mask = (text: string) => string;

export const MASKED = "[REDACTED]";

const unmasked: Mask = (text) => text;

// Masks the given values in text, longest first (as @cloudflare/ci does).
export function maskWith(values: readonly string[]): Mask {
  const sorted = [...new Set(values.filter((value) => value !== ""))].sort(
    (a, b) => b.length - a.length,
  );
  if (sorted.length === 0) return unmasked;
  return (text) => {
    let masked = text;
    for (const value of sorted) masked = masked.split(value).join(MASKED);
    return masked;
  };
}

// The mask for one run: identity unless it received secrets.
export async function runMask(
  catalog: Catalog,
  master: string,
  repo: RepoRef,
  record: Pick<CiRunRecord, "sealed">,
): Promise<Mask> {
  if (record.sealed !== true) return unmasked;
  return maskWith(await storedValues(catalog, master, repo));
}

// Every secret value the repository and its environments hold. One that
// cannot be opened (another CI_SECRETS_KEY) no run received either.
async function storedValues(
  catalog: Catalog,
  master: string,
  repo: RepoRef,
): Promise<string[]> {
  const [index, environments] = await Promise.all([
    catalog.listCiSecrets(repo),
    catalog.listEnvironments(repo),
  ]);
  const sealed = [
    ...(await catalog.readCiSecrets(repo, Object.keys(index))),
  ].map(([name, value]) => ({ value, context: catalogContext(repo, name) }));
  const perEnvironment = await Promise.all(
    Object.entries(environments).map(async ([environment, config]) => {
      const names = Object.keys(config.secrets);
      if (names.length === 0) return [];
      const read = await catalog.readEnvironmentSecrets(
        repo,
        environment,
        names,
      );
      return [...read].map(([name, value]) => ({
        value,
        context: environmentContext(repo, environment, name),
      }));
    }),
  );
  sealed.push(...perEnvironment.flat());
  const values = await Promise.all(
    sealed.map(({ value, context }) =>
      open(master, "catalog", value, context).catch(() => ""),
    ),
  );
  return values.filter((value) => value !== "");
}
