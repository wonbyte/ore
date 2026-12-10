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

import { CiSandbox as BaseSandbox } from "@cloudflare/ci/worker";
import { HEARTBEAT_SECONDS, REAP_AFTER_SECONDS, nextHeartbeat } from "./reap";

// The deadline, in epoch milliseconds, stored on the first wake so a later
// wake of the same object (a heartbeat's own alarm included) keeps it.
const DEADLINE = "ore:reap-at";
// Set by destroy(): the sandbox's step has ended.
const ENDED = "ore:ended";

export class CiSandbox extends BaseSandbox {
  constructor(...args: ConstructorParameters<typeof BaseSandbox>) {
    super(...args);
    const [ctx] = args;
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.get(DEADLINE)) !== undefined) return;
      await ctx.storage.put(DEADLINE, Date.now() + REAP_AFTER_SECONDS * 1000);
      await this.schedule(HEARTBEAT_SECONDS, "heartbeat");
    });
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
