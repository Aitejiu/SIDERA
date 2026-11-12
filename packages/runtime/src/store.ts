import type { ModelSelection, RuntimeInstallation } from './contracts.js';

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
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly processId: string;
  readonly agentId: string;
  readonly model: ModelSelection;
  readonly workspaceDirectory: string;
  readonly configPath: string;
  readonly createdAt: string;
}

export interface RuntimeSessionRow {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly preparationId: string;
  readonly directory: string;
  readonly model: ModelSelection;
  readonly agentId: string;
  readonly title: string;
  readonly state: string;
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

function string(value: unknown): string {
  return String(value);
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
         (preparation_id, runtime_id, scope_id, snapshot_hash, process_id, agent_id,
          model_json, workspace_directory, config_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        preparation.preparationId,
        preparation.runtimeId,
        preparation.scopeId,
        preparation.snapshotHash,
        preparation.processId,
        preparation.agentId,
        JSON.stringify(preparation.model),
        preparation.workspaceDirectory,
        preparation.configPath,
        preparation.createdAt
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
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      snapshotHash: string(value.snapshot_hash),
      processId: string(value.process_id),
      agentId: string(value.agent_id),
      model: JSON.parse(string(value.model_json)) as ModelSelection,
      workspaceDirectory: string(value.workspace_directory),
      configPath: string(value.config_path),
      createdAt: string(value.created_at)
    };
  }

  addSession(session: RuntimeSessionRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_sessions
         (native_session_id, runtime_id, scope_id, snapshot_hash, preparation_id, directory,
          model_json, agent_id, title, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        session.nativeSessionId,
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
      runtimeId: string(value.runtime_id),
      scopeId: string(value.scope_id),
      snapshotHash: string(value.snapshot_hash),
      preparationId: string(value.preparation_id),
      directory: string(value.directory),
      model: JSON.parse(string(value.model_json)) as ModelSelection,
      agentId: string(value.agent_id),
      title: string(value.title),
      state: string(value.state),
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

  /**
   * Atomically reserve a Session move. An existing `pending` reservation is
   * never overwritten; a recorded `rejected` row may become pending again.
   * Returns false when another accepted move already owns the Session.
   */
  tryReserveMove(move: RuntimePendingMoveRow): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO runtime_session_moves
         (native_session_id, runtime_id, scope_id, from_directory, target_directory,
          reservation_id, state, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(native_session_id) DO UPDATE SET
           runtime_id = excluded.runtime_id,
           scope_id = excluded.scope_id,
           from_directory = excluded.from_directory,
           target_directory = excluded.target_directory,
           reservation_id = excluded.reservation_id,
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
        move.requestedAt,
        move.updatedAt
      );
    return result.changes > 0;
  }

  setPendingMove(move: RuntimePendingMoveRow): void {
    this.#db
      .prepare(
        `INSERT INTO runtime_session_moves
         (native_session_id, runtime_id, scope_id, from_directory, target_directory,
          reservation_id, state, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(native_session_id) DO UPDATE SET
           runtime_id = excluded.runtime_id,
           scope_id = excluded.scope_id,
           from_directory = excluded.from_directory,
           target_directory = excluded.target_directory,
           reservation_id = excluded.reservation_id,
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
      state: value.state === 'rejected' ? 'rejected' : 'pending',
      requestedAt: string(value.requested_at),
      updatedAt: string(value.updated_at)
    };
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
    const result = this.#db
      .prepare(
        `DELETE FROM runtime_session_moves
         WHERE native_session_id = ? AND reservation_id = ? AND state = 'pending'`
      )
      .run(nativeSessionId, reservationId);
    return result.changes === 1;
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
    targetDirectory: string
  ): boolean {
    const now = new Date().toISOString();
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

        if (expectedDirectory !== moveTarget) {
          const updated = this.#db
            .prepare(
              `UPDATE runtime_sessions
               SET directory = ?, updated_at = ?
               WHERE native_session_id = ? AND directory = ?`
            )
            .run(targetDirectory, now, nativeSessionId, expectedDirectory);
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
        return true;
      })();
    } catch (error) {
      if (error instanceof MoveTransitionConflict) return false;
      throw error;
    }
  }
}

class MoveTransitionConflict extends Error {
  constructor() {
    super('move transition conflict');
    this.name = 'MoveTransitionConflict';
  }
}
