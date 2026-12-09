// A step's test reports, read into a summary: the runner packs the JUnit
// XML files a step names under "reports" into one .tar.gz (ci/src/outputs.ts)
// and ore-ci keeps it; this unpacks it, walks the tar and reads each file's
// <testcase> elements. Everything in it is written by the repository's own
// commands, so every count and length is capped and nothing is trusted: a
// file that is not XML is skipped and named, never an error for the page.

import { MAX_CI_REPORT_UNPACKED_BYTES } from "./contract";

// The most report files read, failed cases listed, and characters kept of
// one failure's message and detail.
export const MAX_REPORT_FILES = 200;
export const MAX_FAILED_CASES = 50;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_DETAIL_CHARS = 4000;

export interface FailedCase {
  readonly suite: string;
  readonly name: string;
  readonly classname?: string;
  readonly file?: string;
  readonly kind: "failure" | "error";
  readonly message?: string;
  readonly detail?: string;
}

export interface TestReport {
  readonly files: number;
  readonly tests: number;
  readonly passed: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly timeMs: number;
  // The cases that failed or errored, at most MAX_FAILED_CASES of them.
  readonly failed: readonly FailedCase[];
  // More failed than listed, files beyond MAX_REPORT_FILES, or an archive
  // larger unpacked than ore reads.
  readonly truncated: boolean;
  // Files in the archive that were not JUnit XML.
  readonly unreadable: readonly string[];
}

export class ReportError extends Error {}

// The packed archive, unpacked and read. Throws ReportError when it is not
// a gzip-compressed tar at all.
export async function readTestReport(
  body: ReadableStream<Uint8Array>,
): Promise<TestReport> {
  const { bytes, truncated } = await gunzip(body);
  const files = untar(bytes);
  const summary = new Summary();
  if (truncated) summary.truncated = true;
  let read = 0;
  for (const file of files) {
    if (read === MAX_REPORT_FILES) {
      summary.truncated = true;
      break;
    }
    read++;
    const text = decode(file.data);
    if (text === null || !summary.read(text)) summary.unreadable(file.name);
  }
  return summary.result(read);
}

async function gunzip(
  body: ReadableStream<Uint8Array>,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = body.pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = MAX_CI_REPORT_UNPACKED_BYTES - total;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        total += room;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    throw new ReportError("the test reports are not a gzip archive");
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, truncated };
}

interface TarFile {
  readonly name: string;
  readonly data: Uint8Array;
}

const latin1 = new TextDecoder("latin1");

function field(header: Uint8Array, from: number, length: number): string {
  const slice = header.subarray(from, from + length);
  const end = slice.indexOf(0);
  return latin1.decode(end === -1 ? slice : slice.subarray(0, end));
}

// The regular files in a tar (ustar or GNU), in order. A header that does
// not check out ends the walk: what came before it still counts.
export function untar(bytes: Uint8Array): TarFile[] {
  const files: TarFile[] = [];
  let at = 0;
  let longName: string | null = null;
  while (at + 512 <= bytes.byteLength) {
    const header = bytes.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumOk(header)) {
      if (files.length === 0)
        throw new ReportError("the test reports are not a tar archive");
      break;
    }
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) break;
    const type = String.fromCharCode(header[156] ?? 0);
    const start = at + 512;
    const data = bytes.subarray(
      start,
      Math.min(start + size, bytes.byteLength),
    );
    at = start + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = field(data, 0, data.byteLength);
      continue;
    }
    const prefix = field(header, 257, 6).startsWith("ustar")
      ? field(header, 345, 155)
      : "";
    const name =
      longName ?? (prefix === "" ? "" : `${prefix}/`) + field(header, 0, 100);
    longName = null;
    if (type === "0" || type === "\0") files.push({ name, data });
  }
  return files;
}

function checksumOk(header: Uint8Array): boolean {
  const stored = parseInt(field(header, 148, 8).trim(), 8);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++)
    sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  return sum === stored;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function decode(data: Uint8Array): string | null {
  try {
    return utf8.decode(data);
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function unescape(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all, entity) => {
    if (entity.startsWith("#")) {
      const code =
        entity[1] === "x"
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[entity] ?? all;
  });
}

const ATTRIBUTE = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function attributes(source: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE))
    found.set(match[1] as string, unescape(match[2] ?? match[3] ?? ""));
  return found;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function seconds(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

interface OpenCase {
  readonly suite: string;
  readonly name: string;
  readonly classname?: string;
  readonly file?: string;
  outcome: "passed" | "failure" | "error" | "skipped";
  message?: string;
  detail: string;
  inOutcome: boolean;
}

class Summary {
  tests = 0;
  failures = 0;
  errors = 0;
  skipped = 0;
  time = 0;
  failed: FailedCase[] = [];
  truncated = false;
  #unreadable: string[] = [];

  unreadable(name: string): void {
    if (this.#unreadable.length < MAX_REPORT_FILES) this.#unreadable.push(name);
  }

  // One file's cases. False when it holds no <testsuite> or <testsuites>.
  read(text: string): boolean {
    const suites: string[] = [];
    let current: OpenCase | null = null;
    let sawSuite = false;
    let at = 0;
    const length = text.length;
    while (at < length) {
      const open = text.indexOf("<", at);
      if (open === -1) {
        if (current?.inOutcome === true) this.#text(current, text.slice(at));
        break;
      }
      if (current?.inOutcome === true && open > at)
        this.#text(current, unescape(text.slice(at, open)));
      if (text.startsWith("<!--", open)) {
        const end = text.indexOf("-->", open + 4);
        at = end === -1 ? length : end + 3;
        continue;
      }
      if (text.startsWith("<![CDATA[", open)) {
        const end = text.indexOf("]]>", open + 9);
        const stop = end === -1 ? length : end;
        if (current?.inOutcome === true)
          this.#text(current, text.slice(open + 9, stop));
        at = end === -1 ? length : end + 3;
        continue;
      }
      if (text.startsWith("<?", open) || text.startsWith("<!", open)) {
        const end = text.indexOf(">", open + 2);
        at = end === -1 ? length : end + 1;
        continue;
      }
      const close = tagEnd(text, open + 1);
      if (close === -1) break;
      at = close + 1;
      const tag = text.slice(open + 1, close);
      const closing = tag.startsWith("/");
      const selfClosing = tag.endsWith("/");
      const body = tag.slice(closing ? 1 : 0, selfClosing ? -1 : undefined);
      const nameMatch = /^[A-Za-z_][\w:.-]*/.exec(body);
      if (nameMatch === null) continue;
      const element = nameMatch[0];
      if (closing) {
        if (element === "testsuite") suites.pop();
        else if (element === "testcase" && current !== null) {
          this.#finish(current);
          current = null;
        } else if (
          (element === "failure" || element === "error") &&
          current !== null
        )
          current.inOutcome = false;
        continue;
      }
      const attrs = attributes(body.slice(element.length));
      if (element === "testsuites") sawSuite = true;
      else if (element === "testsuite") {
        sawSuite = true;
        if (!selfClosing) suites.push(attrs.get("name") ?? "");
      } else if (element === "testcase") {
        if (current !== null) this.#finish(current);
        const classname = attrs.get("classname");
        const file = attrs.get("file");
        this.time += seconds(attrs.get("time"));
        current = {
          suite: suites[suites.length - 1] ?? "",
          name: attrs.get("name") ?? "",
          ...(classname === undefined ? {} : { classname }),
          ...(file === undefined ? {} : { file }),
          outcome: "passed",
          detail: "",
          inOutcome: false,
        };
        if (selfClosing) {
          this.#finish(current);
          current = null;
        }
      } else if (current !== null) {
        if (element === "failure" || element === "error") {
          // An error outranks a failure; the first of each kind is kept.
          if (current.outcome !== "error" && current.outcome !== element) {
            current.outcome = element;
            const message = attrs.get("message");
            if (message !== undefined) current.message = message;
            current.detail = "";
          }
          current.inOutcome = !selfClosing && current.outcome === element;
        } else if (element === "skipped" && current.outcome === "passed")
          current.outcome = "skipped";
      }
    }
    if (current !== null) this.#finish(current);
    return sawSuite;
  }

  #text(current: OpenCase, text: string): void {
    if (current.detail.length <= MAX_DETAIL_CHARS)
      current.detail += text.slice(
        0,
        MAX_DETAIL_CHARS + 1 - current.detail.length,
      );
  }

  #finish(done: OpenCase): void {
    this.tests++;
    if (done.outcome === "skipped") this.skipped++;
    if (done.outcome !== "failure" && done.outcome !== "error") return;
    if (done.outcome === "failure") this.failures++;
    else this.errors++;
    if (this.failed.length === MAX_FAILED_CASES) {
      this.truncated = true;
      return;
    }
    const detail = done.detail.trim();
    this.failed.push({
      suite: done.suite,
      name: done.name,
      ...(done.classname === undefined ? {} : { classname: done.classname }),
      ...(done.file === undefined ? {} : { file: done.file }),
      kind: done.outcome,
      ...(done.message === undefined || done.message === ""
        ? {}
        : { message: clip(done.message, MAX_MESSAGE_CHARS) }),
      ...(detail === "" ? {} : { detail: clip(detail, MAX_DETAIL_CHARS) }),
    });
  }

  result(files: number): TestReport {
    return {
      files,
      tests: this.tests,
      passed: this.tests - this.failures - this.errors - this.skipped,
      failures: this.failures,
      errors: this.errors,
      skipped: this.skipped,
      timeMs: Math.round(this.time * 1000),
      failed: this.failed,
      truncated: this.truncated,
      unreadable: this.#unreadable,
    };
  }
}

// The ">" that ends a tag starting at `from`, skipping quoted values.
function tagEnd(text: string, from: number): number {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return i;
  }
  return -1;
}
