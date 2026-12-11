// The Sandbox container class ore-ci runs steps in: @cloudflare/ci's
// CiSandbox, plus a heartbeat that destroys orphaned containers and a
// deadline after which the container is destroyed whatever its Durable
// Object believes.
//
// Why: when a step asks for a container while none is free, the step
// fails ("There is no container instance that can be provided to this
// Durable Object"), but the platform keeps retrying the start and may
// start the container later. The Durable Object then holds a running
// container while believing its start failed, so its alarm sees "not
// running" and stops, and the container never sleeps: an orphan that
// holds one of the app's instances. Orphans make the next step fail the
// same way, and a rollout restarts them rather than removing them.
//
// Each step gets its own sandbox (a random id per attempt), so a sandbox
// lives for one step. On the Durable Object's first wake it stores a
// deadline, REAP_AFTER_SECONDS away, and schedules a heartbeat every
// HEARTBEAT_SECONDS until then. @cloudflare/ci destroys the sandbox when
// its step ends, failed starts included; destroy() first records that the
// step ended. From then on each heartbeat destroys the container again,
// so an orphan the platform starts after its step gave up is gone within
// HEARTBEAT_SECONDS, whatever the object believes about it. At the
// deadline the heartbeat destroys the container in any case: the last
// resort for a step whose destroy never arrived. A step lasts at most
// MAX_CI_TIMEOUT_MINUTES (60) plus its restore and snapshot, so the
// deadline never cuts a live step short, and a live step has not ended.

//
// It also keeps and replays the records of attempts.ts: how an attempt's
// command ended, so that a retry Workflows makes after losing an attempt
// does not run the command again. The calls involved, all made by
// @cloudflare/ci's runner on this object: startProcess (which command;
// replaced by the replay when a record exists), the process's
// waitForExit (how it ended: a failure or timeout is recorded there) and
// createBackup (a pass is recorded with its snapshot, and a replayed pass
// hands that snapshot back instead of making another).

import { CiSandbox as BaseSandbox } from "@cloudflare/ci/worker";
import {
  ATTEMPT_KEY_ENV,
  MAX_ATTEMPT_OUTPUT_BYTES,
  attemptRecordKey,
  decodeAttempt,
  encodeAttempt,
  parseAttemptKey,
  processFiles,
  replayLine,
  type AttemptRecord,
} from "./attempts";
import { HEARTBEAT_SECONDS, REAP_AFTER_SECONDS, nextHeartbeat } from "./reap";
import { restartedAt } from "./records";

type StartProcess = BaseSandbox["startProcess"];
type CreateBackup = BaseSandbox["createBackup"];
type WaitForProcessExit = (
  processId: string,
  command: string,
  timeout?: number,
) => Promise<{ exitCode: number }>;

// The exit code a command that did not finish in time is replayed with,
// as timeout(1) reports it.
const TIMED_OUT = 124;

// The session token @cloudflare/sandbox's client sends for a sandbox
// without a default session (its DISABLE_SESSION_TOKEN, not exported).
const NO_SESSION = "__DISABLE_SESSION__";

// The deadline, in epoch milliseconds, stored on the first wake so a later
// wake of the same object (a heartbeat's own alarm included) keeps it.
const DEADLINE = "ore:reap-at";
// Set by destroy(): the sandbox's step has ended.
const ENDED = "ore:ended";

export class CiSandbox extends BaseSandbox {
  // This sandbox's step, when its attempts keep records.
  #attempt: {
    runId: string;
    step: string;
    files: { stdout: string; stderr: string };
  } | null = null;
  // The record being replayed in place of the command, if any.
  #replay: AttemptRecord | null = null;

  constructor(...args: ConstructorParameters<typeof BaseSandbox>) {
    super(...args);
    const [ctx] = args;
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.get(DEADLINE)) !== undefined) return;
      await ctx.storage.put(DEADLINE, Date.now() + REAP_AFTER_SECONDS * 1000);
      await this.schedule(HEARTBEAT_SECONDS, "heartbeat");
    });
    // waitForProcessExit is private to the Sandbox class, which the
    // process's waitForExit calls on this object; an own property in its
    // place sees how the command ended.
    const self = this as unknown as { waitForProcessExit: WaitForProcessExit };
    const wait = self.waitForProcessExit.bind(this);
    self.waitForProcessExit = async (processId, command, timeout) => {
      try {
        const result = await wait(processId, command, timeout);
        if (result.exitCode !== 0) await this.#record(result.exitCode);
        return result;
      } catch (error) {
        if (error instanceof Error && error.name === "ProcessReadyTimeoutError")
          await this.#record(TIMED_OUT, `ore: ${error.message}`);
        throw error;
      }
    };
  }

  override async startProcess(
    ...[command, options, ...rest]: Parameters<StartProcess>
  ): ReturnType<StartProcess> {
    const key = parseAttemptKey(options?.env?.[ATTEMPT_KEY_ENV]);
    const files = processFiles(command);
    if (key === null || files === null)
      return super.startProcess(command, options, ...rest);
    this.#attempt = { ...key, files };
    const record = await this.#readRecord();
    if (record === null) return super.startProcess(command, options, ...rest);
    this.#replay = record;
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "ci.attempt_replayed",
        run: key.runId,
        step: key.step,
        exitCode: record.exitCode,
      }),
    );
    return super.startProcess(replayLine(record, files), options, ...rest);
  }

  override async createBackup(
    ...[options, ...rest]: Parameters<CreateBackup>
  ): ReturnType<CreateBackup> {
    const replayed = this.#replay?.snapshot;
    if (replayed !== undefined) return replayed;
    let snapshot: Awaited<ReturnType<CreateBackup>>;
    try {
      snapshot = await super.createBackup(options, ...rest);
    } catch (error) {
      // Once more while the workspace is still here: an upload R2 refused
      // ("put: Please look at https://www.cloudflarestatus.com", 10043)
      // otherwise costs the whole command again.
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "ci.backup_retried",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      snapshot = await super.createBackup(options, ...rest);
    }
    await this.#record(0, undefined, snapshot);
    return snapshot;
  }

  async #readRecord(): Promise<AttemptRecord | null> {
    const attempt = this.#attempt;
    if (attempt === null) return null;
    try {
      const object = await this.env.BACKUP_BUCKET.get(
        attemptRecordKey(attempt.runId, attempt.step),
      );
      if (object === null) return null;
      return decodeAttempt(
        await object.text(),
        await restartedAt(this.env.BACKUP_BUCKET, attempt.runId),
      );
    } catch {
      // No record read: the command runs, as it would without records.
      return null;
    }
  }

  // Records how this attempt's command ended. Never fails the step: a
  // record that cannot be made only means a retry runs the command again.
  async #record(
    exitCode: number,
    note?: string,
    snapshot?: { id: string; dir: string; localBucket?: boolean },
  ): Promise<void> {
    const attempt = this.#attempt;
    if (attempt === null || this.#replay !== null) return;
    try {
      const [stdout, stderr] = await Promise.all([
        this.#readTail(attempt.files.stdout),
        this.#readTail(attempt.files.stderr),
      ]);
      const record: AttemptRecord = {
        at: new Date().toISOString(),
        exitCode,
        stdout:
          note === undefined
            ? stdout
            : `${stdout}${stdout.endsWith("\n") || stdout === "" ? "" : "\n"}${note}\n`,
        stderr,
        ...(snapshot === undefined
          ? {}
          : {
              snapshot: {
                id: snapshot.id,
                dir: snapshot.dir,
                ...(snapshot.localBucket === undefined
                  ? {}
                  : { localBucket: snapshot.localBucket }),
              },
            }),
      };
      await this.env.BACKUP_BUCKET.put(
        attemptRecordKey(attempt.runId, attempt.step),
        encodeAttempt(record),
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "ci.attempt_record_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  async #readTail(path: string): Promise<string> {
    // tail, not readFile: the file may be larger than a record keeps. Run
    // without a shell session, as @cloudflare/ci runs every command here
    // (its sandboxes turn the default session off).
    const result = await this.execWithSessionToken(
      `tail -c ${MAX_ATTEMPT_OUTPUT_BYTES} ${path} 2>/dev/null || true`,
      NO_SESSION,
    );
    return result.stdout;
  }

  override async destroy(): Promise<void> {
    await this.ctx.storage.put(ENDED, true);
    await super.destroy();
  }

  async heartbeat(): Promise<void> {
    const deadline = await this.ctx.storage.get<number>(DEADLINE);
    const delay =
      deadline === undefined ? null : nextHeartbeat(deadline, Date.now());
    if (delay === null) {
      await this.reapOrphan();
      return;
    }
    if ((await this.ctx.storage.get(ENDED)) === true) {
      try {
        await super.destroy();
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "ci.sandbox_sweep_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    await this.schedule(delay, "heartbeat");
  }

  // Also the callback of the deadlines objects scheduled before the
  // heartbeat existed; keep the name.
  async reapOrphan(): Promise<void> {
    console.warn(JSON.stringify({ level: "warn", event: "ci.sandbox_reaped" }));
    await this.destroy();
  }
}
