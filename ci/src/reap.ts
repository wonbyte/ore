// When ore-ci stops and destroys a CI sandbox whatever its Durable Object
// believes (see sandbox.ts). Kept apart from sandbox.ts, which imports
// Workers-only modules, so tests and wrangler.jsonc checks can read it.

import { MAX_CI_TIMEOUT_MINUTES } from "../../src/ci/contract";

export const REAP_AFTER_SECONDS = (MAX_CI_TIMEOUT_MINUTES + 15) * 60;
export const HEARTBEAT_SECONDS = 5 * 60;

// The delay in seconds to a sandbox's next heartbeat, or null once its
// deadline (epoch milliseconds) has passed. The last beat lands on the
// deadline.
export function nextHeartbeat(deadline: number, now: number): number | null {
  if (now >= deadline) return null;
  return Math.min(HEARTBEAT_SECONDS, Math.ceil((deadline - now) / 1000));
}
