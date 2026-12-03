import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '@workbench/runtime';
import {
  CREDENTIAL_ID,
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter,
  temporaryDirectory,
  workspace
} from '../../../packages/runtime/test/oar-test-helpers.js';

import { acquireServiceLock, ServiceLockError } from '../src/storage/lock.js';
import { createWorkbenchApp } from '../src/app.js';
import { createWorkbenchModules, type WorkbenchModules } from '../src/composition.js';

const temporaryDirectories: string[] = [];
const ownedChildren: ChildProcess[] = [];

afterEach(async () => {
  for (const child of ownedChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function trackedDirectory(prefix: string): string {
  const root = temporaryDirectory(prefix);
  temporaryDirectories.push(root);
  return root;
}

function runtimeDatabase(file: string): Database.Database {
  const db = new Database(file);
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function settings(scopeId: string) {
  return {
    roleRevision: 1,
    scopeId,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    instructions: ['owned close fixture'],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID]
  } as const;
}

function makeRuntime(db: Database.Database, root: string, oarAdapter: OarRuntimeAdapter) {
  let next = 0;
  return createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    oarAdapter,
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 7, value: SECRET };
      }
    } satisfies RuntimeSecretReader,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

function appWithRuntime(dataDir: string, runtime: WorkbenchModules['runtime']) {
  const base = createWorkbenchModules();
  const modules: WorkbenchModules = { ...base, runtime };
  return createWorkbenchApp({ dataDir, modules });
}

describe('W13-B owned App.close', () => {
  it('closes through the OAR Runtime session lifecycle and waits for owned session disposal', async () => {
    const root = trackedDirectory('workbench-w13b-positive-');
    const dataDir = path.join(root, 'data');
    const runtimeRoot = path.join(root, 'runtime');
    const project = workspace(root, 'project');
    mkdirSync(dataDir, { recursive: true });
    const runtimeDb = runtimeDatabase(path.join(root, 'runtime.sqlite3'));

    const order: string[] = [];
    let notifyDisposeStarted!: () => void;
    const disposeStarted = new Promise<void>((resolve) => {
      notifyDisposeStarted = resolve;
    });
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((resolve) => {
      releaseDispose = resolve;
    });

    const harness = createScriptedOarAdapter({
      onDispose: async (_sessionId, _index, baseDispose) => {
        notifyDisposeStarted();
        await disposeGate;
        await baseDispose();
        order.push('session-disposed');
      }
    });
    const runtime = makeRuntime(runtimeDb, runtimeRoot, harness.adapter);

    let app: Awaited<ReturnType<typeof createWorkbenchApp>> | undefined;
    let sentinel: ChildProcess | undefined;
    try {
      const installation = await runtime.installations.register({
        executablePath: '/tmp/opencode-w13b-owned-close',
        kind: 'opencode'
      });
      const scopeId = SCOPE_ID;
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId,
        workspaceDirectory: project,
        settings: settings(scopeId)
      });
      await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      expect(harness.openedSessions).toHaveLength(1);

      app = await appWithRuntime(dataDir, runtime);
      sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        stdio: 'ignore'
      });
      ownedChildren.push(sentinel);

      const first = app.close();
      const second = app.close();
      expect(second).toBe(first);
      let settled = false;
      void first.then(
        () => {
          order.push('close');
          settled = true;
        },
        () => {
          order.push('close-failed');
          settled = true;
        }
      );

      await disposeStarted;
      expect(order).toEqual([]);
      expect(settled).toBe(false);
      expect(app.database.db.open).toBe(true);
      expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);

      releaseDispose();
      await first;
      expect(order).toEqual(['session-disposed', 'close']);
      expect(settled).toBe(true);
      expect(app.database.db.open).toBe(false);
      expect(sentinel.exitCode).toBeNull();
      expect(sentinel.signalCode).toBeNull();
      expect(harness.openedSessions[0]?.disposed).toBe(true);

      const reopenedLock = acquireServiceLock(dataDir);
      reopenedLock.release();
      const reopened = await createWorkbenchApp({ dataDir });
      await reopened.close();
      expect(
        runtimeDb.prepare('SELECT COUNT(*) AS count FROM runtime_preparations').get()
      ).toMatchObject({ count: 1 });
    } finally {
      releaseDispose();
      await app?.close().catch(() => undefined);
      sentinel?.kill('SIGKILL');
      await runtime.close().catch(() => undefined);
      runtimeDb.close();
    }
  }, 15_000);

  it('reports runtime_release_incomplete and still releases App DB/lock when one owned session fails to dispose', async () => {
    const root = trackedDirectory('workbench-w13b-negative-');
    const dataDir = path.join(root, 'data');
    const runtimeRoot = path.join(root, 'runtime');
    mkdirSync(dataDir, { recursive: true });
    const runtimeDb = runtimeDatabase(path.join(root, 'runtime.sqlite3'));

    const disposedIndices: number[] = [];
    const harness = createScriptedOarAdapter({
      onDispose: async (_sessionId, index, baseDispose) => {
        if (index === 1) {
          throw new Error('simulated session dispose failure');
        }
        await baseDispose();
        disposedIndices.push(index);
      }
    });
    const runtime = makeRuntime(runtimeDb, runtimeRoot, harness.adapter);

    let app: Awaited<ReturnType<typeof createWorkbenchApp>> | undefined;
    try {
      const installation = await runtime.installations.register({
        executablePath: '/tmp/opencode-w13b-owned-close-negative',
        kind: 'opencode'
      });
      const firstScope = '11111111-1111-4111-8111-111111111111';
      const secondScope = '22222222-2222-4222-8222-222222222222';
      const prepA = await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: firstScope,
        workspaceDirectory: workspace(root, 'project-a'),
        settings: settings(firstScope)
      });
      await runtime.nativeSessions.createSession({ preparationId: prepA.preparationId });
      const prepB = await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: secondScope,
        workspaceDirectory: workspace(root, 'project-b'),
        settings: settings(secondScope)
      });
      await runtime.nativeSessions.createSession({ preparationId: prepB.preparationId });
      expect(harness.openedSessions).toHaveLength(2);

      app = await appWithRuntime(dataDir, runtime);
      const first = app.close();
      const second = app.close();
      expect(second).toBe(first);
      await expect(first).rejects.toMatchObject({
        reasonCode: 'runtime_release_incomplete'
      });
      expect(app.database.db.open).toBe(false);
      const relock = acquireServiceLock(dataDir);
      relock.release();
      expect(disposedIndices).toEqual([0]);
      expect(harness.openedSessions[0]?.disposed).toBe(true);
    } finally {
      await app?.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      runtimeDb.close();
    }
  }, 15_000);
});
