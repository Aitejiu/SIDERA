import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeSpawner, SCOPE_ID, createFakeNativeServer } from './native-fixtures.js';

const cpSpies = vi.hoisted(() => ({
  spawnSync: null as any,
  execFile: null as any
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = vi.fn(actual.spawnSync);
  const execFile = vi.fn(actual.execFile);
  cpSpies.spawnSync = spawnSync;
  cpSpies.execFile = execFile;
  return { ...actual, spawnSync, execFile };
});

import {
  checkMacosObserver,
  classifyOwnedObservation,
  observeDarwinWithHelper,
  observeProcess,
  observeProcessSync,
  parseMacosObserverOutput
} from '../src/process-observer.js';

const children: ReturnType<typeof spawn>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* best effort */ }
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-process-observer-'));
  dirs.push(dir);
  return dir;
}
async function waitFor(predicate: () => boolean, milliseconds: number): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
function spawnSleep(): ReturnType<typeof spawn> {
  const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  children.push(child);
  if (child.pid === undefined) throw new Error('child did not receive a pid');
  return child;
}
function identity(value: ReturnType<typeof observeProcessSync>) {
  expect(value.status).toBe('alive');
  if (value.status !== 'alive') throw new Error('not alive');
  return value.identity;
}


type CancellationMode = 'dispose' | 'owner-exit' | 'unknown';

async function cancellationCase(mode: CancellationMode) {
  const root = temp();
  const db = new Database(':memory:');
  const runtimeId = '11111111-1111-4111-8111-111111111111';
  const ownerPort = 45997;
  let owner: ReturnType<typeof spawn> | undefined;
  let target: ReturnType<typeof spawn> | undefined;
  let ownerPid = 0;
  let targetPid = 0;
  const gate = { calls: 0, release: null as null | (() => void) };
  try {
    const migrations = (await import('../src/index.js')).runtimeMigrations;
    for (const migration of migrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const ownerScript = [
      `console.log('server listening on http://127.0.0.1:${ownerPort}');`,
      "console.log('server password w09-synthetic');",
      'setInterval(() => undefined, 1000);'
    ].join('\n');
    owner = spawn(process.execPath, ['-e', ownerScript], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    children.push(owner);
    if (owner.pid === undefined) throw new Error('owner did not receive a pid');
    ownerPid = owner.pid;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const ownerObservation = observeProcessSync(ownerPid);
    if (ownerObservation.status !== 'alive') throw new Error('owner identity unavailable');

    target = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
    children.push(target);
    if (target.pid === undefined) throw new Error('target did not receive a pid');
    targetPid = target.pid;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const targetObservation = observeProcessSync(targetPid);
    if (targetObservation.status !== 'alive') throw new Error('target identity unavailable');

    const managedStateDir = path.join(root, 'runtime', runtimeId, 'scope', 'state');
    mkdirSync(path.join(managedStateDir, 'mcp'), { recursive: true });
    writeFileSync(path.join(managedStateDir, 'mcp', 'owned.json'), `${JSON.stringify({
      schema: 'workbench.runtime-mcp-launch-state-v1',
      name: 'owned',
      ownerPid,
      ownerIdentity: {
        startTicks: ownerObservation.identity.start,
        cmdlineHash: ownerObservation.identity.fingerprint
      },
      wrapperPid: null,
      wrapperIdentity: null,
      targetPid,
      targetIdentity: mode === 'unknown' ? null : {
        startTicks: targetObservation.identity.start,
        cmdlineHash: targetObservation.identity.fingerprint
      }
    })}\n`);

    vi.resetModules();
    vi.doMock('../src/process-observer.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/process-observer.js')>();
      return {
        ...actual,
        observeProcess: vi.fn(async (pid: number, expectedStart?: string) => {
          gate.calls += 1;
          const observation = await actual.observeProcess(pid, expectedStart);
          if (gate.calls === 1) {
            await new Promise<void>((resolve) => {
              gate.release = resolve;
            });
          }
          return observation;
        })
      };
    });
    const [{ OpenCodeProcessManager }, { RuntimeStore }] = await Promise.all([
      import('../src/process.js'),
      import('../src/index.js')
    ]);
    const store = new RuntimeStore(db);
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-w09-completion',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const spawner = {
      spawn: () => owner!
    };
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      fetchImpl: async () => Response.json({ version: '2.2.7', pid: ownerPid }),
      terminationGraceMs: 100,
      terminationTimeoutMs: 1000,
      findFreePort: async () => ownerPort,
      idFactory: () => '22222222-2222-4222-8222-222222222222'
    });
    const base = path.join(root, 'runtime', runtimeId, 'scope');
    const dirs = ['config', 'data', 'state', 'cache'].map((name) => path.join(base, name));
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const acquire = manager.acquire({
      scopeId: SCOPE_ID,
      snapshotHash: 'w09-completion',
      configDir: dirs[0]!,
      dataDir: dirs[1]!,
      stateDir: dirs[2]!,
      cacheDir: dirs[3]!
    });
    await waitFor(() => gate.release !== null, 3000);
    if (mode === 'owner-exit') {
      owner.kill('SIGKILL');
      await new Promise((resolve) => owner!.once('exit', resolve));
    }
    let dispose = mode === 'owner-exit' ? undefined : manager.dispose();
    gate.release?.();
    const receipt = await acquire.then(
      () => ({ lease: true as const, reason: null }),
      (error) => ({ lease: false as const, reason: error?.reasonCode ?? null })
    );
    if (dispose === undefined) dispose = manager.dispose();
    let disposeRejected = false;
    let disposeReason: string | null = null;
    try {
      await dispose;
    } catch (error) {
      disposeRejected = true;
      disposeReason = (error as { reasonCode?: string })?.reasonCode ?? null;
    }
    const targetAfter = observeProcessSync(targetPid).status;
    const states = (db.prepare('SELECT state FROM runtime_processes').all() as { state: string }[])
      .map((row) => row.state);
    return { receipt, disposeRejected, disposeReason, targetAfter, states };
  } finally {
    for (const child of [owner, target]) {
      if (child !== undefined && child.exitCode === null && child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* best effort */ }
        try { child.kill('SIGKILL'); } catch { /* best effort */ }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.doUnmock('../src/process-observer.js');
    vi.resetModules();
    db.close();
  }
}

describe('platform process identity observer', () => {
  it('classifies complete, changed, exited and unknown observations without signaling', () => {
    const expected = { startTicks: '100.000001', cmdlineHash: 'a'.repeat(64) };
    expect(classifyOwnedObservation({ status: 'alive', identity: { start: expected.startTicks, fingerprint: expected.cmdlineHash } }, expected)).toBe('owned');
    expect(classifyOwnedObservation({ status: 'alive', identity: { start: expected.startTicks, fingerprint: 'b'.repeat(64) } }, expected)).toBe('unknown');
    expect(classifyOwnedObservation({ status: 'alive', identity: { start: '200.000002', fingerprint: expected.cmdlineHash } }, expected)).toBe('generation_changed');
    expect(classifyOwnedObservation({ status: 'exited' }, expected)).toBe('exited');
    expect(classifyOwnedObservation({ status: 'unknown', error: 'EPERM' }, expected)).toBe('unknown');
    expect(classifyOwnedObservation({ status: 'alive', identity: { start: expected.startTicks, fingerprint: expected.cmdlineHash } }, null)).toBe('unknown');
  });

  it('rejects malformed or incomplete helper output as unknown', () => {
    expect(parseMacosObserverOutput('not-json', 42)).toMatchObject({ status: 'unknown' });
    expect(parseMacosObserverOutput(JSON.stringify({ pid: 42, status: 'ok', startMicros: '1.2', argvHash: 'a'.repeat(64) }), 42)).toMatchObject({ status: 'unknown' });
    expect(parseMacosObserverOutput(JSON.stringify({ pid: 42, status: 'ok', startMicros: '1.000001', argvHash: 'a'.repeat(64) }), 43)).toMatchObject({ status: 'unknown' });
    expect(observeDarwinWithHelper('/definitely-missing-w09-observer', 42)).toMatchObject({ status: 'unknown' });
  });

  it.skipIf(process.platform !== 'darwin')('passes an empty environment to every observer helper invocation', async () => {
    process.env.W09_SYNTHETIC_MODEL_MARKER = 'model-marker';
    process.env.W09_SYNTHETIC_MCP_MARKER = 'mcp-marker';
    try {
      const status = checkMacosObserver();
      expect(status.available, status.error).toBe(true);
      const child = spawnSleep();
      expect(observeProcessSync(child.pid!).status).toBe('alive');
      expect((await observeProcess(child.pid!)).status).toBe('alive');
      const syncCalls = cpSpies.spawnSync.mock.calls
        .filter((call: any[]) => String(call[0]).includes('macos-process-observer'));
      const asyncCalls = cpSpies.execFile.mock.calls
        .filter((call: any[]) => String(call[0]).includes('macos-process-observer'));
      expect(syncCalls.length).toBeGreaterThan(0);
      expect(asyncCalls.length).toBeGreaterThan(0);
      for (const call of [...syncCalls, ...asyncCalls]) {
        expect(call[2]?.env).toEqual({});
      }
    } finally {
      delete process.env.W09_SYNTHETIC_MODEL_MARKER;
      delete process.env.W09_SYNTHETIC_MCP_MARKER;
    }
  });

  it.skipIf(process.platform !== 'darwin')('uses the built Darwin helper for stable identity and gone', async () => {
    const status = checkMacosObserver();
    expect(status.available, status.error).toBe(true);
    const child = spawnSleep();
    const first = identity(observeProcessSync(child.pid!));
    const second = identity(await observeProcess(child.pid!));
    expect(second).toEqual(first);

    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(observeProcessSync(child.pid!)).toEqual({ status: 'exited' });
  });

  it.skipIf(process.platform !== 'darwin')('detects same-PID argv change and different generations without owning either', async () => {
    const root = temp();
    const ready = path.join(root, 'ready');
    const child = spawn(
      '/bin/sh',
      ['-c', 'trap "exec /bin/sleep 30" USR1; : > "$1"; while :; do sleep 0.05; done', 'w09-observer', ready],
      { detached: true, stdio: 'ignore' }
    );
    children.push(child);
    if (child.pid === undefined) throw new Error('child did not receive a pid');
    await waitFor(() => existsSync(ready), 2000);
    const before = identity(observeProcessSync(child.pid));
    process.kill(child.pid, 'SIGUSR1');
    await waitFor(() => {
      const current = observeProcessSync(child.pid!);
      return current.status === 'alive' && current.identity.fingerprint !== before.fingerprint;
    }, 5000);
    const after = identity(observeProcessSync(child.pid));
    expect(after.start).toBe(before.start);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(classifyOwnedObservation({ status: 'alive', identity: after }, {
      startTicks: before.start,
      cmdlineHash: before.fingerprint
    })).toBe('unknown');

    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    const next = spawnSleep();
    const nextIdentity = identity(observeProcessSync(next.pid!));
    expect(nextIdentity.start).not.toBe(before.start);
    expect(classifyOwnedObservation({ status: 'alive', identity: nextIdentity }, {
      startTicks: before.start,
      cmdlineHash: before.fingerprint
    })).toBe('generation_changed');
  });

  it('cancels during identity observation without a ready lease and cleans the known descendant', async () => {
    const result = await cancellationCase('dispose');
    expect(result.receipt).toEqual({ lease: false, reason: 'manager_closing' });
    expect(result.disposeRejected).toBe(false);
    expect(result.targetAfter).toBe('exited');
    expect(result.states).not.toContain('ready');
    expect(result.states).toContain('closed');
  }, 15_000);

  it('treats owner exit during identity observation as startup exit and cleans the known descendant', async () => {
    const result = await cancellationCase('owner-exit');
    expect(result.receipt).toEqual({ lease: false, reason: 'startup_exited' });
    expect(result.disposeRejected).toBe(false);
    expect(result.targetAfter).toBe('exited');
    expect(result.states).not.toContain('ready');
    expect(result.states).toContain('closed');
  }, 15_000);

  it('keeps release_unknown and a live target when the descendant identity cannot be confirmed', async () => {
    const result = await cancellationCase('unknown');
    expect(result.receipt).toEqual({ lease: false, reason: 'resource_release_unknown' });
    expect(result.disposeRejected).toBe(true);
    expect(result.targetAfter).toBe('alive');
    expect(result.states).not.toContain('ready');
    expect(result.states).toContain('release_unknown');
  }, 15_000);

  it('keeps a different Linux start generation as evidence without reading cmdline', async () => {
    const state = { pid: 424242, stat: '', cmdlineReads: 0 };
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        readFileSync: ((file: unknown, options: unknown) => {
          if (typeof file === 'string' && file === `/proc/${state.pid}/stat`) return state.stat;
          if (typeof file === 'string' && file === `/proc/${state.pid}/cmdline`) {
            state.cmdlineReads += 1;
            const error = new Error('injected cmdline EACCES') as NodeJS.ErrnoException;
            error.code = 'EACCES';
            throw error;
          }
          return (actual.readFileSync as (path: unknown, options?: unknown) => unknown)(file, options);
        }) as typeof actual.readFileSync
      };
    });
    const { observeLinuxProcess } = await import('../src/process-observer.js');
    const oldStart = '1000';
    const newStart = '2000';
    state.stat = `424242 (synthetic) R ${Array(18).fill('0').join(' ')} ${newStart}\n`;
    const different = observeLinuxProcess(state.pid, oldStart);
    expect(different).toMatchObject({ status: 'unknown', error: 'generation_changed', start: newStart });
    expect(state.cmdlineReads).toBe(0);
    expect(classifyOwnedObservation(different, {
      startTicks: oldStart,
      cmdlineHash: 'a'.repeat(64)
    })).toBe('generation_changed');

    const same = observeLinuxProcess(state.pid, newStart);
    expect(same).toMatchObject({ status: 'unknown', error: 'cmdline_unreadable', start: newStart });
    expect(state.cmdlineReads).toBe(1);
    expect(classifyOwnedObservation(same, {
      startTicks: newStart,
      cmdlineHash: 'a'.repeat(64)
    })).toBe('unknown');
    vi.doUnmock('node:fs');
    vi.resetModules();
  });
});
