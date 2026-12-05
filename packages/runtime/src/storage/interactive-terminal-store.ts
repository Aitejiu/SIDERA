import {
  runtimeMigrations as baseRuntimeMigrations,
  type ModuleMigration
} from '../migrations.js';
import type {
  InteractiveTerminalNativeStatus,
  InteractiveTerminalState,
  Uuid
} from '../contracts.js';
import type { RuntimeDatabase } from '../store.js';

export const RUNTIME_SCHEMA_VERSION = 16;

export const interactiveTerminalMigrations: readonly ModuleMigration[] = [
  {
    id: '0012-runtime-interactive-terminals',
    statements: [
      `CREATE TABLE runtime_interactive_terminals (
        terminal_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        workspace_directory TEXT NOT NULL,
        generation INTEGER NOT NULL,
        core_id TEXT NOT NULL,
        address TEXT NOT NULL,
        pid INTEGER NOT NULL,
        created_ms INTEGER NOT NULL,
        cols INTEGER NOT NULL,
        rows INTEGER NOT NULL,
        state TEXT NOT NULL,
        native_status TEXT,
        turn INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER,
        signal TEXT,
        exit_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );`,
      `CREATE TABLE runtime_interactive_terminal_leases (
        lease_id TEXT PRIMARY KEY,
        terminal_id TEXT NOT NULL,
        viewer_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        lease_version INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        released_at TEXT
      );`,
      `CREATE INDEX runtime_interactive_terminal_leases_terminal
        ON runtime_interactive_terminal_leases(terminal_id, lease_version);`,
      `CREATE TABLE runtime_interactive_terminal_operations (
        operation_id TEXT PRIMARY KEY,
        terminal_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    ]
  }
];

export const runtimeInterruptOperationMigrations: readonly ModuleMigration[] = [
  {
    id: '0013-runtime-interrupt-operations',
    statements: [
      `CREATE TABLE IF NOT EXISTS runtime_interrupt_operations (
        operation_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    ]
  }
];

export const runtimeKindPreferenceMigrations: readonly ModuleMigration[] = [
  {
    id: '0014-runtime-kind-preferences',
    statements: [
      `CREATE TABLE IF NOT EXISTS runtime_kind_preferences (
        kind TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    ]
  }
];

export const runtimeTurnSnapshotMigrations: readonly ModuleMigration[] = [
  {
    id: '0015-runtime-turn-snapshots',
    statements: [
      `CREATE TABLE runtime_turn_snapshots (
        execution_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        reason_code TEXT,
        observed_at TEXT NOT NULL,
        files_json TEXT NOT NULL,
        more INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0
      );`
    ]
  }
];

export const runtimeCompactionOperationMigrations: readonly ModuleMigration[] = [
  {
    id: '0016-runtime-compaction-operations',
    statements: [
      `CREATE TABLE IF NOT EXISTS runtime_compaction_operations (
        operation_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        reason_code TEXT,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS runtime_compaction_operations_session
       ON runtime_compaction_operations(native_session_id, created_at);`
    ]
  }
];

export const runtimeMigrations: readonly ModuleMigration[] = [
  ...baseRuntimeMigrations,
  ...interactiveTerminalMigrations,
  ...runtimeInterruptOperationMigrations,
  ...runtimeKindPreferenceMigrations,
  ...runtimeTurnSnapshotMigrations,
  ...runtimeCompactionOperationMigrations
];

export type InteractiveTerminalOperationStatus = 'pending' | 'completed' | 'ambiguous';

export interface InteractiveTerminalRow {
  readonly terminalId: Uuid;
  readonly runtimeId: Uuid;
  readonly runtimeKind: 'codex';
  readonly workspaceDirectory: string;
  readonly generation: number;
  readonly coreId: string;
  readonly address: string;
  readonly pid: number;
  readonly createdMs: number;
  readonly cols: number;
  readonly rows: number;
  readonly state: InteractiveTerminalState;
  readonly nativeStatus?: InteractiveTerminalNativeStatus | null;
  readonly turn: number;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly exitReason?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string | null;
}

export interface InteractiveTerminalOperationRow {
  readonly operationId: Uuid;
  readonly terminalId: Uuid;
  readonly kind: string;
  readonly requestHash: string;
  readonly status: InteractiveTerminalOperationStatus;
  readonly receiptJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function asNativeStatus(value: unknown): InteractiveTerminalNativeStatus | null {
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

function toTerminalRow(raw: Record<string, unknown>): InteractiveTerminalRow {
  return {
    terminalId: String(raw.terminal_id),
    runtimeId: String(raw.runtime_id),
    runtimeKind: 'codex',
    workspaceDirectory: String(raw.workspace_directory),
    generation: Number(raw.generation),
    coreId: String(raw.core_id),
    address: String(raw.address),
    pid: Number(raw.pid),
    createdMs: Number(raw.created_ms),
    cols: Number(raw.cols),
    rows: Number(raw.rows),
    state: String(raw.state) as InteractiveTerminalState,
    nativeStatus: asNativeStatus(raw.native_status),
    turn: Number(raw.turn ?? 0),
    exitCode: raw.exit_code === null || raw.exit_code === undefined ? null : Number(raw.exit_code),
    signal: raw.signal === null || raw.signal === undefined ? null : String(raw.signal),
    exitReason:
      raw.exit_reason === null || raw.exit_reason === undefined ? null : String(raw.exit_reason),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    closedAt: raw.closed_at === null || raw.closed_at === undefined ? null : String(raw.closed_at)
  };
}

function toOperationRow(raw: Record<string, unknown>): InteractiveTerminalOperationRow {
  return {
    operationId: String(raw.operation_id),
    terminalId: String(raw.terminal_id),
    kind: String(raw.kind),
    requestHash: String(raw.request_hash),
    status: String(raw.status) as InteractiveTerminalOperationStatus,
    receiptJson:
      raw.receipt_json === null || raw.receipt_json === undefined ? null : String(raw.receipt_json),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at)
  };
}

export class InteractiveTerminalStore {
  readonly #db: RuntimeDatabase;

  constructor(db: RuntimeDatabase) {
    this.#db = db;
  }

  createTerminal(row: InteractiveTerminalRow): InteractiveTerminalRow {
    this.#db
      .prepare(
        `INSERT INTO runtime_interactive_terminals (
           terminal_id, runtime_id, runtime_kind, workspace_directory, generation,
           core_id, address, pid, created_ms, cols, rows, state, native_status,
           turn, exit_code, signal, exit_reason, created_at, updated_at, closed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.terminalId,
        row.runtimeId,
        row.runtimeKind,
        row.workspaceDirectory,
        row.generation,
        row.coreId,
        row.address,
        row.pid,
        row.createdMs,
        row.cols,
        row.rows,
        row.state,
        row.nativeStatus ?? null,
        row.turn,
        row.exitCode ?? null,
        row.signal ?? null,
        row.exitReason ?? null,
        row.createdAt,
        row.updatedAt,
        row.closedAt ?? null
      );
    return row;
  }

  getTerminal(terminalId: Uuid): InteractiveTerminalRow | undefined {
    const raw = this.#db
      .prepare('SELECT * FROM runtime_interactive_terminals WHERE terminal_id = ?')
      .get(terminalId) as Record<string, unknown> | undefined;
    return raw ? toTerminalRow(raw) : undefined;
  }

  listTerminals(): readonly InteractiveTerminalRow[] {
    const rows = this.#db
      .prepare('SELECT * FROM runtime_interactive_terminals ORDER BY created_at ASC, terminal_id ASC')
      .all() as Record<string, unknown>[];
    return rows.map(toTerminalRow);
  }

  updateTerminalState(
    terminalId: Uuid,
    patch: {
      readonly state?: InteractiveTerminalState;
      readonly cols?: number;
      readonly rows?: number;
      readonly nativeStatus?: InteractiveTerminalNativeStatus | null;
      readonly turn?: number;
      readonly exitCode?: number | null;
      readonly signal?: string | null;
      readonly exitReason?: string | null;
      readonly closedAt?: string | null;
      readonly updatedAt: string;
    }
  ): InteractiveTerminalRow | undefined {
    const current = this.getTerminal(terminalId);
    if (!current) return undefined;
    const next: InteractiveTerminalRow = {
      ...current,
      state: patch.state ?? current.state,
      cols: patch.cols ?? current.cols,
      rows: patch.rows ?? current.rows,
      nativeStatus: patch.nativeStatus !== undefined ? patch.nativeStatus : current.nativeStatus,
      turn: patch.turn ?? current.turn,
      exitCode: patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
      signal: patch.signal !== undefined ? patch.signal : current.signal,
      exitReason: patch.exitReason !== undefined ? patch.exitReason : current.exitReason,
      closedAt: patch.closedAt !== undefined ? patch.closedAt : current.closedAt,
      updatedAt: patch.updatedAt
    };
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminals
         SET state = ?, cols = ?, rows = ?, native_status = ?, turn = ?,
             exit_code = ?, signal = ?, exit_reason = ?, closed_at = ?, updated_at = ?
         WHERE terminal_id = ?`
      )
      .run(
        next.state,
        next.cols,
        next.rows,
        next.nativeStatus ?? null,
        next.turn,
        next.exitCode ?? null,
        next.signal ?? null,
        next.exitReason ?? null,
        next.closedAt ?? null,
        next.updatedAt,
        terminalId
      );
    return next;
  }

  updateTerminalGeneration(
    terminalId: Uuid,
    next: {
      readonly generation: number;
      readonly coreId: string;
      readonly address: string;
      readonly pid: number;
      readonly createdMs: number;
      readonly cols: number;
      readonly rows: number;
      readonly state: InteractiveTerminalState;
      readonly nativeStatus?: InteractiveTerminalNativeStatus | null;
      readonly turn: number;
      readonly exitCode?: number | null;
      readonly signal?: string | null;
      readonly exitReason?: string | null;
      readonly updatedAt: string;
    }
  ): InteractiveTerminalRow | undefined {
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminals
         SET generation = ?, core_id = ?, address = ?, pid = ?, created_ms = ?,
             cols = ?, rows = ?, state = ?, native_status = ?, turn = ?,
             exit_code = ?, signal = ?, exit_reason = ?, closed_at = NULL, updated_at = ?
         WHERE terminal_id = ?`
      )
      .run(
        next.generation,
        next.coreId,
        next.address,
        next.pid,
        next.createdMs,
        next.cols,
        next.rows,
        next.state,
        next.nativeStatus ?? null,
        next.turn,
        next.exitCode ?? null,
        next.signal ?? null,
        next.exitReason ?? null,
        next.updatedAt,
        terminalId
      );
    return this.getTerminal(terminalId);
  }

  recordLeaseIssued(input: {
    readonly leaseId: Uuid;
    readonly terminalId: Uuid;
    readonly viewerId: string;
    readonly generation: number;
    readonly leaseVersion: number;
    readonly acquiredAt: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_interactive_terminal_leases
           (lease_id, terminal_id, viewer_id, generation, lease_version, acquired_at, released_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        input.leaseId,
        input.terminalId,
        input.viewerId,
        input.generation,
        input.leaseVersion,
        input.acquiredAt
      );
  }

  markLeaseReleased(leaseId: Uuid, releasedAt: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminal_leases
         SET released_at = COALESCE(released_at, ?)
         WHERE lease_id = ?`
      )
      .run(releasedAt, leaseId);
  }

  markTerminalLeasesReleased(terminalId: Uuid, releasedAt: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminal_leases
         SET released_at = COALESCE(released_at, ?)
         WHERE terminal_id = ? AND released_at IS NULL`
      )
      .run(releasedAt, terminalId);
  }

  hasIssuedLease(terminalId: Uuid, leaseId: Uuid): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS found FROM runtime_interactive_terminal_leases
         WHERE terminal_id = ? AND lease_id = ?`
      )
      .get(terminalId, leaseId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  maxLeaseVersion(terminalId: Uuid): number {
    const row = this.#db
      .prepare(
        `SELECT COALESCE(MAX(lease_version), 0) AS max_version
         FROM runtime_interactive_terminal_leases
         WHERE terminal_id = ?`
      )
      .get(terminalId) as { max_version?: number } | undefined;
    return Number(row?.max_version ?? 0);
  }

  getOperation(operationId: Uuid): InteractiveTerminalOperationRow | undefined {
    const raw = this.#db
      .prepare('SELECT * FROM runtime_interactive_terminal_operations WHERE operation_id = ?')
      .get(operationId) as Record<string, unknown> | undefined;
    return raw ? toOperationRow(raw) : undefined;
  }

  tryReserveOperation(input: {
    readonly operationId: Uuid;
    readonly terminalId: Uuid;
    readonly kind: string;
    readonly requestHash: string;
    readonly createdAt: string;
  }):
    | { readonly reserved: true }
    | { readonly reserved: false; readonly existing: InteractiveTerminalOperationRow } {
    const txn = this.#db.transaction(() => {
      const existing = this.getOperation(input.operationId);
      if (existing) {
        return { reserved: false as const, existing };
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_interactive_terminal_operations
             (operation_id, terminal_id, kind, request_hash, status, receipt_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)`
        )
        .run(
          input.operationId,
          input.terminalId,
          input.kind,
          input.requestHash,
          input.createdAt,
          input.createdAt
        );
      return { reserved: true as const };
    });
    return txn();
  }

  completeOperation(operationId: Uuid, receiptJson: string, updatedAt: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminal_operations
         SET status = 'completed', receipt_json = ?, updated_at = ?
         WHERE operation_id = ?`
      )
      .run(receiptJson, updatedAt, operationId);
  }

  markOperationAmbiguous(operationId: Uuid, updatedAt: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_interactive_terminal_operations
         SET status = 'ambiguous', updated_at = ?
         WHERE operation_id = ? AND status = 'pending'`
      )
      .run(updatedAt, operationId);
  }

  releasePendingOperation(operationId: Uuid): void {
    this.#db
      .prepare(
        `DELETE FROM runtime_interactive_terminal_operations
         WHERE operation_id = ? AND status = 'pending'`
      )
      .run(operationId);
  }
}
