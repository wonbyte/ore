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
import { SPOOL_DIR } from "../src/outputs";
import { UPLOADS_ENV } from "../src/uploads";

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
    expect(runnerOptions(step, {}, key).env ?? {}).toMatchObject({
      [ATTEMPT_KEY_ENV]: key,
    });
    expect(runnerOptions(step).env?.[ATTEMPT_KEY_ENV]).toBeUndefined();
    for (const [extra, secrets] of [
      [{ secrets: ["TOKEN"] }, { TOKEN: "t" }],
      [{ sourceControl: true }, {}],
      [{ outputs: ["dist"] }, {}],
      [{ reports: ["junit.xml"] }, {}],
    ] as const) {
      expect(
        runnerOptions({ ...step, ...extra } as typeof step, secrets, key).env?.[
          ATTEMPT_KEY_ENV
        ],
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

  it("hides the spool and the upload plan from the command's environment", async () => {
    const { spawnSync } = await import("node:child_process");
    const run = spawnSync("sh", ["-c", boundedCommand("env; set")], {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        ORE_SPOOL: "/tmp/spool-example",
        ORE_UPLOADS: "outputs:ci-ore-example/build",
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
  // A spool of its own per call, or none.
  const run = async (script: string, cwd: string, spool?: string) => {
    const { spawnSync } = await import("node:child_process");
    return spawnSync("sh", ["-c", script], {
      encoding: "utf8",
      cwd,
      env: {
        PATH: process.env["PATH"] ?? "",
        ...(spool === undefined ? {} : { ORE_SPOOL: spool }),
      } as unknown as NodeJS.ProcessEnv,
    });
  };

  it("are packed after the command whatever its outcome, keeping its status", async () => {
    const { existsSync, mkdtempSync, writeFileSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-reports-"));
    const none = await run(
      boundedCommand("exit 4", [], {}, false, ["junit.xml"]),
      dir,
    );
    expect(none.status).toBe(4);
    expect(none.stdout).toContain("ore: no test reports were written");
    writeFileSync(join(dir, "junit.xml"), "<testsuite/>");
    const spool = join(dir, "spool");
    const failed = await run(
      boundedCommand("echo testing; exit 2", [], {}, false, [
        "*.xml",
        "missing.xml",
      ]),
      dir,
      spool,
    );
    expect(failed.status).toBe(2);
    expect(failed.stdout).toContain("testing");
    // Packed into the spool for the sandbox, which says whether it kept
    // them; the status stands.
    expect(failed.stdout).not.toContain("ore: the step's test reports");
    expect(existsSync(join(spool, "reports.tar.gz"))).toBe(true);
    // Without a spool (a wrapper run by a step's own command): said, and
    // the status stands.
    const nowhere = await run(
      boundedCommand("exit 2", [], {}, false, ["junit.xml"]),
      dir,
    );
    expect(nowhere.status).toBe(2);
    expect(nowhere.stdout).toContain(
      "ore: the step's test reports could not be kept",
    );
    // Overlapping patterns and a name with a space: each file packed once.
    writeFileSync(join(dir, "unit tests.xml"), "<testsuite/>");
    const again = join(dir, "spool-2");
    const listed = await run(
      boundedCommand("true", [], {}, false, ["*.xml", "junit.xml"]),
      dir,
      again,
    );
    expect(listed.status).toBe(0);
    expect(
      execFileSync("tar", ["-tzf", join(again, "reports.tar.gz")], {
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .sort(),
    ).toEqual(["junit.xml", "unit tests.xml"]);
  });

  it("are packed even when the command runs out of time", async () => {
    const { existsSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-reports-"));
    const hung = await run(
      boundedCommand(
        "echo '<testsuite/>' > junit.xml; sh -c 'sleep 30'",
        [],
        {},
        false,
        ["junit.xml"],
        1,
      ),
      dir,
      join(dir, "spool"),
    );
    expect(hung.status).toBe(124);
    expect(hung.stdout).toContain("ore: the command did not finish within");
    expect(existsSync(join(dir, "spool", "reports.tar.gz"))).toBe(true);
  });

  it("get a place in the upload plan and extra time", () => {
    const spec = {
      name: "test",
      run: "npm test",
      timeoutMinutes: 5,
      reports: ["junit.xml"],
    };
    const options = runnerOptions(spec, {}, "ci-ore-abc/test");
    expect(options.env).toMatchObject({
      [UPLOADS_ENV]: "reports,live:ci-ore-abc/test",
      ORE_SPOOL: SPOOL_DIR,
    });
    expect(options.config?.commandTimeoutMs).toBe(7 * 60_000);
    expect(() => runnerOptions(spec, {})).toThrow(
      /no place for its test reports/,
    );
  });
});

describe("a step's outputs", () => {
  it("are packed into the spool only after the command passes", () => {
    const command = boundedCommand("npm run build", [
      "dist",
      "coverage/*.json",
    ]);
    const pass = command.indexOf("if [ $ore_status -eq 0 ]");
    expect(pass).toBeGreaterThan(command.indexOf("tail -c"));
    expect(command).toContain(
      'tar -czf "${ore_tmp:-/tmp}/outputs.tar.gz" -- dist coverage/*.json',
    );
    expect(command).toContain('"$ore_spool/outputs.tar.gz"');
    expect(command).not.toContain("curl");
    expect(command.trimEnd().endsWith("exit $ore_status")).toBe(true);
    expect(boundedCommand("true")).not.toContain("tar ");
  });

  it("are left in the spool, and fail the step without one", async () => {
    const { spawnSync } = await import("node:child_process");
    const { existsSync, mkdirSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-outputs-"));
    mkdirSync(join(dir, "dist"));
    const run = (spool?: string) =>
      spawnSync("sh", ["-c", boundedCommand("echo built", ["dist"])], {
        encoding: "utf8",
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
          ...(spool === undefined ? {} : { ORE_SPOOL: spool }),
        } as unknown as NodeJS.ProcessEnv,
      });
    const kept = run(join(dir, "spool"));
    expect(kept.status).toBe(0);
    expect(existsSync(join(dir, "spool", "outputs.tar.gz"))).toBe(true);
    const nowhere = run();
    expect(nowhere.status).toBe(1);
    expect(nowhere.stdout).toContain(
      "ore: the step's outputs could not be kept",
    );
  });

  it("get a place in the upload plan, and need one", () => {
    const spec = {
      name: "build",
      run: "make",
      timeoutMinutes: 5,
      outputs: ["dist"],
    };
    expect(runnerOptions(spec, {}, "ci-ore-abc/build").env).toMatchObject({
      [UPLOADS_ENV]: "outputs,live:ci-ore-abc/build",
      ORE_SPOOL: SPOOL_DIR,
    });
    expect(() => runnerOptions(spec, {})).toThrow(/no place for its outputs/);
    expect(() => runnerOptions(spec, {}, "not a key")).toThrow(
      /no place for its outputs/,
    );
    // The build keeps its whole limit; packing and uploading get their own.
    expect(
      runnerOptions(spec, {}, "ci-ore-abc/build").config?.commandTimeoutMs,
    ).toBe(15 * 60_000);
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
  it("links the output file into the spool for the sandbox to tail", async () => {
    const options = runnerOptions(
      { name: "test", run: "npm test", timeoutMinutes: 5 },
      {},
      "ci-ore-abc/test",
    );
    expect(options.env).toMatchObject({
      [UPLOADS_ENV]: "live:ci-ore-abc/test",
      ORE_SPOOL: SPOOL_DIR,
    });
    const command = options.command;
    const link = command.indexOf('ln -sf "$ore_tmp/output" "$ore_spool/live"');
    expect(link).toBeGreaterThan(-1);
    expect(link).toBeLessThan(command.indexOf('sh "$ore_tmp/step.sh"'));
    // Nothing in the container uploads anything.
    expect(command).not.toContain("curl");
    expect(command).not.toContain("while [");
    // The link really reaches the output while the command runs.
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ore-live-"));
    const spool = join(dir, "spool");
    const seen = spawnSync(
      "sh",
      [
        "-c",
        boundedCommand(
          `echo first; cat ${spool}/live > ${dir}/seen`,
          [],
          {},
          true,
        ),
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "",
          ORE_SPOOL: spool,
        } as unknown as NodeJS.ProcessEnv,
      },
    );
    expect(seen.status).toBe(0);
    expect(readFileSync(join(dir, "seen"), "utf8")).toBe("first\n");
  });

  it("is never on for a step with source-control credentials", () => {
    const options = runnerOptions(
      { name: "tag", run: "git push", timeoutMinutes: 5, sourceControl: true },
      {},
      "ci-ore-abc/tag",
    );
    expect(options.env?.[UPLOADS_ENV]).toBeUndefined();
    expect(options.command).not.toContain("ln -sf");
  });

  it("is never on for a step with secrets", () => {
    const options = runnerOptions(
      { name: "deploy", run: "deploy", timeoutMinutes: 5, secrets: ["T"] },
      { T: "hush" },
      "ci-ore-abc/deploy",
    );
    expect(options.env?.[UPLOADS_ENV]).toBeUndefined();
    expect(options.command).not.toContain("ln -sf");
  });

  it("is off without a step key", () => {
    const options = runnerOptions({
      name: "test",
      run: "npm test",
      timeoutMinutes: 5,
    });
    expect(options.env).toEqual({ PATH: STEP_PATH });
    expect(options.command).not.toContain("ln -sf");
  });
});
