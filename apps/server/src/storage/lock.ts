import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

const LOCK_FILE_NAME = 'workbench.lock';

export class ServiceLockError extends Error {
  readonly pid?: number;

  constructor(message: string, pid?: number) {
    super(message);
    this.name = 'ServiceLockError';
    this.pid = pid;
  }
}

export interface ServiceLock {
  readonly path: string;
  readonly pid: number;
  release(): void;
}

interface LockPayload {
  readonly pid: number;
  readonly startedAt: string;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockPayload(lockPath: string): LockPayload | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockPayload>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : ''
    };
  } catch {
    return null;
  }
}

/**
 * One product service may write a data directory at a time. The lock is
 * advisory and local: it prevents two workbench servers from sharing the same
 * SQLite database while leaving user-owned CLI processes untouched.
 */
export function acquireServiceLock(dataDir: string): ServiceLock {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, LOCK_FILE_NAME);

  const attempt = (retry: boolean): ServiceLock => {
    let descriptor: number;
    try {
      descriptor = openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;

      const payload = readLockPayload(lockPath);
      if (payload && processIsAlive(payload.pid)) {
        throw new ServiceLockError(
          `Agent Workbench is already running for '${dataDir}' (pid ${payload.pid}).`,
          payload.pid
        );
      }
      if (payload && payload.pid === process.pid) {
        throw new ServiceLockError(
          `This process already holds the Agent Workbench lock for '${dataDir}'.`,
          payload.pid
        );
      }
      if (!retry) {
        throw new ServiceLockError(
          `The Agent Workbench lock at '${lockPath}' belongs to an unknown process.`
        );
      }
      try {
        unlinkSync(lockPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
      }
      return attempt(false);
    }

    try {
      const payload: LockPayload = {
        pid: process.pid,
        startedAt: new Date().toISOString()
      };
      writeSync(descriptor, JSON.stringify(payload));
    } finally {
      closeSync(descriptor);
    }

    let released = false;
    return {
      path: lockPath,
      pid: process.pid,
      release(): void {
        if (released) return;
        released = true;
        const payload = readLockPayload(lockPath);
        if (payload?.pid === process.pid) {
          try {
            unlinkSync(lockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
    };
  };

  return attempt(true);
}
