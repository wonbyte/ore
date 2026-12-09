// Selected lines of a file view (src/ui/lines.ts): the address forms,
// and what a click or shift-click selects.

import { describe, expect, it } from "vitest";
import { clickLine, formatLineRange, parseLineRange } from "../src/ui/lines";

describe("line ranges", () => {
  it("reads one line and ranges in either order", () => {
    expect(parseLineRange("L12")).toEqual({ start: 12, end: 12 });
    expect(parseLineRange("L12-L20")).toEqual({ start: 12, end: 20 });
    expect(parseLineRange("L12-20")).toEqual({ start: 12, end: 20 });
    expect(parseLineRange("L20-L12")).toEqual({ start: 12, end: 20 });
  });

  it("leaves other anchors alone", () => {
    for (const hash of [
      "",
      "L",
      "L0",
      "L-3",
      "L1-L0",
      "comment-12",
      "file-0",
      "L12x",
      "l12",
      "L99999999",
    ])
      expect(parseLineRange(hash)).toBeNull();
  });

  it("writes the shortest form back", () => {
    expect(formatLineRange({ start: 7, end: 7 })).toBe("L7");
    expect(formatLineRange({ start: 7, end: 9 })).toBe("L7-L9");
    for (const hash of ["L7", "L7-L9"])
      expect(formatLineRange(parseLineRange(hash)!)).toBe(hash);
  });

  it("selects the clicked line, and a shift-click stretches to it", () => {
    expect(clickLine(null, 5, false)).toEqual({ start: 5, end: 5 });
    expect(clickLine(null, 5, true)).toEqual({ start: 5, end: 5 });
    expect(clickLine({ start: 3, end: 3 }, 9, false)).toEqual({
      start: 9,
      end: 9,
    });
    expect(clickLine({ start: 3, end: 3 }, 9, true)).toEqual({
      start: 3,
      end: 9,
    });
    // Below the start, the range keeps its start; above it, its end.
    expect(clickLine({ start: 10, end: 20 }, 15, true)).toEqual({
      start: 10,
      end: 15,
    });
    expect(clickLine({ start: 10, end: 20 }, 4, true)).toEqual({
      start: 4,
      end: 20,
    });
  });
});
