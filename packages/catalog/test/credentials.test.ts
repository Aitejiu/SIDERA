import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  CATALOG_SCHEMA_VERSION,
  CatalogModuleError,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  failNextReplace = false;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    if (this.failNextReplace) {
      this.failNextReplace = false;
      throw new CatalogModuleError('credential_store_locked', 'locked');
    }
    this.values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new CatalogModuleError('credential_unresolved', 'missing');
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.values.delete(ref.credentialId);
  }
}

function createService(db: Database.Database, store = new MemorySecretStore()): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: db as unknown as CatalogDatabase,
    secretStore: store,
    authorizer: new LocalOwnerSecretAuthorizer(),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

describe('RUX-1 catalog credential providerId metadata', () => {
  it('migrates legacy pre-0004 credential rows to providerId: undefined and persists providerId across create, rotate, failed rotate, and revoke', async () => {
    expect(CATALOG_SCHEMA_VERSION).toBe(4);
    const db = new Database(':memory:');
    // Apply only 0001..0003 first to simulate a pre-RUX-1 database
    for (const migration of catalogMigrations.slice(0, 3)) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const legacyId = '11111111-1111-4111-8111-111111111111';
    db.prepare(
      `INSERT INTO catalog_credentials
       (credential_id, version, alias, usage, source, status, created_at, updated_at)
       VALUES (?, 1, 'Legacy OpenAI', 'model-provider', 'macos_keychain', 'active', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
    ).run(legacyId);
    db.prepare(
      `INSERT INTO catalog_credential_revisions
       (credential_id, version, alias, usage, source, status, created_at)
       VALUES (?, 1, 'Legacy OpenAI', 'model-provider', 'macos_keychain', 'active', '2026-12-01T00:00:00.000Z')`
    ).run(legacyId);

    // Apply migration 0004
    for (const migration of catalogMigrations.slice(3)) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const store = new MemorySecretStore();
    const catalog = createService(db, store);

    // Historical row has providerId undefined
    const legacy = await catalog.getCredential(legacyId);
    expect(legacy.providerId).toBeUndefined();
    expect('providerId' in legacy).toBe(false);

    // Create model-provider credential with trimmed valid providerId
    const created = await catalog.createCredential({
      alias: 'OpenAI Key',
      usage: 'model-provider',
      providerId: '  openai-compat.v2_beta  ',
      secret: 'sk-test-1'
    });
    expect(created.providerId).toBe('openai-compat.v2_beta');
    expect(created.status).toBe('active');

    // Rotate preserves providerId on head and revision rows
    const rotated = await catalog.setCredentialSecret(created.credentialId, created.version, 'sk-test-2');
    expect(rotated.providerId).toBe('openai-compat.v2_beta');
    expect(rotated.status).toBe('active');

    // Failed rotate preserves providerId
    store.failNextReplace = true;
    await expect(
      catalog.setCredentialSecret(rotated.credentialId, rotated.version, 'sk-test-3')
    ).rejects.toMatchObject({ code: 'credential_store_locked' });
    const failed = await catalog.getCredential(rotated.credentialId);
    expect(failed.status).toBe('failed');
    expect(failed.providerId).toBe('openai-compat.v2_beta');

    // Revoke preserves providerId
    const revoked = await catalog.revokeCredential(failed.credentialId, failed.version);
    expect(revoked.status).toBe('revoked');
    expect(revoked.providerId).toBe('openai-compat.v2_beta');

    // Verify revision ledger also recorded provider_id on every revision of created credential
    const revisionRows = db
      .prepare('SELECT version, provider_id FROM catalog_credential_revisions WHERE credential_id = ? ORDER BY version')
      .all(created.credentialId) as Array<{ version: number; provider_id: string | null }>;
    expect(revisionRows.length).toBeGreaterThanOrEqual(4);
    for (const row of revisionRows) {
      expect(row.provider_id).toBe('openai-compat.v2_beta');
    }

    // MCP credential without providerId succeeds
    const mcpCred = await catalog.createCredential({
      alias: 'MCP Token',
      usage: 'mcp',
      secret: 'mcp-secret'
    });
    expect(mcpCred.usage).toBe('mcp');
    expect(mcpCred.providerId).toBeUndefined();

    // RUX1-09: explicit providerId: null is treated identically to omitted on both usages
    const nullModelCred = await catalog.createCredential({
      alias: 'Null Provider Model Key',
      usage: 'model-provider',
      providerId: null,
      secret: 'sk-null-provider'
    });
    expect(nullModelCred.providerId).toBeUndefined();
    expect('providerId' in nullModelCred).toBe(false);

    const nullMcpCred = await catalog.createCredential({
      alias: 'Null Provider MCP Key',
      usage: 'mcp',
      providerId: null,
      secret: 'mcp-null-provider'
    });
    expect(nullMcpCred.providerId).toBeUndefined();
    expect('providerId' in nullMcpCred).toBe(false);

    db.close();
  });

  it('rejects invalid providerId formats and rejects providerId on mcp credentials', async () => {
    const db = new Database(':memory:');
    for (const migration of catalogMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const catalog = createService(db);

    for (const badProvider of [
      '',
      '   ',
      'OpenAI',
      '-openai',
      '.openai',
      'open ai',
      'openai/gpt',
      'a'.repeat(121),
      123 as unknown as string
    ]) {
      await expect(
        catalog.createCredential({
          alias: 'Bad Provider',
          usage: 'model-provider',
          providerId: badProvider,
          secret: 'sk-test'
        }),
        `expected invalid_provider_id for ${String(badProvider)}`
      ).rejects.toMatchObject({
        code: 'invalid_request',
        reasonCode: 'invalid_provider_id'
      });
    }

    // MCP credential cannot carry non-empty providerId
    await expect(
      catalog.createCredential({
        alias: 'Bad MCP Provider',
        usage: 'mcp',
        providerId: 'openai',
        secret: 'mcp-secret'
      })
    ).rejects.toMatchObject({
      code: 'invalid_request'
    });

    db.close();
  });
});
