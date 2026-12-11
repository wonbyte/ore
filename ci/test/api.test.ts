import { describe, expect, it } from "vitest";
import {
  MAX_CI_OUTPUT_BYTES,
  MAX_CI_REPORT_BYTES,
  type CiStartRequest,
} from "../../src/ci/contract";
import {
  handle,
  runStatus,
  type ApiDeps,
  type RunInstance,
  type WorkflowState,
} from "../src/api";
import {
  attemptRecordKey,
  CARRIED_NOTE,
  decodeAttempt,
  encodeAttempt,
  replayLine,
} from "../src/attempts";
import {
  MAX_CARRY_AGE_MS,
  markResult,
  markRestart,
  restartedAt,
  recordStepEnd,
  recordStepStart,
  type RecordBucket,
} from "../src/records";
import { runId, runKind } from "../src/run-id";

class FakeBucket implements RecordBucket {
  readonly objects = new Map<string, string>();
  async put(key: string, value: string) {
    this.objects.set(key, value);
  }
  async get(key: string) {
    const value = this.objects.get(key);
    return value === undefined
      ? null
      : {
          text: async () => value,
          body: new Response(value).body as ReadableStream,
          size: new TextEncoder().encode(value).length,
          etag: `"${value}"`,
        };
  }
  readonly uploaded = new Map<string, Date>();
  // Sizes to report in place of the stored text's, for objects too large
  // to hold.
  readonly sizes = new Map<string, number>();
  async head(key: string) {
    const value = this.objects.get(key);
    return value === undefined
      ? null
      : {
          size: this.sizes.get(key) ?? new TextEncoder().encode(value).length,
          uploaded: this.uploaded.get(key) ?? new Date(),
          etag: `"${value}"`,
        };
  }
  // Pages of two, to exercise the cursor.
  async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
    const start = cursor === undefined ? 0 : Number(cursor);
    const page = keys.slice(start, start + 2);
    const truncated = start + 2 < keys.length;
    return {
      objects: page.map((key) => ({ key })),
      truncated,
      ...(truncated ? { cursor: String(start + 2) } : {}),
    };
  }
  async delete(keys: string[]) {
    for (const key of keys) this.objects.delete(key);
  }
}

class FakeInstance implements RunInstance {
  restarts = 0;
  terminated = 0;
  constructor(
    public state: WorkflowState,
    public message?: string,
  ) {}
  async status() {
    return this.message === undefined
      ? { status: this.state }
      : { status: this.state, error: { message: this.message } };
  }
  async restart() {
    this.restarts++;
  }
  async terminate() {
    this.terminated++;
    this.state = "terminated";
  }
}

const ID = "ci-ore-" + "a".repeat(48);
const SHA = "b".repeat(40);

function setup() {
  const bucket = new FakeBucket();
  const instances = new Map<string, FakeInstance>();
  const started: CiStartRequest[] = [];
  const deps: ApiDeps = {
    bucket,
    start: async (request) => {
      started.push(request);
      const created = !instances.has(ID);
      instances.set(ID, instances.get(ID) ?? new FakeInstance("queued"));
      return { id: ID, created };
    },
    instance: async (id) => instances.get(id) ?? null,
  };
  const call = (method: string, path: string, body?: unknown) =>
    handle(
      new Request(`http://ore-ci${path}`, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      deps,
    );
  return { bucket, instances, started, call };
}

const request: CiStartRequest = {
  artifactsName: "greg--hello",
  owner: "greg",
  name: "hello",
  sha: SHA,
  ref: "refs/heads/main",
  by: "greg",
  steps: [{ name: "test", run: "npm test", timeoutMinutes: 10 }],
};

describe("starting runs", () => {
  it("starts once per commit and reports a repeat as not created", async () => {
    const { call, started } = setup();
    const first = await call("POST", "/runs", request);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ id: ID, created: true });
    expect(await (await call("POST", "/runs", request)).json()).toEqual({
      id: ID,
      created: false,
    });
    expect(started).toHaveLength(2);
  });

  it("refuses a malformed request with 400", async () => {
    const { call } = setup();
    for (const bad of [
      { ...request, sha: "nope" },
      { ...request, ref: "refs/pull/1" },
      { ...request, steps: [] },
      {
        ...request,
        steps: [{ name: "Bad Name", run: "x", timeoutMinutes: 1 }],
      },
      { ...request, steps: [{ name: "ok", run: "", timeoutMinutes: 1 }] },
      { ...request, steps: [{ name: "ok", run: "x", timeoutMinutes: 61 }] },
      { ...request, steps: [{ name: "ok", run: "x", timeoutMinutes: 1.5 }] },
      {
        ...request,
        steps: [{ name: "ok", run: "x".repeat(8193), timeoutMinutes: 1 }],
      },
      {
        ...request,
        steps: [{ name: "ok", run: "x", timeoutMinutes: 1, cache: [] }],
      },
      // Secrets named without sealed values, or with a reserved name.
      {
        ...request,
        steps: [
          { name: "ok", run: "x", timeoutMinutes: 1, secrets: ["TOKEN"] },
        ],
      },
      {
        ...request,
        steps: [{ name: "ok", run: "x", timeoutMinutes: 1, secrets: ["PATH"] }],
        secrets: { iv: "a", data: "b" },
      },
      { ...request, secrets: { iv: 1, data: "b" } },
      { ...request, key: "bad key" },
      {
        ...request,
        steps: [{ name: "ok", run: "x", timeoutMinutes: 1, fresh: "yes" }],
      },
      {
        ...request,
        steps: [
          { name: "ok", run: "x", timeoutMinutes: 1, environment: "a/b" },
        ],
      },
      {
        ...request,
        steps: [
          { name: "ok", run: "x", timeoutMinutes: 1, sourceControl: "yes" },
        ],
      },
      {
        ...request,
        steps: [
          { name: "ok", run: "x", timeoutMinutes: 1 },
          { name: "ok", run: "y", timeoutMinutes: 1 },
        ],
      },
      {
        ...request,
        steps: Array.from({ length: 21 }, (_, index) => ({
          name: `s${index}`,
          run: "x",
          timeoutMinutes: 1,
        })),
      },
      null,
    ]) {
      expect((await call("POST", "/runs", bad)).status).toBe(400);
    }
  });
});

describe("reading runs", () => {
  it("maps Workflow states to run statuses", () => {
    expect(runStatus("complete")).toBe("passed");
    expect(runStatus("errored")).toBe("failed");
    expect(runStatus("terminated")).toBe("cancelled");
    expect(runStatus("waiting")).toBe("running");
    expect(runStatus("rollingBack")).toBe("running");
    expect(runStatus("queued")).toBe("queued");
  });

  it("shows a run with its steps in start order and the failure", async () => {
    const { call, instances, bucket } = setup();
    instances.set(
      ID,
      new FakeInstance("errored", "test failed with exit code 1"),
    );
    await recordStepStart(
      bucket,
      ID,
      "install",
      new Date("2026-12-02T00:00:00Z"),
    );
    await recordStepEnd(
      bucket,
      ID,
      "install",
      "passed",
      { cacheHit: true, durationMs: 1000, logs: { stdout: "ok", stderr: "" } },
      new Date("2026-12-02T00:00:01Z"),
    );
    await recordStepStart(bucket, ID, "test", new Date("2026-12-02T00:00:02Z"));
    await recordStepEnd(
      bucket,
      ID,
      "test",
      "failed",
      {
        cacheHit: false,
        durationMs: 3000,
        logs: { stdout: "1 failing", stderr: "boom" },
        error: "test failed with exit code 1",
      },
      new Date("2026-12-02T00:00:05Z"),
    );
    const response = await call("GET", `/runs/${ID}`);
    expect(await response.json()).toEqual({
      id: ID,
      status: "failed",
      error: "test failed with exit code 1",
      steps: [
        {
          name: "install",
          status: "passed",
          startedAt: "2026-12-02T00:00:00.000Z",
          durationMs: 1000,
          cacheHit: true,
        },
        {
          name: "test",
          status: "failed",
          startedAt: "2026-12-02T00:00:02.000Z",
          durationMs: 3000,
          cacheHit: false,
          error: "test failed with exit code 1",
        },
      ],
    });
    const log = await call("GET", `/runs/${ID}/steps/test/log`);
    expect(log.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await log.text()).toBe(
      "=== stdout ===\n1 failing\n=== stderr ===\nboom\n",
    );
  });

  it("answers statuses in one call, unknown for ids Workflows lacks", async () => {
    const { call, instances } = setup();
    instances.set(ID, new FakeInstance("complete"));
    const other = "ci-ore-" + "c".repeat(48);
    const response = await call("POST", "/runs/status", { ids: [ID, other] });
    expect(await response.json()).toEqual({
      runs: [
        { id: ID, status: "passed" },
        { id: other, status: "unknown" },
      ],
    });
    expect((await call("POST", "/runs/status", { ids: ["../x"] })).status).toBe(
      400,
    );
    expect(
      (
        await call("POST", "/runs/status", {
          ids: Array.from({ length: 51 }, () => ID),
        })
      ).status,
    ).toBe(400);
  });

  it("answers 404 for unknown runs, steps and routes", async () => {
    const { call } = setup();
    expect((await call("GET", `/runs/${ID}`)).status).toBe(404);
    expect((await call("GET", "/runs/not-a-run")).status).toBe(404);
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    expect((await call("GET", `/runs/${ID}/steps/..%2Fx/log`)).status).toBe(
      404,
    );
    expect((await call("GET", "/elsewhere")).status).toBe(404);
  });
});

describe("cancelling runs", () => {
  it("stops a queued or running run", async () => {
    const { call, instances } = setup();
    for (const state of ["queued", "running", "waiting"] as const) {
      const instance = new FakeInstance(state);
      instances.set(ID, instance);
      const response = await call("POST", `/runs/${ID}/cancel`);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ id: ID, status: "cancelled" });
      expect(instance.terminated).toBe(1);
    }
  });

  it("refuses a finished run and an unknown one", async () => {
    const { call, instances } = setup();
    for (const state of ["complete", "errored", "terminated"] as const) {
      const instance = new FakeInstance(state);
      instances.set(ID, instance);
      expect((await call("POST", `/runs/${ID}/cancel`)).status).toBe(409);
      expect(instance.terminated).toBe(0);
    }
    instances.clear();
    expect((await call("POST", `/runs/${ID}/cancel`)).status).toBe(404);
  });

  it("shows the steps a cancelled run left running as failed", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("running"));
    await recordStepStart(bucket, ID, "test", new Date("2026-12-02T00:00:00Z"));
    expect((await call("POST", `/runs/${ID}/cancel`)).status).toBe(202);
    const view = (await (await call("GET", `/runs/${ID}`)).json()) as {
      status: string;
      steps: { name: string; status: string; error?: string }[];
    };
    expect(view.status).toBe("cancelled");
    expect(view.steps).toEqual([
      {
        name: "test",
        status: "failed",
        startedAt: "2026-12-02T00:00:00.000Z",
        error: "cancelled",
      },
    ]);
  });
});

describe("restarting runs", () => {
  it("refuses while the run is queued or running", async () => {
    const { call, instances } = setup();
    for (const state of ["queued", "running", "waiting"] as const) {
      const instance = new FakeInstance(state);
      instances.set(ID, instance);
      expect((await call("POST", `/runs/${ID}/restart`)).status).toBe(409);
      expect(instance.restarts).toBe(0);
    }
  });

  it("restarts a finished run and hides the earlier attempt's records", async () => {
    const { call, instances, bucket } = setup();
    const instance = new FakeInstance("errored", "x");
    instances.set(ID, instance);
    await recordStepStart(bucket, ID, "test", new Date("2026-12-02T00:00:00Z"));
    await recordStepEnd(
      bucket,
      ID,
      "test",
      "failed",
      {
        cacheHit: false,
        durationMs: 1000,
        logs: { stdout: "old", stderr: "" },
      },
      new Date("2026-12-02T00:00:01Z"),
    );
    const response = await call("POST", `/runs/${ID}/restart`);
    expect(response.status).toBe(202);
    expect(instance.restarts).toBe(1);
    // Nothing was deleted: the old records stay, hidden.
    expect(bucket.objects.has(`runs/${ID}/steps/test`)).toBe(true);
    instance.state = "running";
    expect(
      (
        (await (await call("GET", `/runs/${ID}`)).json()) as {
          steps: unknown[];
        }
      ).steps,
    ).toEqual([]);
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    // The new attempt's step shows, and its log once it has finished.
    await recordStepStart(bucket, ID, "test");
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    await recordStepEnd(bucket, ID, "test", "passed", {
      cacheHit: false,
      durationMs: 0,
      logs: { stdout: "new", stderr: "" },
    });
    const view = (await (await call("GET", `/runs/${ID}`)).json()) as {
      steps: { name: string; status: string }[];
    };
    expect(view.steps).toMatchObject([{ name: "test", status: "passed" }]);
    expect(
      await (await call("GET", `/runs/${ID}/steps/test/log`)).text(),
    ).toContain("new");
  });

  it("re-runs only the failed steps by replaying the recorded passes", async () => {
    const { call, instances, bucket } = setup();
    const instance = new FakeInstance("errored", "x");
    instances.set(ID, instance);
    const now = Date.now();
    const end = async (
      step: string,
      status: "passed" | "failed",
      offset: number,
    ) => {
      await recordStepStart(bucket, ID, step, new Date(now - offset - 1000));
      await recordStepEnd(
        bucket,
        ID,
        step,
        status,
        { cacheHit: false, durationMs: 1000, logs: { stdout: "", stderr: "" } },
        new Date(now - offset),
      );
    };
    const record = (exitCode: number, at: number, snapshot = true) =>
      encodeAttempt({
        at: new Date(at).toISOString(),
        exitCode,
        stdout: "built\n",
        stderr: "",
        ...(snapshot ? { snapshot: { id: "snap", dir: "/workspace" } } : {}),
      });
    await end("install", "passed", 30_000);
    await end("build", "passed", 20_000);
    await end("old", "passed", 10_000);
    await end("test", "failed", 0);
    bucket.objects.set(
      attemptRecordKey(ID, "install"),
      record(0, now - 30_000),
    );
    // "build" kept outputs: no record, so it runs again.
    bucket.objects.set(
      attemptRecordKey(ID, "old"),
      record(0, now - MAX_CARRY_AGE_MS - 60_000),
    );
    bucket.objects.set(
      attemptRecordKey(ID, "test"),
      record(1, now - 1000, false),
    );

    const response = await call("POST", `/runs/${ID}/restart`, {
      failedOnly: true,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      id: ID,
      created: false,
      carried: ["install"],
    });
    expect(instance.restarts).toBe(1);
    const since = (await restartedAt(bucket, ID)) as string;
    // The pass is valid in the new attempt, marked as carried, and replays
    // with its own note; the failure is not.
    const carried = decodeAttempt(
      bucket.objects.get(attemptRecordKey(ID, "install"))!,
      since,
    );
    expect(carried).toMatchObject({ exitCode: 0, carried: true });
    expect(replayLine(carried!, { stdout: "/o", stderr: "/e" })).toContain(
      Buffer.from(`built\n${CARRIED_NOTE}\n`).toString("base64"),
    );
    expect(
      decodeAttempt(bucket.objects.get(attemptRecordKey(ID, "test"))!, since),
    ).toBeNull();
    expect(
      decodeAttempt(bucket.objects.get(attemptRecordKey(ID, "old"))!, since),
    ).toBeNull();

    // A whole restart carries nothing: no record is stamped again. A
    // malformed body is refused.
    instance.state = "errored";
    const before = bucket.objects.get(attemptRecordKey(ID, "install"));
    expect(await (await call("POST", `/runs/${ID}/restart`)).json()).toEqual({
      id: ID,
      created: false,
    });
    expect(bucket.objects.get(attemptRecordKey(ID, "install"))).toBe(before);
    expect(
      (await call("POST", `/runs/${ID}/restart`, { failedOnly: "yes" })).status,
    ).toBe(400);
  });

  it("keeps the records when the restart itself fails", async () => {
    const { call, instances, bucket } = setup();
    const instance = new FakeInstance("errored", "x");
    instance.restart = async () => {
      throw new Error("Workflows is down");
    };
    instances.set(ID, instance);
    await recordStepStart(bucket, ID, "test");
    expect((await call("POST", `/runs/${ID}/restart`)).status).toBe(500);
    expect(
      (
        (await (await call("GET", `/runs/${ID}`)).json()) as {
          steps: unknown[];
        }
      ).steps,
    ).toHaveLength(1);
  });
  it("serves a passed step's outputs from this attempt only", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("complete"));
    const pass = async (step: string, at: string) => {
      await recordStepStart(bucket, ID, step, new Date(at));
      await recordStepEnd(
        bucket,
        ID,
        step,
        "passed",
        { cacheHit: false, durationMs: 1000, logs: { stdout: "", stderr: "" } },
        new Date(new Date(at).getTime() + 1000),
      );
    };
    const upload = (step: string, value: string, at: string) => {
      bucket.objects.set(`runs/${ID}/outputs/${step}.tar.gz`, value);
      bucket.uploaded.set(`runs/${ID}/outputs/${step}.tar.gz`, new Date(at));
    };
    // Uploaded during the pass: kept.
    upload("build", "packed", "2026-12-02T00:00:00.500Z");
    await pass("build", "2026-12-02T00:00:00Z");
    // Left by an attempt before this step started: not this attempt's.
    upload("test", "stale", "2026-12-01T00:00:00Z");
    await pass("test", "2026-12-02T00:00:00Z");
    // Written after its pass, through a URL that outlived the step: not
    // what the step built.
    upload("lint", "built", "2026-12-02T00:00:00.500Z");
    await pass("lint", "2026-12-02T00:00:00Z");
    upload("lint", "swapped", "2026-12-02T00:30:00Z");
    const view = (await (await call("GET", `/runs/${ID}`)).json()) as {
      steps: { name: string; output?: { bytes: number } }[];
    };
    expect(view.steps.find((step) => step.name === "build")?.output).toEqual({
      bytes: 6,
    });
    expect(
      view.steps.find((step) => step.name === "test")?.output,
    ).toBeUndefined();
    const output = await call("GET", `/runs/${ID}/steps/build/output`);
    expect(output.headers.get("content-type")).toBe("application/gzip");
    expect(await output.text()).toBe("packed");
    expect((await call("GET", `/runs/${ID}/steps/test/output`)).status).toBe(
      404,
    );
    expect((await call("GET", `/runs/${ID}/steps/lint/output`)).status).toBe(
      404,
    );
    expect(
      view.steps.find((step) => step.name === "lint")?.output,
    ).toBeUndefined();
    expect((await call("GET", `/runs/${ID}/steps/nope/output`)).status).toBe(
      404,
    );
  });

  it("serves a finished step's test reports, failed or passed", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("complete"));
    const finish = async (
      step: string,
      status: "passed" | "failed",
      at: string,
    ) => {
      await recordStepStart(bucket, ID, step, new Date(at));
      await recordStepEnd(
        bucket,
        ID,
        step,
        status,
        { cacheHit: false, durationMs: 1000, logs: { stdout: "", stderr: "" } },
        new Date(new Date(at).getTime() + 1000),
      );
    };
    const upload = (step: string, value: string, at: string) => {
      bucket.objects.set(`runs/${ID}/reports/${step}.tar.gz`, value);
      bucket.uploaded.set(`runs/${ID}/reports/${step}.tar.gz`, new Date(at));
    };
    upload("test", "junit", "2026-12-02T00:00:00.500Z");
    await finish("test", "failed", "2026-12-02T00:00:00Z");
    upload("old", "stale", "2026-12-01T00:00:00Z");
    await finish("old", "passed", "2026-12-02T00:00:00Z");
    upload("swap", "first", "2026-12-02T00:00:00.500Z");
    await finish("swap", "passed", "2026-12-02T00:00:00Z");
    upload("swap", "second", "2026-12-02T00:30:00Z");
    const view = (await (await call("GET", `/runs/${ID}`)).json()) as {
      steps: { name: string; report?: { bytes: number } }[];
    };
    const reportOf = (name: string) =>
      view.steps.find((step) => step.name === name)?.report;
    expect(reportOf("test")).toEqual({ bytes: 5 });
    expect(reportOf("old")).toBeUndefined();
    expect(reportOf("swap")).toBeUndefined();
    const report = await call("GET", `/runs/${ID}/steps/test/report`);
    expect(report.headers.get("content-type")).toBe("application/gzip");
    expect(await report.text()).toBe("junit");
    for (const step of ["old", "swap", "nope"])
      expect(
        (await call("GET", `/runs/${ID}/steps/${step}/report`)).status,
      ).toBe(404);
  });

  it("serves a running step's output so far, from this run of it", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("running"));
    await recordStepStart(bucket, ID, "test", new Date("2026-12-02T00:00:00Z"));
    // Nothing uploaded yet.
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    // A tail left by an earlier run of the step: not this one's.
    bucket.objects.set(`runs/${ID}/live/test`, "old");
    bucket.uploaded.set(
      `runs/${ID}/live/test`,
      new Date("2026-12-01T00:00:00Z"),
    );
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    bucket.objects.set(`runs/${ID}/live/test`, "3 passing so far");
    bucket.uploaded.set(
      `runs/${ID}/live/test`,
      new Date("2026-12-02T00:00:10Z"),
    );
    const live = await call("GET", `/runs/${ID}/steps/test/log`);
    expect(live.headers.get("x-ore-live")).toBe("true");
    expect(await live.text()).toBe("3 passing so far");
    // The run view says so, for the page's link.
    const running = (await (await call("GET", `/runs/${ID}`)).json()) as {
      steps: { name: string; live?: boolean }[];
    };
    expect(running.steps).toEqual([
      expect.objectContaining({ name: "test", live: true }),
    ]);
    // A signature the step printed is cut.
    bucket.objects.set(
      `runs/${ID}/live/test`,
      "curl https://r2/x?X-Amz-Credential=AK%2Fauto&X-Amz-Signature=" +
        "a".repeat(64),
    );
    const cut = await (await call("GET", `/runs/${ID}/steps/test/log`)).text();
    expect(cut).not.toContain("aaaa");
    expect(cut).not.toContain("AK%2F");
    expect(cut).toContain("X-Amz-Signature=[REDACTED]");
    // Something far larger than the loop writes is not served.
    bucket.objects.set(`runs/${ID}/live/test`, "x".repeat(200 * 1024));
    expect((await call("GET", `/runs/${ID}/steps/test/log`)).status).toBe(404);
    bucket.objects.set(`runs/${ID}/live/test`, "3 passing so far");
    // Once it ends, the reported log, unmarked.
    await recordStepEnd(
      bucket,
      ID,
      "test",
      "passed",
      {
        cacheHit: false,
        durationMs: 20_000,
        logs: { stdout: "done", stderr: "" },
      },
      new Date("2026-12-02T00:00:20Z"),
    );
    const done = await call("GET", `/runs/${ID}/steps/test/log`);
    expect(done.headers.get("x-ore-live")).toBeNull();
    expect(await done.text()).toContain("done");
    // The live tail is not kept once the step has ended.
    expect(bucket.objects.has(`runs/${ID}/live/test`)).toBe(false);
  });

  it("removes what a step uploaded past the limits when it ends", async () => {
    const { bucket } = setup();
    const at = new Date("2026-12-02T00:00:00Z");
    const put = (key: string, bytes: number) => {
      bucket.objects.set(key, "x");
      bucket.sizes.set(key, bytes);
      bucket.uploaded.set(key, new Date(at.getTime() + 500));
    };
    const end = async (step: string) => {
      await recordStepStart(bucket, ID, step, at);
      await recordStepEnd(
        bucket,
        ID,
        step,
        "passed",
        { cacheHit: false, durationMs: 1000, logs: { stdout: "", stderr: "" } },
        new Date(at.getTime() + 1000),
      );
    };
    put(`runs/${ID}/outputs/big.tar.gz`, MAX_CI_OUTPUT_BYTES + 1);
    put(`runs/${ID}/reports/big.tar.gz`, MAX_CI_REPORT_BYTES + 1);
    put(`runs/${ID}/live/big`, 10);
    await end("big");
    expect(bucket.objects.has(`runs/${ID}/outputs/big.tar.gz`)).toBe(false);
    expect(bucket.objects.has(`runs/${ID}/reports/big.tar.gz`)).toBe(false);
    expect(bucket.objects.has(`runs/${ID}/live/big`)).toBe(false);
    // Within the limits, kept and pinned.
    put(`runs/${ID}/outputs/fine.tar.gz`, 10);
    put(`runs/${ID}/reports/fine.tar.gz`, 10);
    await end("fine");
    expect(bucket.objects.has(`runs/${ID}/outputs/fine.tar.gz`)).toBe(true);
    expect(bucket.objects.has(`runs/${ID}/outputs/fine.json`)).toBe(true);
    expect(bucket.objects.has(`runs/${ID}/reports/fine.tar.gz`)).toBe(true);
    expect(bucket.objects.has(`runs/${ID}/reports/fine.json`)).toBe(true);
  });

  it("answers a reported result while the Workflow finishes", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("running"));
    const status = async () =>
      ((await (await call("GET", `/runs/${ID}`)).json()) as { status: string })
        .status;
    expect(await status()).toBe("running");
    await markResult(
      bucket,
      ID,
      { status: "passed" },
      new Date("2026-12-02T00:01:00Z"),
    );
    expect(await status()).toBe("passed");
    // A restart after it: the new attempt has no result yet.
    await markRestart(bucket, ID, new Date("2026-12-02T00:02:00Z"));
    expect(await status()).toBe("running");
    await markResult(
      bucket,
      ID,
      { status: "failed", error: "check: exit 1" },
      new Date("2026-12-02T00:03:00Z"),
    );
    expect(await status()).toBe("failed");
  });

  it("gives a failed run the reason its pipeline reported", async () => {
    const { bucket, call, instances } = setup();
    const view = async () =>
      (await (await call("GET", `/runs/${ID}`)).json()) as {
        status: string;
        error?: string;
      };
    instances.set(ID, new FakeInstance("running"));
    await markResult(bucket, ID, {
      status: "failed",
      error: `hung at https://x/?X-Amz-Signature=abc ${"x".repeat(3_000)}`,
    });
    const reported = await view();
    expect(reported.status).toBe("failed");
    expect(reported.error).toContain("X-Amz-Signature=[REDACTED]");
    expect(reported.error).not.toContain("abc");
    expect(reported.error?.length).toBe(2_000);
    // Errored with no reason of its own: the pipeline's stands in.
    instances.set(ID, new FakeInstance("errored"));
    expect((await view()).error).toContain("hung at");
    // The instance's own reason is redacted and cut the same way.
    instances.set(
      ID,
      new FakeInstance(
        "errored",
        `upload https://x/?X-Amz-Signature=abc ${"y".repeat(3_000)}`,
      ),
    );
    const own = await view();
    expect(own.error).toContain("X-Amz-Signature=[REDACTED]");
    expect(own.error?.length).toBe(2_000);
  });

  it("gives no reason for an empty one", async () => {
    const { bucket, call, instances } = setup();
    instances.set(ID, new FakeInstance("running"));
    await markResult(bucket, ID, { status: "failed", error: "" });
    const view = (await (await call("GET", `/runs/${ID}`)).json()) as {
      status: string;
      error?: string;
    };
    expect(view.status).toBe("failed");
    expect(view).not.toHaveProperty("error");
  });

  it("refuses outputs with a cache, secrets or unsafe paths", async () => {
    const { call } = setup();
    const step = { name: "build", run: "make", timeoutMinutes: 5 };
    for (const bad of [
      { ...step, outputs: ["dist"], cache: ["package-lock.json"] },
      { ...step, outputs: ["../etc"] },
      { ...step, outputs: ["dist; rm -rf /"] },
      { ...step, outputs: [] },
      { ...step, outputs: [".*"] },
      { ...step, outputs: ["a/..*"] },
      { ...step, outputs: ["dist"], secrets: ["TOKEN"] },
      { ...step, reports: ["junit.xml"], secrets: ["TOKEN"] },
      { ...step, reports: [] },
      { ...step, reports: ["../junit.xml"] },
      { ...step, reports: "junit.xml" },
      { ...step, env: { PATH: "/evil" } },
      { ...step, env: { MATRIX_V: 1 } },
      { ...step, env: ["MATRIX_V"] },
      { ...step, env: { MATRIX_V: "a'; rm -rf /" } },
      { ...step, env: { MATRIX_V: "" } },
      { ...step, env: { MATRIX_V: "a/b" } },
      { ...step, env: { INPUT_V: "a'; rm -rf /" } },
      { ...step, env: { INPUT_V: "$(id)" } },
      { ...step, env: { INPUT_V: "x".repeat(101) } },
      { ...step, env: { OTHER_V: "x" } },
      {
        ...step,
        env: Object.fromEntries(
          ["A", "B", "C", "D", "E", "F"].map((k) => [`INPUT_${k}`, "1"]),
        ),
      },
      {
        ...step,
        env: { MATRIX_A: "1", MATRIX_B: "1", MATRIX_C: "1", MATRIX_D: "1" },
      },
    ])
      expect(
        (
          await call("POST", "/runs", {
            ...request,
            secrets: { iv: "iv", data: "data" },
            steps: [bad],
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await call("POST", "/runs", {
          ...request,
          steps: [{ ...step, outputs: ["dist", "coverage/*.json"] }],
        })
      ).status,
    ).toBe(202);
  });
});

describe("run ids", () => {
  const test = [{ name: "test", run: "npm test", timeoutMinutes: 15 }];
  const deploy = [
    ...test,
    { name: "deploy", run: "deploy", timeoutMinutes: 15, secrets: ["TOKEN"] },
  ];
  it("are stable per repository, commit, ref kind and steps", async () => {
    const a = await runId("ore", "greg--hello", SHA, "branch", test);
    expect(a).toBe(await runId("ore", "greg--hello", SHA, "branch", test));
    expect(a).not.toBe(await runId("ore", "greg--hello", SHA, "tag", test));
    expect(a).not.toBe(await runId("ore", "greg--other", SHA, "branch", test));
    expect(a).not.toBe(
      await runId("ore-dev", "greg--hello", SHA, "branch", test),
    );
    expect(a).toMatch(/^ci-ore-[0-9a-f]{48}$/);
    expect(runKind("refs/tags/v1")).toBe("tag");
    expect(runKind("refs/heads/main")).toBe("branch");
  });

  it("differ by key, so each push gets its own mirror run", async () => {
    const plain = await runId("ore", "greg--hello", SHA, "branch", test);
    const one = await runId(
      "ore",
      "greg--hello",
      SHA,
      "branch",
      test,
      "push-1",
    );
    expect(one).not.toBe(plain);
    expect(one).not.toBe(
      await runId("ore", "greg--hello", SHA, "branch", test, "push-2"),
    );
    expect(one).toBe(
      await runId("ore", "greg--hello", SHA, "branch", test, "push-1"),
    );
  });

  it("differ by a step's matrix values and outputs, and not otherwise", async () => {
    const plain = await runId("ore", "greg--hello", SHA, "branch", test);
    const env = (value: string) => [
      { ...test[0]!, env: { MATRIX_NODE: value } },
    ];
    expect(
      await runId("ore", "greg--hello", SHA, "branch", env("20")),
    ).not.toBe(plain);
    expect(
      await runId("ore", "greg--hello", SHA, "branch", env("20")),
    ).not.toBe(await runId("ore", "greg--hello", SHA, "branch", env("22")));
    expect(
      await runId("ore", "greg--hello", SHA, "branch", [
        { ...test[0]!, outputs: ["dist"] },
      ]),
    ).not.toBe(plain);
  });

  it("differ when a step starts fresh", async () => {
    const chained = await runId("ore", "greg--hello", SHA, "branch", test);
    const fresh = await runId("ore", "greg--hello", SHA, "branch", [
      { ...test[0]!, fresh: true },
    ]);
    expect(fresh).not.toBe(chained);
  });

  it("differ when a step deploys to an environment", async () => {
    const plain = await runId("ore", "greg--hello", SHA, "branch", test);
    const staging = await runId("ore", "greg--hello", SHA, "branch", [
      { ...test[0]!, environment: "staging" },
    ]);
    expect(staging).not.toBe(plain);
    expect(staging).not.toBe(
      await runId("ore", "greg--hello", SHA, "branch", [
        { ...test[0]!, environment: "production" },
      ]),
    );
  });

  it("differ when the steps differ, so main's deploy is never skipped", async () => {
    const topic = await runId("ore", "greg--hello", SHA, "branch", test);
    expect(topic).not.toBe(
      await runId("ore", "greg--hello", SHA, "branch", deploy),
    );
    const changed = [{ ...test[0]!, run: "npm run test:all" }];
    expect(topic).not.toBe(
      await runId("ore", "greg--hello", SHA, "branch", changed),
    );
  });
});
