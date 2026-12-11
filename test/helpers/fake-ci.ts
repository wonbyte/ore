// An in-memory stand-in for ore-ci's routes (src/ci/contract.ts), run in
// the Node side of the test process as a Miniflare service binding, so the
// Worker under test reaches it through env.CI as in production. Run ids
// are made exactly as ore-ci makes them.
//
// Tests steer it through routes of its own under /__test/:
//   GET  /__test/started            every start request, oldest first
//   POST /__test/runs/<id>          { status, error?, steps?, logs?, outputs?, reports? }
//   POST /__test/outage             { down, artifactsName } -> every route
//                                   touching that repository 503s. Scoped to
//                                   one repository because the fake is shared
//                                   by test files running in parallel.
//   GET  /__test/restarts/<id>      { count, last?: { failedOnly } }

import type {
  CiRunStatus,
  CiRunView,
  CiStartRequest,
  CiStepRecord,
} from "../../src/ci/contract";
import { CI_RUN_KEY } from "../../src/ci/contract";
import { runId, runKind } from "../../ci/src/run-id";

interface Run {
  artifactsName: string;
  status: CiRunStatus;
  error?: string;
  steps: CiStepRecord[];
  logs: Record<string, string>;
  // A step's outputs, as text standing in for the archive.
  outputs?: Record<string, string>;
  // A step's packed test reports, base64.
  reports?: Record<string, string>;
  restarts: number;
  lastRestart?: { failedOnly: boolean };
}

export class FakeCi {
  readonly #runs = new Map<string, Run>();
  readonly #started: CiStartRequest[] = [];
  readonly #down = new Set<string>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part.length > 0);
    if (parts[0] === "__test") return this.#control(request, parts);
    if (parts[0] !== "runs") return json({ error: "no route" }, 404);

    if (parts.length === 1 && request.method === "POST") {
      const start = (await request.json()) as CiStartRequest;
      // As ore-ci's boundary checks it (ci/src/api.ts).
      if (start.key !== undefined && !CI_RUN_KEY.test(start.key))
        return json({ error: "invalid key" }, 400);
      if (this.#down.has(start.artifactsName))
        return json({ error: "down" }, 503);
      this.#started.push(start);
      const id = await runId(
        "ore-dev",
        start.artifactsName,
        start.sha,
        runKind(start.ref),
        start.steps,
        start.key,
      );
      const created = !this.#runs.has(id);
      if (created)
        this.#runs.set(id, {
          artifactsName: start.artifactsName,
          status: "queued",
          steps: [],
          logs: {},
          restarts: 0,
        });
      return json({ id, created }, 202);
    }
    if (parts[1] === "status" && request.method === "POST") {
      const { ids } = (await request.json()) as { ids: string[] };
      if (ids.some((id) => this.#isDown(this.#runs.get(id))))
        return json({ error: "down" }, 503);
      return json({
        runs: ids.map((id) => {
          const run = this.#runs.get(id);
          if (run === undefined) return { id, status: "unknown" };
          return run.error === undefined
            ? { id, status: run.status }
            : { id, status: run.status, error: run.error };
        }),
      });
    }
    const run = this.#runs.get(parts[1] ?? "");
    if (this.#isDown(run)) return json({ error: "down" }, 503);
    if (run === undefined) return json({ error: "no such run" }, 404);
    if (parts.length === 2) {
      const view: CiRunView = {
        id: parts[1] as string,
        status: run.status,
        ...(run.error !== undefined ? { error: run.error } : {}),
        steps: run.steps,
      };
      return json(view);
    }
    if (parts[2] === "cancel") {
      if (run.status !== "queued" && run.status !== "running")
        return json({ error: "the run has finished" }, 409);
      run.status = "cancelled";
      return json({ id: parts[1], status: "cancelled" }, 202);
    }
    if (parts[2] === "restart") {
      if (run.status === "queued" || run.status === "running")
        return json({ error: "the run has not finished" }, 409);
      const text = await request.text();
      const failedOnly =
        text !== "" &&
        (JSON.parse(text) as { failedOnly?: boolean }).failedOnly === true;
      // As ore-ci carries a recorded pass (ci/src/records.ts carryPasses):
      // here, every passed step.
      const carried = run.steps
        .filter((step) => step.status === "passed")
        .map((step) => step.name);
      run.restarts++;
      run.lastRestart = { failedOnly };
      run.status = "queued";
      run.steps = [];
      return json(
        { id: parts[1], created: false, ...(failedOnly ? { carried } : {}) },
        202,
      );
    }
    if (parts[2] === "steps" && parts[4] === "log") {
      const log = run.logs[parts[3] ?? ""];
      return log === undefined
        ? json({ error: "no log" }, 404)
        : new Response(log, { headers: { "content-type": "text/plain" } });
    }
    if (parts[2] === "steps" && parts[4] === "output") {
      const output = run.outputs?.[parts[3] ?? ""];
      return output === undefined
        ? json({ error: "no outputs" }, 404)
        : new Response(output, {
            headers: {
              "content-type": "application/gzip",
              "content-length": String(output.length),
            },
          });
    }
    if (parts[2] === "steps" && parts[4] === "report") {
      const report = run.reports?.[parts[3] ?? ""];
      if (report === undefined) return json({ error: "no reports" }, 404);
      const bytes = Buffer.from(report, "base64");
      return new Response(bytes, {
        headers: {
          "content-type": "application/gzip",
          "content-length": String(bytes.byteLength),
        },
      });
    }
    return json({ error: "no route" }, 404);
  }

  #isDown(run: Run | undefined): boolean {
    return run !== undefined && this.#down.has(run.artifactsName);
  }

  async #control(request: Request, parts: string[]): Promise<Response> {
    if (parts[1] === "started") return json(this.#started);
    if (parts[1] === "outage") {
      const { down, artifactsName } = (await request.json()) as {
        down: boolean;
        artifactsName: string;
      };
      if (down) this.#down.add(artifactsName);
      else this.#down.delete(artifactsName);
      return json({ down, artifactsName });
    }
    const run = this.#runs.get(parts[2] ?? "");
    if (run === undefined) return json({ error: "no such run" }, 404);
    if (parts[1] === "restarts")
      return json({ count: run.restarts, last: run.lastRestart });
    if (parts[1] === "runs") {
      const update = (await request.json()) as Partial<Run>;
      Object.assign(run, update);
      return json({ ok: true });
    }
    return json({ error: "no route" }, 404);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
