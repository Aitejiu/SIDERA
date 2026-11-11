import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ServiceLockError, acquireServiceLock } from '../src/storage/lock.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-lock-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('service lock', () => {
  it('rejects a second live owner and releases cleanly', () => {
    const dataDir = temporaryDirectory();
    const lock = acquireServiceLock(dataDir);
    expect(lock.pid).toBe(process.pid);

    expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);
    lock.release();

    const next = acquireServiceLock(dataDir);
    next.release();
  });

  it('recovers a lock owned by a process that no longer exists', () => {
    const dataDir = temporaryDirectory();
    const lockPath = path.join(dataDir, 'workbench.lock');
    acquireServiceLock(dataDir).release();

    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 2_147_483_647, startedAt: new Date(0).toISOString() }),
      { mode: 0o600 }
    );

    const recovered = acquireServiceLock(dataDir);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    recovered.release();
  });
});
