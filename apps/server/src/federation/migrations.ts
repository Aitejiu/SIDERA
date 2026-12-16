import type { ModuleMigration } from '../storage/database.js';

export const SERVER_FEDERATION_MIGRATIONS: readonly ModuleMigration[] = [
  {
    id: '0006-federation-hub-v1',
    statements: [
      `CREATE TABLE IF NOT EXISTS server_federation_enrollments (
        enrollment_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label_hint TEXT,
        expires_at TEXT NOT NULL,
        consumed_machine_id TEXT,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_federation_enrollments_active
        ON server_federation_enrollments (consumed_at, expires_at);`,
      `CREATE TABLE IF NOT EXISTS server_federation_machines (
        machine_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        hostname TEXT NOT NULL,
        platform TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        endpoints_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_federation_machines_active
        ON server_federation_machines (revoked_at, last_seen_at);`,
      `CREATE TABLE IF NOT EXISTS server_federation_snapshots (
        machine_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS server_federation_outbox (
        item_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_federation_outbox_pending
        ON server_federation_outbox (machine_id, status, created_at);`,
      `CREATE TABLE IF NOT EXISTS server_federation_traffic_monthly (
        month_key TEXT PRIMARY KEY,
        relay_api_bytes INTEGER NOT NULL DEFAULT 0,
        relay_transfer_bytes INTEGER NOT NULL DEFAULT 0,
        p2p_transfer_bytes INTEGER NOT NULL DEFAULT 0,
        soft_single_limit_bytes INTEGER NOT NULL DEFAULT 20971520,
        hard_monthly_limit_bytes INTEGER NOT NULL DEFAULT 19327352832,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS server_federation_transfers (
        transfer_id TEXT PRIMARY KEY,
        from_machine_id TEXT NOT NULL,
        from_machine_label TEXT NOT NULL,
        to_machine_id TEXT NOT NULL,
        to_machine_label TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        route_used TEXT NOT NULL,
        saved_path TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_federation_transfers_created
        ON server_federation_transfers (created_at DESC);`
    ]
  },
  {
    id: '0007-federation-panorama-v2',
    statements: [
      `CREATE TABLE IF NOT EXISTS server_federation_machine_aliases (
        machine_id TEXT PRIMARY KEY,
        custom_label TEXT,
        alias TEXT,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_federation_machine_aliases_updated
        ON server_federation_machine_aliases (updated_at);`
    ]
  }
];
