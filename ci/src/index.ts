// ore-ci: runs repository pipelines for ore. ore calls the routes in
// src/api.ts over a service binding; the Workflow (src/pipeline.ts) and
// the Sandbox container class (src/sandbox.ts) are exported for the
// runtime.

import { CiSandbox } from "./sandbox";
import type { CiStartRequest, CiStartResponse } from "../../src/ci/contract";
import { handle, type RunInstance } from "./api";
import { runId, runKind } from "./run-id";
import type { OreParams } from "./pipeline";

export { CiSandbox };
export { OreCI } from "./pipeline";

// Workflows' code for an id that is already in use.
const ID_IN_USE = 10405;

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, {
      bucket: env.BACKUP_BUCKET,
      start: (run) => start(env, run),
      instance: (id) => instance(env, id),
    });
  },
} satisfies ExportedHandler<Env>;

async function start(env: Env, run: CiStartRequest): Promise<CiStartResponse> {
  const id = await runId(
    env.ARTIFACTS_NAMESPACE,
    run.artifactsName,
    run.sha,
    runKind(run.ref),
    run.steps,
    run.key,
  );
  const tag = run.ref.startsWith("refs/tags/");
  const short = run.ref.replace(/^refs\/(heads|tags)\//, "");
  const params: OreParams = {
    provider: "cloudflare-artifacts",
    providerData: { namespace: env.ARTIFACTS_NAMESPACE },
    event: { type: tag ? "tag" : "push" },
    // @cloudflare/ci's Artifacts provider identifies a repository by its
    // namespace and Artifacts name.
    owner: env.ARTIFACTS_NAMESPACE,
    repo: run.artifactsName,
    sha: run.sha,
    remote: "cloudflare",
    trigger: tag ? "tag" : "push",
    ref: run.ref,
    ...(tag ? { tag: short } : { branch: short }),
    actor: run.by,
    ore: {
      owner: run.owner,
      name: run.name,
      by: run.by,
      steps: run.steps,
      ...(run.secrets !== undefined ? { secrets: run.secrets } : {}),
    },
  };
  const result = await env.CI_WORKFLOW.createBatch({
    instances: [{ id, params }],
  });
  const failure = result.errors[0];
  if (failure === undefined) return { id, created: true };
  if (failure.code === ID_IN_USE) return { id, created: false };
  throw new Error(`could not start run ${id}: ${failure.message}`);
}

async function instance(env: Env, id: string): Promise<RunInstance | null> {
  try {
    return await env.CI_WORKFLOW.get(id);
  } catch (error) {
    // An id Workflows does not know (never created, or past its retention)
    // rejects with "instance.not_found". Anything else is a failure to
    // report, not a missing run.
    if (error instanceof Error && error.message.includes("instance.not_found"))
      return null;
    throw error;
  }
}
