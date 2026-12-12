// ore's side of the service binding to ore-ci (see contract.ts). Every
// failure to reach ore-ci, or an answer ore-ci should never give, becomes
// a 502 for the API; the trigger catches it and records the run as not
// started.

import { HttpError } from "../errors";
import type {
  CiRestartResponse,
  CiRunSummary,
  CiRunView,
  CiStartRequest,
  CiStartResponse,
} from "./contract";

// ore-ci is optional: an install without it has no CI binding. The
// generated Env says required, because this repository's config binds it;
// every reader goes through ciBinding, whose CiBindings types it optional
// (test/ci-disabled.test.ts checks nothing else reads it). With CI off,
// pushes start no runs, the CI routes answer ci_disabled, the web UI
// hides CI and the status page skips its check (docs/how-it-works.md,
// "Without ore-ci").
export interface CiBindings {
  readonly CI?: Fetcher | undefined;
}

export function ciBinding(env: CiBindings): Fetcher | undefined {
  return env.CI;
}

export function ciEnabled(env: CiBindings): boolean {
  return ciBinding(env) !== undefined;
}

export const CI_DISABLED_REASON =
  "CI is not set up on this install: it has no ore-ci";

export function ciDisabledError(
  reason: string = CI_DISABLED_REASON,
): HttpError {
  return new HttpError("conflict", reason, {}, undefined, "ci_disabled");
}

// A client for ore-ci, or ci_disabled when this install has none.
export function ciClient(env: CiBindings): CiClient {
  const binding = ciBinding(env);
  if (binding === undefined) throw ciDisabledError();
  return new CiClient(binding);
}

export class CiClient {
  readonly #fetcher: Fetcher;

  constructor(fetcher: Fetcher) {
    this.#fetcher = fetcher;
  }

  async start(request: CiStartRequest): Promise<CiStartResponse> {
    const response = await this.#call("POST", "/runs", request);
    return (await expectOk(response, "start a run")).json();
  }

  // Statuses for the given run ids; an id ore-ci does not know is
  // "unknown". At most MAX_STATUS_IDS ids per call.
  async statuses(ids: readonly string[]): Promise<Map<string, CiRunSummary>> {
    if (ids.length === 0) return new Map();
    const response = await this.#call("POST", "/runs/status", { ids });
    const body: { runs: CiRunSummary[] } = await (
      await expectOk(response, "read run statuses")
    ).json();
    return new Map(body.runs.map((run) => [run.id, run]));
  }

  async run(id: string): Promise<CiRunView | null> {
    const response = await this.#call("GET", `/runs/${id}`);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    return (await expectOk(response, "read a run")).json();
  }

  // `live` when the step is still running and this is its output so far.
  async log(
    id: string,
    step: string,
  ): Promise<{ text: string; live: boolean } | null> {
    const response = await this.#call(
      "GET",
      `/runs/${id}/steps/${encodeURIComponent(step)}/log`,
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const ok = await expectOk(response, "read a step log");
    return {
      text: await ok.text(),
      live: ok.headers.get("x-ore-live") === "true",
    };
  }

  // A step's outputs, streamed through, or null when it kept none.
  async output(id: string, step: string): Promise<Response | null> {
    const response = await this.#call(
      "GET",
      `/runs/${id}/steps/${encodeURIComponent(step)}/output`,
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    return expectOk(response, "read a step's outputs");
  }

  // A step's packed test reports, streamed through, or null when it kept
  // none.
  async report(id: string, step: string): Promise<Response | null> {
    const response = await this.#call(
      "GET",
      `/runs/${id}/steps/${encodeURIComponent(step)}/report`,
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    return expectOk(response, "read a step's test reports");
  }

  // Restarts a finished run. With `failedOnly`, the passed steps ore-ci
  // recorded are replayed rather than run (`carried` names them); an
  // ore-ci that predates it carries none.
  async restart(
    id: string,
    failedOnly = false,
  ): Promise<{ carried: readonly string[] }> {
    const response = await this.#call(
      "POST",
      `/runs/${id}/restart`,
      failedOnly ? { failedOnly: true } : undefined,
    );
    if (response.status === 409) {
      await response.body?.cancel();
      throw new HttpError(
        "conflict",
        "the run has not finished; re-run it once it has",
      );
    }
    if (response.status === 404) {
      await response.body?.cancel();
      throw new HttpError("not_found", "run not found");
    }
    const body: CiRestartResponse = await (
      await expectOk(response, "restart a run")
    ).json();
    return { carried: failedOnly ? (body.carried ?? []) : [] };
  }

  // Stops a queued or running run. False when it had already finished.
  async cancel(id: string): Promise<boolean> {
    const response = await this.#call("POST", `/runs/${id}/cancel`);
    if (response.status === 409) {
      await response.body?.cancel();
      return false;
    }
    if (response.status === 404) {
      await response.body?.cancel();
      throw new HttpError("not_found", "run not found");
    }
    await (await expectOk(response, "cancel a run")).body?.cancel();
    return true;
  }

  async #call(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await this.#fetcher.fetch(`https://ore-ci${path}`, {
        method,
        ...(body !== undefined
          ? {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }
          : {}),
      });
    } catch (error) {
      throw new HttpError(
        "upstream_error",
        "CI is unavailable",
        {},
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

async function expectOk(response: Response, action: string): Promise<Response> {
  if (response.ok) return response;
  const detail = await response.text().catch(() => "");
  throw new HttpError(
    "upstream_error",
    "CI is unavailable",
    {},
    `ore-ci could not ${action}: ${response.status} ${detail.slice(0, 200)}`,
  );
}
