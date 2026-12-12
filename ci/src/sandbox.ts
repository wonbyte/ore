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
//
// It uploads what a step keeps (uploads.ts): the live tail while the
// process runs, then the test reports and outputs once it has exited,
// all from the container through the bucket binding.
//
// And it decides how workspace snapshots reach R2. With the R2 key pair
// (R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) set, as @cloudflare/ci
// expects, the Sandbox SDK has the container upload and download them
// directly over R2's S3 API with presigned URLs, in parallel parts, and
// mounts them with FUSE. Without it, every snapshot takes the SDK's
// binding path instead ("localBucket"): the archive streams through this
// Durable Object into the bucket binding, and a restore streams it back
// and unpacks it. The archive and its keys in the bucket are the same
// either way, so a snapshot made with the keys restores without them.

import { parseSSEStream } from "@cloudflare/sandbox";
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
import {
  UPLOADS_ENV,
  fileBytes,
  finishUploads,
  liveLoop,
  parseUploads,
  shellQuote,
  type FileEvent,
  type UploadBucket,
  type UploadContainer,
  type UploadPlan,
} from "./uploads";

type StartProcess = BaseSandbox["startProcess"];
type CreateBackup = BaseSandbox["createBackup"];
type RestoreBackup = BaseSandbox["restoreBackup"];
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
// The step's uploads (uploads.ts), stored by process id when its process
// starts, so a wake of the object between start and exit does not lose
// them and no other process is taken for the step's.
const UPLOADS = "ore:uploads";
// The exit status the step's uploads left, once they are done.
const UPLOADED = "ore:uploaded";
// How long one command or file read of an upload may take.
const UPLOAD_EXEC_MS = 30_000;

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
      const plan =
        (await this.ctx.storage.get<UploadPlan>(`${UPLOADS}:${processId}`)) ??
        null;
      const live = plan?.live === true ? this.#startLive(plan, timeout) : null;
      let result: { exitCode: number };
      try {
        result = await wait(processId, command, timeout);
      } catch (error) {
        if (error instanceof Error && error.name === "ProcessReadyTimeoutError")
          await this.#record(TIMED_OUT, `ore: ${error.message}`);
        throw error;
      } finally {
        await live?.stop();
      }
      if (plan !== null) {
        // Once per process, however often its exit is awaited.
        const done = await this.ctx.storage.get<number>(
          `${UPLOADED}:${processId}`,
        );
        if (done !== undefined) result = { ...result, exitCode: done };
        else {
          result = await this.#finishUploads(plan, result, command);
          await this.ctx.storage.put(
            `${UPLOADED}:${processId}`,
            result.exitCode,
          );
        }
      }
      if (result.exitCode !== 0) await this.#record(result.exitCode);
      return result;
    };
  }

  override async startProcess(
    ...[command, options, ...rest]: Parameters<StartProcess>
  ): ReturnType<StartProcess> {
    const started = await this.#startStepProcess(command, options, ...rest);
    const uploads = parseUploads(options?.env?.[UPLOADS_ENV]);
    if (uploads !== null)
      await this.ctx.storage.put(`${UPLOADS}:${started.id}`, uploads);
    return started;
  }

  async #startStepProcess(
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
    ...[given, ...rest]: Parameters<CreateBackup>
  ): ReturnType<CreateBackup> {
    const replayed = this.#replay?.snapshot;
    if (replayed !== undefined) return replayed;
    const options = this.#hasR2Keys() ? given : { ...given, localBucket: true };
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

  // A snapshot made over the S3 API is restored through the binding when
  // the keys are gone: the same archive under the same key.
  override async restoreBackup(
    ...[backup, ...rest]: Parameters<RestoreBackup>
  ): ReturnType<RestoreBackup> {
    return super.restoreBackup(
      this.#hasR2Keys() || backup.localBucket === true
        ? backup
        : { ...backup, localBucket: true },
      ...rest,
    );
  }

  // Whether the Sandbox SDK can presign R2 URLs: both keys, not empty.
  #hasR2Keys(): boolean {
    const env = this.env as {
      R2_ACCESS_KEY_ID?: string;
      R2_SECRET_ACCESS_KEY?: string;
    };
    return (
      (env.R2_ACCESS_KEY_ID ?? "") !== "" &&
      (env.R2_SECRET_ACCESS_KEY ?? "") !== ""
    );
  }

  // Copies the live tail until the process exits, its timeout passes, or
  // the step ends.
  #startLive(
    plan: UploadPlan,
    timeout: number | undefined,
  ): { stop(): Promise<void> } {
    const deadline = Date.now() + (timeout ?? REAP_AFTER_SECONDS * 1000);
    let stopped = false;
    let wake = () => {};
    const wait = async (ms: number): Promise<boolean> => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      if (stopped || Date.now() >= deadline) return false;
      return (await this.ctx.storage.get(ENDED)) !== true;
    };
    const done = liveLoop(
      plan,
      this.#uploadContainer(),
      this.#uploadBucket(),
      wait,
    );
    return {
      stop: async () => {
        stopped = true;
        wake();
        await done;
      },
    };
  }

  // Uploads the reports and outputs once the process has exited, and adds
  // what happened to the step's output. Never throws: an upload that fails
  // fails the step through its exit status (uploads.ts).
  async #finishUploads(
    plan: UploadPlan,
    result: { exitCode: number },
    command: string,
  ): Promise<{ exitCode: number }> {
    let finished;
    try {
      finished = await finishUploads(
        plan,
        result.exitCode,
        this.#uploadContainer(),
        this.#uploadBucket(),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finished = {
        exitCode: plan.outputs && result.exitCode === 0 ? 1 : result.exitCode,
        lines: ["ore: the step's uploads failed"],
        errors: [message],
      };
    }
    for (const error of finished.errors)
      console.error(
        JSON.stringify({
          level: "error",
          event: "ci.upload_failed",
          run: plan.runId,
          step: plan.step,
          error,
        }),
      );
    const files = processFiles(command);
    if (files !== null && finished.lines.length > 0) {
      try {
        await this.execWithSessionToken(
          `printf '%s\\n' ${finished.lines.map(shellQuote).join(" ")} >> ${files.stdout}`,
          NO_SESSION,
          { timeout: UPLOAD_EXEC_MS },
        );
      } catch {
        // The lines are a courtesy; the exit status is the outcome.
      }
    }
    return { ...result, exitCode: finished.exitCode };
  }

  #uploadContainer(): UploadContainer {
    return {
      exec: async (command) => {
        const result = await this.execWithSessionToken(command, NO_SESSION, {
          timeout: UPLOAD_EXEC_MS,
        });
        return { exitCode: result.exitCode, stdout: result.stdout };
      },
      // Base64 keeps every byte; the stream is read as it is written to R2.
      read: async (path) => {
        const stream = await this.client.files.readFileStream(
          path,
          NO_SESSION,
          { encoding: "base64" },
        );
        return fileBytes(parseSSEStream<FileEvent>(stream));
      },
    };
  }

  #uploadBucket(): UploadBucket {
    const bucket = this.env.BACKUP_BUCKET;
    return {
      putStream: async (key, size, body, contentType) => {
        // R2 needs the length up front; FixedLengthStream also fails the
        // upload if the file yields more or fewer bytes than that. The
        // same shape as the Sandbox SDK's own binding path for snapshots.
        const chunks = body[Symbol.asyncIterator]();
        const source = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await chunks.next();
            if (next.done === true) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel(reason) {
            await chunks.return?.(reason);
          },
        });
        const fixed = new FixedLengthStream(size);
        const piping = source.pipeTo(fixed.writable);
        piping.catch(() => {});
        await bucket.put(key, fixed.readable, {
          httpMetadata: { contentType },
        });
        await piping;
      },
      putText: async (key, text, contentType) => {
        await bucket.put(key, text, { httpMetadata: { contentType } });
      },
      head: (key) => bucket.head(key),
    };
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
