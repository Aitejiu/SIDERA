import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type {
  InteractiveTerminalAcquireControlRequest,
  InteractiveTerminalControlLease,
  InteractiveTerminalCreateRequest,
  InteractiveTerminalEvent,
  InteractiveTerminalInputRequest,
  InteractiveTerminalInterruptRequest,
  InteractiveTerminalKeysRequest,
  InteractiveTerminalNativeStatus,
  InteractiveTerminalRecreateRequest,
  InteractiveTerminalReleaseControlRequest,
  InteractiveTerminalResizeRequest,
  InteractiveTerminalScreenSnapshot,
  InteractiveTerminalSnapshot,
  InteractiveTerminalSubscriptionOptions,
  InteractiveTerminalWriteFence,
  InteractiveTerminalWriteReceipt,
  RuntimeAuthorizer,
  RuntimeAuthorizedAction,
  RuntimeInteractiveTerminalService,
  Uuid
} from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import { trustedNodeProbeEnvironment } from '../host-node-path.js';
import {
  InteractiveTerminalStore,
  type InteractiveTerminalRow
} from '../storage/interactive-terminal-store.js';
import type { RuntimeStore } from '../store.js';
import type {
  HerdrCoreEvent,
  HerdrCoreTransport,
  HerdrTerminalRecord
} from './herdr-protocol.js';

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 36;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const DEFAULT_LEASE_GRACE_MS = 5_000;
const INTERACTIVE_SCOPE_ID = '00000000-0000-4000-8000-000000000000';
const STRIPPED_CHILD_ENV_KEYS = [
  'HC_TERMINAL_SOCKET',
  'HC_TERMINAL_ID',
  'HERDR_ENV',
  'HC_SOCKET',
  'HC_SESSION'
] as const;

interface SubscriberEntry {
  readonly viewerId?: string;
  readonly onEvent: (event: InteractiveTerminalEvent) => void;
  readonly onClose?: () => void;
  closed: boolean;
}

interface UpstreamObserver {
  address: string;
  closeAttach?: () => void;
  closeEvents?: () => void;
}

interface TerminalRuntimeState {
  leaseVersion: number;
  control: InteractiveTerminalControlLease | null;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  sequence: number;
  readonly subscribers: Set<SubscriberEntry>;
  upstream?: UpstreamObserver;
}

function asNativeStatus(value: string | null | undefined): InteractiveTerminalNativeStatus | null {
  if (
    value === 'idle' ||
    value === 'working' ||
    value === 'done' ||
    value === 'blocked' ||
    value === 'error'
  ) {
    return value;
  }
  return null;
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizeSize(
  cols: number | undefined,
  rows: number | undefined,
  fallbackCols = DEFAULT_COLS,
  fallbackRows = DEFAULT_ROWS
): { readonly cols: number; readonly rows: number } {
  const c = cols ?? fallbackCols;
  const r = rows ?? fallbackRows;
  if (
    !Number.isInteger(c) ||
    !Number.isInteger(r) ||
    c < MIN_COLS ||
    c > MAX_COLS ||
    r < MIN_ROWS ||
    r > MAX_ROWS
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Terminal size must be ${MIN_COLS}-${MAX_COLS} cols by ${MIN_ROWS}-${MAX_ROWS} rows.`,
      'invalid_terminal_size'
    );
  }
  return { cols: c, rows: r };
}

function validateWorkspaceDirectory(directory: string): string {
  if (typeof directory !== 'string' || directory.trim() === '' || !path.isAbsolute(directory)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'An absolute workspace directory is required.',
      'workspace_not_absolute'
    );
  }
  try {
    const resolved = realpathSync(directory);
    if (!statSync(resolved).isDirectory()) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Workspace path '${directory}' is not a directory.`,
        'workspace_unavailable'
      );
    }
    return resolved;
  } catch (error) {
    if (error instanceof RuntimeModuleError) throw error;
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Workspace directory '${directory}' does not exist or is not accessible.`,
      'workspace_unavailable'
    );
  }
}

function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-empty string.`,
      'invalid_request'
    );
  }
  return value.trim();
}

export class UnavailableInteractiveTerminalService implements RuntimeInteractiveTerminalService {
  readonly #reasonCode: string;
  readonly #message: string;

  constructor(
    reasonCode = 'interactive_terminal_backend_unavailable',
    message = 'Interactive terminal service is not configured on this host.'
  ) {
    this.#reasonCode = reasonCode;
    this.#message = message;
  }

  #fail(): never {
    throw new RuntimeModuleError('runtime_unavailable', this.#message, this.#reasonCode);
  }

  async list(): Promise<readonly InteractiveTerminalSnapshot[]> {
    return [];
  }

  async get(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async create(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async readScreen(): Promise<InteractiveTerminalScreenSnapshot> {
    this.#fail();
  }

  async subscribe(): Promise<() => void> {
    this.#fail();
  }

  async acquireControl(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async releaseControl(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async sendInput(): Promise<InteractiveTerminalWriteReceipt> {
    this.#fail();
  }

  async sendKeys(): Promise<InteractiveTerminalWriteReceipt> {
    this.#fail();
  }

  async interrupt(): Promise<InteractiveTerminalWriteReceipt> {
    this.#fail();
  }

  async resize(): Promise<InteractiveTerminalWriteReceipt> {
    this.#fail();
  }

  async recreate(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async closeTerminal(): Promise<InteractiveTerminalSnapshot> {
    this.#fail();
  }

  async dispose(): Promise<void> {
    return undefined;
  }
}

export interface RuntimeInteractiveTerminalServiceOptions {
  readonly runtimeStore: RuntimeStore;
  readonly store: InteractiveTerminalStore;
  readonly transport: HerdrCoreTransport;
  readonly authorizer: RuntimeAuthorizer;
  readonly instanceId?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly leaseDisconnectGraceMs?: number;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

export class RuntimeInteractiveTerminalServiceImpl implements RuntimeInteractiveTerminalService {
  readonly #runtimeStore: RuntimeStore;
  readonly #store: InteractiveTerminalStore;
  readonly #transport: HerdrCoreTransport;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #instanceId: string;
  readonly #codexHomeDirectory?: string;
  readonly #codexEnvironment?: Readonly<Record<string, string>>;
  readonly #leaseDisconnectGraceMs: number;
  readonly #now: () => string;
  readonly #idFactory: () => string;

  readonly #states = new Map<Uuid, TerminalRuntimeState>();
  readonly #locks = new Map<Uuid, Promise<void>>();
  readonly #ownedLiveAddresses = new Map<Uuid, string>();
  #disposing = false;
  #disposePromise: Promise<void> | undefined;

  constructor(options: RuntimeInteractiveTerminalServiceOptions) {
    this.#runtimeStore = options.runtimeStore;
    this.#store = options.store;
    this.#transport = options.transport;
    this.#authorizer = options.authorizer;
    this.#instanceId = options.instanceId ?? randomUUID();
    this.#codexHomeDirectory = options.codexHomeDirectory;
    this.#codexEnvironment = options.codexEnvironment;
    this.#leaseDisconnectGraceMs = options.leaseDisconnectGraceMs ?? DEFAULT_LEASE_GRACE_MS;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  #assertOpen(): void {
    if (this.#disposing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive terminal service is closing.',
        'interactive_terminal_unavailable'
      );
    }
  }

  #authorize(
    action: RuntimeAuthorizedAction,
    context: {
      readonly runtimeId?: Uuid;
      readonly terminalId?: Uuid;
      readonly workspaceDirectory?: string;
      readonly operationId?: Uuid;
    } = {}
  ): void {
    this.#authorizer.authorize(action, {
      actor: 'local-owner',
      scopeId: INTERACTIVE_SCOPE_ID,
      ...context
    });
  }

  #stateFor(terminalId: Uuid): TerminalRuntimeState {
    let state = this.#states.get(terminalId);
    if (!state) {
      state = {
        leaseVersion: this.#store.maxLeaseVersion(terminalId),
        control: null,
        sequence: 0,
        subscribers: new Set()
      };
      this.#states.set(terminalId, state);
    }
    return state;
  }

  #snapshot(row: InteractiveTerminalRow): InteractiveTerminalSnapshot {
    const state = this.#stateFor(row.terminalId);
    return {
      terminalId: row.terminalId,
      runtimeId: row.runtimeId,
      runtimeKind: row.runtimeKind,
      workspaceDirectory: row.workspaceDirectory,
      generation: row.generation,
      identity: {
        coreId: row.coreId,
        address: row.address,
        pid: row.pid,
        createdMs: row.createdMs
      },
      state: row.state,
      cols: row.cols,
      rows: row.rows,
      ...(row.nativeStatus === undefined ? {} : { nativeStatus: row.nativeStatus }),
      turn: row.turn,
      exitCode: row.exitCode ?? null,
      signal: row.signal ?? null,
      exitReason: row.exitReason ?? null,
      control: state.control,
      createdAt: row.createdAt,
      closedAt: row.closedAt ?? null
    };
  }

  #requireRow(terminalId: Uuid): InteractiveTerminalRow {
    const row = this.#store.getTerminal(terminalId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Interactive terminal '${terminalId}' was not found.`,
        'interactive_terminal_not_found'
      );
    }
    return row;
  }

  async #withTerminalLock<T>(terminalId: Uuid, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(terminalId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#locks.set(terminalId, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.#locks.get(terminalId) === tail) {
        this.#locks.delete(terminalId);
      }
    }
  }

  #codexChildEnv(): Readonly<Record<string, string>> {
    const env: Record<string, string> = {};
    const nodeEnv = trustedNodeProbeEnvironment();
    if (nodeEnv.PATH) env.PATH = nodeEnv.PATH;
    if (this.#codexHomeDirectory !== undefined) {
      env.CODEX_HOME = this.#codexHomeDirectory;
    }
    if (this.#codexEnvironment !== undefined) {
      for (const [key, value] of Object.entries(this.#codexEnvironment)) {
        env[key] = value;
      }
    }
    for (const stripped of STRIPPED_CHILD_ENV_KEYS) {
      delete env[stripped];
    }
    return env;
  }

  #emit(
    terminalId: Uuid,
    event:
      | {
          readonly type: 'output';
          readonly generation: number;
          readonly data: string;
          readonly encoding: 'utf8';
        }
      | {
          readonly type: 'state';
          readonly generation: number;
          readonly snapshot: InteractiveTerminalSnapshot;
        }
      | {
          readonly type: 'lease';
          readonly generation: number;
          readonly control: InteractiveTerminalControlLease | null;
          readonly leaseVersion: number;
        }
      | {
          readonly type: 'snapshot';
          readonly generation: number;
          readonly snapshot: InteractiveTerminalSnapshot;
          readonly screen: InteractiveTerminalScreenSnapshot;
        }
  ): void {
    const state = this.#stateFor(terminalId);
    const full = {
      ...event,
      sequence: ++state.sequence,
      terminalId,
      occurredAt: this.#now()
    } as InteractiveTerminalEvent;
    for (const sub of [...state.subscribers]) {
      if (sub.closed) continue;
      try {
        sub.onEvent(full);
      } catch {
        // Isolate subscriber callback errors from other viewers.
      }
    }
  }

  #cancelDisconnectTimer(state: TerminalRuntimeState): void {
    if (state.disconnectTimer !== undefined) {
      clearTimeout(state.disconnectTimer);
      state.disconnectTimer = undefined;
    }
  }

  #clearControl(terminalId: Uuid, generation: number, broadcast = true): void {
    const state = this.#stateFor(terminalId);
    this.#cancelDisconnectTimer(state);
    if (state.control === null) return;
    const oldLeaseId = state.control.leaseId;
    state.control = null;
    state.leaseVersion += 1;
    this.#store.markLeaseReleased(oldLeaseId, this.#now());
    if (broadcast) {
      this.#emit(terminalId, {
        type: 'lease',
        generation,
        control: null,
        leaseVersion: state.leaseVersion
      });
    }
  }

  #teardownUpstream(terminalId: Uuid): void {
    const state = this.#states.get(terminalId);
    if (!state?.upstream) return;
    const upstream = state.upstream;
    state.upstream = undefined;
    upstream.closeAttach?.();
    upstream.closeEvents?.();
  }

  async #ensureUpstream(row: InteractiveTerminalRow): Promise<void> {
    if (row.state !== 'live' || this.#disposing) return;
    const state = this.#stateFor(row.terminalId);
    if (state.upstream && state.upstream.address === row.address) return;
    this.#teardownUpstream(row.terminalId);

    const upstream: UpstreamObserver = { address: row.address };
    state.upstream = upstream;

    const handleAttach = await this.#transport.attachObserve(
      row.address,
      {
        cols: row.cols,
        rows: row.rows,
        observe: true,
        resize_notifications: true
      },
      {
        onData: (chunk) => {
          const current = this.#store.getTerminal(row.terminalId);
          if (!current || current.address !== row.address) return;
          this.#emit(row.terminalId, {
            type: 'output',
            generation: current.generation,
            data: chunk,
            encoding: 'utf8'
          });
        },
        onResize: (cols, rows) => {
          const current = this.#store.getTerminal(row.terminalId);
          if (!current || current.address !== row.address) return;
          if (current.cols === cols && current.rows === rows) return;
          const updated = this.#store.updateTerminalState(row.terminalId, {
            cols,
            rows,
            updatedAt: this.#now()
          });
          if (updated) {
            this.#emit(row.terminalId, {
              type: 'state',
              generation: updated.generation,
              snapshot: this.#snapshot(updated)
            });
          }
        },
        onClose: () => {
          if (state.upstream === upstream) {
            upstream.closeAttach = undefined;
          }
        }
      }
    );
    if (state.upstream !== upstream || state.subscribers.size === 0 || this.#disposing) {
      handleAttach.close();
      return;
    }
    upstream.closeAttach = handleAttach.close;

    const handleEvents = await this.#transport.subscribeEvents(row.address, {
      onEvent: (ev: HerdrCoreEvent) => {
        const current = this.#store.getTerminal(row.terminalId);
        if (!current || current.address !== row.address) return;
        if (ev.kind === 'heartbeat') return;
        const patch: {
          state?: 'live' | 'finished';
          cols?: number;
          rows?: number;
          nativeStatus?: InteractiveTerminalNativeStatus | null;
          turn?: number;
          exitCode?: number | null;
          signal?: string | null;
          exitReason?: string | null;
          updatedAt: string;
        } = { updatedAt: this.#now() };
        let changed = false;
        if (ev.cols !== undefined && ev.rows !== undefined && (ev.cols !== current.cols || ev.rows !== current.rows)) {
          patch.cols = ev.cols;
          patch.rows = ev.rows;
          changed = true;
        }
        if (ev.turn !== undefined && ev.turn !== current.turn) {
          patch.turn = ev.turn;
          changed = true;
        }
        if (ev.status !== undefined) {
          patch.nativeStatus = ev.status ? asNativeStatus(ev.status.state) : null;
          changed = true;
        }
        if (ev.kind === 'finished' || ev.kind === 'lost' || ev.kind === 'removed' || ev.state === 'finished') {
          patch.state = 'finished';
          patch.nativeStatus = null;
          if (ev.exit_code !== undefined) patch.exitCode = ev.exit_code;
          if (ev.signal !== undefined) patch.signal = ev.signal === null ? null : String(ev.signal);
          if (ev.reason !== undefined) patch.exitReason = ev.reason;
          changed = true;
        }
        if (!changed) return;
        const updated = this.#store.updateTerminalState(row.terminalId, patch);
        if (!updated) return;
        if (updated.state !== 'live') {
          this.#clearControl(row.terminalId, updated.generation, true);
        }
        this.#emit(row.terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot: this.#snapshot(updated)
        });
      },
      onClose: () => {
        if (state.upstream === upstream) {
          upstream.closeEvents = undefined;
        }
      }
    });
    if (state.upstream !== upstream || state.subscribers.size === 0 || this.#disposing) {
      handleEvents.close();
      return;
    }
    upstream.closeEvents = handleEvents.close;
  }

  #countViewerStreams(state: TerminalRuntimeState, viewerId: string): number {
    let count = 0;
    for (const sub of state.subscribers) {
      if (!sub.closed && sub.viewerId === viewerId) count += 1;
    }
    return count;
  }

  #scheduleLeaseReleaseIfDisconnected(terminalId: Uuid, viewerId: string): void {
    const state = this.#stateFor(terminalId);
    if (state.control === null || state.control.viewerId !== viewerId) return;
    if (this.#countViewerStreams(state, viewerId) > 0) return;
    this.#cancelDisconnectTimer(state);
    const leaseId = state.control.leaseId;
    state.disconnectTimer = setTimeout(() => {
      state.disconnectTimer = undefined;
      if (this.#disposing) return;
      void this.#withTerminalLock(terminalId, async () => {
        const currentState = this.#stateFor(terminalId);
        if (
          currentState.control === null ||
          currentState.control.leaseId !== leaseId ||
          currentState.control.viewerId !== viewerId
        ) {
          return;
        }
        if (this.#countViewerStreams(currentState, viewerId) > 0) return;
        const row = this.#store.getTerminal(terminalId);
        if (!row) return;
        // Release control only; background Codex process MUST remain live and untouched.
        this.#clearControl(terminalId, row.generation, true);
      });
    }, this.#leaseDisconnectGraceMs);
    state.disconnectTimer.unref?.();
  }

  async list(): Promise<readonly InteractiveTerminalSnapshot[]> {
    this.#authorize('interactive_terminal.observe');
    return this.#store.listTerminals().map((row) => this.#snapshot(row));
  }

  async get(terminalId: Uuid): Promise<InteractiveTerminalSnapshot> {
    this.#authorize('interactive_terminal.observe', { terminalId });
    return this.#snapshot(this.#requireRow(terminalId));
  }

  async create(request: InteractiveTerminalCreateRequest): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    const runtimeId = requireNonEmpty(request.runtimeId, 'runtimeId');
    const directory = validateWorkspaceDirectory(request.directory);
    const size = normalizeSize(request.cols, request.rows);
    this.#authorize('interactive_terminal.create', {
      runtimeId,
      workspaceDirectory: directory,
      ...(request.operationId === undefined ? {} : { operationId: request.operationId })
    });

    const installation = this.#runtimeStore.getInstallation(runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime installation '${runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    if (installation.kind !== 'codex') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${installation.kind}' is a protocol adapter and does not support interactive PTY terminals.`,
        'protocol_adapter_no_pty'
      );
    }

    if (request.operationId !== undefined) {
      const existingOp = this.#store.getOperation(request.operationId);
      const reqHash = hashPayload({ kind: 'create', runtimeId, directory, size });
      if (existingOp) {
        if (existingOp.kind === 'create' && existingOp.requestHash === reqHash) {
          return JSON.parse(existingOp.receiptJson) as InteractiveTerminalSnapshot;
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Operation '${request.operationId}' conflicts with an earlier request.`,
          'operation_conflict'
        );
      }
    }

    const terminalId = this.#idFactory();
    const core = await this.#transport.ensureStarted();
    const record = await this.#transport.runTerminal({
      argv: [installation.executablePath, '--no-daemon'],
      cwd: directory,
      env: this.#codexChildEnv(),
      size,
      keep: false,
      no_parent: true,
      no_notify: true,
      labels: {
        'workbench.owner': this.#instanceId,
        'workbench.terminal_id': terminalId,
        'workbench.runtime_id': runtimeId,
        'workbench.generation': '1'
      }
    });

    if (typeof record.pid !== 'number' || !Number.isInteger(record.pid)) {
      await this.#transport.killTerminal(record.address).catch(() => undefined);
      await this.#transport.removeTerminal(record.address).catch(() => undefined);
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core did not return a valid process pid for the interactive terminal.',
        'herdr_core_unavailable'
      );
    }

    const now = this.#now();
    const row = this.#store.createTerminal({
      terminalId,
      runtimeId,
      runtimeKind: 'codex',
      workspaceDirectory: directory,
      generation: 1,
      coreId: core.coreId,
      address: record.address,
      pid: record.pid,
      createdMs: record.created_ms,
      cols: record.cols,
      rows: record.rows,
      state: record.state,
      nativeStatus: asNativeStatus(record.status?.state),
      turn: record.turn ?? 0,
      exitCode: record.exit_code ?? null,
      signal: record.signal === null || record.signal === undefined ? null : String(record.signal),
      exitReason: record.reason ?? null,
      createdAt: now,
      updatedAt: now,
      closedAt: null
    });
    if (row.state === 'live') {
      this.#ownedLiveAddresses.set(terminalId, record.address);
    }

    const snapshot = this.#snapshot(row);
    if (request.operationId !== undefined) {
      this.#store.saveOperation({
        operationId: request.operationId,
        terminalId,
        kind: 'create',
        requestHash: hashPayload({ kind: 'create', runtimeId, directory, size }),
        receiptJson: JSON.stringify(snapshot),
        createdAt: now
      });
    }
    return snapshot;
  }

  async readScreen(terminalId: Uuid): Promise<InteractiveTerminalScreenSnapshot> {
    this.#authorize('interactive_terminal.observe', { terminalId });
    const row = this.#requireRow(terminalId);
    const result = await this.#transport.readScreen(row.address, { lines: 0 });
    return {
      terminalId: row.terminalId,
      generation: row.generation,
      cols: row.cols,
      rows: row.rows,
      text: result.text,
      complete: result.complete,
      how: result.how,
      ...(result.why === undefined ? {} : { why: result.why }),
      capturedAt: this.#now()
    };
  }

  async subscribe(
    terminalId: Uuid,
    options: InteractiveTerminalSubscriptionOptions
  ): Promise<() => void> {
    this.#assertOpen();
    this.#authorize('interactive_terminal.observe', { terminalId });
    const row = this.#requireRow(terminalId);
    const state = this.#stateFor(terminalId);
    const viewerId =
      options.viewerId !== undefined && options.viewerId.trim() !== ''
        ? options.viewerId.trim()
        : undefined;

    const buffered: InteractiveTerminalEvent[] = [];
    let snapshotDelivered = false;
    const entry: SubscriberEntry = {
      ...(viewerId === undefined ? {} : { viewerId }),
      onEvent: (event) => {
        if (!snapshotDelivered) {
          buffered.push(event);
          return;
        }
        options.onEvent(event);
      },
      ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
      closed: false
    };
    state.subscribers.add(entry);

    if (viewerId !== undefined && state.control?.viewerId === viewerId) {
      this.#cancelDisconnectTimer(state);
    }

    const unsubscribe = () => {
      if (entry.closed) return;
      entry.closed = true;
      state.subscribers.delete(entry);
      if (state.subscribers.size === 0) {
        this.#teardownUpstream(terminalId);
      }
      if (viewerId !== undefined) {
        this.#scheduleLeaseReleaseIfDisconnected(terminalId, viewerId);
      }
    };

    try {
      const screen =
        row.state === 'closed'
          ? {
              terminalId: row.terminalId,
              generation: row.generation,
              cols: row.cols,
              rows: row.rows,
              text: '',
              complete: true,
              how: 'screen',
              capturedAt: this.#now()
            }
          : await this.readScreen(terminalId);

      if (row.state === 'live' && !entry.closed) {
        await this.#ensureUpstream(row);
      }

      if (!entry.closed) {
        const latestRow = this.#requireRow(terminalId);
        options.onEvent({
          type: 'snapshot',
          sequence: ++state.sequence,
          terminalId: latestRow.terminalId,
          generation: latestRow.generation,
          occurredAt: this.#now(),
          snapshot: this.#snapshot(latestRow),
          screen
        });
        snapshotDelivered = true;
        for (const pending of buffered.splice(0)) {
          if (!entry.closed) options.onEvent(pending);
        }
      }
    } catch (error) {
      unsubscribe();
      throw error;
    }

    return unsubscribe;
  }

  async #verifyLiveIdentity(row: InteractiveTerminalRow): Promise<void> {
    const core = await this.#transport.ensureStarted();
    const live: HerdrTerminalRecord | null = await this.#transport.getTerminal(row.address);
    if (live === null || live.state !== 'live') {
      const updated = this.#store.updateTerminalState(row.terminalId, {
        state: 'finished',
        nativeStatus: null,
        exitCode: live?.exit_code ?? null,
        signal: live?.signal === null || live?.signal === undefined ? null : String(live.signal),
        exitReason: live?.reason ?? 'exited',
        updatedAt: this.#now()
      });
      this.#clearControl(row.terminalId, row.generation, true);
      if (updated) {
        this.#emit(row.terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot: this.#snapshot(updated)
        });
      }
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive terminal process is no longer live; operation rejected with zero bytes delivered.',
        'terminal_not_live'
      );
    }
    if (
      core.coreId !== row.coreId ||
      live.address !== row.address ||
      live.pid !== row.pid ||
      live.created_ms !== row.createdMs
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Live terminal identity no longer matches recorded generation; operation rejected with zero bytes delivered.',
        'terminal_generation_mismatch'
      );
    }
  }

  async acquireControl(
    terminalId: Uuid,
    request: InteractiveTerminalAcquireControlRequest
  ): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    const viewerId = requireNonEmpty(request.viewerId, 'viewerId');
    this.#authorize('interactive_terminal.control', { terminalId });
    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      if (row.generation !== request.generation) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Terminal generation mismatch: expected ${row.generation}, received ${request.generation}.`,
          'terminal_generation_mismatch'
        );
      }
      if (row.state !== 'live') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Interactive terminal '${terminalId}' is not live (${row.state}).`,
          'terminal_not_live'
        );
      }
      await this.#verifyLiveIdentity(row);
      const state = this.#stateFor(terminalId);
      if (
        request.expectedLeaseVersion !== undefined &&
        request.expectedLeaseVersion !== state.leaseVersion
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Control lease version mismatch: expected ${state.leaseVersion}.`,
          'terminal_control_held'
        );
      }
      if (state.control !== null) {
        if (state.control.viewerId === viewerId) {
          this.#cancelDisconnectTimer(state);
          return this.#snapshot(row);
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Interactive terminal control is currently held by another view.',
          'terminal_control_held'
        );
      }

      const now = this.#now();
      const lease: InteractiveTerminalControlLease = {
        leaseId: this.#idFactory(),
        viewerId,
        leaseVersion: state.leaseVersion + 1,
        acquiredAt: now
      };
      this.#store.recordLeaseIssued({
        leaseId: lease.leaseId,
        terminalId,
        viewerId,
        generation: row.generation,
        leaseVersion: lease.leaseVersion,
        acquiredAt: now
      });
      state.leaseVersion = lease.leaseVersion;
      state.control = lease;
      this.#cancelDisconnectTimer(state);
      this.#emit(terminalId, {
        type: 'lease',
        generation: row.generation,
        control: lease,
        leaseVersion: state.leaseVersion
      });
      return this.#snapshot(row);
    });
  }

  async releaseControl(
    terminalId: Uuid,
    request: InteractiveTerminalReleaseControlRequest
  ): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    const viewerId = requireNonEmpty(request.viewerId, 'viewerId');
    const leaseId = requireNonEmpty(request.leaseId, 'leaseId');
    this.#authorize('interactive_terminal.control', { terminalId });
    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      if (row.generation !== request.generation) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Terminal generation mismatch: expected ${row.generation}, received ${request.generation}.`,
          'terminal_generation_mismatch'
        );
      }
      const state = this.#stateFor(terminalId);
      if (
        state.control === null ||
        state.control.leaseId !== leaseId ||
        state.control.viewerId !== viewerId
      ) {
        if (this.#store.hasIssuedLease(terminalId, leaseId)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Control lease has expired or was already released.',
            'terminal_lease_expired'
          );
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Active terminal control is required to release this lease.',
          'terminal_control_required'
        );
      }
      this.#clearControl(terminalId, row.generation, true);
      return this.#snapshot(row);
    });
  }

  async #fencedWrite(
    terminalId: Uuid,
    kind: 'input' | 'keys' | 'interrupt' | 'resize',
    fence: InteractiveTerminalWriteFence,
    payloadForHash: unknown,
    execute: (row: InteractiveTerminalRow) => Promise<Omit<InteractiveTerminalWriteReceipt, 'operationId' | 'terminalId' | 'generation' | 'kind' | 'accepted' | 'recordedAt'>>
  ): Promise<InteractiveTerminalWriteReceipt> {
    this.#assertOpen();
    const viewerId = requireNonEmpty(fence.viewerId, 'viewerId');
    const leaseId = requireNonEmpty(fence.leaseId, 'leaseId');
    const operationId = requireNonEmpty(fence.operationId, 'operationId');
    this.#authorize('interactive_terminal.write', { terminalId, operationId });

    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);

      // Step 1: generation & live state fence (0 bytes written on mismatch).
      if (row.generation !== fence.generation) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Terminal generation mismatch: expected ${row.generation}, received ${fence.generation}.`,
          'terminal_generation_mismatch'
        );
      }
      if (row.state !== 'live') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Interactive terminal '${terminalId}' is not live (${row.state}).`,
          'terminal_not_live'
        );
      }

      // Step 2: active single-writer lease fence (0 bytes written on expired/missing lease).
      const state = this.#stateFor(terminalId);
      if (
        state.control === null ||
        state.control.leaseId !== leaseId ||
        state.control.viewerId !== viewerId
      ) {
        if (this.#store.hasIssuedLease(terminalId, leaseId)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Control lease has expired or was released; late write rejected with zero bytes delivered.',
            'terminal_lease_expired'
          );
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Explicit terminal control takeover is required before writing.',
          'terminal_control_required'
        );
      }

      // Step 3: operationId + canonical request digest idempotency.
      const requestHash = hashPayload({
        kind,
        terminalId,
        generation: fence.generation,
        viewerId,
        leaseId,
        payload: payloadForHash
      });
      const existingOp = this.#store.getOperation(operationId);
      if (existingOp) {
        if (existingOp.terminalId === terminalId && existingOp.kind === kind && existingOp.requestHash === requestHash) {
          return JSON.parse(existingOp.receiptJson) as InteractiveTerminalWriteReceipt;
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Operation '${operationId}' conflicts with an earlier interactive terminal request.`,
          'operation_conflict'
        );
      }

      // Step 4: live Herdr Core identity check before sending any bytes.
      await this.#verifyLiveIdentity(row);

      const details = await execute(row);
      const now = this.#now();
      const receipt: InteractiveTerminalWriteReceipt = {
        operationId,
        terminalId,
        generation: row.generation,
        kind,
        accepted: true,
        ...details,
        recordedAt: now
      };
      this.#store.saveOperation({
        operationId,
        terminalId,
        kind,
        requestHash,
        receiptJson: JSON.stringify(receipt),
        createdAt: now
      });
      return receipt;
    });
  }

  async sendInput(
    terminalId: Uuid,
    request: InteractiveTerminalInputRequest
  ): Promise<InteractiveTerminalWriteReceipt> {
    if (typeof request.text !== 'string' || request.text.length === 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'text' must be a non-empty string.",
        'invalid_request'
      );
    }
    return this.#fencedWrite(terminalId, 'input', request, { text: request.text }, async (row) => {
      const result = await this.#transport.sendInput(row.address, request.text);
      const updated = this.#store.updateTerminalState(terminalId, {
        turn: result.turn,
        ...(result.status !== undefined ? { nativeStatus: asNativeStatus(result.status) } : {}),
        updatedAt: this.#now()
      });
      if (updated) {
        this.#emit(terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot: this.#snapshot(updated)
        });
      }
      return {
        ...(result.status === undefined ? {} : { status: result.status }),
        turn: result.turn
      };
    });
  }

  async sendKeys(
    terminalId: Uuid,
    request: InteractiveTerminalKeysRequest
  ): Promise<InteractiveTerminalWriteReceipt> {
    if (
      !Array.isArray(request.keys) ||
      request.keys.length === 0 ||
      request.keys.some((k) => typeof k !== 'string' || k.trim() === '')
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'keys' must be a non-empty array of key names.",
        'invalid_keys'
      );
    }
    const keys = request.keys.map((k) => k.trim());
    return this.#fencedWrite(terminalId, 'keys', request, { keys }, async (row) => {
      const result = await this.#transport.sendKeys(row.address, keys);
      const updated = this.#store.updateTerminalState(terminalId, {
        turn: result.turn,
        ...(result.status !== undefined ? { nativeStatus: asNativeStatus(result.status) } : {}),
        updatedAt: this.#now()
      });
      if (updated) {
        this.#emit(terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot: this.#snapshot(updated)
        });
      }
      return {
        ...(result.status === undefined ? {} : { status: result.status }),
        turn: result.turn
      };
    });
  }

  async interrupt(
    terminalId: Uuid,
    request: InteractiveTerminalInterruptRequest
  ): Promise<InteractiveTerminalWriteReceipt> {
    if (
      request.timeoutSeconds !== undefined &&
      (typeof request.timeoutSeconds !== 'number' ||
        !Number.isFinite(request.timeoutSeconds) ||
        request.timeoutSeconds <= 0 ||
        request.timeoutSeconds > 60)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'timeoutSeconds' must be a positive number up to 60.",
        'invalid_request'
      );
    }
    return this.#fencedWrite(
      terminalId,
      'interrupt',
      request,
      { timeoutSeconds: request.timeoutSeconds ?? null },
      async (row) => {
        const result = await this.#transport.interrupt(row.address, request.timeoutSeconds);
        return { outcome: result.outcome, key: result.key };
      }
    );
  }

  async resize(
    terminalId: Uuid,
    request: InteractiveTerminalResizeRequest
  ): Promise<InteractiveTerminalWriteReceipt> {
    const size = normalizeSize(request.cols, request.rows);
    return this.#fencedWrite(terminalId, 'resize', request, size, async (row) => {
      await this.#transport.resize(row.address, size.cols, size.rows);
      const updated = this.#store.updateTerminalState(terminalId, {
        cols: size.cols,
        rows: size.rows,
        updatedAt: this.#now()
      });
      if (updated) {
        this.#emit(terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot: this.#snapshot(updated)
        });
      }
      return { cols: size.cols, rows: size.rows };
    });
  }

  async recreate(
    terminalId: Uuid,
    request: InteractiveTerminalRecreateRequest
  ): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    const operationId = requireNonEmpty(request.operationId, 'operationId');
    this.#authorize('interactive_terminal.control', { terminalId, operationId });

    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      const size = normalizeSize(request.cols, request.rows, row.cols, row.rows);
      const requestHash = hashPayload({
        kind: 'recreate',
        terminalId,
        expectedGeneration: request.expectedGeneration,
        size
      });
      const existingOp = this.#store.getOperation(operationId);
      if (existingOp) {
        if (
          existingOp.terminalId === terminalId &&
          existingOp.kind === 'recreate' &&
          existingOp.requestHash === requestHash
        ) {
          return JSON.parse(existingOp.receiptJson) as InteractiveTerminalSnapshot;
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Operation '${operationId}' conflicts with an earlier request.`,
          'operation_conflict'
        );
      }

      if (row.state === 'closed') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Interactive terminal '${terminalId}' is closed and cannot be recreated.`,
          'terminal_not_live'
        );
      }
      if (row.generation !== request.expectedGeneration) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Terminal generation mismatch: expected ${row.generation}, received ${request.expectedGeneration}.`,
          'terminal_generation_mismatch'
        );
      }

      const installation = this.#runtimeStore.getInstallation(row.runtimeId);
      if (!installation || installation.kind !== 'codex') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Registered Codex installation is no longer available for recreate.',
          'runtime_not_registered'
        );
      }

      const nextGeneration = row.generation + 1;
      const now = this.#now();

      // Invalidate active control and detach old passive observers before destroying old process.
      this.#clearControl(terminalId, row.generation, true);
      this.#store.markTerminalLeasesReleased(terminalId, now);
      this.#teardownUpstream(terminalId);
      this.#ownedLiveAddresses.delete(terminalId);

      await this.#transport.killTerminal(row.address).catch(() => undefined);
      await this.#transport.removeTerminal(row.address).catch(() => undefined);

      let nextRecord: HerdrTerminalRecord;
      let core: { readonly coreId: string; readonly pid: number };
      try {
        core = await this.#transport.ensureStarted();
        nextRecord = await this.#transport.runTerminal({
          argv: [installation.executablePath, '--no-daemon'],
          cwd: row.workspaceDirectory,
          env: this.#codexChildEnv(),
          size,
          keep: false,
          no_parent: true,
          no_notify: true,
          labels: {
            'workbench.owner': this.#instanceId,
            'workbench.terminal_id': terminalId,
            'workbench.runtime_id': row.runtimeId,
            'workbench.generation': String(nextGeneration)
          }
        });
      } catch (error) {
        this.#store.updateTerminalGeneration(terminalId, {
          generation: nextGeneration,
          coreId: row.coreId,
          address: row.address,
          pid: row.pid,
          createdMs: row.createdMs,
          cols: size.cols,
          rows: size.rows,
          state: 'finished',
          nativeStatus: null,
          turn: 0,
          exitCode: null,
          signal: null,
          exitReason: 'recreate_failed',
          updatedAt: this.#now()
        });
        throw error;
      }

      if (typeof nextRecord.pid !== 'number' || !Number.isInteger(nextRecord.pid)) {
        await this.#transport.killTerminal(nextRecord.address).catch(() => undefined);
        await this.#transport.removeTerminal(nextRecord.address).catch(() => undefined);
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Isolated Herdr Core did not return a valid pid for recreated interactive terminal.',
          'herdr_core_unavailable'
        );
      }

      const updated = this.#store.updateTerminalGeneration(terminalId, {
        generation: nextGeneration,
        coreId: core.coreId,
        address: nextRecord.address,
        pid: nextRecord.pid,
        createdMs: nextRecord.created_ms,
        cols: nextRecord.cols,
        rows: nextRecord.rows,
        state: nextRecord.state,
        nativeStatus: asNativeStatus(nextRecord.status?.state),
        turn: nextRecord.turn ?? 0,
        exitCode: nextRecord.exit_code ?? null,
        signal:
          nextRecord.signal === null || nextRecord.signal === undefined
            ? null
            : String(nextRecord.signal),
        exitReason: nextRecord.reason ?? null,
        updatedAt: this.#now()
      })!;
      if (updated.state === 'live') {
        this.#ownedLiveAddresses.set(terminalId, nextRecord.address);
      } else {
        this.#ownedLiveAddresses.delete(terminalId);
      }

      const snapshot = this.#snapshot(updated);
      this.#store.saveOperation({
        operationId,
        terminalId,
        kind: 'recreate',
        requestHash,
        receiptJson: JSON.stringify(snapshot),
        createdAt: this.#now()
      });

      const state = this.#stateFor(terminalId);
      if (state.subscribers.size > 0 && updated.state === 'live') {
        await this.#ensureUpstream(updated);
        const screen = await this.readScreen(terminalId);
        this.#emit(terminalId, {
          type: 'snapshot',
          generation: updated.generation,
          snapshot,
          screen
        });
      } else {
        this.#emit(terminalId, {
          type: 'state',
          generation: updated.generation,
          snapshot
        });
      }
      return snapshot;
    });
  }

  async closeTerminal(terminalId: Uuid): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    this.#authorize('interactive_terminal.close', { terminalId });
    return this.#withTerminalLock(terminalId, async () => {
      const row = this.#requireRow(terminalId);
      const now = this.#now();
      this.#clearControl(terminalId, row.generation, true);
      this.#store.markTerminalLeasesReleased(terminalId, now);
      this.#teardownUpstream(terminalId);

      if (row.state !== 'closed') {
        await this.#transport.killTerminal(row.address).catch(() => undefined);
        await this.#transport.removeTerminal(row.address).catch(() => undefined);
      }

      const updated = this.#store.updateTerminalState(terminalId, {
        state: 'closed',
        nativeStatus: null,
        exitReason: row.exitReason ?? 'closed',
        closedAt: row.closedAt ?? now,
        updatedAt: now
      })!;
      this.#ownedLiveAddresses.delete(terminalId);
      const snapshot = this.#snapshot(updated);
      this.#emit(terminalId, {
        type: 'state',
        generation: updated.generation,
        snapshot
      });
      const state = this.#stateFor(terminalId);
      for (const sub of [...state.subscribers]) {
        if (sub.closed) continue;
        sub.closed = true;
        sub.onClose?.();
      }
      state.subscribers.clear();
      return snapshot;
    });
  }

  dispose(): Promise<void> {
    this.#disposing = true;
    this.#disposePromise ??= (async () => {
      const now = this.#now();
      for (const [terminalId, state] of this.#states.entries()) {
        this.#cancelDisconnectTimer(state);
        state.control = null;
        this.#teardownUpstream(terminalId);
        for (const sub of [...state.subscribers]) {
          if (sub.closed) continue;
          sub.closed = true;
          try {
            sub.onClose?.();
          } catch {
            // ignore subscriber close errors during shutdown
          }
        }
        state.subscribers.clear();
      }

      let primaryError: unknown;
      const ownedLive = [...this.#ownedLiveAddresses.entries()];
      this.#ownedLiveAddresses.clear();

      for (const [terminalId, address] of ownedLive) {
        try {
          await this.#transport.killTerminal(address);
        } catch (error) {
          primaryError ??= error;
        }
        try {
          await this.#transport.removeTerminal(address);
        } catch (error) {
          primaryError ??= error;
        }
        try {
          this.#store.markTerminalLeasesReleased(terminalId, now);
          this.#store.updateTerminalState(terminalId, {
            state: 'closed',
            nativeStatus: null,
            exitReason: 'runtime_closed',
            closedAt: now,
            updatedAt: now
          });
        } catch (error) {
          primaryError ??= error;
        }
      }

      try {
        await this.#transport.stop();
      } catch (error) {
        primaryError ??= error;
      }

      if (primaryError !== undefined) throw primaryError;
    })();
    return this.#disposePromise;
  }
}
