// The lines a file view's address selects: "#L12" is one line,
// "#L12-L20" a range, written however it was clicked (a range ends
// where the shift-click landed, so "#L20-L12" reads as 12 to 20).
// Import-free: the client marks and scrolls to these lines, and the
// tests check the parsing without a browser.

export interface LineRange {
  // First and last line, 1-based, first <= last.
  readonly start: number;
  readonly end: number;
}

// The most lines one range may span: the file view numbers at most
// MAX_NUMBERED_LINES (5,000) lines, so a range never needs more.
const MAX_LINE = 1_000_000;

// "L12", "L12-L20" or "L12-20" (the hash without its "#"); null for
// anything else, so other anchors on the page keep their meaning.
export function parseLineRange(hash: string): LineRange | null {
  const match = /^L([0-9]{1,7})(?:-L?([0-9]{1,7}))?$/.exec(hash);
  if (match === null) return null;
  const a = Number(match[1]);
  const b = match[2] === undefined ? a : Number(match[2]);
  if (a < 1 || b < 1 || a > MAX_LINE || b > MAX_LINE) return null;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

// The hash for a range, without its "#": "L12" for one line.
export function formatLineRange(range: LineRange): string {
  return range.start === range.end
    ? `L${range.start}`
    : `L${range.start}-L${range.end}`;
}

// The selection after a click on line `line`. A plain click selects that
// line; a shift-click stretches from the line clicked before (the
// current selection's start, or its end when the click is above it) to
// this one, as text editors and other forges do.
export function clickLine(
  current: LineRange | null,
  line: number,
  extend: boolean,
): LineRange {
  if (!extend || current === null) return { start: line, end: line };
  const anchor = line < current.start ? current.end : current.start;
  return { start: Math.min(anchor, line), end: Math.max(anchor, line) };
}
