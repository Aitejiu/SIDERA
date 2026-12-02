import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { buildIsolatedHerdrLayout } from '../src/interactive-terminal/herdr-transport.js';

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
});
