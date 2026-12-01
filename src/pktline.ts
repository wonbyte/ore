// The pkt-line framing used by every git transport (gitprotocol-common):
// each packet is a 4-digit lowercase hex length that counts itself, then
// the payload. Three lengths are special:
//   0000  flush-pkt       ends a section (for example the command list)
//   0001  delim-pkt       separates sections inside a protocol v2 command
//   0002  response-end    ends a protocol v2 response over a stateless
//                         transport
// The largest packet is 65520 bytes including the length; a conforming peer
// never sends more.
//
// The proxy only ever needs to read the *head* of a request (the push
// command list) and to parse small responses (the push status report), so
// the reader here works on a stream and stops as soon as the caller stops
// asking. Everything after that is forwarded untouched.

export const MAX_PKT_LENGTH = 65520;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const FLUSH_PKT = encoder.encode("0000");
export const DELIM_PKT = encoder.encode("0001");

// Encodes one data packet. Accepts text (encoded as UTF-8) or raw bytes.
export function encodePkt(payload: string | Uint8Array): Uint8Array {
  const bytes = typeof payload === "string" ? encoder.encode(payload) : payload;
  const length = bytes.byteLength + 4;
  if (length > MAX_PKT_LENGTH) {
    throw new RangeError(
      `pkt-line payload of ${bytes.byteLength} bytes exceeds the maximum`,
    );
  }
  const out = new Uint8Array(length);
  out.set(encoder.encode(length.toString(16).padStart(4, "0")), 0);
  out.set(bytes, 4);
  return out;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export type Pkt =
  | { readonly kind: "data"; readonly payload: Uint8Array }
  | { readonly kind: "flush" }
  | { readonly kind: "delim" }
  | { readonly kind: "response-end" }
  // The underlying stream ended cleanly between packets.
  | { readonly kind: "eof" };

export class PktLineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PktLineError";
  }
}

// Reads packets from a byte stream one at a time. Bytes are pulled from the
// source only as needed, so a caller that reads the first few packets of a
// multi-megabyte push never buffers the packfile.
export class PktReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buffer: Uint8Array = new Uint8Array(0);
  #done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  // Ensures at least `n` bytes are buffered, or that the source has ended.
  async #fill(n: number): Promise<void> {
    while (this.#buffer.byteLength < n && !this.#done) {
      const { value, done } = await this.#reader.read();
      if (done) {
        this.#done = true;
        break;
      }
      this.#buffer =
        this.#buffer.byteLength === 0
          ? value
          : concatBytes([this.#buffer, value]);
    }
  }

  async next(): Promise<Pkt> {
    await this.#fill(4);
    if (this.#buffer.byteLength === 0) {
      return { kind: "eof" };
    }
    if (this.#buffer.byteLength < 4) {
      throw new PktLineError("truncated pkt-line length");
    }
    const lengthText = decoder.decode(this.#buffer.subarray(0, 4));
    if (!/^[0-9a-f]{4}$/.test(lengthText)) {
      throw new PktLineError(`invalid pkt-line length "${lengthText}"`);
    }
    const length = Number.parseInt(lengthText, 16);
    if (length === 0 || length === 1 || length === 2) {
      this.#buffer = this.#buffer.subarray(4);
      return length === 0
        ? { kind: "flush" }
        : length === 1
          ? { kind: "delim" }
          : { kind: "response-end" };
    }
    if (length < 4 || length > MAX_PKT_LENGTH) {
      throw new PktLineError(`invalid pkt-line length ${length}`);
    }
    await this.#fill(length);
    if (this.#buffer.byteLength < length) {
      throw new PktLineError("truncated pkt-line payload");
    }
    // Copy the payload out so the caller's view does not alias the buffer
    // that the next read will replace.
    const payload = this.#buffer.slice(4, length);
    this.#buffer = this.#buffer.subarray(length);
    return { kind: "data", payload };
  }

  // Reads one data packet as text with its trailing newline removed, which
  // is the form every protocol line takes. Returns null for a flush or the
  // end of the stream; delimiters are reported as an error because the
  // callers of this helper never expect one.
  async nextLine(): Promise<string | null> {
    const pkt = await this.next();
    switch (pkt.kind) {
      case "data": {
        const text = decoder.decode(pkt.payload);
        return text.endsWith("\n") ? text.slice(0, -1) : text;
      }
      case "flush":
      case "eof":
        return null;
      case "delim":
      case "response-end":
        throw new PktLineError(`unexpected ${pkt.kind} packet`);
    }
  }

  // Stops reading and releases the source. A tee'd stream keeps feeding its
  // other branch after this branch is cancelled, which is exactly how the
  // proxy inspects a request head and forwards the whole request.
  async cancel(): Promise<void> {
    this.#buffer = new Uint8Array(0);
    this.#done = true;
    await this.#reader.cancel();
  }
}

// Side-band demultiplexing (gitprotocol-pack, "side-band-64k"): when the
// client asked for it, every packet of the server's response starts with a
// band byte: 1 is the real data, 2 is progress text, 3 is an error message.
// The push status report travels on band 1.
export interface SidebandPacket {
  readonly band: 1 | 2 | 3;
  readonly payload: Uint8Array;
}

export function splitSideband(payload: Uint8Array): SidebandPacket {
  const band = payload[0];
  if (band !== 1 && band !== 2 && band !== 3) {
    throw new PktLineError(`invalid side-band channel ${String(band)}`);
  }
  return { band, payload: payload.subarray(1) };
}

export function decodeText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
