import { describe, expect, it } from "vitest";
import {
  concatBytes,
  encodePkt,
  FLUSH_PKT,
  PktReader,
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
