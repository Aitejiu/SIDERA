import {
  SIDERA_CONTRACT_VERSION,
  type ExecutionTurnSnapshotFile,
  type ExecutionTurnSnapshotReason,
  type ModelSelection,
  type RuntimeCompactionReceipt,
  type RuntimeInstallation,
  type RuntimeNativeHistoricalUsageInfo,
  type RuntimePreparationResourceSnapshot,
  type RuntimeUsageDailyBucket,
  type RuntimeUsageModelBreakdown,
  type RuntimeUsageScopeBreakdown,
  type RuntimeUsageSummary
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import type { NativeHistoricalUsageReadResult } from './oar/native-usage-reader.js';

export interface RuntimeStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface RuntimeDatabase {
  prepare(sql: string): RuntimeStatement;
  exec(sql: string): void;
  transaction<T>(fn: () => T): () => T;
}

export interface RuntimeProcessRow {
  readonly processId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly pid: number;
  readonly port: number;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly cacheDir: string;
  readonly state: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

export interface RuntimePreparationRow {
  readonly preparationId: string;
  readonly authSource?: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly processId: string;
  readonly agentId: string;
  readonly model: ModelSelection;
  readonly workspaceDirectory: string;
  readonly configPath: string;
  readonly createdAt: string;
  readonly resourceSnapshot?: RuntimePreparationResourceSnapshot;
}

export interface RuntimeSessionRow {
  readonly nativeSessionId: string;
  readonly authSource?: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly preparationId: string;
  readonly directory: string;
  readonly model: ModelSelection;
  readonly agentId: string;
  readonly title: string;
  readonly state: string;
  readonly lastMoveReceiptJson?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimeMoveReceipt {
  readonly attemptId: string;
  readonly reservationId: string;
  readonly fromDirectory: string;
  readonly targetDirectory: string;
  readonly completedAt: string;
}

export interface RuntimeOperationRow {
  readonly operationId: string;
  readonly requestHash: string;
  readonly status: string;
  readonly receiptJson?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimeInterruptOperationRow {
  readonly operationId: string;
  readonly executionId: string;
  readonly status: string;
  readonly receiptJson?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimePermissionOperationRow {
  readonly operationId: string;
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly expectedRevision: string;
  readonly requestHash: string;
  readonly status: string;
  readonly receiptJson?: string;
  readonly phase?: string;
  readonly senderProcessId?: string;
  readonly targetRulesJson?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimeRecoveryRow {
  readonly recoveryOperationId: string;
  readonly executionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly nativeSessionId: string;
  readonly nativeInputId: string;
  readonly requestHash: string;
  readonly intent: string;
  readonly status: string;
  readonly phase: string;
  readonly baselineAggregateId?: string;
  readonly baselineDurableSeq?: number;
  readonly receiptJson?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimeExecutionRow {
  readonly executionId: string;
  readonly operationId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly nativeSessionId?: string;
  readonly preparationId?: string;
  readonly state: string;
  readonly requestedModel: ModelSelection;
  readonly reportedModel?: ModelSelection;
  readonly nativeInputId?: string;
  readonly baselineMessageId?: string;
  readonly baselineDurableAggregateId?: string;
  readonly baselineDurableSeq?: number;
  readonly startedDurableAggregateId?: string;
  readonly startedDurableSeq?: number;
  readonly claimActive?: boolean;
  readonly lastEventSequence: number;
  readonly interruptOperationId?: string;
  readonly interruptStatus?: string;
  readonly reasonCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimeExecutionEventRow {
  readonly executionId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
  readonly nativeEventId?: string;
  readonly durableAggregateId?: string;
  readonly durableSeq?: number;
}

export interface RuntimeApprovalRow {
  readonly executionId: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly decision: string;
  readonly message?: string;
  readonly status: string;
  readonly reasonCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuntimePendingMoveRow {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly fromDirectory: string;
  readonly targetDirectory: string;
  readonly reservationId: string;
  readonly attemptId?: string;
  readonly state: 'pending' | 'rejected';
  readonly requestedAt: string;
  readonly updatedAt: string;
}

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function numberValueFrom(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function string(value: unknown): string {
  return String(value);
}

const RESOURCE_SNAPSHOT_SCHEMA = 'sidera.runtime-preparation-resources-v1';
const LEGACY_RESOURCE_SNAPSHOT_SCHEMA = 'workbench.runtime-preparation-resources-v1';

function parseResourceSnapshot(value: unknown): RuntimePreparationResourceSnapshot | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = JSON.parse(string(value)) as { readonly schema?: unknown };
  if (
    parsed.schema !== RESOURCE_SNAPSHOT_SCHEMA &&
    parsed.schema !== LEGACY_RESOURCE_SNAPSHOT_SCHEMA
  ) {
    return undefined;
  }
  return parsed as RuntimePreparationResourceSnapshot;
}

export class RuntimeStore {
  readonly #db: RuntimeDatabase;

  constructor(db: RuntimeDatabase) {
    this.#db = db;
  }

  findInstallationByPath(executablePath: string): RuntimeInstallation | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_installations WHERE executable_path = ?')
      .get(executablePath);
    return row ? this.#installation(record(row)) : undefined;
  }

  createInstallation(installation: RuntimeInstallation): RuntimeInstallation {
    this.#db
      .prepare(
        `INSERT INTO runtime_installations
         (runtime_id, kind, executable_path, version, capabilities_json, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        installation.runtimeId,
        installation.kind,
        installation.executablePath,
        installation.version,
        JSON.stringify(installation.capabilities),
        installation.registeredAt
      );
    return installation;
  }

  updateInstallationVersion(
    runtimeId: string,
    version: string,
    capabilities?: RuntimeInstallation['capabilities']
  ): RuntimeInstallation | undefined {
    if (capabilities === undefined) {
      this.#db
        .prepare('UPDATE runtime_installations SET version = ? WHERE runtime_id = ?')
        .run(version, runtimeId);
    } else {
      this.#db
        .prepare('UPDATE runtime_installations SET version = ?, capabilities_json = ? WHERE runtime_id = ?')
        .run(version, JSON.stringify(capabilities), runtimeId);
    }
    return this.getInstallation(runtimeId);
  }

  /**
   * Synchronously converges an installation registration by canonical
   * `executablePath` inside a single SQLite transaction so concurrent
   * `syncDiscovered()` and manual `register()` calls never create duplicate
   * `runtimeId`s for the same binary.
   */
  upsertInstallationByPath(
    candidate: RuntimeInstallation
  ): { readonly installation: RuntimeInstallation } | { readonly conflictKind: string } {
    return this.#db.transaction(() => {
      const existing = this.findInstallationByPath(candidate.executablePath);
      if (existing !== undefined) {
        if (existing.kind !== candidate.kind) {
          return { conflictKind: existing.kind };
        }
        if (
          existing.version === candidate.version &&
          JSON.stringify(existing.capabilities) === JSON.stringify(candidate.capabilities)
        ) {
          return { installation: existing };
        }
        const updated = this.updateInstallationVersion(
          existing.runtimeId,
          candidate.version,
          candidate.capabilities
        );
        return { installation: updated ?? existing };
      }
      return { installation: this.createInstallation(candidate) };
    })();
  }

  getInstallation(runtimeId: string): RuntimeInstallation | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_installations WHERE runtime_id = ?')
      .get(runtimeId);
    return row ? this.#installation(record(row)) : undefined;
  }

  listInstallations(): readonly RuntimeInstallation[] {
    return this.#db
      .prepare('SELECT * FROM runtime_installations ORDER BY registered_at')
      .all()
      .map((row) => this.#installation(record(row)));
  }

  listInstallationsByKind(kind: string): readonly RuntimeInstallation[] {
    return this.#db
      .prepare('SELECT * FROM runtime_installations WHERE kind = ? ORDER BY registered_at')
      .all(kind)
      .map((row) => this.#installation(record(row)));
  }

  getKindPreferences(): Readonly<Record<string, string>> {
    const rows = this.#db
      .prepare(
        `SELECT p.kind, p.runtime_id
         FROM runtime_kind_preferences p
         INNER JOIN runtime_installations i
           ON i.runtime_id = p.runtime_id AND i.kind = p.kind
         ORDER BY p.kind ASC`
      )
      .all();
    const preferences: Record<string, string> = {};
    for (const raw of rows) {
      const row = record(raw);
      preferences[string(row.kind)] = string(row.runtime_id);
    }
    return Object.freeze(preferences);
  }

  setKindPreference(kind: string, runtimeId: string, updatedAt: string): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_kind_preferences (kind, runtime_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(kind) DO UPDATE SET
           runtime_id = excluded.runtime_id,
           updated_at = excluded.updated_at`
      )
      .run(kind, runtimeId, updatedAt);
  }

  listKnownNativeSessionIdsForKind(kind: string): ReadonlySet<string> {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT s.native_session_id AS session_id
         FROM runtime_sessions s
         INNER JOIN runtime_installations i ON i.runtime_id = s.runtime_id
         WHERE i.kind = ? AND s.native_session_id IS NOT NULL AND s.native_session_id != ''
         UNION
         SELECT DISTINCT e.native_session_id AS session_id
         FROM runtime_executions e
         INNER JOIN runtime_installations i ON i.runtime_id = e.runtime_id
         WHERE i.kind = ? AND e.native_session_id IS NOT NULL AND e.native_session_id != ''`
      )
      .all(kind, kind);
    const ids = new Set<string>();
    for (const raw of rows) {
      const row = record(raw);
      const id = typeof row.session_id === 'string' ? row.session_id.trim() : '';
      if (id !== '') ids.add(id);
    }
    return ids;
  }

  #installation(row: Record<string, unknown>): RuntimeInstallation {
    return {
      runtimeId: string(row.runtime_id),
      kind: string(row.kind),
      executablePath: string(row.executable_path),
      version: string(row.version),
      capabilities: JSON.parse(string(row.capabilities_json)) as RuntimeInstallation['capabilities'],
      registeredAt: string(row.registered_at)
    };
  }

  addProcess(process: RuntimeProcessRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_processes
         (process_id, runtime_id, scope_id, snapshot_hash, pid, port, config_dir, data_dir,
          state_dir, cache_dir, state, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        process.processId,
        process.runtimeId,
        process.scopeId,
        process.snapshotHash,
        process.pid,
        process.port,
        process.configDir,
        process.dataDir,
        process.stateDir,
        process.cacheDir,
        process.state,
        process.createdAt,
        process.lastUsedAt
      );
  }

  getProcess(processId: string): RuntimeProcessRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_processes WHERE process_id = ?')
      .get(processId);
    return row ? this.#process(record(row)) : undefined;
  }

  findProcess(scopeId: string, snapshotHash: string): RuntimeProcessRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM runtime_processes
         WHERE scope_id = ? AND snapshot_hash = ? AND state = 'ready'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(scopeId, snapshotHash);
    return row ? this.#process(record(row)) : undefined;
  }

  updateProcessState(processId: string, state: string): void {
    this.#db
      .prepare('UPDATE runtime_processes SET state = ?, last_used_at = ? WHERE process_id = ?')
      .run(state, new Date().toISOString(), processId);
  }

  #process(row: Record<string, unknown>): RuntimeProcessRow {
    return {
      processId: string(row.process_id),
      runtimeId: string(row.runtime_id),
      scopeId: string(row.scope_id),
      snapshotHash: string(row.snapshot_hash),
      pid: number(row.pid),
      port: number(row.port),
      configDir: string(row.config_dir),
      dataDir: string(row.data_dir),
      stateDir: string(row.state_dir),
      cacheDir: string(row.cache_dir),
      state: string(row.state),
      createdAt: string(row.created_at),
      lastUsedAt: string(row.last_used_at)
    };
  }

  addPreparation(preparation: RuntimePreparationRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_preparations
         (preparation_id, auth_source, runtime_id, scope_id, snapshot_hash, process_id, agent_id,
          model_json, workspace_directory, config_path, created_at, resource_snapshot_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        preparation.preparationId,
        preparation.authSource ?? null,
        preparation.runtimeId,
        preparation.scopeId,
        preparation.snapshotHash,
        preparation.processId,
        preparation.agentId,
        JSON.stringify(preparation.model),
        preparation.workspaceDirectory,
        preparation.configPath,
        preparation.createdAt,
        preparation.resourceSnapshot === undefined
          ? null
          : JSON.stringify(preparation.resourceSnapshot)
      );
  }

  getPreparation(preparationId: string): RuntimePreparationRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_preparations WHERE preparation_id = ?')
      .get(preparationId);
    if (!row) return undefined;
    const value = record(row);
    return {
      preparationId: string(value.preparation_id),
      ...(value.auth_source === null || value.auth_source === undefined
        ? {}
        : { authSource: string(value.auth_source) }),
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      snapshotHash: string(value.snapshot_hash),
      processId: string(value.process_id),
      agentId: string(value.agent_id),
      model: JSON.parse(string(value.model_json)) as ModelSelection,
      workspaceDirectory: string(value.workspace_directory),
      configPath: string(value.config_path),
      createdAt: string(value.created_at),
      ...(parseResourceSnapshot(value.resource_snapshot_json) === undefined
        ? {}
        : { resourceSnapshot: parseResourceSnapshot(value.resource_snapshot_json)! })
    };
  }

  #preparationRow(value: Readonly<Record<string, unknown>>): RuntimePreparationRow {
    return {
      preparationId: string(value.preparation_id),
      ...(value.auth_source === null || value.auth_source === undefined
        ? {}
        : { authSource: string(value.auth_source) }),
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      snapshotHash: string(value.snapshot_hash),
      processId: string(value.process_id),
      agentId: string(value.agent_id),
      model: JSON.parse(string(value.model_json)) as ModelSelection,
      workspaceDirectory: string(value.workspace_directory),
      configPath: string(value.config_path),
      createdAt: string(value.created_at),
      ...(parseResourceSnapshot(value.resource_snapshot_json) === undefined
        ? {}
        : { resourceSnapshot: parseResourceSnapshot(value.resource_snapshot_json)! })
    };
  }

  addSession(session: RuntimeSessionRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_sessions
         (native_session_id, auth_source, runtime_id, scope_id, snapshot_hash, preparation_id, directory,
          model_json, agent_id, title, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        session.nativeSessionId,
        session.authSource ?? null,
        session.runtimeId,
        session.scopeId,
        session.snapshotHash,
        session.preparationId,
        session.directory,
        JSON.stringify(session.model),
        session.agentId,
        session.title,
        session.state,
        session.createdAt,
        session.updatedAt
      );
  }

  getSession(nativeSessionId: string): RuntimeSessionRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
      .get(nativeSessionId);
    if (!row) return undefined;
    const value = record(row);
    return {
      nativeSessionId: string(value.native_session_id),
      ...(value.auth_source === null || value.auth_source === undefined
        ? {}
        : { authSource: string(value.auth_source) }),
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      snapshotHash: string(value.snapshot_hash),
      preparationId: string(value.preparation_id),
      directory: string(value.directory),
      model: JSON.parse(string(value.model_json)) as ModelSelection,
      agentId: string(value.agent_id),
      title: string(value.title),
      state: string(value.state),
      ...(value.last_move_receipt_json === null || value.last_move_receipt_json === undefined
        ? {}
        : { lastMoveReceiptJson: string(value.last_move_receipt_json) }),
      createdAt: string(value.created_at),
      updatedAt: string(value.updated_at)
    };
  }

  updateSessionState(nativeSessionId: string, state: string): void {
    this.#db
      .prepare('UPDATE runtime_sessions SET state = ?, updated_at = ? WHERE native_session_id = ?')
      .run(state, new Date().toISOString(), nativeSessionId);
  }

  updateSessionDirectory(nativeSessionId: string, directory: string): void {
    this.#db
      .prepare('UPDATE runtime_sessions SET directory = ?, updated_at = ? WHERE native_session_id = ?')
      .run(directory, new Date().toISOString(), nativeSessionId);
  }

  #tableExists(name: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) !== undefined
    );
  }

  #columnExists(table: string, column: string): boolean {
    if (!this.#tableExists(table)) return false;
    const rows = this.#db.prepare(`PRAGMA table_info(${table})`).all() as readonly { name?: unknown }[];
    return rows.some((row) => row.name === column);
  }

  #hasPendingMove(nativeSessionId: string): boolean {
    if (!this.#tableExists('runtime_session_moves')) return false;
    return (
      this.#db
        .prepare(
          `SELECT 1 AS present FROM runtime_session_moves
           WHERE native_session_id = ? AND state = 'pending'`
        )
        .get(nativeSessionId) !== undefined
    );
  }

  #hasActiveExecutionForSession(nativeSessionId: string): boolean {
    if (!this.#tableExists('runtime_executions')) return false;
    const activeClause = this.#columnExists('runtime_executions', 'claim_active')
      ? 'claim_active = 1'
      : "state IN ('starting', 'running', 'waiting_approval', 'unknown')";
    return (
      this.#db
        .prepare(
          `SELECT 1 AS present FROM runtime_executions
           WHERE native_session_id = ? AND ${activeClause}`
        )
        .get(nativeSessionId) !== undefined
    );
  }

  #ensureInterruptOperationsTable(): void {
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS runtime_interrupt_operations (
        operation_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    );
  }

  getInterruptOperation(operationId: string): RuntimeInterruptOperationRow | undefined {
    if (!this.#tableExists('runtime_interrupt_operations')) return undefined;
    const row = this.#db
      .prepare('SELECT * FROM runtime_interrupt_operations WHERE operation_id = ?')
      .get(operationId);
    if (!row) return undefined;
    const value = record(row);
    return {
      operationId: string(value.operation_id),
      executionId: string(value.execution_id),
      status: string(value.status),
      ...(value.receipt_json === null || value.receipt_json === undefined
        ? {}
        : { receiptJson: string(value.receipt_json) }),
      createdAt: string(value.created_at),
      updatedAt: string(value.updated_at)
    };
  }

  #hasRecoveryOperation(operationId: string): boolean {
    if (!this.#tableExists('runtime_execution_recoveries')) return false;
    return (
      this.#db
        .prepare(
          'SELECT 1 AS present FROM runtime_execution_recoveries WHERE recovery_operation_id = ?'
        )
        .get(operationId) !== undefined
    );
  }

  /**
   * Atomically reserve a Session move. An existing `pending` reservation, an
   * active execution, or any existing Session claim blocks reservation in the
   * same SQLite transaction (`R1-06`).
   */
  tryReserveMove(move: RuntimePendingMoveRow): boolean {
    return this.#db.transaction(() => {
      if (this.#hasActiveExecutionForSession(move.nativeSessionId)) {
        return false;
      }
      if (this.#tableExists('runtime_session_claims')) {
        const claim = this.#db
          .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
          .get(move.nativeSessionId);
        if (claim !== undefined) return false;
      }
      const result = this.#db
        .prepare(
          `INSERT INTO runtime_session_moves
           (native_session_id, runtime_id, scope_id, from_directory, target_directory,
            reservation_id, attempt_id, state, requested_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
           ON CONFLICT(native_session_id) DO UPDATE SET
             runtime_id = excluded.runtime_id,
             scope_id = excluded.scope_id,
             from_directory = excluded.from_directory,
             target_directory = excluded.target_directory,
             reservation_id = excluded.reservation_id,
             attempt_id = excluded.attempt_id,
             state = 'pending',
             requested_at = excluded.requested_at,
             updated_at = excluded.updated_at
           WHERE runtime_session_moves.state <> 'pending'`
        )
        .run(
          move.nativeSessionId,
          move.runtimeId,
          move.scopeId,
          move.fromDirectory,
          move.targetDirectory,
          move.reservationId,
          move.attemptId ?? null,
          move.requestedAt,
          move.updatedAt
        );
      if (result.changes > 0) {
        this.#db
          .prepare(
            `UPDATE runtime_sessions
             SET last_move_receipt_json = NULL, updated_at = ?
             WHERE native_session_id = ?`
          )
          .run(move.updatedAt, move.nativeSessionId);
      }
      return result.changes > 0;
    })();
  }

  setPendingMove(move: RuntimePendingMoveRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_session_moves
         (native_session_id, runtime_id, scope_id, from_directory, target_directory,
          reservation_id, attempt_id, state, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(native_session_id) DO UPDATE SET
           runtime_id = excluded.runtime_id,
           scope_id = excluded.scope_id,
           from_directory = excluded.from_directory,
           target_directory = excluded.target_directory,
           reservation_id = excluded.reservation_id,
           attempt_id = excluded.attempt_id,
           state = excluded.state,
           requested_at = excluded.requested_at,
           updated_at = excluded.updated_at`
      )
      .run(
        move.nativeSessionId,
        move.runtimeId,
        move.scopeId,
        move.fromDirectory,
        move.targetDirectory,
        move.reservationId,
        move.attemptId ?? null,
        move.state,
        move.requestedAt,
        move.updatedAt
      );
  }

  getPendingMove(nativeSessionId: string): RuntimePendingMoveRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_session_moves WHERE native_session_id = ?')
      .get(nativeSessionId);
    if (!row) return undefined;
    const value = record(row);
    return {
      nativeSessionId: string(value.native_session_id),
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      fromDirectory: string(value.from_directory),
      targetDirectory: string(value.target_directory),
      reservationId: string(value.reservation_id),
      ...(value.attempt_id === null || value.attempt_id === undefined
        ? {}
        : { attemptId: string(value.attempt_id) }),
      state: value.state === 'rejected' ? 'rejected' : 'pending',
      requestedAt: string(value.requested_at),
      updatedAt: string(value.updated_at)
    };
  }

  getMoveReceipt(nativeSessionId: string): RuntimeMoveReceipt | undefined {
    const row = this.#db
      .prepare('SELECT last_move_receipt_json FROM runtime_sessions WHERE native_session_id = ?')
      .get(nativeSessionId);
    if (row === undefined) return undefined;
    const raw = record(row).last_move_receipt_json;
    if (raw === null || raw === undefined || raw === '') return undefined;
    return JSON.parse(string(raw)) as RuntimeMoveReceipt;
  }

  updatePendingMoveState(
    nativeSessionId: string,
    reservationId: string,
    state: 'pending' | 'rejected'
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_session_moves
         SET state = ?, updated_at = ?
         WHERE native_session_id = ? AND reservation_id = ? AND state = 'pending'`
      )
      .run(state, new Date().toISOString(), nativeSessionId, reservationId);
    return result.changes === 1;
  }

  clearPendingMove(nativeSessionId: string, reservationId: string): boolean {
    return this.#db.transaction(() => {
      const result = this.#db
        .prepare(
          `DELETE FROM runtime_session_moves
           WHERE native_session_id = ? AND reservation_id = ? AND state = 'pending'`
        )
        .run(nativeSessionId, reservationId);
      if (result.changes === 1 && this.#tableExists('runtime_session_claims')) {
        // R2-04: Atomically clear any legacy OAR-1 `kind='move'` claim bound to
        // this exact reservationId without touching foreign or execution claims.
        this.#db
          .prepare(
            `DELETE FROM runtime_session_claims
             WHERE native_session_id = ? AND claim_id = ? AND kind = 'move'`
          )
          .run(nativeSessionId, reservationId);
      }
      return result.changes === 1;
    })();
  }

  /**
   * Atomically confirm a move: verify the reservation generation and the
   * Session's recorded source directory, update the directory and remove only
   * that reservation. Any mismatch leaves both records untouched.
   */
  completeMove(
    nativeSessionId: string,
    reservationId: string,
    expectedDirectory: string,
    targetDirectory: string,
    receipt?: RuntimeMoveReceipt
  ): boolean {
    const now = new Date().toISOString();
    const receiptJson = receipt === undefined ? null : JSON.stringify(receipt);
    try {
      return this.#db.transaction(() => {
        const move = this.#db
          .prepare(
            `SELECT from_directory, target_directory FROM runtime_session_moves
             WHERE native_session_id = ? AND reservation_id = ? AND state = 'pending'`
          )
          .get(nativeSessionId, reservationId);
        if (!move) throw new MoveTransitionConflict();
        const moveRecord = record(move);
        const moveFrom = string(moveRecord.from_directory);
        const moveTarget = string(moveRecord.target_directory);
        if (moveTarget !== targetDirectory) throw new MoveTransitionConflict();
        // A normal completion starts from the recorded source directory. An
        // older implementation could commit the target directory and then fail
        // to remove the pending row; that legacy state must converge too.
        if (expectedDirectory !== moveFrom && expectedDirectory !== moveTarget) {
          throw new MoveTransitionConflict();
        }

        const session = this.#db
          .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
          .get(nativeSessionId);
        if (!session || string(record(session).directory) !== expectedDirectory) {
          throw new MoveTransitionConflict();
        }

        // Validate active executions and claims before the first write (`R1-06`).
        if (this.#hasActiveExecutionForSession(nativeSessionId)) {
          throw new MoveTransitionConflict();
        }
        const claimTable = this.#tableExists('runtime_session_claims');
        const claim = claimTable
          ? this.#db
              .prepare(
                'SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?'
              )
              .get(nativeSessionId)
          : undefined;
        if (claim !== undefined) {
          const value = record(claim);
          if (string(value.claim_id) !== reservationId || string(value.kind) !== 'move') {
            throw new MoveTransitionConflict();
          }
        }

        if (expectedDirectory !== moveTarget) {
          const updated = this.#db
            .prepare(
              `UPDATE runtime_sessions
               SET directory = ?, last_move_receipt_json = ?, updated_at = ?
               WHERE native_session_id = ? AND directory = ?`
            )
            .run(targetDirectory, receiptJson, now, nativeSessionId, expectedDirectory);
          if (updated.changes !== 1) throw new MoveTransitionConflict();
        } else {
          const updated = this.#db
            .prepare(
              `UPDATE runtime_sessions
               SET last_move_receipt_json = ?, updated_at = ?
               WHERE native_session_id = ? AND directory = ?`
            )
            .run(receiptJson, now, nativeSessionId, expectedDirectory);
          if (updated.changes !== 1) throw new MoveTransitionConflict();
        }

        // Always bind cleanup to the reservation's real source and target.
        const cleared = this.#db
          .prepare(
            `DELETE FROM runtime_session_moves
             WHERE native_session_id = ? AND reservation_id = ? AND state = 'pending'
               AND from_directory = ? AND target_directory = ?`
          )
          .run(nativeSessionId, reservationId, moveFrom, moveTarget);
        if (cleared.changes !== 1) throw new MoveTransitionConflict();
        // Release only the claim that belongs to this exact reservation. A
        // newer generation or a different claim kind must remain untouched.
        // Pre-0005 databases have no claim table; legacy completion remains
        // supported without inventing one.
        if (claimTable && claim !== undefined) {
          const released = this.#db
            .prepare(
              `DELETE FROM runtime_session_claims
               WHERE native_session_id = ? AND claim_id = ? AND kind = 'move'`
            )
            .run(nativeSessionId, reservationId);
          if (released.changes !== 1) throw new MoveTransitionConflict();
        }
        return true;
      })();
    } catch (error) {
      if (error instanceof MoveTransitionConflict) return false;
      throw error;
    }
  }

  getOperation(operationId: string): RuntimeOperationRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_operations WHERE operation_id = ?')
      .get(operationId);
    if (!row) return undefined;
    const value = record(row);
    return {
      operationId: string(value.operation_id),
      requestHash: string(value.request_hash),
      status: string(value.status),
      ...(value.receipt_json === null || value.receipt_json === undefined
        ? {}
        : { receiptJson: string(value.receipt_json) }),
      createdAt: string(value.created_at),
      updatedAt: string(value.updated_at)
    };
  }

  tryClaimExecution(input: {
    readonly operationId: string;
    readonly requestHash: string;
    readonly executionId: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly nativeSessionId?: string;
    readonly requestedModel: ModelSelection;
    readonly maxActivePerRuntime: number;
    readonly now: string;
  }):
    | { readonly status: 'accepted' }
    | { readonly status: 'operation_exists'; readonly operation: RuntimeOperationRow }
    | { readonly status: 'operation_conflict' }
    | { readonly status: 'session_busy' }
    | { readonly status: 'move_in_progress' }
    | { readonly status: 'runtime_busy' } {
    const claim = this.#db.transaction(() => {
      const existing = this.getOperation(input.operationId);
      if (existing) return { status: 'operation_exists', operation: existing } as const;
      if (
        this.getInterruptOperation(input.operationId) !== undefined ||
        this.#hasRecoveryOperation(input.operationId)
      ) {
        return { status: 'operation_conflict' } as const;
      }
      if (input.nativeSessionId !== undefined) {
        if (this.#hasPendingMove(input.nativeSessionId)) {
          return { status: 'move_in_progress' } as const;
        }
        const active = this.#db
          .prepare(
            `SELECT 1 AS present FROM runtime_executions
             WHERE native_session_id = ? AND claim_active = 1`
          )
          .get(input.nativeSessionId);
        const claimConflict = this.#db
          .prepare('SELECT 1 AS present FROM runtime_session_claims WHERE native_session_id = ?')
          .get(input.nativeSessionId);
        if (active || claimConflict) return { status: 'session_busy' } as const;
      }
      const activeCount = this.#activeExecutionCount(input.runtimeId);
      if (activeCount >= input.maxActivePerRuntime) {
        return { status: 'runtime_busy' } as const;
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_operations
           (operation_id, request_hash, status, receipt_json, created_at, updated_at)
           VALUES (?, ?, 'preparing', NULL, ?, ?)`
        )
        .run(input.operationId, input.requestHash, input.now, input.now);
      this.#db
        .prepare(
          `INSERT INTO runtime_executions
           (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
            state, requested_model_json, reported_model_json, native_input_id, baseline_message_id,
            baseline_durable_seq, last_event_sequence, interrupt_operation_id, interrupt_status,
            reason_code, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, 'preparing', ?, NULL, NULL, NULL, NULL, 0, NULL, NULL,
                   NULL, ?, ?)`
        )
        .run(
          input.executionId,
          input.operationId,
          input.runtimeId,
          input.scopeId,
          input.nativeSessionId ?? null,
          JSON.stringify(input.requestedModel),
          input.now,
          input.now
        );
      if (input.nativeSessionId !== undefined) {
        this.#db
          .prepare(
            `INSERT INTO runtime_session_claims
             (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'execution', ?)`
          )
          .run(input.nativeSessionId, input.executionId, input.now);
      }
      return { status: 'accepted' } as const;
    });
    try {
      return claim();
    } catch (error) {
      // Two concurrent starts can race past the pre-checks; the unique
      // operation/session indexes resolve the winner and we report the actual
      // persisted state instead of surfacing a raw constraint error.
      const existing = this.getOperation(input.operationId);
      if (existing) return { status: 'operation_exists', operation: existing } as const;
      if (input.nativeSessionId !== undefined) {
        if (this.#hasPendingMove(input.nativeSessionId)) {
          return { status: 'move_in_progress' } as const;
        }
        const active = this.#db
          .prepare(
            `SELECT 1 AS present FROM runtime_executions
             WHERE native_session_id = ? AND claim_active = 1`
          )
          .get(input.nativeSessionId);
        const claimConflict = this.#db
          .prepare('SELECT 1 AS present FROM runtime_session_claims WHERE native_session_id = ?')
          .get(input.nativeSessionId);
        if (active || claimConflict) return { status: 'session_busy' } as const;
      }
      if (
        this.#activeExecutionCount(input.runtimeId, input.executionId) >=
        input.maxActivePerRuntime
      ) {
        return { status: 'runtime_busy' } as const;
      }
      throw error;
    }
  }

  #activeExecutionCount(runtimeId: string, excludeExecutionId?: string): number {
    const row = (excludeExecutionId === undefined
      ? this.#db
          .prepare(
            `SELECT COUNT(*) AS count FROM runtime_executions
             WHERE runtime_id = ? AND claim_active = 1`
          )
          .get(runtimeId)
      : this.#db
          .prepare(
            `SELECT COUNT(*) AS count FROM runtime_executions
             WHERE runtime_id = ? AND claim_active = 1 AND execution_id <> ?`
          )
          .get(runtimeId, excludeExecutionId)) as { count?: number } | undefined;
    return numberValueFrom(row?.count);
  }

  setOperationReceipt(
    operationId: string,
    status: string,
    receiptJson: string,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_operations
         SET status = ?, receipt_json = ?, updated_at = ?
         WHERE operation_id = ?`
      )
      .run(status, receiptJson, now, operationId);
  }

  listActiveExecutions(): readonly RuntimeExecutionRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM runtime_executions
         WHERE claim_active = 1
         ORDER BY created_at ASC`
      )
      .all()
      .map((row) => this.#execution(record(row)));
  }

  getExecution(executionId: string): RuntimeExecutionRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_executions WHERE execution_id = ?')
      .get(executionId);
    return row ? this.#execution(record(row)) : undefined;
  }

  getExecutionByOperation(operationId: string): RuntimeExecutionRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_executions WHERE operation_id = ?')
      .get(operationId);
    return row ? this.#execution(record(row)) : undefined;
  }

  getActiveExecutionBySession(nativeSessionId: string): RuntimeExecutionRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM runtime_executions
         WHERE native_session_id = ? AND claim_active = 1
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(nativeSessionId);
    return row ? this.#execution(record(row)) : undefined;
  }

  bindExecutionSession(
    executionId: string,
    nativeSessionId: string,
    preparationId: string,
    now: string
  ): boolean {
    try {
      return this.#db.transaction(() => {
        if (this.#hasPendingMove(nativeSessionId)) return false;
        const existingClaim = this.#db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(nativeSessionId);
        if (existingClaim !== undefined) {
          const value = record(existingClaim);
          if (string(value.claim_id) !== executionId || string(value.kind) !== 'execution') {
            return false;
          }
        }
        const result = this.#db
          .prepare(
            `UPDATE runtime_executions
             SET native_session_id = ?, preparation_id = ?, updated_at = ?
             WHERE execution_id = ?
               AND state NOT IN ('succeeded','failed','interrupted')
               AND claim_active = 1`
          )
          .run(nativeSessionId, preparationId, now, executionId);
        if (result.changes !== 1) return false;
        if (existingClaim === undefined) {
          this.#db
            .prepare(
              `INSERT INTO runtime_session_claims
               (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'execution', ?)`
            )
            .run(nativeSessionId, executionId, now);
        }
        return true;
      })();
    } catch {
      return false;
    }
  }

  updateExecutionState(executionId: string, state: string, reasonCode: string | undefined, now: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET state = ?, reason_code = ?, updated_at = ?
         WHERE execution_id = ?
           AND state NOT IN ('succeeded','failed','interrupted')`
      )
      .run(state, reasonCode ?? null, now, executionId);
  }

  /**
   * Settle only a still-preparing new execution whose exact owned Session read
   * proved missing. The execution, its claim and its operation receipt commit
   * together; any newer/foreign claim or terminal state makes this a no-op.
   */
  settlePrePromptSessionMissing(input: {
    readonly executionId: string;
    readonly operationId: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly nativeSessionId: string;
    readonly workspaceDirectory: string;
    readonly expectedSessionPreparationId: string;
    readonly expectedSessionSnapshotHash: string;
    readonly expectedSessionAuthSource?: string;
    readonly receipt: Readonly<Record<string, unknown>>;
    readonly now: string;
  }): boolean {
    return this.#db.transaction((): boolean => {
      const execution = this.getExecution(input.executionId);
      const session = this.getSession(input.nativeSessionId);
      const operation = this.getOperation(input.operationId);
      let provisionalReceipt: string | null = null;
      if (operation?.receiptJson !== undefined) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(operation.receiptJson) as Record<string, unknown>;
        } catch {
          return false;
        }
        if (
          parsed.status !== 'unknown' ||
          parsed.reasonCode !== 'operation_retry_pending' ||
          parsed.operationId !== input.operationId ||
          parsed.executionId !== input.executionId
        ) {
          return false;
        }
        provisionalReceipt = operation.receiptJson;
      }
      if (
        execution === undefined ||
        execution.operationId !== input.operationId ||
        execution.runtimeId !== input.runtimeId ||
        execution.scopeId !== input.scopeId ||
        execution.nativeSessionId !== input.nativeSessionId ||
        execution.preparationId !== undefined ||
        execution.nativeInputId !== undefined ||
        execution.state !== 'preparing' ||
        execution.claimActive !== true ||
        execution.interruptStatus !== undefined ||
        execution.interruptOperationId !== undefined ||
        session === undefined ||
        session.runtimeId !== input.runtimeId ||
        session.scopeId !== input.scopeId ||
        session.directory !== input.workspaceDirectory ||
        session.preparationId !== input.expectedSessionPreparationId ||
        session.snapshotHash !== input.expectedSessionSnapshotHash ||
        session.authSource !== input.expectedSessionAuthSource ||
        operation === undefined ||
        operation.status !== 'preparing'
      ) {
        return false;
      }
      const claim = this.#db
        .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
        .get(input.nativeSessionId);
      if (
        claim === undefined ||
        string(record(claim).claim_id) !== input.executionId ||
        string(record(claim).kind) !== 'execution'
      ) {
        return false;
      }
      const updated = this.#db
        .prepare(
          `UPDATE runtime_executions
           SET state = 'failed', reason_code = 'session_resume_not_found',
               claim_active = 0, updated_at = ?
           WHERE execution_id = ? AND operation_id = ? AND runtime_id = ? AND scope_id = ?
             AND native_session_id = ? AND state = 'preparing'
             AND native_input_id IS NULL AND claim_active = 1
             AND interrupt_status IS NULL AND interrupt_operation_id IS NULL`
        )
        .run(
          input.now,
          input.executionId,
          input.operationId,
          input.runtimeId,
          input.scopeId,
          input.nativeSessionId
        );
      if (updated.changes !== 1) throw new Error('session missing settlement lost ownership');
      const released = this.#db
        .prepare(
          `DELETE FROM runtime_session_claims
           WHERE native_session_id = ? AND claim_id = ? AND kind = 'execution'`
        )
        .run(input.nativeSessionId, input.executionId);
      if (released.changes !== 1) throw new Error('session missing claim settlement lost ownership');
      const recorded = this.#db
        .prepare(
          `UPDATE runtime_operations
           SET status = 'failed', receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND status = 'preparing' AND receipt_json IS ?`
        )
        .run(JSON.stringify(input.receipt), input.now, input.operationId, provisionalReceipt);
      if (recorded.changes !== 1) throw new Error('session missing receipt settlement lost ownership');
      return true;
    })();
  }

  /**
   * Commit one dispatch failure and its operation receipt together. A
   * committed receipt always wins; only this retry's provisional receipt may
   * be replaced. Execution ownership is checked before any state/claim write,
   * so a late local failure cannot overwrite another connection's winner.
   */
  commitDispatchFailure(input: {
    readonly executionId: string;
    readonly operationId: string;
    readonly operationStatus: 'busy' | 'failed' | 'unknown';
    readonly executionState: 'failed' | 'unknown';
    readonly reasonCode: string;
    readonly releaseClaim: boolean;
    readonly clearInputIntent?: boolean;
    readonly receipt: Readonly<Record<string, unknown>>;
    readonly now: string;
  }): { readonly status: 'written' } | { readonly status: 'winner'; readonly operation: RuntimeOperationRow } | { readonly status: 'stale' } {
    return this.#db.transaction((): { readonly status: 'written' } | { readonly status: 'winner'; readonly operation: RuntimeOperationRow } | { readonly status: 'stale' } => {
      const operation = this.getOperation(input.operationId);
      if (operation === undefined) return { status: 'stale' };
      let provisionalReceipt: string | null = null;
      if (operation.receiptJson !== undefined) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(operation.receiptJson) as Record<string, unknown>;
        } catch {
          return { status: 'winner', operation };
        }
        if (
          parsed.status !== 'unknown' ||
          parsed.reasonCode !== 'operation_retry_pending' ||
          parsed.operationId !== input.operationId ||
          parsed.executionId !== input.executionId
        ) {
          return { status: 'winner', operation };
        }
        provisionalReceipt = operation.receiptJson;
      }

      // Check current execution ownership before changing any row. If another
      // connection has moved it, keep its state; still record this operation's
      // failure only if no committed receipt exists.
      const execution = this.getExecution(input.executionId);
      let executionOwned = false;
      if (
        execution !== undefined &&
        execution.operationId === input.operationId &&
        execution.state !== 'succeeded' &&
        execution.state !== 'failed' &&
        execution.state !== 'interrupted' &&
        execution.claimActive === true
      ) {
        if (execution.nativeSessionId === undefined) {
          executionOwned = true;
        } else {
          const claim = this.#db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(execution.nativeSessionId);
          executionOwned =
            claim !== undefined &&
            string(record(claim).claim_id) === input.executionId &&
            string(record(claim).kind) === 'execution';
        }
      }

      // The operation receipt condition is the final read/write fence. A
      // winner committed at any earlier point makes this a read-only result.
      const recorded = this.#db
        .prepare(
          `UPDATE runtime_operations
           SET status = ?, receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND receipt_json IS ?`
        )
        .run(
          input.operationStatus,
          JSON.stringify(input.receipt),
          input.now,
          input.operationId,
          provisionalReceipt
        );
      if (recorded.changes !== 1) {
        const winner = this.getOperation(input.operationId);
        return winner === undefined ? { status: 'stale' } : { status: 'winner', operation: winner };
      }

      if (executionOwned) {
        const updated = this.#db
          .prepare(
            input.clearInputIntent === true
              ? `UPDATE runtime_executions
                 SET state = ?, reason_code = ?, claim_active = ?, native_input_id = NULL, updated_at = ?
                 WHERE execution_id = ? AND operation_id = ?
                   AND state NOT IN ('succeeded','failed','interrupted')`
              : `UPDATE runtime_executions
                 SET state = ?, reason_code = ?, claim_active = ?, updated_at = ?
                 WHERE execution_id = ? AND operation_id = ?
                   AND state NOT IN ('succeeded','failed','interrupted')`
          )
          .run(
            input.executionState,
            input.reasonCode,
            input.releaseClaim ? 0 : 1,
            input.now,
            input.executionId,
            input.operationId
          );
        if (updated.changes !== 1) throw new Error('dispatch failure settlement lost ownership');
        if (input.releaseClaim && execution?.nativeSessionId !== undefined) {
          this.#db
            .prepare(
              `DELETE FROM runtime_session_claims
               WHERE native_session_id = ? AND claim_id = ? AND kind = 'execution'`
            )
            .run(execution.nativeSessionId, input.executionId);
        }
      }
      return { status: 'written' };
    })();
  }

  updateExecutionInput(
    executionId: string,
    nativeInputId: string,
    baselineMessageId: string | undefined,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET native_input_id = ?, baseline_message_id = ?, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(nativeInputId, baselineMessageId ?? null, now, executionId);
  }

  updateExecutionReportedModel(
    executionId: string,
    reportedModel: ModelSelection,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET reported_model_json = ?, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(JSON.stringify(reportedModel), now, executionId);
  }

  setInterruptIntent(executionId: string, operationId: string, status: string, now: string): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET interrupt_operation_id = ?, interrupt_status = ?, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(operationId, status, now, executionId);
  }

  /**
   * R2-05: Synchronous final pre-dispatch gate + durable `native_input_id`
   * intent write in one SQLite transaction. Executed on the exact same
   * synchronous stack frame as `live.session.prompt/steer/queue` so no async
   * interrupt can slip in between check and dispatch.
   */
  tryRecordExecutionDispatchIntent(input: {
    readonly executionId: string;
    readonly operationId: string;
    readonly nativeInputId: string;
    readonly now: string;
  }): boolean {
    return this.#db.transaction(() => {
      const execution = this.getExecution(input.executionId);
      if (
        execution === undefined ||
        execution.operationId !== input.operationId ||
        execution.state !== 'preparing' ||
        execution.claimActive !== true ||
        execution.interruptStatus !== undefined ||
        execution.interruptOperationId !== undefined
      ) {
        return false;
      }
      if (execution.nativeSessionId !== undefined) {
        if (this.#hasPendingMove(execution.nativeSessionId)) return false;
        if (this.#tableExists('runtime_session_claims')) {
          const claim = this.#db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(execution.nativeSessionId);
          if (
            claim === undefined ||
            string(record(claim).claim_id) !== input.executionId ||
            string(record(claim).kind) !== 'execution'
          ) {
            return false;
          }
        }
      }
      const updated = this.#db
        .prepare(
          `UPDATE runtime_executions
           SET native_input_id = ?, updated_at = ?
           WHERE execution_id = ? AND operation_id = ?
             AND state = 'preparing' AND claim_active = 1
             AND interrupt_status IS NULL AND interrupt_operation_id IS NULL`
        )
        .run(input.nativeInputId, input.now, input.executionId, input.operationId);
      return updated.changes === 1;
    })();
  }

  /**
   * Atomically claim an interrupt `operationId` for `executionId` in dedicated
   * `runtime_interrupt_operations` so `executions.getOperation` never leaks
   * `StopReceipt` DTOs, while enforcing cross-table `operationId` uniqueness (`R2-06`).
   */
  tryBeginInterruptOperation(input: {
    readonly operationId: string;
    readonly executionId: string;
    readonly now: string;
  }):
    | { readonly status: 'accepted' }
    | { readonly status: 'exists'; readonly operation: RuntimeInterruptOperationRow }
    | { readonly status: 'conflict' } {
    this.#ensureInterruptOperationsTable();
    return this.#db.transaction(() => {
      if (
        this.getOperation(input.operationId) !== undefined ||
        this.#hasRecoveryOperation(input.operationId)
      ) {
        return { status: 'conflict' } as const;
      }
      const existing = this.getInterruptOperation(input.operationId);
      if (existing !== undefined) {
        if (existing.executionId !== input.executionId) {
          return { status: 'conflict' } as const;
        }
        return { status: 'exists', operation: existing } as const;
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_interrupt_operations
           (operation_id, execution_id, status, receipt_json, created_at, updated_at)
           VALUES (?, ?, 'interrupting', NULL, ?, ?)`
        )
        .run(input.operationId, input.executionId, input.now, input.now);
      return { status: 'accepted' } as const;
    })();
  }

  completeInterruptOperation(
    operationId: string,
    status: string,
    receiptJson: string,
    now: string
  ): void {
    this.#ensureInterruptOperationsTable();
    this.#db
      .prepare(
        `UPDATE runtime_interrupt_operations
         SET status = ?, receipt_json = ?, updated_at = ?
         WHERE operation_id = ?`
      )
      .run(status, receiptJson, now, operationId);
  }

  appendExecutionEvent(input: {
    readonly executionId: string;
    readonly kind: string;
    readonly data: Readonly<Record<string, unknown>>;
    readonly occurredAt: string;
    readonly nativeEventId?: string;
    readonly durableAggregateId?: string;
    readonly durableSeq?: number;
  }): RuntimeExecutionEventRow | undefined {
    return this.#db.transaction((): RuntimeExecutionEventRow | undefined => {
      if (input.nativeEventId !== undefined) {
        const duplicate = this.#db
          .prepare(
            'SELECT 1 AS present FROM runtime_execution_events WHERE execution_id = ? AND native_event_id = ?'
          )
          .get(input.executionId, input.nativeEventId);
        if (duplicate) return undefined;
      }
      if (input.durableAggregateId !== undefined && input.durableSeq !== undefined) {
        const duplicate = this.#db
          .prepare(
            `SELECT 1 AS present FROM runtime_execution_events
             WHERE execution_id = ? AND durable_aggregate_id = ? AND durable_seq = ?`
          )
          .get(input.executionId, input.durableAggregateId, input.durableSeq);
        if (duplicate) return undefined;
      }
      const execution = this.getExecution(input.executionId);
      if (!execution) return undefined;
      const sequence = execution.lastEventSequence + 1;
      this.#db
        .prepare(
          `INSERT INTO runtime_execution_events
           (execution_id, sequence, kind, data_json, occurred_at, native_event_id,
            durable_aggregate_id, durable_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.executionId,
          sequence,
          input.kind,
          JSON.stringify(input.data),
          input.occurredAt,
          input.nativeEventId ?? null,
          input.durableAggregateId ?? null,
          input.durableSeq ?? null
        );
      this.#db
        .prepare(
          'UPDATE runtime_executions SET last_event_sequence = ?, updated_at = ? WHERE execution_id = ?'
        )
        .run(sequence, input.occurredAt, input.executionId);
      return {
        executionId: input.executionId,
        sequence,
        kind: input.kind,
        data: input.data,
        occurredAt: input.occurredAt,
        ...(input.nativeEventId === undefined ? {} : { nativeEventId: input.nativeEventId }),
        ...(input.durableAggregateId === undefined
          ? {}
          : { durableAggregateId: input.durableAggregateId }),
        ...(input.durableSeq === undefined ? {} : { durableSeq: input.durableSeq })
      };
    })();
  }

  latestDurableEvent(
    executionId: string
  ): { readonly aggregateId: string; readonly seq: number } | undefined {
    const row = this.#db
      .prepare(
        `SELECT durable_aggregate_id, durable_seq FROM runtime_execution_events
         WHERE execution_id = ? AND durable_aggregate_id IS NOT NULL AND durable_seq IS NOT NULL
         ORDER BY sequence DESC LIMIT 1`
      )
      .get(executionId);
    if (!row) return undefined;
    const value = record(row);
    return {
      aggregateId: string(value.durable_aggregate_id),
      seq: number(value.durable_seq)
    };
  }

  latestDurableEventForSession(
    nativeSessionId: string
  ): { readonly aggregateId: string; readonly seq: number } | undefined {
    const row = this.#db
      .prepare(
        `SELECT e.durable_aggregate_id, e.durable_seq
         FROM runtime_execution_events e
         JOIN runtime_executions x ON x.execution_id = e.execution_id
         WHERE x.native_session_id = ?
           AND e.durable_aggregate_id IS NOT NULL AND e.durable_seq IS NOT NULL
         ORDER BY e.durable_seq DESC LIMIT 1`
      )
      .get(nativeSessionId);
    if (!row) return undefined;
    const value = record(row);
    return { aggregateId: string(value.durable_aggregate_id), seq: number(value.durable_seq) };
  }

  listExecutionEvents(
    executionId: string,
    afterSequence: number,
    limit: number
  ): readonly RuntimeExecutionEventRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM runtime_execution_events
         WHERE execution_id = ? AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`
      )
      .all(executionId, afterSequence, limit)
      .map((row) => this.#executionEvent(record(row)));
  }

  getApproval(executionId: string, requestId: string): RuntimeApprovalRow | undefined {
    const row = this.#db
      .prepare(
        'SELECT * FROM runtime_execution_approvals WHERE execution_id = ? AND request_id = ?'
      )
      .get(executionId, requestId);
    if (!row) return undefined;
    return this.#approval(record(row));
  }

  /**
   * Atomically fix the reply identity before any await/native side effect.
   * A duplicate in-flight reply returns in_progress; a terminal reply is
   * reusable; a different operation/decision/message is a conflict.
   */
  beginApprovalReply(input: {
    readonly executionId: string;
    readonly requestId: string;
    readonly operationId: string;
    readonly decision: string;
    readonly message?: string;
    readonly now: string;
  }):
    | { readonly status: 'new' | 'retry' }
    | { readonly status: 'replied' | 'in_progress' | 'not_pending' }
    | { readonly status: 'conflict'; readonly approval: RuntimeApprovalRow } {
    return this.#db.transaction(() => {
      const existing = this.getApproval(input.executionId, input.requestId);
      if (existing !== undefined && existing.operationId !== '') {
        if (
          existing.operationId !== input.operationId ||
          existing.decision !== input.decision ||
          (existing.message ?? '') !== (input.message ?? '')
        ) {
          return { status: 'conflict', approval: existing } as const;
        }
        if (existing.status === 'replied' || existing.status === 'observed') {
          return { status: 'replied' } as const;
        }
        if (existing.status === 'submitting') return { status: 'in_progress' } as const;
        if (existing.status === 'not_pending') return { status: 'not_pending' } as const;
        if (existing.status === 'unknown') {
          const result = this.#db
            .prepare(
              `UPDATE runtime_execution_approvals
               SET status = 'submitting', reason_code = NULL, updated_at = ?
               WHERE execution_id = ? AND request_id = ? AND status = 'unknown'`
            )
            .run(input.now, input.executionId, input.requestId);
          return result.changes === 1
            ? ({ status: 'retry' } as const)
            : ({ status: 'in_progress' } as const);
        }
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_execution_approvals
           (execution_id, request_id, operation_id, decision, message, status, reason_code,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'submitting', NULL, ?, ?)
           ON CONFLICT(execution_id, request_id) DO UPDATE SET
             operation_id = excluded.operation_id,
             decision = excluded.decision,
             message = excluded.message,
             status = 'submitting',
             reason_code = NULL,
             updated_at = excluded.updated_at
           WHERE runtime_execution_approvals.operation_id = ''`
        )
        .run(
          input.executionId,
          input.requestId,
          input.operationId,
          input.decision,
          input.message ?? null,
          input.now,
          input.now
        );
      return { status: existing === undefined ? 'new' : 'retry' } as const;
    })();
  }

  insertApproval(input: {
    readonly executionId: string;
    readonly requestId: string;
    readonly operationId: string;
    readonly decision: string;
    readonly message?: string;
    readonly status: string;
    readonly now: string;
  }): RuntimeApprovalRow {
    this.#db
      .prepare(
        `INSERT INTO runtime_execution_approvals
         (execution_id, request_id, operation_id, decision, message, status, reason_code,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(execution_id, request_id) DO UPDATE SET
           operation_id = excluded.operation_id,
           decision = excluded.decision,
           message = excluded.message,
           status = excluded.status,
           reason_code = NULL,
           updated_at = excluded.updated_at
         WHERE runtime_execution_approvals.operation_id = ''
            OR runtime_execution_approvals.operation_id = excluded.operation_id`
      )
      .run(
        input.executionId,
        input.requestId,
        input.operationId,
        input.decision,
        input.message ?? null,
        input.status,
        input.now,
        input.now
      );
    return this.getApproval(input.executionId, input.requestId)!;
  }

  updateApprovalStatus(
    executionId: string,
    requestId: string,
    status: string,
    reasonCode: string | undefined,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_execution_approvals
         SET status = ?, reason_code = ?, updated_at = ?
         WHERE execution_id = ? AND request_id = ?`
      )
      .run(status, reasonCode ?? null, now, executionId, requestId);
  }

  updateSessionBinding(
    nativeSessionId: string,
    input: {
      readonly preparationId: string;
      readonly snapshotHash: string;
      readonly directory: string;
      readonly model: ModelSelection;
      readonly agentId: string;
      readonly authSource?: string;
      readonly now: string;
    }
  ): boolean {
    const result =
      input.authSource === undefined
        ? this.#db
            .prepare(
              `UPDATE runtime_sessions
               SET preparation_id = ?, snapshot_hash = ?, directory = ?, model_json = ?, agent_id = ?,
                   updated_at = ?
               WHERE native_session_id = ?`
            )
            .run(
              input.preparationId,
              input.snapshotHash,
              input.directory,
              JSON.stringify(input.model),
              input.agentId,
              input.now,
              nativeSessionId
            )
        : this.#db
            .prepare(
              `UPDATE runtime_sessions
               SET preparation_id = ?, snapshot_hash = ?, directory = ?, model_json = ?, agent_id = ?,
                   auth_source = ?, updated_at = ?
               WHERE native_session_id = ?`
            )
            .run(
              input.preparationId,
              input.snapshotHash,
              input.directory,
              JSON.stringify(input.model),
              input.agentId,
              input.authSource,
              input.now,
              nativeSessionId
            );
    return result.changes === 1;
  }

  /**
   * Re-open a failed claim that never obtained a native input. Capacity and
   * Session claim are re-checked in the same transaction; no await may occur
   * between admission and the claim row.
   */
  tryReopenExecution(input: {
    readonly executionId: string;
    readonly runtimeId: string;
    readonly nativeSessionId?: string;
    readonly maxActivePerRuntime: number;
    readonly now: string;
    /** Optional operation-guarded admission for a stale busy retry. */
    readonly operationId?: string;
    readonly requestHash?: string;
    readonly expectedOperationReceiptJson?: string;
    readonly provisionalReceipt?: Readonly<Record<string, unknown>>;
  }):
    | { readonly status: 'reopened' }
    | { readonly status: 'runtime_busy'; readonly operation?: RuntimeOperationRow }
    | { readonly status: 'session_busy'; readonly operation?: RuntimeOperationRow }
    | { readonly status: 'move_in_progress'; readonly operation?: RuntimeOperationRow }
    | { readonly status: 'not_reopenable'; readonly operation?: RuntimeOperationRow } {
    return this.#db.transaction((): { readonly status: 'reopened' } | { readonly status: 'runtime_busy'; readonly operation?: RuntimeOperationRow } | { readonly status: 'session_busy'; readonly operation?: RuntimeOperationRow } | { readonly status: 'move_in_progress'; readonly operation?: RuntimeOperationRow } | { readonly status: 'not_reopenable'; readonly operation?: RuntimeOperationRow } => {
      const operation =
        input.operationId === undefined ? undefined : this.getOperation(input.operationId);
      const operationGuard = input.operationId !== undefined;
      const currentOperation =
        operation === undefined ? undefined : { operation };
      if (
        operationGuard &&
        (operation === undefined ||
          operation.requestHash !== input.requestHash ||
          operation.receiptJson !== input.expectedOperationReceiptJson)
      ) {
        return { status: 'not_reopenable', ...currentOperation } as const;
      }
      const row = this.#db
        .prepare('SELECT * FROM runtime_executions WHERE execution_id = ?')
        .get(input.executionId);
      if (!row) return { status: 'not_reopenable', ...currentOperation } as const;
      const execution = this.#execution(record(row));
      if (
        execution.state !== 'failed' ||
        execution.nativeInputId !== undefined ||
        execution.runtimeId !== input.runtimeId ||
        (input.nativeSessionId !== undefined &&
          execution.nativeSessionId !== input.nativeSessionId) ||
        (operationGuard && execution.operationId !== input.operationId)
      ) {
        return { status: 'not_reopenable', ...currentOperation } as const;
      }
      if (
        this.#activeExecutionCount(input.runtimeId, input.executionId) >=
        input.maxActivePerRuntime
      ) {
        return { status: 'runtime_busy', ...currentOperation } as const;
      }
      if (input.nativeSessionId !== undefined) {
        if (this.#hasPendingMove(input.nativeSessionId)) {
          return { status: 'move_in_progress', ...currentOperation } as const;
        }
        const otherActive = this.#db
          .prepare(
            `SELECT 1 AS present FROM runtime_executions
             WHERE native_session_id = ? AND claim_active = 1 AND execution_id <> ?`
          )
          .get(input.nativeSessionId, input.executionId);
        if (otherActive) return { status: 'session_busy', ...currentOperation } as const;
        const claim = this.#db
          .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
          .get(input.nativeSessionId);
        if (claim !== undefined && string(record(claim).claim_id) !== input.executionId) {
          return { status: 'session_busy', ...currentOperation } as const;
        }
      }
      const result = this.#db
        .prepare(
          `UPDATE runtime_executions
           SET state = 'preparing', reason_code = NULL, claim_active = 1, updated_at = ?
           WHERE execution_id = ? AND state = 'failed' AND native_input_id IS NULL`
        )
        .run(input.now, input.executionId);
      if (result.changes !== 1) return { status: 'not_reopenable', ...currentOperation } as const;
      if (input.nativeSessionId !== undefined) {
        this.#db
          .prepare(
            `INSERT INTO runtime_session_claims
             (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'execution', ?)
             ON CONFLICT(native_session_id) DO UPDATE SET
               claim_id = excluded.claim_id, kind = excluded.kind, created_at = excluded.created_at
             WHERE runtime_session_claims.claim_id = excluded.claim_id`
          )
          .run(input.nativeSessionId, input.executionId, input.now);
      }
      if (operationGuard) {
        if (input.provisionalReceipt === undefined || input.operationId === undefined) {
          throw new Error('busy reopen provisional receipt is missing');
        }
        const recorded = this.#db
          .prepare(
            `UPDATE runtime_operations
             SET status = 'preparing', receipt_json = ?, updated_at = ?
             WHERE operation_id = ? AND request_hash = ? AND receipt_json IS ?`
          )
          .run(
            JSON.stringify(input.provisionalReceipt),
            input.now,
            input.operationId,
            input.requestHash,
            input.expectedOperationReceiptJson
          );
        if (recorded.changes !== 1) throw new Error('busy reopen admission lost ownership');
      }
      return { status: 'reopened' } as const;
    })();
  }

  releaseExecutionClaim(executionId: string, now: string): void {
    const row = this.#db
      .prepare('SELECT native_session_id FROM runtime_executions WHERE execution_id = ?')
      .get(executionId);
    if (!row) return;
    const nativeSessionId = record(row).native_session_id;
    if (nativeSessionId !== null && nativeSessionId !== undefined) {
      this.#db
        .prepare(
          'DELETE FROM runtime_session_claims WHERE native_session_id = ? AND claim_id = ?'
        )
        .run(string(nativeSessionId), executionId);
    }
    this.#db
      .prepare(
        `UPDATE runtime_executions SET claim_active = 0, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(now, executionId);
  }

  getPermissionOperation(operationId: string): RuntimePermissionOperationRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_permission_operations WHERE operation_id = ?')
      .get(operationId);
    if (!row) return undefined;
    const value = record(row);
    return {
      operationId: string(value.operation_id),
      nativeSessionId: string(value.native_session_id),
      runtimeId: string(value.runtime_id),
      expectedRevision: string(value.expected_revision),
      requestHash: string(value.request_hash),
      status: string(value.status),
      ...(value.receipt_json === null || value.receipt_json === undefined
        ? {}
        : { receiptJson: string(value.receipt_json) }),
      ...(value.phase === null || value.phase === undefined
        ? {}
        : { phase: string(value.phase) }),
      ...(value.sender_process_id === null || value.sender_process_id === undefined
        ? {}
        : { senderProcessId: string(value.sender_process_id) }),
      ...(value.target_rules_json === null || value.target_rules_json === undefined
        ? {}
        : { targetRulesJson: string(value.target_rules_json) }),
      createdAt: string(value.created_at),
      updatedAt: string(value.updated_at)
    };
  }

  /**
   * Fix the permission operation identity and claim the Session in one
   * transaction. Certificate updates share the execution/move claim namespace.
   */
  tryBeginPermissionOperation(input: {
    readonly operationId: string;
    readonly requestHash: string;
    readonly nativeSessionId: string;
    readonly runtimeId: string;
    readonly expectedRevision: string;
    readonly targetRules?: readonly import('./contracts.js').RuntimePermissionRule[] | null;
    readonly now: string;
  }):
    | { readonly status: 'accepted' }
    | { readonly status: 'operation_exists'; readonly operation: RuntimePermissionOperationRow }
    | { readonly status: 'session_busy' } {
    return this.#db.transaction(() => {
      const existing = this.getPermissionOperation(input.operationId);
      if (existing) return { status: 'operation_exists', operation: existing } as const;
      const claim = this.#db
        .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
        .get(input.nativeSessionId);
      if (claim !== undefined) return { status: 'session_busy' } as const;
      this.#db
        .prepare(
          `INSERT INTO runtime_permission_operations
           (operation_id, native_session_id, runtime_id, expected_revision, request_hash,
            status, receipt_json, phase, sender_process_id, target_rules_json,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'preparing', NULL, 'preparing', NULL, ?, ?, ?)`
        )
        .run(
          input.operationId,
          input.nativeSessionId,
          input.runtimeId,
          input.expectedRevision,
          input.requestHash,
          JSON.stringify(input.targetRules ?? null),
          input.now,
          input.now
        );
      this.#db
        .prepare(
          `INSERT INTO runtime_session_claims
           (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'permission', ?)`
        )
        .run(input.nativeSessionId, input.operationId, input.now);
      return { status: 'accepted' } as const;
    })();
  }

  /** Persist a definite busy outcome without taking a Session claim. */
  recordPermissionOperation(input: {
    readonly operationId: string;
    readonly requestHash: string;
    readonly nativeSessionId: string;
    readonly runtimeId: string;
    readonly expectedRevision: string;
    readonly receiptJson: string;
    readonly now: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_permission_operations
         (operation_id, native_session_id, runtime_id, expected_revision, request_hash,
          status, receipt_json, phase, sender_process_id, target_rules_json,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'busy', ?, 'done', NULL, NULL, ?, ?)
         ON CONFLICT(operation_id) DO NOTHING`
      )
      .run(
        input.operationId,
        input.nativeSessionId,
        input.runtimeId,
        input.expectedRevision,
        input.requestHash,
        input.receiptJson,
        input.now,
        input.now
      );
  }

  /**
   * Persist a permission receipt. `applied` is terminal evidence and cannot be
   * regressed by a late transport failure from the same operation.
   */
  setPermissionOperationReceipt(
    operationId: string,
    status: 'applied' | 'busy' | 'rejected' | 'unknown' | 'submitting',
    receiptJson: string,
    now: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_permission_operations
         SET status = ?, receipt_json = ?, updated_at = ?,
             phase = CASE WHEN ? IN ('applied','rejected','busy') THEN 'done' ELSE phase END
         WHERE operation_id = ? AND status NOT IN ('applied','rejected','busy')`
      )
      .run(status, receiptJson, now, status, operationId);
    return result.changes === 1;
  }

  /**
   * Atomically fence the single Native dispatch for this operation. The
   * operation must still own its Session claim and must not be terminal.
   */
  beginPermissionDispatch(input: {
    readonly operationId: string;
    readonly nativeSessionId: string;
    readonly senderProcessId: string;
    readonly targetRulesJson: string;
    readonly now: string;
  }): boolean {
    return this.#db.transaction(() => {
      const claim = this.#db
        .prepare(
          `SELECT 1 AS present FROM runtime_session_claims
           WHERE native_session_id = ? AND claim_id = ? AND kind = 'permission'`
        )
        .get(input.nativeSessionId, input.operationId);
      if (!claim) return false;
      const result = this.#db
        .prepare(
          `UPDATE runtime_permission_operations
           SET phase = 'dispatching', sender_process_id = ?, target_rules_json = ?,
               updated_at = ?
           WHERE operation_id = ? AND phase = 'preparing'
             AND status NOT IN ('applied','rejected','busy')`
        )
        .run(
          input.senderProcessId,
          input.targetRulesJson,
          input.now,
          input.operationId
        );
      return result.changes === 1;
    })();
  }

  markPermissionAcknowledged(operationId: string, now: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_permission_operations
         SET phase = 'acknowledged', updated_at = ?
         WHERE operation_id = ? AND phase = 'dispatching'
           AND status NOT IN ('applied','rejected','busy')`
      )
      .run(now, operationId);
    return result.changes === 1;
  }

  listProcessesForContext(
    runtimeId: string,
    scopeId: string,
    snapshotHash: string
  ): readonly RuntimeProcessRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM runtime_processes
         WHERE runtime_id = ? AND scope_id = ? AND snapshot_hash = ?
         ORDER BY created_at ASC`
      )
      .all(runtimeId, scopeId, snapshotHash)
      .map((row) => this.#process(record(row)));
  }

  releasePermissionClaim(nativeSessionId: string, operationId: string): boolean {
    const result = this.#db
      .prepare(
        'DELETE FROM runtime_session_claims WHERE native_session_id = ? AND claim_id = ? AND kind = ?'
      )
      .run(nativeSessionId, operationId, 'permission');
    return result.changes === 1;
  }

  listPreparationsForContext(input: {
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly snapshotHash: string;
    readonly agentId: string;
    readonly workspaceDirectory: string;
  }): readonly RuntimePreparationRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM runtime_preparations
         WHERE runtime_id = ? AND scope_id = ? AND snapshot_hash = ? AND agent_id = ?
           AND workspace_directory = ?
         ORDER BY created_at DESC`
      )
      .all(
        input.runtimeId,
        input.scopeId,
        input.snapshotHash,
        input.agentId,
        input.workspaceDirectory
      )
      .map((row) => this.#preparationRow(record(row)));
  }

  getRecoveryByOperation(operationId: string): RuntimeRecoveryRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_execution_recoveries WHERE recovery_operation_id = ?')
      .get(operationId);
    return row === undefined ? undefined : this.#recovery(record(row));
  }

  getRecoveryByExecution(executionId: string): RuntimeRecoveryRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM runtime_execution_recoveries WHERE execution_id = ?')
      .get(executionId);
    return row === undefined ? undefined : this.#recovery(record(row));
  }

  tryBeginRecovery(input: {
    readonly operationId: string;
    readonly executionId: string;
    readonly runtimeId: string;
    readonly requestHash: string;
    readonly intent: string;
    readonly maxActivePerRuntime: number;
    readonly now: string;
  }):
    | { readonly status: 'accepted'; readonly recovery: RuntimeRecoveryRow }
    | { readonly status: 'operation_exists'; readonly recovery: RuntimeRecoveryRow }
    | { readonly status: 'operation_conflict' }
    | { readonly status: 'execution_conflict'; readonly recovery: RuntimeRecoveryRow }
    | { readonly status: 'busy'; readonly reasonCode: 'session_busy' | 'runtime_capacity' }
    | { readonly status: 'not_recoverable'; readonly reasonCode: string } {
    return this.#db.transaction(() => {
      if (
        this.getOperation(input.operationId) !== undefined ||
        this.getInterruptOperation(input.operationId) !== undefined
      ) {
        return { status: 'operation_conflict' } as const;
      }
      const byOperation = this.getRecoveryByOperation(input.operationId);
      if (byOperation) {
        if (
          byOperation.executionId !== input.executionId ||
          byOperation.requestHash !== input.requestHash ||
          byOperation.intent !== input.intent
        ) {
          return { status: 'execution_conflict', recovery: byOperation } as const;
        }
        return { status: 'operation_exists', recovery: byOperation } as const;
      }
      const existing = this.getRecoveryByExecution(input.executionId);
      if (existing) {
        return { status: 'execution_conflict', recovery: existing } as const;
      }
      const row = this.#db
        .prepare('SELECT * FROM runtime_executions WHERE execution_id = ?')
        .get(input.executionId);
      if (!row) return { status: 'not_recoverable', reasonCode: 'execution_not_found' } as const;
      const execution = this.#execution(record(row));
      if (
        execution.state !== 'unknown' ||
        execution.nativeSessionId === undefined ||
        execution.nativeInputId === undefined
      ) {
        return { status: 'not_recoverable', reasonCode: 'execution_not_recoverable' } as const;
      }
      const otherActive = this.#db
        .prepare(
          `SELECT 1 AS present FROM runtime_executions
           WHERE native_session_id = ? AND claim_active = 1 AND execution_id <> ?`
        )
        .get(execution.nativeSessionId, input.executionId);
      if (otherActive) return { status: 'busy', reasonCode: 'session_busy' } as const;
      if (
        this.#activeExecutionCount(execution.runtimeId, input.executionId) >=
        input.maxActivePerRuntime
      ) {
        return { status: 'busy', reasonCode: 'runtime_capacity' } as const;
      }
      const claim = this.#db
        .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
        .get(execution.nativeSessionId);
      if (claim !== undefined && string(record(claim).claim_id) !== input.executionId) {
        return { status: 'busy', reasonCode: 'session_busy' } as const;
      }
      this.#db
        .prepare(
          `UPDATE runtime_executions SET claim_active = 1, updated_at = ?
           WHERE execution_id = ? AND state = 'unknown'`
        )
        .run(input.now, input.executionId);
      this.#db
        .prepare(
          `INSERT INTO runtime_session_claims
           (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'recovery', ?)
           ON CONFLICT(native_session_id) DO NOTHING`
        )
        .run(execution.nativeSessionId, input.executionId, input.now);
      this.#db
        .prepare(
          `INSERT INTO runtime_execution_recoveries
           (recovery_operation_id, execution_id, runtime_id, scope_id, native_session_id,
            native_input_id, request_hash, intent, status, phase, baseline_aggregate_id,
            baseline_durable_seq, receipt_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', 'prepared', NULL, NULL, NULL, ?, ?)`
        )
        .run(
          input.operationId,
          input.executionId,
          execution.runtimeId,
          execution.scopeId,
          execution.nativeSessionId,
          execution.nativeInputId,
          input.requestHash,
          input.intent,
          input.now,
          input.now
        );
      return {
        status: 'accepted',
        recovery: this.getRecoveryByOperation(input.operationId)!
      } as const;
    })();
  }

  beginRecoveryWake(operationId: string, now: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_execution_recoveries
         SET status = 'waking', phase = 'waking', updated_at = ?
         WHERE recovery_operation_id = ? AND status = 'preparing' AND phase = 'prepared'`
      )
      .run(now, operationId);
    return result.changes === 1;
  }

  setRecoveryPhase(
    operationId: string,
    status: 'preparing' | 'waking' | 'awake' | 'unknown' | 'resolved' | 'rejected',
    phase: string,
    now: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_execution_recoveries
         SET status = ?, phase = ?, updated_at = ?
         WHERE recovery_operation_id = ? AND status NOT IN ('resolved','rejected')`
      )
      .run(status, phase, now, operationId);
    return result.changes === 1;
  }

  setRecoveryBaseline(
    operationId: string,
    aggregateId: string | undefined,
    seq: number | undefined,
    now: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_execution_recoveries
         SET baseline_aggregate_id = ?, baseline_durable_seq = ?, updated_at = ?
         WHERE recovery_operation_id = ? AND status NOT IN ('resolved','rejected')`
      )
      .run(aggregateId ?? null, seq ?? null, now, operationId);
    return result.changes === 1;
  }

  setRecoveryReceipt(
    operationId: string,
    status: 'resolved' | 'rejected' | 'unknown',
    receiptJson: string,
    now: string
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE runtime_execution_recoveries
         SET status = ?, receipt_json = ?, updated_at = ?
         WHERE recovery_operation_id = ? AND status NOT IN ('resolved','rejected')`
      )
      .run(status, receiptJson, now, operationId);
    return result.changes === 1;
  }

  releaseRecoveryClaim(nativeSessionId: string, executionId: string): boolean {
    const result = this.#db
      .prepare(
        `DELETE FROM runtime_session_claims
         WHERE native_session_id = ? AND claim_id = ? AND kind = 'recovery'`
      )
      .run(nativeSessionId, executionId);
    return result.changes === 1;
  }

  getSessionClaim(nativeSessionId: string): {
    readonly claimId: string;
    readonly kind: string;
  } | undefined {
    const row = this.#db
      .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
      .get(nativeSessionId);
    if (!row) return undefined;
    const value = record(row);
    return { claimId: string(value.claim_id), kind: string(value.kind) };
  }

  /**
   * Atomically verify the owned Session and take the single Session claim for
   * a role switch. The claim is the same namespace used by execution, move,
   * permission and recovery, so a successful switch blocks those paths and
   * vice versa. No native I/O happens inside this transaction.
   */
  tryClaimSessionSwitch(input: {
    readonly nativeSessionId: string;
    readonly claimId: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly now: string;
  }):
    | { readonly status: 'claimed' }
    | { readonly status: 'not_owned' }
    | { readonly status: 'scope_mismatch' }
    | { readonly status: 'not_ready' }
    | { readonly status: 'active_execution'; readonly executionId: string }
    | { readonly status: 'unresolved_execution'; readonly executionId: string }
    | {
        readonly status: 'session_claim';
        readonly claimId: string;
        readonly kind: string;
      }
    | { readonly status: 'pending_move'; readonly reservationId: string } {
    return this.#db.transaction(() => {
      const session = this.getSession(input.nativeSessionId);
      if (!session || session.runtimeId !== input.runtimeId) {
        return { status: 'not_owned' } as const;
      }
      if (session.scopeId !== input.scopeId) {
        return { status: 'scope_mismatch' } as const;
      }
      if (session.state !== 'ready') {
        return { status: 'not_ready' } as const;
      }
      const active = this.getActiveExecutionBySession(input.nativeSessionId);
      if (active) {
        return { status: 'active_execution', executionId: active.executionId } as const;
      }
      const unresolved = this.#db
        .prepare(
          `SELECT execution_id FROM runtime_executions
           WHERE native_session_id = ?
             AND state NOT IN ('succeeded','failed','interrupted')
           LIMIT 1`
        )
        .get(input.nativeSessionId);
      if (unresolved !== undefined) {
        return {
          status: 'unresolved_execution',
          executionId: string(record(unresolved).execution_id)
        } as const;
      }
      const claim = this.getSessionClaim(input.nativeSessionId);
      if (claim) {
        return {
          status: 'session_claim',
          claimId: claim.claimId,
          kind: claim.kind
        } as const;
      }
      const move = this.getPendingMove(input.nativeSessionId);
      if (move?.state === 'pending') {
        return { status: 'pending_move', reservationId: move.reservationId } as const;
      }
      const inserted = this.#db
        .prepare(
          `INSERT INTO runtime_session_claims
           (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'switch', ?)
           ON CONFLICT(native_session_id) DO NOTHING`
        )
        .run(input.nativeSessionId, input.claimId, input.now);
      if (inserted.changes === 1) return { status: 'claimed' } as const;
      const current = this.getSessionClaim(input.nativeSessionId);
      return current === undefined
        ? ({ status: 'not_owned' } as const)
        : ({
            status: 'session_claim',
            claimId: current.claimId,
            kind: current.kind
          } as const);
    })();
  }

  getSessionSwitchClaim(nativeSessionId: string, claimId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS present FROM runtime_session_claims
         WHERE native_session_id = ? AND claim_id = ? AND kind = 'switch'`
      )
      .get(nativeSessionId, claimId);
    return row !== undefined;
  }

  releaseSessionSwitchClaim(nativeSessionId: string, claimId: string): boolean {
    const result = this.#db
      .prepare(
        `DELETE FROM runtime_session_claims
         WHERE native_session_id = ? AND claim_id = ? AND kind = 'switch'`
      )
      .run(nativeSessionId, claimId);
    return result.changes === 1;
  }

  tryClaimSession(
    nativeSessionId: string,
    claimId: string,
    kind: 'execution' | 'move' | 'permission',
    now: string
  ): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(native_session_id) DO NOTHING`
      )
      .run(nativeSessionId, claimId, kind, now);
    return result.changes === 1;
  }

  releaseSessionClaim(nativeSessionId: string, claimId: string): boolean {
    const result = this.#db
      .prepare(
        'DELETE FROM runtime_session_claims WHERE native_session_id = ? AND claim_id = ?'
      )
      .run(nativeSessionId, claimId);
    return result.changes === 1;
  }

  /** Conditional terminal transition: only the first terminal writer wins. */
  finishExecution(
    executionId: string,
    state: 'succeeded' | 'failed' | 'interrupted',
    reasonCode: string,
    now: string
  ): boolean {
    return this.#db.transaction(() => {
      const result = this.#db
        .prepare(
          `UPDATE runtime_executions
           SET state = ?, reason_code = ?, claim_active = 0, updated_at = ?
           WHERE execution_id = ?
             AND state NOT IN ('succeeded','failed','interrupted')`
        )
        .run(state, reasonCode, now, executionId);
      if (result.changes !== 1) return false;
      this.#db
        .prepare('DELETE FROM runtime_session_claims WHERE claim_id = ?')
        .run(executionId);
      return true;
    })();
  }

  getExecutionStartedBoundary(executionId: string): {
    readonly aggregateId: string;
    readonly seq: number;
    readonly occurredAt: string;
  } | undefined {
    const execution = this.getExecution(executionId);
    if (execution?.startedDurableAggregateId === undefined || execution.startedDurableSeq === undefined) {
      return undefined;
    }
    const event = this.#db
      .prepare(
        `SELECT occurred_at FROM runtime_execution_events
         WHERE execution_id = ? AND durable_aggregate_id = ? AND durable_seq = ?
         ORDER BY sequence DESC LIMIT 1`
      )
      .get(
        executionId,
        execution.startedDurableAggregateId,
        execution.startedDurableSeq
      );
    if (!event) return undefined;
    return {
      aggregateId: execution.startedDurableAggregateId,
      seq: execution.startedDurableSeq,
      occurredAt: string(record(event).occurred_at)
    };
  }

  setExecutionStarted(
    executionId: string,
    aggregateId: string,
    seq: number,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET started_durable_aggregate_id = ?, started_durable_seq = ?, updated_at = ?
         WHERE execution_id = ? AND state NOT IN ('succeeded','failed','interrupted')`
      )
      .run(aggregateId, seq, now, executionId);
  }

  setExecutionBaseline(
    executionId: string,
    baselineMessageId: string | undefined,
    baselineDurableAggregateId: string | undefined,
    baselineDurableSeq: number | undefined,
    now: string
  ): void {
    this.#db
      .prepare(
        `UPDATE runtime_executions
         SET baseline_message_id = ?, baseline_durable_aggregate_id = ?,
             baseline_durable_seq = ?, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(
        baselineMessageId ?? null,
        baselineDurableAggregateId ?? null,
        baselineDurableSeq ?? null,
        now,
        executionId
      );
  }

  markApprovalObserved(
    executionId: string,
    requestId: string,
    decision: string,
    now: string
  ): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_execution_approvals
         (execution_id, request_id, operation_id, decision, message, status, reason_code,
          created_at, updated_at)
         VALUES (?, ?, '', ?, NULL, 'observed', NULL, ?, ?)
         ON CONFLICT(execution_id, request_id) DO UPDATE SET
           decision = excluded.decision,
           status = 'observed',
           updated_at = excluded.updated_at`
      )
      .run(executionId, requestId, decision, now, now);
  }

  setOperationStatus(operationId: string, status: string, now: string): void {
    this.#db
      .prepare('UPDATE runtime_operations SET status = ?, updated_at = ? WHERE operation_id = ?')
      .run(status, now, operationId);
  }

  #execution(row: Record<string, unknown>): RuntimeExecutionRow {
    return {
      executionId: string(row.execution_id),
      operationId: string(row.operation_id),
      runtimeId: string(row.runtime_id),
      scopeId: string(row.scope_id),
      ...(row.native_session_id === null ? {} : { nativeSessionId: string(row.native_session_id) }),
      ...(row.preparation_id === null ? {} : { preparationId: string(row.preparation_id) }),
      state: string(row.state),
      requestedModel: JSON.parse(string(row.requested_model_json)) as ModelSelection,
      ...(row.reported_model_json === null
        ? {}
        : { reportedModel: JSON.parse(string(row.reported_model_json)) as ModelSelection }),
      ...(row.native_input_id === null ? {} : { nativeInputId: string(row.native_input_id) }),
      ...(row.baseline_message_id === null
        ? {}
        : { baselineMessageId: string(row.baseline_message_id) }),
      ...(row.baseline_durable_aggregate_id === null
        ? {}
        : { baselineDurableAggregateId: string(row.baseline_durable_aggregate_id) }),
      ...(row.baseline_durable_seq === null
        ? {}
        : { baselineDurableSeq: number(row.baseline_durable_seq) }),
      ...(row.started_durable_aggregate_id === null ||
      row.started_durable_aggregate_id === undefined
        ? {}
        : { startedDurableAggregateId: string(row.started_durable_aggregate_id) }),
      ...(row.started_durable_seq === null || row.started_durable_seq === undefined
        ? {}
        : { startedDurableSeq: number(row.started_durable_seq) }),
      claimActive: number(row.claim_active) === 1,
      lastEventSequence: number(row.last_event_sequence),
      ...(row.interrupt_operation_id === null
        ? {}
        : { interruptOperationId: string(row.interrupt_operation_id) }),
      ...(row.interrupt_status === null ? {} : { interruptStatus: string(row.interrupt_status) }),
      ...(row.reason_code === null ? {} : { reasonCode: string(row.reason_code) }),
      createdAt: string(row.created_at),
      updatedAt: string(row.updated_at)
    };
  }

  #executionEvent(row: Record<string, unknown>): RuntimeExecutionEventRow {
    return {
      executionId: string(row.execution_id),
      sequence: number(row.sequence),
      kind: string(row.kind),
      data: JSON.parse(string(row.data_json)) as Readonly<Record<string, unknown>>,
      occurredAt: string(row.occurred_at),
      ...(row.native_event_id === null
        ? {}
        : { nativeEventId: string(row.native_event_id) }),
      ...(row.durable_aggregate_id === null
        ? {}
        : { durableAggregateId: string(row.durable_aggregate_id) }),
      ...(row.durable_seq === null ? {} : { durableSeq: number(row.durable_seq) })
    };
  }

  #recovery(row: Record<string, unknown>): RuntimeRecoveryRow {
    return {
      recoveryOperationId: string(row.recovery_operation_id),
      executionId: string(row.execution_id),
      runtimeId: string(row.runtime_id),
      scopeId: string(row.scope_id),
      nativeSessionId: string(row.native_session_id),
      nativeInputId: string(row.native_input_id),
      requestHash: string(row.request_hash),
      intent: string(row.intent),
      status: string(row.status),
      phase: string(row.phase),
      ...(row.baseline_aggregate_id === null || row.baseline_aggregate_id === undefined
        ? {}
        : { baselineAggregateId: string(row.baseline_aggregate_id) }),
      ...(row.baseline_durable_seq === null || row.baseline_durable_seq === undefined
        ? {}
        : { baselineDurableSeq: number(row.baseline_durable_seq) }),
      ...(row.receipt_json === null || row.receipt_json === undefined
        ? {}
        : { receiptJson: string(row.receipt_json) }),
      createdAt: string(row.created_at),
      updatedAt: string(row.updated_at)
    };
  }

  /**
   * OAR-3 / RUX-1: Read-only per-runtime execution and token usage summary.
   * Strictly scoped to SIDERA executions owned by `runtimeId` (never reads
   * cross-installation native disk history). Joins ONLY the single latest
   * `kind = 'usage'` event (`MAX(sequence)`) per execution and computes
   * `totalTokens = inputTokens + outputTokens`.
   */
  summarizeRuntimeUsage(
    runtimeId: string,
    days: number,
    now: ParsedIsoTimestamp | string
  ): RuntimeUsageSummary {
    return this.#summarizeUsageForRuntimeIds({
      runtimeId,
      runtimeIds: [runtimeId],
      days,
      now
    });
  }

  /**
   * RUX-1: Brand-level read-only usage aggregation across all registered installations
   * of `kind`, merging at most a single scan of that brand's native historical usage.
   * Re-reads installations, preferences, known SIDERA `native_session_id`s, and
   * executions within a single SQLite transaction snapshot so sessions bound during
   * an async native disk scan are never double-counted.
   */
  summarizeKindUsage(
    kind: string,
    selectPreferredRuntimeId: (
      installations: readonly RuntimeInstallation[],
      preferences: Readonly<Record<string, string>>
    ) => string,
    days: number,
    now: ParsedIsoTimestamp | string,
    nativeUsage?: NativeHistoricalUsageReadResult
  ): RuntimeUsageSummary {
    return this.#db.transaction(() => {
      const installations = this.listInstallationsByKind(kind);
      const preferences = this.getKindPreferences();
      const runtimeId = selectPreferredRuntimeId(installations, preferences);
      const knownWorkbenchSessionIds =
        nativeUsage === undefined ? undefined : this.listKnownNativeSessionIdsForKind(kind);
      return this.#summarizeUsageForRuntimeIds({
        kind,
        runtimeId,
        runtimeIds: installations.map((item) => item.runtimeId),
        days,
        now,
        ...(nativeUsage === undefined ? {} : { nativeUsage }),
        ...(knownWorkbenchSessionIds === undefined ? {} : { knownWorkbenchSessionIds })
      });
    })();
  }

  #summarizeUsageForRuntimeIds(options: {
    readonly kind?: string;
    readonly runtimeId: string;
    readonly runtimeIds: readonly string[];
    readonly days: number;
    readonly now: ParsedIsoTimestamp | string;
    readonly nativeUsage?: NativeHistoricalUsageReadResult;
    readonly knownWorkbenchSessionIds?: ReadonlySet<string>;
  }): RuntimeUsageSummary {
    const {
      kind,
      runtimeId,
      runtimeIds,
      days,
      now,
      nativeUsage,
      knownWorkbenchSessionIds
    } = options;
    const parsedNow = typeof now === 'string' ? parseStrictIsoTimestamp(now, 'now') : now;
    const { windowStartMs, windowStart, windowEnd } = resolveUsageWindow(days, parsedNow);

    const activeByScope = new Map<string, { readonly count: number; readonly maxUpdatedAt: string }>();
    let activeExecutions = 0;
    let lastActiveAt: string | undefined;
    let rows: unknown[] = [];

    if (runtimeIds.length > 0) {
      const placeholders = runtimeIds.map(() => '?').join(', ');

      // Query 1a (executions table only): live claim counts & recency per scope across all history,
      // normalized to UTC instant via strftime('%Y-%m-%dT%H:%M:%fZ', ...) so offset timestamps sort accurately.
      const activeRows = this.#db
        .prepare(
          `SELECT
             scope_id,
             COUNT(*) AS active_count,
             MAX(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at)) AS max_updated_at
           FROM runtime_executions
           WHERE runtime_id IN (${placeholders}) AND claim_active = 1
           GROUP BY scope_id`
        )
        .all(...runtimeIds);

      for (const rawRow of activeRows) {
        const row = record(rawRow);
        const scopeId = string(row.scope_id);
        const count = number(row.active_count);
        const maxUpdatedAt = string(row.max_updated_at);
        activeExecutions += count;
        activeByScope.set(scopeId, { count, maxUpdatedAt });
      }

      // Query 1b (executions table only): overall lastActiveAt up to windowEnd by true UTC instant.
      const lastActiveRow = this.#db
        .prepare(
          `SELECT MAX(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at)) AS last_active_at
           FROM runtime_executions
           WHERE runtime_id IN (${placeholders})
             AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at) <= ?`
        )
        .get(...runtimeIds, windowEnd);
      const rawLastActive =
        lastActiveRow !== undefined ? record(lastActiveRow).last_active_at : null;
      lastActiveAt =
        typeof rawLastActive === 'string' && rawLastActive !== '' ? rawLastActive : undefined;

      // Query 2 (window-bounded by true UTC instant): join ONLY the single latest MAX(sequence) usage event.
      // Selects SQLite-normalized 24-char UTC strings so sub-ms rounding matches the WHERE bounds identically.
      rows = this.#db
        .prepare(
          `SELECT
             e.execution_id,
             e.scope_id,
             e.state,
             e.requested_model_json,
             e.reported_model_json,
             strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) AS created_at_utc,
             strftime('%Y-%m-%dT%H:%M:%fZ', e.updated_at) AS updated_at_utc,
             u.data_json AS latest_usage_json
           FROM runtime_executions e
           LEFT JOIN runtime_execution_events u
             ON u.execution_id = e.execution_id
            AND u.kind = 'usage'
            AND u.sequence = (
              SELECT MAX(ev.sequence)
              FROM runtime_execution_events ev
              WHERE ev.execution_id = e.execution_id
                AND ev.kind = 'usage'
            )
           WHERE e.runtime_id IN (${placeholders})
             AND strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) >= ?
             AND strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at) <= ?`
        )
        .all(...runtimeIds, windowStart, windowEnd);
    }

    interface MutableDaily {
      readonly date: string;
      executions: number;
      succeeded: number;
      failed: number;
      interrupted: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }

    const dailyBuckets: MutableDaily[] = [];
    const dailyByDate = new Map<string, MutableDaily>();
    for (let offset = 0; offset < days; offset += 1) {
      const date = formatUtcDateKey(windowStartMs + offset * 86_400_000);
      const bucket: MutableDaily = {
        date,
        executions: 0,
        succeeded: 0,
        failed: 0,
        interrupted: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      };
      dailyBuckets.push(bucket);
      dailyByDate.set(date, bucket);
    }

    interface MutableScope {
      readonly scopeId: string;
      executions: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      lastUsedAt: string;
    }

    interface MutableModel {
      readonly providerId: string;
      readonly modelId: string;
      readonly variant?: string;
      executions: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }

    const scopeMap = new Map<string, MutableScope>();
    const modelMap = new Map<string, MutableModel>();

    const addModelTokens = (
      model: ModelSelection,
      tokens: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly reasoningTokens: number;
        readonly cacheReadTokens: number;
        readonly cacheWriteTokens: number;
      },
      countExecution: boolean
    ): void => {
      const modelKey = JSON.stringify([model.providerId, model.modelId, model.variant ?? null]);
      let modelEntry = modelMap.get(modelKey);
      if (modelEntry === undefined) {
        modelEntry = {
          providerId: model.providerId,
          modelId: model.modelId,
          ...(model.variant === undefined ? {} : { variant: model.variant }),
          executions: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        };
        modelMap.set(modelKey, modelEntry);
      }
      if (countExecution) {
        modelEntry.executions += 1;
      }
      modelEntry.inputTokens += tokens.inputTokens;
      modelEntry.outputTokens += tokens.outputTokens;
      modelEntry.reasoningTokens += tokens.reasoningTokens;
      modelEntry.cacheReadTokens += tokens.cacheReadTokens;
      modelEntry.cacheWriteTokens += tokens.cacheWriteTokens;
    };

    let totalExecutions = 0;
    let totalSucceeded = 0;
    let totalFailed = 0;
    let totalInterrupted = 0;
    let totalRunning = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;

    for (const rawRow of rows) {
      const row = record(rawRow);
      const scopeId = string(row.scope_id);
      const state = string(row.state);
      const createdAtUtc = typeof row.created_at_utc === 'string' ? row.created_at_utc : '';
      const updatedAtUtc =
        typeof row.updated_at_utc === 'string' && row.updated_at_utc !== ''
          ? row.updated_at_utc
          : createdAtUtc;

      if (createdAtUtc === '' || createdAtUtc < windowStart || createdAtUtc > windowEnd) {
        continue;
      }

      const tokens = parseUsageEventTokens(
        typeof row.latest_usage_json === 'string' ? row.latest_usage_json : null
      );

      totalExecutions += 1;
      if (state === 'succeeded') totalSucceeded += 1;
      else if (state === 'failed') totalFailed += 1;
      else if (state === 'interrupted') totalInterrupted += 1;
      else if (state === 'preparing' || state === 'running' || state === 'waiting') {
        totalRunning += 1;
      }

      totalInput += tokens.inputTokens;
      totalOutput += tokens.outputTokens;
      totalReasoning += tokens.reasoningTokens;
      totalCacheRead += tokens.cacheReadTokens;
      totalCacheWrite += tokens.cacheWriteTokens;

      const dayBucket = dailyByDate.get(createdAtUtc.slice(0, 10));
      if (dayBucket !== undefined) {
        dayBucket.executions += 1;
        if (state === 'succeeded') dayBucket.succeeded += 1;
        else if (state === 'failed') dayBucket.failed += 1;
        else if (state === 'interrupted') dayBucket.interrupted += 1;
        dayBucket.inputTokens += tokens.inputTokens;
        dayBucket.outputTokens += tokens.outputTokens;
        dayBucket.reasoningTokens += tokens.reasoningTokens;
        dayBucket.cacheReadTokens += tokens.cacheReadTokens;
        dayBucket.cacheWriteTokens += tokens.cacheWriteTokens;
      }

      let scopeEntry = scopeMap.get(scopeId);
      if (scopeEntry === undefined) {
        scopeEntry = {
          scopeId,
          executions: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          lastUsedAt: updatedAtUtc
        };
        scopeMap.set(scopeId, scopeEntry);
      }
      scopeEntry.executions += 1;
      scopeEntry.inputTokens += tokens.inputTokens;
      scopeEntry.outputTokens += tokens.outputTokens;
      scopeEntry.reasoningTokens += tokens.reasoningTokens;
      scopeEntry.cacheReadTokens += tokens.cacheReadTokens;
      scopeEntry.cacheWriteTokens += tokens.cacheWriteTokens;
      if (updatedAtUtc >= scopeEntry.lastUsedAt) {
        scopeEntry.lastUsedAt = updatedAtUtc;
      }

      const model =
        parseModelSelectionJson(
          typeof row.reported_model_json === 'string' ? row.reported_model_json : null
        ) ??
        parseModelSelectionJson(
          typeof row.requested_model_json === 'string' ? row.requested_model_json : null
        );
      if (model !== undefined) {
        addModelTokens(model, tokens, true);
      }
    }

    let nativeUsageInfo: RuntimeNativeHistoricalUsageInfo | undefined;
    if (nativeUsage !== undefined) {
      const nativeSessions = new Set<string>();
      let nativeTurns = 0;
      let nativeTotalTokens = 0;

      for (const rec of nativeUsage.records) {
        if (knownWorkbenchSessionIds?.has(rec.sessionId) === true) {
          continue;
        }
        if (rec.timestampMs < windowStartMs || rec.timestampMs > parsedNow.epochMs) {
          continue;
        }
        const timestampIso = formatUtcIso(rec.timestampMs);
        if (lastActiveAt === undefined || timestampIso > lastActiveAt) {
          lastActiveAt = timestampIso;
        }

        nativeSessions.add(rec.sessionId);
        nativeTurns += 1;
        nativeTotalTokens += rec.inputTokens + rec.outputTokens;

        // RUX1-07: Native CLI token logs do not prove SIDERA execution count or success outcome.
        totalInput += rec.inputTokens;
        totalOutput += rec.outputTokens;
        totalReasoning += rec.reasoningTokens;
        totalCacheRead += rec.cacheReadTokens;
        totalCacheWrite += rec.cacheWriteTokens;

        const dayBucket = dailyByDate.get(timestampIso.slice(0, 10));
        if (dayBucket !== undefined) {
          dayBucket.inputTokens += rec.inputTokens;
          dayBucket.outputTokens += rec.outputTokens;
          dayBucket.reasoningTokens += rec.reasoningTokens;
          dayBucket.cacheReadTokens += rec.cacheReadTokens;
          dayBucket.cacheWriteTokens += rec.cacheWriteTokens;
        }

        addModelTokens(
          {
            providerId: rec.providerId,
            modelId: rec.modelId,
            ...(rec.variant === undefined ? {} : { variant: rec.variant })
          },
          rec,
          false
        );
      }

      nativeUsageInfo = {
        supported: nativeUsage.supported,
        sessions: nativeSessions.size,
        turns: nativeTurns,
        totalTokens: nativeTotalTokens
      };
    }

    const totalTokens = totalInput + totalOutput;
    const terminalCount = totalSucceeded + totalFailed + totalInterrupted;
    const successRate = terminalCount > 0 ? totalSucceeded / terminalCount : null;
    const cacheHitRate =
      totalInput > 0 ? Math.min(1, Math.max(0, totalCacheRead / totalInput)) : null;

    const daily: RuntimeUsageDailyBucket[] = dailyBuckets.map((bucket) => ({
      date: bucket.date,
      executions: bucket.executions,
      succeeded: bucket.succeeded,
      failed: bucket.failed,
      interrupted: bucket.interrupted,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      totalTokens: bucket.inputTokens + bucket.outputTokens
    }));

    const allScopeIds = new Set<string>([...scopeMap.keys(), ...activeByScope.keys()]);
    const byScope: RuntimeUsageScopeBreakdown[] = [...allScopeIds]
      .map((scopeId) => {
        const entry = scopeMap.get(scopeId);
        const active = activeByScope.get(scopeId);
        const activeCount = active?.count ?? 0;
        if (entry === undefined) {
          return {
            scopeId,
            executions: 0,
            activeExecutions: activeCount,
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
            lastUsedAt: active!.maxUpdatedAt
          };
        }
        let lastUsedAt = entry.lastUsedAt;
        if (active !== undefined && active.maxUpdatedAt > lastUsedAt) {
          lastUsedAt = active.maxUpdatedAt;
        }
        return {
          scopeId: entry.scopeId,
          executions: entry.executions,
          activeExecutions: activeCount,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          reasoningTokens: entry.reasoningTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          totalTokens: entry.inputTokens + entry.outputTokens,
          lastUsedAt
        };
      })
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.executions - left.executions ||
          right.activeExecutions - left.activeExecutions ||
          left.scopeId.localeCompare(right.scopeId)
      );

    const byModel: RuntimeUsageModelBreakdown[] = [...modelMap.values()]
      .map((entry) => ({
        providerId: entry.providerId,
        modelId: entry.modelId,
        ...(entry.variant === undefined ? {} : { variant: entry.variant }),
        executions: entry.executions,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        reasoningTokens: entry.reasoningTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        totalTokens: entry.inputTokens + entry.outputTokens
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.executions - left.executions ||
          left.providerId.localeCompare(right.providerId) ||
          left.modelId.localeCompare(right.modelId) ||
          (left.variant ?? '').localeCompare(right.variant ?? '')
      );

    return {
      contractVersion: SIDERA_CONTRACT_VERSION,
      runtimeId,
      ...(kind === undefined ? {} : { kind }),
      days,
      windowStart,
      windowEnd,
      ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
      activeExecutions,
      totals: {
        executions: totalExecutions,
        succeeded: totalSucceeded,
        failed: totalFailed,
        interrupted: totalInterrupted,
        running: totalRunning,
        successRate,
        inputTokens: totalInput,
        outputTokens: totalOutput,
        reasoningTokens: totalReasoning,
        cacheReadTokens: totalCacheRead,
        cacheWriteTokens: totalCacheWrite,
        totalTokens,
        cacheHitRate
      },
      daily,
      byScope,
      byModel,
      ...(nativeUsageInfo === undefined ? {} : { nativeUsage: nativeUsageInfo })
    };
  }

  #approval(row: Record<string, unknown>): RuntimeApprovalRow {
    return {
      executionId: string(row.execution_id),
      requestId: string(row.request_id),
      operationId: string(row.operation_id),
      decision: string(row.decision),
      ...(row.message === null ? {} : { message: string(row.message) }),
      status: string(row.status),
      ...(row.reason_code === null ? {} : { reasonCode: string(row.reason_code) }),
      createdAt: string(row.created_at),
      updatedAt: string(row.updated_at)
    };
  }

  saveTurnSnapshot(input: {
    readonly executionId: string;
    readonly status: 'ready' | 'unavailable';
    readonly reasonCode?: ExecutionTurnSnapshotReason;
    readonly observedAt: string;
    readonly files: readonly ExecutionTurnSnapshotFile[];
    readonly more: boolean;
    readonly truncated: boolean;
  }): void {
    if (!this.#tableExists('runtime_turn_snapshots')) return;
    this.#db
      .prepare(
        `INSERT INTO runtime_turn_snapshots
         (execution_id, status, reason_code, observed_at, files_json, more, truncated)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(execution_id) DO UPDATE SET
           status = excluded.status,
           reason_code = excluded.reason_code,
           observed_at = excluded.observed_at,
           files_json = excluded.files_json,
           more = excluded.more,
           truncated = excluded.truncated`
      )
      .run(
        input.executionId,
        input.status,
        input.reasonCode ?? null,
        input.observedAt,
        JSON.stringify(input.files),
        input.more ? 1 : 0,
        input.truncated ? 1 : 0
      );
  }

  getTurnSnapshot(executionId: string): {
    readonly executionId: string;
    readonly status: 'ready' | 'unavailable';
    readonly reasonCode?: ExecutionTurnSnapshotReason;
    readonly observedAt: string;
    readonly files: readonly ExecutionTurnSnapshotFile[];
    readonly more: boolean;
    readonly truncated: boolean;
  } | undefined {
    if (!this.#tableExists('runtime_turn_snapshots')) return undefined;
    const row = this.#db
      .prepare('SELECT * FROM runtime_turn_snapshots WHERE execution_id = ?')
      .get(executionId);
    if (!row) return undefined;
    const value = record(row);
    const status = value.status === 'unavailable' ? 'unavailable' : 'ready';
    let files: ExecutionTurnSnapshotFile[] = [];
    try {
      const parsed: unknown = JSON.parse(string(value.files_json));
      if (Array.isArray(parsed)) {
        files = parsed as ExecutionTurnSnapshotFile[];
      }
    } catch {
      files = [];
    }
    return {
      executionId: string(value.execution_id),
      status,
      ...(value.reason_code === null || value.reason_code === undefined
        ? {}
        : { reasonCode: string(value.reason_code) as ExecutionTurnSnapshotReason }),
      observedAt: string(value.observed_at),
      files,
      more: number(value.more) === 1,
      truncated: number(value.truncated) === 1
    };
  }

  beginCompactionOperation(input: {
    readonly runtimeId: string;
    readonly nativeSessionId: string;
    readonly operationId: string;
    readonly requestHash: string;
    readonly now: string;
  }):
    | { readonly status: 'acquired' }
    | { readonly status: 'conflict' | 'busy' | 'in_progress' }
    | { readonly status: 'replay_receipt'; readonly receipt: RuntimeCompactionReceipt }
    | {
        readonly status: 'replay_rejected';
        readonly code: 'runtime_unavailable';
        readonly reasonCode: string;
        readonly message: string;
      } {
    return this.#db.transaction(() => {
      if (this.#tableExists('runtime_compaction_operations')) {
        const existing = this.#db
          .prepare('SELECT * FROM runtime_compaction_operations WHERE operation_id = ?')
          .get(input.operationId);
        if (existing !== undefined) {
          const row = record(existing);
          if (string(row.request_hash) !== input.requestHash) {
            return { status: 'conflict' } as const;
          }
          const status = string(row.status);
          if (status === 'completed' || status === 'unconfirmed') {
            const parsed = row.receipt_json
              ? (JSON.parse(string(row.receipt_json)) as RuntimeCompactionReceipt)
              : undefined;
            if (parsed !== undefined) {
              return { status: 'replay_receipt', receipt: parsed } as const;
            }
          }
          if (status === 'rejected') {
            const parsed = row.receipt_json
              ? (JSON.parse(string(row.receipt_json)) as {
                  readonly reasonCode?: string;
                  readonly message?: string;
                })
              : undefined;
            return {
              status: 'replay_rejected',
              code: 'runtime_unavailable',
              reasonCode:
                parsed?.reasonCode ??
                (typeof row.reason_code === 'string' && row.reason_code !== ''
                  ? row.reason_code
                  : 'compaction_rejected'),
              message: parsed?.message ?? 'Manual context compaction was rejected.'
            } as const;
          }
          return { status: 'in_progress' } as const;
        }
      }

      if (this.#hasActiveExecutionForSession(input.nativeSessionId)) {
        return { status: 'busy' } as const;
      }
      if (this.#hasPendingMove(input.nativeSessionId)) {
        return { status: 'busy' } as const;
      }
      const existingClaim = this.#db
        .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
        .get(input.nativeSessionId);
      if (existingClaim !== undefined) {
        return { status: 'busy' } as const;
      }

      this.#db
        .prepare(
          `INSERT INTO runtime_session_claims
           (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'compaction', ?)`
        )
        .run(input.nativeSessionId, input.operationId, input.now);

      if (this.#tableExists('runtime_compaction_operations')) {
        this.#db
          .prepare(
            `INSERT INTO runtime_compaction_operations
             (operation_id, runtime_id, native_session_id, request_hash, status, reason_code, receipt_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'preparing', NULL, NULL, ?, ?)`
          )
          .run(
            input.operationId,
            input.runtimeId,
            input.nativeSessionId,
            input.requestHash,
            input.now,
            input.now
          );
      }
      return { status: 'acquired' } as const;
    })();
  }

  finishCompactionCompleted(
    nativeSessionId: string,
    operationId: string,
    receiptJson: string,
    now: string
  ): void {
    this.#db.transaction(() => {
      if (this.#tableExists('runtime_compaction_operations')) {
        const updated = this.#db
          .prepare(
            `UPDATE runtime_compaction_operations
             SET status = 'completed', reason_code = NULL, receipt_json = ?, updated_at = ?
             WHERE operation_id = ? AND status = 'preparing'`
          )
          .run(receiptJson, now, operationId);
        if (updated.changes !== 1) return;
      }
      this.#db
        .prepare(
          `DELETE FROM runtime_session_claims
           WHERE native_session_id = ? AND claim_id = ? AND kind = 'compaction'`
        )
        .run(nativeSessionId, operationId);
    })();
  }

  finishCompactionUnconfirmed(
    operationId: string,
    reasonCode: string,
    receiptJson: string,
    now: string
  ): void {
    if (!this.#tableExists('runtime_compaction_operations')) return;
    this.#db
      .prepare(
        `UPDATE runtime_compaction_operations
         SET status = 'unconfirmed', reason_code = ?, receipt_json = ?, updated_at = ?
         WHERE operation_id = ? AND status = 'preparing'`
      )
      .run(reasonCode, receiptJson, now, operationId);
  }

  finishCompactionRejected(
    nativeSessionId: string,
    operationId: string,
    reasonCode: string,
    errorPayloadJson: string,
    now: string
  ): void {
    this.#db.transaction(() => {
      if (this.#tableExists('runtime_compaction_operations')) {
        const updated = this.#db
          .prepare(
            `UPDATE runtime_compaction_operations
             SET status = 'rejected', reason_code = ?, receipt_json = ?, updated_at = ?
             WHERE operation_id = ? AND status = 'preparing'`
          )
          .run(reasonCode, errorPayloadJson, now, operationId);
        if (updated.changes !== 1) return;
      }
      this.#db
        .prepare(
          `DELETE FROM runtime_session_claims
           WHERE native_session_id = ? AND claim_id = ? AND kind = 'compaction'`
        )
        .run(nativeSessionId, operationId);
    })();
  }

  abortCompactionBusy(nativeSessionId: string, operationId: string): void {
    this.#db.transaction(() => {
      if (this.#tableExists('runtime_compaction_operations')) {
        this.#db
          .prepare(
            `DELETE FROM runtime_compaction_operations
             WHERE operation_id = ? AND status = 'preparing'`
          )
          .run(operationId);
      }
      this.#db
        .prepare(
          `DELETE FROM runtime_session_claims
           WHERE native_session_id = ? AND claim_id = ? AND kind = 'compaction'`
        )
        .run(nativeSessionId, operationId);
    })();
  }

  recoverInterruptedCompactions(now: string): void {
    this.#db.transaction(() => {
      if (this.#tableExists('runtime_compaction_operations')) {
        const pendingRows = this.#db
          .prepare(
            `SELECT operation_id, runtime_id, native_session_id
             FROM runtime_compaction_operations
             WHERE status = 'preparing'`
          )
          .all();
        const update = this.#db.prepare(
          `UPDATE runtime_compaction_operations
           SET status = 'unconfirmed', reason_code = 'compaction_unconfirmed',
               receipt_json = ?, updated_at = ?
           WHERE operation_id = ? AND status = 'preparing'`
        );
        for (const rawRow of pendingRows) {
          const row = record(rawRow);
          const operationId = string(row.operation_id);
          const runtimeId = string(row.runtime_id);
          const nativeSessionId = string(row.native_session_id);
          const receipt: RuntimeCompactionReceipt = {
            contractVersion: SIDERA_CONTRACT_VERSION,
            operationId,
            status: 'unconfirmed',
            reasonCode: 'compaction_unconfirmed',
            message: 'Manual context compaction was interrupted before confirmation.',
            nativeSessionRef: { runtimeId, sessionId: nativeSessionId }
          };
          update.run(JSON.stringify(receipt), now, operationId);
        }
      }
      if (this.#tableExists('runtime_session_claims')) {
        this.#db
          .prepare(`DELETE FROM runtime_session_claims WHERE kind = 'compaction'`)
          .run();
      }
    })();
  }
}

const STRICT_ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export interface ParsedIsoTimestamp {
  readonly epochMs: number;
  readonly normalizedIso: string;
}

const YEAR_ZERO_START_MS = (() => {
  const d = new Date(0);
  d.setUTCFullYear(0, 0, 1);
  return d.getTime();
})();

function formatUtcDateKey(epochMs: number): string {
  const date = new Date(epochMs);
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatUtcIso(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getUTCFullYear();
  const sign = year < 0 ? '-' : '';
  const yyyy = String(Math.abs(year)).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  const ms = String(date.getUTCMilliseconds()).padStart(3, '0');
  return `${sign}${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${ms}Z`;
}

/**
 * Resolves the UTC window boundaries for `summarizeUsage` and enforces the
 * `0000-01-01T00:00:00.000Z` lower bound so neither `now` nor `windowStart`
 * crosses into negative BCE years.
 */
export function resolveUsageWindow(
  days: number,
  parsedNow: ParsedIsoTimestamp
): {
  readonly windowStartMs: number;
  readonly windowStart: string;
  readonly windowEnd: string;
} {
  if (parsedNow.epochMs < YEAR_ZERO_START_MS) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Usage summary window must stay on or after 0000-01-01T00:00:00.000Z.',
      'invalid_request'
    );
  }
  const endDate = new Date(parsedNow.epochMs);
  const endDayDate = new Date(0);
  endDayDate.setUTCFullYear(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth(),
    endDate.getUTCDate()
  );
  const windowStartMs = endDayDate.getTime() - (days - 1) * 86_400_000;
  if (windowStartMs < YEAR_ZERO_START_MS) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Usage summary window must stay on or after 0000-01-01T00:00:00.000Z.',
      'invalid_request'
    );
  }
  return {
    windowStartMs,
    windowStart: formatUtcIso(windowStartMs),
    windowEnd: parsedNow.normalizedIso
  };
}

/**
 * Computes a superset lower bound (`>= YEAR_ZERO_START_MS`) covering at least
 * `Math.max(days, minHorizonDays)` UTC days so switching between `7 / 30 / 90`
 * day windows hits the in-memory file-fingerprint cache without disk re-reads.
 */
export function resolveUsageCacheHorizonStartMs(
  days: number,
  parsedNow: ParsedIsoTimestamp,
  minHorizonDays = 90
): number {
  const window = resolveUsageWindow(days, parsedNow);
  const horizonDays = Math.max(days, minHorizonDays);
  return Math.max(
    YEAR_ZERO_START_MS,
    window.windowStartMs - (horizonDays - days) * 86_400_000
  );
}

/**
 * Strictly validates an ISO-8601 timestamp carrying an explicit timezone (`Z` or `±HH:MM`)
 * and verifies that the calendar date (including low years `0000..0099`) and offset are real.
 * Fractional seconds round to milliseconds identically to SQLite `strftime('%Y-%m-%dT%H:%M:%fZ', ...)`.
 */
export function parseStrictIsoTimestamp(
  value: unknown,
  fieldName = 'now'
): ParsedIsoTimestamp {
  const fail = (): never => {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${fieldName}' must be an ISO-8601 timestamp with an explicit timezone.`,
      'invalid_request'
    );
  };
  if (typeof value !== 'string') return fail();
  const match = STRICT_ISO_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return fail();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const tzToken = match[8]!;
  const tzSign = match[9];
  const tzHour = match[10] === undefined ? 0 : Number(match[10]);
  const tzMinute = match[11] === undefined ? 0 : Number(match[11]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    fail();
  }

  // Verify the calendar date exists using setUTCFullYear (avoids Date.UTC 00..99 -> 1900..1999 quirk).
  // Match SQLite strftime('%f') sub-ms rounding (half-up rounded to ms, clamped to 999ms within the second).
  const ms =
    fraction === '' ? 0 : Math.min(999, Math.round(Number(`0.${fraction}`) * 1000));
  const candidate = new Date(0);
  candidate.setUTCFullYear(year, month - 1, day);
  candidate.setUTCHours(hour, minute, second, ms);
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    fail();
  }

  const offsetMinutes =
    tzToken === 'Z' ? 0 : (tzSign === '+' ? 1 : -1) * (tzHour * 60 + tzMinute);
  const epochMs = candidate.getTime() - offsetMinutes * 60_000;
  if (!Number.isFinite(epochMs)) fail();
  return { epochMs, normalizedIso: formatUtcIso(epochMs) };
}

function nonNegativeTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseUsageEventTokens(dataJson: string | null): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
} {
  if (dataJson === null) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    };
  }
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (!isPlainRecord(parsed)) {
      return {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      };
    }
    const nested =
      isPlainRecord(parsed.usage) && isPlainRecord(parsed.usage.tokens)
        ? parsed.usage.tokens
        : undefined;
    const nestedCache = nested !== undefined && isPlainRecord(nested.cache) ? nested.cache : undefined;
    const legacyCache = isPlainRecord(parsed.cache) ? parsed.cache : undefined;
    return {
      inputTokens: nonNegativeTokenCount(nested?.input ?? parsed.input ?? parsed.inputTokens),
      outputTokens: nonNegativeTokenCount(nested?.output ?? parsed.output ?? parsed.outputTokens),
      reasoningTokens: nonNegativeTokenCount(
        nested?.reasoning ?? parsed.reasoning ?? parsed.reasoningTokens
      ),
      cacheReadTokens: nonNegativeTokenCount(
        nested?.cacheRead ??
          nestedCache?.read ??
          parsed.cacheRead ??
          parsed.cacheReadTokens ??
          legacyCache?.read
      ),
      cacheWriteTokens: nonNegativeTokenCount(
        nested?.cacheWrite ??
          nestedCache?.write ??
          parsed.cacheWrite ??
          parsed.cacheWriteTokens ??
          legacyCache?.write
      )
    };
  } catch {
    return {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    };
  }
}

function parseModelSelectionJson(raw: string | null): ModelSelection | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return undefined;
    const providerId = typeof parsed.providerId === 'string' ? parsed.providerId.trim() : '';
    const modelId = typeof parsed.modelId === 'string' ? parsed.modelId.trim() : '';
    if (providerId === '' || modelId === '') return undefined;
    const variant =
      typeof parsed.variant === 'string' && parsed.variant.trim() !== ''
        ? parsed.variant.trim()
        : undefined;
    return {
      providerId,
      modelId,
      ...(variant === undefined ? {} : { variant })
    };
  } catch {
    return undefined;
  }
}

class MoveTransitionConflict extends Error {
  constructor() {
    super('move transition conflict');
    this.name = 'MoveTransitionConflict';
  }
}
