import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeProcessSync } from '../src/process-observer.js';
import {
  OpenCodeProcessManager,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase
} from '../src/index.js';
import {
  FakeSpawner,
  createFakeNativeServer,
  temporaryDirectory
} from './native-fixtures.js';

const fsFault = vi.hoisted(() => {
  const actual = (process as unknown as {
    getBuiltinModule(id: 'node:fs'): typeof import('node:fs');
  }).getBuiltinModule('node:fs');
  return {
    realReadFileSync: actual.readFileSync,
    targetPid: 0,
    mode: 'none' as 'none' | 'read-error' | 'incomplete-stat',
    active: false,
    afterTerm: false,
    signalZeroEperm: false,
    signals: [] as { pid: number; signal: NodeJS.Signals }[]
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: unknown[]) => {
      const [file] = args;
      if (
        fsFault.active &&
        fsFault.mode !== 'none' &&
        typeof file === 'string' &&
        file === `/proc/${fsFault.targetPid}/stat`
      ) {
        if (fsFault.mode === 'read-error') {
          const error = new Error('injected /proc stat read failure') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        }
        return '1 (injected) R 1 2 3\n';
      }
      return (actual.readFileSync as (...inner: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync
  };
});


const observerFault = vi.hoisted(() => ({
  mode: 'none' as 'none' | 'unknown',
  targetPid: 0,
  afterTerm: false
}));

const osProbe = vi.hoisted(() => ({ kill: process.kill.bind(process) }));

vi.mock('../src/process-observer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process-observer.js')>();
  const unknown = (pid: number) =>
    observerFault.mode === 'unknown' && pid === observerFault.targetPid
      ? { status: 'unknown' as const, error: 'injected_observer_unknown' }
      : undefined;
  return {
    ...actual,
    observeProcessSync: (pid: number) => unknown(pid) ?? actual.observeProcessSync(pid),
    observeProcess: async (pid: number, expectedStart?: string) =>
      unknown(pid) ?? actual.observeProcess(pid, expectedStart)
  };
});

function installKillFault(): void {
  const realKill = process.kill;
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: number | NodeJS.Signals) => {
    if (typeof signal !== 'number' || signal !== 0) {
      fsFault.signals.push({ pid, signal: (signal ?? 'SIGTERM') as NodeJS.Signals });
    }
    if (fsFault.active && fsFault.signalZeroEperm && pid === fsFault.targetPid && signal === 0) {
      const error = new Error('injected signal 0 EPERM') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      throw error;
    }
    const result = signal === undefined ? realKill(pid) : realKill(pid, signal as NodeJS.Signals);
    if (fsFault.afterTerm && pid === fsFault.targetPid && signal === 'SIGTERM') {
      fsFault.active = true;
    }
    if (observerFault.afterTerm && pid === observerFault.targetPid && signal === 'SIGTERM') {
      observerFault.mode = 'unknown';
    }
    return result;
  }) as typeof process.kill);
}

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fsFault.targetPid = 0;
  fsFault.mode = 'none';
  fsFault.active = false;
  fsFault.afterTerm = false;
  fsFault.signalZeroEperm = false;
  fsFault.signals.length = 0;
  observerFault.mode = 'none';
  observerFault.targetPid = 0;
  observerFault.afterTerm = false;
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ignoreTermTarget = [
  "process.on('SIGTERM', () => undefined);",
  "console.log('ready');",
  'setInterval(() => undefined, 1000);'
].join(' ');

async function spawnIgnoreTerm(): Promise<ReturnType<typeof spawn>> {
  const child = spawn(process.execPath, ['-e', ignoreTermTarget], {
    stdio: ['ignore', 'pipe', 'ignore']
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
    child.once('exit', () => reject(new Error('target exited before ready')));
  });
  return child;
}

function identity(pid: number) {
  if (process.platform === 'darwin') {
    const observed = observeProcessSync(pid);
    if (observed.status !== 'alive') {
      throw new Error(`Darwin observer did not identify owned child ${pid}: ${observed.status}`);
    }
    return {
      startTicks: observed.identity.start,
      cmdlineHash: observed.identity.fingerprint
    };
  }
  const stat = fsFault.realReadFileSync(`/proc/${pid}/stat`, 'utf8');
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  return {
    startTicks: fields[19],
    cmdlineHash: createHash('sha256')
      .update(fsFault.realReadFileSync(`/proc/${pid}/cmdline`))
      .digest('hex')
  };
}
function alive(pid: number): boolean {
  if (process.platform === 'darwin') {
    try {
      osProbe.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false;
      throw error;
    }
  }
  try {
    const stat = fsFault.realReadFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    const state = stat.slice(end + 2).trim().split(/\s+/)[0];
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

  it('does not consume a successor Native generation record for the same snapshot', async () => {
    const root = temporaryDirectory('workbench-w08-a2-generation-');
    dirs.push(root);
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeId = randomUUID();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-generation-test',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      fetchImpl: server.fetchImpl,
      terminationGraceMs: 50,
      terminationTimeoutMs: 1000,
      findFreePort: async () => spawner.nextPort(),
      idFactory: () => randomUUID()
    });
    const scopeId = '11111111-1111-4111-8111-111111111111';
    const base = path.join(root, 'runtime', runtimeId, 'scope');
    const configDir = path.join(base, 'config');
    const dataDir = path.join(base, 'data');
    const stateDir = path.join(base, 'state');
    const cacheDir = path.join(base, 'cache');
    for (const dir of [configDir, dataDir, stateDir, cacheDir]) mkdirSync(dir, { recursive: true });
    const lease = await manager.acquire({ scopeId, snapshotHash: 'snapshot', configDir, dataDir, stateDir, cacheDir });
    const makeTarget = () => {
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);"], { stdio: 'ignore' });
      children.push(child);
      return child;
    };
    const newTarget = makeTarget();
    const stateDirectory = path.join(stateDir, 'mcp');
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(path.join(stateDirectory, 'new.json'), `${JSON.stringify({
      name: 'new', ownerPid: lease.process.pid + 1, ownerIdentity: null,
      targetPid: newTarget.pid!, targetIdentity: identity(newTarget.pid!),
      wrapperPid: null, wrapperIdentity: null
    })}\n`);
    await manager.closeProcess(lease.process.processId);
    expect(alive(newTarget.pid!)).toBe(true);
    newTarget.kill('SIGKILL');
    await manager.dispose();
    db.close();
  }, 10_000);

  it('fails cleanup instead of killing a PID whose identity is missing', async () => {
    const root = temporaryDirectory('workbench-w08-a2-identity-');
    dirs.push(root);
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeId = randomUUID();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-identity-test',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const manager = new OpenCodeProcessManager({
      store, runtimeId, dataRoot: root, spawner, fetchImpl: server.fetchImpl,
      terminationGraceMs: 50, terminationTimeoutMs: 1000,
      findFreePort: async () => spawner.nextPort(), idFactory: () => randomUUID()
    });
    const scopeId = '11111111-1111-4111-8111-111111111111';
    const base = path.join(root, 'runtime', runtimeId, 'scope');
    const configDir = path.join(base, 'config');
    const dataDir = path.join(base, 'data');
    const stateDir = path.join(base, 'state');
    const cacheDir = path.join(base, 'cache');
    for (const dir of [configDir, dataDir, stateDir, cacheDir]) mkdirSync(dir, { recursive: true });
    const lease = await manager.acquire({ scopeId, snapshotHash: 'snapshot', configDir, dataDir, stateDir, cacheDir });
    const target = spawn(process.execPath, ['-e', "setInterval(() => undefined, 1000);"], { stdio: 'ignore' });
    children.push(target);
    const stateDirectory = path.join(stateDir, 'mcp');
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(path.join(stateDirectory, 'unknown.json'), `${JSON.stringify({
      name: 'unknown', ownerPid: lease.process.pid, ownerIdentity: null,
      targetPid: target.pid!, targetIdentity: null, wrapperPid: null, wrapperIdentity: null
    })}\n`);
    await expect(manager.closeProcess(lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });
    expect(alive(target.pid!)).toBe(true);
    target.kill('SIGKILL');
    await manager.dispose().catch(() => undefined);
    db.close();
  }, 10_000);

async function realOwnerHarness() {
  const root = temporaryDirectory('workbench-w08-a2-real-owner-');
  dirs.push(root);
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeId = randomUUID();
  const store = new RuntimeStore(db as unknown as RuntimeDatabase);
  store.createInstallation({
    runtimeId,
    kind: 'opencode',
    executablePath: '/tmp/opencode-real-owner-test',
    version: 'v2.2.7',
    capabilities: {},
    registeredAt: new Date().toISOString()
  });
  let nativeChild: ReturnType<typeof spawn> | undefined;
  const spawner = {
    spawn(_command: string, args: readonly string[], options: { env: Record<string, string>; cwd: string }) {
      const portIndex = args.indexOf('--port');
      const port = Number(args[portIndex + 1]);
      const script = [
        `console.log('server listening on http://127.0.0.1:${port}');`,
        "console.log('server password real-owner-password');",
        'setInterval(() => undefined, 1000);'
      ].join('\n');
      nativeChild = spawn(process.execPath, ['-e', script], {
        env: options.env,
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      children.push(nativeChild);
      return nativeChild;
    }
  };
  const manager = new OpenCodeProcessManager({
    store,
    runtimeId,
    dataRoot: root,
    spawner,
    fetchImpl: async () =>
      Response.json({ version: '2.2.7', pid: nativeChild?.pid }),
    findFreePort: async () => 45679,
    terminationGraceMs: 50,
    terminationTimeoutMs: 1000,
    idFactory: () => randomUUID()
  });
  const scopeId = '11111111-1111-4111-8111-111111111111';
  const base = path.join(root, 'runtime', runtimeId, 'scope');
  const configDir = path.join(base, 'config');
  const dataDir = path.join(base, 'data');
  const stateDir = path.join(base, 'state');
  const cacheDir = path.join(base, 'cache');
  for (const dir of [configDir, dataDir, stateDir, cacheDir]) mkdirSync(dir, { recursive: true });
  const lease = await manager.acquire({
    scopeId,
    snapshotHash: 'snapshot',
    configDir,
    dataDir,
    stateDir,
    cacheDir
  });
  const ownerPid = lease.process.pid;
  const ownerIdentity = identity(ownerPid);
  const stateDirectory = path.join(stateDir, 'mcp');
  mkdirSync(stateDirectory, { recursive: true });
  return { root, db, store, manager, lease, ownerPid, ownerIdentity, stateDirectory };
}

function writeTargetState(
  harness: Awaited<ReturnType<typeof realOwnerHarness>>,
  name: string,
  targetPid: number
): void {
  writeFileSync(path.join(harness.stateDirectory, `${name}.json`), `${JSON.stringify({
    schema: 'workbench.runtime-mcp-launch-state-v1',
    name,
    ownerPid: harness.ownerPid,
    ownerIdentity: harness.ownerIdentity,
    targetPid,
    targetIdentity: identity(targetPid),
    wrapperPid: null,
    wrapperIdentity: null
  })}\n`);
}

describe('owned MCP descendant cleanup', () => {
  it('fails cleanup when owner identity is missing instead of controlling a descendant', async () => {
    const root = temporaryDirectory('workbench-w08-a2-desc-');
    dirs.push(root);
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeId = randomUUID();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-desc-test',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      fetchImpl: server.fetchImpl,
      terminationGraceMs: 50,
      terminationTimeoutMs: 1000,
      findFreePort: async () => spawner.nextPort(),
      idFactory: () => randomUUID()
    });
    const scopeId = '11111111-1111-4111-8111-111111111111';
    const base = path.join(root, 'runtime', runtimeId, 'scope');
    const configDir = path.join(base, 'config');
    const dataDir = path.join(base, 'data');
    const stateDir = path.join(base, 'state');
    const cacheDir = path.join(base, 'cache');
    for (const dir of [configDir, dataDir, stateDir, cacheDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const lease = await manager.acquire({
      scopeId,
      snapshotHash: 'snapshot',
      configDir,
      dataDir,
      stateDir,
      cacheDir
    });
    const target = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);"],
      { stdio: 'ignore' }
    );
    children.push(target);
    expect(target.pid).toBeDefined();
    const targetPid = target.pid!;
    const stateDirectory = path.join(stateDir, 'mcp');
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(
      path.join(stateDirectory, 'owned-mcp-test.json'),
      `${JSON.stringify({
        schema: 'workbench.runtime-mcp-launch-state-v1',
        name: 'owned-mcp-test',
        ownerPid: lease.process.pid,
        ownerIdentity: null,
        targetPid,
        targetIdentity: identity(targetPid),
        wrapperPid: null,
        wrapperIdentity: null
      })}\n`
    );
    await expect(manager.closeProcess(lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });
    expect(alive(targetPid)).toBe(true);
    target.kill('SIGKILL');
    await manager.dispose().catch(() => undefined);
    db.close();
  }, 10_000);
  it('requires the full owner cmdline identity for same owner start generation', async () => {
    const harness = await realOwnerHarness();
    const target = await spawnIgnoreTerm();
    writeFileSync(path.join(harness.stateDirectory, 'owner-hash.json'), `${JSON.stringify({
      name: 'owner-hash', ownerPid: harness.ownerPid,
      ownerIdentity: { startTicks: harness.ownerIdentity.startTicks, cmdlineHash: '0'.repeat(64) },
      targetPid: target.pid!, targetIdentity: identity(target.pid!),
      wrapperPid: null, wrapperIdentity: null
    })}\n`);
    installKillFault();
    await expect(harness.manager.closeProcess(harness.lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });
    expect(fsFault.signals.filter((entry) => entry.pid === target.pid)).toEqual([]);
    expect(alive(target.pid!)).toBe(true);
    target.kill('SIGKILL');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

  it('rejects a target cmdline identity change before sending a signal', async () => {
    const harness = await realOwnerHarness();
    const target = await spawnIgnoreTerm();
    const actual = identity(target.pid!);
    writeFileSync(path.join(harness.stateDirectory, 'target-hash.json'), `${JSON.stringify({
      name: 'target-hash', ownerPid: harness.ownerPid, ownerIdentity: harness.ownerIdentity,
      targetPid: target.pid!,
      targetIdentity: { startTicks: actual.startTicks, cmdlineHash: '0'.repeat(64) },
      wrapperPid: null, wrapperIdentity: null
    })}\n`);
    await expect(harness.manager.closeProcess(harness.lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });
    expect(alive(target.pid!)).toBe(true);
    target.kill('SIGKILL');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

  it('keeps zero target signals when the first observation reads no stat and signal 0 is EPERM', async () => {
    const harness = await realOwnerHarness();
    const target = await spawnIgnoreTerm();
    const targetPid = target.pid!;
    writeTargetState(harness, 'target-initial-eperm', targetPid);
    if (process.platform === 'darwin') {
      observerFault.targetPid = targetPid;
      observerFault.mode = 'unknown';
    } else {
      fsFault.targetPid = targetPid;
      fsFault.mode = 'read-error';
      fsFault.signalZeroEperm = true;
      fsFault.active = true;
    }
    installKillFault();

    await expect(harness.manager.closeProcess(harness.lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });

    expect(fsFault.signals.filter((entry) => entry.pid === targetPid)).toEqual([]);
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).toBe('release_unknown');
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).not.toBe('closed');
    if (process.platform === 'darwin') observerFault.mode = 'none';
    expect(alive(targetPid)).toBe(true);

    target.kill('SIGKILL');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

  it('sends exactly one TERM and no KILL when observation fails with EPERM after TERM', async () => {
    const harness = await realOwnerHarness();
    const target = await spawnIgnoreTerm();
    const targetPid = target.pid!;
    writeTargetState(harness, 'target-term-eperm', targetPid);
    if (process.platform === 'darwin') {
      observerFault.targetPid = targetPid;
      observerFault.afterTerm = true;
    } else {
      fsFault.targetPid = targetPid;
      fsFault.mode = 'read-error';
      fsFault.signalZeroEperm = true;
      fsFault.afterTerm = true;
    }
    installKillFault();

    await expect(harness.manager.closeProcess(harness.lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });

    expect(fsFault.signals.filter((entry) => entry.pid === targetPid)).toEqual([
      { pid: targetPid, signal: 'SIGTERM' }
    ]);
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).toBe('release_unknown');
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).not.toBe('closed');
    if (process.platform === 'darwin') observerFault.mode = 'none';
    else fsFault.active = false;
    expect(alive(targetPid)).toBe(true);

    target.kill('SIGKILL');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

  it('treats an incomplete target stat after TERM as unknown without upgrading', async () => {
    const harness = await realOwnerHarness();
    const target = await spawnIgnoreTerm();
    const targetPid = target.pid!;
    writeTargetState(harness, 'target-incomplete-stat', targetPid);
    if (process.platform === 'darwin') {
      observerFault.targetPid = targetPid;
      observerFault.afterTerm = true;
    } else {
      fsFault.targetPid = targetPid;
      fsFault.mode = 'read-error';
      fsFault.signalZeroEperm = true;
      fsFault.afterTerm = true;
    }
    installKillFault();

    await expect(harness.manager.closeProcess(harness.lease.process.processId)).rejects.toMatchObject({
      reasonCode: 'resource_release_unknown'
    });

    expect(fsFault.signals.filter((entry) => entry.pid === targetPid)).toEqual([
      { pid: targetPid, signal: 'SIGTERM' }
    ]);
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).toBe('release_unknown');
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).not.toBe('closed');
    if (process.platform === 'darwin') observerFault.mode = 'none';
    else fsFault.active = false;
    expect(alive(targetPid)).toBe(true);

    target.kill('SIGKILL');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

  it('closes when an owned launcher wrapper has already exited without identity', async () => {
    const harness = await realOwnerHarness();
    const wrapper = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise<void>((resolve) => wrapper.once('exit', () => resolve()));
    const wrapperPid = wrapper.pid!;
    const deadline = Date.now() + 1000;
    while (alive(wrapperPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alive(wrapperPid)).toBe(false);
    writeFileSync(path.join(harness.stateDirectory, 'exited-wrapper.json'), `${JSON.stringify({
      schema: 'workbench.runtime-mcp-launch-state-v1',
      name: 'exited-wrapper',
      ownerPid: harness.ownerPid,
      ownerIdentity: harness.ownerIdentity,
      targetPid: null,
      targetIdentity: null,
      wrapperPid,
      wrapperIdentity: null
    })}\n`);
    installKillFault();

    await expect(harness.manager.closeProcess(harness.lease.process.processId)).resolves.toBeDefined();

    expect(fsFault.signals.filter((entry) => entry.pid === wrapperPid)).toEqual([]);
    expect(harness.store.getProcess(harness.lease.process.processId)?.state).toBe('closed');
    await harness.manager.dispose().catch(() => undefined);
    harness.db.close();
  }, 10_000);

});
