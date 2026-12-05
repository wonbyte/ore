// Keyboard shortcuts (src/ui/shortcuts.ts): key sequences, the help
// table, and the targets the pages mark for them.

import { describe, expect, it } from "vitest";
import { SHORTCUTS, step } from "../src/ui/shortcuts";

describe("keyboard shortcuts", () => {
  it("makes two-key shortcuts from a prefix", () => {
    expect(step(null, "g")).toEqual({ shortcut: null, pending: "g" });
    expect(step("g", "i")).toEqual({ shortcut: "g i", pending: null });
    // Any key after the prefix completes it, even another g.
    expect(step("g", "g")).toEqual({ shortcut: "g g", pending: null });
    expect(step(null, "?")).toEqual({ shortcut: "?", pending: null });
    expect(step(null, "j")).toEqual({ shortcut: "j", pending: null });
  });

  it("lists each shortcut once", () => {
    const keys = SHORTCUTS.flatMap((group) =>
      group.items.map((item) => item.keys),
    );
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys)
      expect(key === "Escape" || key.split(" ").length <= 2).toBe(true);
  });
});
