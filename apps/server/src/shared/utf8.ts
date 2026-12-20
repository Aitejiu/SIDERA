export function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  let index = buffer.length - 1;
  let continuation = 0;
  while (index >= 0 && (buffer[index]! & 0xc0) === 0x80) {
    continuation += 1;
    if (continuation > 3) break;
    index -= 1;
  }
  if (index < 0) {
    return Buffer.alloc(0);
  }
  const lead = buffer[index]!;
  let expected: number;
  if ((lead & 0x80) === 0) {
    expected = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expected = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expected = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expected = 4;
  } else {
    return buffer.subarray(0, index);
  }
  const available = buffer.length - index;
  if (available >= expected) return buffer;
  return buffer.subarray(0, index);
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  const safe = trimIncompleteUtf8Tail(buffer.subarray(0, maxBytes));
  return { text: safe.toString('utf8'), truncated: true };
}
