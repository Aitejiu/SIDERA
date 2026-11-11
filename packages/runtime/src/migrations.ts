export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const RUNTIME_SCHEMA_VERSION = 3;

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
  }
];
