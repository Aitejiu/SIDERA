import { getRandomValues } from 'node:crypto';

/**
 * OpenCode-compatible identifier generator. Native Session and message ids use
 * a descending 26-character form so newer ids sort before older ones. The
 * prefix encodes the millisecond timestamp plus an in-process counter; the
 * suffix is random. This is the same shape as the installed 2.2.7 generator
 * (see docs/private/evidence/main-runtime-diagnosis/upstream/identifier.ts).
 */
const LENGTH = 26;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastTimestamp = 0;
let counter = 0;

export function descendingId(timestamp = Date.now()): string {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter += 1;
  const current = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const value = ~current;
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, '0')
  ).join('');
  const bytes = getRandomValues(new Uint8Array(LENGTH - 12));
  return time + Array.from(bytes, (byte) => CHARS[byte % CHARS.length]).join('');
}
