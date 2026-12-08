// The Workflow instance id of a run: derived from the namespace, the
// repository, the commit, whether the ref is a branch or a tag, and the
// steps the run executes. So:
//
// - a second push of the same commit to a branch that runs the same steps
//   (or a redelivered event) finds the first run instead of starting one;
// - tagging a commit that ran on a branch starts the tag's own run;
// - a ref whose pipeline runs different steps for the same commit (main,
//   where a deploy step with secrets runs, after a topic branch that ran
//   only the tests) gets its own run, so the deploy is never skipped.

import type { CiStepSpec } from "../../src/ci/contract";

export type RunKind = "branch" | "tag";

export function runKind(ref: string): RunKind {
  return ref.startsWith("refs/tags/") ? "tag" : "branch";
}

export async function runId(
  namespace: string,
  artifactsName: string,
  sha: string,
  kind: RunKind,
  steps: readonly CiStepSpec[],
  // Extra identity for runs that are not one per commit (a mirror run is
  // one per push).
  key?: string,
): Promise<string> {
  // Everything that changes what a step does, in a fixed order.
  const shape = steps.map((step) => [
    step.name,
    step.run,
    step.timeoutMinutes,
    step.cache ?? [],
    step.secrets ?? [],
    step.sourceControl === true,
    step.fresh === true,
    step.needs ?? null,
    // Appended only when present, so runs without them keep their ids. A
    // step with env but no outputs is told apart by the value's shape.
    ...(step.outputs === undefined ? [] : [step.outputs]),
    ...(step.env === undefined
      ? []
      : [Object.entries(step.env).sort(([a], [b]) => (a < b ? -1 : 1))]),
    // An object, unlike the arrays before it, so it is told apart from
    // them.
    ...(step.environment === undefined
      ? []
      : [{ environment: step.environment }]),
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify(
        key === undefined
          ? [namespace, artifactsName, sha, kind, shape]
          : [namespace, artifactsName, sha, kind, shape, key],
      ),
    ),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `ci-ore-${hex.slice(0, 48)}`;
}
