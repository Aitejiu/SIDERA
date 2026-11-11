import { mkdirSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

const LOCK_FILE_NAME = 'workbench.service-lock.sqlite3';

export class ServiceLockError extends Error {
  readonly pid?: number;

  constructor(message: string, pid?: number) {
    super(message);
    this.name = 'ServiceLockError';
    this.pid = pid;
  }
}

export interface ServiceLock {
  /** Separate lock database, not the product database. */
  readonly path: string;
  /** This process, for display only; the holder is never inferred. */
  readonly pid: number;
  release(): void;
}

function isBusy(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'SQLITE_BUSY'
  );
}

/**
 * Acquire the single-service write lock for one data directory.
 *
 * A dedicated SQLite database holds an EXCLUSIVE transaction for the lifetime
 * of this process. SQLite and the OS release it on normal exit or crash; there
 * is no PID lease, stale-file takeover or unlink race. A busy result means the
 * data directory is already owned; the holder is not guessed.
 */
export function acquireServiceLock(dataDir: string): ServiceLock {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, LOCK_FILE_NAME);
  const db = new Database(lockPath, { timeout: 0 });

  try {
    db.pragma('busy_timeout = 0');
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if (isBusy(error)) {
      throw new ServiceLockError(
        `Agent Workbench is already running for '${dataDir}'.`
      );
    }
    throw error;
  }

  let released = false;
  return {
    path: lockPath,
    pid: process.pid,
    release(): void {
      if (released) return;
      released = true;
      try {
        db.exec('ROLLBACK');
      } finally {
        db.close();
      }
    }
  };
}
