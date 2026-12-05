/**
 * Pure `@` workspace file mention query parsing, fuzzy ranking, and replacement helpers.
 */
import { directorySuggestionPrefix } from './directorySuggestions.js';
import { extractSlashMenuQuery } from './slashCommands.js';
import type {
  ChatWorkspaceChangedFile,
  ChatWorkspaceGitFileStatus,
  ChatWorkspaceTreeEntry
} from './types.js';

export interface AtMentionQuery {
  readonly query: string;
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

export interface AtMentionRange {
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

export interface WorkspaceMentionCandidate {
  readonly path: string;
  readonly name: string;
  readonly referenceable: boolean;
  readonly source: 'git' | 'tree';
  readonly gitStatus?: ChatWorkspaceGitFileStatus;
}

function clampCursorOffset(value: string, cursorOffset: number): number {
  if (!Number.isFinite(cursorOffset)) return value.length;
  return Math.max(0, Math.min(value.length, Math.floor(cursorOffset)));
}

/**
 * Extracts active `@query` immediately before the cursor when at line start or preceded by
 * whitespace, provided the draft is not currently in `/` slash-command or `/cd` mode.
 */
export function extractAtMentionQuery(
  value: string,
  cursorOffset: number
): AtMentionQuery | null {
  if (directorySuggestionPrefix(value) !== null) return null;
  if (extractSlashMenuQuery(value) !== null) return null;
  const cursor = clampCursorOffset(value, cursorOffset);
  const before = value.slice(0, cursor);
  const match = /(?:^|[\s\r\n])@([^\s\r\n\0`]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const tokenStart = cursor - 1 - query.length;
  return {
    query,
    tokenStart,
    tokenEnd: cursor
  };
}

function isSegmentBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? '';
  return prev === '/' || prev === '-' || prev === '_' || prev === '.' || prev === ' ';
}

function subsequenceScore(targetLower: string, queryLower: string): number | null {
  let qi = 0;
  let score = 0;
  let prevMatchIdx = -2;
  for (let ti = 0; ti < targetLower.length && qi < queryLower.length; ti += 1) {
    if (targetLower[ti] === queryLower[qi]) {
      score += 4;
      if (ti === prevMatchIdx + 1) score += 8;
      if (isSegmentBoundary(targetLower, ti)) score += 6;
      prevMatchIdx = ti;
      qi += 1;
    }
  }
  if (qi < queryLower.length) return null;
  return Math.max(1, score - Math.floor((targetLower.length - queryLower.length) / 4));
}

function scoreCandidate(candidate: WorkspaceMentionCandidate, normalizedQuery: string): number {
  const nameLower = candidate.name.toLowerCase();
  const pathLower = candidate.path.toLowerCase();
  let base = 0;

  if (nameLower === normalizedQuery) {
    base = 1000;
  } else if (nameLower.startsWith(normalizedQuery)) {
    base = 780 - Math.min(80, nameLower.length - normalizedQuery.length);
  } else if (pathLower === normalizedQuery) {
    base = 760;
  } else if (pathLower.startsWith(normalizedQuery)) {
    base = 640 - Math.min(60, pathLower.length - normalizedQuery.length);
  } else {
    const nameSubIdx = nameLower.indexOf(normalizedQuery);
    if (nameSubIdx >= 0) {
      base = 520 - Math.min(60, nameSubIdx);
    } else {
      const pathSubIdx = pathLower.indexOf(normalizedQuery);
      if (pathSubIdx >= 0) {
        base = 380 - Math.min(80, pathSubIdx);
      } else {
        const nameFuzzy = subsequenceScore(nameLower, normalizedQuery);
        if (nameFuzzy !== null) {
          base = 220 + Math.min(100, nameFuzzy);
        } else {
          const pathFuzzy = subsequenceScore(pathLower, normalizedQuery);
          if (pathFuzzy !== null) {
            base = 80 + Math.min(100, pathFuzzy);
          }
        }
      }
    }
  }

  if (base <= 0) return 0;
  if (candidate.gitStatus !== undefined) base += 18;
  return base;
}

export function mergeWorkspaceMentionCandidates(
  gitChangedFiles: readonly ChatWorkspaceChangedFile[],
  treeEntriesByDir: ReadonlyMap<string, readonly ChatWorkspaceTreeEntry[]>
): readonly WorkspaceMentionCandidate[] {
  const merged = new Map<string, WorkspaceMentionCandidate>();

  for (const entries of treeEntriesByDir.values()) {
    for (const entry of entries) {
      if (entry.kind !== 'file' && entry.kind !== 'symlink') continue;
      merged.set(entry.path, {
        path: entry.path,
        name: entry.name,
        referenceable: entry.referenceable,
        source: 'tree'
      });
    }
  }

  for (const file of gitChangedFiles) {
    const slashIdx = file.path.lastIndexOf('/');
    const name = slashIdx >= 0 ? file.path.slice(slashIdx + 1) : file.path;
    merged.set(file.path, {
      path: file.path,
      name,
      referenceable: file.referenceable,
      source: 'git',
      gitStatus: file.status
    });
  }

  return [...merged.values()];
}

export function filterWorkspaceMentionCandidates(
  candidates: readonly WorkspaceMentionCandidate[],
  query: string,
  limit = 12
): readonly WorkspaceMentionCandidate[] {
  const deduped = new Map<string, WorkspaceMentionCandidate>();
  for (const candidate of candidates) {
    const existing = deduped.get(candidate.path);
    if (!existing || candidate.source === 'git') {
      deduped.set(candidate.path, candidate);
    }
  }
  const unique = [...deduped.values()];
  const normalized = query.trim().toLowerCase();

  if (normalized === '') {
    return unique
      .sort((left, right) => {
        const leftGit = left.gitStatus !== undefined ? 0 : 1;
        const rightGit = right.gitStatus !== undefined ? 0 : 1;
        if (leftGit !== rightGit) return leftGit - rightGit;
        const leftDepth = left.path.split('/').length;
        const rightDepth = right.path.split('/').length;
        if (leftDepth !== rightDepth) return leftDepth - rightDepth;
        return left.path.localeCompare(right.path);
      })
      .slice(0, limit);
  }

  return unique
    .map((candidate) => ({ candidate, score: scoreCandidate(candidate, normalized) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      if (left.candidate.path.length !== right.candidate.path.length) {
        return left.candidate.path.length - right.candidate.path.length;
      }
      return left.candidate.path.localeCompare(right.candidate.path);
    })
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/**
 * Replaces the `@query` token with backtick-wrapped `` `relativePath` `` plus trailing space
 * when falling back from unauthorized `@` project references.
 */
export function replaceAtMentionWithBacktickPath(
  value: string,
  range: AtMentionRange,
  relativePath: string
): string {
  const before = value.slice(0, range.tokenStart);
  const afterRaw = value.slice(range.tokenEnd);
  const after = afterRaw.startsWith(' ') ? afterRaw.slice(1) : afterRaw;
  return `${before}\`${relativePath}\` ${after}`;
}

/**
 * Removes an `@query` token cleanly without leaving collapsed surrounding words or duplicate spaces.
 */
export function stripAtMentionToken(value: string, range: AtMentionRange): string {
  const before = value.slice(0, range.tokenStart);
  const after = value.slice(range.tokenEnd);
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return `${before}${after.slice(1)}`;
  }
  if (before === '' && after.startsWith(' ')) {
    return after.slice(1);
  }
  return `${before}${after}`;
}
