import { describe, expect, it } from "vitest";
import { HttpError } from "../src/errors";
import {
  encodeCommandSection,
  MAX_COMMANDS,
  MAX_PUSH_OPTIONS,
  parsePushReport,
  parseReceivePackBody,
  type PushRequest,
} from "../src/git/receive";
import { concatBytes, encodePkt, FLUSH_PKT, PktReader } from "../src/pktline";
import { gzip, pushBody, ZERO } from "./helpers/push";

const A = "1".repeat(40);
const B = "2".repeat(40);

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([bytes]).stream();
}

async function parsePush(bytes: Uint8Array): Promise<PushRequest> {
  const body = await parseReceivePackBody(new PktReader(streamOf(bytes)));
  if (body.kind !== "push")
    throw new Error(`expected a push, got ${body.kind}`);
  return body.push;
}

async function refusal(bytes: Uint8Array): Promise<HttpError> {
  try {
    await parseReceivePackBody(new PktReader(streamOf(bytes)));
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("receive-pack body parsing", () => {
  it("reads commands and capabilities and stops before the packfile", async () => {
    const body = await pushBody(
      [
        { ref: "refs/heads/main", oldOid: A, newOid: B },
        { ref: "refs/tags/v1", oldOid: ZERO, newOid: B },
        { ref: "refs/heads/old", oldOid: A, newOid: ZERO },
      ],
      [],
    );
    const push = await parsePush(
      concatBytes([body, new TextEncoder().encode("PACKjunk")]),
    );
    expect(push.commands.map((command) => command.kind)).toEqual([
      "update",
      "create",
      "delete",
    ]);
    expect(push.capabilities).toContain("report-status");
    expect(push.capabilities).toContain("side-band-64k");
    expect(push.pushOptions).toEqual([]);
  });

  it("recognises git's postBuffer probe, and only that, as a probe", async () => {
    // remote-curl's probe_rpc sends exactly a flush-pkt.
    expect(
      await parseReceivePackBody(new PktReader(streamOf(FLUSH_PKT))),
    ).toEqual({ kind: "probe" });
    // A flush followed by anything is not a probe.
    expect(
      (
        await refusal(
          concatBytes([FLUSH_PKT, new TextEncoder().encode("PACK")]),
        )
      ).status,
    ).toBe(400);
    expect(
      (await refusal(concatBytes([FLUSH_PKT, FLUSH_PKT]))).message,
    ).toMatch(/no ref update/);
    // Shallow lines and nothing else are not a probe either.
    expect(
      (await refusal(concatBytes([encodePkt(`shallow ${A}\n`), FLUSH_PKT])))
        .message,
    ).toMatch(/no ref update/);
    // An empty body ends inside the command list.
    expect((await refusal(new Uint8Array(0))).message).toMatch(
      /ends inside the command list/,
    );
  });

  it("reads push options when the capability is set, within a bound", async () => {
    const bytes = concatBytes([
      encodePkt(`${A} ${B} refs/heads/main\0report-status push-options\n`),
      FLUSH_PKT,
      encodePkt("ci.skip\n"),
      encodePkt("reviewer=greg\n"),
      FLUSH_PKT,
    ]);
    expect((await parsePush(bytes)).pushOptions).toEqual([
      "ci.skip",
      "reviewer=greg",
    ]);
    const many = concatBytes([
      encodePkt(`${A} ${B} refs/heads/main\0report-status push-options\n`),
      FLUSH_PKT,
      ...Array.from({ length: MAX_PUSH_OPTIONS + 1 }, (_, index) =>
        encodePkt(`o${index}\n`),
      ),
      FLUSH_PKT,
    ]);
    expect((await refusal(many)).status).toBe(413);
  });

  it("parses a gzip-encoded body through DecompressionStream", async () => {
    const body = await gzip(
      await pushBody([{ ref: "refs/heads/main", oldOid: ZERO, newOid: A }], []),
    );
    const parsed = await parseReceivePackBody(
      new PktReader(
        streamOf(body).pipeThrough(new DecompressionStream("gzip")),
      ),
    );
    expect(parsed.kind === "push" && parsed.push.commands[0]?.ref).toBe(
      "refs/heads/main",
    );
  });

  it("caps the number of commands and the size of the command section", async () => {
    const count = MAX_COMMANDS + 1;
    const lines = Array.from({ length: count }, (_, index) =>
      encodePkt(
        `${ZERO} ${A} refs/heads/b${index}${index === 0 ? "\0report-status" : ""}\n`,
      ),
    );
    expect((await refusal(concatBytes([...lines, FLUSH_PKT]))).status).toBe(
      413,
    );
    // Fewer, longer lines that exceed the byte budget before the count.
    const longRef = `refs/heads/${"x".repeat(900)}`;
    const big = Array.from({ length: 1300 }, (_, index) =>
      encodePkt(`${ZERO} ${A} ${longRef}${index}\n`),
    );
    const error = await refusal(concatBytes([...big, FLUSH_PKT]));
    expect(error.status).toBe(413);
    expect(error.message).toMatch(/command list/);
  });

  it("skips shallow lines and refuses signed pushes, bad ids, bad refs and duplicates", async () => {
    const shallow = concatBytes([
      encodePkt(`shallow ${A}\n`),
      encodePkt(`${ZERO} ${B} refs/heads/main\0report-status\n`),
      FLUSH_PKT,
    ]);
    expect((await parsePush(shallow)).commands).toHaveLength(1);
    // Non-ASCII names that are valid UTF-8 round-trip and are kept.
    expect(
      (
        await parsePush(
          concatBytes([
            encodePkt(`${ZERO} ${B} refs/heads/café\0report-status\n`),
            FLUSH_PKT,
          ]),
        )
      ).commands[0]?.ref,
    ).toBe("refs/heads/café");

    const cases: [Uint8Array, number, RegExp][] = [
      // git writes the certificate marker with the capability list after a NUL.
      [
        concatBytes([
          encodePkt("push-cert\0report-status side-band-64k\n"),
          FLUSH_PKT,
        ]),
        422,
        /signed pushes/,
      ],
      [
        concatBytes([encodePkt("push-cert\n"), FLUSH_PKT]),
        422,
        /signed pushes/,
      ],
      [
        concatBytes([encodePkt(`xyz ${B} refs/heads/main\n`), FLUSH_PKT]),
        400,
        /malformed object id/,
      ],
      [
        concatBytes([encodePkt(`${A} ${B} refs/heads/a..b\n`), FLUSH_PKT]),
        400,
        /invalid ref name/,
      ],
      [
        concatBytes([
          encodePkt(`${A} ${B} refs/heads/m\n`),
          encodePkt(`${A} ${B} refs/heads/m\n`),
          FLUSH_PKT,
        ]),
        400,
        /twice/,
      ],
      [
        concatBytes([
          encodePkt(`${A} ${B} refs/heads/m\n`),
          encodePkt(`${A} ${B} refs/heads/n\0x\n`),
          FLUSH_PKT,
        ]),
        400,
        /first command/,
      ],
      [
        concatBytes([encodePkt(`${ZERO} ${ZERO} refs/heads/m\n`), FLUSH_PKT]),
        400,
        /changes nothing/,
      ],
      [new TextEncoder().encode("nope"), 400, /invalid pkt-line/],
      // A ref name with a byte that is not UTF-8 would be decoded to a
      // different name than the one storage applies.
      [
        concatBytes([
          encodePkt(
            concatBytes([
              new TextEncoder().encode(`${A} ${B} refs/heads/feature`),
              new Uint8Array([0xff, 0x0a]),
            ]),
          ),
          FLUSH_PKT,
        ]),
        400,
        /not valid UTF-8/,
      ],
    ];
    for (const [bytes, status, pattern] of cases) {
      const error = await refusal(bytes);
      expect(error.status, pattern.source).toBe(status);
      expect(error.message).toMatch(pattern);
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
    expect((await parsePushReport(streamOf(bytes), true)).results).toEqual([
      { ref: "refs/heads/main", ok: true },
    ]);
  });

  it("ignores report-status-v2 option lines", async () => {
    const bytes = concatBytes([
      encodePkt("unpack ok\n"),
      encodePkt("ok refs/for/main\n"),
      encodePkt("option refname refs/heads/topic\n"),
      FLUSH_PKT,
    ]);
    expect((await parsePushReport(streamOf(bytes), false)).results).toEqual([
      { ref: "refs/for/main", ok: true },
    ]);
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

describe("command section re-encoding", () => {
  it("round-trips commands, capabilities, shallow lines and push options", async () => {
    const original = concatBytes([
      encodePkt(`shallow ${A}\n`),
      encodePkt(
        `${A} ${B} refs/heads/main\0report-status side-band-64k push-options\n`,
      ),
      encodePkt(`${ZERO} ${B} refs/heads/topic\n`),
      encodePkt(`${A} ${ZERO} refs/heads/old\n`),
      FLUSH_PKT,
      encodePkt("ci.skip\n"),
      FLUSH_PKT,
    ]);
    const push = await parsePush(original);
    expect(push.shallow).toEqual([A]);
    expect(encodeCommandSection(push, push.commands)).toEqual(original);

    // Dropping the first command moves the capabilities to the new first.
    const subset = encodeCommandSection(push, push.commands.slice(1));
    const reparsed = await parsePush(subset);
    expect(reparsed.commands.map((command) => command.ref)).toEqual([
      "refs/heads/topic",
      "refs/heads/old",
    ]);
    expect(reparsed.capabilities).toEqual(push.capabilities);
    expect(reparsed.pushOptions).toEqual(["ci.skip"]);
    expect(reparsed.shallow).toEqual([A]);
  });

  it("omits the options section when the client did not negotiate it", async () => {
    const push = await parsePush(
      concatBytes([
        encodePkt(`${A} ${B} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
      ]),
    );
    const encoded = encodeCommandSection(push, push.commands);
    expect(encoded).toEqual(
      concatBytes([
        encodePkt(`${A} ${B} refs/heads/main\0report-status\n`),
        FLUSH_PKT,
      ]),
    );
  });
});
