import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  createBracketedPasteTracker,
  createDefaultPtySpawner,
  sanitizeTerminalEnv,
  type PtyExitEvent,
  type PtyProcessHandle,
  type PtySpawner,
  type PtySpawnOptions
} from '../src/modules/workspace-terminal/index.js';
import type { SseTestClient } from './test-helpers.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  openSseClient
} from './test-helpers.js';

class FakePtyHandle implements PtyProcessHandle {
  readonly pid: number;
  readonly inputs: string[] = [];
  readonly controls: string[] = [];
  readonly signals: NodeJS.Signals[] = [];
  ignoreHangup = false;
  exited = false;
  private readonly dataListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly diagnosticListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly exitListeners: Array<(event: PtyExitEvent) => void> = [];

  constructor(pid: number) {
    this.pid = pid;
  }

  onData(listener: (chunk: Buffer | string) => void): void {
    this.dataListeners.push(listener);
  }

  onDiagnostic(listener: (chunk: Buffer | string) => void): void {
    this.diagnosticListeners.push(listener);
  }

  onExit(listener: (event: PtyExitEvent) => void): void {
    this.exitListeners.push(listener);
  }

  writeInput(data: string): void {
    if (!this.exited) this.inputs.push(data);
  }

  writeControl(line: string): void {
    this.controls.push(line);
  }

  terminateGroup(signal: NodeJS.Signals): void {
    this.signals.push(signal);
    if (signal === 'SIGHUP' && !this.ignoreHangup) {
      setTimeout(() => this.emitExit(null, 'SIGHUP'), 1);
    } else if (signal === 'SIGKILL') {
      this.emitExit(null, 'SIGKILL');
    }
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  emitDiagnostic(data: string): void {
    for (const listener of this.diagnosticListeners) listener(data);
  }

  emitExit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener({ code, signal });
  }
}

class FakeSpawner implements PtySpawner {
  readonly spawned: Array<{ readonly options: PtySpawnOptions; readonly handle: FakePtyHandle }> = [];

  spawn(options: PtySpawnOptions): PtyProcessHandle {
    const handle = new FakePtyHandle(9000 + this.spawned.length + 1);
    this.spawned.push({ options, handle });
    return handle;
  }
}

const servers: SideraServerInstance[] = [];
const sseClients: SseTestClient[] = [];

afterEach(async () => {
  for (const client of sseClients.splice(0).reverse()) {
    try {
      client.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function makeServer(
  spawner: PtySpawner,
  options: { readonly ringBufferBytes?: number; readonly exitKillDelayMs?: number } = {}
) {
  const dataDir = makeTempDir('sdr-l4-term-data-');
  const cwd = makeTempDir('sdr-l4-term-cwd-');
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: createFakeRuntime(),
    actorHost: createFakeActorHost(),
    workspaceTerminalPtySpawner: spawner,
    workspaceTerminalExitKillDelayMs: options.exitKillDelayMs ?? 25,
    ...(options.ringBufferBytes !== undefined
      ? { workspaceTerminalRingBufferBytes: options.ringBufferBytes }
      : {})
  });
  servers.push(server);
  return { server, dataDir, cwd, app: server.app };
}

async function createChat(
  app: SideraServerInstance['app'],
  payload: Record<string, unknown> = {}
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chats',
    payload: { runtimeId: 'claude', ...payload }
  });
  expect(response.statusCode).toBe(200);
  return response.json().chat.id as string;
}

describe('L4-V2-B workspace-terminal module', () => {
  it('sanitizes env, registers login shell spawn, enforces owner fence, unbound/symlink guards and per-chat cap', async () => {
    const spawner = new FakeSpawner();
    const { app, cwd } = await makeServer(spawner);
    const chatId = await createChat(app, { cwd });

    const saved = {
      tmux: process.env.TMUX,
      tmuxPane: process.env.TMUX_PANE,
      hc: process.env.HC_TERMINAL_ID,
      api: process.env.SIDERA_API_URL,
      port: process.env.PORT,
      nodeOptions: process.env.NODE_OPTIONS
    };
    process.env.TMUX = '/tmp/tmux-1/default,1,0';
    process.env.TMUX_PANE = '%1';
    process.env.HC_TERMINAL_ID = 'hc-1';
    process.env.SIDERA_API_URL = 'http://127.0.0.1:4520';
    process.env.PORT = '4520';
    process.env.NODE_OPTIONS = '--inspect';
    try {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/terminals`,
        payload: { cols: 100, rows: 40, title: '主终端' }
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json().terminal;
      expect(created).toMatchObject({
        chatId,
        title: '主终端',
        cols: 100,
        rows: 40,
        status: 'running',
        running: true,
        exited: false
      });
      expect(created.terminalId).toMatch(/^term-/);
    } finally {
      for (const [key, value] of Object.entries({
        TMUX: saved.tmux,
        TMUX_PANE: saved.tmuxPane,
        HC_TERMINAL_ID: saved.hc,
        SIDERA_API_URL: saved.api,
        PORT: saved.port,
        NODE_OPTIONS: saved.nodeOptions
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(spawner.spawned).toHaveLength(1);
    const spawnOptions = spawner.spawned[0]!.options;
    expect(spawnOptions.args).toEqual(['-l']);
    expect(spawnOptions.cwd).toBe(fs.realpathSync(cwd));
    expect(spawnOptions.env.TERM).toBe('xterm-256color');
    expect(spawnOptions.env.COLORTERM).toBe('truecolor');
    expect(spawnOptions.env.TMUX).toBeUndefined();
    expect(spawnOptions.env.TMUX_PANE).toBeUndefined();
    expect(spawnOptions.env.HC_TERMINAL_ID).toBeUndefined();
    expect(spawnOptions.env.SIDERA_API_URL).toBeUndefined();
    expect(spawnOptions.env.PORT).toBeUndefined();
    expect(spawnOptions.env.NODE_OPTIONS).toBeUndefined();

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/terminals`
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().terminals).toHaveLength(1);

    const terminalId = listRes.json().terminals[0].terminalId as string;
    const cliTokenRes = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/input`,
      headers: { 'x-sidera-cli-token': 'agent-token' },
      payload: { data: 'whoami\n' }
    });
    expect(cliTokenRes.statusCode).toBe(403);
    expect(cliTokenRes.json().error).toBe('terminal_owner_only');

    const authRes = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/resize`,
      headers: { authorization: 'Bearer agent-token' },
      payload: { cols: 120, rows: 30 }
    });
    expect(authRes.statusCode).toBe(403);
    expect(authRes.json().error).toBe('terminal_owner_only');

    const spoofedRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/terminals`,
      headers: { 'x-forwarded-for': '203.0.113.9' }
    });
    expect(spoofedRes.statusCode).toBe(403);
    expect(spoofedRes.json().error).toBe('local_owner_required');

    const unboundChatId = await createChat(app, { unbound: true });
    const unboundRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${unboundChatId}/terminals`,
      payload: {}
    });
    expect(unboundRes.statusCode).toBe(409);
    expect(unboundRes.json().error).toBe('chat_directory_missing');

    const outsideDir = makeTempDir('sdr-l4-term-outside-');
    const linkPath = path.join(cwd, 'escape-link');
    fs.symlinkSync(outsideDir, linkPath);
    const symlinkChatId = await createChat(app, { cwd: linkPath });
    const symlinkRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${symlinkChatId}/terminals`,
      payload: {}
    });
    expect(symlinkRes.statusCode).toBe(403);
    expect(symlinkRes.json().error).toBe('root_not_allowed');

    for (let index = 1; index < 8; index += 1) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/terminals`,
        payload: {}
      });
      expect(res.statusCode).toBe(201);
    }
    const overflowRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/terminals`,
      payload: {}
    });
    expect(overflowRes.statusCode).toBe(409);
    expect(overflowRes.json().error).toBe('terminal_limit_exceeded');
  });

  it('supports snapshot/replay/resync SSE, bracketed paste repair, resize control, exit and SIGHUP cleanup', async () => {
    const spawner = new FakeSpawner();
    const { server, app, cwd } = await makeServer(spawner, { ringBufferBytes: 12 });
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });
    const chatId = await createChat(app, { cwd });
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/terminals`,
      payload: { title: 'SSE 终端' }
    });
    expect(createRes.statusCode).toBe(201);
    const terminalId = createRes.json().terminal.terminalId as string;
    const handle = spawner.spawned[0]!.handle;

    const live = await openSseClient(
      `${listenInfo.url}/api/workspace-terminals/${terminalId}/events?afterSeq=0`
    );
    sseClients.push(live);
    const snapshot = await live.waitFor((event) => event.kind === 'snapshot');
    expect(snapshot.event.terminalId).toBe(terminalId);
    expect(snapshot.event.data).toBe('');

    handle.emitData('hello ');
    await new Promise((resolve) => setTimeout(resolve, 20));
    handle.emitData('world');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await live.waitFor((event) => event.kind === 'output' && event.seq === 2);
    // 6 + 5 + 4 > 12 bytes triggers ring trimming of seq 1.
    handle.emitData('!!!!');
    await live.waitFor((event) => event.kind === 'output' && event.seq === 3);

    const resyncClient = await openSseClient(
      `${listenInfo.url}/api/workspace-terminals/${terminalId}/events?afterSeq=1`
    );
    sseClients.push(resyncClient);
    const resyncEvt = await resyncClient.waitFor((event) => event.kind === 'resync');
    expect(resyncEvt.event.earliestSeq).toBe(2);
    expect(resyncEvt.event.latestSeq).toBe(3);
    const resyncSnapshot = await resyncClient.waitFor((event) => event.kind === 'snapshot');
    expect(resyncSnapshot.event.data).toBe('world!!!!');
    expect(resyncSnapshot.event.data).not.toContain('hello');

    const replayClient = await openSseClient(
      `${listenInfo.url}/api/workspace-terminals/${terminalId}/events?afterSeq=2`
    );
    sseClients.push(replayClient);
    const replayEvt = await replayClient.waitFor(
      (event) => event.kind === 'output' && event.seq === 3
    );
    expect(replayEvt.event.data).toBe('!!!!');

    const inputOne = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/input`,
      payload: { data: '\x1b[200~part1', repairBracketedPaste: false }
    });
    expect(inputOne.statusCode).toBe(200);
    expect(handle.inputs[0]).toBe('\x1b[200~part1');
    const inputTwo = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/input`,
      payload: { data: 'part2', repairBracketedPaste: true }
    });
    expect(inputTwo.statusCode).toBe(200);
    expect(handle.inputs[1]).toBe('part2\x1b[201~');
    const oversized = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/input`,
      payload: { data: 'x'.repeat(256 * 1024 + 1) }
    });
    expect(oversized.statusCode).toBe(400);

    const resize = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/resize`,
      payload: { cols: 132, rows: 43 }
    });
    expect(resize.statusCode).toBe(200);
    expect(JSON.parse(handle.controls[0]!.trim())).toEqual({
      type: 'resize',
      cols: 132,
      rows: 43
    });
    const badResize = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/resize`,
      payload: { cols: 10, rows: 43 }
    });
    expect(badResize.statusCode).toBe(400);

    handle.emitExit(0, null);
    const exitEvent = await live.waitFor((event) => event.kind === 'exit');
    expect(exitEvent.event.exitCode).toBe(0);
    const afterExit = await app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/input`,
      payload: { data: 'echo nope\n' }
    });
    expect(afterExit.statusCode).toBe(409);
    expect(afterExit.json().error).toBe('terminal_exited');

    const replayExit = await openSseClient(
      `${listenInfo.url}/api/workspace-terminals/${terminalId}/events?afterSeq=3`
    );
    sseClients.push(replayExit);
    const exitAgain = await replayExit.waitFor((event) => event.kind === 'exit');
    expect(exitAgain.event.terminal.exited).toBe(true);

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/workspace-terminals/${terminalId}`
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ closed: true, terminalId });
  });

  it('escalates hung terminals from SIGHUP to SIGKILL and disposes all active terminals', async () => {
    const spawner = new FakeSpawner();
    const { app, cwd } = await makeServer(spawner, { exitKillDelayMs: 20 });
    const chatId = await createChat(app, { cwd });
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/terminals`,
      payload: {}
    });
    expect(createRes.statusCode).toBe(201);
    const terminalId = createRes.json().terminal.terminalId as string;
    const handle = spawner.spawned[0]!.handle;
    handle.ignoreHangup = true;
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/workspace-terminals/${terminalId}`
    });
    expect(del.statusCode).toBe(200);
    expect(handle.signals).toEqual(['SIGHUP', 'SIGKILL']);

    const secondRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/terminals`,
      payload: {}
    });
    expect(secondRes.statusCode).toBe(201);
  });

  it('keeps helper utilities deterministic and runs the real POSIX python3 pty bridge', async () => {
    expect(sanitizeTerminalEnv({ TMUX: 'x', HC_A: 'y', KEEP_ME: 'ok' }).KEEP_ME).toBe('ok');
    expect(sanitizeTerminalEnv({ TMUX: 'x', HC_A: 'y', KEEP_ME: 'ok' }).HC_A).toBeUndefined();
    expect(sanitizeTerminalEnv({ TMUX: 'x', HC_A: 'y', KEEP_ME: 'ok' }).TMUX).toBeUndefined();
    const tracker = createBracketedPasteTracker();
    expect(tracker.process('\x1b[200~a', true)).toBe('\x1b[200~a\x1b[201~');
    expect(tracker.isOpen()).toBe(false);

    const cwd = makeTempDir('sdr-real-pty-');
    const spawner = createDefaultPtySpawner();
    const output: string[] = [];
    let exit: PtyExitEvent | null = null;
    const handle = spawner.spawn({
      shell: '/bin/sh',
      args: ['-l'],
      cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: cwd,
        LANG: process.env.LANG ?? 'C.UTF-8',
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      },
      cols: 80,
      rows: 24
    });
    handle.onData((chunk) => output.push(String(chunk)));
    handle.onExit((event) => {
      exit = event;
    });
    handle.writeInput('echo SIDERA_PTY_OK; exit\n');
    const started = Date.now();
    while (exit === null && Date.now() - started < 6000) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (exit === null) {
      handle.terminateGroup('SIGKILL');
    }
    expect(exit).not.toBeNull();
    expect(output.join('')).toContain('SIDERA_PTY_OK');
  }, 12_000);
  it('forwards SIGHUP to the detached login shell process group and kills background children after close', async () => {
    const cwd = makeTempDir('sdr-real-pty-bg-');
    const spawner = createDefaultPtySpawner();
    const output: string[] = [];
    let exit: PtyExitEvent | null = null;
    const handle = spawner.spawn({
      shell: '/bin/sh',
      args: ['-l'],
      cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: cwd,
        LANG: process.env.LANG ?? 'C.UTF-8',
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      },
      cols: 80,
      rows: 24
    });
    let backgroundPid: number | null = null;
    handle.onData((chunk) => output.push(String(chunk)));
    handle.onExit((event) => {
      exit = event;
    });
    handle.writeInput('sleep 30 >/dev/null 2>&1 & echo SIDERA_BG_PID:$!\n');
    const started = Date.now();
    while (backgroundPid === null && Date.now() - started < 6000) {
      const match = /SIDERA_BG_PID:(\d+)/.exec(output.join('').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ''));
      if (match?.[1]) backgroundPid = Number(match[1]);
      else await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(backgroundPid).not.toBeNull();
    const pid = backgroundPid!;
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(true);
    handle.terminateGroup('SIGHUP');
    try {
      const exitStarted = Date.now();
      while (exit === null && Date.now() - exitStarted < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(exit).not.toBeNull();
      const killStarted = Date.now();
      let stillAlive = true;
      while (stillAlive && Date.now() - killStarted < 4000) {
        try {
          process.kill(pid, 0);
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch {
          stillAlive = false;
        }
      }
      expect(stillAlive).toBe(false);
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already terminated by the SIGHUP forwarding path.
      }
      handle.terminateGroup('SIGKILL');
    }
  }, 15_000);

});
