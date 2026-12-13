import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  LocalAppError,
  discoverLocalApps,
  openLocalTarget,
  type LocalAppExecutor
} from '../src/local-apps.js';
import {
  WorkspaceTerminalManager,
  type PtyExitInfo,
  type PtyProcessHandle,
  type PtySpawner,
  type WorkspaceTerminalStreamEvent
} from '../src/workspace-terminal/index.js';

const TEMP_DIRS: string[] = [];
const OPEN_APPS: SideraApp[] = [];

function createTempDir(prefix = 'sidera-wt-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === 'EPERM';
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 30,
  describeState?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail = describeState ? ` Last state: ${describeState()}` : '';
  throw new Error(`Condition did not become true within ${timeoutMs}ms.${detail}`);
}

interface SseReader {
  readonly events: WorkspaceTerminalStreamEvent[];
  readonly combinedOutput: () => string;
  readonly close: () => void;
  readonly closed: Promise<void>;
}

async function openSseStream(url: string): Promise<SseReader> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const body = response.body;
  expect(body).not.toBeNull();

  const events: WorkspaceTerminalStreamEvent[] = [];
  const decoder = new TextDecoder();
  let buffer = '';

  const closed = (async () => {
    const reader = body!.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            events.push(JSON.parse(dataLines.join('\n')) as WorkspaceTerminalStreamEvent);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if ((error as { name?: string }).name !== 'AbortError') {
        throw error;
      }
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    events,
    combinedOutput: () =>
      events
        .map((ev) => (ev.type === 'snapshot' || ev.type === 'resync' || ev.type === 'output' ? ev.data : ''))
        .join(''),
    close: () => controller.abort(),
    closed
  };
}

function createMockPty() {
  const writes: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const dataListeners = new Set<(chunk: Buffer) => void>();
  const exitListeners = new Set<(exit: PtyExitInfo) => void>();
  let killed = false;

  const handle: PtyProcessHandle = {
    pid: 42424,
    shell: '/bin/sh',
    write(data) {
      writes.push(typeof data === 'string' ? data : data.toString('utf8'));
    },
    resize(cols, rows) {
      resizes.push({ cols, rows });
    },
    async kill() {
      killed = true;
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    }
  };

  return {
    handle,
    writes,
    resizes,
    isKilled: () => killed,
    emitData(text: string) {
      const buf = Buffer.from(text, 'utf8');
      for (const listener of [...dataListeners]) listener(buf);
    },
    emitExit(exit: PtyExitInfo) {
      for (const listener of [...exitListeners]) listener(exit);
    }
  };
}

afterEach(async () => {
  while (OPEN_APPS.length > 0) {
    const app = OPEN_APPS.pop()!;
    await app.close();
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Task 1: local native terminal discovery & launch', () => {
  it('discovers macOS terminal bundles passively with kind="terminal" and supportsLine=false', () => {
    const root = createTempDir();
    const appsDir = path.join(root, 'Applications');
    mkdirSync(path.join(appsDir, 'Ghostty.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'iTerm.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'Warp.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'WezTerm.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'kitty.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'Alacritty.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'Utilities', 'Terminal.app'), { recursive: true });

    const apps = discoverLocalApps({
      platform: 'darwin',
      applicationsDirs: [appsDir],
      pathEnv: ''
    });

    const terminals = apps.filter((item) => item.kind === 'terminal');
    expect(terminals.map((item) => item.id)).toEqual([
      'ghostty',
      'iterm2',
      'warp',
      'wezterm',
      'kitty',
      'alacritty',
      'apple-terminal'
    ]);
    for (const term of terminals) {
      expect(term.available).toBe(true);
      expect(term.supportsLine).toBe(false);
      expect(term.bundlePath).toBeTruthy();
    }
    expect(terminals.find((item) => item.id === 'apple-terminal')?.name).toBe('系统终端');
  });

  it('opens a directory in Ghostty using open -a <bundle> <dir> with shell: false', async () => {
    const root = createTempDir();
    const appsDir = path.join(root, 'Applications');
    const ghosttyBundle = path.join(appsDir, 'Ghostty.app');
    const projectDir = path.join(root, 'repo');
    mkdirSync(ghosttyBundle, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const calls: Array<{
      command: string;
      args: readonly string[];
      options: { readonly shell: false; readonly detached?: boolean };
    }> = [];
    const executor: LocalAppExecutor = vi.fn(async (command, args, options) => {
      calls.push({ command, args, options });
    });

    const result = await openLocalTarget({
      targetPath: projectDir,
      isDirectory: true,
      appId: 'ghostty',
      discoverOptions: {
        platform: 'darwin',
        applicationsDirs: [appsDir],
        pathEnv: ''
      },
      executor
    });

    expect(result.opened).toBe(true);
    expect(result.appId).toBe('ghostty');
    expect(calls).toEqual([
      {
        command: 'open',
        args: ['-a', ghosttyBundle, projectDir],
        options: { shell: false }
      }
    ]);
  });

  it('resolves parent directory when opening a file target in a terminal app', async () => {
    const root = createTempDir();
    const appsDir = path.join(root, 'Applications');
    const ghosttyBundle = path.join(appsDir, 'Ghostty.app');
    const srcDir = path.join(root, 'repo', 'src');
    const filePath = path.join(srcDir, 'index.ts');
    mkdirSync(ghosttyBundle, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(filePath, 'export const ok = true;\n', 'utf8');

    const calls: Array<{ command: string; args: readonly string[]; shell: false }> = [];
    const executor: LocalAppExecutor = vi.fn(async (command, args, options) => {
      calls.push({ command, args, shell: options.shell });
    });

    const result = await openLocalTarget({
      targetPath: filePath,
      isDirectory: false,
      appId: 'ghostty',
      discoverOptions: {
        platform: 'darwin',
        applicationsDirs: [appsDir],
        pathEnv: ''
      },
      executor
    });

    expect(result.opened).toBe(true);
    expect(result.targetPath).toBe(srcDir);
    expect(calls).toEqual([
      {
        command: 'open',
        args: ['-a', ghosttyBundle, srcDir],
        shell: false
      }
    ]);
  });

  it('discovers and launches Linux CLI terminals with working directory flags', async () => {
    const root = createTempDir();
    const binDir = path.join(root, 'bin');
    const projectDir = path.join(root, 'repo');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const weztermBin = path.join(binDir, 'wezterm');
    writeFileSync(weztermBin, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(weztermBin, 0o755);

    const calls: Array<{
      command: string;
      args: readonly string[];
      options: { readonly shell: false; readonly detached?: boolean };
    }> = [];
    const executor: LocalAppExecutor = vi.fn(async (command, args, options) => {
      calls.push({ command, args, options });
    });

    const result = await openLocalTarget({
      targetPath: projectDir,
      isDirectory: true,
      appId: 'wezterm',
      discoverOptions: {
        platform: 'linux',
        applicationsDirs: [],
        pathEnv: binDir
      },
      executor
    });

    expect(result.opened).toBe(true);
    expect(calls).toEqual([
      {
        command: weztermBin,
        args: ['start', '--cwd', projectDir],
        options: { shell: false, detached: true }
      }
    ]);
  });

  it('launches long-lived CLI terminals detached via real defaultLocalAppExecutor without 5s kill and surfaces broken binaries as 502', async () => {
    const root = createTempDir();
    const binDir = path.join(root, 'bin');
    const projectDir = path.join(root, 'repo');
    const pidFile = path.join(root, 'terminal.pid');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    // Long-lived foreground process simulating alacritty/kitty/ghostty GUI window
    const ghosttyBin = path.join(binDir, 'ghostty');
    writeFileSync(
      ghosttyBin,
      `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`,
      'utf8'
    );
    chmodSync(ghosttyBin, 0o755);

    // Broken binary (nonexistent interpreter -> ENOENT on spawn)
    const brokenBin = path.join(binDir, 'kitty');
    writeFileSync(brokenBin, '#!/nonexistent/sidera-missing-interpreter\n', 'utf8');
    chmodSync(brokenBin, 0o755);

    // Immediate non-zero crash binary (use OS /usr/bin/false when present to avoid macOS XProtect delay on fresh scripts)
    const crashBin = path.join(binDir, 'alacritty');
    if (existsSync('/usr/bin/false')) {
      symlinkSync('/usr/bin/false', crashBin);
    } else {
      writeFileSync(crashBin, '#!/bin/sh\nexit 2\n', 'utf8');
      chmodSync(crashBin, 0o755);
    }

    let spawnedPid = 0;
    try {
      const startedAt = Date.now();
      const result = await openLocalTarget({
        targetPath: projectDir,
        isDirectory: true,
        appId: 'ghostty',
        discoverOptions: {
          platform: 'linux',
          applicationsDirs: [],
          pathEnv: binDir
        }
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result.opened).toBe(true);
      expect(result.appId).toBe('ghostty');
      expect(elapsedMs).toBeLessThan(1_000);

      await waitForCondition(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
      spawnedPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(spawnedPid).toBeGreaterThan(1);
      expect(isProcessAlive(spawnedPid)).toBe(true);

      // Broken binary immediately rejects with 502 local_open_failed
      await expect(
        openLocalTarget({
          targetPath: projectDir,
          isDirectory: true,
          appId: 'kitty',
          discoverOptions: {
            platform: 'linux',
            applicationsDirs: [],
            pathEnv: binDir
          }
        })
      ).rejects.toMatchObject({
        name: 'LocalAppError',
        status: 502,
        code: 'local_open_failed'
      });

      // Immediate non-zero exit also rejects with 502 local_open_failed
      await expect(
        openLocalTarget({
          targetPath: projectDir,
          isDirectory: true,
          appId: 'alacritty',
          discoverOptions: {
            platform: 'linux',
            applicationsDirs: [],
            pathEnv: binDir
          }
        })
      ).rejects.toBeInstanceOf(LocalAppError);
    } finally {
      if (spawnedPid > 1) {
        try {
          process.kill(-spawnedPid, 'SIGKILL');
        } catch {
          try {
            process.kill(spawnedPid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }
    }
  });
});

describe('Task 2: WorkspaceTerminalManager ring-buffer, afterSeq, resync & bracketed paste', () => {
  it('replays only missed chunks afterSeq, emits resync on overflow, and repairs unclosed bracketed paste', async () => {
    const mock = createMockPty();
    const spawner: PtySpawner = vi.fn(async () => mock.handle);
    const chatId = randomUUID();
    const manager = new WorkspaceTerminalManager({
      directoryResolver: {
        async resolveChatDirectory(id) {
          return { chatId: id, directory: '/tmp' };
        }
      },
      spawner,
      maxBufferBytes: 40,
      batchWindowMs: 0
    });

    const session = await manager.create({ chatId, cols: 100, rows: 25 });
    expect(session.title).toBe('终端 1');
    expect(session.status).toBe('running');

    // Emit 3 small chunks (batchWindowMs: 0 flushes synchronously or on next tick)
    mock.emitData('chunk-1-aaaaaaaaaa');
    await new Promise((r) => setTimeout(r, 10));
    mock.emitData('chunk-2-bbbbbbbbbb');
    await new Promise((r) => setTimeout(r, 10));

    const firstSnap: WorkspaceTerminalStreamEvent[] = [];
    const unsub1 = manager.subscribe(session.terminalId, 0, {
      onEvent: (ev) => firstSnap.push(ev)
    });
    expect(firstSnap[0]?.type).toBe('snapshot');
    if (firstSnap[0]?.type === 'snapshot') {
      expect(firstSnap[0].data).toBe('chunk-1-aaaaaaaaaachunk-2-bbbbbbbbbb');
      expect(firstSnap[0].seq).toBe(2);
    }
    unsub1();

    // Incremental replay from afterSeq = 1 replays only chunk-2
    const deltaEvents: WorkspaceTerminalStreamEvent[] = [];
    const unsub2 = manager.subscribe(session.terminalId, 1, {
      onEvent: (ev) => deltaEvents.push(ev)
    });
    expect(deltaEvents).toHaveLength(1);
    expect(deltaEvents[0]?.type).toBe('output');
    if (deltaEvents[0]?.type === 'output') {
      expect(deltaEvents[0].seq).toBe(2);
      expect(deltaEvents[0].data).toBe('chunk-2-bbbbbbbbbb');
    }
    unsub2();

    // Overflow the 40-byte ring buffer so chunk-1 is evicted
    mock.emitData('chunk-3-cccccccccccccccccccc');
    await new Promise((r) => setTimeout(r, 10));

    const resyncEvents: WorkspaceTerminalStreamEvent[] = [];
    const unsub3 = manager.subscribe(session.terminalId, 0, {
      onEvent: (ev) => resyncEvents.push(ev)
    });
    expect(resyncEvents[0]?.type).toBe('resync');
    if (resyncEvents[0]?.type === 'resync') {
      expect(resyncEvents[0].data).toContain('chunk-3-');
      expect(resyncEvents[0].data).not.toContain('chunk-1-');
      expect(resyncEvents[0].earliestSeq).toBeGreaterThan(0);
    }
    unsub3();

    // Bracketed paste repair: unclosed \x1b[200~ followed by repairBracketedPaste: true
    manager.writeInput(session.terminalId, '\x1b[200~partial');
    manager.writeInput(session.terminalId, 'next-cmd\n', { repairBracketedPaste: true });
    expect(mock.writes).toEqual(['\x1b[200~partial', '\x1b[201~next-cmd\n']);

    // Already closed paste does not emit a spurious \x1b[201~
    manager.writeInput(session.terminalId, 'plain\n', { repairBracketedPaste: true });
    expect(mock.writes[2]).toBe('plain\n');

    // Exit notifies listeners and blocks further writes with 409 terminal_exited
    mock.emitExit({ exitCode: 0, signal: null });
    expect(() => manager.writeInput(session.terminalId, 'ls\n')).toThrow(/exited/i);

    const afterExitEvents: WorkspaceTerminalStreamEvent[] = [];
    const unsubExit = manager.subscribe(session.terminalId, 0, {
      onEvent: (ev) => afterExitEvents.push(ev)
    });
    expect(afterExitEvents.some((ev) => ev.type === 'exit')).toBe(true);
    unsubExit();

    await manager.close();
  });

  it('enforces per-chat session limit (8) with 409 terminal_limit_reached', async () => {
    const spawner: PtySpawner = async () => createMockPty().handle;
    const chatId = randomUUID();
    const manager = new WorkspaceTerminalManager({
      directoryResolver: {
        async resolveChatDirectory(id) {
          return { chatId: id, directory: '/tmp' };
        }
      },
      spawner,
      maxPerChat: 2,
      maxGlobal: 4
    });

    await manager.create({ chatId });
    await manager.create({ chatId });
    await expect(manager.create({ chatId })).rejects.toMatchObject({
      status: 409,
      code: 'terminal_limit_reached'
    });
    await manager.close();
  });
});

describe('Task 2: real POSIX PTY HTTP/SSE lifecycle, env sanitization & security gates', () => {
  it(
    'runs full real PTY lifecycle: pwd in workspace, input/output SSE, resize via fd3, afterSeq replay, and kills background sleep child on DELETE',
    async () => {
      const root = createTempDir();
      const dataDir = path.join(root, 'data');
      const projectDir = path.join(root, 'my-worktree');
      mkdirSync(projectDir, { recursive: true });
      const prevHistfile = process.env.HISTFILE;
      process.env.HISTFILE = path.join(root, '.zsh_history');

      try {
      const sideraApp = await createSideraApp({
        dataDir,
        projectRoots: [root]
      });
      OPEN_APPS.push(sideraApp);

      const role = await sideraApp.modules.catalog.service.createRole({ name: 'Dev' });
      const chat = await sideraApp.modules.chat.service.create({
        roleId: role.roleId,
        directory: projectDir,
        title: 'PTY Lifecycle Chat'
      });

      const address = await sideraApp.app.listen({ host: '127.0.0.1', port: 0 });

      // 1. Create terminal
      const createRes = await fetch(`${address}/api/chats/${chat.chatId}/terminals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cols: 90, rows: 24 })
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        data: { terminalId: string; cwd: string; cols: number; rows: number; status: string };
      };
      expect(created.data.cwd).toBe(realpathSync(projectDir));
      expect(created.data.cols).toBe(90);
      expect(created.data.rows).toBe(24);
      expect(created.data.status).toBe('running');
      const terminalId = created.data.terminalId;

      // 2. List terminals
      const listRes = await fetch(`${address}/api/chats/${chat.chatId}/terminals`);
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { data: { items: Array<{ terminalId: string }> } };
      expect(listed.data.items.map((item) => item.terminalId)).toContain(terminalId);

      // 3. Open SSE stream and run pwd + marker
      const sse1 = await openSseStream(
        `${address}/api/workspace-terminals/${terminalId}/events?afterSeq=0`
      );
      await waitForCondition(() => sse1.events.some((ev) => ev.type === 'snapshot'));
      await waitForCondition(() => sse1.combinedOutput().length > 0, 5_000);

      const input1 = await fetch(`${address}/api/workspace-terminals/${terminalId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'printf "PWD_OUT=%s\\n" "$(pwd -P)"\n' })
      });
      expect(input1.status).toBe(200);

      const expectedDir = realpathSync(projectDir);
      await waitForCondition(() => sse1.combinedOutput().includes(`PWD_OUT=${expectedDir}`));

      // Capture seq before next command to test afterSeq incremental replay
      const checkpointSeq = Math.max(...sse1.events.map((ev) => ev.seq));

      // 4. Resize via fd 3 out-of-band channel and verify via stty size
      const resizeRes = await fetch(`${address}/api/workspace-terminals/${terminalId}/resize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cols: 132, rows: 41 })
      });
      expect(resizeRes.status).toBe(200);
      expect(await resizeRes.json()).toEqual({ data: { cols: 132, rows: 41 } });

      await fetch(`${address}/api/workspace-terminals/${terminalId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'printf "SIZE_OUT=%s\\n" "$(stty size)"\n' })
      });
      await waitForCondition(() => sse1.combinedOutput().includes('SIZE_OUT=41 132'));

      // 5. Reconnect SSE using checkpointSeq -> should replay SIZE_OUT without PWD_OUT
      const sse2 = await openSseStream(
        `${address}/api/workspace-terminals/${terminalId}/events?afterSeq=${checkpointSeq}`
      );
      await waitForCondition(() => sse2.combinedOutput().includes('SIZE_OUT=41 132'));
      expect(sse2.combinedOutput()).not.toContain(`PWD_OUT=${expectedDir}`);
      sse2.close();
      await sse2.closed;

      // 6. Spawn background sleep 60 & and verify DELETE kills the background child cleanly
      await fetch(`${address}/api/workspace-terminals/${terminalId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'sleep 60 & printf "BG_PID=%s\\n" $!\n' })
      });
      let bgPid = 0;
      await waitForCondition(() => {
        const match = sse1.combinedOutput().match(/BG_PID=(\d+)/);
        if (match) {
          bgPid = Number(match[1]);
          return bgPid > 0;
        }
        return false;
      });
      expect(isProcessAlive(bgPid)).toBe(true);

      const delRes = await fetch(`${address}/api/workspace-terminals/${terminalId}`, {
        method: 'DELETE'
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ data: { closed: true, terminalId } });

      // Wait briefly and confirm background sleep process was killed (zero orphan)
      await waitForCondition(() => !isProcessAlive(bgPid), 3_000);
      expect(isProcessAlive(bgPid)).toBe(false);

      sse1.close();
      await sse1.closed;

      // Second DELETE returns 404 terminal_not_found
      const delAgain = await fetch(`${address}/api/workspace-terminals/${terminalId}`, {
        method: 'DELETE'
      });
      expect(delAgain.status).toBe(404);
      expect((await delAgain.json()).error).toBe('terminal_not_found');
      } finally {
        if (prevHistfile === undefined) delete process.env.HISTFILE;
        else process.env.HISTFILE = prevHistfile;
      }
    },
    15_000
  );

  it(
    'sanitizes sensitive multiplexer and SIDERA agent env vars while preserving TERM and COLORTERM',
    async () => {
      const root = createTempDir();
      const dataDir = path.join(root, 'data');
      const projectDir = path.join(root, 'env-check');
      mkdirSync(projectDir, { recursive: true });

      const injectedKeys = {
        HISTFILE: path.join(root, '.zsh_history'),
        SIDERA_CLI_TOKEN: 'secret-cli-token',
        SIDERA_AGENT_SESSION: 'secret-agent-session',
        TMUX: '/tmp/tmux-1000/default,123,0',
        TMUX_PANE: '%7',
        HERDR_ENV: '1',
        HC_TERMINAL_ID: 't99',
        ZELLIJ: '0',
        ZELLIJ_SESSION_NAME: 'test-zellij',
        PORT: '9999'
      };
      const previousValues: Record<string, string | undefined> = {};
      for (const [key, val] of Object.entries(injectedKeys)) {
        previousValues[key] = process.env[key];
        process.env[key] = val;
      }

      try {
        const sideraApp = await createSideraApp({
          dataDir,
          projectRoots: [root]
        });
        OPEN_APPS.push(sideraApp);

        const role = await sideraApp.modules.catalog.service.createRole({ name: 'EnvTester' });
        const chat = await sideraApp.modules.chat.service.create({
          roleId: role.roleId,
          directory: projectDir,
          title: 'Env Sanitization Chat'
        });

        const address = await sideraApp.app.listen({ host: '127.0.0.1', port: 0 });
        const createRes = await fetch(`${address}/api/chats/${chat.chatId}/terminals`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({})
        });
        expect(createRes.status).toBe(201);
        const { data: term } = (await createRes.json()) as {
          data: { terminalId: string; pid: number | null; status: string };
        };

        const sse = await openSseStream(
          `${address}/api/workspace-terminals/${term.terminalId}/events?afterSeq=0`
        );
        await waitForCondition(() => sse.events.some((ev) => ev.type === 'snapshot'));
        // Wait for login shell initialization output before sending a long command.
        await waitForCondition(() => sse.combinedOutput().length > 0, 5_000);

        const probeCmd =
          'printf "ENV_REPORT=%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\\n" ' +
          '"${TERM:-}" "${COLORTERM:-}" "${SIDERA_CLI_TOKEN:-}" "${SIDERA_AGENT_SESSION:-}" ' +
          '"${TMUX:-}" "${TMUX_PANE:-}" "${HERDR_ENV:-}" "${HC_TERMINAL_ID:-}" ' +
          '"${ZELLIJ:-}" "${ZELLIJ_SESSION_NAME:-}" "${PORT:-}"\n';

        await fetch(`${address}/api/workspace-terminals/${term.terminalId}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: probeCmd })
        });

        await waitForCondition(
          () => sse.combinedOutput().includes('ENV_REPORT=xterm-256color|truecolor|||||||||'),
          5_000,
          30,
          () => JSON.stringify(sse.combinedOutput())
        );

        sse.close();
        await sse.closed;
      } finally {
        for (const [key, prev] of Object.entries(previousValues)) {
          if (prev === undefined) delete process.env[key];
          else process.env[key] = prev;
        }
      }
    },
    15_000
  );

  it('enforces human-only owner gate, cross-site origin guard, directory validation & fast app.close()', async () => {
    const root = createTempDir();
    const outside = createTempDir('sidera-wt-outside-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'repo');
    mkdirSync(projectDir, { recursive: true });
    const symlinkEscape = path.join(root, 'escape-dir');
    symlinkSync(outside, symlinkEscape);
    const prevHistfile = process.env.HISTFILE;
    process.env.HISTFILE = path.join(root, '.zsh_history');

    try {
    const sideraApp = await createSideraApp({
      dataDir,
      projectRoots: [root]
    });
    OPEN_APPS.push(sideraApp);

    const role = await sideraApp.modules.catalog.service.createRole({ name: 'SecTester' });
    const validChat = await sideraApp.modules.chat.service.create({
      roleId: role.roleId,
      directory: projectDir,
      title: 'Valid Project Chat'
    });
    const dailyChat = await sideraApp.modules.chat.service.create({
      roleId: role.roleId,
      title: 'Daily Chat Without Directory'
    });
    const symlinkChat = await sideraApp.modules.chat.service.create({
      roleId: role.roleId,
      directory: symlinkEscape,
      title: 'Symlink Escape Chat'
    });
    const outsideChat = await sideraApp.modules.chat.service.create({
      roleId: role.roleId,
      directory: outside,
      title: 'Outside Root Chat'
    });

    // 1. Daily chat (no directory) -> 409 chat_directory_missing
    const noDirRes = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${dailyChat.chatId}/terminals`,
      payload: {}
    });
    expect(noDirRes.statusCode).toBe(409);
    expect(noDirRes.json().error).toBe('chat_directory_missing');

    // 2. Non-existent chat -> 404 chat_not_found
    const missingChatRes = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${randomUUID()}/terminals`,
      payload: {}
    });
    expect(missingChatRes.statusCode).toBe(404);
    expect(missingChatRes.json().error).toBe('chat_not_found');

    // 3. Symlink escaping authorized workspace root -> 403 workspace_symlink_refused
    const symRes = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${symlinkChat.chatId}/terminals`,
      payload: {}
    });
    expect(symRes.statusCode).toBe(403);
    expect(['workspace_symlink_refused', 'workspace_root_unauthorized']).toContain(
      symRes.json().error
    );

    // 4. Outside authorized root -> 403 workspace_root_unauthorized
    const outRes = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${outsideChat.chatId}/terminals`,
      payload: {}
    });
    expect(outRes.statusCode).toBe(403);
    expect(outRes.json().error).toBe('workspace_root_unauthorized');

    // 5. Cross-site Origin -> 403 forbidden_origin
    const evilOriginRes = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${validChat.chatId}/terminals`,
      headers: { origin: 'https://evil.example' },
      payload: {}
    });
    expect(evilOriginRes.statusCode).toBe(403);
    expect(evilOriginRes.json().error).toBe('forbidden_origin');

    // 6. Create one valid terminal as local human owner, then verify Agent CLI tokens are rejected on ALL 6 endpoints
    const okCreate = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/chats/${validChat.chatId}/terminals`,
      payload: {}
    });
    expect(okCreate.statusCode).toBe(201);
    const terminalId = okCreate.json().data.terminalId as string;

    const blockedHeadersList = [
      { 'x-sidera-cli-token': 'agent-token-123' },
      { authorization: 'Bearer some-token' }
    ];
    for (const authHeaders of blockedHeadersList) {
      const rList = await sideraApp.app.inject({
        method: 'GET',
        url: `/api/chats/${validChat.chatId}/terminals`,
        headers: authHeaders
      });
      expect(rList.statusCode).toBe(403);
      expect(rList.json().error).toBe('terminal_owner_only');

      const rCreate = await sideraApp.app.inject({
        method: 'POST',
        url: `/api/chats/${validChat.chatId}/terminals`,
        headers: authHeaders,
        payload: {}
      });
      expect(rCreate.statusCode).toBe(403);
      expect(rCreate.json().error).toBe('terminal_owner_only');

      const rEvents = await sideraApp.app.inject({
        method: 'GET',
        url: `/api/workspace-terminals/${terminalId}/events?afterSeq=0`,
        headers: authHeaders
      });
      expect(rEvents.statusCode).toBe(403);
      expect(rEvents.json().error).toBe('terminal_owner_only');

      const rInput = await sideraApp.app.inject({
        method: 'POST',
        url: `/api/workspace-terminals/${terminalId}/input`,
        headers: authHeaders,
        payload: { data: 'id\n' }
      });
      expect(rInput.statusCode).toBe(403);
      expect(rInput.json().error).toBe('terminal_owner_only');

      const rResize = await sideraApp.app.inject({
        method: 'POST',
        url: `/api/workspace-terminals/${terminalId}/resize`,
        headers: authHeaders,
        payload: { cols: 80, rows: 24 }
      });
      expect(rResize.statusCode).toBe(403);
      expect(rResize.json().error).toBe('terminal_owner_only');

      const rDel = await sideraApp.app.inject({
        method: 'DELETE',
        url: `/api/workspace-terminals/${terminalId}`,
        headers: authHeaders
      });
      expect(rDel.statusCode).toBe(403);
      expect(rDel.json().error).toBe('terminal_owner_only');
    }

    // 7. Invalid resize bounds -> 400
    const badResize = await sideraApp.app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${terminalId}/resize`,
      payload: { cols: 10, rows: 300 }
    });
    expect(badResize.statusCode).toBe(400);

    // 8. Live SSE stream + live PTY cleanly drained by app.close() in < 2s
    const address = await sideraApp.app.listen({ host: '127.0.0.1', port: 0 });
    const sse = await openSseStream(
      `${address}/api/workspace-terminals/${terminalId}/events?afterSeq=0`
    );
    await waitForCondition(() => sse.events.some((ev) => ev.type === 'snapshot'));

    const startClose = Date.now();
    await sideraApp.close();
    OPEN_APPS.pop();
    const closeDurationMs = Date.now() - startClose;
    expect(closeDurationMs).toBeLessThan(2_000);
    await sse.closed;
    } finally {
      if (prevHistfile === undefined) delete process.env.HISTFILE;
      else process.env.HISTFILE = prevHistfile;
    }
  }, 15_000);
});
