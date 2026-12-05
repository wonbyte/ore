// QR codes (ISO/IEC 18004) for an authenticator app to scan: byte mode,
// error correction level M, versions 1 to 10 (up to 213 bytes), the mask
// with the lowest penalty. Import-free, so the server renders the code
// with the page and the browser needs nothing.

// Per version (index 1..10): total codewords, EC codewords per block,
// blocks in group 1, data codewords per group-1 block, blocks in group 2
// (each with one more data codeword).
const VERSIONS: readonly (readonly [number, number, number, number, number])[] =
  [
    [0, 0, 0, 0, 0],
    [26, 10, 1, 16, 0],
    [44, 16, 1, 28, 0],
    [70, 26, 1, 44, 0],
    [100, 18, 2, 32, 0],
    [134, 24, 2, 43, 0],
    [172, 16, 4, 27, 0],
    [196, 18, 4, 31, 0],
    [242, 22, 2, 38, 2],
    [292, 22, 3, 36, 2],
    [346, 26, 4, 43, 1],
  ];

const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

export const MAX_QR_BYTES = 213;

function dataCodewords(version: number): number {
  const [, , g1, d1, g2] = VERSIONS[version]!;
  return g1 * d1 + g2 * (d1 + 1);
}

// ---- Reed-Solomon over GF(256), polynomial 0x11d ---------------------------

function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function divisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j]!, root);
      if (j + 1 < degree) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = multiply(root, 0x02);
  }
  return result;
}

function remainder(data: readonly number[], div: readonly number[]): number[] {
  const result = new Array<number>(div.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    div.forEach((coef, i) => (result[i] = result[i]! ^ multiply(coef, factor)));
  }
  return result;
}

// ---- the matrix -------------------------------------------------------------

export interface QrCode {
  readonly size: number;
  // Row-major: true is a dark module.
  readonly modules: readonly boolean[];
}

class Grid {
  readonly size: number;
  readonly modules: boolean[];
  readonly reserved: boolean[];
  constructor(size: number) {
    this.size = size;
    this.modules = new Array<boolean>(size * size).fill(false);
    this.reserved = new Array<boolean>(size * size).fill(false);
  }
  set(x: number, y: number, dark: boolean): void {
    this.modules[y * this.size + x] = dark;
    this.reserved[y * this.size + x] = true;
  }
  get(x: number, y: number): boolean {
    return this.modules[y * this.size + x]!;
  }
}

function finder(grid: Grid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy++)
    for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= grid.size || y >= grid.size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      grid.set(x, y, d !== 2 && d !== 4);
    }
}

function functionPatterns(grid: Grid, version: number): void {
  const size = grid.size;
  for (let i = 0; i < size; i++) {
    grid.set(6, i, i % 2 === 0);
    grid.set(i, 6, i % 2 === 0);
  }
  finder(grid, 3, 3);
  finder(grid, size - 4, 3);
  finder(grid, 3, size - 4);
  const positions = ALIGNMENT[version]!;
  const last = positions.length - 1;
  positions.forEach((cy, i) =>
    positions.forEach((cx, j) => {
      // Not over the finder patterns.
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === last) ||
        (i === last && j === 0)
      )
        return;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++)
          grid.set(
            cx + dx,
            cy + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
          );
    }),
  );
  // Reserve the format areas (written once the mask is chosen) and the
  // dark module.
  format(grid, 0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      grid.set(a, b, dark);
      grid.set(b, a, dark);
    }
  }
}

// Level M is 0b00 in the format bits.
function format(grid: Grid, mask: number): void {
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;
  const size = grid.size;
  for (let i = 0; i <= 5; i++) grid.set(8, i, bit(i));
  grid.set(8, 7, bit(6));
  grid.set(8, 8, bit(7));
  grid.set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) grid.set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) grid.set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) grid.set(8, size - 15 + i, bit(i));
  grid.set(8, size - 8, true);
}

function codewords(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version);
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8)
    data.push(bits.slice(i, i + 8).reduce((acc, b) => (acc << 1) | b, 0));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11)
    data.push(pad);

  // Split into blocks, add each block's EC codewords, interleave.
  const [, ec, g1, d1, g2] = VERSIONS[version]!;
  const div = divisor(ec);
  const blocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let at = 0;
  for (let i = 0; i < g1 + g2; i++) {
    const length = i < g1 ? d1 : d1 + 1;
    const block = data.slice(at, at + length);
    at += length;
    blocks.push(block);
    ecBlocks.push(remainder(block, div));
  }
  const out: number[] = [];
  for (let i = 0; i <= d1; i++)
    for (const block of blocks) if (i < block.length) out.push(block[i]!);
  for (let i = 0; i < ec; i++)
    for (const block of ecBlocks) out.push(block[i]!);
  return out;
}

function place(grid: Grid, data: readonly number[]): void {
  const size = grid.size;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (grid.reserved[y * size + x]) continue;
        if (i < data.length * 8)
          grid.modules[y * size + x] =
            ((data[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0;
        i++;
      }
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(grid: Grid, mask: number): void {
  for (let y = 0; y < grid.size; y++)
    for (let x = 0; x < grid.size; x++)
      if (!grid.reserved[y * grid.size + x] && maskBit(mask, x, y))
        grid.modules[y * grid.size + x] = !grid.modules[y * grid.size + x];
}

function penalty(grid: Grid): number {
  const size = grid.size;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    // Runs of five or more.
    let run = 1;
    for (let i = 1; i < size; i++) {
      if (get(i) === get(i - 1)) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score++;
      } else run = 1;
    }
    // Finder-like 1:1:3:1:1 with four light modules on either side.
    for (let i = 0; i + 6 < size; i++) {
      const core =
        get(i) &&
        !get(i + 1) &&
        get(i + 2) &&
        get(i + 3) &&
        get(i + 4) &&
        !get(i + 5) &&
        get(i + 6);
      if (!core) continue;
      const lightBefore = [1, 2, 3, 4].every((k) => i - k < 0 || !get(i - k));
      const lightAfter = [7, 8, 9, 10].every(
        (k) => i + k >= size || !get(i + k),
      );
      if (lightBefore || lightAfter) score += 40;
    }
  };
  for (let y = 0; y < size; y++) line((x) => grid.get(x, y));
  for (let x = 0; x < size; x++) line((y) => grid.get(x, y));
  for (let y = 0; y + 1 < size; y++)
    for (let x = 0; x + 1 < size; x++) {
      const c = grid.get(x, y);
      if (
        c === grid.get(x + 1, y) &&
        c === grid.get(x, y + 1) &&
        c === grid.get(x + 1, y + 1)
      )
        score += 3;
    }
  const dark = grid.modules.filter(Boolean).length;
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

// The QR code for `text`, or null when it does not fit version 10-M.
// `onlyMask` picks the mask (tests compare against other encoders).
export function qrCode(text: string, onlyMask?: number): QrCode | null {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (
    version <= 10 &&
    4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(version) * 8
  )
    version++;
  if (version > 10) return null;
  const size = version * 4 + 17;
  const data = codewords(bytes, version);
  let best: Grid | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    if (onlyMask !== undefined && mask !== onlyMask) continue;
    const grid = new Grid(size);
    functionPatterns(grid, version);
    place(grid, data);
    applyMask(grid, mask);
    format(grid, mask);
    const score = penalty(grid);
    if (score < bestScore) {
      best = grid;
      bestScore = score;
    }
  }
  return { size, modules: best!.modules };
}

// The code as an SVG path's "d": one rectangle run per row of dark
// modules, offset by a quiet zone of four.
export function qrPath(code: QrCode): string {
  const parts: string[] = [];
  for (let y = 0; y < code.size; y++) {
    let x = 0;
    while (x < code.size) {
      if (!code.modules[y * code.size + x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < code.size && code.modules[y * code.size + x]) x++;
      parts.push(`M${start + 4} ${y + 4}h${x - start}v1h${start - x}z`);
    }
  }
  return parts.join("");
}
