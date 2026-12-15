import type { ModuleMigration } from '../storage/database.js';

export const SERVER_REMOTE_ACCESS_MIGRATIONS: readonly ModuleMigration[] = [
  {
    id: '0005-remote-access-v1',
    statements: [
      `CREATE TABLE IF NOT EXISTS server_remote_settings (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        machine_id TEXT NOT NULL,
        machine_label TEXT NOT NULL,
        remote_enabled INTEGER NOT NULL DEFAULT 0,
        keep_awake_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS server_remote_pairings (
        pairing_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        code_hash TEXT NOT NULL,
        label TEXT,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_remote_pairings_active
        ON server_remote_pairings (consumed_at, expires_at);`,
      `CREATE INDEX IF NOT EXISTS idx_server_remote_pairings_code_hash
        ON server_remote_pairings (code_hash);`,
      `CREATE TABLE IF NOT EXISTS server_remote_devices (
        device_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        user_agent_summary TEXT NOT NULL,
        session_token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_remote_devices_active
        ON server_remote_devices (revoked_at, expires_at);`
    ]
  }
];
