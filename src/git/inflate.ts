// Inflate (RFC 1951) inside a zlib wrapper (RFC 1950), for one object of
// a git pack: the platform's DecompressionStream reads to the end of its
// input and fails on the bytes after the stream (the pack's next
// object), losing what it inflated. This stops at the stream's end, or
// at `limit` bytes of output, and answers null when the input ends first
// or is not valid deflate. The checksum is not checked: callers check
// the object's SHA-1.

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];
const CODE_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

class End extends Error {}

// A canonical Huffman code: counts of codes per length, and the symbols
// in code order.
interface Huffman {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

function huffman(lengths: ArrayLike<number>): Huffman {
  const counts = new Uint16Array(16);
  for (let i = 0; i < lengths.length; i++) counts[lengths[i] as number]!++;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let i = 1; i < 16; i++)
    offsets[i] = (offsets[i - 1] as number) + (counts[i - 1] as number);
  const symbols = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i] as number;
    if (length !== 0) symbols[offsets[length]!++] = i;
  }
  return { counts, symbols };
}

class Bits {
  #at = 0;
  #bit = 0;
  constructor(readonly data: Uint8Array) {}

  // Bytes read so far, a partly read byte counted whole.
  get consumed(): number {
    return this.#at + (this.#bit === 0 ? 0 : 1);
  }

  bit(): number {
    if (this.#at >= this.data.length) throw new End();
    const value = ((this.data[this.#at] as number) >> this.#bit) & 1;
    if (++this.#bit === 8) {
      this.#bit = 0;
      this.#at++;
    }
    return value;
  }

  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value |= this.bit() << i;
    return value;
  }

  // Skips to the next byte, then reads raw bytes.
  bytes(count: number): Uint8Array {
    if (this.#bit !== 0) {
      this.#bit = 0;
      this.#at++;
    }
    if (this.#at + count > this.data.length) throw new End();
    const out = this.data.subarray(this.#at, this.#at + count);
    this.#at += count;
    return out;
  }

  decode(code: Huffman): number {
    let value = 0;
    let first = 0;
    let index = 0;
    for (let length = 1; length < 16; length++) {
      value |= this.bit();
      const count = code.counts[length] as number;
      if (value - first < count)
        return code.symbols[index + value - first] as number;
      index += count;
      first = (first + count) << 1;
      value <<= 1;
    }
    throw new Error("invalid code");
  }
}

const FIXED_LITERALS = huffman(
  Array.from({ length: 288 }, (_, i) =>
    i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8,
  ),
);
const FIXED_DISTANCES = huffman(new Array<number>(30).fill(5));

export function inflateZlib(
  data: Uint8Array,
  limit: number,
): Uint8Array | null {
  return inflateStream(data, limit)?.output ?? null;
}

// The output, and how many bytes of `data` the zlib stream took (its
// checksum included): where the pack's next object starts.
export function inflateStream(
  data: Uint8Array,
  limit: number,
): { output: Uint8Array; consumed: number } | null {
  try {
    if (data.length < 2) return null;
    const cmf = data[0] as number;
    const flg = data[1] as number;
    if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0 || flg & 0x20)
      return null;
    const bits = new Bits(data.subarray(2));
    // Grown as needed: a declared size is not trusted with memory.
    let out = new Uint8Array(Math.min(limit, 4096));
    let size = 0;
    const put = (byte: number) => {
      if (size >= limit) throw new Error("too long");
      if (size === out.length) {
        const grown = new Uint8Array(Math.min(limit, out.length * 2));
        grown.set(out);
        out = grown;
      }
      out[size++] = byte;
    };
    let last = 0;
    while (!last) {
      last = bits.bit();
      const type = bits.bits(2);
      if (type === 0) {
        const header = bits.bytes(4);
        const length = (header[0] as number) | ((header[1] as number) << 8);
        for (const byte of bits.bytes(length)) put(byte);
        continue;
      }
      let literals = FIXED_LITERALS;
      let distances = FIXED_DISTANCES;
      if (type === 2) {
        const hlit = bits.bits(5) + 257;
        const hdist = bits.bits(5) + 1;
        const hclen = bits.bits(4) + 4;
        const codeLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i++)
          codeLengths[CODE_ORDER[i] as number] = bits.bits(3);
        const codes = huffman(codeLengths);
        const lengths = new Uint8Array(hlit + hdist);
        for (let i = 0; i < hlit + hdist;) {
          const symbol = bits.decode(codes);
          if (symbol < 16) lengths[i++] = symbol;
          else {
            let repeat: number;
            let value = 0;
            if (symbol === 16) {
              if (i === 0) throw new Error("invalid repeat");
              value = lengths[i - 1] as number;
              repeat = 3 + bits.bits(2);
            } else if (symbol === 17) repeat = 3 + bits.bits(3);
            else repeat = 11 + bits.bits(7);
            if (i + repeat > hlit + hdist) throw new Error("invalid repeat");
            while (repeat--) lengths[i++] = value;
          }
        }
        literals = huffman(lengths.subarray(0, hlit));
        distances = huffman(lengths.subarray(hlit));
      } else if (type !== 1) return null;
      for (;;) {
        const symbol = bits.decode(literals);
        if (symbol < 256) put(symbol);
        else if (symbol === 256) break;
        else {
          const index = symbol - 257;
          if (index >= 29) throw new Error("invalid length");
          const length =
            (LENGTH_BASE[index] as number) +
            bits.bits(LENGTH_EXTRA[index] as number);
          const code = bits.decode(distances);
          if (code >= 30) throw new Error("invalid distance");
          const distance =
            (DIST_BASE[code] as number) + bits.bits(DIST_EXTRA[code] as number);
          if (distance > size) throw new Error("invalid distance");
          for (let i = 0; i < length; i++) put(out[size - distance] as number);
        }
      }
    }
    const consumed = 2 + bits.consumed + 4;
    if (consumed > data.length) return null;
    return { output: out.subarray(0, size), consumed };
  } catch {
    return null;
  }
}
