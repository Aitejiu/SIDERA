import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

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

const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function identity(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  return {
    startTicks: fields[19],
    cmdlineHash: createHash('sha256').update(readFileSync(`/proc/${pid}/cmdline`)).digest('hex')
  };
}
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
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
  return { root, db, manager, lease, ownerPid, ownerIdentity, stateDirectory };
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
    const target = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);"], { stdio: 'ignore' });
    children.push(target);
    writeFileSync(path.join(harness.stateDirectory, 'owner-hash.json'), `${JSON.stringify({
      name: 'owner-hash', ownerPid: harness.ownerPid,
      ownerIdentity: { startTicks: harness.ownerIdentity.startTicks, cmdlineHash: '0'.repeat(64) },
      targetPid: target.pid!, targetIdentity: identity(target.pid!),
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

  it('rejects a target cmdline identity change before sending a signal', async () => {
    const harness = await realOwnerHarness();
    const target = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);"], { stdio: 'ignore' });
    children.push(target);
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


});
