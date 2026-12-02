import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createRuntimeModule,
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  runtimeMigrations,
  type InteractiveTerminalEvent,
  type RuntimeDatabase,
  type RuntimeModule
} from '../src/index.js';
import {
  encodeFrame,
  FRAME_CLOSE,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_RESIZE,
  FrameDecoder,
  type HerdrCoreEvent,
  type HerdrCoreTransport,
  type HerdrReadScreenResult,
  type HerdrRunTerminalParams,
  type HerdrTerminalRecord
} from '../src/interactive-terminal/herdr-protocol.js';
import {
  buildIsolatedHerdrLayout,
  IsolatedHerdrCoreTransport,
  resolveHerdrCoreExecutable
} from '../src/interactive-terminal/herdr-transport.js';

interface RecordedCall {
  readonly method: string;
  readonly args: unknown;
}

class FakeHerdrCoreTransport implements HerdrCoreTransport {
  readonly calls: RecordedCall[] = [];
  readonly terminals = new Map<string, HerdrTerminalRecord>();
  readonly screens = new Map<string, string>();
  readonly inputLog = new Map<string, Array<{ kind: string; payload: unknown }>>();
  readonly observeListeners = new Map<
    string,
    Set<{
      onData: (chunk: string) => void;
      onResize?: (cols: number, rows: number) => void;
      onClose: () => void;
    }>
  >();
  readonly eventListeners = new Map<
    string,
    Set<{ onEvent: (event: HerdrCoreEvent) => void; onClose: () => void }>
  >();

  coreId = 'fake-core-id-001';
  corePid = 41001;
  #nextAddress = 1;
  #nextPid = 51000;
  stopped = false;
  started = false;

  getRunningCore(): { readonly coreId: string; readonly pid: number } | null {
    if (this.stopped || !this.started) return null;
    return { coreId: this.coreId, pid: this.corePid };
  }

  async ensureStarted(): Promise<{ readonly coreId: string; readonly pid: number }> {
    this.calls.push({ method: 'ensureStarted', args: {} });
    this.started = true;
    this.stopped = false;
    return { coreId: this.coreId, pid: this.corePid };
  }

  async runTerminal(params: HerdrRunTerminalParams): Promise<HerdrTerminalRecord> {
    this.calls.push({ method: 'terminal.run', args: params });
    const address = `t${this.#nextAddress++}`;
    const pid = this.#nextPid++;
    const record: HerdrTerminalRecord = {
      address,
      argv: [...params.argv],
      cwd: params.cwd,
      state: 'live',
      pid,
      created_ms: Date.now() + this.#nextAddress,
      cols: params.size.cols,
      rows: params.size.rows,
      screen: 'exact',
      labels: { ...(params.labels ?? {}) },
      keep: params.keep,
      notify: !params.no_notify,
      parent: null,
      status: { state: 'idle' },
      turn: 0,
      exit_code: null,
      signal: null,
      reason: null
    };
    this.terminals.set(address, record);
    this.screens.set(address, `CODEX READY ${address}`);
    this.inputLog.set(address, []);
    return record;
  }

  async getTerminal(address: string): Promise<HerdrTerminalRecord | null> {
    this.calls.push({ method: 'terminal.get', args: { terminal: address } });
    return this.terminals.get(address) ?? null;
  }

  async readScreen(
    address: string,
    options: { readonly lines: 0 }
  ): Promise<HerdrReadScreenResult> {
    this.calls.push({ method: 'terminal.read', args: { terminal: address, lines: options.lines } });
    return {
      text: this.screens.get(address) ?? '',
      complete: true,
      how: 'screen',
      why: null
    };
  }

  async attachObserve(
    address: string,
    options: {
      readonly cols: number;
      readonly rows: number;
      readonly observe: true;
      readonly resize_notifications: true;
    },
    handlers: {
      readonly onData: (chunk: string) => void;
      readonly onResize?: (cols: number, rows: number) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }> {
    this.calls.push({ method: 'terminal.attach', args: { terminal: address, ...options } });
    let set = this.observeListeners.get(address);
    if (!set) {
      set = new Set();
      this.observeListeners.set(address, set);
    }
    set.add(handlers);
    return {
      close: () => {
        set?.delete(handlers);
      }
    };
  }

  async subscribeEvents(
    address: string,
    handlers: {
      readonly onEvent: (event: HerdrCoreEvent) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }> {
    this.calls.push({ method: 'events.subscribe', args: { terminal: address } });
    let set = this.eventListeners.get(address);
    if (!set) {
      set = new Set();
      this.eventListeners.set(address, set);
    }
    set.add(handlers);
    return {
      close: () => {
        set?.delete(handlers);
      }
    };
  }

  async sendInput(
    address: string,
    text: string
  ): Promise<{ readonly started: boolean | null; readonly status: string | null; readonly turn: number }> {
    this.calls.push({ method: 'terminal.send', args: { terminal: address, text } });
    this.inputLog.get(address)?.push({ kind: 'input', payload: text });
    const term = this.terminals.get(address);
    const nextTurn = (term?.turn ?? 0) + 1;
    if (term) {
      this.terminals.set(address, { ...term, turn: nextTurn });
    }
    this.screens.set(address, `${this.screens.get(address) ?? ''}\n> ${text}`);
    for (const listener of this.observeListeners.get(address) ?? []) {
      listener.onData(`\n> ${text}`);
    }
    return { started: true, status: 'working', turn: nextTurn };
  }

  async sendKeys(
    address: string,
    keys: readonly string[]
  ): Promise<{ readonly status: string | null; readonly turn: number }> {
    this.calls.push({ method: 'terminal.keys', args: { terminal: address, keys } });
    this.inputLog.get(address)?.push({ kind: 'keys', payload: [...keys] });
    const term = this.terminals.get(address);
    return { status: term?.status?.state ?? 'idle', turn: term?.turn ?? 0 };
  }

  async interrupt(
    address: string,
    timeoutSeconds?: number
  ): Promise<{ readonly outcome: string; readonly key: string }> {
    this.calls.push({ method: 'terminal.interrupt', args: { terminal: address, timeout: timeoutSeconds } });
    this.inputLog.get(address)?.push({ kind: 'interrupt', payload: { timeoutSeconds } });
    return { outcome: 'stopped', key: 'esc' };
  }

  async resize(address: string, cols: number, rows: number): Promise<void> {
    this.calls.push({ method: 'terminal.resize', args: { terminal: address, cols, rows } });
    this.inputLog.get(address)?.push({ kind: 'resize', payload: { cols, rows } });
    const term = this.terminals.get(address);
    if (term) {
      this.terminals.set(address, { ...term, cols, rows });
    }
    for (const listener of this.observeListeners.get(address) ?? []) {
      listener.onResize?.(cols, rows);
    }
    for (const listener of this.eventListeners.get(address) ?? []) {
      listener.onEvent({ kind: 'size', terminal: address, cols, rows });
    }
  }

  async killTerminal(address: string): Promise<HerdrTerminalRecord | null> {
    this.calls.push({ method: 'terminal.kill', args: { terminal: address } });
    const term = this.terminals.get(address);
    if (!term) return null;
    const finished: HerdrTerminalRecord = {
      ...term,
      state: 'finished',
      exit_code: null,
      signal: 15,
      reason: 'killed',
      status: null
    };
    this.terminals.set(address, finished);
    for (const listener of this.observeListeners.get(address) ?? []) listener.onClose();
    this.observeListeners.delete(address);
    for (const listener of this.eventListeners.get(address) ?? []) listener.onClose();
    this.eventListeners.delete(address);
    return finished;
  }

  async removeTerminal(address: string): Promise<void> {
    this.calls.push({ method: 'terminal.rm', args: { terminal: address } });
    this.terminals.delete(address);
  }

  async stop(): Promise<void> {
    this.calls.push({ method: 'server.stop', args: {} });
    this.stopped = true;
    for (const listeners of this.observeListeners.values()) {
      for (const l of listeners) l.onClose();
    }
    this.observeListeners.clear();
    for (const listeners of this.eventListeners.values()) {
      for (const l of listeners) l.onClose();
    }
    this.eventListeners.clear();
  }

  emitData(address: string, chunk: string): void {
    for (const listener of this.observeListeners.get(address) ?? []) {
      listener.onData(chunk);
    }
  }

  markFinished(address: string, exitCode = 0, reason = 'exited'): void {
    const term = this.terminals.get(address);
    if (!term) return;
    this.terminals.set(address, {
      ...term,
      state: 'finished',
      exit_code: exitCode,
      reason,
      status: null
    });
  }
}

const tempDirs: string[] = [];
const openModules: RuntimeModule[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(root: string, name: string): string {
  const file = path.join(root, name);
  writeFileSync(file, '#!/bin/sh\necho 0.170.0\n', { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function openTestRuntime(options: {
  transport?: HerdrCoreTransport;
  herdrCoreExecutablePath?: string | null;
  leaseDisconnectGraceMs?: number;
} = {}): {
  runtime: RuntimeModule;
  db: Database.Database;
  dataRoot: string;
  workspaceDir: string;
} {
  const root = makeTempDir('wb-it-unit-');
  const dataRoot = path.join(root, 'runtime');
  const workspaceDir = path.join(root, 'workspace');
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    probeVersion: async (_exe, kind) => (kind === 'opencode' ? 'v2.2.7' : 'v0.170.0'),
    ...(options.transport === undefined ? {} : { interactiveTerminalTransport: options.transport }),
    ...(options.herdrCoreExecutablePath === undefined
      ? {}
      : { herdrCoreExecutablePath: options.herdrCoreExecutablePath }),
    ...(options.leaseDisconnectGraceMs === undefined
      ? {}
      : { interactiveTerminalLeaseGraceMs: options.leaseDisconnectGraceMs })
  });
  openModules.push(runtime);
  return { runtime, db, dataRoot, workspaceDir };
}

afterEach(async () => {
  for (const mod of openModules.splice(0)) {
    await mod.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('herdr-core framed protocol codec & isolated layout', () => {
  it('encodes and decodes DATA, CREDIT, RESIZE, and CLOSE frames across arbitrary chunk splits', () => {
    const payloadA = Buffer.from('hello world', 'utf8');
    const resizePayload = Buffer.alloc(4);
    resizePayload.writeUInt16LE(130, 0);
    resizePayload.writeUInt16LE(42, 2);
    const creditPayload = Buffer.alloc(4);
    creditPayload.writeUInt32LE(258, 0);

    const stream = Buffer.concat([
      encodeFrame(1, FRAME_DATA, payloadA),
      encodeFrame(1, FRAME_CREDIT, creditPayload),
      encodeFrame(1, FRAME_RESIZE, resizePayload),
      encodeFrame(1, FRAME_CLOSE, Buffer.alloc(0))
    ]);

    const decoder = new FrameDecoder();
    const frames = [];
    for (let i = 0; i < stream.length; i += 3) {
      frames.push(...decoder.push(stream.subarray(i, i + 3)));
    }
    expect(frames).toHaveLength(4);
    expect(frames[0]).toEqual({ channel: 1, kind: FRAME_DATA, payload: payloadA });
    expect(frames[1]!.kind).toBe(FRAME_CREDIT);
    expect(frames[1]!.payload.readUInt32LE(0)).toBe(258);
    expect(frames[2]!.kind).toBe(FRAME_RESIZE);
    expect(frames[2]!.payload.readUInt16LE(0)).toBe(130);
    expect(frames[2]!.payload.readUInt16LE(2)).toBe(42);
    expect(frames[3]).toEqual({ channel: 1, kind: FRAME_CLOSE, payload: Buffer.alloc(0) });
  });

  it('strips inherited HC_* variables, enforces short socket path, and writes notes=false', () => {
    const dataRoot = makeTempDir('wb-hc-layout-very-long-application-support-dir-');
    const layout = buildIsolatedHerdrLayout({
      dataRoot,
      instanceId: 'abcdef12-3456-4789-abcd-ef0123456789',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/fake-home',
        HC_TERMINAL_SOCKET: '/tmp/dev-personal.sock',
        HC_TERMINAL_ID: 't3j',
        HERDR_ENV: '1',
        HC_SOCKET: '/tmp/dev-hc.sock',
        HC_SESSION: 'dev-session'
      }
    });
    try {
      expect(Buffer.byteLength(layout.socketPath, 'utf8')).toBeLessThan(100);
      expect(layout.socketPath).not.toBe('/tmp/dev-hc.sock');
      expect(layout.env.HC_TERMINAL_SOCKET).toBeUndefined();
      expect(layout.env.HC_TERMINAL_ID).toBeUndefined();
      expect(layout.env.HERDR_ENV).toBeUndefined();
      expect(layout.env.HC_SOCKET).toBe(layout.socketPath);
      expect(layout.env.HC_SESSION).toMatch(/^workbench-/);
      expect(layout.env.XDG_CONFIG_HOME).toContain(path.join(dataRoot, 'herdr-core'));
      const configToml = readFileSync(
        path.join(layout.env.XDG_CONFIG_HOME!, 'herdr-core', 'config.toml'),
        'utf8'
      );
      expect(configToml).toContain('notes = false');
    } finally {
      rmSync(layout.socketDir, { recursive: true, force: true });
    }
  });
});

describe('RuntimeInteractiveTerminalService (fake Herdr Core transport)', () => {
  it('declares interactiveTerminal supported only for Codex with backend and rejects protocol adapters', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime, workspaceDir } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-bins-');
    writeFileSync(path.join(binDir, 'placeholder'), '');
    const codexExe = makeExecutable(binDir, 'codex');
    const opencodeExe = makeExecutable(binDir, 'opencode');
    const claudeExe = makeExecutable(binDir, 'claude');
    const piExe = makeExecutable(binDir, 'pi');
    const workDir = makeTempDir('wb-it-work-');

    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });
    const opencode = await runtime.installations.register({ executablePath: opencodeExe, kind: 'opencode' });
    const claude = await runtime.installations.register({ executablePath: claudeExe, kind: 'claude' });
    const pi = await runtime.installations.register({ executablePath: piExe, kind: 'pi' });

    expect(codex.capabilities.interactiveTerminal).toMatchObject({
      status: 'supported',
      reasonCode: 'codex_interactive_herdr_core'
    });
    for (const nonPty of [opencode, claude, pi]) {
      expect(nonPty.capabilities.interactiveTerminal).toMatchObject({
        status: 'unsupported',
        reasonCode: 'protocol_adapter_no_pty'
      });
      await expect(
        runtime.interactiveTerminals.create({ runtimeId: nonPty.runtimeId, directory: workDir })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'protocol_adapter_no_pty'
      });
    }
    expect(transport.calls).toHaveLength(0);
    expect(workspaceDir).toBeTruthy();
  });

  it('observes passively with lines=0 and observe=true without input or resize, and enforces single-writer lease fencing', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport, leaseDisconnectGraceMs: 50 });
    const binDir = makeTempDir('wb-it-bins-');
    const workDir = makeTempDir('wb-it-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const created = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir,
      cols: 100,
      rows: 30
    });
    expect(created.generation).toBe(1);
    expect(created.state).toBe('live');
    expect(created.control).toBeNull();
    expect(created.cols).toBe(100);
    expect(created.rows).toBe(30);

    const runCall = transport.calls.find((c) => c.method === 'terminal.run')!.args as HerdrRunTerminalParams;
    expect(runCall.argv).toEqual([codex.executablePath, '--no-daemon']);
    expect(runCall.keep).toBe(false);
    expect(runCall.no_parent).toBe(true);
    expect(runCall.no_notify).toBe(true);
    expect(runCall.labels?.['workbench.terminal_id']).toBe(created.terminalId);
    expect(runCall.labels?.['workbench.generation']).toBe('1');

    // Passive screen read strictly uses lines=0
    const screen = await runtime.interactiveTerminals.readScreen(created.terminalId);
    expect(screen.text).toContain('CODEX READY');
    const readCall = transport.calls.find((c) => c.method === 'terminal.read')!.args as { lines: number };
    expect(readCall.lines).toBe(0);

    // Two passive observers: zero input, zero resize
    const tab1Events: InteractiveTerminalEvent[] = [];
    const tab2Events: InteractiveTerminalEvent[] = [];
    const unsub1 = await runtime.interactiveTerminals.subscribe(created.terminalId, {
      viewerId: 'tab-1',
      onEvent: (ev) => tab1Events.push(ev)
    });
    const unsub2 = await runtime.interactiveTerminals.subscribe(created.terminalId, {
      viewerId: 'tab-2',
      onEvent: (ev) => tab2Events.push(ev)
    });

    const attachCalls = transport.calls.filter((c) => c.method === 'terminal.attach');
    expect(attachCalls.length).toBeGreaterThanOrEqual(1);
    for (const c of attachCalls) {
      expect(c.args).toMatchObject({ observe: true, resize_notifications: true });
    }
    expect(transport.inputLog.get(created.identity.address)).toEqual([]);
    expect(tab1Events[0]?.type).toBe('snapshot');
    expect(tab2Events[0]?.type).toBe('snapshot');

    // Uncontrolled write rejected with 403 terminal_control_required, 0 bytes written
    await expect(
      runtime.interactiveTerminals.sendInput(created.terminalId, {
        generation: 1,
        leaseId: randomUUID(),
        viewerId: 'tab-1',
        operationId: randomUUID(),
        text: 'should not write'
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_control_required' });
    expect(transport.inputLog.get(created.identity.address)).toEqual([]);

    // Explicit takeover by tab-1; tab-2 cannot silently steal
    const acquired1 = await runtime.interactiveTerminals.acquireControl(created.terminalId, {
      viewerId: 'tab-1',
      generation: 1
    });
    expect(acquired1.control?.viewerId).toBe('tab-1');
    const lease1 = acquired1.control!.leaseId;

    await expect(
      runtime.interactiveTerminals.acquireControl(created.terminalId, {
        viewerId: 'tab-2',
        generation: 1
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_control_held' });

    // Controlled write + operationId idempotency + conflict
    const opInput = randomUUID();
    const receipt1 = await runtime.interactiveTerminals.sendInput(created.terminalId, {
      generation: 1,
      leaseId: lease1,
      viewerId: 'tab-1',
      operationId: opInput,
      text: 'status'
    });
    const receipt1Replay = await runtime.interactiveTerminals.sendInput(created.terminalId, {
      generation: 1,
      leaseId: lease1,
      viewerId: 'tab-1',
      operationId: opInput,
      text: 'status'
    });
    expect(receipt1Replay).toEqual(receipt1);
    expect(transport.inputLog.get(created.identity.address)).toHaveLength(1);

    await expect(
      runtime.interactiveTerminals.sendInput(created.terminalId, {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: opInput,
        text: 'different-text'
      })
    ).rejects.toMatchObject({ reasonCode: 'operation_conflict' });
    expect(transport.inputLog.get(created.identity.address)).toHaveLength(1);

    // Explicit keys, interrupt, resize work for controller
    await runtime.interactiveTerminals.sendKeys(created.terminalId, {
      generation: 1,
      leaseId: lease1,
      viewerId: 'tab-1',
      operationId: randomUUID(),
      keys: ['esc']
    });
    await runtime.interactiveTerminals.resize(created.terminalId, {
      generation: 1,
      leaseId: lease1,
      viewerId: 'tab-1',
      operationId: randomUUID(),
      cols: 120,
      rows: 40
    });
    expect((await runtime.interactiveTerminals.get(created.terminalId)).cols).toBe(120);

    // Release control -> tab-2 takes over -> stale lease1 rejected with 409 terminal_lease_expired
    const released = await runtime.interactiveTerminals.releaseControl(created.terminalId, {
      viewerId: 'tab-1',
      leaseId: lease1,
      generation: 1
    });
    expect(released.control).toBeNull();

    const acquired2 = await runtime.interactiveTerminals.acquireControl(created.terminalId, {
      viewerId: 'tab-2',
      generation: 1
    });
    expect(acquired2.control?.viewerId).toBe('tab-2');
    const countBeforeStale = transport.inputLog.get(created.identity.address)!.length;

    await expect(
      runtime.interactiveTerminals.sendInput(created.terminalId, {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: randomUUID(),
        text: 'late-from-tab-1'
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_lease_expired' });
    expect(transport.inputLog.get(created.identity.address)).toHaveLength(countBeforeStale);

    // SSE disconnect grace auto-releases control without killing process
    unsub2();
    await new Promise((r) => setTimeout(r, 120));
    const afterDisconnect = await runtime.interactiveTerminals.get(created.terminalId);
    expect(afterDisconnect.control).toBeNull();
    expect(afterDisconnect.state).toBe('live');
    expect(transport.terminals.get(created.identity.address)?.state).toBe('live');

    unsub1();
  });

  it('fences recreate generation transitions and live identity checks so late inputs deliver 0 bytes to next-gen', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-bins-');
    const workDir = makeTempDir('wb-it-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const gen1 = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const acquired1 = await runtime.interactiveTerminals.acquireControl(gen1.terminalId, {
      viewerId: 'tab-1',
      generation: 1
    });
    const lease1 = acquired1.control!.leaseId;

    // Recreate to generation 2
    const recreateOp = randomUUID();
    const gen2 = await runtime.interactiveTerminals.recreate(gen1.terminalId, {
      expectedGeneration: 1,
      operationId: recreateOp
    });
    expect(gen2.generation).toBe(2);
    expect(gen2.control).toBeNull();
    expect(gen2.identity.address).not.toBe(gen1.identity.address);
    expect(gen2.identity.pid).not.toBe(gen1.identity.pid);

    // Idempotent recreate replay returns gen2 without spawning gen3
    const gen2Replay = await runtime.interactiveTerminals.recreate(gen1.terminalId, {
      expectedGeneration: 1,
      operationId: recreateOp
    });
    expect(gen2Replay.generation).toBe(2);
    expect(gen2Replay.identity.address).toBe(gen2.identity.address);

    // Late write with gen1 + lease1 rejected with 409 terminal_generation_mismatch, 0 bytes to gen2
    await expect(
      runtime.interactiveTerminals.sendInput(gen1.terminalId, {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: randomUUID(),
        text: 'late-gen1-payload'
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_generation_mismatch' });
    expect(transport.inputLog.get(gen2.identity.address)).toEqual([]);

    // Acquire gen2, then native process exits -> live terminal.get catches it before write
    const acquired2 = await runtime.interactiveTerminals.acquireControl(gen1.terminalId, {
      viewerId: 'tab-2',
      generation: 2
    });
    transport.markFinished(gen2.identity.address, 0, 'exited');

    await expect(
      runtime.interactiveTerminals.sendKeys(gen1.terminalId, {
        generation: 2,
        leaseId: acquired2.control!.leaseId,
        viewerId: 'tab-2',
        operationId: randomUUID(),
        keys: ['enter']
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_not_live' });
    expect(transport.inputLog.get(gen2.identity.address)).toEqual([]);
    const finalSnap = await runtime.interactiveTerminals.get(gen1.terminalId);
    expect(finalSnap.state).toBe('finished');
    expect(finalSnap.control).toBeNull();

    // RuntimeModule.close() cleans up live terminals and stops isolated core
    const gen3 = await runtime.interactiveTerminals.recreate(gen1.terminalId, {
      expectedGeneration: 2,
      operationId: randomUUID()
    });
    expect(gen3.state).toBe('live');
    await runtime.close();
    expect(transport.stopped).toBe(true);
    expect(transport.terminals.size).toBe(0);
    await expect(
      runtime.interactiveTerminals.create({ runtimeId: codex.runtimeId, directory: workDir })
    ).rejects.toBeInstanceOf(RuntimeModuleError);
  });

  it('preserves lease on fast SSE reconnect, keeps headless leases until explicit release, and marks Codex unsupported without backend', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport, leaseDisconnectGraceMs: 80 });
    const binDir = makeTempDir('wb-it-bins-');
    const workDir = makeTempDir('wb-it-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const created = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });

    // Headless caller (never opened SSE) retains lease beyond grace window
    const headlessAcq = await runtime.interactiveTerminals.acquireControl(created.terminalId, {
      viewerId: 'headless-1',
      generation: 1
    });
    await new Promise((r) => setTimeout(r, 120));
    expect((await runtime.interactiveTerminals.get(created.terminalId)).control?.leaseId).toBe(
      headlessAcq.control!.leaseId
    );
    await runtime.interactiveTerminals.releaseControl(created.terminalId, {
      viewerId: 'headless-1',
      leaseId: headlessAcq.control!.leaseId,
      generation: 1
    });

    // SSE viewer reconnects inside grace window -> keeps exact same lease
    const unsub1 = await runtime.interactiveTerminals.subscribe(created.terminalId, {
      viewerId: 'tab-fast',
      onEvent: () => undefined
    });
    const sseAcq = await runtime.interactiveTerminals.acquireControl(created.terminalId, {
      viewerId: 'tab-fast',
      generation: 1
    });
    unsub1();
    await new Promise((r) => setTimeout(r, 20));
    const unsub2 = await runtime.interactiveTerminals.subscribe(created.terminalId, {
      viewerId: 'tab-fast',
      onEvent: () => undefined
    });
    await new Promise((r) => setTimeout(r, 120));
    expect((await runtime.interactiveTerminals.get(created.terminalId)).control?.leaseId).toBe(
      sseAcq.control!.leaseId
    );
    unsub2();

    // Runtime without Herdr Core executable marks Codex interactiveTerminal unsupported
    const noBackend = openTestRuntime({ herdrCoreExecutablePath: null });
    const codexNoBackend = await noBackend.runtime.installations.register({
      executablePath: codexExe,
      kind: 'codex'
    });
    expect(codexNoBackend.capabilities.interactiveTerminal).toMatchObject({
      status: 'unsupported',
      reasonCode: 'interactive_terminal_backend_unavailable'
    });
    await expect(
      noBackend.runtime.interactiveTerminals.create({
        runtimeId: codexNoBackend.runtimeId,
        directory: workDir
      })
    ).rejects.toMatchObject({ reasonCode: 'interactive_terminal_backend_unavailable' });
  });

  it('F01/F02: verifies full native identity before read/attach/kill/rm and refuses silent teardown failure', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime, db } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-f01-bins-');
    const workDir = makeTempDir('wb-it-f01-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const gen1 = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const addr = gen1.identity.address;

    // Simulate Core restart reusing address "t1" with a new coreId and pid
    transport.coreId = 'new-restarted-core-id-002';
    const foreignRecord: HerdrTerminalRecord = {
      ...transport.terminals.get(addr)!,
      pid: 99999,
      created_ms: gen1.identity.createdMs + 50_000
    };
    transport.terminals.set(addr, foreignRecord);
    transport.screens.set(addr, 'FOREIGN TERMINAL SECRET');

    const callsBefore = transport.calls.length;
    await expect(runtime.interactiveTerminals.readScreen(gen1.terminalId)).rejects.toMatchObject({
      reasonCode: 'terminal_not_live'
    });
    const callsAfterRead = transport.calls.slice(callsBefore);
    expect(callsAfterRead.some((c) => c.method === 'terminal.read')).toBe(false);

    // Closing stale terminal must NOT kill/rm the foreign terminal at reused address t1
    const closed = await runtime.interactiveTerminals.closeTerminal(gen1.terminalId);
    expect(closed.state).toBe('closed');
    expect(transport.terminals.get(addr)?.pid).toBe(99999);
    expect(transport.calls.slice(callsBefore).some((c) => c.method === 'terminal.kill')).toBe(false);
    expect(transport.calls.slice(callsBefore).some((c) => c.method === 'terminal.rm')).toBe(false);

    // F02: kill failure during recreate or close must NOT swallow error, start gen2, or mark closed
    const term2 = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const origKill = transport.killTerminal.bind(transport);
    transport.killTerminal = async () => {
      throw new RuntimeModuleError('runtime_unavailable', 'injected kill error', 'herdr_core_unavailable');
    };
    await expect(
      runtime.interactiveTerminals.recreate(term2.terminalId, {
        expectedGeneration: 1,
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    expect((await runtime.interactiveTerminals.get(term2.terminalId)).generation).toBe(1);

    await expect(runtime.interactiveTerminals.closeTerminal(term2.terminalId)).rejects.toMatchObject({
      reasonCode: 'herdr_core_unavailable'
    });
    expect((await runtime.interactiveTerminals.get(term2.terminalId)).state).toBe('live');

    transport.killTerminal = origKill;

    // F04 schema hygiene: redundant operations index removed
    const idx = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='runtime_interactive_terminal_operations_terminal'"
      )
      .get();
    expect(idx).toBeUndefined();
  });

  it('F04/F10: reserves global operationId before side effects, blocks ambiguous retries, and hashes stable recreate args', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-f04-bins-');
    const workDir = makeTempDir('wb-it-f04-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    // Concurrent create with same operationId must runTerminal only once
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const origRun = transport.runTerminal.bind(transport);
    let runCount = 0;
    transport.runTerminal = async (params) => {
      runCount += 1;
      if (runCount === 1) await runGate;
      return origRun(params);
    };
    const createOp = randomUUID();
    const p1 = runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir,
      operationId: createOp
    });
    await new Promise((r) => setTimeout(r, 15));
    await expect(
      runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir,
        operationId: createOp
      })
    ).rejects.toMatchObject({ reasonCode: 'operation_in_progress' });
    releaseRun();
    const term1 = await p1;
    expect(runCount).toBe(1);
    transport.runTerminal = origRun;

    const term2 = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const acq1 = await runtime.interactiveTerminals.acquireControl(term1.terminalId, {
      viewerId: 'v1',
      generation: 1
    });
    const acq2 = await runtime.interactiveTerminals.acquireControl(term2.terminalId, {
      viewerId: 'v2',
      generation: 1
    });

    // Cross-terminal concurrent write with same operationId: second gets 409 operation_conflict with 0 bytes to term2
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const origSend = transport.sendInput.bind(transport);
    let gatedOnce = false;
    transport.sendInput = async (address, text) => {
      if (!gatedOnce) {
        gatedOnce = true;
        await sendGate;
      }
      return origSend(address, text);
    };
    const sharedOp = randomUUID();
    const w1 = runtime.interactiveTerminals.sendInput(term1.terminalId, {
      generation: 1,
      leaseId: acq1.control!.leaseId,
      viewerId: 'v1',
      operationId: sharedOp,
      text: 'msg-1'
    });
    await new Promise((r) => setTimeout(r, 15));
    await expect(
      runtime.interactiveTerminals.sendInput(term2.terminalId, {
        generation: 1,
        leaseId: acq2.control!.leaseId,
        viewerId: 'v2',
        operationId: sharedOp,
        text: 'msg-2'
      })
    ).rejects.toMatchObject({ reasonCode: 'operation_conflict' });
    expect(transport.inputLog.get(term2.identity.address)).toEqual([]);
    releaseSend();
    await w1;

    // Ambiguous RPC failure after native send blocks blind retry with 409 terminal_operation_ambiguous (0 second write)
    let ambiguousAttempts = 0;
    transport.sendInput = async () => {
      ambiguousAttempts += 1;
      throw new RuntimeModuleError('runtime_unavailable', 'rpc timed out', 'herdr_core_unavailable');
    };
    const ambOp = randomUUID();
    await expect(
      runtime.interactiveTerminals.sendInput(term1.terminalId, {
        generation: 1,
        leaseId: acq1.control!.leaseId,
        viewerId: 'v1',
        operationId: ambOp,
        text: 'lost-ack'
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    await expect(
      runtime.interactiveTerminals.sendInput(term1.terminalId, {
        generation: 1,
        leaseId: acq1.control!.leaseId,
        viewerId: 'v1',
        operationId: ambOp,
        text: 'lost-ack'
      })
    ).rejects.toMatchObject({ reasonCode: 'terminal_operation_ambiguous' });
    expect(ambiguousAttempts).toBe(1);
    transport.sendInput = origSend;

    // F10: recreate omitting cols/rows remains idempotent even after gen 2 is resized
    const recOp = randomUUID();
    const gen2 = await runtime.interactiveTerminals.recreate(term1.terminalId, {
      expectedGeneration: 1,
      operationId: recOp
    });
    const acqGen2 = await runtime.interactiveTerminals.acquireControl(term1.terminalId, {
      viewerId: 'v1',
      generation: 2
    });
    await runtime.interactiveTerminals.resize(term1.terminalId, {
      generation: 2,
      leaseId: acqGen2.control!.leaseId,
      viewerId: 'v1',
      operationId: randomUUID(),
      cols: 140,
      rows: 45
    });
    const recReplay = await runtime.interactiveTerminals.recreate(term1.terminalId, {
      expectedGeneration: 1,
      operationId: recOp
    });
    expect(recReplay.generation).toBe(2);
    expect(recReplay.identity.address).toBe(gen2.identity.address);
  });

  it('F05/F06/F07/F09: drains in-flight create on dispose, guarantees SSE monotonic same-gen snapshot & dead-upstream close, preserves disconnect grace on non-SSE acquire, and rejects directories/protocol adapters without hc', async () => {
    // F09: executable directory must NOT count as hc binary, and protocol adapters still return 409 protocol_adapter_no_pty without hc
    const fakeHcDir = makeTempDir('wb-it-fake-hc-dir-');
    chmodSync(fakeHcDir, 0o755);
    expect(resolveHerdrCoreExecutable(fakeHcDir)).toBeNull();

    const noBackend = openTestRuntime({ herdrCoreExecutablePath: null });
    const binDir = makeTempDir('wb-it-f09-bins-');
    const workDir = makeTempDir('wb-it-f09-work-');
    const opencodeExe = makeExecutable(binDir, 'opencode');
    const codexExe = makeExecutable(binDir, 'codex');
    const opencode = await noBackend.runtime.installations.register({
      executablePath: opencodeExe,
      kind: 'opencode'
    });
    await expect(
      noBackend.runtime.interactiveTerminals.create({
        runtimeId: opencode.runtimeId,
        directory: workDir
      })
    ).rejects.toMatchObject({ reasonCode: 'protocol_adapter_no_pty' });
    await expect(
      noBackend.runtime.interactiveTerminals.create({
        runtimeId: randomUUID(),
        directory: workDir
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_not_registered' });

    // F07: retrying acquireControl without active SSE must NOT cancel pending disconnect grace timer
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport, leaseDisconnectGraceMs: 70 });
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });
    const term = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const unsubV1 = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'v1',
      onEvent: () => undefined
    });
    await runtime.interactiveTerminals.acquireControl(term.terminalId, {
      viewerId: 'v1',
      generation: 1
    });
    unsubV1();
    await new Promise((r) => setTimeout(r, 20));
    // Retry acquireControl with NO active SSE -> timer must still fire!
    await runtime.interactiveTerminals.acquireControl(term.terminalId, {
      viewerId: 'v1',
      generation: 1
    });
    await new Promise((r) => setTimeout(r, 90));
    expect((await runtime.interactiveTerminals.get(term.terminalId)).control).toBeNull();

    // F06: SSE first-frame sequence strictly precedes buffered events and dead upstream closes subscriber + re-establishes on next subscribe
    const events: InteractiveTerminalEvent[] = [];
    let closedByUpstream = false;
    const origRead = transport.readScreen.bind(transport);
    transport.readScreen = async (address, opts) => {
      // Emit live output while readScreen is in flight
      transport.emitData(address, 'during-read');
      return origRead(address, opts);
    };
    const unsubObs = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'obs-1',
      onEvent: (ev) => events.push(ev),
      onClose: () => {
        closedByUpstream = true;
      }
    });
    transport.readScreen = origRead;
    expect(events[0]?.type).toBe('snapshot');
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.sequence).toBeGreaterThan(events[i - 1]!.sequence);
      expect(events[i]!.generation).toBe(events[0]!.generation);
    }
    // Drop upstream attach unexpectedly -> subscriber closes and next subscribe re-attaches fresh upstream
    const attachCountBeforeDrop = transport.calls.filter((c) => c.method === 'terminal.attach').length;
    for (const listener of [...(transport.observeListeners.get(term.identity.address) ?? [])]) {
      listener.onClose();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(closedByUpstream).toBe(true);
    unsubObs();

    const unsubObs2 = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'obs-2',
      onEvent: () => undefined
    });
    const attachCountAfterReopen = transport.calls.filter((c) => c.method === 'terminal.attach').length;
    expect(attachCountAfterReopen).toBeGreaterThan(attachCountBeforeDrop);
    unsubObs2();

    // F05: in-flight create during dispose() must clean up spawned terminal and not persist live row
    let releaseSlowRun!: () => void;
    const slowRunGate = new Promise<void>((resolve) => {
      releaseSlowRun = resolve;
    });
    const origRun = transport.runTerminal.bind(transport);
    transport.runTerminal = async (params) => {
      await slowRunGate;
      return origRun(params);
    };
    const slowCreate = runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    await new Promise((r) => setTimeout(r, 20));
    const closePromise = runtime.close();
    releaseSlowRun();
    await expect(slowCreate).rejects.toBeInstanceOf(RuntimeModuleError);
    await closePromise;
    expect(transport.terminals.size).toBe(0);
    expect(transport.stopped).toBe(true);
  });

  it('F03/F08: rejects hanging/EOF streaming handshakes promptly and preserves multi-byte UTF-8 across socket chunks', async () => {
    const tmpDir = makeTempDir('wb-it-sock-');
    const sockPath = path.join(tmpDir, 'mock.sock');
    let mode: 'eof_immediate' | 'eof_after_hello' | 'hang' | 'utf8_chunks' = 'eof_immediate';
    const serverSockets = new Set<net.Socket>();

    const writeChunkedMidUtf8 = (socket: net.Socket, payload: Buffer, marker: string) => {
      const markerIndex = payload.indexOf(Buffer.from(marker, 'utf8'));
      // Split right inside 3-byte Chinese UTF-8 characters (offset +1, +2, +4, +5 bytes into the UTF-8 string).
      const cuts = [
        markerIndex + 1,
        markerIndex + 2,
        markerIndex + 4,
        markerIndex + 5,
        markerIndex + 7,
        payload.length
      ];
      let prev = 0;
      const chunks: Buffer[] = [];
      for (const cut of cuts) {
        if (cut > prev && cut <= payload.length) {
          chunks.push(payload.subarray(prev, cut));
          prev = cut;
        }
      }
      let idx = 0;
      const step = () => {
        if (socket.destroyed || idx >= chunks.length) return;
        socket.write(chunks[idx]!);
        idx += 1;
        if (idx < chunks.length) setTimeout(step, 5);
      };
      step();
    };

    const server = net.createServer((socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      socket.on('error', () => undefined);
      if (mode === 'eof_immediate') {
        socket.end();
        return;
      }
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (mode === 'hang') return;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string };
        buf = buf.slice(nl + 1);
        if (mode === 'eof_after_hello') {
          if (req.method === 'hello') {
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: { core: { id: 'mock-core', name: 'm' }, framed: true, generation: 1, version: '0.1.23', methods: [], features: [] }
              }) + '\n'
            );
            setTimeout(() => {
              if (!socket.destroyed) socket.end();
            }, 10);
          } else {
            socket.end();
          }
          return;
        }
        if (mode === 'utf8_chunks') {
          if (req.method === 'terminal.read') {
            const payload = Buffer.from(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: { text: '你好世界-UTF8', complete: true, how: 'screen', why: null }
              }) + '\n',
              'utf8'
            );
            writeChunkedMidUtf8(socket, payload, '你好世界');
          } else if (req.method === 'events.subscribe') {
            socket.write(
              JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { seq: 1, terminals: [] } }) + '\n'
            );
            const evLine = Buffer.from(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'event',
                params: { kind: 'status', terminal: 't1', status: { state: 'working', msg: '你好世界-事件' } }
              }) + '\n',
              'utf8'
            );
            setTimeout(() => writeChunkedMidUtf8(socket, evLine, '你好世界'), 10);
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const transport = new IsolatedHerdrCoreTransport({
        executablePath: '/bin/sh',
        dataRoot: tmpDir,
        rpcTimeoutMs: 250,
        prestartedForTest: {
          coreId: 'mock-core',
          pid: process.pid,
          socketPath: sockPath,
          socketDir: tmpDir
        }
      });

      mode = 'eof_immediate';
      await expect(
        transport.attachObserve(
          't1',
          { cols: 80, rows: 24, observe: true, resize_notifications: true },
          { onData: () => undefined, onClose: () => undefined }
        )
      ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
      await expect(
        transport.subscribeEvents('t1', { onEvent: () => undefined, onClose: () => undefined })
      ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
      await expect(transport.resize('t1', 90, 30)).rejects.toMatchObject({
        reasonCode: 'herdr_core_unavailable'
      });

      mode = 'eof_after_hello';
      await expect(
        transport.attachObserve(
          't1',
          { cols: 80, rows: 24, observe: true, resize_notifications: true },
          { onData: () => undefined, onClose: () => undefined }
        )
      ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
      await expect(transport.resize('t1', 90, 30)).rejects.toMatchObject({
        reasonCode: 'herdr_core_unavailable'
      });

      mode = 'hang';
      await expect(
        transport.attachObserve(
          't1',
          { cols: 80, rows: 24, observe: true, resize_notifications: true },
          { onData: () => undefined, onClose: () => undefined }
        )
      ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
      await expect(
        transport.subscribeEvents('t1', { onEvent: () => undefined, onClose: () => undefined })
      ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
      await expect(transport.resize('t1', 90, 30)).rejects.toMatchObject({
        reasonCode: 'herdr_core_unavailable'
      });

      // F08: multi-byte Chinese UTF-8 split mid-character across socket chunks decoded with zero U+FFFD
      mode = 'utf8_chunks';
      const screen = await transport.readScreen('t1', { lines: 0 });
      expect(screen.text).toBe('你好世界-UTF8');
      expect(screen.text).not.toContain('\uFFFD');

      const receivedEvents: HerdrCoreEvent[] = [];
      const evSub = await transport.subscribeEvents('t1', {
        onEvent: (ev) => receivedEvents.push(ev),
        onClose: () => undefined
      });
      await new Promise((r) => setTimeout(r, 120));
      evSub.close();
      expect(receivedEvents.some((ev) => ev.status?.msg === '你好世界-事件')).toBe(true);
    } finally {
      for (const sock of [...serverSockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('F01/F02/F06 extra: converges cold-restart rows without starting Core, preserves socketDir on unconfirmed stop(), and resamples same-generation SSE snapshot across concurrent recreate', async () => {
    // 1. F01 cold restart: fresh RuntimeModule over existing SQLite DB with unstarted transport
    const transport1 = new FakeHerdrCoreTransport();
    const { runtime: runtime1, db, dataRoot } = openTestRuntime({ transport: transport1 });
    const binDir = makeTempDir('wb-it-extra-bins-');
    const workDir = makeTempDir('wb-it-extra-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime1.installations.register({ executablePath: codexExe, kind: 'codex' });
    const historical = await runtime1.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });

    const coldTransport = new FakeHerdrCoreTransport();
    const coldRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      interactiveTerminalTransport: coldTransport
    });
    openModules.push(coldRuntime);

    await expect(
      coldRuntime.interactiveTerminals.readScreen(historical.terminalId)
    ).rejects.toMatchObject({ reasonCode: 'terminal_not_live' });
    expect((await coldRuntime.interactiveTerminals.get(historical.terminalId)).state).toBe('finished');
    expect(coldTransport.calls).toHaveLength(0);

    const closedHistorical = await coldRuntime.interactiveTerminals.closeTerminal(historical.terminalId);
    expect(closedHistorical.state).toBe('closed');
    expect(coldTransport.calls).toHaveLength(0);

    // 2. F02 IsolatedHerdrCoreTransport.stop() with unconfirmed/unknown tracked PID must reject and preserve socketDir
    const stopTmp = makeTempDir('wb-it-stop-unconfirmed-');
    const stopSockDir = path.join(stopTmp, 'sockdir');
    mkdirSync(stopSockDir, { recursive: true });
    const unconfirmedTransport = new IsolatedHerdrCoreTransport({
      executablePath: '/bin/sh',
      dataRoot: stopTmp,
      shutdownGraceMs: 40,
      shutdownTimeoutMs: 80,
      observeProcessImpl: async () => ({ status: 'unknown', error: 'eperm' }),
      prestartedForTest: {
        coreId: 'mock-unconfirmed-core',
        pid: 999_999,
        socketPath: path.join(stopSockDir, 'core.sock'),
        socketDir: stopSockDir,
        trackedPids: [{ pid: 999_999 }]
      }
    });
    await expect(unconfirmedTransport.stop()).rejects.toMatchObject({
      reasonCode: 'herdr_core_unavailable'
    });
    expect(existsSync(stopSockDir)).toBe(true);

    // 3. F06 concurrent recreate during subscribe() readScreen yields consistent generation-2 (snapshot, screen)
    const liveTerm = await runtime1.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const origRead = transport1.readScreen.bind(transport1);
    let triggeredRecreate = false;
    transport1.readScreen = async (address, opts) => {
      if (!triggeredRecreate && address === liveTerm.identity.address) {
        triggeredRecreate = true;
        await runtime1.interactiveTerminals.recreate(liveTerm.terminalId, {
          expectedGeneration: 1,
          operationId: randomUUID()
        });
      }
      return origRead(address, opts);
    };
    const subEvents: InteractiveTerminalEvent[] = [];
    const unsub = await runtime1.interactiveTerminals.subscribe(liveTerm.terminalId, {
      viewerId: 'race-viewer',
      onEvent: (ev) => subEvents.push(ev)
    });
    transport1.readScreen = origRead;
    unsub();

    const first = subEvents[0];
    expect(first?.type).toBe('snapshot');
    if (first?.type === 'snapshot') {
      expect(first.generation).toBe(2);
      expect(first.snapshot.generation).toBe(2);
      expect(first.screen.generation).toBe(2);
      expect(first.screen.text).toContain(first.snapshot.identity.address);
    }
  });

  it('R2-F01: re-verifies 4-tuple across awaits, refuses bare-address cleanup on invalid pid, and converges first-discovered mismatched live rows to finished', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime, db } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-r2f01-bins-');
    const workDir = makeTempDir('wb-it-r2f01-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    // Sub-item A: address reused between attachObserve and subscribeEvents must close attach and skip subscribeEvents
    const termA = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const origAttach = transport.attachObserve.bind(transport);
    let attachClosed = false;
    transport.attachObserve = async (address, opts, handlers) => {
      const handle = await origAttach(address, opts, handlers);
      // Address reused by a foreign terminal before subscribeEvents runs
      transport.terminals.set(address, {
        ...transport.terminals.get(address)!,
        pid: 88881,
        created_ms: termA.identity.createdMs + 99_999
      });
      return {
        close: () => {
          attachClosed = true;
          handle.close();
        }
      };
    };
    const callsBeforeSub = transport.calls.length;
    const unsubA = await runtime.interactiveTerminals.subscribe(termA.terminalId, {
      viewerId: 'v-a',
      onEvent: () => undefined
    });
    transport.attachObserve = origAttach;
    unsubA();
    expect(attachClosed).toBe(true);
    expect(
      transport.calls.slice(callsBeforeSub).some((c) => c.method === 'events.subscribe')
    ).toBe(false);

    // Sub-item B: address reused between killTerminal and removeTerminal must NOT call removeTerminal
    const termB = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const origKill = transport.killTerminal.bind(transport);
    transport.killTerminal = async (address) => {
      const killed = await origKill(address);
      transport.terminals.set(address, {
        ...killed!,
        state: 'live',
        pid: 88882,
        created_ms: termB.identity.createdMs + 88_888
      });
      return killed;
    };
    const callsBeforeCloseB = transport.calls.length;
    await runtime.interactiveTerminals.closeTerminal(termB.terminalId);
    transport.killTerminal = origKill;
    expect(
      transport.calls.slice(callsBeforeCloseB).some((c) => c.method === 'terminal.rm')
    ).toBe(false);
    expect(transport.terminals.get(termB.identity.address)?.pid).toBe(88882);

    // Sub-item C: invalid pid from runTerminal must NOT call killTerminal/removeTerminal on bare address
    const origRun = transport.runTerminal.bind(transport);
    transport.runTerminal = async (params) => {
      const rec = await origRun(params);
      return { ...rec, pid: null };
    };
    const callsBeforeBadPid = transport.calls.length;
    await expect(
      runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    transport.runTerminal = origRun;
    const badPidCalls = transport.calls.slice(callsBeforeBadPid);
    expect(badPidCalls.some((c) => c.method === 'terminal.kill')).toBe(false);
    expect(badPidCalls.some((c) => c.method === 'terminal.rm')).toBe(false);

    // Sub-item D: first discovery of mismatched live row in closeTerminal and dispose() converges ONLY to finished
    const termC = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const termD = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    transport.coreId = 'restarted-core-r2-f01';
    const callsBeforeDirectClose = transport.calls.length;
    const convergedC = await runtime.interactiveTerminals.closeTerminal(termC.terminalId);
    expect(convergedC.state).toBe('finished');
    expect(convergedC.closedAt).toBeNull();
    expect(transport.calls.slice(callsBeforeDirectClose).some((c) => c.method === 'terminal.kill')).toBe(false);
    expect(transport.calls.slice(callsBeforeDirectClose).some((c) => c.method === 'terminal.rm')).toBe(false);

    // Explicit second closeTerminal on now-finished row transitions cleanly to closed
    const closedC = await runtime.interactiveTerminals.closeTerminal(termC.terminalId);
    expect(closedC.state).toBe('closed');
    expect(closedC.closedAt).not.toBeNull();

    // dispose() on still-live mismatched termD must converge ONLY to finished (closed_at IS NULL)
    await runtime.close();
    const rowD = db
      .prepare('SELECT state, closed_at FROM runtime_interactive_terminals WHERE terminal_id = ?')
      .get(termD.terminalId) as { state: string; closed_at: string | null };
    expect(rowD.state).toBe('finished');
    expect(rowD.closed_at).toBeNull();
  });

  it('R2-F02: keeps PID exit proof across retries after removeTerminal and tracks reused numeric PIDs by startTicks', async () => {
    // Sub-item A: after rm succeeds but verifyProcessExited returns false, retries must NOT skip verifyProcessExited
    const transport = new FakeHerdrCoreTransport();
    let pidExited = false;
    let verifyCalls = 0;
    (transport as HerdrCoreTransport & { verifyProcessExited: (pid: number) => Promise<boolean> }).verifyProcessExited =
      async () => {
        verifyCalls += 1;
        return pidExited;
      };
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-r2f02-bins-');
    const workDir = makeTempDir('wb-it-r2f02-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const term = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    await expect(runtime.interactiveTerminals.closeTerminal(term.terminalId)).rejects.toMatchObject({
      reasonCode: 'herdr_core_unavailable'
    });
    // Native record was removed by rm, so terminal.get now returns null
    expect(transport.terminals.get(term.identity.address)).toBeUndefined();
    expect(verifyCalls).toBe(1);

    // Retry closeTerminal and recreate with new opId while PID still unconfirmed: must NOT succeed!
    await expect(runtime.interactiveTerminals.closeTerminal(term.terminalId)).rejects.toMatchObject({
      reasonCode: 'herdr_core_unavailable'
    });
    expect(verifyCalls).toBe(2);
    expect((await runtime.interactiveTerminals.get(term.terminalId)).state).toBe('live');

    await expect(
      runtime.interactiveTerminals.recreate(term.terminalId, {
        expectedGeneration: 1,
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    expect(verifyCalls).toBe(3);
    expect((await runtime.interactiveTerminals.get(term.terminalId)).generation).toBe(1);

    // Once PID exit is confirmed, closeTerminal completes cleanly
    pidExited = true;
    const closed = await runtime.interactiveTerminals.closeTerminal(term.terminalId);
    expect(closed.state).toBe('closed');
    expect(verifyCalls).toBe(4);

    // Sub-item B: IsolatedHerdrCoreTransport.#trackPid updates generation when numeric PID is reused
    const tmpDir = makeTempDir('wb-it-r2f02-pidreuse-');
    const sockPath = path.join(tmpDir, 'mock.sock');
    let runSeq = 0;
    const serverSockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      socket.on('error', () => undefined);
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string };
          buf = buf.slice(nl + 1);
          if (req.method === 'terminal.run') {
            runSeq += 1;
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  address: `t${runSeq}`,
                  argv: ['/bin/codex', '--no-daemon'],
                  cwd: workDir,
                  state: 'live',
                  pid: 77777,
                  created_ms: 1_700_000_000_000 + runSeq * 1_000,
                  cols: 80,
                  rows: 24,
                  screen: 'exact',
                  labels: {}
                }
              }) + '\n'
            );
          } else if (req.method === 'server.status') {
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: { core: { id: 'mock-reuse-core' }, pid: 77770, holders: [] }
              }) + '\n'
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      let phase: 'run1' | 'run2' | 'verify' = 'run1';
      const reusedTransport = new IsolatedHerdrCoreTransport({
        executablePath: '/bin/sh',
        dataRoot: tmpDir,
        shutdownGraceMs: 40,
        shutdownTimeoutMs: 80,
        observeProcessImpl: async (pid, expectedStart) => {
          if (pid === 77777) {
            if (phase === 'run1') {
              return { status: 'alive', identity: { start: '100.0', fingerprint: 'hash-gen1' } };
            }
            if (phase === 'run2') {
              return { status: 'alive', identity: { start: '200.0', fingerprint: 'hash-gen2' } };
            }
            // In verify phase: if buggy code still holds old gen1 ('100.0'), returning alive '200.0'
            // makes classifyOwnedObservation falsely conclude generation_changed (exited)!
            // If fixed code tracks gen2 ('200.0'), return unknown so zero OS signals are sent and exit is NOT confirmed.
            if (expectedStart === '100.0') {
              return { status: 'alive', identity: { start: '200.0', fingerprint: 'hash-gen2' } };
            }
            return { status: 'unknown', error: 'eperm_still_alive' };
          }
          return { status: 'exited' };
        },
        prestartedForTest: {
          coreId: 'mock-reuse-core',
          pid: 77770,
          socketPath: sockPath,
          socketDir: tmpDir
        }
      });

      await reusedTransport.runTerminal({
        argv: ['/bin/codex', '--no-daemon'],
        cwd: workDir,
        size: { cols: 80, rows: 24 },
        keep: false,
        no_parent: true,
        no_notify: true
      });
      phase = 'run2';
      await reusedTransport.runTerminal({
        argv: ['/bin/codex', '--no-daemon'],
        cwd: workDir,
        size: { cols: 80, rows: 24 },
        keep: false,
        no_parent: true,
        no_notify: true
      });
      phase = 'verify';
      expect(await reusedTransport.verifyProcessExited(77777)).toBe(false);
    } finally {
      for (const sock of [...serverSockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('R2-F03: stop() cancels in-flight !ready handshakes synchronously before waiting on server.status', async () => {
    const tmpDir = makeTempDir('wb-it-r2f03-');
    const sockPath = path.join(tmpDir, 'mock.sock');
    const serverSockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      socket.on('error', () => undefined);
      // Intentionally never reply to hello, events.subscribe, or server.status!
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const transport = new IsolatedHerdrCoreTransport({
        executablePath: '/bin/sh',
        dataRoot: tmpDir,
        rpcTimeoutMs: 5_000,
        shutdownGraceMs: 40,
        shutdownTimeoutMs: 80,
        observeProcessImpl: async () => ({ status: 'exited' }),
        prestartedForTest: {
          coreId: 'mock-stop-core',
          pid: 88880,
          socketPath: sockPath,
          socketDir: tmpDir
        }
      });

      const pAttach = transport.attachObserve(
        't1',
        { cols: 80, rows: 24, observe: true, resize_notifications: true },
        { onData: () => undefined, onClose: () => undefined }
      );
      const pEvents = transport.subscribeEvents('t1', {
        onEvent: () => undefined,
        onClose: () => undefined
      });
      const pResize = transport.resize('t1', 100, 30);

      await new Promise((r) => setTimeout(r, 30));
      const startedStopAt = Date.now();
      const stopPromise = transport.stop();

      const results = await Promise.allSettled([pAttach, pEvents, pResize]);
      const elapsedMs = Date.now() - startedStopAt;
      for (const r of results) {
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') {
          expect(r.reason).toMatchObject({ reasonCode: 'herdr_core_unavailable' });
        }
      }
      // Must reject immediately (< 350ms), NOT wait for server.status (1500ms) or rpcTimeoutMs (5000ms)!
      expect(elapsedMs).toBeLessThan(350);

      for (const sock of [...serverSockets]) sock.destroy();
      await stopPromise;
    } finally {
      for (const sock of [...serverSockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('R2-F04/R2-F06: recreate releases pending on read-only precheck failure and closes subscribers cleanly if post-commit refresh fails', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-r2f0406-bins-');
    const workDir = makeTempDir('wb-it-r2f0406-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const term = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const acq = await runtime.interactiveTerminals.acquireControl(term.terminalId, {
      viewerId: 'v-f04',
      generation: 1
    });

    // R2-F04: read-only getTerminal throws -> 0 mutations, lease preserved, pending released, same opId retry succeeds!
    const origGet = transport.getTerminal.bind(transport);
    transport.getTerminal = async () => {
      throw new RuntimeModuleError('runtime_unavailable', 'getTerminal timed out', 'herdr_core_unavailable');
    };
    const recOp1 = randomUUID();
    const callsBeforeF04 = transport.calls.length;
    await expect(
      runtime.interactiveTerminals.recreate(term.terminalId, {
        expectedGeneration: 1,
        operationId: recOp1
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    transport.getTerminal = origGet;
    const f04Calls = transport.calls.slice(callsBeforeF04);
    expect(f04Calls.some((c) => c.method === 'terminal.kill' || c.method === 'terminal.rm' || c.method === 'terminal.run')).toBe(false);
    expect((await runtime.interactiveTerminals.get(term.terminalId)).control?.leaseId).toBe(
      acq.control!.leaseId
    );

    // R2-F06 case 1: retry same recOp1 with active subscriber while gen-2 readScreen fails
    let sub1Closed = false;
    const unsub1 = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'obs-f06-1',
      onEvent: () => undefined,
      onClose: () => {
        sub1Closed = true;
      }
    });
    const origRead = transport.readScreen.bind(transport);
    transport.readScreen = async (address, opts) => {
      if (address !== term.identity.address) {
        throw new RuntimeModuleError('runtime_unavailable', 'gen2 readScreen timeout', 'herdr_core_unavailable');
      }
      return origRead(address, opts);
    };
    const gen2 = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 1,
      operationId: recOp1
    });
    transport.readScreen = origRead;
    expect(gen2.generation).toBe(2);
    expect(sub1Closed).toBe(true);
    unsub1();

    // Replay same recOp1 returns completed gen2 receipt (not ambiguous!)
    const gen2Replay = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 1,
      operationId: recOp1
    });
    expect(gen2Replay.generation).toBe(2);
    expect(gen2Replay.identity.address).toBe(gen2.identity.address);

    // R2-F06 case 2: recreate gen2 -> gen3 while gen-3 attachObserve throws
    let sub2Closed = false;
    const unsub2 = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'obs-f06-2',
      onEvent: () => undefined,
      onClose: () => {
        sub2Closed = true;
      }
    });
    const origAttach = transport.attachObserve.bind(transport);
    transport.attachObserve = async (address, opts, handlers) => {
      if (address !== gen2.identity.address) {
        throw new RuntimeModuleError('runtime_unavailable', 'gen3 attach failed', 'herdr_core_unavailable');
      }
      return origAttach(address, opts, handlers);
    };
    const recOp2 = randomUUID();
    const gen3 = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 2,
      operationId: recOp2
    });
    transport.attachObserve = origAttach;
    expect(gen3.generation).toBe(3);
    expect(sub2Closed).toBe(true);
    unsub2();
  });

  it('Post-R3 R2-F02: binds runTerminal generation key directly per call even under concurrent PID reuse during server.status', async () => {
    const tmpDir = makeTempDir('wb-it-postr3-f02-');
    const sockPath = path.join(tmpDir, 'mock.sock');
    const binDir = makeTempDir('wb-it-postr3-f02-bins-');
    const workDir = makeTempDir('wb-it-postr3-f02-work-');
    const codexExe = makeExecutable(binDir, 'codex');

    const serverSockets = new Set<net.Socket>();
    let runCount = 0;
    let statusCount = 0;
    let releaseStatusA!: () => void;
    const statusAGate = new Promise<void>((resolve) => {
      releaseStatusA = resolve;
    });
    let statusAEntered!: () => void;
    const onStatusAEntered = new Promise<void>((resolve) => {
      statusAEntered = resolve;
    });
    const liveNative = new Map<string, HerdrTerminalRecord>();

    const server = net.createServer((socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      socket.on('error', () => undefined);
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params?: { terminal?: string } };
          buf = buf.slice(nl + 1);
          if (req.method === 'terminal.run') {
            runCount += 1;
            const addr = `t${runCount}`;
            const rec: HerdrTerminalRecord = {
              address: addr,
              argv: [codexExe, '--no-daemon'],
              cwd: workDir,
              state: 'live',
              pid: 78787,
              created_ms: 1_700_000_000_000 + runCount * 1_000,
              cols: 80,
              rows: 24,
              screen: 'exact',
              labels: {}
            };
            liveNative.set(addr, rec);
            socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: rec }) + '\n');
          } else if (req.method === 'server.status') {
            statusCount += 1;
            const myStatus = statusCount;
            const reply = () => {
              if (!socket.destroyed) {
                socket.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: { core: { id: 'mock-postr3-core' }, pid: 78780, holders: [] }
                  }) + '\n'
                );
              }
            };
            if (myStatus === 1) {
              statusAEntered();
              void statusAGate.then(reply);
            } else {
              reply();
            }
          } else if (req.method === 'terminal.get') {
            const found = req.params?.terminal ? liveNative.get(req.params.terminal) : undefined;
            if (found) {
              socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: found }) + '\n');
            } else {
              socket.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: { code: -32000, message: 'not found', data: { kind: 'not_found' } }
                }) + '\n'
              );
            }
          } else if (req.method === 'terminal.kill' || req.method === 'terminal.rm' || req.method === 'server.stop') {
            if (req.params?.terminal) liveNative.delete(req.params.terminal);
            socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      let trackPhase: 'a' | 'b' | 'closeA' | 'c_exited' | 'd_live' | 'closeC' = 'a';
      const observedExpectedStartsDuringCloseA: Array<string | undefined> = [];
      const observedExpectedStartsDuringCloseC: Array<string | undefined> = [];

      const transport = new IsolatedHerdrCoreTransport({
        executablePath: '/bin/sh',
        dataRoot: tmpDir,
        shutdownGraceMs: 40,
        shutdownTimeoutMs: 80,
        observeProcessImpl: async (pid, expectedStart) => {
          if (pid === 78787) {
            if (trackPhase === 'a') {
              return { status: 'alive', identity: { start: '100.0', fingerprint: 'fp-a' } };
            }
            if (trackPhase === 'b') {
              return { status: 'alive', identity: { start: '200.0', fingerprint: 'fp-b' } };
            }
            if (trackPhase === 'closeA') {
              observedExpectedStartsDuringCloseA.push(expectedStart);
              if (expectedStart === '100.0') {
                // Process A exited and B ('200.0') now holds PID 78787 -> generation_changed!
                return { status: 'alive', identity: { start: '200.0', fingerprint: 'fp-b' } };
              }
              // If buggy code bound A to B's key ('200.0') or bare PID, return unknown so test fails cleanly without OS signals
              return { status: 'unknown', error: 'bound_wrong_generation_b' };
            }
            if (trackPhase === 'c_exited') {
              return { status: 'exited' };
            }
            if (trackPhase === 'd_live') {
              return { status: 'alive', identity: { start: '300.0', fingerprint: 'fp-d' } };
            }
            if (trackPhase === 'closeC') {
              observedExpectedStartsDuringCloseC.push(expectedStart);
              return { status: 'unknown', error: 'should_not_probe_bare_pid_for_already_exited_c' };
            }
          }
          return { status: 'exited' };
        },
        prestartedForTest: {
          coreId: 'mock-postr3-core',
          pid: 78780,
          socketPath: sockPath,
          socketDir: tmpDir
        }
      });

      const { runtime } = openTestRuntime({ transport });
      const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

      // Start create A; it samples start='100.0' then pauses inside server.status
      const createAPromise = runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir
      });
      await onStatusAEntered;

      // While A is paused in server.status, A exits and concurrent create B reuses PID 78787 ('200.0')
      liveNative.delete('t1');
      trackPhase = 'b';
      const termB = await runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir
      });
      expect(termB.identity.pid).toBe(78787);

      // Now let create A finish!
      releaseStatusA();
      const termA = await createAPromise;
      expect(termA.identity.pid).toBe(78787);

      // Closing A must check A's own '100.0' generation (NOT B's '200.0') and converge cleanly without touching B
      trackPhase = 'closeA';
      const closedA = await runtime.interactiveTerminals.closeTerminal(termA.terminalId);
      expect(closedA.state).toBe('finished');
      expect(observedExpectedStartsDuringCloseA).not.toContain('200.0');
      expect(observedExpectedStartsDuringCloseA).not.toContain(undefined);

      // Also verify trackedProcessKey === null (C already exited at spawn sampling) skips bare-PID check against D
      trackPhase = 'c_exited';
      const termC = await runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir
      });
      liveNative.delete(termC.identity.address);
      trackPhase = 'd_live';
      await runtime.interactiveTerminals.create({
        runtimeId: codex.runtimeId,
        directory: workDir
      });
      trackPhase = 'closeC';
      const closedC = await runtime.interactiveTerminals.closeTerminal(termC.terminalId);
      expect(closedC.state).toBe('finished');
      expect(observedExpectedStartsDuringCloseC).toEqual([]);

      // Clean shutdown for test cleanup (all remaining PIDs exit cleanly)
      trackPhase = 'c_exited';
      await runtime.close();
      openModules.splice(openModules.indexOf(runtime), 1);
    } finally {
      for (const sock of [...serverSockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Post-R3 R2-F04: second read-only getTerminal failure after matched+finished preserves lease and releases pending operationId', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-postr3-f04-bins-');
    const workDir = makeTempDir('wb-it-postr3-f04-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const term = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const acq = await runtime.interactiveTerminals.acquireControl(term.terminalId, {
      viewerId: 'v-postr3-f04',
      generation: 1
    });

    // Mark native record as already 'finished' (so killTerminal is skipped!), then fail the 2nd read-only getTerminal
    transport.markFinished(term.identity.address, 0, 'exited');
    const origGet = transport.getTerminal.bind(transport);
    let getCalls = 0;
    transport.getTerminal = async (address) => {
      getCalls += 1;
      if (getCalls === 2) {
        throw new RuntimeModuleError('runtime_unavailable', 'second getTerminal timed out', 'herdr_core_unavailable');
      }
      return origGet(address);
    };

    const recOp = randomUUID();
    const callsBefore = transport.calls.length;
    await expect(
      runtime.interactiveTerminals.recreate(term.terminalId, {
        expectedGeneration: 1,
        operationId: recOp
      })
    ).rejects.toMatchObject({ reasonCode: 'herdr_core_unavailable' });
    transport.getTerminal = origGet;

    const deltaCalls = transport.calls.slice(callsBefore);
    expect(deltaCalls.some((c) => c.method === 'terminal.kill' || c.method === 'terminal.rm' || c.method === 'terminal.run')).toBe(false);
    expect((await runtime.interactiveTerminals.get(term.terminalId)).control?.leaseId).toBe(
      acq.control!.leaseId
    );

    // Retry with the exact same operationId must succeed (NOT 409 terminal_operation_ambiguous!)
    const gen2 = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 1,
      operationId: recOp
    });
    expect(gen2.generation).toBe(2);
  });

  it('Post-R3 R2-F01: dispose() closes already-finished rows preserving exitReason while converging stale live mismatches to finished', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime, db } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-postr3-f01-bins-');
    const workDir = makeTempDir('wb-it-postr3-f01-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const termFinished = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const termStaleLive = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });

    // Deliver native finished event with specific exitReason='normal_exit' so DB row transitions to finished
    const unsub = await runtime.interactiveTerminals.subscribe(termFinished.terminalId, {
      viewerId: 'obs-f01',
      onEvent: () => undefined
    });
    for (const listener of [...(transport.eventListeners.get(termFinished.identity.address) ?? [])]) {
      listener.onEvent({
        kind: 'finished',
        terminal: termFinished.identity.address,
        state: 'finished',
        exit_code: 0,
        reason: 'normal_exit'
      });
    }
    unsub();
    expect((await runtime.interactiveTerminals.get(termFinished.terminalId)).state).toBe('finished');
    expect((await runtime.interactiveTerminals.get(termFinished.terminalId)).exitReason).toBe('normal_exit');

    // Now native record for termFinished vanishes AND core restarts so termStaleLive mismatches while still live
    transport.terminals.delete(termFinished.identity.address);
    transport.coreId = 'restarted-core-postr3-f01';

    await runtime.close();
    openModules.splice(openModules.indexOf(runtime), 1);

    const rowFinished = db
      .prepare('SELECT state, closed_at, exit_reason FROM runtime_interactive_terminals WHERE terminal_id = ?')
      .get(termFinished.terminalId) as { state: string; closed_at: string | null; exit_reason: string | null };
    expect(rowFinished.state).toBe('closed');
    expect(rowFinished.closed_at).not.toBeNull();
    expect(rowFinished.exit_reason).toBe('normal_exit');

    const rowStaleLive = db
      .prepare('SELECT state, closed_at, exit_reason FROM runtime_interactive_terminals WHERE terminal_id = ?')
      .get(termStaleLive.terminalId) as { state: string; closed_at: string | null; exit_reason: string | null };
    expect(rowStaleLive.state).toBe('finished');
    expect(rowStaleLive.closed_at).toBeNull();
    expect(rowStaleLive.exit_reason).toBe('core_restarted');
  });

  it('Post-R3 R2-F06: non-throwing unavailable convergence during recreate post-commit readScreen never reverts SSE to live and closes subscriber', async () => {
    const transport = new FakeHerdrCoreTransport();
    const { runtime } = openTestRuntime({ transport });
    const binDir = makeTempDir('wb-it-postr3-f06-bins-');
    const workDir = makeTempDir('wb-it-postr3-f06-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const codex = await runtime.installations.register({ executablePath: codexExe, kind: 'codex' });

    const term = await runtime.interactiveTerminals.create({
      runtimeId: codex.runtimeId,
      directory: workDir
    });
    const received: InteractiveTerminalEvent[] = [];
    let closedByRecreate = false;
    const unsub = await runtime.interactiveTerminals.subscribe(term.terminalId, {
      viewerId: 'obs-postr3-f06',
      onEvent: (ev) => received.push(ev),
      onClose: () => {
        closedByRecreate = true;
      }
    });

    // Once gen2 subscribeEvents succeeds (upstreamReady=true), remove gen2 from transport.terminals so
    // the subsequent #tryReadScreenForRow(updated) hits non-throwing 'missing' -> 'unavailable' convergence!
    const origSubEvents = transport.subscribeEvents.bind(transport);
    transport.subscribeEvents = async (address, handlers) => {
      const handle = await origSubEvents(address, handlers);
      if (address !== term.identity.address) {
        transport.terminals.delete(address);
      }
      return handle;
    };

    const recOp = randomUUID();
    const gen2 = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 1,
      operationId: recOp
    });
    transport.subscribeEvents = origSubEvents;

    // 1. recreate return value and idempotent replay retain completed gen2 receipt
    expect(gen2.generation).toBe(2);
    const gen2Replay = await runtime.interactiveTerminals.recreate(term.terminalId, {
      expectedGeneration: 1,
      operationId: recOp
    });
    expect(gen2Replay).toEqual(gen2);

    // 2. Last state event received by subscriber is 'finished' (never reverted to 'live' at higher sequence!)
    const stateEvents = received.filter((e) => e.type === 'state' || e.type === 'snapshot');
    const lastStateEv = stateEvents[stateEvents.length - 1];
    expect(lastStateEv?.type).toBe('state');
    if (lastStateEv?.type === 'state') {
      expect(lastStateEv.snapshot.state).toBe('finished');
    }

    // 3. Subscriber received onClose instead of staying open on dead upstream heartbeats
    expect(closedByRecreate).toBe(true);
    unsub();

    // 4. Persisted row stays 'finished'
    expect((await runtime.interactiveTerminals.get(term.terminalId)).state).toBe('finished');
  });
});
