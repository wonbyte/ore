import { describe, expect, it } from "vitest";
import {
  concatBytes,
  encodePkt,
  FLUSH_PKT,
  PktReader,
  SIDEBAND_64K_MAX_PAYLOAD,
  sidebandFrames,
  splitSideband,
} from "../src/pktline";

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("pkt-line", () => {
  it("encodes with a length that counts itself", () => {
    expect(new TextDecoder().decode(encodePkt("a\n"))).toBe("0006a\n");
    expect(new TextDecoder().decode(encodePkt(""))).toBe("0004");
  });

  it("refuses a payload larger than the protocol allows", () => {
    expect(() => encodePkt(new Uint8Array(65_517))).toThrow(RangeError);
  });

  it("reads data, flush, delim and eof across chunk boundaries", async () => {
    const bytes = concatBytes([
      encodePkt("hello\n"),
      FLUSH_PKT,
      new TextEncoder().encode("0001"),
      encodePkt("x"),
    ]);
    // Split at awkward places: inside a length and inside a payload.
    const chunks = [
      bytes.subarray(0, 2),
      bytes.subarray(2, 7),
      bytes.subarray(7, 13),
      bytes.subarray(13),
    ];
    const reader = new PktReader(streamOf(chunks));
    expect(await reader.nextLine()).toBe("hello");
    expect(await reader.next()).toEqual({ kind: "flush" });
    expect(await reader.next()).toEqual({ kind: "delim" });
    expect(await reader.nextLine()).toBe("x");
    expect(await reader.next()).toEqual({ kind: "eof" });
  });

  it("rejects malformed lengths and truncated packets", async () => {
    await expect(
      new PktReader(streamOf([new TextEncoder().encode("zzzz")])).next(),
    ).rejects.toThrow(/invalid pkt-line length/);
    await expect(
      new PktReader(streamOf([new TextEncoder().encode("0010ab")])).next(),
    ).rejects.toThrow(/truncated/);
    await expect(
      new PktReader(streamOf([new TextEncoder().encode("00")])).next(),
    ).rejects.toThrow(/truncated/);
  });

  it("cancels its branch without stopping the other branch of a tee", async () => {
    const bytes = concatBytes([
      encodePkt("head\n"),
      FLUSH_PKT,
      new TextEncoder().encode("PACK-rest-of-body"),
    ]);
    const [a, b] = streamOf([bytes.subarray(0, 5), bytes.subarray(5)]).tee();
    const reader = new PktReader(a);
    expect(await reader.nextLine()).toBe("head");
    await reader.cancel();
    const rest = new Uint8Array(await new Response(b).arrayBuffer());
    expect(rest).toEqual(bytes);
  });

  it("splits side-band packets by channel", () => {
    expect(splitSideband(new Uint8Array([2, 65]))).toEqual({
      band: 2,
      payload: new Uint8Array([65]),
    });
    expect(() => splitSideband(new Uint8Array([9]))).toThrow(/side-band/);
  });
});

describe("pkt-line accounting and side-band framing", () => {
  it("counts the bytes handed out as packets", async () => {
    const bytes = concatBytes([encodePkt("abc\n"), FLUSH_PKT]);
    const reader = new PktReader(new Blob([bytes]).stream());
    await reader.next();
    expect(reader.consumed).toBe(8);
    await reader.next();
    expect(reader.consumed).toBe(12);
  });

  it("splits a payload into side-band packets of the negotiated size", async () => {
    const data = new Uint8Array(2500).fill(65);
    for (const [max, expected] of [
      [999, 3],
      [SIDEBAND_64K_MAX_PAYLOAD, 1],
    ] as const) {
      const framed = sidebandFrames(1, data, max);
      const reader = new PktReader(new Blob([framed]).stream());
      const payloads: Uint8Array[] = [];
      for (;;) {
        const pkt = await reader.next();
        if (pkt.kind === "eof") break;
        if (pkt.kind === "data") payloads.push(pkt.payload);
      }
      expect(payloads).toHaveLength(expected);
      for (const payload of payloads) {
        expect(payload[0]).toBe(1);
        expect(payload.byteLength - 1).toBeLessThanOrEqual(max);
      }
      expect(
        concatBytes(payloads.map((payload) => payload.subarray(1))),
      ).toEqual(data);
    }
    // The 64k maximum fills one pkt-line exactly.
    expect(
      sidebandFrames(
        1,
        new Uint8Array(SIDEBAND_64K_MAX_PAYLOAD),
        SIDEBAND_64K_MAX_PAYLOAD,
      ).byteLength,
    ).toBe(65520);
  });
});
