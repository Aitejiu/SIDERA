import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentValidationError,
  type LedgerEntry,
  type LedgerFilter,
  type LedgerSearchHit,
  type SessionState,
  type SessionStorePort
} from '../contracts/index.js';
import {
  filterLedgerEntries,
  searchLedgerEntries
} from '../ledger/index.js';

function assertSafeId(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new AgentValidationError(`Invalid ${label}: ${JSON.stringify(String(value))}`);
  }
}

function atomicWrite0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure when the temp file was never created.
    }
    throw err;
  }
}

export function createFsSessionStore(dataDir: string): SessionStorePort {
  if (!dataDir || dataDir.includes('\0')) {
    throw new AgentValidationError('Session store dataDir must be a non-empty path without NUL bytes');
  }
  const rootDir = path.resolve(dataDir);
  const sessionsRoot = path.join(rootDir, 'sessions');

  const sessionDir = (sessionId: string): string => {
    assertSafeId(sessionId, 'sessionId');
    return path.join(sessionsRoot, sessionId);
  };
  const statePath = (sessionId: string): string => path.join(sessionDir(sessionId), 'state.json');
  const ledgerPath = (sessionId: string): string =>
    path.join(sessionDir(sessionId), 'ledger.jsonl');
  const blobPath = (sessionId: string, blobId: string): string => {
    assertSafeId(blobId, 'blobId');
    const fileName = blobId.endsWith('.txt') ? blobId : `${blobId}.txt`;
    return path.join(sessionDir(sessionId), 'blobs', fileName);
  };

  const readLedgerLines = (sessionId: string): LedgerEntry[] => {
    let raw: string;
    try {
      raw = fs.readFileSync(ledgerPath(sessionId), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const entries: LedgerEntry[] = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? '';
      if (line.length === 0) continue;
      try {
        entries.push(JSON.parse(line) as LedgerEntry);
      } catch (err) {
        throw new AgentValidationError(
          `Malformed ledger entry in session "${sessionId}" at line ${i + 1}`,
          { cause: err }
        );
      }
    }
    return entries;
  };

  const loadState = (sessionId: string): SessionState | null => {
    const filePath = statePath(sessionId);
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new AgentValidationError(`Invalid session state in "${sessionId}"`);
      }
      return parsed as SessionState;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  };

  return {
    saveSessionState(sessionId: string, state: SessionState): void {
      const filePath = statePath(sessionId);
      atomicWrite0600(filePath, `${JSON.stringify(state, null, 2)}\n`);
    },

    loadSessionState(sessionId: string): SessionState | null {
      return loadState(sessionId);
    },

    listSessions(): readonly SessionState[] {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
      const sessions: SessionState[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          assertSafeId(entry.name, 'sessionId');
        } catch {
          continue;
        }
        const state = loadState(entry.name);
        if (state) sessions.push(state);
      }
      return sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    },

    deleteSession(sessionId: string): void {
      const dir = sessionDir(sessionId);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(dir);
        return;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },

    appendLedgerEntry(sessionId: string, entry: LedgerEntry): void {
      const filePath = ledgerPath(sessionId);
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const existing = readLedgerLines(sessionId);
      const lastSeq = existing.reduce((max, item) => Math.max(max, item.seq), 0);
      const normalized =
        entry.seq > lastSeq ? entry : ({ ...entry, seq: lastSeq + 1 } as LedgerEntry);
      fs.appendFileSync(filePath, `${JSON.stringify(normalized)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      });
      fs.chmodSync(filePath, 0o600);
    },

    readLedgerEntries(sessionId: string, filter?: LedgerFilter): readonly LedgerEntry[] {
      return filterLedgerEntries(readLedgerLines(sessionId), filter);
    },

    searchLedger(sessionId: string, query: string): readonly LedgerSearchHit[] {
      return searchLedgerEntries(readLedgerLines(sessionId), query);
    },

    writeBlob(sessionId: string, blobId: string, content: string): void {
      const filePath = blobPath(sessionId, blobId);
      atomicWrite0600(filePath, content);
    },

    readBlob(sessionId: string, blobId: string): string | null {
      const filePath = blobPath(sessionId, blobId);
      try {
        return fs.readFileSync(filePath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    }
  };
}
