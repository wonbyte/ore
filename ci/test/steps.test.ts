import { describe, expect, it } from "vitest";
import { open, runSecretsContext, seal } from "../../src/ci/sealed";
import {
  boundedCommand,
  openSecrets,
  runnerOptions,
  STEP_MARGIN_MS,
  STEP_OUTPUT_BYTES,
  STEP_PATH,
} from "../src/steps";
import { ATTEMPT_KEY_ENV } from "../src/attempts";
import { outputsUrl, presign } from "../src/outputs";

const KEY = "test-ci-secrets-key-0123456789abcdef";
const SHA = "a".repeat(40);

describe("sealed values", () => {
  it("round-trip only with the same key, purpose and context", async () => {
    const sealed = await seal(KEY, "run", "hush", "ctx");
    expect(sealed.data).not.toContain("hush");
    expect(await open(KEY, "run", sealed, "ctx")).toBe("hush");
    await expect(open(KEY, "run", sealed, "other")).rejects.toThrow();
    await expect(open(KEY, "catalog", sealed, "ctx")).rejects.toThrow();
    await expect(
      open("another-key-0123456789abcdef0123456789", "run", sealed, "ctx"),
    ).rejects.toThrow();
    // A fresh nonce every time.
    expect((await seal(KEY, "run", "hush", "ctx")).iv).not.toBe(sealed.iv);
  });

  it("refuses a short master key", async () => {
    await expect(seal("short", "run", "x", "ctx")).rejects.toThrow(
      /at least 32/,
    );
  });
});

describe("a run's secrets", () => {
  it("open only for the run they were sealed for", async () => {
    const context = runSecretsContext("greg--hello", SHA, "refs/heads/main");
    const secrets = await seal(
      KEY,
      "run",
      JSON.stringify({ TOKEN: "t0p" }),
      context,
    );
    expect(
      await openSecrets(KEY, {
        repo: "greg--hello",
        sha: SHA,
        ref: "refs/heads/main",
        secrets,
      }),
    ).toEqual({ TOKEN: "t0p" });
    await expect(
      openSecrets(KEY, {
        repo: "greg--hello",
        sha: SHA,
        ref: "refs/heads/topic",
        secrets,
      }),
    ).rejects.toThrow();
    expect(
      await openSecrets(KEY, {
        repo: "greg--hello",
        sha: SHA,
        ref: "refs/heads/main",
      }),
    ).toEqual({});
  });

  it("go to the steps that name them, and only those", () => {
    const secrets = { TOKEN: "t0p", OTHER: "x" };
    const deploy = runnerOptions(
      { name: "deploy", run: "deploy", timeoutMinutes: 5, secrets: ["TOKEN"] },
      secrets,
    );
    expect(deploy.env).toEqual({ PATH: STEP_PATH, TOKEN: "t0p" });
    const test = runnerOptions(
      { name: "test", run: "test", timeoutMinutes: 5 },
      secrets,
    );
    expect(test.env).toEqual({ PATH: STEP_PATH });
    expect(STEP_PATH.startsWith("/opt/node/bin:")).toBe(true);
    expect(() =>
      runnerOptions(
        { name: "d", run: "d", timeoutMinutes: 5, secrets: ["MISSING"] },
        secrets,
      ),
    ).toThrow(/MISSING was not sent/);
  });

  it("come from the step's environment when it names one", () => {
    const secrets = { TOKEN: "repo", "production/TOKEN": "prod" };
    const step = {
      name: "deploy",
      run: "deploy",
      timeoutMinutes: 5,
      secrets: ["TOKEN"],
    };
    expect(runnerOptions(step, secrets).env).toMatchObject({ TOKEN: "repo" });
    expect(
      runnerOptions({ ...step, environment: "production" }, secrets).env,
    ).toMatchObject({ TOKEN: "prod" });
    expect(() =>
      runnerOptions({ ...step, environment: "staging" }, secrets),
    ).toThrow(/TOKEN was not sent/);
  });

  it("give source credentials only to steps that ask for them", () => {
    expect(
      runnerOptions({
        name: "m",
        run: "x",
        timeoutMinutes: 5,
        sourceControl: true,
      }).sourceControlCredentials,
    ).toBe(true);
    expect(
      runnerOptions({ name: "t", run: "x", timeoutMinutes: 5 })
        .sourceControlCredentials,
    ).toBeUndefined();
  });

  it("name a step's attempts only when it has no outputs, reports or credentials", () => {
    const step = { name: "test-1", run: "x", timeoutMinutes: 5 };
    const key = "ci-ore-abc/test-1";
    expect(
      runnerOptions(step, {}, undefined, undefined, undefined, key).env ?? {},
    ).toMatchObject({ [ATTEMPT_KEY_ENV]: key });
    expect(runnerOptions(step).env?.[ATTEMPT_KEY_ENV]).toBeUndefined();
    for (const [extra, args] of [
      [{ secrets: ["TOKEN"] }, [{ TOKEN: "t" }]],
      [{ sourceControl: true }, [{}]],
      [{ outputs: ["dist"] }, [{}, "https://o.example/u"]],
      [
        { reports: ["junit.xml"] },
        [{}, undefined, undefined, "https://o.example/r"],
      ],
    ] as const) {
      const padded = [...args, ...Array(4 - args.length).fill(undefined)];
      expect(
        runnerOptions(
          { ...step, ...extra } as typeof step,
          ...(padded as [Record<string, string>, string?, string?, string?]),
          key,
        ).env?.[ATTEMPT_KEY_ENV],
      ).toBeUndefined();
    }
  });

  it("keep the step's timeout and cache settings", () => {
    const options = runnerOptions({
      name: "install",
      run: "npm ci",
      timeoutMinutes: 10,
      cache: ["package-lock.json"],
    });
    expect(options).toMatchObject({
      name: "install",
      command: boundedCommand("npm ci"),
      cache: { inputs: ["package-lock.json"] },
      config: {
        retries: { limit: 2 },
        commandTimeoutMs: 600_000,
        timeout: 600_000 + STEP_MARGIN_MS,
      },
    });
  });
});

describe("bounded step output", () => {
  const sh = async (script: string) => {
    const { spawnSync } = await import("node:child_process");
    return spawnSync("sh", ["-c", `(${script})`], { encoding: "utf8" });
  };

  it("prints only the tail of a large output, keeping the exit status", async () => {
    const big = await sh(
      boundedCommand(
        `head -c ${STEP_OUTPUT_BYTES * 3} /dev/zero | tr '\\0' x; echo; echo the-end`,
      ),
    );
    expect(big.status).toBe(0);
    expect(big.stdout.length).toBe(STEP_OUTPUT_BYTES);
    expect(big.stdout.trimEnd().endsWith("the-end")).toBe(true);
  });

  it("hides the upload URLs from the command's environment", async () => {
    const { spawnSync } = await import("node:child_process");
    const run = spawnSync("sh", ["-c", boundedCommand("env; set")], {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        ORE_LIVE_URL: "https://example/live?X-Amz-Signature=abc",
        ORE_OUTPUTS_URL: "https://example/upload?X-Amz-Signature=def",
        ORE_REPORTS_URL: "https://example/reports?X-Amz-Signature=ghi",
      } as unknown as NodeJS.ProcessEnv,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("example");
  });

  it("keeps stderr, failures and an exit inside the command", async () => {
    const failed = await sh(boundedCommand("echo out; echo err >&2; exit 3"));
    expect(failed.status).toBe(3);
    expect(failed.stdout).toBe("out\nerr\n");
    const multiline = await sh(boundedCommand("echo one\necho two"));
    expect(multiline.stdout).toBe("one\ntwo\n");
  });
});

describe("a step's test reports", () => {
  const run = async (script: string, cwd: string) => {
    const { spawnSync } = await import("node:child_process");
    return spawnSync("sh", ["-c", script], {
      encoding: "utf8",
      cwd,
      env: {
        PATH: process.env["PATH"] ?? "",
        ORE_REPORTS_URL: "http://127.0.0.1:9/unreachable",
      } as unknown as NodeJS.ProcessEnv,
    });
  };

  it("are packed after the command whatever its outcome, keeping its status", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-reports-"));
    const none = await run(
      boundedCommand("exit 4", [], {}, false, 60, ["junit.xml"]),
      dir,
    );
    expect(none.status).toBe(4);
    expect(none.stdout).toContain("ore: no test reports were written");
    writeFileSync(join(dir, "junit.xml"), "<testsuite/>");
    const failed = await run(
      boundedCommand("echo testing; exit 2", [], {}, false, 60, [
        "*.xml",
        "missing.xml",
      ]),
      dir,
    );
    expect(failed.status).toBe(2);
    expect(failed.stdout).toContain("testing");
    // Packed, then the upload fails: said, and the status stands.
    expect(failed.stdout).toContain(
      "ore: the step's test reports could not be uploaded",
    );
    // Overlapping patterns and a name with a space: each file packed once.
    writeFileSync(join(dir, "unit tests.xml"), "<testsuite/>");
    const listed = await run(
      boundedCommand("true", [], {}, false, 60, ["*.xml", "junit.xml"]).replace(
        /curl [^\n]*>\/dev\/null/,
        'tar -tzf "$ore_tmp/reports.tar.gz" >&2; false',
      ),
      dir,
    );
    expect(listed.stderr.trim().split("\n").sort()).toEqual([
      "junit.xml",
      "unit tests.xml",
    ]);
    const passed = await run(
      boundedCommand("true", [], {}, false, 60, ["junit.xml"]),
      dir,
    );
    expect(passed.status).toBe(0);
  });

  it("are packed even when the command runs out of time", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-reports-"));
    const hung = await run(
      boundedCommand(
        "echo '<testsuite/>' > junit.xml; sh -c 'sleep 30'",
        [],
        {},
        false,
        60,
        ["junit.xml"],
        1,
      ),
      dir,
    );
    expect(hung.status).toBe(124);
    expect(hung.stdout).toContain("ore: the command did not finish within");
    expect(hung.stdout).toContain(
      "ore: the step's test reports could not be uploaded",
    );
  });

  it("get the upload URL and extra time", () => {
    const spec = {
      name: "test",
      run: "npm test",
      timeoutMinutes: 5,
      reports: ["junit.xml"],
    };
    const options = runnerOptions(
      spec,
      {},
      undefined,
      undefined,
      "https://example/r",
    );
    expect(options.env).toMatchObject({ ORE_REPORTS_URL: "https://example/r" });
    expect(options.config?.commandTimeoutMs).toBe(7 * 60_000);
  });
});

describe("a step's outputs", () => {
  it("are packed and uploaded only after the command passes", () => {
    const command = boundedCommand("npm run build", [
      "dist",
      "coverage/*.json",
    ]);
    const pass = command.indexOf("if [ $ore_status -eq 0 ]");
    expect(pass).toBeGreaterThan(command.indexOf("tail -c"));
    expect(command).toContain(
      'tar -czf "${ore_tmp:-/tmp}/outputs.tar.gz" -- dist coverage/*.json',
    );
    expect(command).toContain('"$ore_outputs_url"');
    expect(command.trimEnd().endsWith("exit $ore_status")).toBe(true);
    expect(boundedCommand("true")).not.toContain("tar ");
  });

  it("get the upload URL in their environment, and need one", () => {
    const spec = {
      name: "build",
      run: "make",
      timeoutMinutes: 5,
      outputs: ["dist"],
    };
    expect(runnerOptions(spec, {}, "https://example/upload").env).toMatchObject(
      { ORE_OUTPUTS_URL: "https://example/upload" },
    );
    expect(() => runnerOptions(spec, {})).toThrow(/no place for its outputs/);
    // The build keeps its whole limit; packing and uploading get their own.
    expect(
      runnerOptions(spec, {}, "https://example/upload").config
        ?.commandTimeoutMs,
    ).toBe(15 * 60_000);
  });
});

describe("presigned URLs", () => {
  // The example from AWS's Signature Version 4 query-string documentation.
  it("match the published example", async () => {
    const url = await presign({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      expiresSeconds: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("name one object in the run's bucket, for at most a week", async () => {
    const url = new URL(
      await outputsUrl(
        {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          BACKUP_BUCKET_NAME: "ore-ci-dev",
          R2_ACCESS_KEY_ID: "id",
          R2_SECRET_ACCESS_KEY: "secret",
        },
        "ci-ore-abc",
        "build",
        30 * 24 * 3600,
      ),
    );
    expect(url.host).toBe(`${"a".repeat(32)}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(
      "/ore-ci-dev/runs/ci-ore-abc/outputs/build.tar.gz",
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe(String(7 * 24 * 3600));
  });
});

describe("a matrix step's values", () => {
  it("are exported by the command, not redacted runner env", () => {
    const options = runnerOptions({
      name: "t-20",
      run: "npm test",
      timeoutMinutes: 5,
      env: { MATRIX_NODE: "20" },
    });
    expect(options.env).toEqual({ PATH: STEP_PATH });
    expect(options.command).toContain("\nexport MATRIX_NODE='20'\n");
    expect(options.command).toContain(
      `${btoa("npm test\n")}' | base64 -d > "$ore_tmp/step.sh"`,
    );
  });
});

describe("steps inside steps", () => {
  // ore's own check runs these tests inside a step: a wrapper run there
  // must not touch the running step's script or output.
  it("keep their scripts apart", async () => {
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-nested-"));
    writeFileSync(
      join(dir, "inner.sh"),
      // Longer than the outer script: an outer shell reading on into
      // this one would run its tail as a command.
      boundedCommand(`true ${"x".repeat(200)}`),
    );
    const outer = spawnSync(
      "sh",
      ["-c", boundedCommand("sh inner.sh >/dev/null\necho outer done")],
      {
        encoding: "utf8",
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
        } as unknown as NodeJS.ProcessEnv,
      },
    );
    expect(outer.status).toBe(0);
    expect(outer.stdout).toContain("outer done");
    expect(outer.stdout).not.toContain("not found");
  });

  it("remove their directory however they end", async () => {
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-clean-"));
    // Outputs that match nothing: the pack fails and the shell exits 1
    // early. Its directory is made where this test can look.
    const step = spawnSync(
      "sh",
      [
        "-c",
        boundedCommand("true", ["missing"]).replace(
          "mktemp -d /tmp/ore-step.XXXXXX",
          `mktemp -d ${dir}/step.XXXXXX`,
        ),
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
        } as unknown as NodeJS.ProcessEnv,
      },
    );
    expect(step.status).toBe(1);
    expect(step.stdout).toContain("could not be packed");
    expect(readdirSync(dir).filter((name) => name.startsWith("step."))).toEqual(
      [],
    );
  });
});

describe("live output", () => {
  it("uploads the tail while the command runs, then stops", () => {
    const options = runnerOptions(
      { name: "test", run: "npm test", timeoutMinutes: 5 },
      {},
      undefined,
      "https://example/live",
    );
    expect(options.env).toMatchObject({ ORE_LIVE_URL: "https://example/live" });
    const command = options.command;
    const loop = command.indexOf("while [");
    expect(loop).toBeGreaterThan(-1);
    expect(loop).toBeLessThan(command.indexOf('sh "$ore_tmp/step.sh"'));
    // Its own output goes nowhere, so the step never waits on it.
    expect(command).toContain("done ) >/dev/null 2>&1 &");
    expect(command.lastIndexOf("kill $ore_live")).toBeGreaterThan(
      command.indexOf("ore_status=$?"),
    );
    // A shell that is killed first stops it too, and it stops by itself
    // at the command's deadline.
    expect(command).toContain(
      `trap 'if [ -n "$ore_live" ]; then kill $ore_live 2>/dev/null; fi; rm -rf "$ore_tmp"' EXIT`,
    );
    expect(command).toContain("ore_live_end=$(( $(date +%s) + 300 ))");
  });

  it("is never on for a step with source-control credentials", () => {
    const options = runnerOptions(
      { name: "tag", run: "git push", timeoutMinutes: 5, sourceControl: true },
      {},
      undefined,
      "https://example/live",
    );
    expect(options.env?.["ORE_LIVE_URL"]).toBeUndefined();
    expect(options.command).not.toContain("while [");
  });

  it("is never on for a step with secrets", () => {
    const options = runnerOptions(
      { name: "deploy", run: "deploy", timeoutMinutes: 5, secrets: ["T"] },
      { T: "hush" },
      undefined,
      "https://example/live",
    );
    expect(options.env?.["ORE_LIVE_URL"]).toBeUndefined();
    expect(options.command).not.toContain("while [");
  });
});
