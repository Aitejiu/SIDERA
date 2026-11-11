import { mkdirSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

export const STORAGE_SCHEMA_VERSION = 1;
export const DATABASE_FILE_NAME = 'workbench.sqlite3';

export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export interface ModuleMigrationSet {
  readonly module: string;
  readonly migrations: readonly ModuleMigration[];
}

export class DatabaseVersionError extends Error {
  readonly foundVersion: number;
  readonly supportedVersion: number;

  constructor(foundVersion: number, supportedVersion: number) {
    super(
      `Database schema version ${foundVersion} is newer than this build supports (${supportedVersion}). ` +
        'Start a newer build or restore the matching database; the file was not modified.'
    );
    this.name = 'DatabaseVersionError';
    this.foundVersion = foundVersion;
    this.supportedVersion = supportedVersion;
  }
}

export class DatabaseMigrationError extends Error {
  readonly module: string;
  readonly migrationId: string;

  constructor(module: string, migrationId: string, cause: unknown) {
    super(
      `Migration '${module}/${migrationId}' failed and was rolled back: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause }
    );
    this.name = 'DatabaseMigrationError';
    this.module = module;
    this.migrationId = migrationId;
  }
}

export interface DatabaseHandle {
  readonly filePath: string;
  readonly db: Database.Database;
  readonly schemaVersion: number;
  close(): void;
}

export interface OpenDatabaseOptions {
  readonly dataDir: string;
  readonly migrations: readonly ModuleMigrationSet[];
}

const LEDGER_TABLE = 'schema_migrations';

function readUserVersion(db: Database.Database): number {
  const value = db.pragma('user_version', { simple: true });
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Unexpected SQLite user_version value: ${String(value)}`);
  }
  return value;
}

function bootstrap(db: Database.Database): void {
  const version = readUserVersion(db);
  if (version > STORAGE_SCHEMA_VERSION) {
    throw new DatabaseVersionError(version, STORAGE_SCHEMA_VERSION);
  }

  const bootstrapMigrations = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
        module TEXT NOT NULL,
        id TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        PRIMARY KEY (module, id)
      );
    `);
    if (readUserVersion(db) < STORAGE_SCHEMA_VERSION) {
      db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION}`);
    }
  });
  bootstrapMigrations();
}

function validateMigrationSets(sets: readonly ModuleMigrationSet[]): void {
  const modules = new Set<string>();
  for (const set of sets) {
    if (set.module.trim() === '') throw new Error('A migration set must name its module.');
    if (modules.has(set.module)) throw new Error(`Duplicate migration set for '${set.module}'.`);
    modules.add(set.module);

    const ids = new Set<string>();
    for (const migration of set.migrations) {
      if (migration.id.trim() === '') {
        throw new Error(`Migration in '${set.module}' has an empty id.`);
      }
      if (ids.has(migration.id)) {
        throw new Error(`Duplicate migration '${set.module}/${migration.id}'.`);
      }
      ids.add(migration.id);
      for (const statement of migration.statements) {
        if (statement.trim() === '') {
          throw new Error(`Migration '${set.module}/${migration.id}' contains an empty statement.`);
        }
      }
    }
  }
}

function applyMigrations(db: Database.Database, sets: readonly ModuleMigrationSet[]): void {
  const applied = db.prepare(
    `SELECT 1 AS present FROM ${LEDGER_TABLE} WHERE module = ? AND id = ?`
  );
  const record = db.prepare(
    `INSERT INTO ${LEDGER_TABLE} (module, id, applied_at) VALUES (?, ?, ?)`
  );

  for (const set of sets) {
    for (const migration of set.migrations) {
      if (applied.get(set.module, migration.id)) continue;

      const run = db.transaction(() => {
        for (const statement of migration.statements) db.exec(statement);
        record.run(set.module, migration.id, new Date().toISOString());
      });

      try {
        run();
      } catch (error) {
        throw new DatabaseMigrationError(set.module, migration.id, error);
      }
    }
  }
}

/**
 * Open the product database, enable WAL/foreign keys and apply module-owned
 * migrations. Any failure closes the handle; an existing file keeps the state
 * it had before the failing transaction.
 */
export function openDatabase(options: OpenDatabaseOptions): DatabaseHandle {
  validateMigrationSets(options.migrations);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(options.dataDir, DATABASE_FILE_NAME);
  const db = new Database(filePath, { timeout: 5_000 });

  try {
    // Version preflight must happen before any pragma, WAL switch, metadata
    // write or migration: a database from a newer build is returned untouched.
    const foundVersion = readUserVersion(db);
    if (foundVersion > STORAGE_SCHEMA_VERSION) {
      throw new DatabaseVersionError(foundVersion, STORAGE_SCHEMA_VERSION);
    }

    db.pragma('busy_timeout = 5000');
    const journalMode = db.pragma('journal_mode = WAL', { simple: true });
    if (journalMode !== 'wal') {
      throw new Error(`SQLite did not enable WAL mode (reported '${String(journalMode)}').`);
    }
    db.pragma('foreign_keys = ON');
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    if (foreignKeys !== 1) {
      throw new Error('SQLite did not enable foreign key enforcement.');
    }

    bootstrap(db);
    applyMigrations(db, options.migrations);

    let closed = false;
    return {
      filePath,
      db,
      schemaVersion: readUserVersion(db),
      close(): void {
        if (closed) return;
        closed = true;
        db.close();
      }
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
