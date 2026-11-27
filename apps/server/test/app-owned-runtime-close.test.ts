import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeProcessSpawner,
  type RuntimeSecretReader
} from '@workbench/runtime';
import {
  CREDENTIAL_ID,
  FakeChild,
  SCOPE_ID,
  SECRET,
  temporaryDirectory,
  workspace,
  type FakeSpawner
} from '../../../packages/runtime/test/native-fixtures.js';
import { createExecutionNativeServer } from '../../../packages/runtime/test/execution-fixtures.js';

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

function infoFetch(
  base: (input: string | URL, init?: RequestInit) => Promise<Response>,
  pidForPort: (port: number) => number | undefined
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if ((init.method ?? 'GET').toUpperCase() === 'GET' && url.pathname === '/api/info') {
      const pid = pidForPort(Number(url.port));
      if (pid === undefined) return Response.json({ _tag: 'NotFound' }, { status: 404 });
      return Response.json({ version: '2.2.7', pid });
    }
    return base(input, init);
  };
}

function makeRuntime(
  db: Database.Database,
  root: string,
  spawner: RuntimeProcessSpawner,
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>,
  extra: { readonly terminationGraceMs?: number; readonly terminationTimeoutMs?: number } = {}
) {
  let next = 0;
  return createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 7, value: SECRET };
      }
    } satisfies RuntimeSecretReader,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () =>
      typeof (spawner as { nextPort?: () => number }).nextPort === 'function'
        ? (spawner as { nextPort: () => number }).nextPort()
        : 46000,
    fetchImpl,
    metadataPollIntervalMs: 1,
    moveConfirmIntervalMs: 1,
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`,
    ...extra
  });
}

function appWithRuntime(dataDir: string, runtime: WorkbenchModules['runtime']) {
  const base = createWorkbenchModules();
  const modules: WorkbenchModules = { ...base, runtime };
  return createWorkbenchApp({ dataDir, modules });
}

function waitForFile(file: string, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = (): void => {
      if (existsSync(file)) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${path.basename(file)}`));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

/** Real process.execPath fixture with a SIGTERM marker/release gate. */
class RealNodeSpawner implements RuntimeProcessSpawner {
  count = 0;
  readonly realChildren: ChildProcess[] = [];
  readonly pidByPort = new Map<number, number>();
  readonly portToRuntimeId = new Map<number, string>();
  readonly markerPath: string;
  readonly releasePath: string;
  readonly portBase: number;

  constructor(markerPath: string, releasePath: string, portBase = 45800) {
    this.markerPath = markerPath;
    this.releasePath = releasePath;
    this.portBase = portBase;
  }

  nextPort(): number {
    return this.portBase + this.count;
  }

  spawn(
    _command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string>; readonly cwd: string }
  ): RuntimeChildProcess {
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : this.portBase;
    const runtimeMatch = (options.env.XDG_CONFIG_HOME ?? '').match(
      /\/runtime\/([0-9a-f-]{36})\//i
    );
    if (runtimeMatch?.[1] !== undefined) this.portToRuntimeId.set(port, runtimeMatch[1]);
    const fixture = [
      "const fs=require('node:fs');",
      `const marker=${JSON.stringify(this.markerPath)};`,
      `const release=${JSON.stringify(this.releasePath)};`,
      "const port=Number(process.env.W13_FIXTURE_PORT);",
      "process.stdout.write('server listening on http://127.0.0.1:'+port+'\\n');",
      "process.stdout.write('server password w13-fixture-password\\n');",
      "process.on('SIGTERM',()=>{fs.writeFileSync(marker,'SIGTERM');",
      "const timer=setInterval(()=>{if(fs.existsSync(release)){clearInterval(timer);process.exit(0);}},10);});",
      "setInterval(()=>{},1000);"
    ].join('');
    const child = spawn(process.execPath, ['-e', fixture], {
      cwd: options.cwd,
      env: { ...options.env, W13_FIXTURE_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.count += 1;
    this.realChildren.push(child);
    if (child.pid !== undefined) this.pidByPort.set(port, child.pid);
    ownedChildren.push(child);
    return child as unknown as RuntimeChildProcess;
  }
}

/** Two controlled handles: first exits on SIGTERM, second never observes exit. */
class MixedFakeSpawner implements RuntimeProcessSpawner {
  count = 0;
  readonly children: FakeChild[] = [];
  readonly pidByPort = new Map<number, number>();
  readonly portToRuntimeId = new Map<number, string>();
  readonly portBase = 45900;

  nextPort(): number {
    return this.portBase + this.count;
  }

  spawn(
    _command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string>; readonly cwd: string }
  ): RuntimeChildProcess {
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : this.portBase;
    const runtimeMatch = (options.env.XDG_CONFIG_HOME ?? '').match(
      /\/runtime\/([0-9a-f-]{36})\//i
    );
    if (runtimeMatch?.[1] !== undefined) this.portToRuntimeId.set(port, runtimeMatch[1]);
    this.count += 1;
    const child = new FakeChild({
      pid: 4600 + this.count,
      ignoreKill: this.count === 2
    });
    this.children.push(child);
    this.pidByPort.set(port, child.pid!);
    child.banner(port);
    return child;
  }
}

describe('W13-B owned App.close', () => {
  it('closes through a real Runtime process manager and waits for the owned child exit', async () => {
    const root = trackedDirectory('workbench-w13b-positive-');
    const dataDir = path.join(root, 'data');
    const runtimeRoot = path.join(root, 'runtime');
    const project = workspace(root, 'project');
    mkdirSync(dataDir, { recursive: true });
    const marker = path.join(root, 'term.marker');
    const release = path.join(root, 'term.release');
    const runtimeDb = runtimeDatabase(path.join(root, 'runtime.sqlite3'));
    const spawner = new RealNodeSpawner(marker, release);
    const fakeNative = createExecutionNativeServer(
      runtimeRoot,
      spawner as unknown as FakeSpawner,
      {}
    );
    const fetchImpl = infoFetch(
      fakeNative.fetchImpl,
      (port) => spawner.pidByPort.get(port)
    );
    const runtime = makeRuntime(runtimeDb, runtimeRoot, spawner, fetchImpl, {
      terminationGraceMs: 4_000,
      terminationTimeoutMs: 2_000
    });
    let app: Awaited<ReturnType<typeof createWorkbenchApp>> | undefined;
    let sentinel: ChildProcess | undefined;
    try {
      const installation = await runtime.installations.register({
        executablePath: '/tmp/opencode-w13b-owned-close'
      });
      const scopeId = SCOPE_ID;
      await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId,
        workspaceDirectory: project,
        settings: settings(scopeId)
      });
      const child = spawner.realChildren[0]!;
      const order: string[] = [];
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) =>
          child.once('exit', (code, signal) => {
            order.push('exit');
            resolve({ code, signal });
          })
      );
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
      await waitForFile(marker);
      expect(order).toEqual([]);
      expect(settled).toBe(false);
      expect(app.database.db.open).toBe(true);
      expect(() => acquireServiceLock(dataDir)).toThrow(ServiceLockError);

      writeFileSync(release, 'release\n');
      const exit = await exitPromise;
      await first;
      expect(order).toEqual(['exit', 'close']);
      expect(settled).toBe(true);
      expect(exit.code).toBe(0);
      expect(app.database.db.open).toBe(false);
      expect(sentinel.exitCode).toBeNull();
      expect(sentinel.signalCode).toBeNull();
      expect(
        runtimeDb.prepare('SELECT state FROM runtime_processes ORDER BY created_at').all()
      ).toEqual([{ state: 'closed' }]);
      const reopenedLock = acquireServiceLock(dataDir);
      reopenedLock.release();
      const reopened = await createWorkbenchApp({ dataDir });
      await reopened.close();
      expect(
        runtimeDb.prepare('SELECT COUNT(*) AS count FROM runtime_preparations').get()
      ).toMatchObject({ count: 1 });
    } finally {
      await app?.close().catch(() => undefined);
      sentinel?.kill('SIGKILL');
      await runtime.close().catch(() => undefined);
      runtimeDb.close();
    }
  }, 15_000);

  it('reports release_unknown and still releases App DB/lock when one owned child never exits', async () => {
    const root = trackedDirectory('workbench-w13b-negative-');
    const dataDir = path.join(root, 'data');
    const runtimeRoot = path.join(root, 'runtime');
    mkdirSync(dataDir, { recursive: true });
    const runtimeDb = runtimeDatabase(path.join(root, 'runtime.sqlite3'));
    const spawner = new MixedFakeSpawner();
    const fakeNativeA = createExecutionNativeServer(
      runtimeRoot,
      spawner as unknown as FakeSpawner,
      {}
    );
    let fakeNativeB: ReturnType<typeof createExecutionNativeServer> | undefined;
    const fetchImpl = infoFetch(
      async (input, init = {}) => {
        const url = new URL(String(input));
        const directory = url.searchParams.get('location[directory]') ?? '';
        if (directory.includes('project-b') && fakeNativeB !== undefined) {
          return fakeNativeB.fetchImpl(input, init);
        }
        return fakeNativeA.fetchImpl(input, init);
      },
      (port) => spawner.pidByPort.get(port)
    );
    const runtime = makeRuntime(runtimeDb, runtimeRoot, spawner, fetchImpl, {
      terminationGraceMs: 100,
      terminationTimeoutMs: 100
    });
    let app: Awaited<ReturnType<typeof createWorkbenchApp>> | undefined;
    try {
      const installation = await runtime.installations.register({
        executablePath: '/tmp/opencode-w13b-owned-close-negative'
      });
      const firstScope = '11111111-1111-4111-8111-111111111111';
      const secondScope = '22222222-2222-4222-8222-222222222222';
      const secondScopeRoot = path.join(
        runtimeRoot,
        'runtime',
        installation.runtimeId,
        'scopes',
        secondScope
      );
      mkdirSync(secondScopeRoot, { recursive: true });
      fakeNativeB = createExecutionNativeServer(
        secondScopeRoot,
        spawner as unknown as FakeSpawner,
        {}
      );
      await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: firstScope,
        workspaceDirectory: workspace(root, 'project-a'),
        settings: settings(firstScope)
      });
      await runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: secondScope,
        workspaceDirectory: workspace(root, 'project-b'),
        settings: settings(secondScope)
      });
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
      expect(
        runtimeDb
          .prepare('SELECT state FROM runtime_processes ORDER BY created_at')
          .all()
      ).toEqual([{ state: 'closed' }, { state: 'release_unknown' }]);
      expect(spawner.children[0]?.exited).toBe(true);
      expect(spawner.children[0]?.killSignals).toEqual(['SIGTERM']);
      expect(spawner.children[1]?.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
      spawner.children[1]?.exit(0, 'SIGKILL');
    } finally {
      await app?.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      runtimeDb.close();
    }
  }, 15_000);
});
