// The heartbeat that keeps a CI sandbox's alarm alive until its deadline.
import { describe, expect, it } from "vitest";
import {
  HEARTBEAT_SECONDS,
  REAP_AFTER_SECONDS,
  nextHeartbeat,
} from "../src/reap";

describe("nextHeartbeat", () => {
  it("beats every HEARTBEAT_SECONDS while the deadline is far", () => {
    const now = 1_000_000;
    expect(nextHeartbeat(now + REAP_AFTER_SECONDS * 1000, now)).toBe(
      HEARTBEAT_SECONDS,
    );
  });

  it("lands the last beat on the deadline", () => {
    const now = 1_000_000;
    expect(nextHeartbeat(now + 61_500, now)).toBe(62);
  });

  it("stops at the deadline", () => {
    expect(nextHeartbeat(1_000, 1_000)).toBeNull();
    expect(nextHeartbeat(1_000, 2_000)).toBeNull();
  });

  it("beats well inside the idle stop and the deadline", () => {
    expect(HEARTBEAT_SECONDS).toBeLessThan(10 * 60);
    expect(REAP_AFTER_SECONDS % HEARTBEAT_SECONDS).toBe(0);
  });
});
