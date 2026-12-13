import type Database from 'better-sqlite3';

import {
  TASK_SPACE_LIMITS,
  TaskSpaceError,
  type TaskConversationTurn,
  type TaskSharedTurnHit
} from './contracts.js';
import { redactSharedConversationSecrets } from './redact.js';

interface SqliteTurnRow {
  readonly share_id: string;
  readonly turn_index: number;
  readonly user_text: string;
  readonly assistant_text: string;
  readonly timestamp?: string;
  readonly rank_score?: number;
}

const SNIPPET_MAX_CHARS = 240;

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function quoteFts5Literal(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function countOccurrences(haystackLower: string, needleLower: string): { count: number; firstIndex: number } {
  if (needleLower === '') return { count: 0, firstIndex: -1 };
  let count = 0;
  let firstIndex = -1;
  let offset = 0;
  while (offset <= haystackLower.length) {
    const idx = haystackLower.indexOf(needleLower, offset);
    if (idx < 0) break;
    if (firstIndex < 0) firstIndex = idx;
    count += 1;
    offset = idx + needleLower.length;
  }
  return { count, firstIndex };
}

function buildSnippet(
  userText: string,
  assistantText: string,
  terms: readonly string[]
): string {
  const loweredTerms = terms.map((t) => t.toLowerCase()).filter(Boolean);
  const pickExcerpt = (label: string, text: string): { score: number; snippet: string } => {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized === '') return { score: -1, snippet: '' };
    const lower = normalized.toLowerCase();
    let bestIdx = -1;
    let hits = 0;
    for (const term of loweredTerms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        hits += 1;
        if (bestIdx < 0 || idx < bestIdx) bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      const truncated =
        normalized.length <= SNIPPET_MAX_CHARS
          ? normalized
          : `${normalized.slice(0, SNIPPET_MAX_CHARS - 1)}…`;
      return { score: 0, snippet: `${label}: ${truncated}` };
    }
    const half = Math.floor(SNIPPET_MAX_CHARS / 2);
    const start = Math.max(0, bestIdx - Math.floor(half / 2));
    const end = Math.min(normalized.length, start + SNIPPET_MAX_CHARS);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < normalized.length ? '…' : '';
    return {
      score: hits + 1,
      snippet: `${label}: ${prefix}${normalized.slice(start, end)}${suffix}`
    };
  };

  const userCandidate = pickExcerpt('User', userText);
  const assistantCandidate = pickExcerpt('Assistant', assistantText);
  if (userCandidate.score >= assistantCandidate.score && userCandidate.snippet !== '') {
    return userCandidate.snippet;
  }
  return assistantCandidate.snippet || userCandidate.snippet;
}

/**
 * Local zero-dependency SQLite hybrid turn retriever:
 * - >=3-char tokens use FTS5 `trigram` + `bm25(1.2, 1.0)` relevance scoring
 * - 1..2-char CJK/short tokens and punctuation-heavy queries safely fall back to
 *   parameterized escaped `LIKE` scanning with in-memory term frequency & position scoring
 * - Never throws SQLite `fts5: syntax error` on arbitrary user punctuation
 */
export class TaskConversationRetriever {
  readonly #db: Database.Database;

  constructor(db: Database.Database) {
    this.#db = db;
  }

  indexTurns(shareId: string, turns: readonly TaskConversationTurn[]): void {
    const cleanShareId = shareId.trim();
    if (cleanShareId === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'shareId' cannot be empty.");
    }

    const deleteTurns = this.#db.prepare('DELETE FROM task_shared_turns WHERE share_id = ?');
    const deleteFts = this.#db.prepare('DELETE FROM task_shared_turns_fts WHERE share_id = ?');
    const insertTurn = this.#db.prepare(
      `INSERT INTO task_shared_turns (share_id, turn_index, user_text, assistant_text, timestamp)
       VALUES (?, ?, ?, ?, ?)`
    );
    const insertFts = this.#db.prepare(
      `INSERT INTO task_shared_turns_fts (share_id, turn_index, user_text, assistant_text)
       VALUES (?, ?, ?, ?)`
    );

    const run = this.#db.transaction(() => {
      deleteFts.run(cleanShareId);
      deleteTurns.run(cleanShareId);
      for (const turn of turns) {
        const cleanUser = redactSharedConversationSecrets(turn.userText);
        const cleanAssistant = redactSharedConversationSecrets(turn.assistantText);
        insertTurn.run(cleanShareId, turn.turnIndex, cleanUser, cleanAssistant, turn.timestamp ?? '');
        insertFts.run(cleanShareId, turn.turnIndex, cleanUser, cleanAssistant);
      }
    });
    run();
  }

  deleteIndex(shareId: string): void {
    const run = this.#db.transaction(() => {
      this.#db.prepare('DELETE FROM task_shared_turns_fts WHERE share_id = ?').run(shareId);
      this.#db.prepare('DELETE FROM task_shared_turns WHERE share_id = ?').run(shareId);
    });
    run();
  }

  searchTurns(shareId: string, rawQuery: string, rawLimit = 5): readonly TaskSharedTurnHit[] {
    const query = rawQuery.trim();
    if (query === '') return [];

    const limit = Math.max(
      1,
      Math.min(TASK_SPACE_LIMITS.maxSearchLimit, Math.trunc(rawLimit) || 5)
    );
    const terms = query
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token !== '' && !token.includes('\0'));
    if (terms.length === 0) return [];

    const ftsEligibleTerms = terms.filter((t) => charLength(t) >= 3);
    const hasShortTerms = terms.some((t) => charLength(t) < 3);

    const merged = new Map<number, TaskSharedTurnHit>();

    // Phase 1: FTS5 trigram BM25 search when >=3-char terms exist and all terms are FTS5-eligible
    // (or to collect high-signal candidates for mixed long+short queries).
    if (ftsEligibleTerms.length > 0) {
      const ftsRows = this.#queryFts5(shareId, ftsEligibleTerms, Math.max(limit * 2, 20));
      for (const row of ftsRows) {
        const bm25Raw = typeof row.rank_score === 'number' && Number.isFinite(row.rank_score)
          ? row.rank_score
          : 0;
        // SQLite bm25() returns more negative values for stronger matches; invert to positive score.
        const baseScore = Math.max(0.0001, -bm25Raw) + 1;
        // If mixed with short terms, boost turns that also contain the short terms.
        let bonus = 0;
        if (hasShortTerms) {
          const uLower = row.user_text.toLowerCase();
          const aLower = row.assistant_text.toLowerCase();
          for (const t of terms) {
            if (charLength(t) < 3) {
              const tl = t.toLowerCase();
              if (uLower.includes(tl)) bonus += 1.2;
              if (aLower.includes(tl)) bonus += 1.0;
            }
          }
        }
        const score = Number((baseScore + bonus).toFixed(6));
        merged.set(row.turn_index, {
          shareId: row.share_id,
          turnIndex: row.turn_index,
          userText: row.user_text,
          assistantText: row.assistant_text,
          snippet: buildSnippet(row.user_text, row.assistant_text, terms),
          score,
          matchedVia: 'fts5'
        });
      }
    }

    // Phase 2: Escaped LIKE fallback for 1..2 char CJK/short terms, or when FTS5 produced 0 hits
    // (e.g., punctuation-only or trigram-incompatible queries).
    if (hasShortTerms || merged.size === 0) {
      const likeHits = this.#queryLikeFallback(shareId, terms);
      for (const hit of likeHits) {
        const existing = merged.get(hit.turnIndex);
        if (existing === undefined) {
          merged.set(hit.turnIndex, hit);
        } else if (hit.score > existing.score) {
          merged.set(hit.turnIndex, {
            ...existing,
            score: hit.score
          });
        }
      }
    }

    return [...merged.values()]
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.turnIndex - b.turnIndex))
      .slice(0, limit);
  }

  readTurnWindow(shareId: string, turnIndex: number, rawWindow = 1): readonly TaskConversationTurn[] {
    if (!Number.isInteger(turnIndex) || turnIndex < 1) {
      throw new TaskSpaceError(400, 'invalid_request', "'turn' must be a positive integer.");
    }
    const window = Math.max(
      0,
      Math.min(TASK_SPACE_LIMITS.maxWindowRadius, Math.trunc(rawWindow))
    );
    const start = Math.max(1, turnIndex - window);
    const end = turnIndex + window;

    const rows = this.#db
      .prepare(
        `SELECT share_id, turn_index, user_text, assistant_text, timestamp
         FROM task_shared_turns
         WHERE share_id = ? AND turn_index BETWEEN ? AND ?
         ORDER BY turn_index ASC`
      )
      .all(shareId, start, end) as SqliteTurnRow[];

    return rows.map((row) => ({
      turnIndex: row.turn_index,
      userText: row.user_text,
      assistantText: row.assistant_text,
      timestamp: row.timestamp ?? ''
    }));
  }

  #queryFts5(shareId: string, terms: readonly string[], limit: number): readonly SqliteTurnRow[] {
    const sql = `SELECT task_shared_turns.share_id,
                        task_shared_turns.turn_index,
                        task_shared_turns.user_text,
                        task_shared_turns.assistant_text,
                        bm25(task_shared_turns_fts, 0, 0, 1.2, 1.0) AS rank_score
                 FROM task_shared_turns_fts
                 JOIN task_shared_turns
                   ON task_shared_turns.share_id = task_shared_turns_fts.share_id
                  AND task_shared_turns.turn_index = task_shared_turns_fts.turn_index
                 WHERE task_shared_turns_fts.share_id = ?
                   AND task_shared_turns_fts MATCH ?
                 ORDER BY rank_score ASC, task_shared_turns.turn_index ASC
                 LIMIT ?`;
    const stmt = this.#db.prepare(sql);
    const quoted = terms.map(quoteFts5Literal);

    try {
      const andExpr = quoted.join(' ');
      const strictRows = stmt.all(shareId, andExpr, limit) as SqliteTurnRow[];
      if (strictRows.length > 0 || quoted.length === 1) {
        return strictRows;
      }
      const orExpr = quoted.join(' OR ');
      return stmt.all(shareId, orExpr, limit) as SqliteTurnRow[];
    } catch {
      // Malformed / edge-case trigram expressions gracefully fall through to parameterized LIKE scan.
      return [];
    }
  }

  #queryLikeFallback(shareId: string, terms: readonly string[]): readonly TaskSharedTurnHit[] {
    const clauses: string[] = [];
    const params: unknown[] = [shareId];
    for (const term of terms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      clauses.push(`(LOWER(user_text) LIKE LOWER(?) ESCAPE '\\' OR LOWER(assistant_text) LIKE LOWER(?) ESCAPE '\\')`);
      params.push(pattern, pattern);
    }
    if (clauses.length === 0) return [];

    const rows = this.#db
      .prepare(
        `SELECT share_id, turn_index, user_text, assistant_text
         FROM task_shared_turns
         WHERE share_id = ? AND (${clauses.join(' OR ')})
         ORDER BY turn_index ASC`
      )
      .all(...params) as SqliteTurnRow[];

    const loweredTerms = terms.map((t) => t.toLowerCase());
    const hits: TaskSharedTurnHit[] = [];

    for (const row of rows) {
      const userLower = row.user_text.toLowerCase();
      const assistantLower = row.assistant_text.toLowerCase();
      let matchedTerms = 0;
      let score = 0;
      let earliestPos = Number.POSITIVE_INFINITY;

      for (const term of loweredTerms) {
        const u = countOccurrences(userLower, term);
        const a = countOccurrences(assistantLower, term);
        if (u.count > 0 || a.count > 0) {
          matchedTerms += 1;
          score += u.count * 1.2 + a.count * 1.0;
          if (u.firstIndex >= 0) earliestPos = Math.min(earliestPos, u.firstIndex);
          if (a.firstIndex >= 0) earliestPos = Math.min(earliestPos, a.firstIndex);
        }
      }
      if (matchedTerms === 0) continue;
      const coverageBonus = (matchedTerms / loweredTerms.length) * 2.0;
      const positionBonus = Number.isFinite(earliestPos) ? 1 / (1 + earliestPos / 100) : 0;
      hits.push({
        shareId: row.share_id,
        turnIndex: row.turn_index,
        userText: row.user_text,
        assistantText: row.assistant_text,
        snippet: buildSnippet(row.user_text, row.assistant_text, terms),
        score: Number((score + coverageBonus + positionBonus).toFixed(6)),
        matchedVia: 'like_fallback'
      });
    }

    return hits;
  }
}
