import type Database from 'better-sqlite3';

import type { ModuleMigration } from '../storage/database.js';

export const SERVER_TASK_SPACE_MIGRATIONS: readonly ModuleMigration[] = [
  {
    id: '0002-task-space',
    statements: [
      `CREATE TABLE IF NOT EXISTS task_spaces (
        project_key TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        manager_role_id TEXT,
        manager_chat_id TEXT,
        blackboard_markdown TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS task_items (
        task_id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL,
        needs_me_reason TEXT,
        goal_summary TEXT NOT NULL DEFAULT '',
        progress_summary TEXT NOT NULL DEFAULT '',
        owner_role_id TEXT,
        active_chat_id TEXT,
        active_dispatch_id TEXT,
        worktree_path TEXT,
        branch TEXT,
        sort_order REAL NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_task_items_project_status_sort
        ON task_items (project_key, status, sort_order);`,
      `CREATE TABLE IF NOT EXISTS task_handoffs (
        handoff_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        from_actor TEXT NOT NULL,
        to_role_id TEXT,
        from_chat_id TEXT,
        to_chat_id TEXT,
        worktree_path TEXT,
        branch TEXT,
        note TEXT NOT NULL DEFAULT '',
        share_id TEXT,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_task_handoffs_task_created
        ON task_handoffs (task_id, created_at);`,
      `CREATE TABLE IF NOT EXISTS task_shares (
        share_id TEXT PRIMARY KEY,
        project_key TEXT,
        task_id TEXT,
        target_kind TEXT NOT NULL,
        target_chat_id TEXT,
        source_chat_id TEXT NOT NULL,
        source_title TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        summary_markdown TEXT NOT NULL DEFAULT '',
        selected_turns_json TEXT NOT NULL DEFAULT '[]',
        snapshot_turn_count INTEGER NOT NULL DEFAULT 0,
        searchable INTEGER NOT NULL DEFAULT 0,
        revoked_at TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_task_shares_project_target
        ON task_shares (project_key, target_kind, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_task_shares_task
        ON task_shares (task_id, created_at DESC);`,
      `CREATE TABLE IF NOT EXISTS task_shared_turns (
        share_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        timestamp TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (share_id, turn_index)
      );`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS task_shared_turns_fts USING fts5(
        share_id UNINDEXED,
        turn_index UNINDEXED,
        user_text,
        assistant_text,
        tokenize='trigram'
      );`
    ]
  },
  {
    id: '0003-task-space-collaboration',
    statements: [
      `ALTER TABLE task_spaces ADD COLUMN conventions_json TEXT NOT NULL DEFAULT '{}';`,
      `ALTER TABLE task_spaces ADD COLUMN roster_json TEXT NOT NULL DEFAULT '{}';`,
      `ALTER TABLE task_items ADD COLUMN subtopic TEXT;`,
      `ALTER TABLE task_items ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';`,
      `ALTER TABLE task_items ADD COLUMN commit_sha TEXT;`,
      `ALTER TABLE task_items ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';`,
      `ALTER TABLE task_items ADD COLUMN verification_summary TEXT NOT NULL DEFAULT '';`
    ]
  }
];

const ADD_COLUMN_PATTERN = /^\s*ALTER\s+TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+ADD\s+COLUMN\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/i;

function tableHasColumn(db: Database.Database, tableName: string, columnName: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    readonly name: string;
  }>;
  return rows.some((row) => row.name === columnName);
}

export function applyTaskSpaceMigrations(db: Database.Database): void {
  db.transaction(() => {
    for (const migration of SERVER_TASK_SPACE_MIGRATIONS) {
      for (const statement of migration.statements) {
        const match = ADD_COLUMN_PATTERN.exec(statement);
        if (match !== null && tableHasColumn(db, match[1]!, match[2]!)) {
          continue;
        }
        db.exec(statement);
      }
    }
  })();
}
