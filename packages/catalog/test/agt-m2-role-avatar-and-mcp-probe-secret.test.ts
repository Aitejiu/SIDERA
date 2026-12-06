import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

const AVATAR = '🧭';
const tempDirs: string[] = [];
const dbs: Database.Database[] = [];

class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }
  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }
  async read(ref: CredentialRef): Promise<string> {
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new Error('missing secret');
    return value;
  }
  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.values.delete(ref.credentialId);
  }
}

function createDb(migrations = catalogMigrations): Database.Database {
  const db = new Database(':memory:');
  dbs.push(db);
  for (const migration of migrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function makeService(
  db: Database.Database,
  store: SecretStore,
  resourceRoot?: string
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: db as unknown as CatalogDatabase,
    secretStore: store,
    authorizer: new LocalOwnerSecretAuthorizer(),
    resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
    ...(resourceRoot === undefined ? {} : { resourceRoot }),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

function temporaryDirectory(prefix = 'workbench-agt-m2-catalog-'): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('AGT-M2 Role.avatar', () => {
  it('persists, preserves across partial updates and clears with null', async () => {
    const service = makeService(createDb(), new MemorySecretStore());
    const created = await service.createRole({ name: 'Scout', avatar: AVATAR });
    expect(created.avatar).toBe(AVATAR);
    expect(created.revision).toBe(1);

    const renamed = await service.updateRole(created.roleId, created.revision, {
      name: 'Scout Renamed'
    });
    expect(renamed.avatar).toBe(AVATAR);
    expect(renamed.revision).toBe(2);

    const historical = await service.getRole({ roleId: created.roleId, revision: 1 });
    expect(historical.avatar).toBe(AVATAR);
    const cleared = await service.updateRole(created.roleId, renamed.revision, {
      avatar: null
    });
    expect(cleared.avatar).toBeUndefined();
    expect(cleared.revision).toBe(3);
  });

  it('rejects unsafe or malformed avatar identifiers', async () => {
    const service = makeService(createDb(), new MemorySecretStore());
    for (const avatar of [
      '',
      '   ',
      'x'.repeat(65),
      '\u0007bell',
      '<script>',
      'javascript:alert(1)',
      'https://example.test/icon.svg',
      'a"b',
      "a'b",
      'a`b',
      'a\\b'
    ]) {
      await expect(
        service.createRole({ name: `Role ${avatar.length}`, avatar })
      ).rejects.toMatchObject({ code: 'invalid_request', reasonCode: 'invalid_input' });
    }
  });

  it('upgrades an existing 0005 role table to 0006 and keeps old rows readable', async () => {
    const preAvatarMigrations = catalogMigrations.filter(
      (migration) => migration.id !== '0006-role-avatar'
    );
    const db = createDb(preAvatarMigrations);
    const roleId = '00000000-0000-4000-8000-0000000000aa';
    db.prepare(
      `INSERT INTO catalog_roles (role_id, current_revision, archived, created_at, updated_at)
       VALUES (?, 1, 0, ?, ?)`
    ).run(roleId, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    db.prepare(
      `INSERT INTO catalog_role_revisions
       (role_id, revision, name, description, instructions, resources_json, created_at)
       VALUES (?, 1, 'Old role', '', '', '[]', ?)`
    ).run(roleId, '2026-12-06T00:00:00.000Z');
    db.exec('ALTER TABLE catalog_role_revisions ADD COLUMN avatar TEXT;');
    const upgraded = makeService(db, new MemorySecretStore());
    const read = await upgraded.getRole({ roleId });
    expect(read.name).toBe('Old role');
    expect(read.avatar).toBeUndefined();
    const updated = await upgraded.updateRole(read.roleId, read.revision, { avatar: AVATAR });
    expect(updated.avatar).toBe(AVATAR);
  });
});

describe('AGT-M2 controlled mcp-probe secret reads', () => {
  it('reads a saved disabled unbound MCP credential but rejects one not in its definition', async () => {
    const service = makeService(
      createDb(),
      new MemorySecretStore(),
      path.join(temporaryDirectory(), 'resources')
    );
    const boundCredential = await service.createCredential({
      alias: 'bound',
      usage: 'mcp',
      source: 'macos_keychain',
      secret: 'bound-secret'
    });
    const otherCredential = await service.createCredential({
      alias: 'other',
      usage: 'mcp',
      source: 'macos_keychain',
      secret: 'other-secret'
    });
    const resource = await service.createResource({
      kind: 'mcp',
      name: 'saved probe mcp'
    });
    const saved = await service.saveResourcePackage(
      resource.resourceId,
      resource.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: false,
        command: ['/bin/echo'],
        environment: {
          TOKEN: { kind: 'secret', credentialId: boundCredential.credentialId }
        }
      }
    );
    const resourceRef = { resourceId: saved.resourceId, revision: saved.revision };
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'mcp-probe', resourceRef },
        { credentialId: boundCredential.credentialId }
      )
    ).resolves.toBe('bound-secret');
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'mcp-probe', resourceRef },
        { credentialId: otherCredential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'forbidden', reasonCode: 'mcp_secret_not_bound' });
  });

  it('allows active MCP credentials for unsaved drafts and enforces usage', async () => {
    const service = makeService(createDb(), new MemorySecretStore());
    const mcpCredential = await service.createCredential({
      alias: 'draft mcp',
      usage: 'mcp',
      source: 'macos_keychain',
      secret: 'draft-secret'
    });
    const modelCredential = await service.createCredential({
      alias: 'draft model',
      usage: 'model-provider',
      source: 'macos_keychain',
      secret: 'model-secret'
    });
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'mcp-probe' },
        { credentialId: mcpCredential.credentialId }
      )
    ).resolves.toBe('draft-secret');
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'mcp-probe' },
        { credentialId: modelCredential.credentialId }
      )
    ).rejects.toMatchObject({ reasonCode: 'credential_usage_mismatch' });
  });
});
