export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const RUNTIME_SCHEMA_VERSION = 11;

export const runtimeMigrations: readonly ModuleMigration[] = [
  {
    id: '0001-runtime-native-state',
    statements: [
      `CREATE TABLE runtime_installations (
        runtime_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        executable_path TEXT NOT NULL,
        version TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        registered_at TEXT NOT NULL
      );`,
      `CREATE TABLE runtime_processes (
        process_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        pid INTEGER NOT NULL,
        port INTEGER NOT NULL,
        config_dir TEXT NOT NULL,
        data_dir TEXT NOT NULL,
        state_dir TEXT NOT NULL,
        cache_dir TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );`,
      `CREATE TABLE runtime_preparations (
        preparation_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        process_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        model_json TEXT NOT NULL,
        workspace_directory TEXT NOT NULL,
        config_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE TABLE runtime_sessions (
        native_session_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        preparation_id TEXT NOT NULL,
        directory TEXT NOT NULL,
        model_json TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE runtime_operations (
        operation_id TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    ]
  },
  {
    id: '0002-runtime-session-moves',
    statements: [
      `CREATE TABLE runtime_session_moves (
        native_session_id TEXT PRIMARY KEY,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        from_directory TEXT NOT NULL,
        target_directory TEXT NOT NULL,
        state TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`
    ]
  },
  {
    id: '0003-runtime-move-reservation-id',
    statements: [
      `ALTER TABLE runtime_session_moves ADD COLUMN reservation_id TEXT;`,
      `UPDATE runtime_session_moves
       SET reservation_id = lower(hex(randomblob(16)))
       WHERE reservation_id IS NULL;`
    ]
  },
  {
    id: '0004-runtime-executions-events-approvals',
    statements: [
      `CREATE TABLE runtime_executions (
        execution_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        native_session_id TEXT,
        preparation_id TEXT,
        state TEXT NOT NULL,
        requested_model_json TEXT NOT NULL,
        reported_model_json TEXT,
        native_input_id TEXT,
        baseline_message_id TEXT,
        baseline_durable_seq INTEGER,
        last_event_sequence INTEGER NOT NULL DEFAULT 0,
        interrupt_operation_id TEXT,
        interrupt_status TEXT,
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX runtime_executions_active_session
       ON runtime_executions(native_session_id)
       WHERE native_session_id IS NOT NULL
         AND state IN ('preparing','running','waiting');`,
      `CREATE INDEX runtime_executions_active_runtime
       ON runtime_executions(runtime_id, state);`,
      `CREATE TABLE runtime_execution_events (
        execution_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        native_event_id TEXT,
        durable_aggregate_id TEXT,
        durable_seq INTEGER,
        PRIMARY KEY (execution_id, sequence)
      );`,
      `CREATE UNIQUE INDEX runtime_execution_events_native_id
       ON runtime_execution_events(execution_id, native_event_id)
       WHERE native_event_id IS NOT NULL;`,
      `CREATE UNIQUE INDEX runtime_execution_events_durable
       ON runtime_execution_events(execution_id, durable_aggregate_id, durable_seq)
       WHERE durable_aggregate_id IS NOT NULL AND durable_seq IS NOT NULL;`,
      `CREATE TABLE runtime_execution_approvals (
        execution_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        message TEXT,
        status TEXT NOT NULL,
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (execution_id, request_id)
      );`
    ]
  },
  {
    id: '0005-runtime-execution-claims-baseline',
    statements: [
      `ALTER TABLE runtime_executions ADD COLUMN claim_active INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE runtime_executions ADD COLUMN baseline_durable_aggregate_id TEXT;`,
      `UPDATE runtime_executions
       SET claim_active = 0
       WHERE state IN ('succeeded','failed','interrupted') OR reason_code = 'runtime_closed';`,
      `DROP INDEX runtime_executions_active_session;`,
      `CREATE UNIQUE INDEX runtime_executions_active_session
       ON runtime_executions(native_session_id)
       WHERE native_session_id IS NOT NULL AND claim_active = 1;`,
      `CREATE TABLE runtime_session_claims (
        native_session_id TEXT PRIMARY KEY,
        claim_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`
    ]
  },
  {
    id: '0006-runtime-session-permission-operations',
    statements: [
      `CREATE TABLE runtime_permission_operations (
        operation_id TEXT PRIMARY KEY,
        native_session_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        expected_revision TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX runtime_permission_operations_session
       ON runtime_permission_operations(native_session_id, created_at);`
    ]
  },
  {
    id: '0007-runtime-permission-phase-execution-recovery',
    statements: [
      `ALTER TABLE runtime_permission_operations ADD COLUMN phase TEXT;`,
      `ALTER TABLE runtime_permission_operations ADD COLUMN sender_process_id TEXT;`,
      `ALTER TABLE runtime_permission_operations ADD COLUMN target_rules_json TEXT;`,
      `UPDATE runtime_permission_operations
       SET phase = CASE
         WHEN status IN ('applied','rejected','busy') THEN 'done'
         WHEN status = 'unknown'
              AND receipt_json LIKE '%permission_readback_mismatch%' THEN 'acknowledged'
         WHEN status = 'unknown' THEN 'dispatching'
         ELSE 'preparing'
       END;`,
      `CREATE TABLE runtime_execution_recoveries (
        recovery_operation_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL UNIQUE,
        runtime_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        native_input_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        intent TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        baseline_aggregate_id TEXT,
        baseline_durable_seq INTEGER,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX runtime_execution_recoveries_session
       ON runtime_execution_recoveries(native_session_id, created_at);`,
      `UPDATE runtime_executions
       SET claim_active = 1
       WHERE state = 'unknown' AND reason_code = 'runtime_closed'
         AND native_session_id IS NOT NULL AND native_input_id IS NOT NULL
         AND claim_active = 0
         AND (
           SELECT COUNT(*) FROM runtime_executions AS unresolved
           WHERE unresolved.native_session_id = runtime_executions.native_session_id
             AND unresolved.state = 'unknown'
             AND unresolved.reason_code = 'runtime_closed'
         ) = 1;`,
      `INSERT INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at)
       SELECT runtime_executions.native_session_id,
              runtime_executions.execution_id,
              'recovery',
              runtime_executions.updated_at
       FROM runtime_executions
       WHERE runtime_executions.claim_active = 1
         AND runtime_executions.state = 'unknown'
         AND runtime_executions.reason_code = 'runtime_closed'
         AND runtime_executions.native_session_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM runtime_session_claims AS existing
           WHERE existing.native_session_id = runtime_executions.native_session_id
         );`
    ]
  },
  {
    id: '0008-runtime-current-turn-started-boundary',
    statements: [
      `ALTER TABLE runtime_executions ADD COLUMN started_durable_aggregate_id TEXT;`,
      `ALTER TABLE runtime_executions ADD COLUMN started_durable_seq INTEGER;`
    ]
  },
  {
    id: '0009-runtime-preparation-resources',
    statements: [
      `ALTER TABLE runtime_preparations ADD COLUMN resource_snapshot_json TEXT;`
    ]
  },
  {
    id: '0010-runtime-auth-source',
    statements: [
      `ALTER TABLE runtime_preparations ADD COLUMN auth_source TEXT;`,
      `ALTER TABLE runtime_sessions ADD COLUMN auth_source TEXT;`
    ]
  },
  {
    id: '0011-runtime-move-attribution',
    statements: [
      `ALTER TABLE runtime_session_moves ADD COLUMN attempt_id TEXT;`,
      `ALTER TABLE runtime_sessions ADD COLUMN last_move_receipt_json TEXT;`
    ]
  }
];
