// Bounds on what a tool returns. An agent reads every character of a
// result into its context, so no tool answers with a whole large file,
// log or diff: text is paged by lines, and any result is cut at a size
// with a note that says so and how to see the rest.

// The most characters of one tool result.
export const MAX_RESULT_CHARS = 60_000;

// Lines of a file or log in one page: the default and the most.
export const DEFAULT_PAGE_LINES = 400;
export const MAX_PAGE_LINES = 2_000;

// A JSON value as a tool's text, cut at `limit` characters with a note.
export function jsonText(value: unknown, limit = MAX_RESULT_CHARS): string {
  const text = JSON.stringify(value, null, 1);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[truncated: showing ${limit} of ${text.length} characters; narrow the request (a path, a smaller limit, a page cursor) to see the rest]`;
}

export interface LinePage {
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  // Lines before or after this page that it does not show.
  readonly truncated: boolean;
  // The startLine of the next page, when there is one.
  readonly nextStartLine?: number;
  // The startLine of the page before, when the page ends at the end of
  // the text and leaves lines out before it.
  readonly previousStartLine?: number;
  readonly text: string;
}

// A page of `text` by lines (1-based, inclusive). Without `startLine`,
// `fromEnd` pages from the end (a log's tail), else from the start. The
// page also stops short of `maxChars`, at a line's end where it can.
export function pageLines(
  text: string,
  options: {
    readonly startLine?: number | undefined;
    readonly maxLines?: number | undefined;
    readonly fromEnd?: boolean;
    readonly maxChars?: number;
  },
): LinePage {
  const lines = text.split("\n");
  // A final newline ends the last line; it does not start another.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = text === "" ? 0 : lines.length;
  const count = Math.min(
    Math.max(1, options.maxLines ?? DEFAULT_PAGE_LINES),
    MAX_PAGE_LINES,
  );
  const maxChars = options.maxChars ?? MAX_RESULT_CHARS - 2_000;
  let start: number;
  if (options.startLine !== undefined)
    start = Math.min(Math.max(1, options.startLine), Math.max(1, total));
  else if (options.fromEnd === true) start = Math.max(1, total - count + 1);
  else start = 1;
  let end = Math.min(total, start + count - 1);
  let chosen = lines.slice(start - 1, end);
  let shown = chosen.join("\n");
  if (shown.length > maxChars) {
    // From the end: keep the last lines, the ones a tail is read for.
    const fromEnd = options.fromEnd === true && options.startLine === undefined;
    let size = 0;
    const kept: string[] = [];
    const ordered = fromEnd ? [...chosen].reverse() : chosen;
    for (const line of ordered) {
      if (size + line.length + 1 > maxChars) break;
      kept.push(line);
      size += line.length + 1;
    }
    if (kept.length === 0) {
      // One line longer than the page: its first characters.
      kept.push(`${(ordered[0] ?? "").slice(0, maxChars)} [line cut]`);
    }
    if (fromEnd) {
      kept.reverse();
      start = end - kept.length + 1;
    } else end = start + kept.length - 1;
    chosen = kept;
    shown = chosen.join("\n");
  }
  return {
    startLine: total === 0 ? 0 : start,
    endLine: total === 0 ? 0 : end,
    totalLines: total,
    truncated: start > 1 || end < total,
    ...(end < total ? { nextStartLine: end + 1 } : {}),
    ...(start > 1 && end >= total
      ? { previousStartLine: Math.max(1, start - count) }
      : {}),
    text: shown,
  };
}

// A string cut at `limit` characters, said so at its end.
export function clip(value: unknown, limit: number): unknown {
  if (typeof value !== "string" || value.length <= limit) return value;
  return `${value.slice(0, limit)} [cut: ${value.length - limit} more characters]`;
}
