import type { ModuleMigration } from './contracts.js';

export const CATALOG_SCHEMA_VERSION = 7;

export const catalogMigrations: readonly ModuleMigration[] = [
  {
    id: '0001-catalog-tables',
    statements: [
      `CREATE TABLE catalog_runtime_configs (
        runtime_config_id TEXT PRIMARY KEY,
        current_revision INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE catalog_runtime_config_revisions (
        runtime_config_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        runtime_id TEXT,
        model_json TEXT,
        thinking_json TEXT,
        credential_ids_json TEXT NOT NULL,
        native_defaults_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (runtime_config_id, revision),
        FOREIGN KEY (runtime_config_id) REFERENCES catalog_runtime_configs(runtime_config_id)
      );`,
      `CREATE TABLE catalog_roles (
        role_id TEXT PRIMARY KEY,
        current_revision INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE catalog_role_revisions (
        role_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        runtime_config_id TEXT,
        model_json TEXT,
        thinking_json TEXT,
        resources_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (role_id, revision),
        FOREIGN KEY (role_id) REFERENCES catalog_roles(role_id)
      );`,
      `CREATE TABLE catalog_resources (
        resource_id TEXT PRIMARY KEY,
        current_revision INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE catalog_resource_revisions (
        resource_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        configuration_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (resource_id, revision),
        FOREIGN KEY (resource_id) REFERENCES catalog_resources(resource_id)
      );`,
      `CREATE TABLE catalog_credentials (
        credential_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        alias TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        replaces_id TEXT,
        failure_code TEXT
      );`,
      `CREATE TABLE catalog_credential_revisions (
        credential_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        alias TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        replaces_id TEXT,
        failure_code TEXT,
        PRIMARY KEY (credential_id, version),
        FOREIGN KEY (credential_id) REFERENCES catalog_credentials(credential_id)
      );`
    ]
  },
  {
    id: '0002-resource-packages-and-credential-usage',
    statements: [
      `ALTER TABLE catalog_resources ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'shared';`,
      `ALTER TABLE catalog_resources ADD COLUMN owner_role_id TEXT;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN body_kind TEXT;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN body_json TEXT;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN body_digest TEXT;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN commit_id TEXT;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN total_bytes INTEGER;`,
      `ALTER TABLE catalog_resource_revisions ADD COLUMN file_count INTEGER;`,
      `ALTER TABLE catalog_credentials ADD COLUMN usage TEXT NOT NULL DEFAULT 'model-provider';`,
      `ALTER TABLE catalog_credential_revisions ADD COLUMN usage TEXT NOT NULL DEFAULT 'model-provider';`
    ]
  },
  {
    id: '0003-runtime-config-auth-source',
    statements: [
      `ALTER TABLE catalog_runtime_config_revisions ADD COLUMN auth_source TEXT;`
    ]
  },
  {
    id: '0004-credential-provider-id',
    statements: [
      `ALTER TABLE catalog_credentials ADD COLUMN provider_id TEXT;`,
      `ALTER TABLE catalog_credential_revisions ADD COLUMN provider_id TEXT;`
    ]
  },
  {
    id: '0005-role-permission-mode',
    statements: [`ALTER TABLE catalog_role_revisions ADD COLUMN permission_mode TEXT;`]
  },
  {
    id: '0006-role-avatar',
    statements: [`ALTER TABLE catalog_role_revisions ADD COLUMN avatar TEXT;`]
  },
  {
    id: '0007-role-studio-authority',
    statements: [
      `ALTER TABLE catalog_role_revisions ADD COLUMN studio_authority INTEGER NOT NULL DEFAULT 0;`
    ]
  }
];
