// ore-ci's HTTP surface, reached only through ore's service binding (the
// Worker has no route and no workers.dev address). The handler is written
// against small interfaces so the tests can drive it without Workflows or
// containers; src/index.ts supplies the real bindings.

import {
  CI_ENV_NAME,
  CI_ENV_VALUE,
  CI_ENVIRONMENT_NAME,
  CI_MATRIX_VALUE,
  CI_RUN_ID,
  CI_RUN_KEY,
  CI_STEP_NAME,
  isValidOutputPath,
  isValidSecretName,
  MAX_CI_ENV_ENTRIES,
  MAX_CI_INPUTS,
  MAX_CI_MATRIX_KEYS,
  MAX_CI_OUTPUT_PATHS,
  MAX_CI_REPORT_PATHS,
  MAX_CI_STEP_SECRETS,
  MAX_CI_CACHE_PATHS,
  MAX_CI_RUN_CHARS,
  MAX_CI_STEPS,
  MAX_CI_TIMEOUT_MINUTES,
  MAX_STATUS_IDS,
  type CiRunStatus,
  type CiRunSummary,
  type CiRestartResponse,
  type CiRunView,
  type CiStartRequest,
  type CiStartResponse,
} from "../../src/ci/contract";
import { planSteps } from "../../src/ci/plan";
import {
  carryPasses,
  failureText,
  listStepsWithOutputs,
  markRestart,
  readStepLog,
  readResult,
  readStepOutput,
  readStepReport,
  type RecordBucket,
} from "./records";

// The instance state Workflows reports (InstanceStatus["status"]).
export type WorkflowState =
  | "queued"
  | "running"
  | "paused"
  | "errored"
  | "terminated"
  | "complete"
  | "waiting"
  | "waitingForPause"
  | "rollingBack"
  | "unknown";

export interface RunInstance {
  status(): Promise<{ status: WorkflowState; error?: { message: string } }>;
  restart(): Promise<void>;
  terminate(): Promise<void>;
}

export interface ApiDeps {
  readonly bucket: RecordBucket;
  // Starts the run for a commit, or finds the one that exists.
  start(request: CiStartRequest): Promise<CiStartResponse>;
  // The instance for a run id, or null when Workflows does not know it.
  instance(id: string): Promise<RunInstance | null>;
}

export async function handle(
  request: Request,
  deps: ApiDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((part) => part.length > 0);
  try {
    if (parts[0] !== "runs") return error(404, "no such route");
    if (parts.length === 1 && request.method === "POST")
      return json(await deps.start(parseStart(await request.json())), 202);
    if (parts.length === 2 && parts[1] === "status") {
      if (request.method !== "POST") return error(405, "POST only");
      return json({ runs: await statuses(deps, await request.json()) });
    }
    const id = parts[1];
    if (id === undefined || !CI_RUN_ID.test(id))
      return error(404, "no such run");
    if (parts.length === 2 && request.method === "GET") {
      const summary = await summarize(deps, id);
      if (summary === null) return error(404, "no such run");
      const steps = await listStepsWithOutputs(deps.bucket, id);
      const view: CiRunView = {
        ...summary,
        // A cancelled run's steps that were running never finish.
        steps:
          summary.status === "cancelled"
            ? steps.map((step) =>
                step.status === "running"
                  ? {
                      name: step.name,
                      status: "failed" as const,
                      startedAt: step.startedAt,
                      error: "cancelled",
                    }
                  : step,
              )
            : steps,
      };
      return json(view);
    }
    if (parts.length === 3 && parts[2] === "restart") {
      if (request.method !== "POST") return error(405, "POST only");
      const instance = await deps.instance(id);
      if (instance === null) return error(404, "no such run");
      // Restarting a run mid-step would leave that step's container
      // writing into the new attempt: only a finished run restarts.
      const status = runStatus((await instance.status()).status);
      if (status === "queued" || status === "running")
        return error(409, "the run has not finished");
      const failedOnly = await restartOptions(request);
      const at = new Date();
      // Only the failed steps: the passes recorded now are replayed.
      const carried = failedOnly
        ? await carryPasses(deps.bucket, id, at)
        : undefined;
      await instance.restart();
      await markRestart(deps.bucket, id, at);
      return json(
        {
          id,
          created: false,
          ...(carried !== undefined ? { carried } : {}),
        } satisfies CiRestartResponse,
        202,
      );
    }
    if (parts.length === 3 && parts[2] === "cancel") {
      if (request.method !== "POST") return error(405, "POST only");
      const instance = await deps.instance(id);
      if (instance === null) return error(404, "no such run");
      // Only a run that has not finished stops; Workflows ends the
      // instance, and a step's container stops on its own when its
      // command ends or times out.
      const status = runStatus((await instance.status()).status);
      if (status !== "queued" && status !== "running")
        return error(409, "the run has finished");
      await instance.terminate();
      return json({ id, status: "cancelled" }, 202);
    }
    if (parts.length === 5 && parts[2] === "steps" && parts[4] === "log") {
      const step = parts[3] ?? "";
      if (!CI_STEP_NAME.test(step)) return error(404, "no such step");
      const log = await readStepLog(deps.bucket, id, step);
      if (log === null) return error(404, "no log for that step");
      return new Response(log.text, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          // The step is still running: this is its output so far.
          ...(log.live ? { "x-ore-live": "true" } : {}),
        },
      });
    }
    if (parts.length === 5 && parts[2] === "steps" && parts[4] === "output") {
      const step = parts[3] ?? "";
      if (!CI_STEP_NAME.test(step)) return error(404, "no such step");
      const output = await readStepOutput(deps.bucket, id, step);
      if (output === null) return error(404, "no outputs for that step");
      return new Response(output.body, {
        headers: {
          "content-type": "application/gzip",
          "content-length": String(output.bytes),
        },
      });
    }
    if (parts.length === 5 && parts[2] === "steps" && parts[4] === "report") {
      const step = parts[3] ?? "";
      if (!CI_STEP_NAME.test(step)) return error(404, "no such step");
      const report = await readStepReport(deps.bucket, id, step);
      if (report === null) return error(404, "no test reports for that step");
      return new Response(report.body, {
        headers: {
          "content-type": "application/gzip",
          "content-length": String(report.bytes),
        },
      });
    }
    return error(404, "no such route");
  } catch (cause) {
    if (cause instanceof BadRequest) return error(400, cause.message);
    console.error(
      JSON.stringify({
        level: "error",
        event: "ci.api_failed",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    return error(500, "ore-ci failed");
  }
}

class BadRequest extends Error {}

// A restart's body: none, or { failedOnly: true } for only the failed
// steps.
async function restartOptions(request: Request): Promise<boolean> {
  const text = await request.text();
  if (text === "") return false;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest("malformed restart request");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new BadRequest("malformed restart request");
  const failedOnly: unknown = Reflect.get(body, "failedOnly");
  if (failedOnly !== undefined && typeof failedOnly !== "boolean")
    throw new BadRequest("malformed restart request");
  return failedOnly === true;
}

// The request is ore's, which validated the pipeline already; this is a
// second check at the boundary, not the place users see errors.
function parseStart(value: unknown): CiStartRequest {
  const body = value as Partial<CiStartRequest> | null;
  const text = (field: unknown) => typeof field === "string" && field !== "";
  if (
    body === null ||
    typeof body !== "object" ||
    !text(body.artifactsName) ||
    !text(body.owner) ||
    !text(body.name) ||
    !text(body.by) ||
    typeof body.sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(body.sha) ||
    typeof body.ref !== "string" ||
    !/^refs\/(heads|tags)\/./.test(body.ref) ||
    !Array.isArray(body.steps) ||
    body.steps.length === 0 ||
    body.steps.length > MAX_CI_STEPS
  )
    throw new BadRequest("malformed start request");
  const names = new Set<string>();
  for (const step of body.steps) {
    if (
      typeof step !== "object" ||
      step === null ||
      typeof step.name !== "string" ||
      !CI_STEP_NAME.test(step.name) ||
      names.has(step.name) ||
      typeof step.run !== "string" ||
      step.run === "" ||
      step.run.length > MAX_CI_RUN_CHARS ||
      typeof step.timeoutMinutes !== "number" ||
      !Number.isInteger(step.timeoutMinutes) ||
      step.timeoutMinutes < 1 ||
      step.timeoutMinutes > MAX_CI_TIMEOUT_MINUTES ||
      (step.cache !== undefined &&
        (!Array.isArray(step.cache) ||
          step.cache.length === 0 ||
          step.cache.length > MAX_CI_CACHE_PATHS ||
          !step.cache.every(
            (path: unknown) => typeof path === "string" && path !== "",
          ))) ||
      (step.secrets !== undefined &&
        (!Array.isArray(step.secrets) ||
          step.secrets.length === 0 ||
          step.secrets.length > MAX_CI_STEP_SECRETS ||
          !step.secrets.every(
            (name: unknown) =>
              typeof name === "string" && isValidSecretName(name),
          ) ||
          body.secrets === undefined)) ||
      (step.sourceControl !== undefined &&
        typeof step.sourceControl !== "boolean") ||
      (step.fresh !== undefined && typeof step.fresh !== "boolean") ||
      (step.environment !== undefined &&
        (typeof step.environment !== "string" ||
          !CI_ENVIRONMENT_NAME.test(step.environment))) ||
      (step.needs !== undefined &&
        (!Array.isArray(step.needs) ||
          !step.needs.every((need: unknown) => typeof need === "string"))) ||
      (step.env !== undefined &&
        (typeof step.env !== "object" ||
          step.env === null ||
          Array.isArray(step.env) ||
          Object.keys(step.env).length > MAX_CI_ENV_ENTRIES ||
          Object.keys(step.env).filter((name) => name.startsWith("MATRIX_"))
            .length > MAX_CI_MATRIX_KEYS ||
          Object.keys(step.env).filter((name) => name.startsWith("INPUT_"))
            .length > MAX_CI_INPUTS ||
          !Object.entries(step.env).every(
            ([name, value]) =>
              CI_ENV_NAME.test(name) &&
              typeof value === "string" &&
              CI_ENV_VALUE.test(value) &&
              (!name.startsWith("MATRIX_") || CI_MATRIX_VALUE.test(value)),
          ))) ||
      (step.outputs !== undefined &&
        (!Array.isArray(step.outputs) ||
          step.outputs.length === 0 ||
          step.outputs.length > MAX_CI_OUTPUT_PATHS ||
          step.cache !== undefined ||
          step.secrets !== undefined ||
          !step.outputs.every(
            (path: unknown) =>
              typeof path === "string" && isValidOutputPath(path),
          ))) ||
      (step.reports !== undefined &&
        (!Array.isArray(step.reports) ||
          step.reports.length === 0 ||
          step.reports.length > MAX_CI_REPORT_PATHS ||
          step.secrets !== undefined ||
          !step.reports.every(
            (path: unknown) =>
              typeof path === "string" && isValidOutputPath(path),
          )))
    )
      throw new BadRequest("malformed step in start request");
    names.add(step.name);
  }
  const plan = planSteps(body.steps);
  if (!plan.ok) throw new BadRequest(`steps cannot run: ${plan.error}`);
  if (
    body.key !== undefined &&
    (typeof body.key !== "string" || !CI_RUN_KEY.test(body.key))
  )
    throw new BadRequest("malformed key in start request");
  if (
    body.secrets !== undefined &&
    (typeof body.secrets !== "object" ||
      body.secrets === null ||
      typeof body.secrets.iv !== "string" ||
      typeof body.secrets.data !== "string")
  )
    throw new BadRequest("malformed secrets in start request");
  return body as CiStartRequest;
}

async function statuses(
  deps: ApiDeps,
  value: unknown,
): Promise<CiRunSummary[]> {
  const ids = (value as { ids?: unknown } | null)?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_STATUS_IDS ||
    !ids.every((id) => typeof id === "string" && CI_RUN_ID.test(id))
  )
    throw new BadRequest(`ids must be up to ${MAX_STATUS_IDS} run ids`);
  const found = await Promise.all(
    ids.map(
      async (id: string) =>
        (await summarize(deps, id)) ?? { id, status: "unknown" as const },
    ),
  );
  return found;
}

async function summarize(
  deps: ApiDeps,
  id: string,
): Promise<CiRunSummary | null> {
  const instance = await deps.instance(id);
  if (instance === null) return null;
  const state = await instance.status();
  let status = runStatus(state.status);
  // Redacted and cut as the pipeline's own reason is.
  let error =
    state.error?.message === undefined || state.error.message === ""
      ? undefined
      : failureText(state.error.message);
  // The pipeline has reported its result and is finishing: that is the
  // status (ore asks the moment the report reaches it). Its reason stands
  // in when the instance has none of its own.
  if (status === "running" || (status === "failed" && error === undefined)) {
    const result = await readResult(deps.bucket, id);
    if (result !== null) {
      if (status === "running") status = result.status;
      error ??= result.error;
    }
  }
  return status === "failed" && error !== undefined
    ? { id, status, error }
    : { id, status };
}

export function runStatus(state: WorkflowState): CiRunStatus {
  switch (state) {
    case "complete":
      return "passed";
    case "errored":
      return "failed";
    case "terminated":
      return "cancelled";
    case "queued":
      return "queued";
    case "running":
    case "waiting":
    case "paused":
    case "waitingForPause":
    // Workflows reports a compensating rollback before the final state.
    case "rollingBack":
      return "running";
    case "unknown":
      return "unknown";
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, reason: string): Response {
  return json({ error: reason }, status);
}
