import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REPLAY_NOTE,
  attemptKey,
  decodeAttempt,
  encodeAttempt,
  parseAttemptKey,
  processFiles,
  replayLine,
  type AttemptRecord,
} from "../src/attempts";

const passed: AttemptRecord = {
  at: "2026-12-11T15:04:41.000Z",
  exitCode: 0,
  stdout: "Tests 412 passed\n",
  stderr: "",
  snapshot: { id: "18ebf382", dir: "/workspace", localBucket: false },
};

describe("attempt keys", () => {
  it("are a run id and a step name, and nothing else", () => {
    expect(attemptKey("ci-ore-f89f37e4", "test-1")).toBe(
      "ci-ore-f89f37e4/test-1",
    );
    expect(parseAttemptKey("ci-ore-f89f37e4/test-1")).toEqual({
      runId: "ci-ore-f89f37e4",
      step: "test-1",
    });
    expect(attemptKey("ci-ore-x", "../steps")).toBeNull();
    expect(attemptKey("ci/ore", "x")).toBeNull();
    for (const bad of [
      undefined,
      "",
      "run",
      "run/",
      "/step",
      "a/b/c",
      "a b/c",
      "a/b\n",
    ])
      expect(parseAttemptKey(bad)).toBeNull();
  });
});

describe("attempt records", () => {
  it("round-trip, and keep only an output's tail", () => {
    expect(decodeAttempt(encodeAttempt(passed), "")).toEqual(passed);
    const big = "x".repeat(400_000) + "the-end";
    const record = decodeAttempt(encodeAttempt({ ...passed, stdout: big }), "");
    expect(record?.stdout.length).toBe(300_000);
    expect(record?.stdout.endsWith("the-end")).toBe(true);
  });

  it("are ignored when written before the run's latest restart", () => {
    const text = encodeAttempt(passed);
    expect(decodeAttempt(text, "2026-12-11T15:00:00.000Z")).toEqual(passed);
    expect(decodeAttempt(text, "2026-12-11T16:00:00.000Z")).toBeNull();
  });

  it("are ignored when malformed, or a pass without its snapshot", () => {
    const { snapshot: _, ...noSnapshot } = passed;
    for (const text of [
      "",
      "null",
      "[]",
      JSON.stringify({ ...passed, exitCode: "0" }),
      JSON.stringify({ ...passed, exitCode: 256 }),
      JSON.stringify({ ...passed, exitCode: 1.5 }),
      JSON.stringify({ ...passed, stdout: 1 }),
      JSON.stringify({ ...passed, snapshot: { id: 1, dir: "/workspace" } }),
      JSON.stringify({ ...passed, snapshot: "x" }),
      JSON.stringify(noSnapshot),
    ])
      expect(decodeAttempt(text, "")).toBeNull();
    expect(
      decodeAttempt(JSON.stringify({ ...noSnapshot, exitCode: 1 }), ""),
    ).toMatchObject({ exitCode: 1 });
  });
});

describe("a replay", () => {
  // The line @cloudflare/ci 0.2.0 starts a step's process with.
  const line = (dir: string) =>
    `(npm test) > ${join(dir, "out")} 2> ${join(dir, "err")}`;

  it("finds the two files @cloudflare/ci's process line writes", () => {
    expect(
      processFiles("(npm test) > /tmp/ci-step.out 2> /tmp/ci-step.err"),
    ).toEqual({ stdout: "/tmp/ci-step.out", stderr: "/tmp/ci-step.err" });
    expect(processFiles("npm test > /tmp/a 2> /tmp/b")).toBeNull();
    expect(processFiles("(npm test) > /tmp/a")).toBeNull();
    expect(processFiles("(x) > /tmp/a 2> /tmp/b; rm -rf /")).toBeNull();
  });

  it("writes the recorded output to the same files and exits with its code", () => {
    for (const record of [
      passed,
      {
        at: passed.at,
        exitCode: 1,
        stdout: "FAIL test/x.test.ts 'quoted' $HOME `tick`\nno newline",
        stderr: "warn: ünïcode\n",
      },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "ore-replay-"));
      const files = processFiles(line(dir));
      expect(files).not.toBeNull();
      const ran = spawnSync("sh", ["-c", replayLine(record, files!)], {
        encoding: "utf8",
      });
      expect(ran.status).toBe(record.exitCode);
      expect(ran.stdout).toBe("");
      const out = readFileSync(files!.stdout, "utf8");
      expect(out.startsWith(record.stdout)).toBe(true);
      expect(out.endsWith(`${REPLAY_NOTE}\n`)).toBe(true);
      expect(readFileSync(files!.stderr, "utf8")).toBe(record.stderr);
    }
  });
});
