import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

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
});
