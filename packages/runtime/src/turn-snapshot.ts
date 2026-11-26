import path from 'node:path';

import type {
  ExecutionTurnSnapshotFile,
  ExecutionTurnSnapshotFileStatus,
  ExecutionTurnSnapshotReason
} from './contracts.js';
import { redactSecrets } from './event-projection.js';

export const MAX_TURN_SNAPSHOT_BODY_BYTES = 512 * 1024;
export const MAX_TURN_SNAPSHOT_FILES = 64;
export const MAX_TURN_SNAPSHOT_PATCH_BYTES = 32 * 1024;
export const MAX_TURN_SNAPSHOT_TOTAL_PATCH_BYTES = 256 * 1024;
export const MAX_TURN_SNAPSHOT_PATH_BYTES = 1024;
const TRUNCATED_SUFFIX = '…[truncated]';

const FILE_STATUSES: ReadonlySet<string> = new Set(['added', 'deleted', 'modified']);
const SENSITIVE_NAMES: ReadonlySet<string> = new Set([
  '.env',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519'
]);
const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore'
]);
const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg']);

export interface NativeTurnSnapshotProjection {
  readonly files: readonly ExecutionTurnSnapshotFile[];
  readonly more: boolean;
  readonly truncated: boolean;
}

export type NativeTurnSnapshotParseResult =
  | { readonly ok: true; readonly value: NativeTurnSnapshotProjection }
  | { readonly ok: false; readonly reasonCode: ExecutionTurnSnapshotReason };

function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function utf8Length(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Bound text without re-encoding a growing prefix. */
export function boundTurnSnapshotText(
  value: string,
  maxBytes = MAX_TURN_SNAPSHOT_PATCH_BYTES
): { readonly text: string; readonly truncated: boolean } {
  const budget = Math.max(0, maxBytes - byteLength(TRUNCATED_SUFFIX));
  let total = 0;
  let end = 0;
  for (const character of value) {
    const length = utf8Length(character.codePointAt(0)!);
    if (total + length > maxBytes) {
      return {
        text: `${value.slice(0, end)}${TRUNCATED_SUFFIX}`,
        truncated: true
      };
    }
    total += length;
    if (total <= budget) end += character.length;
  }
  return { text: value, truncated: false };
}

function safeRelativePath(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  if (byteLength(value) > MAX_TURN_SNAPSHOT_PATH_BYTES) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith('/') || value.startsWith('\\')) return null;
  if (/^[A-Za-z]:[\\/]/.test(value)) return null;
  if (value.includes('\\')) return null;
  const normalized = path.posix.normalize(value);
  if (normalized !== value || normalized === '.' || normalized === '..') return null;
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return value;
}

const JSON_SECRET_KEY = /("(?:[^"\\]|\\.)*(?:authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?token)[^"]*"|'(?:[^'\\]|\\.)*(?:authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?token)[^']*')\s*:/i;
const JSON_SECRET_KEY_CANDIDATE = /(?:^|[\s{,])(?:"(?:[^"\\]|\\.)*(?:authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?token)[^"]*"|'(?:[^'\\]|\\.)*(?:authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?token)[^']*')\s*$/i;

function simpleScalarLength(value: string): number | null {
  const text = value.trim();
  if (text === '') return null;
  if (text.startsWith('"') || text.startsWith("'")) {
    const quote = text[0];
    let escaped = false;
    for (let index = 1; index < text.length; index += 1) {
      const character = text[index]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === '\\') {
        escaped = true;
        continue;
      }
      if (character !== quote) continue;
      const rest = text.slice(index + 1).trim();
      return /^[,}\]]*$/.test(rest) ? index + 1 : null;
    }
    return null;
  }
  const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text);
  if (match === null) return null;
  return /^[,}\]]*$/.test(text.slice(match[0].length).trim())
    ? match[0].length
    : null;
}

function isCompleteSimpleScalar(value: string): boolean {
  return simpleScalarLength(value) !== null;
}

function redactCrossLineJsonSecrets(value: string): {
  readonly text: string;
  readonly ambiguous: boolean;
} {
  let oldPending = false;
  let newPending = false;
  let oldCandidate = false;
  let newCandidate = false;
  const lines = value.split('\n');
  const output: string[] = [];
  for (const line of lines) {
    const marker = line[0];
    const hasMarker = marker === '+' || marker === '-' || marker === ' ';
    const prefix = hasMarker ? marker : '';
    const content = hasMarker ? line.slice(1) : line;
    const oldSide = marker !== '+';
    const newSide = marker !== '-';
    if (!hasMarker && content.startsWith('@@')) {
      if (
        oldPending ||
        newPending ||
        JSON_SECRET_KEY.test(content) ||
        redactSecrets(content) !== content
      ) {
        return { text: value, ambiguous: true };
      }
      oldCandidate = false;
      newCandidate = false;
      output.push(line);
      continue;
    }
    if (
      (oldCandidate && oldSide) ||
      (newCandidate && newSide)
    ) {
      if (content.trim() === '') {
        output.push(line);
        continue;
      }
      if (content.trimStart().startsWith(':')) {
        return { text: value, ambiguous: true };
      }
      if (oldSide) oldCandidate = false;
      if (newSide) newCandidate = false;
    }
    if (
      (oldPending && oldSide) ||
      (newPending && newSide)
    ) {
      if (content.trim() === '') {
        output.push(line);
        continue;
      }
      if (!isCompleteSimpleScalar(content)) {
        return { text: value, ambiguous: true };
      }
      const consumedOld = oldPending && oldSide;
      const consumedNew = newPending && newSide;
      output.push(`${prefix}[REDACTED]`);
      if (consumedOld) oldPending = false;
      if (consumedNew) newPending = false;
      if (oldSide && newSide && JSON_SECRET_KEY_CANDIDATE.test(content)) {
        if (!consumedOld) oldCandidate = true;
        if (!consumedNew) newCandidate = true;
      }
      continue;
    }
    const key = JSON_SECRET_KEY.exec(content);
    if (key !== null) {
      const afterKey = content.slice(key.index + key[0].length);
      const trimmed = afterKey.trimStart();
      if (trimmed === '') {
        output.push(line);
        if (oldSide) oldPending = true;
        if (newSide) newPending = true;
        continue;
      }
      if (simpleScalarLength(trimmed) === null) {
        return { text: value, ambiguous: true };
      }
      const valueStart = content.length - afterKey.length + (afterKey.length - trimmed.length);
      output.push(`${prefix}${content.slice(0, valueStart)}[REDACTED]`);
      continue;
    }
    if (JSON_SECRET_KEY_CANDIDATE.test(content)) {
      if (oldSide) oldCandidate = true;
      if (newSide) newCandidate = true;
    }
    output.push(line);
  }
  if (oldPending || newPending) return { text: value, ambiguous: true };
  return { text: output.join('\n'), ambiguous: false };
}

function redactSnapshotSecrets(value: string): {
  readonly text: string;
  readonly ambiguous: boolean;
} {
  const crossLine = redactCrossLineJsonSecrets(value);
  if (crossLine.ambiguous) return crossLine;
  return { text: redactSecrets(crossLine.text), ambiguous: false };
}

function isSensitivePath(value: string): boolean {
  const segments = value.toLowerCase().split('/');
  const name = segments[segments.length - 1] ?? '';
  if (SENSITIVE_NAMES.has(name) || name.startsWith('.env.')) return true;
  if (SENSITIVE_EXTENSIONS.has(path.posix.extname(name))) return true;
  return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment));
}

function trustedCount(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null;
}

function parseFile(
  value: unknown,
  remainingPatchBytes: number
): {
  readonly file: ExecutionTurnSnapshotFile | null;
  readonly patchBytes: number;
  readonly truncated: boolean;
} | null {
  const data = object(value);
  if (data === null) return null;
  const file = safeRelativePath(data.file);
  const status = data.status;
  if (
    file === null ||
    typeof status !== 'string' ||
    !FILE_STATUSES.has(status)
  ) {
    return null;
  }
  const additions = trustedCount(data.additions);
  const deletions = trustedCount(data.deletions);
  if (additions === null || deletions === null) return null;
  if (data.more !== undefined && typeof data.more !== 'boolean') return null;
  const nativeMore = data.more === true;
  if (typeof data.patch !== 'string') return null;

  const base = {
    file,
    status: status as ExecutionTurnSnapshotFileStatus,
    additions,
    deletions,
    more: nativeMore
  };
  if (data.patch === '' || isSensitivePath(file)) {
    return {
      file: { ...base, patchStatus: 'omitted' },
      patchBytes: 0,
      truncated: false
    };
  }

  const redacted = redactSnapshotSecrets(data.patch);
  if (redacted.ambiguous) {
    return {
      file: { ...base, patchStatus: 'omitted' },
      patchBytes: 0,
      truncated: true
    };
  }
  const bounded = boundTurnSnapshotText(redacted.text);
  if (byteLength(bounded.text) > remainingPatchBytes) {
    return {
      file: { ...base, patchStatus: 'omitted' },
      patchBytes: 0,
      truncated: true
    };
  }
  return {
    file: {
      ...base,
      patchStatus: bounded.truncated ? 'truncated' : 'available',
      patch: bounded.text
    },
    patchBytes: byteLength(bounded.text),
    truncated: bounded.truncated
  };
}

export function projectNativeTurnSnapshot(
  value: unknown
): NativeTurnSnapshotParseResult {
  const root = object(value);
  if (root === null || !Array.isArray(root.data)) {
    return { ok: false, reasonCode: 'native_response_invalid' };
  }
  const raw = root.data;
  const files: ExecutionTurnSnapshotFile[] = [];
  let usedPatchBytes = 0;
  let truncated = false;
  let more = raw.length > MAX_TURN_SNAPSHOT_FILES;
  for (const entry of raw.slice(0, MAX_TURN_SNAPSHOT_FILES)) {
    const parsed = parseFile(entry, MAX_TURN_SNAPSHOT_TOTAL_PATCH_BYTES - usedPatchBytes);
    if (parsed === null || parsed.file === null) {
      truncated = true;
      continue;
    }
    files.push(parsed.file);
    usedPatchBytes += parsed.patchBytes;
    if (parsed.truncated) truncated = true;
  }
  if (files.length < raw.length) more = true;
  return { ok: true, value: { files, more, truncated } };
}
