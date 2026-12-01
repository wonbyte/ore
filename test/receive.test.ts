import { describe, expect, it } from "vitest";
import { HttpError } from "../src/errors";
import { parsePushReport, parsePushRequest } from "../src/git/receive";
import { concatBytes, encodePkt, FLUSH_PKT, PktReader } from "../src/pktline";
import { gzip, pushBody, ZERO } from "./helpers/push";

const A = "1".repeat(40);
const B = "2".repeat(40);

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([bytes]).stream();
}

describe("push request parsing", () => {
  it("reads commands and capabilities and stops before the packfile", async () => {
    const body = await pushBody(
      [
        { ref: "refs/heads/main", oldOid: A, newOid: B },
        { ref: "refs/tags/v1", oldOid: ZERO, newOid: B },
        { ref: "refs/heads/old", oldOid: A, newOid: ZERO },
      ],
      [],
    );
    const withPack = concatBytes([body, new TextEncoder().encode("PACKjunk")]);
    const push = await parsePushRequest(new PktReader(streamOf(withPack)));
    expect(push.commands.map((command) => command.kind)).toEqual([
      "update",
      "create",
      "delete",
    ]);
    expect(push.capabilities).toContain("report-status");
    expect(push.capabilities).toContain("side-band-64k");
    expect(push.pushOptions).toEqual([]);
  });

  it("reads push options when the capability is set", async () => {
    const bytes = concatBytes([
      encodePkt(`${A} ${B} refs/heads/main\0report-status push-options\n`),
      FLUSH_PKT,
      encodePkt("ci.skip\n"),
      encodePkt("reviewer=greg\n"),
      FLUSH_PKT,
    ]);
    const push = await parsePushRequest(new PktReader(streamOf(bytes)));
    expect(push.pushOptions).toEqual(["ci.skip", "reviewer=greg"]);
  });

  it("parses a gzip-encoded body through DecompressionStream", async () => {
    const body = await gzip(
      await pushBody([{ ref: "refs/heads/main", oldOid: ZERO, newOid: A }], []),
    );
    const push = await parsePushRequest(
      new PktReader(
        streamOf(body).pipeThrough(new DecompressionStream("gzip")),
      ),
    );
    expect(push.commands[0]?.ref).toBe("refs/heads/main");
  });

  it("skips shallow lines and refuses signed pushes, bad ids, bad refs and duplicates", async () => {
    const shallow = concatBytes([
      encodePkt(`shallow ${A}\n`),
      encodePkt(`${ZERO} ${B} refs/heads/main\0report-status\n`),
      FLUSH_PKT,
    ]);
    expect(
      (await parsePushRequest(new PktReader(streamOf(shallow)))).commands,
    ).toHaveLength(1);

    const cases: [Uint8Array, RegExp][] = [
      [concatBytes([encodePkt("push-cert\n"), FLUSH_PKT]), /signed pushes/],
      [
        concatBytes([encodePkt(`xyz ${B} refs/heads/main\n`), FLUSH_PKT]),
        /malformed object id/,
      ],
      [
        concatBytes([encodePkt(`${A} ${B} refs/heads/a..b\n`), FLUSH_PKT]),
        /invalid ref name/,
      ],
      [
        concatBytes([
          encodePkt(`${A} ${B} refs/heads/m\n`),
          encodePkt(`${A} ${B} refs/heads/m\n`),
          FLUSH_PKT,
        ]),
        /twice/,
      ],
      [
        concatBytes([encodePkt(`${ZERO} ${ZERO} refs/heads/m\n`), FLUSH_PKT]),
        /changes nothing/,
      ],
      [FLUSH_PKT, /no ref update/],
      [new TextEncoder().encode("nope"), /invalid pkt-line/],
    ];
    for (const [bytes, pattern] of cases) {
      await expect(
        parsePushRequest(new PktReader(streamOf(bytes))),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof HttpError && pattern.test(error.message),
      );
    }
  });
});

describe("push report parsing", () => {
  it("parses a plain report", async () => {
    const bytes = concatBytes([
      encodePkt("unpack ok\n"),
      encodePkt("ok refs/heads/main\n"),
      encodePkt("ng refs/heads/x non-fast-forward\n"),
      FLUSH_PKT,
    ]);
    const report = await parsePushReport(streamOf(bytes), false);
    expect(report.unpackOk).toBe(true);
    expect(report.results).toEqual([
      { ref: "refs/heads/main", ok: true },
      { ref: "refs/heads/x", ok: false, reason: "non-fast-forward" },
    ]);
  });

  it("reassembles a report split across side-band packets and ignores progress", async () => {
    const inner = concatBytes([
      encodePkt("unpack ok\n"),
      encodePkt("ok refs/heads/main\n"),
      FLUSH_PKT,
    ]);
    const bytes = concatBytes([
      encodePkt(
        concatBytes([
          new Uint8Array([2]),
          new TextEncoder().encode("Counting objects\r"),
        ]),
      ),
      encodePkt(concatBytes([new Uint8Array([1]), inner.subarray(0, 7)])),
      encodePkt(concatBytes([new Uint8Array([1]), inner.subarray(7)])),
      FLUSH_PKT,
    ]);
    const report = await parsePushReport(streamOf(bytes), true);
    expect(report.results).toEqual([{ ref: "refs/heads/main", ok: true }]);
  });

  it("treats garbage as nothing confirmed", async () => {
    const report = await parsePushReport(
      streamOf(new TextEncoder().encode("500 internal")),
      false,
    );
    expect(report.unpackOk).toBe(false);
    expect(report.results).toEqual([]);
  });
});
