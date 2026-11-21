import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OpenCodeProcessManager,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeProcessSpawner
} from '../src/index.js';
import {
  CREDENTIAL_ID,
  FakeChild,
  FakeSpawner,
  PASSWORD,
  SCOPE_ID,
  SECRET,
  createFakeNativeServer,
  temporaryDirectory,
  workspace
} from './native-fixtures.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function trackedTemporaryDirectory(): string {
  const directory = temporaryDirectory('workbench-w04a-r01-process-');
  temporaryDirectories.push(directory);
  return directory;
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function settings() {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    instructions: ['process lifecycle test'],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID]
  };
}

function managerHarness(options: {
  readonly spawner: RuntimeProcessSpawner;
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly terminationGraceMs?: number;
  readonly terminationTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly findFreePort?: () => Promise<number>;
}) {
  const root = trackedTemporaryDirectory();
  const db = database();
  const runtimeId = randomUUID();
  const store = new RuntimeStore(db as unknown as RuntimeDatabase);
  store.createInstallation({
    runtimeId,
    kind: 'opencode',
    executablePath: '/tmp/opencode-process-test',
    version: 'v2.2.7',
    capabilities: {},
    registeredAt: new Date().toISOString()
  });
  const manager = new OpenCodeProcessManager({
    store,
    runtimeId,
    dataRoot: root,
    spawner: options.spawner,
    fetchImpl: options.fetchImpl,
    ...(options.terminationGraceMs === undefined
      ? {}
      : { terminationGraceMs: options.terminationGraceMs }),
    ...(options.terminationTimeoutMs === undefined
      ? {}
      : { terminationTimeoutMs: options.terminationTimeoutMs }),
    ...(options.startupTimeoutMs === undefined
      ? {}
      : { startupTimeoutMs: options.startupTimeoutMs }),
    ...(options.findFreePort === undefined
      ? {}
      : { findFreePort: options.findFreePort }),
    idFactory: () => randomUUID()
  });
  const acquireInput = (name = 'scope') => {
    const base = path.join(root, name);
    const configDir = path.join(base, 'config');
    const dataDir = path.join(base, 'data');
    const stateDir = path.join(base, 'state');
    const cacheDir = path.join(base, 'cache');
    for (const dir of [configDir, dataDir, stateDir, cacheDir]) {
      mkdirSync(dir, { recursive: true });
    }
    return {
      scopeId: SCOPE_ID,
      snapshotHash: name,
      configDir,
      dataDir,
      stateDir,
      cacheDir,
      secretEnv: { WORKBENCH_OPENCODE_MODEL_KEY: SECRET }
    };
  };
  return { root, db, store, runtimeId, manager, acquireInput };
}

async function preparedModule(options: {
  readonly spawner: FakeSpawner;
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly root: string;
}) {
  const db = database();
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: options.root,
    probeVersion: async () => 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 1, value: SECRET };
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    processSpawner: options.spawner,
    findFreePort: async () => options.spawner.nextPort(),
    fetchImpl: options.fetchImpl,
    metadataPollIntervalMs: 10,
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
  const installation = await runtime.installations.register({
    executablePath: '/tmp/opencode-process-test'
  });
  return { runtime, installation, db };
}

class ScriptedSpawner implements RuntimeProcessSpawner {
  count = 0;
  readonly children: FakeChild[] = [];
  readonly portBase: number;
  readonly script: (child: FakeChild, port: number, index: number) => void;

  constructor(
    script: (child: FakeChild, port: number, index: number) => void,
    portBase = 46600
  ) {
    this.script = script;
    this.portBase = portBase;
  }

  nextPort(): number {
    return this.portBase + this.count;
  }

  spawn(
    _command: string,
    args: readonly string[],
    _options: { readonly env: Record<string, string> }
  ): RuntimeChildProcess {
    const index = this.count++;
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : this.portBase;
    const child = new FakeChild({ pid: 4400 + index });
    this.children.push(child);
    this.script(child, port, index);
    return child;
  }
}

describe('W04A owned process lifecycle', () => {
  it('reports a spawn error instead of crashing the host', async () => {
    const spawner = new ScriptedSpawner((child) => child.emitError('binary disappeared'));
    const originalSpawn = spawner.spawn.bind(spawner);
    spawner.spawn = (command, args, options) => {
      const child = originalSpawn(command, args, options) as FakeChild;
      child.pid = undefined;
      return child;
    };
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 1 })
    });
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'spawn_failed'
    });
    expect(run.db.prepare('SELECT * FROM runtime_processes').all()).toEqual([]);
    run.db.close();
  });

  it('rejects an OpenCode version replaced after composition before any spawn', async () => {
    const spawner = new FakeSpawner();
    const run = managerHarness({ spawner, fetchImpl: async () => new Response('{}') });
    run.store.updateInstallationVersion(run.runtimeId, 'v1.19.5', {
      execution: {
        status: 'unsupported',
        reasonCode: 'opencode_version_unsupported',
        constraints: {}
      }
    });
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'opencode_version_unsupported'
    });
    expect(spawner.count).toBe(0);
  });

  it('rejects a version replaced during port discovery before the spawn boundary', async () => {
    const spawner = new FakeSpawner();
    let releasePort: (value: number) => void = () => undefined;
    let portRequested = false;
    const run = managerHarness({
      spawner,
      fetchImpl: async () => new Response('{}'),
      findFreePort: () =>
        new Promise<number>((resolve) => {
          portRequested = true;
          releasePort = resolve;
        })
    });
    const acquiring = run.manager.acquire(run.acquireInput());
    const deadline = Date.now() + 2000;
    while (!portRequested && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(portRequested).toBe(true);
    run.store.updateInstallationVersion(run.runtimeId, 'v1.19.5', {
      execution: {
        status: 'unsupported',
        reasonCode: 'opencode_version_unsupported',
        constraints: {}
      }
    });
    releasePort(45999);
    await expect(acquiring).rejects.toMatchObject({
      reasonCode: 'opencode_version_unsupported'
    });
    expect(spawner.count).toBe(0);
  });

  it('stops waiting immediately when the child exits before its banner', async () => {
    const spawner = new ScriptedSpawner((child) => {
      setImmediate(() => child.exit(12, null));
    });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4400 }),
      startupTimeoutMs: 5_000
    });
    const started = Date.now();
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'startup_exited'
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(spawner.children[0]?.exited).toBe(true);
    run.db.close();
  });

  it('removes a process that exits after ready and spawns a fresh one next time', async () => {
    const root = trackedTemporaryDirectory();
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const run = await preparedModule({ spawner, fetchImpl: server.fetchImpl, root });
    const first = await run.runtime.nativeSessions.prepare({
      runtimeId: run.installation.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(first.status).toBe('ready');
    spawner.children[0]?.exit(1, null);
    await new Promise((resolve) => setImmediate(resolve));
    const state = run.db
      .prepare('SELECT state FROM runtime_processes ORDER BY created_at LIMIT 1')
      .get() as { state: string };
    expect(state.state).toBe('failed');

    const second = await run.runtime.nativeSessions.prepare({
      runtimeId: run.installation.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(second.status).toBe('ready');
    expect(spawner.count).toBe(2);
    await run.runtime.close();
    run.db.close();
  });

  it('parses a banner split across chunks with CRLF and ANSI sequences', async () => {
    const root = trackedTemporaryDirectory();
    const spawner = new FakeSpawner({ chunkBanner: true });
    const server = createFakeNativeServer(root, spawner);
    const run = await preparedModule({ spawner, fetchImpl: server.fetchImpl, root });
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId: run.installation.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(preparation.status).toBe('ready');
    await run.runtime.close();
    run.db.close();
  });

  it('parses ANSI sequences split across byte chunks and authenticates with the exact password', async () => {
    const root = trackedTemporaryDirectory();
    const spawner = new FakeSpawner({ splitAnsiBytes: true });
    const server = createFakeNativeServer(root, spawner);
    const run = managerHarness({
      spawner,
      fetchImpl: async (input, init) => {
        const response = await server.fetchImpl(input, init);
        if (new URL(String(input)).pathname === '/api/info') {
          return Response.json({ version: '2.2.7', pid: 4301 });
        }
        return response;
      }
    });
    const lease = await run.manager.acquire(run.acquireInput());
    const expected = `Basic ${Buffer.from(`opencode:${PASSWORD}`, 'utf8').toString('base64')}`;
    expect(lease.process.password).toBe(PASSWORD);
    expect(server.authorizations.length).toBeGreaterThan(0);
    expect(new Set(server.authorizations)).toEqual(new Set([expected]));
    await run.manager.closeProcess(lease.process.processId);
    run.db.close();
  });

  it('rejects a port that does not match the requested port', async () => {
    const spawner = new ScriptedSpawner((child, port) => {
      child.banner(port + 1);
    });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4400 })
    });
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'startup_port_mismatch'
    });
    expect(spawner.children[0]?.killed).toBe(true);
    run.db.close();
  });

  it('rejects a pid or version that does not match the owned child', async () => {
    const spawner = new FakeSpawner();
    const wrongPid = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 9999 })
    });
    await expect(wrongPid.manager.acquire(wrongPid.acquireInput())).rejects.toMatchObject({
      reasonCode: 'startup_identity_mismatch'
    });
    wrongPid.db.close();

    const versionSpawner = new FakeSpawner({}, 46610);
    const wrongVersion = managerHarness({
      spawner: versionSpawner,
      fetchImpl: async () => Response.json({ version: '9.9.9', pid: 4301 })
    });
    await expect(wrongVersion.manager.acquire(wrongVersion.acquireInput())).rejects.toMatchObject({
      reasonCode: 'startup_version_mismatch'
    });
    versionSpawner.children[0]?.exit(0, null);
    wrongVersion.db.close();
  });

  it('shares one close promise and only marks closed after the exit fact', async () => {
    const spawner = new FakeSpawner();
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 })
    });
    const lease = await run.manager.acquire(run.acquireInput());
    const first = run.manager.closeProcess(lease.process.processId);
    const second = run.manager.closeProcess(lease.process.processId);
    expect(second).toBe(first);
    await first;
    const row = run.db
      .prepare('SELECT state FROM runtime_processes WHERE process_id = ?')
      .get(lease.process.processId) as { state: string };
    expect(row.state).toBe('closed');
    expect(spawner.children[0]?.killed).toBe(true);
    expect(spawner.children[0]?.exited).toBe(true);
    run.db.close();
  });

  it('does not report closed when no exit follows SIGKILL', async () => {
    const spawner = new FakeSpawner({ ignoreKill: true });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 }),
      terminationGraceMs: 10,
      terminationTimeoutMs: 10
    });
    const lease = await run.manager.acquire(run.acquireInput());
    await expect(run.manager.closeProcess(lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });
    const row = run.db
      .prepare('SELECT state FROM runtime_processes WHERE process_id = ?')
      .get(lease.process.processId) as { state: string };
    expect(row.state).toBe('release_unknown');
    expect(spawner.children[0]?.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    spawner.children[0]?.exit(0, 'SIGKILL');
    run.db.close();
  });

  it('does not publish a ready process when disposal starts during startup', async () => {
    const spawner = new FakeSpawner({ autoBanner: false });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 }),
      startupTimeoutMs: 5_000,
      terminationGraceMs: 10,
      terminationTimeoutMs: 10
    });
    const pending = run.manager.acquire(run.acquireInput());
    pending.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children).toHaveLength(1);
    const disposing = run.manager.dispose();
    expect(run.manager.dispose()).toBe(disposing);
    setImmediate(() => spawner.children[0]?.banner(45678));
    await expect(pending).rejects.toMatchObject({ reasonCode: 'manager_closing' });
    await disposing;
    expect(run.manager.isClosing()).toBe(true);
    expect(run.db.prepare('SELECT state FROM runtime_processes').all()).toEqual([]);
    expect(spawner.children[0]?.killed).toBe(true);
    expect(spawner.children[0]?.exited).toBe(true);
    run.db.close();
  });

  it('waits for an in-flight startup before disposal resolves', async () => {
    const spawner = new FakeSpawner({ autoBanner: false });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 }),
      startupTimeoutMs: 5_000
    });
    const pending = run.manager.acquire(run.acquireInput());
    pending.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children).toHaveLength(1);
    const disposing = run.manager.dispose();
    let settled = false;
    void disposing.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    spawner.children[0]?.exit(0, null);
    await expect(pending).rejects.toBeDefined();
    await disposing;
    expect(settled).toBe(true);
    run.db.close();
  });

  it('does not publish a process that exits while /api/info is pending', async () => {
    const spawner = new FakeSpawner();
    let resolveInfo: (response: Response) => void = () => undefined;
    const infoResponse = new Promise<Response>((resolve) => {
      resolveInfo = resolve;
    });
    const run = managerHarness({
      spawner,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/info') return infoResponse;
        return Response.json({ _tag: 'NotFound' }, { status: 404 });
      }
    });
    const acquiring = run.manager.acquire(run.acquireInput());
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children).toHaveLength(1);
    spawner.children[0]?.exit(3, null);
    resolveInfo(Response.json({ version: '2.2.7', pid: 4301 }));
    await expect(acquiring).rejects.toMatchObject({ reasonCode: 'startup_exited' });
    expect(run.db.prepare('SELECT state FROM runtime_processes').all()).toEqual([]);
    run.db.close();
  });

  it('terminates and reports a process whose state could not be stored', async () => {
    const spawner = new FakeSpawner();
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 })
    });
    (run.store as unknown as { addProcess: () => void }).addProcess = () => {
      throw new Error('disk full');
    };
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'process_state_store_failed'
    });
    expect(spawner.children[0]?.killed).toBe(true);
    expect(spawner.children[0]?.exited).toBe(true);
    expect(run.db.prepare('SELECT * FROM runtime_processes').all()).toEqual([]);
    run.db.close();
  });

  it('waits for an in-progress failed cleanup instead of starting a second round', async () => {
    const spawner = new FakeSpawner({ ignoreKill: true });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 }),
      terminationGraceMs: 10,
      terminationTimeoutMs: 10
    });
    const lease = await run.manager.acquire(run.acquireInput());
    const closing = run.manager.closeProcess(lease.process.processId);
    closing.catch(() => undefined);
    const disposing = run.manager.dispose();
    await expect(closing).rejects.toMatchObject({ reasonCode: 'resource_release_unknown' });
    await expect(disposing).rejects.toMatchObject({ reasonCode: 'resource_release_incomplete' });
    expect(spawner.children[0]?.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    spawner.children[0]?.exit(0, 'SIGKILL');
    run.db.close();
  });

  it('reports a startup child whose first termination did not confirm exit', async () => {
    const spawner = new FakeSpawner({ autoBanner: false, ignoreKill: true });
    const run = managerHarness({
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: 4301 }),
      startupTimeoutMs: 10,
      terminationGraceMs: 5,
      terminationTimeoutMs: 5
    });
    await expect(run.manager.acquire(run.acquireInput())).rejects.toMatchObject({
      reasonCode: 'startup_timeout_release_unknown'
    });
    await expect(run.manager.dispose()).rejects.toMatchObject({
      reasonCode: 'resource_release_incomplete'
    });
    expect(spawner.children[0]?.killSignals).toEqual([
      'SIGTERM',
      'SIGKILL',
      'SIGTERM',
      'SIGKILL'
    ]);
    spawner.children[0]?.exit(0, 'SIGKILL');
    run.db.close();
  });
});

class SecondIgnoresKillSpawner extends FakeSpawner {
  spawn(
    command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string> }
  ): RuntimeChildProcess {
    const child = super.spawn(command, args, options) as FakeChild;
    if (this.count === 2) {
      child.kill = (signal: NodeJS.Signals = 'SIGTERM') => {
        child.killSignals.push(signal);
        return true;
      };
    }
    return child;
  }
}

describe('W04A installation cleanup aggregation', () => {
  it('attempts every installation and reports a failed cleanup after trying the rest', async () => {
    const root = trackedTemporaryDirectory();
    const spawner = new SecondIgnoresKillSpawner();
    const server = createFakeNativeServer(root, spawner);
    const db = database();
    let next = 0;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: root,
      probeVersion: async () => 'v2.2.7',
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 1, value: SECRET };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: server.fetchImpl,
      terminationGraceMs: 10,
      terminationTimeoutMs: 10,
      idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
    });
    const first = await runtime.installations.register({ executablePath: '/tmp/opencode-a' });
    const second = await runtime.installations.register({ executablePath: '/tmp/opencode-b' });
    await runtime.nativeSessions.prepare({
      runtimeId: first.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace(root, 'a'),
      settings: settings()
    });
    await runtime.nativeSessions.prepare({
      runtimeId: second.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace(root, 'b'),
      settings: settings()
    });

    await expect(runtime.close()).rejects.toMatchObject({
      reasonCode: 'runtime_release_incomplete'
    });
    expect(spawner.children).toHaveLength(2);
    expect(spawner.children[0]?.killSignals).toContain('SIGTERM');
    expect(spawner.children[1]?.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    const states = db
      .prepare('SELECT state FROM runtime_processes ORDER BY created_at')
      .all() as { state: string }[];
    expect(states.map((row) => row.state).sort()).toEqual(['closed', 'release_unknown']);
    spawner.children[1]?.exit(0, 'SIGKILL');
    db.close();
  });
});
