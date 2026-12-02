import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  HerdrCoreEvent,
  HerdrCoreTransport,
  HerdrReadScreenResult,
  HerdrRunTerminalParams,
  HerdrTerminalRecord
} from '@workbench/runtime';
import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

class FakeServerHerdrTransport implements HerdrCoreTransport {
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

  coreId = 'fake-server-core-001';
  corePid = 61001;
  #next = 1;
  started = false;
  stopped = false;
  attachObserveCount = 0;
  readLinesSeen: number[] = [];

  getRunningCore(): { readonly coreId: string; readonly pid: number } | null {
    if (this.stopped || !this.started) return null;
    return { coreId: this.coreId, pid: this.corePid };
  }

  async ensureStarted(): Promise<{ readonly coreId: string; readonly pid: number }> {
    this.started = true;
    this.stopped = false;
    return { coreId: this.coreId, pid: this.corePid };
  }

  async runTerminal(params: HerdrRunTerminalParams): Promise<HerdrTerminalRecord> {
    const address = `t${this.#next++}`;
    const record: HerdrTerminalRecord = {
      address,
      argv: [...params.argv],
      cwd: params.cwd,
      state: 'live',
      pid: 70000 + this.#next,
      created_ms: Date.now() + this.#next,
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
    this.screens.set(address, `READY ${address}`);
    this.inputLog.set(address, []);
    return record;
  }

  async getTerminal(address: string): Promise<HerdrTerminalRecord | null> {
    return this.terminals.get(address) ?? null;
  }

  async readScreen(address: string, options: { readonly lines: 0 }): Promise<HerdrReadScreenResult> {
    this.readLinesSeen.push(options.lines);
    return { text: this.screens.get(address) ?? '', complete: true, how: 'screen', why: null };
  }

  async attachObserve(
    address: string,
    _options: {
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
    this.attachObserveCount += 1;
    let set = this.observeListeners.get(address);
    if (!set) {
      set = new Set();
      this.observeListeners.set(address, set);
    }
    set.add(handlers);
    return { close: () => set?.delete(handlers) };
  }

  async subscribeEvents(
    address: string,
    handlers: { readonly onEvent: (event: HerdrCoreEvent) => void; readonly onClose: () => void }
  ): Promise<{ readonly close: () => void }> {
    let set = this.eventListeners.get(address);
    if (!set) {
      set = new Set();
      this.eventListeners.set(address, set);
    }
    set.add(handlers);
    return { close: () => set?.delete(handlers) };
  }

  async sendInput(address: string, text: string) {
    this.inputLog.get(address)?.push({ kind: 'input', payload: text });
    const term = this.terminals.get(address);
    const turn = (term?.turn ?? 0) + 1;
    if (term) this.terminals.set(address, { ...term, turn });
    for (const l of this.observeListeners.get(address) ?? []) l.onData(`echo:${text}\n`);
    return { started: true, status: 'working', turn };
  }

  async sendKeys(address: string, keys: readonly string[]) {
    this.inputLog.get(address)?.push({ kind: 'keys', payload: [...keys] });
    const term = this.terminals.get(address);
    return { status: term?.status?.state ?? 'idle', turn: term?.turn ?? 0 };
  }

  async interrupt(address: string) {
    this.inputLog.get(address)?.push({ kind: 'interrupt', payload: null });
    return { outcome: 'stopped', key: 'esc' };
  }

  async resize(address: string, cols: number, rows: number) {
    this.inputLog.get(address)?.push({ kind: 'resize', payload: { cols, rows } });
    const term = this.terminals.get(address);
    if (term) this.terminals.set(address, { ...term, cols, rows });
    for (const l of this.eventListeners.get(address) ?? []) {
      l.onEvent({ kind: 'size', terminal: address, cols, rows });
    }
  }

  async killTerminal(address: string) {
    const term = this.terminals.get(address);
    if (!term) return null;
    const done: HerdrTerminalRecord = { ...term, state: 'finished', signal: 15, reason: 'killed' };
    this.terminals.set(address, done);
    for (const l of this.observeListeners.get(address) ?? []) l.onClose();
    this.observeListeners.delete(address);
    for (const l of this.eventListeners.get(address) ?? []) l.onClose();
    this.eventListeners.delete(address);
    return done;
  }

  async removeTerminal(address: string) {
    this.terminals.delete(address);
  }

  async stop() {
    this.stopped = true;
    for (const set of this.observeListeners.values()) for (const l of set) l.onClose();
    this.observeListeners.clear();
    for (const set of this.eventListeners.values()) for (const l of set) l.onClose();
    this.eventListeners.clear();
  }
}

interface SseClient {
  readonly events: Array<{ event: string; data: unknown }>;
  waitFor(predicate: (ev: { event: string; data: unknown }) => boolean, timeoutMs?: number): Promise<{ event: string; data: unknown }>;
  close(): void;
}

function connectSse(url: string): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const events: Array<{ event: string; data: unknown }> = [];
    const waiters: Array<() => void> = [];
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE unexpected status ${res.statusCode}`));
        return;
      }
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!frame || frame.startsWith(':')) continue;
          let eventName = 'message';
          let dataText = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataText += line.slice(5).trim();
          }
          if (dataText) {
            events.push({ event: eventName, data: JSON.parse(dataText) });
            for (const notify of waiters.splice(0)) notify();
          }
        }
      });
      resolve({
        events,
        waitFor(predicate, timeoutMs = 3_000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => rejWait(new Error('SSE event timeout')), timeoutMs);
            const check = () => {
              const found = events.find(predicate);
              if (found) {
                clearTimeout(timer);
                resWait(found);
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        },
        close() {
          req.destroy();
          res.destroy();
        }
      });
    });
    req.on('error', reject);
  });
}

const tempDirs: string[] = [];
const openApps: WorkbenchApp[] = [];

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

afterEach(async () => {
  for (const wb of openApps.splice(0)) {
    await wb.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('interactive terminal HTTP/SSE API', () => {
  it('enforces dual-observer SSE, takeover/release/grace-release, generation fence, boundary checks, and clean close', async () => {
    const dataDir = makeTempDir('wb-it-server-data-');
    const binDir = makeTempDir('wb-it-server-bin-');
    const workDir = makeTempDir('wb-it-server-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const opencodeExe = makeExecutable(binDir, 'opencode');
    const transport = new FakeServerHerdrTransport();

    const wb = await createWorkbenchApp({
      dataDir,
      runtimeProbeVersion: async (_exe, kind) => (kind === 'opencode' ? 'v2.2.7' : 'v0.170.0'),
      runtimeInteractiveTerminalTransport: transport,
      runtimeInteractiveTerminalLeaseGraceMs: 60
    });
    openApps.push(wb);
    const address = await wb.app.listen({ host: '127.0.0.1', port: 0 });

    // Register Codex and OpenCode
    const regCodex = await wb.app.inject({
      method: 'POST',
      url: '/api/runtimes',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { executablePath: codexExe, kind: 'codex' }
    });
    expect(regCodex.statusCode).toBe(201);
    const codexId = regCodex.json().data.runtimeId as string;

    const regOpenCode = await wb.app.inject({
      method: 'POST',
      url: '/api/runtimes',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { executablePath: opencodeExe, kind: 'opencode' }
    });
    const opencodeId = regOpenCode.json().data.runtimeId as string;

    // Cross-site write and read rejected with 403
    const badOrigin = await wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1',
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      payload: { runtimeId: codexId, directory: workDir }
    });
    expect(badOrigin.statusCode).toBe(403);

    const badReadOrigin = await wb.app.inject({
      method: 'GET',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', origin: 'https://evil.example' }
    });
    expect(badReadOrigin.statusCode).toBe(403);

    // Protocol adapter rejected with 409 protocol_adapter_no_pty
    const nonPty = await wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { runtimeId: opencodeId, directory: workDir }
    });
    expect(nonPty.statusCode).toBe(409);
    expect(nonPty.json().error).toBe('protocol_adapter_no_pty');

    // Create interactive Codex terminal
    const createdRes = await wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { runtimeId: codexId, directory: workDir, cols: 90, rows: 28 }
    });
    expect(createdRes.statusCode).toBe(201);
    const term = createdRes.json().data;
    expect(term.generation).toBe(1);
    expect(term.control).toBeNull();

    // Screen read has cache-control: no-store and lines=0
    const screenRes = await wb.app.inject({
      method: 'GET',
      url: `/api/interactive-terminals/${term.terminalId}/screen`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' }
    });
    expect(screenRes.statusCode).toBe(200);
    expect(screenRes.headers['cache-control']).toContain('no-store');
    expect(transport.readLinesSeen.every((n) => n === 0)).toBe(true);

    // Connect two independent SSE observers
    const sse1 = await connectSse(`${address}/api/interactive-terminals/${term.terminalId}/events?viewerId=tab-1`);
    const sse2 = await connectSse(`${address}/api/interactive-terminals/${term.terminalId}/events?viewerId=tab-2`);
    await sse1.waitFor((e) => e.event === 'snapshot');
    await sse2.waitFor((e) => e.event === 'snapshot');
    expect(transport.inputLog.get(term.identity.address)).toEqual([]);

    // Tab 1 acquires control, sends input -> both tabs observe output
    const acq1 = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/control/acquire`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { viewerId: 'tab-1', generation: 1 }
    });
    expect(acq1.statusCode).toBe(200);
    const lease1 = acq1.json().data.control.leaseId as string;

    const acq2Conflict = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/control/acquire`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { viewerId: 'tab-2', generation: 1 }
    });
    expect(acq2Conflict.statusCode).toBe(409);
    expect(acq2Conflict.json().error).toBe('terminal_control_held');

    const inputRes = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/input`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: randomUUID(),
        text: 'hello-codex'
      }
    });
    expect(inputRes.statusCode).toBe(200);
    await sse2.waitFor(
      (e) => e.event === 'output' && JSON.stringify(e.data).includes('echo:hello-codex')
    );

    // Tab 1 closes SSE without explicit release -> grace timer releases control while process stays live
    sse1.close();
    await sse2.waitFor(
      (e) =>
        e.event === 'lease' &&
        (e.data as { control: unknown }).control === null
    );
    expect(transport.terminals.get(term.identity.address)?.state).toBe('live');

    // Stale lease1 write rejected with 409 terminal_lease_expired
    const staleLeaseWrite = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/keys`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: randomUUID(),
        keys: ['esc']
      }
    });
    expect(staleLeaseWrite.statusCode).toBe(409);
    expect(staleLeaseWrite.json().error).toBe('terminal_lease_expired');

    // Recreate generation 2 -> stale generation 1 write rejected with 409 and 0 bytes to gen 2
    const recRes = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/recreate`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { expectedGeneration: 1, operationId: randomUUID() }
    });
    expect(recRes.statusCode).toBe(200);
    const gen2 = recRes.json().data;
    expect(gen2.generation).toBe(2);

    const lateGen1 = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/input`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        generation: 1,
        leaseId: lease1,
        viewerId: 'tab-1',
        operationId: randomUUID(),
        text: 'must-not-hit-gen2'
      }
    });
    expect(lateGen1.statusCode).toBe(409);
    expect(lateGen1.json().error).toBe('terminal_generation_mismatch');
    expect(transport.inputLog.get(gen2.identity.address)).toEqual([]);

    // WorkbenchApp.close() drains promptly even with active SSE observer sse2 still connected!
    await wb.close();
    openApps.splice(openApps.indexOf(wb), 1);
    expect(transport.stopped).toBe(true);
    expect(transport.terminals.size).toBe(0);
    sse2.close();
  });

  it('F04/F05: maps operation_in_progress/terminal_operation_ambiguous to 409 and refuses late SSE hijack during close', async () => {
    const dataDir = makeTempDir('wb-it-server-f05-data-');
    const binDir = makeTempDir('wb-it-server-f05-bin-');
    const workDir = makeTempDir('wb-it-server-f05-work-');
    const codexExe = makeExecutable(binDir, 'codex');
    const transport = new FakeServerHerdrTransport();

    const wb = await createWorkbenchApp({
      dataDir,
      runtimeProbeVersion: async () => 'v0.170.0',
      runtimeInteractiveTerminalTransport: transport
    });
    openApps.push(wb);

    const regCodex = await wb.app.inject({
      method: 'POST',
      url: '/api/runtimes',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { executablePath: codexExe, kind: 'codex' }
    });
    const codexId = regCodex.json().data.runtimeId as string;

    const createdRes = await wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { runtimeId: codexId, directory: workDir }
    });
    const term = createdRes.json().data;
    const acq = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/control/acquire`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { viewerId: 'v1', generation: 1 }
    });
    const leaseId = acq.json().data.control.leaseId as string;

    // F04 HTTP mapping: concurrent create with same operationId -> 409 operation_in_progress
    const origRun = transport.runTerminal.bind(transport);
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let runEntered!: () => void;
    const onRunEntered = new Promise<void>((resolve) => {
      runEntered = resolve;
    });
    transport.runTerminal = async (params) => {
      runEntered();
      await runGate;
      return origRun(params);
    };
    const inFlightOp = randomUUID();
    const firstCreate = wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { runtimeId: codexId, directory: workDir, operationId: inFlightOp }
    });
    await onRunEntered;
    const dupInFlight = await wb.app.inject({
      method: 'POST',
      url: '/api/interactive-terminals',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { runtimeId: codexId, directory: workDir, operationId: inFlightOp }
    });
    expect(dupInFlight.statusCode).toBe(409);
    expect(dupInFlight.json().error).toBe('operation_in_progress');
    releaseRun();
    expect((await firstCreate).statusCode).toBe(201);
    transport.runTerminal = origRun;

    // F04 HTTP mapping: ambiguous RPC error -> retry returns 409 terminal_operation_ambiguous
    transport.sendKeys = async () => {
      throw new Error('simulated transport drop');
    };
    const ambOp = randomUUID();
    await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/keys`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        generation: 1,
        leaseId,
        viewerId: 'v1',
        operationId: ambOp,
        keys: ['esc']
      }
    });
    const ambRetry = await wb.app.inject({
      method: 'POST',
      url: `/api/interactive-terminals/${term.terminalId}/keys`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        generation: 1,
        leaseId,
        viewerId: 'v1',
        operationId: ambOp,
        keys: ['esc']
      }
    });
    expect(ambRetry.statusCode).toBe(409);
    expect(ambRetry.json().error).toBe('terminal_operation_ambiguous');

    // F05: GET /events paused inside service.get() while wb.close() starts must NOT hijack or hang close()
    const origGet = wb.modules.runtime.interactiveTerminals.get.bind(
      wb.modules.runtime.interactiveTerminals
    );
    let markGetEntered!: () => void;
    const getEntered = new Promise<void>((resolve) => {
      markGetEntered = resolve;
    });
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    (wb.modules.runtime.interactiveTerminals as { get: typeof origGet }).get = async (id) => {
      markGetEntered();
      await getGate;
      return origGet(id);
    };

    const address = await wb.app.listen({ host: '127.0.0.1', port: 0 });
    const pendingEventsRes = new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.get(
        `${address}/api/interactive-terminals/${term.terminalId}/events?viewerId=late-sse`,
        { headers: { connection: 'close' } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
        }
      );
      req.on('error', reject);
    });
    await getEntered;
    const closePromise = wb.close();
    await new Promise((r) => setTimeout(r, 20));
    releaseGet();

    const lateRes = await pendingEventsRes;
    expect(lateRes.statusCode).toBe(503);
    expect(JSON.parse(lateRes.body)).toMatchObject({ error: 'interactive_terminal_unavailable' });
    await closePromise;
    openApps.splice(openApps.indexOf(wb), 1);
  });
});
