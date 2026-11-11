import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ServiceLockError, acquireServiceLock } from '../src/storage/lock.js';

const temporaryDirectories: string[] = [];
const childProcesses: ChildProcessWithoutNullStreams[] = [];
const fixturePath = fileURLToPath(new URL('./fixtures/lock-holder.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-lock-'));
  temporaryDirectories.push(directory);
  return directory;
}

function spawnHolder(dataDir: string): ChildProcessWithoutNullStreams {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fixturePath, dataDir, '30000'],
    {
      cwd: repositoryRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env }
    }
  );
  childProcesses.push(child);
  return child;
}

function waitForLine(child: ChildProcessWithoutNullStreams, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('timed out waiting for lock holder')), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes('\n')) {
        clearTimeout(timer);
        resolve(output.trim());
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`lock holder exited early with code ${String(code)}: ${output}`));
    });
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}

afterEach(async () => {
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await waitForExit(child);
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('SQLite service lock', () => {
  it('allows only one live connection and releases idempotently', () => {
    const dataDir = temporaryDirectory();
    const first = acquireServiceLock(dataDir);
    expect(first.path.endsWith('workbench.service-lock.sqlite3')).toBe(true);
    expect(first.pid).toBe(process.pid);

    expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);

    first.release();
    first.release();
    expect(existsSync(first.path)).toBe(true);

    const second = acquireServiceLock(dataDir);
    expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);
    second.release();

    const third = acquireServiceLock(dataDir);
    third.release();
  });

  it('does not let a stale release from an earlier holder affect a new holder', () => {
    const dataDir = temporaryDirectory();
    const first = acquireServiceLock(dataDir);
    first.release();

    const second = acquireServiceLock(dataDir);
    first.release();
    expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);
    second.release();
  });

  it('is exclusive across independent processes and survives a killed holder', async () => {
    const dataDir = temporaryDirectory();
    const holder = spawnHolder(dataDir);
    const acquired = await waitForLine(holder);
    expect(JSON.parse(acquired)).toMatchObject({ status: 'acquired' });

    const contender = spawnHolder(dataDir);
    const busyLine = await waitForLine(contender);
    expect(JSON.parse(busyLine)).toMatchObject({ status: 'busy', error: 'ServiceLockError' });
    expect(await waitForExit(contender)).toBe(2);

    holder.kill('SIGKILL');
    await waitForExit(holder);

    const recovered = acquireServiceLock(dataDir);
    recovered.release();
  });
});
