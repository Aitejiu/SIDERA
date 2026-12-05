import type {
  ChatRecord,
  ChatTurnChangesSummary,
  ChatTurnChangesSummaryFile,
  ChatTurnSnapshotFileStatus
} from './types.js';

export type DiffLineKind = 'add' | 'del' | 'context' | 'hunk' | 'meta';

export interface DiffRenderedLine {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface SplitDiffRow {
  readonly kind: 'hunk' | 'meta' | 'context' | 'pair';
  readonly hunkText?: string;
  readonly leftLine: number | null;
  readonly leftText: string;
  readonly leftKind: 'del' | 'context' | 'empty';
  readonly rightLine: number | null;
  readonly rightText: string;
  readonly rightKind: 'add' | 'context' | 'empty';
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const VALID_CHANGE_STATUSES = new Set<ChatTurnSnapshotFileStatus>(['added', 'deleted', 'modified']);
const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;

export function isPreviewableImagePath(relativePath: string): boolean {
  const clean = relativePath.trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot));
}

export function leafFileName(relativePath: string): string {
  const clean = relativePath.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/**
 * Parse a unified diff patch string into structured lines with old/new line numbers.
 */
export function parseUnifiedDiffLines(patch: string): readonly DiffRenderedLine[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const result: DiffRenderedLine[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      result.push({ kind: 'meta', oldLine: null, newLine: null, content: raw });
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldCursor = Number(hunkMatch[1]);
      newCursor = Number(hunkMatch[2]);
      inHunk = true;
      result.push({ kind: 'hunk', oldLine: null, newLine: null, content: raw });
      continue;
    }

    if (!inHunk) {
      if (
        raw.startsWith('index ') ||
        raw.startsWith('--- ') ||
        raw.startsWith('+++ ') ||
        raw.startsWith('new file') ||
        raw.startsWith('deleted file') ||
        raw.startsWith('rename ') ||
        raw.startsWith('copy ')
      ) {
        result.push({ kind: 'meta', oldLine: null, newLine: null, content: raw });
        continue;
      }
    }

    if (raw.startsWith('+')) {
      result.push({
        kind: 'add',
        oldLine: null,
        newLine: inHunk ? newCursor++ : null,
        content: raw.slice(1)
      });
    } else if (raw.startsWith('-')) {
      result.push({
        kind: 'del',
        oldLine: inHunk ? oldCursor++ : null,
        newLine: null,
        content: raw.slice(1)
      });
    } else if (raw.startsWith('\\')) {
      result.push({ kind: 'meta', oldLine: null, newLine: null, content: raw });
    } else {
      const content = raw.startsWith(' ') ? raw.slice(1) : raw;
      result.push({
        kind: 'context',
        oldLine: inHunk ? oldCursor++ : null,
        newLine: inHunk ? newCursor++ : null,
        content
      });
    }
  }
  return result;
}

/**
 * Pair contiguous deletions and additions cleanly for side-by-side Split diff rendering.
 */
export function buildSplitDiffRows(lines: readonly DiffRenderedLine[]): readonly SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let index = 0;

  while (index < lines.length) {
    const current = lines[index]!;
    if (current.kind === 'hunk' || current.kind === 'meta') {
      rows.push({
        kind: current.kind,
        hunkText: current.content,
        leftLine: null,
        leftText: '',
        leftKind: 'empty',
        rightLine: null,
        rightText: '',
        rightKind: 'empty'
      });
      index += 1;
      continue;
    }
    if (current.kind === 'context') {
      rows.push({
        kind: 'context',
        leftLine: current.oldLine,
        leftText: current.content,
        leftKind: 'context',
        rightLine: current.newLine,
        rightText: current.content,
        rightKind: 'context'
      });
      index += 1;
      continue;
    }

    const deletions: DiffRenderedLine[] = [];
    const additions: DiffRenderedLine[] = [];
    while (index < lines.length && lines[index]!.kind === 'del') {
      deletions.push(lines[index]!);
      index += 1;
    }
    while (index < lines.length && lines[index]!.kind === 'add') {
      additions.push(lines[index]!);
      index += 1;
    }
    const maxLen = Math.max(deletions.length, additions.length);
    for (let i = 0; i < maxLen; i += 1) {
      const del = deletions[i];
      const add = additions[i];
      rows.push({
        kind: 'pair',
        leftLine: del ? del.oldLine : null,
        leftText: del ? del.content : '',
        leftKind: del ? 'del' : 'empty',
        rightLine: add ? add.newLine : null,
        rightText: add ? add.content : '',
        rightKind: add ? 'add' : 'empty'
      });
    }
  }
  return rows;
}

export function firstChangedNewLine(patch?: string): number | undefined {
  if (!patch) return undefined;
  const lines = parseUnifiedDiffLines(patch);
  for (const line of lines) {
    if (line.kind === 'add' && line.newLine !== null && line.newLine >= 1) {
      return line.newLine;
    }
  }
  const fallback = lines.find(
    (line) => typeof line.newLine === 'number' && line.newLine >= 1
  );
  return fallback?.newLine ?? undefined;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseSummaryFile(raw: unknown): ChatTurnChangesSummaryFile | null {
  const entry = asRecord(raw);
  if (entry === null) return null;
  const file =
    typeof entry.file === 'string' && entry.file !== ''
      ? entry.file
      : typeof entry.moveTo === 'string' && entry.moveTo !== ''
        ? entry.moveTo
        : typeof entry.path === 'string' && entry.path !== ''
          ? entry.path
          : null;
  const rawStatus =
    typeof entry.status === 'string'
      ? entry.status
      : typeof entry.kind === 'string'
        ? entry.kind
        : null;
  const status =
    rawStatus !== null &&
    VALID_CHANGE_STATUSES.has(rawStatus as ChatTurnSnapshotFileStatus)
      ? (rawStatus as ChatTurnSnapshotFileStatus)
      : 'modified';
  if (file === null) return null;
  const additions = nonNegInt(entry.additions) ?? 0;
  const deletions = nonNegInt(entry.deletions) ?? 0;
  return { file, status, additions, deletions };
}

export function parseTurnChangesSummary(value: unknown): ChatTurnChangesSummary | null {
  const obj = asRecord(value);
  if (obj === null || !Array.isArray(obj.files)) return null;
  const files: ChatTurnChangesSummaryFile[] = [];
  for (const item of obj.files) {
    const parsed = parseSummaryFile(item);
    if (parsed !== null) files.push(parsed);
  }
  const fileCount = nonNegInt(obj.fileCount) ?? nonNegInt(obj.totalFiles) ?? files.length;
  if (fileCount === 0 && files.length === 0) return null;
  const additions =
    nonNegInt(obj.additions) ?? files.reduce((sum, item) => sum + item.additions, 0);
  const deletions =
    nonNegInt(obj.deletions) ?? files.reduce((sum, item) => sum + item.deletions, 0);
  return {
    source: 'authoritative',
    fileCount,
    additions,
    deletions,
    more: obj.more === true,
    truncated: obj.truncated === true,
    files
  };
}

export function parseObservedToolFileChanges(
  value: unknown
): readonly ChatTurnChangesSummaryFile[] {
  if (!Array.isArray(value)) return [];
  const byFile = new Map<string, ChatTurnChangesSummaryFile>();
  for (const rawItem of value) {
    const parsed = parseSummaryFile(rawItem);
    if (parsed !== null) byFile.set(parsed.file, parsed);
  }
  return [...byFile.values()];
}

/**
 * Extracts turn-level file change summary from persisted execution records using only
 * canonical `terminal.data.turnChangesSummary` or observed `tool.result` `fileChanges`.
 */
export function extractTurnChangesSummary(
  executionRecords: readonly ChatRecord[]
): ChatTurnChangesSummary | null {
  for (let index = executionRecords.length - 1; index >= 0; index -= 1) {
    const record = executionRecords[index]!;
    if (record.kind === 'terminal') {
      const parsed = parseTurnChangesSummary(asRecord(record.data)?.turnChangesSummary);
      if (parsed !== null) return parsed;
    }
  }

  // Fallback for tool.result fileChanges when terminal summary was omitted (e.g. legacy/non-git fixtures)
  const byFile = new Map<string, ChatTurnChangesSummaryFile>();
  for (const record of executionRecords) {
    if (record.kind !== 'tool.result') continue;
    const changesRaw = asRecord(record.data)?.fileChanges;
    for (const parsed of parseObservedToolFileChanges(changesRaw)) {
      byFile.set(parsed.file, parsed);
    }
  }
  if (byFile.size === 0) return null;
  const files = [...byFile.values()];
  return {
    source: 'observed_tools',
    fileCount: files.length,
    additions: files.reduce((sum, item) => sum + item.additions, 0),
    deletions: files.reduce((sum, item) => sum + item.deletions, 0),
    more: false,
    truncated: false,
    files
  };
}
