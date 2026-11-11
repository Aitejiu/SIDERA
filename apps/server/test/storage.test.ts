import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DatabaseMigrationError,
  DatabaseVersionError,
  STORAGE_SCHEMA_VERSION,
  openDatabase,
  type ModuleMigrationSet
} from '../src/storage/database.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-storage-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('database bootstrap', () => {
  it('enables WAL, foreign keys and the supported schema version', () => {
    const dataDir = temporaryDirectory();
    const handle = openDatabase({ dataDir, migrations: [] });

    expect(handle.schemaVersion).toBe(STORAGE_SCHEMA_VERSION);
    expect(handle.db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(handle.db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(
      handle.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get()
    ).toBeTruthy();

    handle.close();
    handle.close();
  });

  it('refuses a database from a newer build without modifying it', () => {
    const dataDir = temporaryDirectory();
    const first = openDatabase({ dataDir, migrations: [] });
    const filePath = first.filePath;
    first.db.pragma('user_version = 99');
    first.close();

    expect(() => openDatabase({ dataDir, migrations: [] })).toThrow(DatabaseVersionError);

    const raw = new Database(filePath, { readonly: true });
    expect(raw.pragma('user_version', { simple: true })).toBe(99);
    raw.close();
  });
});

describe('module migrations', () => {
  it('applies each migration once across restarts', () => {
    const dataDir = temporaryDirectory();
    const migrations: ModuleMigrationSet[] = [
      {
        module: 'test-module',
        migrations: [
          {
            id: '0001-create-probe',
            statements: ['CREATE TABLE probe (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;']
          }
        ]
      }
    ];

    const first = openDatabase({ dataDir, migrations });
    expect(
      first.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'probe'").get()
    ).toBeTruthy();
    first.close();

    const second = openDatabase({ dataDir, migrations });
    expect(
      second.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE module = ?').get('test-module')
    ).toEqual({ count: 1 });
    second.close();
  });

  it('rolls back a failing migration and keeps the previous state', () => {
    const dataDir = temporaryDirectory();
    const failing: ModuleMigrationSet[] = [
      {
        module: 'test-module',
        migrations: [
          {
            id: '0002-broken',
            statements: [
              'CREATE TABLE should_not_survive (id TEXT PRIMARY KEY) STRICT;',
              'THIS IS NOT VALID SQL;'
            ]
          }
        ]
      }
    ];

    expect(() => openDatabase({ dataDir, migrations: failing })).toThrow(DatabaseMigrationError);

    const reopened = openDatabase({ dataDir, migrations: [] });
    expect(
      reopened.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_not_survive'")
        .get()
    ).toBeUndefined();
    expect(
      reopened.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()
    ).toEqual({ count: 0 });
    reopened.close();
  });

  it('rejects duplicate module registrations before opening the file', () => {
    const dataDir = temporaryDirectory();
    expect(() =>
      openDatabase({
        dataDir,
        migrations: [
          { module: 'duplicate', migrations: [] },
          { module: 'duplicate', migrations: [] }
        ]
      })
    ).toThrow(/Duplicate migration set/);
  });
});
