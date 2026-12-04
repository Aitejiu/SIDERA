import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { createWorkbenchModules, type WorkbenchModules } from '../src/composition.js';
import { launchWorkbench } from '../src/main.js';
import { acquireServiceLock, ServiceLockError } from '../src/storage/lock.js';
import { runtimeMigrations } from '@workbench/runtime';

const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-app-'));
  temporaryDirectories.push(directory);
  return directory;
}

function modulesWithRuntime(close: () => Promise<void>): WorkbenchModules {
  const base = createWorkbenchModules();
  const unavailable = async (): Promise<never> => {
    throw new Error('not used in this test');
  };
  const runtime = {
    registry: { list: () => [], describe: unavailable },
    installations: {
      list: async () => [],
      register: unavailable,
      describe: unavailable,
      syncDiscovered: unavailable,
      getPreferences: async () => ({}),
      setPreferred: unavailable
    },
    executions: {
      start: unavailable,
      observe: unavailable,
      events: unavailable,
      interrupt: unavailable,
      replyApproval: unavailable,
      reconcile: unavailable,
      moveSession: unavailable,
      summarizeUsage: unavailable,
      summarizeKindUsage: unavailable
    },
    nativeSessions: {
      prepare: unavailable,
      createSession: unavailable,
      getSession: unavailable,
      reconcileSession: unavailable,
      moveSession: unavailable,
      dispose: async () => undefined
    },
    migrations: runtimeMigrations,
    availability: {
      registry: 'available' as const,
      installations: 'not_implemented' as const,
      execution: 'not_implemented' as const,
      nativeSessions: 'not_implemented' as const
    },
    close
  };
  return { ...base, runtime: runtime as unknown as WorkbenchModules['runtime'] };
}

afterEach(async () => {
  for (const app of openApps.splice(0)) {
    await app.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('workbench app', () => {
  it('serves an honest health response and can reacquire its lock after close', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir });
    openApps.push(workbench);

    const response = await workbench.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('agent-workbench');
    expect(body.contractVersion).toBe('workbench.v1');
    expect(body.database).toEqual({ ok: true, schemaVersion: 1 });
    expect(body.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'runtime', status: 'available' }),
        expect.objectContaining({ id: 'catalog', status: 'available' }),
        expect.objectContaining({ id: 'chat', status: 'available' })
      ])
    );

    await workbench.close();
    openApps.splice(openApps.indexOf(workbench), 1);

    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('refuses a second server on the same data directory', async () => {
    const dataDir = temporaryDirectory();
    const first = await createWorkbenchApp({ dataDir });
    openApps.push(first);

    await expect(createWorkbenchApp({ dataDir })).rejects.toBeInstanceOf(ServiceLockError);
  });

  it('closes the database and releases the lock even when an onClose hook rejects', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir });
    openApps.push(workbench);

    workbench.app.addHook('onClose', async () => {
      throw new Error('injected close failure');
    });

    await expect(workbench.close()).rejects.toThrow('injected close failure');
    expect(workbench.database.db.open).toBe(false);
    await expect(workbench.close()).rejects.toThrow('injected close failure');
    openApps.splice(openApps.indexOf(workbench), 1);

    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('shares one cleanup promise across concurrent close calls', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir });
    openApps.push(workbench);

    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let hookCalls = 0;
    workbench.app.addHook('onClose', async () => {
      hookCalls += 1;
      await gate;
    });

    let firstSettled = false;
    let secondSettled = false;
    const first = workbench.close();
    const second = workbench.close();
    void first.then(() => {
      firstSettled = true;
    });
    void second.then(() => {
      secondSettled = true;
    });

    expect(second).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);

    releaseGate();
    await Promise.all([first, second]);
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    expect(workbench.database.db.open).toBe(false);
    expect(hookCalls).toBe(1);

    const third = workbench.close();
    expect(third).toBe(first);
    await third;
    expect(hookCalls).toBe(1);

    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('releases resources when listen fails, so the same data directory can start again', async () => {
    const dataDir = temporaryDirectory();
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const address = blocker.address();
    if (address === null || typeof address === 'string') throw new Error('no test port');

    try {
      await expect(
        launchWorkbench({ dataDir, host: '127.0.0.1', port: address.port })
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) => {
        blocker.close((error) => (error ? reject(error) : resolve()));
      });
    }

    const restarted = await createWorkbenchApp({ dataDir });
    openApps.push(restarted);
    expect(restarted.database.schemaVersion).toBe(1);
  });

  it('closes HTTP handlers first, then native runtime, then the database and lock', async () => {
    const dataDir = temporaryDirectory();
    const order: string[] = [];
    let runtimeSawOpenDatabase: boolean | undefined;
    let workbench: WorkbenchApp;
    let releaseHttp: () => void = () => undefined;
    const httpGate = new Promise<void>((resolve) => {
      releaseHttp = resolve;
    });
    workbench = await createWorkbenchApp({
      dataDir,
      modules: modulesWithRuntime(async () => {
        order.push('runtime');
        runtimeSawOpenDatabase = workbench.database.db.open;
      })
    });
    workbench.app.addHook('onClose', async () => {
      await httpGate;
      order.push('http');
    });

    const closing = workbench.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    releaseHttp();
    await closing;

    expect(order).toEqual(['http', 'runtime']);
    expect(runtimeSawOpenDatabase).toBe(true);
    expect(workbench.database.db.open).toBe(false);
    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('continues database and lock cleanup when runtime close fails', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({
      dataDir,
      modules: modulesWithRuntime(async () => {
        throw new Error('runtime close failure');
      })
    });

    await expect(workbench.close()).rejects.toThrow('runtime close failure');
    expect(workbench.database.db.open).toBe(false);
    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('waits for pending runtime disposal before closing the database', async () => {
    const dataDir = temporaryDirectory();
    let releaseRuntime: () => void = () => undefined;
    let disposalStarted = false;
    const runtimeGate = new Promise<void>((resolve) => {
      releaseRuntime = resolve;
    });
    const workbench = await createWorkbenchApp({
      dataDir,
      modules: modulesWithRuntime(async () => {
        disposalStarted = true;
        await runtimeGate;
      })
    });

    const closing = workbench.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposalStarted).toBe(true);
    expect(workbench.database.db.open).toBe(true);
    releaseRuntime();
    await closing;
    expect(workbench.database.db.open).toBe(false);
    const relock = acquireServiceLock(dataDir);
    relock.release();
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);

    const response = await workbench.app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'not_found' });
  });
});
