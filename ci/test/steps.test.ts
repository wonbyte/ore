import { describe, expect, it } from "vitest";
import { open, runSecretsContext, seal } from "../../src/ci/sealed";
import {
  boundedCommand,
  openSecrets,
  runnerOptions,
  STEP_OUTPUT_BYTES,
  STEP_PATH,
} from "../src/steps";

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
        retries: { limit: 0 },
        commandTimeoutMs: 600_000,
        timeout: 660_000,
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

  it("keeps stderr, failures and an exit inside the command", async () => {
    const failed = await sh(boundedCommand("echo out; echo err >&2; exit 3"));
    expect(failed.status).toBe(3);
    expect(failed.stdout).toBe("out\nerr\n");
    const multiline = await sh(boundedCommand("echo one\necho two"));
    expect(multiline.stdout).toBe("one\ntwo\n");
  });
});
