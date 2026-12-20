export const MAX_TITLE_CHARS = 160;
export const MAX_DEPENDS_ON_COUNT = 32;
export const MAX_MAIL_BODY_BYTES = 64 * 1024;
export const MAX_BLACKBOARD_VALUE_BYTES = 64 * 1024;

export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const chars = Array.from(value);
  let out = '';
  let used = 0;
  for (const ch of chars) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size + 3 > maxBytes) break;
    out += ch;
    used += size;
  }
  return `${out}…`;
}
