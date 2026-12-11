// Reading a failed run for whoever fixes it: a step's log a page of lines
// at a time, the first line of it that looks like an error, the exit code
// in a step's failure, and failed test cases trimmed to a size an agent
// reads in one call. Pure: text in, bounded text out. The log is the
// repository's commands' output, so every piece is capped.

import type { FailedCase } from "./junit";

// A page of a log: at most this many lines, each cut to MAX_LINE_CHARS,
// and at most MAX_PAGE_BYTES of text in all.
export const MAX_PAGE_LINES = 1000;
export const DEFAULT_PAGE_LINES = 200;
export const MAX_LINE_CHARS = 2000;
export const MAX_PAGE_BYTES = 64 * 1024;

export interface LogPage {
  readonly text: string;
  // Lines in the whole log.
  readonly total: number;
  // The first and last line served, counting from 1; end is start - 1
  // when none was.
  readonly start: number;
  readonly end: number;
}

export class PageError extends Error {}

// The log's lines: a final newline ends the last line rather than
// starting an empty one.
export function logLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// `start` counts from 1; negative counts back from the end (-1 is the last
// line). Without `start` the page is the log's last `lines` lines.
export function pageLog(
  text: string,
  start: string | null,
  lines: string | null,
): LogPage {
  const all = logLines(text);
  const count = lines === null ? DEFAULT_PAGE_LINES : integer(lines, "lines");
  if (count < 1 || count > MAX_PAGE_LINES)
    throw new PageError(`lines must be from 1 to ${MAX_PAGE_LINES}`);
  let first: number;
  if (start === null) first = Math.max(1, all.length - count + 1);
  else {
    const given = integer(start, "start");
    if (given === 0)
      throw new PageError("start counts from 1, or back from the end below 0");
    first = given > 0 ? given : Math.max(1, all.length + given + 1);
  }
  const out: string[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (let at = first; at <= all.length && out.length < count; at++) {
    const line = cut(all[at - 1] ?? "", MAX_LINE_CHARS);
    const size = encoder.encode(line).byteLength + 1;
    // Always at least one line, so a reader can page on.
    if (out.length > 0 && bytes + size > MAX_PAGE_BYTES) break;
    out.push(line);
    bytes += size;
  }
  return {
    text: out.map((line) => `${line}\n`).join(""),
    total: all.length,
    start: first,
    end: first + out.length - 1,
  };
}

function integer(value: string, what: string): number {
  if (!/^-?[0-9]{1,9}$/.test(value))
    throw new PageError(`${what} must be a whole number`);
  return Number(value);
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// Lines that commonly start a failure: an exception or error type
// (TypeError:, AssertionError, java.lang.IllegalStateException), an
// "error:" or "ERROR" line (with a code, as rustc and tsc write them), a
// test runner's FAIL, fatal: and panic:, npm's own errors and a Python
// traceback. Conservative: a line has to look like one at its start or
// at a file position.
const ERROR_LINES: readonly RegExp[] = [
  /^\s*(?:[\w$.]+\.)?[A-Z][A-Za-z0-9]*(?:Error|Exception)\b(?::|\s*$|\s+\[)/,
  /^\s*(?:error|ERROR|Error)(?:\[[A-Za-z0-9_-]{1,20}\])?(?::|\s)/,
  /^\s*(?:FAIL|FAILED)\b/,
  /^\s*(?:fatal|panic):/,
  /^npm (?:ERR!|error)/,
  /^Traceback \(most recent call last\)/,
  /:\d+(?::\d+)?:? (?:error|fatal error)\b/,
  /\(\d+,\d+\): error [A-Z]+\d+:/,
  /\berror TS\d+:/,
];

// Lines of context kept after the matching line, and the most text.
export const FIRST_ERROR_CONTEXT = 3;
export const MAX_FIRST_ERROR_CHARS = 1000;
const MAX_FIRST_ERROR_LINE = 300;

export interface FirstError {
  // The matching line's number in the log, counting from 1.
  readonly line: number;
  readonly text: string;
}

// The first line of a log that matches an error pattern, with the few
// lines after it, or undefined. ore-ci's own framing ("=== stdout ===")
// is skipped.
export function firstError(log: string): FirstError | undefined {
  const lines = logLines(log);
  for (const [index, line] of lines.entries()) {
    if (/^=== (stdout|stderr) ===$/.test(line)) continue;
    if (!ERROR_LINES.some((pattern) => pattern.test(line))) continue;
    const kept: string[] = [];
    for (
      let at = index;
      at < lines.length && at <= index + FIRST_ERROR_CONTEXT;
      at++
    ) {
      const each = lines[at] ?? "";
      if (at > index && (each.trim() === "" || /^=== /.test(each))) break;
      kept.push(cut(each, MAX_FIRST_ERROR_LINE));
    }
    return {
      line: index + 1,
      text: cut(kept.join("\n"), MAX_FIRST_ERROR_CHARS),
    };
  }
  return undefined;
}

// The exit code in @cloudflare/ci's failure message ("<step> failed with
// exit code 1"), if it has one.
export function exitCodeOf(error: string | undefined): number | undefined {
  const match = /\bfailed with exit code (\d{1,3})\b/.exec(error ?? "");
  if (match === null) return undefined;
  const code = Number(match[1]);
  return code <= 255 ? code : undefined;
}

// A failed case as the failures route and a run's failure summary show
// it: the case's file when the report names one (or its class plainly is
// one), its message, and the first lines of its stack.
export const MAX_STACK_LINES = 15;
export const MAX_STACK_CHARS = 1500;
export const MAX_RUN_FAILED_CASES = 50;
// In a run's failure summary, fewer.
export const MAX_SUMMARY_CASES = 10;

export interface FailedCaseView {
  readonly step: string;
  readonly name: string;
  readonly suite: string;
  readonly classname?: string;
  readonly file?: string;
  readonly kind: "failure" | "error";
  readonly message?: string;
  readonly stack?: string;
}

const SOURCE_FILE =
  /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/@+-]{1,300}\.(?:[cm]?[jt]sx?|py|go|rb|rs|java|kt|php|cs|swift|ex|exs)$/;

export function caseView(step: string, failed: FailedCase): FailedCaseView {
  const file =
    failed.file ??
    (failed.classname !== undefined && SOURCE_FILE.test(failed.classname)
      ? failed.classname
      : undefined);
  const stack =
    failed.detail === undefined ? undefined : trimStack(failed.detail);
  return {
    step,
    name: failed.name,
    suite: failed.suite,
    ...(failed.classname !== undefined ? { classname: failed.classname } : {}),
    ...(file !== undefined ? { file } : {}),
    kind: failed.kind,
    ...(failed.message !== undefined ? { message: failed.message } : {}),
    ...(stack !== undefined && stack !== "" ? { stack } : {}),
  };
}

export function trimStack(detail: string): string {
  const lines = detail.split("\n");
  const kept = lines.slice(0, MAX_STACK_LINES).join("\n");
  const cutLines = lines.length > MAX_STACK_LINES;
  const text = cut(kept, MAX_STACK_CHARS);
  return cutLines && text === kept ? `${text}\n…` : text;
}
