// CI test reports: JUnit XML a step names under "reports", packed by the
// runner and kept by ore-ci, read by ore into a summary of its tests.

import { describe, expect, it } from "vitest";
import { parseCiConfig } from "../src/ci/config";
import {
  MAX_DETAIL_CHARS,
  MAX_FAILED_CASES,
  MAX_MESSAGE_CHARS,
  MAX_NAME_CHARS,
  readTestReport,
  ReportError,
} from "../src/ci/junit";
import { gzip, streamOf, tar } from "./helpers/tar";

const VITEST = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="4" failures="1" errors="0" time="1.5">
  <testsuite name="test/math.test.ts" tests="4" failures="1" skipped="1" time="1.5">
    <testcase classname="test/math.test.ts" name="adds" time="0.25"/>
    <testcase classname="test/math.test.ts" name="divides &amp; rounds" time="0.5">
      <failure message="expected 2 to be 3" type="AssertionError"><![CDATA[AssertionError: expected 2 to be 3
 ❯ test/math.test.ts:9:5]]></failure>
    </testcase>
    <testcase classname="test/math.test.ts" name="later" time="0">
      <skipped/>
    </testcase>
    <!-- <testcase name="commented out"/> -->
    <testcase classname="test/math.test.ts" name="throws" time="0.75">
      <error message="boom &lt;here&gt;">Error: boom &lt;here&gt;</error>
    </testcase>
  </testsuite>
</testsuites>`;

async function packed(files: Record<string, string | Uint8Array>) {
  return streamOf(await gzip(tar(files)));
}

describe("reading JUnit reports", () => {
  it("counts cases and lists the failures with their output", async () => {
    const report = await readTestReport(
      await packed({
        "reports/junit.xml": VITEST,
        "reports/go.xml": `<testsuite name="pkg"><testcase name="TestOk" classname="pkg" time="1"></testcase></testsuite>`,
      }),
    );
    expect(report).toMatchObject({
      files: 2,
      tests: 5,
      passed: 2,
      failures: 1,
      errors: 1,
      skipped: 1,
      timeMs: 2500,
      truncated: false,
      unreadable: [],
    });
    expect(report.failed).toEqual([
      {
        suite: "test/math.test.ts",
        classname: "test/math.test.ts",
        name: "divides & rounds",
        kind: "failure",
        message: "expected 2 to be 3",
        detail: "AssertionError: expected 2 to be 3\n ❯ test/math.test.ts:9:5",
      },
      {
        suite: "test/math.test.ts",
        classname: "test/math.test.ts",
        name: "throws",
        kind: "error",
        message: "boom <here>",
        detail: "Error: boom <here>",
      },
    ]);
  });

  it("caps what it lists and skips files that are not reports", async () => {
    const many = Array.from(
      { length: MAX_FAILED_CASES + 5 },
      (_, i) =>
        `<testcase name="t${i}"><failure>${"x".repeat(MAX_DETAIL_CHARS * 2)}</failure></testcase>`,
    ).join("");
    const report = await readTestReport(
      await packed({
        "a.xml": `<testsuite name="s">${many}</testsuite>`,
        "notes.txt": "hello",
        "binary.xml": new Uint8Array([0xff, 0xfe, 0x00]),
      }),
    );
    expect(report.failures).toBe(MAX_FAILED_CASES + 5);
    expect(report.failed).toHaveLength(MAX_FAILED_CASES);
    expect(report.failed[0]?.detail?.length).toBe(MAX_DETAIL_CHARS + 1);
    expect(report.truncated).toBe(true);
    expect(report.unreadable).toEqual(["notes.txt", "binary.xml"]);
  });

  it("reads hostile reports in time proportional to their size", async () => {
    const run = "a".repeat(1_000_000);
    const long = "N".repeat(100_000);
    const started = Date.now();
    const report = await readTestReport(
      await packed({
        "a.xml": `<testsuite name="${long}"><testcase ${run}/><testcase name="${long}" classname="${long}"><failure message="${long}"/></testcase></testsuite>`,
        // A case with no suite round it is still a report.
        "bare.xml": `<testcase name="x"><failure/></testcase>`,
      }),
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.tests).toBe(3);
    expect(report.unreadable).toEqual([]);
    const [first] = report.failed;
    expect(first?.suite.length).toBe(MAX_NAME_CHARS + 1);
    expect(first?.name.length).toBe(MAX_NAME_CHARS + 1);
    expect(first?.classname?.length).toBe(MAX_NAME_CHARS + 1);
    expect(first?.message?.length).toBe(MAX_MESSAGE_CHARS + 1);
  });

  it("names files by their pax path, and GNU headers without a prefix", async () => {
    const path = `deep/${"d".repeat(120)}/junit.txt`;
    const record = (key: string, value: string) => {
      const body = ` ${key}=${value}\n`;
      let length = body.length;
      while (`${length}${body}`.length !== length) length++;
      return `${length}${body}`;
    };
    const archive = tar({ PaxHeader: record("path", path), "short.txt": "x" });
    // Mark the first entry as a pax header ("x").
    archive[156] = "x".charCodeAt(0);
    let sum = 0;
    for (let i = 0; i < 512; i++)
      sum += i >= 148 && i < 156 ? 32 : (archive[i] ?? 0);
    archive.set(
      new TextEncoder().encode(`${sum.toString(8).padStart(6, "0")}\0 `),
      148,
    );
    const report = await readTestReport(streamOf(await gzip(archive)));
    expect(report.unreadable).toEqual([path]);
  });

  it("refuses what is not a gzip-compressed tar", async () => {
    await expect(
      readTestReport(streamOf(new TextEncoder().encode("not gzip"))),
    ).rejects.toBeInstanceOf(ReportError);
    await expect(
      readTestReport(
        streamOf(await gzip(new TextEncoder().encode("x".repeat(600)))),
      ),
    ).rejects.toBeInstanceOf(ReportError);
    await expect(
      readTestReport(streamOf(await gzip(new TextEncoder().encode("tiny")))),
    ).rejects.toBeInstanceOf(ReportError);
    // A failure reading the archive is not called "not gzip".
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection lost"));
      },
    });
    await expect(readTestReport(broken)).rejects.toThrow("connection lost");
  });
});

describe("the reports field", () => {
  it("is a list of safe paths, never with secrets", () => {
    const ok = parseCiConfig(
      '{"steps":[{"name":"t","run":"npm test","reports":["junit.xml","out/*.xml","junit.xml"]}]}',
    );
    expect(ok.ok && ok.config.steps[0]?.reports).toEqual([
      "junit.xml",
      "out/*.xml",
    ]);
    for (const [text, reason] of [
      ['{"steps":[{"name":"t","run":"x","reports":[]}]}', '"reports" must be'],
      [
        '{"steps":[{"name":"t","run":"x","reports":["../x.xml"]}]}',
        '"reports" must be',
      ],
      [
        '{"steps":[{"name":"t","run":"x","reports":["a; rm -rf /"]}]}',
        '"reports" must be',
      ],
      [
        '{"steps":[{"name":"t","run":"x","reports":["a.xml"],"secrets":["K"]}]}',
        'a step with "reports" cannot have "secrets"',
      ],
    ] as const) {
      const result = parseCiConfig(text);
      expect(!result.ok && result.error).toContain(reason);
    }
  });
});
