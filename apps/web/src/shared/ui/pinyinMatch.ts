import { PINYIN_POLYPHONES, PINYIN_SYLLABLE_CHARS } from './pinyinDict.js';

export { PINYIN_POLYPHONES, PINYIN_SYLLABLE_CHARS };

let readingsByChar: Map<string, readonly string[]> | null = null;

function readings(): Map<string, readonly string[]> {
  if (readingsByChar !== null) return readingsByChar;
  const map = new Map<string, readonly string[]>();
  for (const [syllable, chars] of Object.entries(PINYIN_SYLLABLE_CHARS)) {
    for (const char of chars) {
      const existing = map.get(char);
      if (existing === undefined) map.set(char, [syllable]);
      else if (!existing.includes(syllable)) map.set(char, [...existing, syllable]);
    }
  }
  for (const [char, options] of Object.entries(PINYIN_POLYPHONES)) {
    map.set(char, [...new Set(options)]);
  }
  readingsByChar = map;
  return map;
}

/** Number of distinct Han characters covered by the compact pinyin table. */
export function pinyinDictionarySize(): number {
  return readings().size;
}

function isHan(value: string): boolean {
  return /[\u4e00-\u9fff]/.test(value);
}

function tokenize(text: string): Array<readonly string[]> {
  const tokens: Array<readonly string[]> = [];
  const table = readings();
  for (const char of text) {
    const options = table.get(char);
    if (options !== undefined) {
      tokens.push(options);
      continue;
    }
    if (isHan(char)) continue;
    if (/[a-z0-9]/i.test(char)) tokens.push([char.toLowerCase()]);
  }
  return tokens;
}

/**
 * Backtracking prefix matcher over per-character pinyin alternatives. A query
 * may use full pinyin for some characters, initials for others, and any of a
 * polyphonic character's readings.
 */
function matchOptions(tokens: readonly (readonly string[])[], query: string): boolean {
  const failed = new Set<number>();
  const match = (index: number, offset: number): boolean => {
    const stateKey = index * (query.length + 1) + offset;
    if (failed.has(stateKey)) return false;
    if (offset >= query.length) return true;
    if (index >= tokens.length) {
      failed.add(stateKey);
      return false;
    }
    for (const syllable of tokens[index]!) {
      for (let length = syllable.length; length >= 1; length -= 1) {
        if (offset + length > query.length) continue;
        if (query.slice(offset, offset + length) === syllable.slice(0, length)) {
          if (match(index + 1, offset + length)) return true;
        }
      }
    }
    failed.add(stateKey);
    return false;
  };
  return match(0, 0);
}

/** Hybrid prefix match for a single reading per syllable. */
export function hybridMatch(syllables: readonly string[], query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (normalized === '') return true;
  return matchOptions(
    syllables.map((syllable) => [syllable]),
    normalized
  );
}

/** Full pinyin, initials, hybrid prefix or ordinary substring match. */
export function matchesPinyin(text: string, query: string): boolean {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, '');
  if (normalized === '') return true;
  const lower = text.toLowerCase();
  if (lower.includes(query.trim().toLowerCase())) return true;
  if (!isHan(text)) return false;
  const tokens = tokenize(text);
  if (tokens.length === 0) return false;
  return matchOptions(tokens, normalized);
}

/** Match a query against any of the supplied fields. */
export function matchesAnyPinyin(fields: readonly (string | undefined)[], query: string): boolean {
  return fields.some((field) => field !== undefined && matchesPinyin(field, query));
}
