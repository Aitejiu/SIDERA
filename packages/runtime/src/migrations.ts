/**
 * Storage migration contract exported by every module that owns tables.
 *
 * The server composition owns the SQLite connection and applies these in
 * registration order inside transactions. Statements must be idempotent only
 * in the sense that the ledger prevents re-application; they should not depend
 * on another module's tables.
 */
export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const runtimeMigrations: readonly ModuleMigration[] = [];
