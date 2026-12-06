import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CATALOG_SCHEMA_VERSION,
  CatalogModuleError,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  catalogMigrations,
  createCatalogModule,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

const dbs: Database.Database[] = [];
const RUNTIME_ID = '00000000-0000-4000-8000-0000000000aa';

class NullSecretStore implements SecretStore {
  async putNew(_ref: CredentialRef, _secret: string): Promise<void> {}
  async replaceOwned(_ref: CredentialRef, _secret: string): Promise<void> {}
  async read(): Promise<string> {
    throw new CatalogModuleError('credential_unresolved', 'missing');
  }
  async deleteOwned(): Promise<void> {}
}

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
});

describe('DSX-1 catalog role permissionMode & 0005 migration', () => {
  it('migrates v4 databases to v6 cleanly and persists, updates, clears, and resolves role permissionMode', async () => {
    expect(CATALOG_SCHEMA_VERSION).toBe(6);
    const db = new Database(':memory:');
    dbs.push(db);
    // Apply 0001..0004 first
    for (const migration of catalogMigrations.slice(0, 4)) {
      for (const stmt of migration.statements) db.exec(stmt);
    }
    // Insert a legacy v4 role before running 0005
    const roleIdV4 = '11111111-1111-4111-8111-111111111111';
    const rcId = '22222222-2222-4222-8222-222222222222';
    const now = '2026-12-05T00:00:00.000Z';
    db.prepare(
      `INSERT INTO catalog_runtime_configs (runtime_config_id, current_revision, archived, created_at, updated_at)
       VALUES (?, 1, 0, ?, ?)`
    ).run(rcId, now, now);
    db.prepare(
      `INSERT INTO catalog_runtime_config_revisions
       (runtime_config_id, revision, name, description, runtime_id, model_json, thinking_json, auth_source, credential_ids_json, created_at)
       VALUES (?, 1, 'Codex RC', '', ?, ?, NULL, 'native_current', '[]', ?)`
    ).run(rcId, RUNTIME_ID, JSON.stringify({ providerId: 'openai', modelId: 'gpt-5.2' }), now);
    db.prepare(
      `INSERT INTO catalog_roles (role_id, current_revision, archived, created_at, updated_at)
       VALUES (?, 1, 0, ?, ?)`
    ).run(roleIdV4, now, now);
    db.prepare(
      `INSERT INTO catalog_role_revisions
       (role_id, revision, name, description, instructions, runtime_config_id, model_json, thinking_json, resources_json, created_at)
       VALUES (?, 1, 'Legacy Role', '', 'be helpful', ?, NULL, NULL, '[]', ?)`
    ).run(roleIdV4, rcId, now);

    // Apply 0005 and 0006 migrations
    for (const stmt of catalogMigrations[4]!.statements) db.exec(stmt);
    for (const stmt of catalogMigrations[5]!.statements) db.exec(stmt);

    let seq = 10;
    const mod = createCatalogModule({
      database: db as unknown as CatalogDatabase,
      secretStore: new NullSecretStore(),
      authorizer: new LocalOwnerSecretAuthorizer(),
      resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
      runtimeDescriptions: () => [
        {
          runtimeId: RUNTIME_ID,
          kind: 'codex',
          displayName: 'Codex',
          capabilities: {}
        }
      ],
      idFactory: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
    });

    const legacy = await mod.service.getRole({ roleId: roleIdV4 });
    expect(legacy.permissionMode).toBeUndefined();

    // Create role with default permissionMode
    const created = await mod.service.createRole({
      name: 'Studio Role',
      instructions: 'Stay safe',
      runtimeConfigId: rcId,
      permissionMode: 'auto'
    });
    expect(created.permissionMode).toBe('auto');

    // Resolve default from role
    const resolvedRole = await mod.service.resolveExecution({
      roleRef: { roleId: created.roleId, revision: created.revision }
    });
    expect(resolvedRole.settings.permissionMode).toBe('auto');
    expect(resolvedRole.fieldSources.permissionMode).toBe('role');

    // Chat override wins over role default
    const resolvedOverride = await mod.service.resolveExecution({
      roleRef: { roleId: created.roleId, revision: created.revision },
      overrides: { permissionMode: 'plan' }
    });
    expect(resolvedOverride.settings.permissionMode).toBe('plan');
    expect(resolvedOverride.fieldSources.permissionMode).toBe('chat-override');

    // Update permissionMode and then clear with null
    const updated = await mod.service.updateRole(created.roleId, created.revision, {
      permissionMode: 'accept-edits'
    });
    expect(updated.permissionMode).toBe('accept-edits');

    const cleared = await mod.service.updateRole(updated.roleId, updated.revision, {
      permissionMode: null
    });
    expect(cleared.permissionMode).toBeUndefined();

    const resolvedAfterClear = await mod.service.resolveExecution({
      roleRef: { roleId: cleared.roleId, revision: cleared.revision }
    });
    expect(resolvedAfterClear.settings.permissionMode).toBeUndefined();

    // Reject invalid permissionMode
    await expect(
      mod.service.createRole({
        name: 'Bad Role',
        permissionMode: 'dangerous-anything' as never
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
