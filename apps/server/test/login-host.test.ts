import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { ForegroundTerminalLoginHost } from '../src/login-host.js';
import type { RuntimeNativeLoginPlan } from '@workbench/runtime';

function plan(): RuntimeNativeLoginPlan {
  return {
    runtimeId: '11111111-1111-4111-8111-111111111111',
    providerId: 'fixture',
    executablePath: '/opt/pi with space/bin/pi',
    argv: ['auth', 'login', 'fixture'],
    env: { PI_CODING_AGENT_DIR: '/tmp/pi profile' },
    cwd: '/tmp',
    display: "'/opt/pi with space/bin/pi' auth login 'fixture'"
  };
}

describe('foreground terminal login host', () => {
  it('spawns the exact plan without a shell and rejects a second action for the same selection', async () => {
    const emitter = new EventEmitter();
    const child = {
      once: (event: string, listener: (...args: unknown[]) => void) => emitter.once(event, listener),
      on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener)
    };
    const spawn = vi.fn(() => child);
    const host = new ForegroundTerminalLoginHost({
      interactive: true,
      spawnImpl: spawn as never
    });
    expect(host.available).toBe(true);
    const first = host.open(plan());
    setImmediate(() => emitter.emit('spawn'));
    await expect(first).resolves.toEqual({ status: 'opened' });
    expect(spawn).toHaveBeenCalledWith(
      '/opt/pi with space/bin/pi',
      ['auth', 'login', 'fixture'],
      expect.objectContaining({
        cwd: '/tmp',
        env: { PI_CODING_AGENT_DIR: '/tmp/pi profile' },
        stdio: 'inherit',
        shell: false,
        detached: false
      })
    );
    await expect(host.open(plan())).resolves.toEqual({
      status: 'busy',
      reasonCode: 'native_login_already_open'
    });
    await expect(host.open({ ...plan(), runtimeId: '22222222-2222-4222-8222-222222222222', providerId: 'other' })).resolves.toEqual({
      status: 'busy',
      reasonCode: 'native_login_already_open'
    });
    expect(host.active).toBe(true);
    expect(host.cancelActive()).toBe(true);
    emitter.emit('exit', 0);
    const second = host.open(plan());
    setImmediate(() => emitter.emit('spawn'));
    await expect(second).resolves.toEqual({ status: 'opened' });
  });

  it('owns one wizard, cancels without stopping the host, and closes its child', async () => {
    const emitter = new EventEmitter();
    const kill = vi.fn();
    const child = {
      once: (event: string, listener: (...args: unknown[]) => void) => emitter.once(event, listener),
      on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
      kill
    };
    const host = new ForegroundTerminalLoginHost({
      interactive: true,
      spawnImpl: vi.fn(() => child) as never
    });
    const first = host.open(plan());
    setImmediate(() => emitter.emit('spawn'));
    await expect(first).resolves.toEqual({ status: 'opened' });
    expect(host.cancelActive()).toBe(true);
    expect(kill).toHaveBeenCalledWith('SIGINT');
    expect(host.active).toBe(true);
    emitter.emit('exit', 0);
    expect(host.active).toBe(false);

    const second = host.open(plan());
    setImmediate(() => emitter.emit('spawn'));
    await expect(second).resolves.toEqual({ status: 'opened' });
    const closing = host.close();
    setImmediate(() => emitter.emit('exit', 0));
    await closing;
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(host.active).toBe(false);
  });

  it('re-checks foreground ownership when the host is resumed in the background', async () => {
    const emitter = new EventEmitter();
    const child = {
      once: (event: string, listener: (...args: unknown[]) => void) => emitter.once(event, listener),
      on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener)
    };
    let foreground = false;
    const spawn = vi.fn(() => child);
    const host = new ForegroundTerminalLoginHost({
      interactive: true,
      foregroundCheck: () => foreground,
      spawnImpl: spawn as never
    });
    expect(host.available).toBe(false);
    expect(host.label).toBe('复制官方登录命令');
    await expect(host.open(plan())).resolves.toEqual({
      status: 'unavailable',
      reasonCode: 'interactive_host_unavailable'
    });
    expect(spawn).not.toHaveBeenCalled();
    foreground = true;
    expect(host.available).toBe(true);
    const opened = host.open(plan());
    setImmediate(() => emitter.emit('spawn'));
    await expect(opened).resolves.toEqual({ status: 'opened' });
    expect(spawn).toHaveBeenCalledTimes(1);
    emitter.emit('exit', 0);
    await host.close();
  });

  it('keeps exclusive ownership when spawn is unresolved and waits for forced close', async () => {
    const emitter = new EventEmitter();
    const child = {
      once: (event: string, listener: (...args: unknown[]) => void) => emitter.once(event, listener),
      on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
      kill: vi.fn()
    };
    const host = new ForegroundTerminalLoginHost({
      interactive: true,
      spawnImpl: vi.fn(() => child) as never,
      spawnTimeoutMs: 10,
      closeTimeoutMs: 10
    });
    await expect(host.open(plan())).resolves.toMatchObject({ status: 'unavailable' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(host.active).toBe(true);
    await expect(host.open(plan())).resolves.toEqual({
      status: 'busy',
      reasonCode: 'native_login_already_open'
    });
    await expect(host.close()).rejects.toThrow('native_login_close_unconfirmed');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('reports unavailable without spawning when the host has no interactive terminal', async () => {
    const spawn = vi.fn();
    const host = new ForegroundTerminalLoginHost({ interactive: false, spawnImpl: spawn as never });
    expect(host.available).toBe(false);
    await expect(host.open(plan())).resolves.toEqual({
      status: 'unavailable',
      reasonCode: 'interactive_host_unavailable'
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('spawns OAR CLI login plans across multiple runtimes with only the scoped non-secret env', async () => {
    const cases: RuntimeNativeLoginPlan[] = [
      {
        runtimeId: '33333333-3333-4333-8333-333333333333',
        providerId: 'openai',
        executablePath: '/opt/codex',
        argv: ['login'],
        env: { PATH: '/usr/bin:/bin', CODEX_HOME: '/tmp/codex-home' },
        cwd: '/tmp',
        display: "CODEX_HOME='/tmp/codex-home' '/opt/codex' login"
      },
      {
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'anthropic',
        executablePath: '/opt/claude',
        argv: ['auth', 'login'],
        env: { PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: '/tmp/claude-cfg' },
        cwd: '/tmp',
        display: "CLAUDE_CONFIG_DIR='/tmp/claude-cfg' '/opt/claude' auth login"
      },
      {
        runtimeId: '55555555-5555-4555-8555-555555555555',
        providerId: 'moonshot',
        executablePath: '/opt/kimi',
        argv: ['login'],
        env: { PATH: '/usr/bin:/bin', HOME: '/tmp/kimi-home' },
        cwd: '/tmp',
        display: "'/opt/kimi' login"
      }
    ];

    for (const loginPlan of cases) {
      const emitter = new EventEmitter();
      const child = {
        once: (event: string, listener: (...args: unknown[]) => void) => emitter.once(event, listener),
        on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
        kill: vi.fn()
      };
      const spawn = vi.fn(() => child);
      const host = new ForegroundTerminalLoginHost({
        interactive: true,
        spawnImpl: spawn as never
      });
      const opened = host.open(loginPlan);
      setImmediate(() => emitter.emit('spawn'));
      await expect(opened).resolves.toEqual({ status: 'opened' });
      expect(spawn).toHaveBeenCalledWith(
        loginPlan.executablePath,
        loginPlan.argv,
        expect.objectContaining({
          env: loginPlan.env,
          shell: false,
          stdio: 'inherit'
        })
      );
      emitter.emit('exit', 0);
      await host.close();
    }
  });
});
