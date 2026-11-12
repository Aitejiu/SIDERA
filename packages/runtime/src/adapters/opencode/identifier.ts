import { getRandomValues } from 'node:crypto';

/**
 * OpenCode-compatible identifier generator. Session ids use the descending
 * form so newer ids sort before older ones. Message/prompt ids use ascending
 * form so the native schema accepts `msg_` + 26 characters and ordered input
 * remains ordered. The prefix encodes the millisecond timestamp plus an
 * in-process counter; the suffix is random. This matches the installed 2.2.7
 * generator (docs/private/evidence/main-runtime-diagnosis/upstream/identifier.ts).
 */
const LENGTH = 26;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastTimestamp = 0;
let counter = 0;

function create(descending: boolean, timestamp: number): string {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter += 1;
  const current = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const value = descending ? ~current : current;
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, '0')
  ).join('');
  const bytes = getRandomValues(new Uint8Array(LENGTH - 12));
  return time + Array.from(bytes, (byte) => CHARS[byte % CHARS.length]).join('');
}

export function ascendingId(timestamp = Date.now()): string {
  return create(false, timestamp);
}

export function descendingId(timestamp = Date.now()): string {
  return create(true, timestamp);
}
