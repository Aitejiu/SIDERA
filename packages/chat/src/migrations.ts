import type { ModuleMigration } from './contracts.js';

export const CHAT_SCHEMA_VERSION = 1;

export const chatMigrations: readonly ModuleMigration[] = [
  {
    id: '0001-chat-queue-records',
    statements: [
      `CREATE TABLE chat_chats (
        chat_id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        title TEXT NOT NULL,
        directory TEXT,
        status TEXT NOT NULL,
        queue_paused INTEGER NOT NULL DEFAULT 0,
        settings_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        current_input_id TEXT,
        current_execution_id TEXT,
        current_execution_state TEXT,
        native_session_ref_json TEXT,
        runtime_cursor INTEGER NOT NULL DEFAULT 0,
        dispatch_after TEXT,
        stop_operation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE chat_inputs (
        input_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        queue_order INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        operation_id TEXT,
        execution_id TEXT,
        attempt_of_input_id TEXT,
        request_hash TEXT NOT NULL,
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (chat_id) REFERENCES chat_chats(chat_id),
        UNIQUE (chat_id, queue_order)
      );`,
      `CREATE INDEX chat_inputs_pending_idx ON chat_inputs(chat_id, status, queue_order);`,
      `CREATE TABLE chat_records (
        chat_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL,
        execution_id TEXT,
        runtime_sequence INTEGER,
        created_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, sequence),
        FOREIGN KEY (chat_id) REFERENCES chat_chats(chat_id)
      );`,
      `CREATE UNIQUE INDEX chat_records_runtime_unique
       ON chat_records(chat_id, execution_id, runtime_sequence)
       WHERE execution_id IS NOT NULL AND runtime_sequence IS NOT NULL;`,
      `CREATE TABLE chat_controls (
        operation_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (chat_id) REFERENCES chat_chats(chat_id)
      );`,
      `CREATE INDEX chat_controls_chat_idx ON chat_controls(chat_id, kind);`
    ]
  },
  {
    id: '0002-chat-busy-backoff',
    statements: [`ALTER TABLE chat_chats ADD COLUMN busy_attempts INTEGER NOT NULL DEFAULT 0;`]
  },
  {
    id: '0003-chat-recovery-stop-intent',
    statements: [
      `ALTER TABLE chat_chats ADD COLUMN resume_current_execution INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE chat_inputs ADD COLUMN recovery_attempted INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE chat_controls ADD COLUMN target_input_id TEXT;`,
      `ALTER TABLE chat_controls ADD COLUMN target_execution_id TEXT;`,
      `ALTER TABLE chat_controls ADD COLUMN interrupt_sent INTEGER NOT NULL DEFAULT 0;`
    ]
  },
  {
    id: '0004-chat-project-refs',
    statements: [
      `CREATE TABLE chat_input_project_refs (
        input_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        line_start INTEGER,
        line_end INTEGER,
        root_directory TEXT NOT NULL,
        snapshot_text TEXT NOT NULL,
        snapshot_bytes INTEGER NOT NULL,
        snapshot_sha256 TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (input_id, ordinal),
        FOREIGN KEY (input_id) REFERENCES chat_inputs(input_id)
      );`
    ]
  },
  {
    id: '0005-chat-attachments',
    statements: [
      `CREATE TABLE chat_attachments (
        attachment_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        client_upload_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (chat_id, client_upload_id)
      );`,
      `CREATE INDEX chat_attachments_chat_idx ON chat_attachments(chat_id);`,
      `CREATE TABLE chat_input_attachments (
        input_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        attachment_id TEXT NOT NULL,
        snapshot_text TEXT NOT NULL,
        PRIMARY KEY (input_id, ordinal),
        UNIQUE (input_id, attachment_id),
        FOREIGN KEY (input_id) REFERENCES chat_inputs(input_id),
        FOREIGN KEY (attachment_id) REFERENCES chat_attachments(attachment_id)
      );`
    ]
  },
  {
    id: '0006-chat-directory-commands',
    statements: [
      `CREATE TABLE chat_directory_commands (
        input_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        requested_path TEXT NOT NULL,
        from_directory TEXT NOT NULL,
        target_directory TEXT NOT NULL,
        operation_id TEXT,
        runtime_id TEXT,
        native_session_id TEXT,
        status TEXT NOT NULL,
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (input_id) REFERENCES chat_inputs(input_id),
        FOREIGN KEY (chat_id) REFERENCES chat_chats(chat_id)
      );`,
      `CREATE INDEX chat_directory_commands_chat_idx
       ON chat_directory_commands(chat_id, status);`
    ]
  },
  {
    id: '0007-chat-priority-send',
    statements: [`ALTER TABLE chat_inputs ADD COLUMN priority_operation_id TEXT;`]
  },
  {
    id: '0008-chat-input-role-attribution',
    statements: [
      `ALTER TABLE chat_inputs ADD COLUMN responsible_role_id TEXT;`,
      `ALTER TABLE chat_inputs ADD COLUMN responsible_role_revision INTEGER;`,
      `ALTER TABLE chat_inputs ADD COLUMN responsible_runtime_id TEXT;`
    ]
  },
  {
    id: '0009-chat-runtime-handoff-ledger',
    statements: [`ALTER TABLE chat_chats ADD COLUMN pending_handoff_json TEXT;`]
  },
  {
    id: '0010-chat-triage-and-lineage',
    statements: [
      `ALTER TABLE chat_chats ADD COLUMN parent_chat_id TEXT NULL;`,
      `ALTER TABLE chat_chats ADD COLUMN pinned_at TEXT NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_chat_chats_parent ON chat_chats (parent_chat_id);`
    ]
  },
  {
    id: '0011-chat-todo-summary',
    statements: [`ALTER TABLE chat_chats ADD COLUMN todo_summary_json TEXT NULL;`]
  },
  {
    id: '0012-chat-topics-and-title-source',
    statements: [
      `ALTER TABLE chat_chats ADD COLUMN topic TEXT NULL;`,
      `ALTER TABLE chat_chats ADD COLUMN subtopic TEXT NULL;`,
      `ALTER TABLE chat_chats ADD COLUMN title_source TEXT NOT NULL DEFAULT 'default';`
    ]
  }
];
