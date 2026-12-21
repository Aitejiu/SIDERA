# Pure Zero-Dependency ISO/IEC 18004 Byte-Mode QR SVG Reference

Pure mathematical encoder (Versions 1-10, EC Level L, 8-mask penalty evaluation, zero external imports) verified for `apps/web/src/shared/qr.ts`:

```ts
/**
 * Zero-dependency ISO/IEC 18004 Byte-mode QR Code encoder (Versions 1-10, EC Level L).
 * Covers UTF-8 payloads up to 271 bytes locally with zero network requests.
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly mask: number;
  readonly modules: readonly (readonly boolean[])[];
}

export interface QrSvgOptions {
  readonly quietZone?: number;
  readonly dark?: string;
  readonly light?: string;
  readonly label?: string;
}

interface VersionSpec {
  readonly version: number;
  readonly totalData: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1Data: number;
  readonly g2Blocks: number;
  readonly g2Data: number;
  readonly alignment: readonly number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level L) & Table E.1 (alignment centers).
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, totalData: 19, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, alignment: [] },
  { version: 2, totalData: 34, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, alignment: [6, 18] },
  { version: 3, totalData: 55, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, alignment: [6, 22] },
  { version: 4, totalData: 80, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, alignment: [6, 26] },
  { version: 5, totalData: 108, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, alignment: [6, 30] },
  { version: 6, totalData: 136, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, alignment: [6, 34] },
  { version: 7, totalData: 156, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, alignment: [6, 22, 38] },
  { version: 8, totalData: 194, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, alignment: [6, 24, 42] },
  { version: 9, totalData: 232, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, alignment: [6, 26, 46] },
  { version: 10, totalData: 274, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, alignment: [6, 28, 50] }
];

// EC level L format indicator bits (ISO/IEC 18004 Table 12: L = 01).
const EC_L_FORMAT_BITS = 0b01;
const FORMAT_MASK = 0x5412;
const FORMAT_GENERATOR = 0x537;
const VERSION_GENERATOR = 0x1f25;
const MAX_QR_BYTES = 271;

const utf8Encoder = new TextEncoder();

function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let acc = 0;
  while (y > 0) {
    if ((y & 1) !== 0) acc ^= x;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
    y >>>= 1;
  }
  return acc;
}

function rsGenerator(degree: number): Uint8Array {
  const poly = new Uint8Array(degree);
  poly[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      poly[j] = gfMul(poly[j], root);
      if (j + 1 < degree) poly[j] ^= poly[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return poly;
}

function rsRemainder(data: Uint8Array, gen: Uint8Array): Uint8Array {
  const degree = gen.length;
  const rem = new Uint8Array(degree);
  for (let k = 0; k < data.length; k++) {
    const factor = data[k] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    for (let i = 0; i < degree; i++) {
      rem[i] ^= gfMul(gen[i], factor);
    }
  }
  return rem;
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    if (4 + countBits + byteLength * 8 <= spec.totalData * 8) {
      return spec;
    }
  }
  throw new RangeError(`QR payload too long (${byteLength} bytes; max ${MAX_QR_BYTES} bytes).`);
}

function encodeDataCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode indicator
  pushBits(payload.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i], 8);

  const capacityBits = spec.totalData * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);
  pushBits(0, (8 - (bits.length % 8)) % 8);

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < capacityBits) {
    pushBits(padBytes[padIdx & 1], 8);
    padIdx += 1;
  }

  const out = new Uint8Array(spec.totalData);
  for (let i = 0; i < out.length; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    out[i] = byte;
  }
  return out;
}

function interleaveWithEcc(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  const gen = rsGenerator(spec.ecPerBlock);
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i++) {
    const block = data.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, gen));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const block = data.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, gen));
  }

  const totalBlocks = spec.g1Blocks + spec.g2Blocks;
  const out = new Uint8Array(spec.totalData + totalBlocks * spec.ecPerBlock);
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[pos++] = block[i];
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) out[pos++] = ec[i];
  }
  return out;
}

function computeFormatBits(mask: number): number {
  const data = (EC_L_FORMAT_BITS << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * FORMAT_GENERATOR);
  return ((data << 10) | rem) ^ FORMAT_MASK;
}

function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * VERSION_GENERATOR);
  return (version << 12) | rem;
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return ((x + y) & 1) === 0;
    case 1: return (y & 1) === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (((y >>> 1) + Math.floor(x / 3)) & 1) === 0;
    case 5: return ((x * y) & 1) + ((x * y) % 3) === 0;
    case 6: return ((((x * y) & 1) + ((x * y) % 3)) & 1) === 0;
    default: return ((((x + y) & 1) + ((x * y) % 3)) & 1) === 0;
  }
}

function finderPenaltyCountPatterns(runs: readonly number[]): number {
  const n = runs[1];
  const core = n > 0 && runs[2] === n && runs[3] === n * 3 && runs[4] === n && runs[5] === n;
  return (core && runs[0] >= n * 4 && runs[6] >= n ? 1 : 0) + (core && runs[6] >= n * 4 && runs[0] >= n ? 1 : 0);
}

function computePenalty(modules: readonly (readonly boolean[])[], size: number): number {
  let penalty = 0;
  const pushRun = (runs: number[], len: number) => {
    for (let i = 6; i >= 1; i--) runs[i] = runs[i - 1];
    runs[0] = len;
  };
  const scanLine = (read: (i: number) => boolean) => {
    const runs = [0, 0, 0, 0, 0, 0, 0];
    let runColor = false;
    let runLen = 0;
    for (let i = 0; i < size; i++) {
      const bit = read(i);
      if (bit === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        pushRun(runs, runLen);
        if (!runColor) penalty += finderPenaltyCountPatterns(runs) * 40;
        runColor = bit;
        runLen = 1;
      }
    }
    if (runColor) {
      pushRun(runs, runLen);
      runLen = 0;
    }
    pushRun(runs, runLen + size);
    penalty += finderPenaltyCountPatterns(runs) * 40;
  };

  for (let i = 0; i < size; i++) {
    scanLine((x) => modules[i][x]);
    scanLine((y) => modules[y][i]);
  }

  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
        penalty += 3;
      }
    }
  }

  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y][x]) dark += 1;
    }
  }
  const k = Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1;
  penalty += Math.max(0, k) * 10;
  return penalty;
}

export function encodeQr(text: string): QrMatrix {
  if (!text) throw new RangeError('QR payload must not be empty.');
  const payload = utf8Encoder.encode(text);
  const spec = selectVersion(payload.length);
  const size = 17 + 4 * spec.version;
  const codewords = interleaveWithEcc(encodeDataCodewords(payload, spec), spec);

  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const setFn = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark;
    isFunction[y][x] = true;
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFn(6, i, (i & 1) === 0);
    setFn(i, 6, (i & 1) === 0);
  }

  // Three finder patterns + 1-module separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(x, y, dist !== 2 && dist !== 4);
        }
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  const align = spec.alignment;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFn(align[i] + dx, align[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  const writeFormat = (mask: number) => {
    const bits = computeFormatBits(mask);
    for (let i = 0; i <= 5; i++) setFn(8, i, ((bits >>> i) & 1) !== 0);
    setFn(8, 7, ((bits >>> 6) & 1) !== 0);
    setFn(8, 8, ((bits >>> 7) & 1) !== 0);
    setFn(7, 8, ((bits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, ((bits >>> i) & 1) !== 0);
    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, ((bits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, ((bits >>> i) & 1) !== 0);
    setFn(8, size - 8, true); // Dark module
  };
  writeFormat(0);

  if (spec.version >= 7) {
    const vbits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, bit);
      setFn(a, b, bit);
    }
  }

  // Place codeword bits in zigzag columns right-to-left, skipping timing column 6
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (!isFunction[y][x]) {
          const dark = bitIndex < codewords.length * 8 && ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          modules[y][x] = dark;
          bitIndex += 1;
        }
      }
    }
  }

  // Select optimal mask among 0..7
  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y][x] && maskBit(mask, x, y)) {
          modules[y][x] = !modules[y][x];
        }
      }
    }
  };
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    writeFormat(mask);
    const penalty = computePenalty(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(mask);
  }
  applyMask(bestMask);
  writeFormat(bestMask);

  return { version: spec.version, size, mask: bestMask, modules };
}

export function qrToPath(matrix: QrMatrix, quietZone = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    const row = matrix.modules[y];
    let x = 0;
    while (x < matrix.size) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < matrix.size && row[x]) x += 1;
      parts.push(`M${start + quietZone},${y + quietZone}h${x - start}v1h-${x - start}z`);
    }
  }
  return parts.join('');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function qrToSvg(input: string | QrMatrix, options: QrSvgOptions = {}): string {
  const matrix = typeof input === 'string' ? encodeQr(input) : input;
  const quietZone = options.quietZone ?? 4;
  const total = matrix.size + quietZone * 2;
  const dark = escapeAttr(options.dark ?? '#111215');
  const light = escapeAttr(options.light ?? '#ffffff');
  const aria = options.label ? ` role="img" aria-label="${escapeAttr(options.label)}"` : '';
  const path = qrToPath(matrix, quietZone);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"${aria}><rect width="${total}" height="${total}" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;
}

```
