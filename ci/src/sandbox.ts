// The Sandbox container class ore-ci runs steps in: @cloudflare/ci's
// CiSandbox, plus a deadline after which the container is destroyed
// whatever its Durable Object believes.
//
// Why: when a step asks for a container while none is free, the step
// fails ("There is no container instance that can be provided to this
// Durable Object"), but the platform keeps retrying the start and may
// start the container later. The Durable Object then holds a running
// container while believing its start failed, so its alarm sees "not
// running", deletes itself, and the container never sleeps: an orphan
// that holds one of the app's instances until a rollout replaces it.
// Orphans make the next step fail the same way.
//
// Each step gets its own sandbox (a random id per attempt), so a sandbox
// lives for one step. The deadline is set on the Durable Object's first
// wake and kept in its storage. Its callback runs from the alarm whether
// or not the object thinks the container is running, so an orphan is
// destroyed at the latest REAP_AFTER_SECONDS after its step began. A step
// lasts at most MAX_CI_TIMEOUT_MINUTES (60) plus its restore and snapshot,
// and @cloudflare/ci destroys the sandbox when the step ends, so the
// deadline never cuts a live step short.

import { CiSandbox as BaseSandbox } from "@cloudflare/ci/worker";
import { MAX_CI_TIMEOUT_MINUTES } from "../../src/ci/contract";

export const REAP_AFTER_SECONDS = (MAX_CI_TIMEOUT_MINUTES + 15) * 60;
// Set in storage once the deadline is scheduled, so a later wake of the
// same object (the deadline's own alarm included) does not push it back.
const SCHEDULED = "ore:reap-scheduled";

export class CiSandbox extends BaseSandbox {
  constructor(...args: ConstructorParameters<typeof BaseSandbox>) {
    super(...args);
    const [ctx] = args;
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.get(SCHEDULED)) === true) return;
      await this.schedule(REAP_AFTER_SECONDS, "reapOrphan");
      await ctx.storage.put(SCHEDULED, true);
    });
  }

  async reapOrphan(): Promise<void> {
    console.warn(JSON.stringify({ level: "warn", event: "ci.sandbox_reaped" }));
    await this.destroy();
  }
}
