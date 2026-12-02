import type {
  InteractiveTerminalControlLease,
  InteractiveTerminalEvent,
  InteractiveTerminalIdentity,
  InteractiveTerminalNativeStatus,
  InteractiveTerminalScreenSnapshot,
  InteractiveTerminalSnapshot,
  InteractiveTerminalState,
  InteractiveTerminalWriteReceipt
} from './types.js';

const TERMINAL_STATES: ReadonlySet<string> = new Set<InteractiveTerminalState>([
  'live',
  'finished',
  'closed'
]);

const NATIVE_STATUSES: ReadonlySet<string> = new Set<InteractiveTerminalNativeStatus>([
  'idle',
  'working',
  'done',
  'blocked',
  'error'
]);

const WRITE_KINDS: ReadonlySet<string> = new Set(['input', 'keys', 'interrupt', 'resize']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

export function extractStrictDataEnvelope(parsed: unknown): { readonly ok: true; readonly data: unknown } | { readonly ok: false } {
  if (!isPlainObject(parsed)) return { ok: false };
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'data') return { ok: false };
  return { ok: true, data: parsed.data };
}

export function parseIdentity(value: unknown): InteractiveTerminalIdentity | null {
  if (!isPlainObject(value)) return null;
  if (
    !isNonEmptyString(value.coreId) ||
    !isNonEmptyString(value.address) ||
    !isPositiveInt(value.pid) ||
    typeof value.createdMs !== 'number' ||
    !Number.isFinite(value.createdMs)
  ) {
    return null;
  }
  return {
    coreId: value.coreId,
    address: value.address,
    pid: value.pid,
    createdMs: value.createdMs
  };
}

export function parseControlLease(value: unknown): InteractiveTerminalControlLease | null {
  if (!isPlainObject(value)) return null;
  if (
    !isNonEmptyString(value.leaseId) ||
    !isNonEmptyString(value.viewerId) ||
    !isPositiveInt(value.leaseVersion) ||
    !isNonEmptyString(value.acquiredAt)
  ) {
    return null;
  }
  return {
    leaseId: value.leaseId,
    viewerId: value.viewerId,
    leaseVersion: value.leaseVersion,
    acquiredAt: value.acquiredAt
  };
}

export function parseInteractiveTerminalSnapshot(
  value: unknown
): InteractiveTerminalSnapshot | null {
  if (!isPlainObject(value)) return null;
  if (
    !isNonEmptyString(value.terminalId) ||
    !isNonEmptyString(value.runtimeId) ||
    value.runtimeKind !== 'codex' ||
    !isNonEmptyString(value.workspaceDirectory) ||
    !isPositiveInt(value.generation) ||
    typeof value.state !== 'string' ||
    !TERMINAL_STATES.has(value.state) ||
    !isPositiveInt(value.cols) ||
    !isPositiveInt(value.rows) ||
    !isNonNegativeInt(value.turn) ||
    !isNullableNumber(value.exitCode) ||
    !isNullableString(value.signal) ||
    !isNullableString(value.exitReason) ||
    !isNonEmptyString(value.createdAt) ||
    !isNullableString(value.closedAt)
  ) {
    return null;
  }

  const identity = parseIdentity(value.identity);
  if (identity === null) return null;

  let control: InteractiveTerminalControlLease | null;
  if (value.control === null) {
    control = null;
  } else {
    control = parseControlLease(value.control);
    if (control === null) return null;
  }

  let nativeStatus: InteractiveTerminalNativeStatus | null | undefined;
  if (value.nativeStatus === undefined) {
    nativeStatus = undefined;
  } else if (value.nativeStatus === null) {
    nativeStatus = null;
  } else if (typeof value.nativeStatus === 'string' && NATIVE_STATUSES.has(value.nativeStatus)) {
    nativeStatus = value.nativeStatus as InteractiveTerminalNativeStatus;
  } else {
    return null;
  }

  return {
    terminalId: value.terminalId,
    runtimeId: value.runtimeId,
    runtimeKind: 'codex',
    workspaceDirectory: value.workspaceDirectory,
    generation: value.generation,
    identity,
    state: value.state as InteractiveTerminalState,
    cols: value.cols,
    rows: value.rows,
    ...(nativeStatus === undefined ? {} : { nativeStatus }),
    turn: value.turn,
    exitCode: value.exitCode,
    signal: value.signal,
    exitReason: value.exitReason,
    control,
    createdAt: value.createdAt,
    closedAt: value.closedAt
  };
}

export function parseInteractiveTerminalList(
  value: unknown
): readonly InteractiveTerminalSnapshot[] | null {
  if (!Array.isArray(value)) return null;
  const result: InteractiveTerminalSnapshot[] = [];
  for (const item of value) {
    const parsed = parseInteractiveTerminalSnapshot(item);
    if (parsed === null) return null;
    result.push(parsed);
  }
  return result;
}

export function parseInteractiveTerminalScreen(
  value: unknown
): InteractiveTerminalScreenSnapshot | null {
  if (!isPlainObject(value)) return null;
  if (
    !isNonEmptyString(value.terminalId) ||
    !isPositiveInt(value.generation) ||
    !isPositiveInt(value.cols) ||
    !isPositiveInt(value.rows) ||
    typeof value.text !== 'string' ||
    typeof value.complete !== 'boolean' ||
    typeof value.how !== 'string' ||
    !isNonEmptyString(value.capturedAt)
  ) {
    return null;
  }
  if (value.why !== undefined && value.why !== null && typeof value.why !== 'string') {
    return null;
  }
  return {
    terminalId: value.terminalId,
    generation: value.generation,
    cols: value.cols,
    rows: value.rows,
    text: value.text,
    complete: value.complete,
    how: value.how,
    ...(value.why === undefined ? {} : { why: value.why }),
    capturedAt: value.capturedAt
  };
}

export function parseInteractiveTerminalWriteReceipt(
  value: unknown
): InteractiveTerminalWriteReceipt | null {
  if (!isPlainObject(value)) return null;
  if (
    !isNonEmptyString(value.operationId) ||
    !isNonEmptyString(value.terminalId) ||
    !isPositiveInt(value.generation) ||
    typeof value.kind !== 'string' ||
    !WRITE_KINDS.has(value.kind) ||
    value.accepted !== true ||
    !isNonEmptyString(value.recordedAt)
  ) {
    return null;
  }
  if (value.status !== undefined && value.status !== null && typeof value.status !== 'string') {
    return null;
  }
  if (value.turn !== undefined && !isNonNegativeInt(value.turn)) return null;
  if (value.outcome !== undefined && typeof value.outcome !== 'string') return null;
  if (value.key !== undefined && typeof value.key !== 'string') return null;
  if (value.cols !== undefined && !isPositiveInt(value.cols)) return null;
  if (value.rows !== undefined && !isPositiveInt(value.rows)) return null;

  return {
    operationId: value.operationId,
    terminalId: value.terminalId,
    generation: value.generation,
    kind: value.kind as InteractiveTerminalWriteReceipt['kind'],
    accepted: true,
    ...(value.status === undefined ? {} : { status: value.status }),
    ...(value.turn === undefined ? {} : { turn: value.turn }),
    ...(value.outcome === undefined ? {} : { outcome: value.outcome }),
    ...(value.key === undefined ? {} : { key: value.key }),
    ...(value.cols === undefined ? {} : { cols: value.cols }),
    ...(value.rows === undefined ? {} : { rows: value.rows }),
    recordedAt: value.recordedAt
  };
}

export function parseInteractiveTerminalEvent(value: unknown): InteractiveTerminalEvent | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.type !== 'string' ||
    !isPositiveInt(value.sequence) ||
    !isNonEmptyString(value.terminalId) ||
    !isPositiveInt(value.generation) ||
    !isNonEmptyString(value.occurredAt)
  ) {
    return null;
  }

  switch (value.type) {
    case 'snapshot': {
      const snapshot = parseInteractiveTerminalSnapshot(value.snapshot);
      const screen = parseInteractiveTerminalScreen(value.screen);
      if (snapshot === null || screen === null) return null;
      return {
        type: 'snapshot',
        sequence: value.sequence,
        terminalId: value.terminalId,
        generation: value.generation,
        occurredAt: value.occurredAt,
        snapshot,
        screen
      };
    }
    case 'output': {
      if (typeof value.data !== 'string' || value.encoding !== 'utf8') return null;
      return {
        type: 'output',
        sequence: value.sequence,
        terminalId: value.terminalId,
        generation: value.generation,
        occurredAt: value.occurredAt,
        data: value.data,
        encoding: 'utf8'
      };
    }
    case 'state': {
      const snapshot = parseInteractiveTerminalSnapshot(value.snapshot);
      if (snapshot === null) return null;
      return {
        type: 'state',
        sequence: value.sequence,
        terminalId: value.terminalId,
        generation: value.generation,
        occurredAt: value.occurredAt,
        snapshot
      };
    }
    case 'lease': {
      if (!isNonNegativeInt(value.leaseVersion)) return null;
      let control: InteractiveTerminalControlLease | null;
      if (value.control === null) {
        control = null;
      } else {
        control = parseControlLease(value.control);
        if (control === null) return null;
      }
      return {
        type: 'lease',
        sequence: value.sequence,
        terminalId: value.terminalId,
        generation: value.generation,
        occurredAt: value.occurredAt,
        control,
        leaseVersion: value.leaseVersion
      };
    }
    default:
      return null;
  }
}
