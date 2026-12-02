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
const CREATE_OPERATION_SCOPE = '__create__';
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

interface OwnedNativeIdentity {
  readonly generation: number;
  readonly coreId: string;
  readonly address: string;
  readonly pid: number;
  readonly createdMs: number;
}

interface OwnedLiveEntry extends OwnedNativeIdentity {
  readonly trackedProcessKey?: string | null;
  nativeRemovedByUs: boolean;
}

type NativeTeardownResult =
  | { readonly outcome: 'terminated' }
  | { readonly outcome: 'mismatch'; readonly reason: string };

interface UpstreamObserver extends OwnedNativeIdentity {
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
  upstreamConnecting?: {
    readonly identity: OwnedNativeIdentity;
    readonly promise: Promise<boolean>;
  };
}

type NativeIdentityCheck =
  | { readonly status: 'matched'; readonly coreId: string; readonly record: HerdrTerminalRecord }
  | { readonly status: 'core_stopped' }
  | { readonly status: 'core_mismatch' }
  | { readonly status: 'missing' }
  | { readonly status: 'identity_mismatch'; readonly record: HerdrTerminalRecord };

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

function validateOptionalSize(cols: number | undefined, rows: number | undefined): void {
  if (
    cols !== undefined &&
    (!Number.isInteger(cols) || cols < MIN_COLS || cols > MAX_COLS)
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Terminal size must be ${MIN_COLS}-${MAX_COLS} cols by ${MIN_ROWS}-${MAX_ROWS} rows.`,
      'invalid_terminal_size'
    );
  }
  if (
    rows !== undefined &&
    (!Number.isInteger(rows) || rows < MIN_ROWS || rows > MAX_ROWS)
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Terminal size must be ${MIN_COLS}-${MAX_COLS} cols by ${MIN_ROWS}-${MAX_ROWS} rows.`,
      'invalid_terminal_size'
    );
  }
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

function sameIdentity(a: OwnedNativeIdentity, b: OwnedNativeIdentity): boolean {
  return (
    a.generation === b.generation &&
    a.coreId === b.coreId &&
    a.address === b.address &&
    a.pid === b.pid &&
    a.createdMs === b.createdMs
  );
}

function rowIdentity(row: InteractiveTerminalRow): OwnedNativeIdentity {
  return {
    generation: row.generation,
    coreId: row.coreId,
    address: row.address,
    pid: row.pid,
    createdMs: row.createdMs
  };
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
  readonly backendAvailable?: boolean;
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
  readonly #backendAvailable: boolean;
  readonly #instanceId: string;
  readonly #codexHomeDirectory?: string;
  readonly #codexEnvironment?: Readonly<Record<string, string>>;
  readonly #leaseDisconnectGraceMs: number;
  readonly #now: () => string;
  readonly #idFactory: () => string;

  readonly #states = new Map<Uuid, TerminalRuntimeState>();
  readonly #locks = new Map<Uuid, Promise<void>>();
  readonly #ownedLiveTerminals = new Map<Uuid, OwnedLiveEntry>();
  readonly #inFlight = new Set<Promise<unknown>>();
  #disposing = false;
  #disposePromise: Promise<void> | undefined;

  constructor(options: RuntimeInteractiveTerminalServiceOptions) {
    this.#runtimeStore = options.runtimeStore;
    this.#store = options.store;
    this.#transport = options.transport;
    this.#authorizer = options.authorizer;
    this.#backendAvailable = options.backendAvailable ?? true;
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

  #assertBackendAvailable(): void {
    if (!this.#backendAvailable) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core backend is not available on this host.',
        'interactive_terminal_backend_unavailable'
      );
    }
  }

  #trackInFlight<T>(task: () => Promise<T>): Promise<T> {
    const promise = Promise.resolve().then(task);
    this.#inFlight.add(promise);
    const cleanup = () => {
      this.#inFlight.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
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

  #withTerminalLock<T>(terminalId: Uuid, task: () => Promise<T>): Promise<T> {
    return this.#trackInFlight(async () => {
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
    });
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

  #closeSubscribers(terminalId: Uuid, state: TerminalRuntimeState): void {
    const disconnectedViewers = new Set<string>();
    for (const sub of [...state.subscribers]) {
      if (sub.closed) continue;
      sub.closed = true;
      state.subscribers.delete(sub);
      if (sub.viewerId !== undefined) disconnectedViewers.add(sub.viewerId);
      try {
        sub.onClose?.();
      } catch {
        // Isolate subscriber close callback errors.
      }
    }
    state.subscribers.clear();
    if (!this.#disposing) {
      for (const viewerId of disconnectedViewers) {
        this.#scheduleLeaseReleaseIfDisconnected(terminalId, viewerId);
      }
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

  /**
   * Inspect the native Herdr Core record strictly against the full recorded
   * (coreId, address, pid, createdMs) identity without ever spawning a new Core.
   */
  async #inspectOwnedIdentity(identity: OwnedNativeIdentity): Promise<NativeIdentityCheck> {
    const runningCore = this.#transport.getRunningCore();
    if (runningCore === null) {
      return { status: 'core_stopped' };
    }
    if (runningCore.coreId !== identity.coreId) {
      return { status: 'core_mismatch' };
    }
    const record = await this.#transport.getTerminal(identity.address);
    if (record === null) {
      return { status: 'missing' };
    }
    if (
      record.address !== identity.address ||
      record.pid !== identity.pid ||
      record.created_ms !== identity.createdMs
    ) {
      return { status: 'identity_mismatch', record };
    }
    return { status: 'matched', coreId: runningCore.coreId, record };
  }

  #recordOwnedLive(
    terminalId: Uuid,
    row: InteractiveTerminalRow,
    trackedProcessKey?: string | null
  ): void {
    this.#ownedLiveTerminals.set(terminalId, {
      ...rowIdentity(row),
      ...(trackedProcessKey === undefined ? {} : { trackedProcessKey }),
      nativeRemovedByUs: false
    });
  }

  #convergeStaleLiveRow(
    row: InteractiveTerminalRow,
    reason: string,
    nativeRecord?: HerdrTerminalRecord
  ): InteractiveTerminalRow {
    const current = this.#store.getTerminal(row.terminalId);
    if (!current || !sameIdentity(rowIdentity(current), rowIdentity(row))) {
      return current ?? row;
    }
    if (current.state !== 'live') {
      return current;
    }
    this.#teardownUpstream(row.terminalId);
    const updated =
      this.#store.updateTerminalState(row.terminalId, {
        state: 'finished',
        nativeStatus: null,
        exitCode: nativeRecord?.exit_code ?? null,
        signal:
          nativeRecord?.signal === null || nativeRecord?.signal === undefined
            ? null
            : String(nativeRecord.signal),
        exitReason: nativeRecord?.reason ?? reason,
        updatedAt: this.#now()
      }) ?? current;
    this.#clearControl(row.terminalId, updated.generation, true);
    this.#emit(row.terminalId, {
      type: 'state',
      generation: updated.generation,
      snapshot: this.#snapshot(updated)
    });
    return updated;
  }

  /**
   * Shared DB-free teardown for recreate, closeTerminal, and dispose().
   * Decouples native address cleanup (guarded by full 4-tuple before kill AND before rm)
   * from managed PID exit verification (enforced whenever this instance owns the PID).
   */
  async #terminateOwnedNative(
    terminalId: Uuid,
    identity: OwnedNativeIdentity,
    options: { readonly beforeMutate?: () => void } = {}
  ): Promise<NativeTeardownResult> {
    const owned = this.#ownedLiveTerminals.get(terminalId);
    const trackedOwned = owned && sameIdentity(owned, identity) ? owned : undefined;
    const alreadyRemovedByUs = trackedOwned?.nativeRemovedByUs === true;
    const check = await this.#inspectOwnedIdentity(identity);

    let mismatchReason: string | undefined;
    if (check.status === 'matched') {
      if (check.record.state === 'live') {
        options.beforeMutate?.();
        await this.#transport.killTerminal(identity.address);
      }
      // Re-verify full 4-tuple between killTerminal and removeTerminal (never rm a reused address).
      const afterKill = await this.#inspectOwnedIdentity(identity);
      if (afterKill.status === 'matched') {
        options.beforeMutate?.();
        await this.#transport.removeTerminal(identity.address);
        if (trackedOwned !== undefined) {
          trackedOwned.nativeRemovedByUs = true;
        }
      } else if (afterKill.status === 'missing') {
        if (trackedOwned !== undefined) {
          trackedOwned.nativeRemovedByUs = true;
        }
      }
    } else if (!alreadyRemovedByUs) {
      mismatchReason =
        check.status === 'core_stopped' || check.status === 'core_mismatch'
          ? 'core_restarted'
          : check.status === 'identity_mismatch'
            ? 'identity_mismatch'
            : 'exited';
    }

    // Skip bare-PID check when transport already observed this generation as exited at spawn (`null`).
    if (
      (trackedOwned !== undefined || check.status === 'matched') &&
      trackedOwned?.trackedProcessKey !== null &&
      this.#transport.verifyProcessExited
    ) {
      const exited = await this.#transport.verifyProcessExited(
        identity.pid,
        trackedOwned?.trackedProcessKey ?? undefined,
        options.beforeMutate === undefined ? undefined : { onBeforeSignal: options.beforeMutate }
      );
      if (!exited) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Could not confirm exit of interactive terminal process ${identity.pid}.`,
          'herdr_core_unavailable'
        );
      }
    }

    if (trackedOwned !== undefined) {
      this.#ownedLiveTerminals.delete(terminalId);
    }

    if (mismatchReason !== undefined) {
      return { outcome: 'mismatch', reason: mismatchReason };
    }
    return { outcome: 'terminated' };
  }

  async #cleanupFreshlySpawnedRecord(coreId: string, record: HerdrTerminalRecord): Promise<void> {
    if (
      typeof record.address !== 'string' ||
      record.address.length === 0 ||
      typeof record.pid !== 'number' ||
      !Number.isInteger(record.pid) ||
      record.pid < 2 ||
      typeof record.created_ms !== 'number' ||
      !Number.isFinite(record.created_ms)
    ) {
      // Cannot prove native ownership without a valid 4-tuple; never blindly kill/rm by bare address.
      return;
    }
    const identity: OwnedNativeIdentity = {
      generation: 0,
      coreId,
      address: record.address,
      pid: record.pid,
      createdMs: record.created_ms
    };
    const trackedKey = record.trackedProcessKey;
    let cleanupError: unknown;
    try {
      const checkBeforeKill = await this.#inspectOwnedIdentity(identity);
      if (checkBeforeKill.status === 'matched') {
        if (checkBeforeKill.record.state === 'live') {
          await this.#transport.killTerminal(record.address);
        }
        const checkBeforeRm = await this.#inspectOwnedIdentity(identity);
        if (checkBeforeRm.status === 'matched') {
          await this.#transport.removeTerminal(record.address);
        }
      }
    } catch (error) {
      cleanupError ??= error;
    }
    if (trackedKey !== null && this.#transport.verifyProcessExited) {
      try {
        const exited = await this.#transport.verifyProcessExited(record.pid, trackedKey);
        if (!exited) {
          cleanupError ??= new RuntimeModuleError(
            'runtime_unavailable',
            `Could not confirm exit of interactive terminal process ${record.pid}.`,
            'herdr_core_unavailable'
          );
        }
      } catch (error) {
        cleanupError ??= error;
      }
    }
    if (cleanupError !== undefined) throw cleanupError;
  }

  #reserveOperationOrReplay<T>(input: {
    readonly operationId: Uuid;
    readonly terminalId: Uuid;
    readonly kind: string;
    readonly requestHash: string;
  }): { readonly reserved: true } | { readonly reserved: false; readonly receipt: T } {
    const res = this.#store.tryReserveOperation({
      operationId: input.operationId,
      terminalId: input.terminalId,
      kind: input.kind,
      requestHash: input.requestHash,
      createdAt: this.#now()
    });
    if (res.reserved) {
      return { reserved: true };
    }
    const { existing } = res;
    if (
      existing.terminalId !== input.terminalId ||
      existing.kind !== input.kind ||
      existing.requestHash !== input.requestHash
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Operation '${input.operationId}' conflicts with an earlier interactive terminal request.`,
        'operation_conflict'
      );
    }
    if (existing.status === 'completed' && existing.receiptJson !== null) {
      return { reserved: false, receipt: JSON.parse(existing.receiptJson) as T };
    }
    if (existing.status === 'pending') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Operation '${input.operationId}' is already in progress.`,
        'operation_in_progress'
      );
    }
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Operation '${input.operationId}' has an ambiguous native delivery outcome and cannot be blindly replayed.`,
      'terminal_operation_ambiguous'
    );
  }

  #handleUpstreamDropped(terminalId: Uuid, upstream: UpstreamObserver): void {
    const state = this.#states.get(terminalId);
    if (!state || state.upstream !== upstream) return;
    this.#teardownUpstream(terminalId);
    if (this.#disposing) return;

    const current = this.#store.getTerminal(terminalId);
    if (!current || !sameIdentity(upstream, rowIdentity(current))) return;
    if (current.state !== 'live') return;

    void this.#trackInFlight(async () => {
      if (this.#disposing) return;
      let check: NativeIdentityCheck;
      try {
        check = await this.#inspectOwnedIdentity(upstream);
      } catch {
        const latest = this.#store.getTerminal(terminalId);
        const latestState = this.#states.get(terminalId);
        if (latest && latestState && sameIdentity(upstream, rowIdentity(latest)) && latest.state === 'live') {
          this.#closeSubscribers(terminalId, latestState);
        }
        return;
      }

      if (this.#disposing) return;
      const latest = this.#store.getTerminal(terminalId);
      const latestState = this.#states.get(terminalId);
      if (!latest || !latestState || !sameIdentity(upstream, rowIdentity(latest))) return;

      if (check.status === 'matched' && check.record.state === 'live') {
        // Terminal is still live but upstream stream dropped unexpectedly: close subscribers
        // so SSE clients detect the break and reconnect instead of hanging on heartbeats.
        this.#closeSubscribers(terminalId, latestState);
        return;
      }

      const reason =
        check.status === 'matched'
          ? (check.record.reason ?? 'exited')
          : check.status === 'core_stopped' || check.status === 'core_mismatch'
            ? 'core_restarted'
            : check.status === 'identity_mismatch'
              ? 'identity_mismatch'
              : 'exited';
      this.#convergeStaleLiveRow(
        latest,
        reason,
        check.status === 'matched' ? check.record : undefined
      );
    });
  }

  async #ensureUpstream(row: InteractiveTerminalRow): Promise<boolean> {
    if (row.state !== 'live' || this.#disposing) return false;
    const identity = rowIdentity(row);
    const state = this.#stateFor(row.terminalId);

    if (
      state.upstream &&
      sameIdentity(state.upstream, identity) &&
      state.upstream.closeAttach !== undefined &&
      state.upstream.closeEvents !== undefined
    ) {
      return true;
    }

    if (state.upstreamConnecting && sameIdentity(state.upstreamConnecting.identity, identity)) {
      return state.upstreamConnecting.promise;
    }

    const connectPromise = (async (): Promise<boolean> => {
      const check = await this.#inspectOwnedIdentity(identity);
      if (check.status !== 'matched') {
        const reason =
          check.status === 'core_stopped' || check.status === 'core_mismatch'
            ? 'core_restarted'
            : check.status === 'identity_mismatch'
              ? 'identity_mismatch'
              : 'exited';
        this.#convergeStaleLiveRow(row, reason);
        return false;
      }
      if (check.record.state !== 'live') {
        this.#convergeStaleLiveRow(row, check.record.reason ?? 'exited', check.record);
        return false;
      }

      const freshRow = this.#store.getTerminal(row.terminalId);
      if (
        !freshRow ||
        freshRow.state !== 'live' ||
        !sameIdentity(rowIdentity(freshRow), identity) ||
        this.#disposing ||
        state.subscribers.size === 0
      ) {
        return false;
      }

      if (
        state.upstream &&
        sameIdentity(state.upstream, identity) &&
        state.upstream.closeAttach !== undefined &&
        state.upstream.closeEvents !== undefined
      ) {
        return true;
      }

      this.#teardownUpstream(row.terminalId);

      const upstream: UpstreamObserver = { ...identity };
      state.upstream = upstream;

      let handleAttach: { readonly close: () => void };
      try {
        handleAttach = await this.#transport.attachObserve(
          row.address,
          {
            cols: freshRow.cols,
            rows: freshRow.rows,
            observe: true,
            resize_notifications: true
          },
          {
            onData: (chunk) => {
              if (state.upstream !== upstream) return;
              const current = this.#store.getTerminal(row.terminalId);
              if (!current || !sameIdentity(upstream, rowIdentity(current))) return;
              this.#emit(row.terminalId, {
                type: 'output',
                generation: current.generation,
                data: chunk,
                encoding: 'utf8'
              });
            },
            onResize: (cols, rows) => {
              if (state.upstream !== upstream) return;
              const current = this.#store.getTerminal(row.terminalId);
              if (!current || !sameIdentity(upstream, rowIdentity(current))) return;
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
              this.#handleUpstreamDropped(row.terminalId, upstream);
            }
          }
        );
      } catch (error) {
        if (state.upstream === upstream) state.upstream = undefined;
        throw error;
      }

      if (state.upstream !== upstream || state.subscribers.size === 0 || this.#disposing) {
        if (state.upstream === upstream) state.upstream = undefined;
        handleAttach.close();
        return false;
      }
      upstream.closeAttach = handleAttach.close;

      // Re-verify full native identity & persisted row after attachObserve before subscribeEvents.
      const checkBeforeEvents = await this.#inspectOwnedIdentity(identity);
      const rowBeforeEvents = this.#store.getTerminal(row.terminalId);
      if (
        state.upstream !== upstream ||
        state.subscribers.size === 0 ||
        this.#disposing ||
        checkBeforeEvents.status !== 'matched' ||
        checkBeforeEvents.record.state !== 'live' ||
        !rowBeforeEvents ||
        rowBeforeEvents.state !== 'live' ||
        !sameIdentity(rowIdentity(rowBeforeEvents), identity)
      ) {
        if (state.upstream === upstream) {
          this.#teardownUpstream(row.terminalId);
        } else {
          handleAttach.close();
        }
        if (checkBeforeEvents.status !== 'matched') {
          const reason =
            checkBeforeEvents.status === 'core_stopped' || checkBeforeEvents.status === 'core_mismatch'
              ? 'core_restarted'
              : checkBeforeEvents.status === 'identity_mismatch'
                ? 'identity_mismatch'
                : 'exited';
          this.#convergeStaleLiveRow(row, reason);
        } else if (checkBeforeEvents.record.state !== 'live') {
          this.#convergeStaleLiveRow(
            row,
            checkBeforeEvents.record.reason ?? 'exited',
            checkBeforeEvents.record
          );
        }
        return false;
      }

      let handleEvents: { readonly close: () => void };
      try {
        handleEvents = await this.#transport.subscribeEvents(row.address, {
          onEvent: (ev: HerdrCoreEvent) => {
            if (state.upstream !== upstream) return;
            const current = this.#store.getTerminal(row.terminalId);
            if (!current || !sameIdentity(upstream, rowIdentity(current))) return;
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
            if (
              ev.cols !== undefined &&
              ev.rows !== undefined &&
              (ev.cols !== current.cols || ev.rows !== current.rows)
            ) {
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
            if (
              ev.kind === 'finished' ||
              ev.kind === 'lost' ||
              ev.kind === 'removed' ||
              ev.state === 'finished'
            ) {
              patch.state = 'finished';
              patch.nativeStatus = null;
              if (ev.exit_code !== undefined) patch.exitCode = ev.exit_code;
              if (ev.signal !== undefined) {
                patch.signal = ev.signal === null ? null : String(ev.signal);
              }
              if (ev.reason !== undefined) patch.exitReason = ev.reason;
              changed = true;
            }
            if (!changed) return;
            const updated = this.#store.updateTerminalState(row.terminalId, patch);
            if (!updated) return;
            if (updated.state !== 'live') {
              this.#clearControl(row.terminalId, updated.generation, true);
              this.#teardownUpstream(row.terminalId);
            }
            this.#emit(row.terminalId, {
              type: 'state',
              generation: updated.generation,
              snapshot: this.#snapshot(updated)
            });
          },
          onClose: () => {
            this.#handleUpstreamDropped(row.terminalId, upstream);
          }
        });
      } catch (error) {
        if (state.upstream === upstream) {
          this.#teardownUpstream(row.terminalId);
        } else {
          handleAttach.close();
        }
        throw error;
      }

      if (state.upstream !== upstream || state.subscribers.size === 0 || this.#disposing) {
        if (state.upstream === upstream) {
          this.#teardownUpstream(row.terminalId);
        }
        handleEvents.close();
        return false;
      }
      upstream.closeEvents = handleEvents.close;
      return true;
    })();

    state.upstreamConnecting = { identity, promise: connectPromise };
    try {
      return await connectPromise;
    } finally {
      if (state.upstreamConnecting?.promise === connectPromise) {
        state.upstreamConnecting = undefined;
      }
    }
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
        if (this.#disposing) return;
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
    const operationId =
      request.operationId === undefined ? undefined : requireNonEmpty(request.operationId, 'operationId');
    this.#authorize('interactive_terminal.create', {
      runtimeId,
      workspaceDirectory: directory,
      ...(operationId === undefined ? {} : { operationId })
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
    this.#assertBackendAvailable();

    return this.#trackInFlight(async () => {
      this.#assertOpen();
      const requestHash = hashPayload({ kind: 'create', runtimeId, directory, size });
      if (operationId !== undefined) {
        const reservation = this.#reserveOperationOrReplay<InteractiveTerminalSnapshot>({
          operationId,
          terminalId: CREATE_OPERATION_SCOPE,
          kind: 'create',
          requestHash
        });
        if (!reservation.reserved) {
          return reservation.receipt;
        }
      }

      let sideEffectStarted = false;
      try {
        const terminalId = this.#idFactory();
        const core = await this.#transport.ensureStarted();
        this.#assertOpen();

        sideEffectStarted = true;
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

        if (this.#disposing) {
          await this.#cleanupFreshlySpawnedRecord(core.coreId, record);
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Interactive terminal service is closing.',
            'interactive_terminal_unavailable'
          );
        }

        if (
          typeof record.pid !== 'number' ||
          !Number.isInteger(record.pid) ||
          record.pid < 2 ||
          typeof record.created_ms !== 'number' ||
          !Number.isFinite(record.created_ms)
        ) {
          await this.#cleanupFreshlySpawnedRecord(core.coreId, record);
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
          signal:
            record.signal === null || record.signal === undefined ? null : String(record.signal),
          exitReason: record.reason ?? null,
          createdAt: now,
          updatedAt: now,
          closedAt: null
        });
        this.#recordOwnedLive(terminalId, row, record.trackedProcessKey);

        const snapshot = this.#snapshot(row);
        if (operationId !== undefined) {
          this.#store.completeOperation(operationId, JSON.stringify(snapshot), now);
        }
        return snapshot;
      } catch (error) {
        if (operationId !== undefined) {
          if (!sideEffectStarted) {
            this.#store.releasePendingOperation(operationId);
          } else {
            this.#store.markOperationAmbiguous(operationId, this.#now());
          }
        }
        throw error;
      }
    });
  }

  async #tryReadScreenForRow(
    row: InteractiveTerminalRow
  ): Promise<
    | { readonly kind: 'ok'; readonly screen: InteractiveTerminalScreenSnapshot }
    | { readonly kind: 'unavailable'; readonly reason: string }
  > {
    if (row.state === 'closed') {
      return { kind: 'unavailable', reason: 'closed' };
    }
    const check = await this.#inspectOwnedIdentity(rowIdentity(row));
    if (check.status !== 'matched') {
      const reason =
        check.status === 'core_stopped' || check.status === 'core_mismatch'
          ? 'core_restarted'
          : check.status === 'identity_mismatch'
            ? 'identity_mismatch'
            : 'exited';
      this.#convergeStaleLiveRow(row, reason);
      return { kind: 'unavailable', reason };
    }
    if (row.state === 'live' && check.record.state !== 'live') {
      this.#convergeStaleLiveRow(row, check.record.reason ?? 'exited', check.record);
    }
    const result = await this.#transport.readScreen(row.address, { lines: 0 });
    return {
      kind: 'ok',
      screen: {
        terminalId: row.terminalId,
        generation: row.generation,
        cols: check.record.cols,
        rows: check.record.rows,
        text: result.text,
        complete: result.complete,
        how: result.how,
        ...(result.why === undefined ? {} : { why: result.why }),
        capturedAt: this.#now()
      }
    };
  }

  async readScreen(terminalId: Uuid): Promise<InteractiveTerminalScreenSnapshot> {
    this.#assertOpen();
    this.#authorize('interactive_terminal.observe', { terminalId });
    return this.#trackInFlight(async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      const outcome = await this.#tryReadScreenForRow(row);
      if (outcome.kind !== 'ok') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Interactive terminal '${terminalId}' native screen is not available (${outcome.reason}).`,
          'terminal_not_live'
        );
      }
      return outcome.screen;
    });
  }

  async subscribe(
    terminalId: Uuid,
    options: InteractiveTerminalSubscriptionOptions
  ): Promise<() => void> {
    this.#assertOpen();
    this.#authorize('interactive_terminal.observe', { terminalId });
    this.#requireRow(terminalId);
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
      if (viewerId !== undefined && !this.#disposing) {
        this.#scheduleLeaseReleaseIfDisconnected(terminalId, viewerId);
      }
    };

    try {
      await this.#trackInFlight(async () => {
        let delivered = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (entry.closed || this.#disposing) return;
          let currentRow = this.#requireRow(terminalId);

          if (currentRow.state === 'live') {
            await this.#ensureUpstream(currentRow);
            if (entry.closed || this.#disposing) return;
            currentRow = this.#requireRow(terminalId);
          }

          const attemptGeneration = currentRow.generation;
          buffered.length = 0;
          const snapshotSequence = ++state.sequence;

          let screen: InteractiveTerminalScreenSnapshot;
          if (currentRow.state === 'closed') {
            screen = {
              terminalId: currentRow.terminalId,
              generation: currentRow.generation,
              cols: currentRow.cols,
              rows: currentRow.rows,
              text: '',
              complete: true,
              how: 'screen',
              capturedAt: this.#now()
            };
          } else {
            const readOutcome = await this.#tryReadScreenForRow(currentRow);
            if (entry.closed || this.#disposing) return;
            if (readOutcome.kind === 'ok') {
              screen = readOutcome.screen;
            } else {
              const latestAfterRead = this.#requireRow(terminalId);
              if (latestAfterRead.generation !== attemptGeneration) {
                continue;
              }
              screen = {
                terminalId: latestAfterRead.terminalId,
                generation: latestAfterRead.generation,
                cols: latestAfterRead.cols,
                rows: latestAfterRead.rows,
                text: '',
                complete: false,
                how: 'unavailable',
                why: readOutcome.reason,
                capturedAt: this.#now()
              };
            }
          }

          if (entry.closed || this.#disposing) return;
          const latestRow = this.#requireRow(terminalId);
          if (latestRow.generation !== attemptGeneration) {
            continue;
          }

          options.onEvent({
            type: 'snapshot',
            sequence: snapshotSequence,
            terminalId: latestRow.terminalId,
            generation: latestRow.generation,
            occurredAt: this.#now(),
            snapshot: this.#snapshot(latestRow),
            screen
          });
          snapshotDelivered = true;
          delivered = true;

          const toFlush = buffered
            .splice(0)
            .filter((ev) => ev.sequence > snapshotSequence && ev.generation === attemptGeneration)
            .sort((a, b) => a.sequence - b.sequence);
          for (const pending of toFlush) {
            if (!entry.closed) options.onEvent(pending);
          }
          break;
        }

        if (!delivered && !entry.closed && !this.#disposing) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Interactive terminal generation changed repeatedly while establishing stream snapshot.',
            'terminal_generation_mismatch'
          );
        }
      });
    } catch (error) {
      unsubscribe();
      throw error;
    }

    return unsubscribe;
  }

  async #verifyLiveIdentity(row: InteractiveTerminalRow): Promise<void> {
    const check = await this.#inspectOwnedIdentity(rowIdentity(row));
    if (check.status === 'core_stopped') {
      this.#convergeStaleLiveRow(row, 'core_restarted');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive terminal core is no longer running; operation rejected with zero bytes delivered.',
        'terminal_not_live'
      );
    }
    if (check.status === 'core_mismatch' || check.status === 'identity_mismatch') {
      this.#convergeStaleLiveRow(
        row,
        check.status === 'core_mismatch' ? 'core_restarted' : 'identity_mismatch'
      );
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Live terminal identity no longer matches recorded generation; operation rejected with zero bytes delivered.',
        'terminal_generation_mismatch'
      );
    }
    if (check.status === 'missing' || check.record.state !== 'live') {
      this.#convergeStaleLiveRow(
        row,
        check.status === 'matched' ? (check.record.reason ?? 'exited') : 'exited',
        check.status === 'matched' ? check.record : undefined
      );
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive terminal process is no longer live; operation rejected with zero bytes delivered.',
        'terminal_not_live'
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
          // Only cancel a pending disconnect release timer if this viewer actually has an active SSE stream.
          if (this.#countViewerStreams(state, viewerId) > 0) {
            this.#cancelDisconnectTimer(state);
          }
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
    execute: (
      row: InteractiveTerminalRow
    ) => Promise<
      Omit<
        InteractiveTerminalWriteReceipt,
        'operationId' | 'terminalId' | 'generation' | 'kind' | 'accepted' | 'recordedAt'
      >
    >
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

      // Step 3: atomic global operationId reservation / idempotent replay / ambiguity fence.
      const requestHash = hashPayload({
        kind,
        terminalId,
        generation: fence.generation,
        viewerId,
        leaseId,
        payload: payloadForHash
      });
      const reservation = this.#reserveOperationOrReplay<InteractiveTerminalWriteReceipt>({
        operationId,
        terminalId,
        kind,
        requestHash
      });
      if (!reservation.reserved) {
        return reservation.receipt;
      }

      let sideEffectStarted = false;
      try {
        // Step 4: full live Herdr Core identity check before sending any bytes (zero side effects).
        await this.#verifyLiveIdentity(row);
        this.#assertOpen();

        sideEffectStarted = true;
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
        this.#store.completeOperation(operationId, JSON.stringify(receipt), now);
        return receipt;
      } catch (error) {
        if (!sideEffectStarted) {
          this.#store.releasePendingOperation(operationId);
        } else {
          this.#store.markOperationAmbiguous(operationId, this.#now());
        }
        throw error;
      }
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
    validateOptionalSize(request.cols, request.rows);
    this.#authorize('interactive_terminal.control', { terminalId, operationId });

    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      // Hash strictly stable caller arguments rather than mutable current row cols/rows.
      const requestHash = hashPayload({
        kind: 'recreate',
        terminalId,
        expectedGeneration: request.expectedGeneration,
        cols: request.cols ?? null,
        rows: request.rows ?? null
      });
      const reservation = this.#reserveOperationOrReplay<InteractiveTerminalSnapshot>({
        operationId,
        terminalId,
        kind: 'recreate',
        requestHash
      });
      if (!reservation.reserved) {
        return reservation.receipt;
      }

      let sideEffectStarted = false;
      try {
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
        this.#assertBackendAvailable();
        const size = normalizeSize(request.cols, request.rows, row.cols, row.rows);
        this.#assertOpen();

        const nextGeneration = row.generation + 1;
        const enterMutation = () => {
          if (sideEffectStarted) return;
          sideEffectStarted = true;
          const mutationNow = this.#now();
          this.#clearControl(terminalId, row.generation, true);
          this.#store.markTerminalLeasesReleased(terminalId, mutationNow);
          this.#teardownUpstream(terminalId);
        };

        // Read-only identity inspection runs BEFORE enterMutation(); only the first mutating native
        // action (kill/rm/verifyProcessExited or runTerminal) flips sideEffectStarted = true.
        await this.#terminateOwnedNative(terminalId, rowIdentity(row), {
          beforeMutate: enterMutation
        });

        if (this.#disposing) {
          if (sideEffectStarted) {
            this.#store.updateTerminalState(terminalId, {
              state: 'finished',
              nativeStatus: null,
              exitReason: 'runtime_closed',
              updatedAt: this.#now()
            });
          }
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Interactive terminal service is closing.',
            'interactive_terminal_unavailable'
          );
        }

        let nextRecord: HerdrTerminalRecord;
        let core: { readonly coreId: string; readonly pid: number };
        try {
          core = await this.#transport.ensureStarted();
          this.#assertOpen();
          enterMutation();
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
          if (sideEffectStarted) {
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
              exitReason: this.#disposing ? 'runtime_closed' : 'recreate_failed',
              updatedAt: this.#now()
            });
          }
          throw error;
        }

        if (this.#disposing) {
          await this.#cleanupFreshlySpawnedRecord(core.coreId, nextRecord);
          this.#store.updateTerminalGeneration(terminalId, {
            generation: nextGeneration,
            coreId: core.coreId,
            address: nextRecord.address,
            pid: typeof nextRecord.pid === 'number' ? nextRecord.pid : row.pid,
            createdMs: nextRecord.created_ms,
            cols: size.cols,
            rows: size.rows,
            state: 'finished',
            nativeStatus: null,
            turn: 0,
            exitCode: null,
            signal: null,
            exitReason: 'runtime_closed',
            updatedAt: this.#now()
          });
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Interactive terminal service is closing.',
            'interactive_terminal_unavailable'
          );
        }

        if (
          typeof nextRecord.pid !== 'number' ||
          !Number.isInteger(nextRecord.pid) ||
          nextRecord.pid < 2 ||
          typeof nextRecord.created_ms !== 'number' ||
          !Number.isFinite(nextRecord.created_ms)
        ) {
          await this.#cleanupFreshlySpawnedRecord(core.coreId, nextRecord);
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
        this.#recordOwnedLive(terminalId, updated, nextRecord.trackedProcessKey);

        const snapshot = this.#snapshot(updated);
        this.#store.completeOperation(operationId, JSON.stringify(snapshot), this.#now());

        // Isolated post-commit refresh: keep original completed receipt as return value,
        // inspect latest persisted row + live dual-channel upstream before emitting/closing.
        const state = this.#stateFor(terminalId);
        if (state.subscribers.size > 0 && updated.state === 'live') {
          let readOutcome:
            | { readonly kind: 'ok'; readonly screen: InteractiveTerminalScreenSnapshot }
            | { readonly kind: 'unavailable'; readonly reason: string }
            | undefined;
          let refreshFailed = false;
          try {
            const upstreamReady = await this.#ensureUpstream(updated);
            if (upstreamReady) {
              readOutcome = await this.#tryReadScreenForRow(updated);
            }
          } catch {
            refreshFailed = true;
          }

          const currentRow = this.#store.getTerminal(terminalId);
          const stillSameIdentity =
            currentRow !== undefined && sameIdentity(rowIdentity(currentRow), rowIdentity(updated));
          const upstreamActive =
            state.upstream !== undefined &&
            sameIdentity(state.upstream, rowIdentity(updated)) &&
            state.upstream.closeAttach !== undefined &&
            state.upstream.closeEvents !== undefined;

          if (stillSameIdentity) {
            const currentSnapshot = this.#snapshot(currentRow);
            if (!refreshFailed && readOutcome?.kind === 'ok') {
              this.#emit(terminalId, {
                type: 'snapshot',
                generation: currentRow.generation,
                snapshot: currentSnapshot,
                screen: readOutcome.screen
              });
            } else if (currentRow.state === 'live') {
              this.#emit(terminalId, {
                type: 'state',
                generation: currentRow.generation,
                snapshot: currentSnapshot
              });
            }
            if (refreshFailed || !upstreamActive) {
              this.#teardownUpstream(terminalId);
              this.#closeSubscribers(terminalId, state);
            }
          }
        } else {
          this.#emit(terminalId, {
            type: 'state',
            generation: updated.generation,
            snapshot
          });
        }
        return snapshot;
      } catch (error) {
        if (!sideEffectStarted) {
          this.#store.releasePendingOperation(operationId);
        } else {
          this.#store.markOperationAmbiguous(operationId, this.#now());
        }
        throw error;
      }
    });
  }

  async closeTerminal(terminalId: Uuid): Promise<InteractiveTerminalSnapshot> {
    this.#assertOpen();
    this.#authorize('interactive_terminal.close', { terminalId });
    return this.#withTerminalLock(terminalId, async () => {
      this.#assertOpen();
      const row = this.#requireRow(terminalId);
      if (row.state === 'closed') {
        this.#ownedLiveTerminals.delete(terminalId);
        return this.#snapshot(row);
      }

      const now = this.#now();
      const wasLive = row.state === 'live';
      const detachLocal = () => {
        this.#clearControl(terminalId, row.generation, true);
        this.#store.markTerminalLeasesReleased(terminalId, now);
        this.#teardownUpstream(terminalId);
      };

      const teardown = await this.#terminateOwnedNative(terminalId, rowIdentity(row), {
        beforeMutate: detachLocal
      });
      detachLocal();

      if (wasLive && teardown.outcome === 'mismatch') {
        // First discovery of a mismatched stale live row converges ONLY to finished (closedAt: null).
        const converged = this.#store.updateTerminalState(terminalId, {
          state: 'finished',
          nativeStatus: null,
          exitReason: teardown.reason,
          updatedAt: now
        })!;
        const snapshot = this.#snapshot(converged);
        this.#emit(terminalId, {
          type: 'state',
          generation: converged.generation,
          snapshot
        });
        return snapshot;
      }

      const updated = this.#store.updateTerminalState(terminalId, {
        state: 'closed',
        nativeStatus: null,
        exitReason: row.exitReason ?? 'closed',
        closedAt: row.closedAt ?? now,
        updatedAt: now
      })!;
      const snapshot = this.#snapshot(updated);
      this.#emit(terminalId, {
        type: 'state',
        generation: updated.generation,
        snapshot
      });
      const state = this.#stateFor(terminalId);
      this.#closeSubscribers(terminalId, state);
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
        this.#closeSubscribers(terminalId, state);
      }

      while (this.#inFlight.size > 0) {
        await Promise.allSettled([...this.#inFlight]);
      }

      for (const [terminalId, state] of this.#states.entries()) {
        this.#cancelDisconnectTimer(state);
        state.control = null;
        this.#teardownUpstream(terminalId);
        this.#closeSubscribers(terminalId, state);
      }

      let primaryError: unknown;
      const ownedLive = [...this.#ownedLiveTerminals.entries()];

      for (const [terminalId, owned] of ownedLive) {
        let teardown: NativeTeardownResult | undefined;
        try {
          teardown = await this.#terminateOwnedNative(terminalId, owned);
        } catch (error) {
          primaryError ??= error;
        }

        if (teardown !== undefined) {
          try {
            this.#store.markTerminalLeasesReleased(terminalId, now);
            const current = this.#store.getTerminal(terminalId);
            if (current && current.state !== 'closed' && sameIdentity(rowIdentity(current), owned)) {
              if (current.state === 'live' && teardown.outcome === 'mismatch') {
                this.#store.updateTerminalState(terminalId, {
                  state: 'finished',
                  nativeStatus: null,
                  exitReason: teardown.reason,
                  updatedAt: now
                });
              } else {
                this.#store.updateTerminalState(terminalId, {
                  state: 'closed',
                  nativeStatus: null,
                  exitReason: current.exitReason ?? 'runtime_closed',
                  closedAt: current.closedAt ?? now,
                  updatedAt: now
                });
              }
            }
          } catch (error) {
            primaryError ??= error;
          }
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
