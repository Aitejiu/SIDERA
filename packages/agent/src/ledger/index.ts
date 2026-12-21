import type {
  LedgerEntry,
  LedgerFilter,
  LedgerSearchHit
} from '../contracts/index.js';

export const TOOL_OUTPUT_BLOB_THRESHOLD_BYTES = 4096;
export const TOOL_PREVIEW_MAX_CHARS = 512;

export function getLedgerEntryTurnNumber(entry: LedgerEntry): number {
  switch (entry.kind) {
    case 'turn_completed':
      return entry.turnNumber;
    case 'compaction_checkpoint':
      return entry.coveredThroughTurn;
    case 'runtime_switched':
      return entry.atTurnNumber;
  }
}

export function filterLedgerEntries(
  entries: readonly LedgerEntry[],
  filter?: LedgerFilter
): readonly LedgerEntry[] {
  if (!filter) return [...entries];
  const kinds = filter.kinds ? new Set(filter.kinds) : null;
  const filtered = entries.filter((entry) => {
    if (kinds && !kinds.has(entry.kind)) return false;
    const turnNumber = getLedgerEntryTurnNumber(entry);
    if (filter.fromTurn !== undefined && turnNumber < filter.fromTurn) return false;
    if (filter.toTurn !== undefined && turnNumber > filter.toTurn) return false;
    return true;
  });
  if (filter.limit !== undefined && filter.limit >= 0) {
    return filtered.slice(0, filter.limit);
  }
  return filtered;
}

export function shouldOffloadToolOutput(outputText: string | undefined): boolean {
  if (outputText === undefined) return false;
  return Buffer.byteLength(outputText, 'utf8') > TOOL_OUTPUT_BLOB_THRESHOLD_BYTES;
}

export function createToolPreview(
  outputText: string | undefined,
  maxChars = TOOL_PREVIEW_MAX_CHARS
): string {
  if (!outputText) return '';
  return outputText.length <= maxChars ? outputText : outputText.slice(0, maxChars);
}

function entrySearchText(entry: LedgerEntry): string {
  switch (entry.kind) {
    case 'turn_completed':
      return [
        entry.userText,
        entry.assistantText,
        ...entry.toolSummaries.flatMap((tool) => [tool.toolName, tool.preview]),
        ...(entry.fileChanges ?? []).map((change) => change.path)
      ].join('\n');
    case 'compaction_checkpoint':
      return entry.summaryText ?? '';
    case 'runtime_switched':
      return [entry.fromRuntimeId, entry.toRuntimeId, entry.reason ?? ''].join('\n');
  }
}

function makeSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, ' ').trim();
  if (normalizedText.length === 0) return '';
  const lowerText = normalizedText.toLowerCase();
  const lowerQuery = query.trim().toLowerCase();
  const firstToken = lowerQuery.split(/\s+/)[0] ?? '';
  const index = firstToken ? lowerText.indexOf(firstToken) : -1;
  const start = index < 0 ? 0 : Math.max(0, index - 60);
  const end = Math.min(normalizedText.length, start + 180);
  const snippet = normalizedText.slice(start, end);
  return start > 0 ? `…${snippet}` : snippet;
}

export function searchLedgerEntries(
  entries: readonly LedgerEntry[],
  query: string
): readonly LedgerSearchHit[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) return [];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const hits: LedgerSearchHit[] = [];
  for (const entry of entries) {
    const text = entrySearchText(entry);
    const lower = text.toLowerCase();
    const matches = tokens.every((token) => lower.includes(token));
    if (!matches) continue;
    hits.push({
      entry,
      snippet: makeSnippet(text, trimmed),
      turnNumber: getLedgerEntryTurnNumber(entry)
    });
  }
  return hits;
}
