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
    const oldTarget = makeTarget();
    const newTarget = makeTarget();
    const stateDirectory = path.join(stateDir, 'mcp');
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(path.join(stateDirectory, 'old.json'), `${JSON.stringify({
      name: 'old', ownerPid: lease.process.pid, ownerIdentity: null,
      targetPid: oldTarget.pid!, targetIdentity: identity(oldTarget.pid!),
      wrapperPid: null, wrapperIdentity: null
    })}\n`);
    writeFileSync(path.join(stateDirectory, 'new.json'), `${JSON.stringify({
      name: 'new', ownerPid: lease.process.pid + 1, ownerIdentity: null,
      targetPid: newTarget.pid!, targetIdentity: identity(newTarget.pid!),
      wrapperPid: null, wrapperIdentity: null
    })}\n`);
    await manager.closeProcess(lease.process.processId);
    expect(alive(oldTarget.pid!)).toBe(false);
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

describe('owned MCP descendant cleanup', () => {
  it('kills an owned ignore-TERM target after Native closes', async () => {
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
    await manager.closeProcess(lease.process.processId);
    expect(alive(targetPid)).toBe(false);
    await manager.dispose();
    db.close();
  }, 10_000);
});
