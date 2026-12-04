import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  createCatalogModule,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000aa';
const temporaryDirectories: string[] = [];

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  putCount = 0;
  readCount = 0;
  replaceCount = 0;
  deleteCount = 0;
  failNextPut: Error | undefined;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    if (this.failNextPut) {
      const failure = this.failNextPut;
      this.failNextPut = undefined;
      throw failure;
    }
    if (this.values.has(ref.credentialId)) {
      throw new CatalogModuleError('credential_already_exists', 'already exists');
    }
    this.putCount += 1;
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.replaceCount += 1;
    this.values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    this.readCount += 1;
    const value = this.values.get(ref.credentialId);
    if (value === undefined) {
      throw new CatalogModuleError('credential_unresolved', 'missing');
    }
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.deleteCount += 1;
    this.values.delete(ref.credentialId);
  }
}

function createDatabase(file = ':memory:'): Database.Database {
  const fresh = file === ':memory:' || !existsSync(file);
  const db = new Database(file);
  if (fresh) {
    for (const migration of catalogMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
  }
  return db;
}

function databasePort(db: Database.Database): CatalogDatabase {
  return db as unknown as CatalogDatabase;
}

function makeService(
  db: Database.Database,
  secretStore: SecretStore = new FakeSecretStore(),
  options: { runtimeDescriptions?: () => never[]; clock?: () => string; resourceRoot?: string } = {}
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: databasePort(db),
    secretStore,
    authorizer: new LocalOwnerSecretAuthorizer(),
    resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
    ...(options.resourceRoot === undefined ? {} : { resourceRoot: options.resourceRoot }),
    runtimeDescriptions:
      options.runtimeDescriptions ??
      (() => [
        {
          runtimeId: RUNTIME_ID,
          kind: 'opencode',
          displayName: 'Fake OpenCode',
          capabilities: {}
        }
      ]),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`,
    ...(options.clock === undefined ? {} : { clock: options.clock })
  });
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-catalog-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('catalog persistence and revisions', () => {
  it('creates runtime configs, resources and roles, then keeps revisions immutable', async () => {
    const db = createDatabase();
    const service = makeService(db, new FakeSecretStore(), { resourceRoot: path.join(temporaryDirectory(), 'catalog-resources') });

    const config = await service.createRuntimeConfig({
      name: 'OpenCode Go',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    expect(config.runnable).toBe(true);
    expect(config.revision).toBe(1);

    const skill = await service.createResource({
      kind: 'skill',
      name: 'probe-skill'
    });
    const savedSkill = await service.saveResourcePackage(
      skill.resourceId,
      skill.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'workbench-skill-v1',
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: '---\nname: probe-skill\ndescription: Probe skill.\n---\n'
          }
        ]
      }
    );
    const mcp = await service.createResource({
      kind: 'mcp',
      name: 'probe-mcp'
    });
    const savedMcp = await service.saveResourcePackage(
      mcp.resourceId,
      mcp.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['/usr/bin/true']
      }
    );

    const role = await service.createRole({
      name: 'Developer',
      description: 'first',
      instructions: 'line one\nline two',
      runtimeConfigId: config.runtimeConfigId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'high' },
      thinking: { variant: 'high' },
      resources: [
        { resourceId: skill.resourceId, revision: savedSkill.revision },
        { resourceId: mcp.resourceId, revision: savedMcp.revision }
      ]
    });
    expect(role.revision).toBe(1);
    expect(role.runnable).toBe(true);
    expect(role.resources).toHaveLength(2);

    const updated = await service.updateRole(role.roleId, 1, { description: 'second' });
    expect(updated.revision).toBe(2);
    expect(updated.description).toBe('second');
    expect(updated.name).toBe('Developer');
    expect(updated.model?.variant).toBe('high');

    const oldRevision = await service.getRole({ roleId: role.roleId, revision: 1 });
    expect(oldRevision.description).toBe('first');
    expect(oldRevision.revision).toBe(1);

    await expect(service.updateRole(role.roleId, 1, { description: 'stale' })).rejects.toMatchObject({
      code: 'revision_conflict',
      details: { expectedRevision: 1, currentRevision: 2 }
    });

    const other = await service.createRole({
      name: 'Researcher',
      instructions: 'research',
      runtimeConfigId: config.runtimeConfigId
    });
    expect(other.roleId).not.toBe(role.roleId);
    expect((await service.listRoles()).map((item) => item.roleId)).toEqual(
      expect.arrayContaining([role.roleId, other.roleId])
    );

    db.close();
  });

  it('supports incomplete drafts with explicit missing fields and rejects dangling references', async () => {
    const db = createDatabase();
    const service = makeService(db);

    const draft = await service.createRole({});
    expect(draft.runnable).toBe(false);
    expect(draft.missing).toEqual(
      expect.arrayContaining(['name', 'runtime-config', 'model'])
    );
    expect(draft.missing).not.toContain('instructions');

    const draftConfig = await service.createRuntimeConfig({ name: 'Draft config' });
    expect(draftConfig.runnable).toBe(false);
    expect(draftConfig.missing).toEqual(expect.arrayContaining(['runtime', 'model']));
    expect((await service.listRuntimeConfigs()).map((item) => item.runtimeConfigId)).toContain(
      draftConfig.runtimeConfigId
    );

    const resolved = await service.resolveExecution({
      roleRef: { roleId: draft.roleId, revision: draft.revision }
    });
    expect(resolved.runnable).toBe(false);
    expect(resolved.missing).toEqual(expect.arrayContaining(['runtime-config']));

    await expect(
      service.createRole({
        name: 'Bad ref',
        runtimeConfigId: '00000000-0000-4000-8000-0000000000ff'
      })
    ).rejects.toMatchObject({ code: 'invalid_request', reasonCode: 'runtime_config_missing' });

    await expect(
      service.createRole({
        name: 'Bad resource',
        resources: [{ resourceId: '00000000-0000-4000-8000-0000000000ff', revision: 1 }]
      })
    ).rejects.toMatchObject({ code: 'invalid_request', reasonCode: 'resource_missing' });

    await expect(
      service.createRole({ name: 'Unknown', unexpected: true } as never)
    ).rejects.toMatchObject({ code: 'invalid_request' });

    db.close();
  });

  it('resolves control, chat override, role, runtime config and native-default sources', async () => {
    const db = createDatabase();
    const service = makeService(db);
    const runtimeModel = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };
    const config = await service.createRuntimeConfig({
      name: 'Runtime fallback',
      runtimeId: RUNTIME_ID,
      model: runtimeModel
    });
    const role = await service.createRole({
      name: 'Role',
      instructions: 'instructions',
      runtimeConfigId: config.runtimeConfigId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'high' },
      thinking: { variant: 'high' }
    });

    const withControl = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision },
      control: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'low' }
      },
      overrides: { thinking: { variant: 'low' } }
    });
    expect(withControl.settings.model?.variant).toBe('low');
    expect(withControl.settings.thinking?.variant).toBe('low');
    expect(withControl.fieldSources.model).toBe('control');
    expect(withControl.fieldSources.thinking).toBe('chat-override');
    expect(withControl.scopeId).toBe(role.roleId);
    expect(withControl.runtimeConfig?.revision).toBe(config.revision);

    const fallback = await service.createRole({
      name: 'Fallback',
      instructions: 'use config',
      runtimeConfigId: config.runtimeConfigId
    });
    const fromConfig = await service.resolveExecution({
      roleRef: { roleId: fallback.roleId, revision: fallback.revision }
    });
    expect(fromConfig.settings.model?.variant).toBe('max');
    expect(fromConfig.fieldSources.model).toBe('runtime-config');

    const nativeConfig = await service.createRuntimeConfig({
      name: 'Native default',
      runtimeId: RUNTIME_ID,
      nativeDefaults: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
      }
    });
    const nativeRole = await service.createRole({
      name: 'Native',
      instructions: 'use native',
      runtimeConfigId: nativeConfig.runtimeConfigId
    });
    const fromNative = await service.resolveExecution({
      roleRef: { roleId: nativeRole.roleId, revision: nativeRole.revision }
    });
    expect(fromNative.settings.model?.variant).toBe('max');
    expect(fromNative.fieldSources.model).toBe('native-default');

    const snapshot = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    await service.updateRole(role.roleId, role.revision, { model: runtimeModel });
    expect(snapshot.settings.model?.variant).toBe('high');
    expect(snapshot.role.revision).toBe(1);

    db.close();
  });

  it('requires the current role head only for opt-in resolution', async () => {
    const db = createDatabase();
    const service = makeService(db);
    const config = await service.createRuntimeConfig({
      name: 'Current config',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    const role = await service.createRole({
      name: 'Current role',
      instructions: 'current',
      runtimeConfigId: config.runtimeConfigId
    });

    const current = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision },
      requireCurrentRoleRevision: true
    });
    expect(current.role).toEqual({ roleId: role.roleId, revision: 1 });
    expect(current.runtimeId).toBe(RUNTIME_ID);
    expect(current.runnable).toBe(true);

    const updated = await service.updateRole(role.roleId, 1, { description: 'revision 2' });
    const historical = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: 1 }
    });
    expect(historical.role.revision).toBe(1);
    expect(historical.runtimeId).toBe(RUNTIME_ID);
    await expect(
      service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: 1 },
        requireCurrentRoleRevision: true
      })
    ).rejects.toMatchObject({ code: 'revision_conflict', reasonCode: 'revision_conflict' });

    const archived = await service.archiveRole(role.roleId, updated.revision);
    expect(archived.archived).toBe(true);
    const historicalArchived = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: updated.revision }
    });
    expect(historicalArchived.role.revision).toBe(updated.revision);
    await expect(
      service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: updated.revision },
        requireCurrentRoleRevision: true
      })
    ).rejects.toMatchObject({ code: 'role_not_found', reasonCode: 'role_archived' });

    await expect(
      service.resolveExecution({
        roleRef: { roleId: '00000000-0000-4000-8000-0000000000ff', revision: 1 },
        requireCurrentRoleRevision: true
      })
    ).rejects.toMatchObject({ code: 'role_not_found', reasonCode: 'not_found' });
    await expect(
      service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: updated.revision },
        requireCurrentRoleRevision: false as never
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    db.close();
  });

  it('archives without deleting history and keeps records across a file reopen', async () => {
    const directory = temporaryDirectory();
    const file = path.join(directory, 'catalog.sqlite3');
    let db = createDatabase(file);
    let service = makeService(db);
    const config = await service.createRuntimeConfig({
      name: 'Persistent',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'm' }
    });
    const role = await service.createRole({
      name: 'Persistent role',
      instructions: 'persist',
      runtimeConfigId: config.runtimeConfigId
    });
    await service.updateRole(role.roleId, role.revision, { description: 'after restart' });
    db.close();

    db = createDatabase(file);
    service = makeService(db);
    const restored = await service.getRole({ roleId: role.roleId });
    expect(restored.description).toBe('after restart');
    expect(restored.revision).toBe(2);

    const archived = await service.archiveRole(role.roleId, 2);
    expect(archived.archived).toBe(true);
    expect((await service.listRoles()).map((item) => item.roleId)).not.toContain(role.roleId);
    expect(
      (await service.listRoles({ includeArchived: true })).map((item) => item.roleId)
    ).toContain(role.roleId);
    expect((await service.getRole({ roleId: role.roleId, revision: 1 })).name).toBe(
      'Persistent role'
    );

    db.close();
  });
});

describe('catalog credentials', () => {
  it('keeps raw secrets out of metadata and the SQLite database', async () => {
    const db = createDatabase();
    const store = new FakeSecretStore();
    const module = createCatalogModule({
      database: databasePort(db),
      secretStore: store,
      authorizer: new LocalOwnerSecretAuthorizer(),
      runtimeDescriptions: () => [
        { runtimeId: RUNTIME_ID, kind: 'opencode', displayName: 'Fake', capabilities: {} }
      ]
    });

    const credential = await module.service.createCredential({
      alias: 'Go route',
      source: 'macos_keychain',
      secret: 'sk-w03-secret-value'
    });
    expect(credential.status).toBe('active');
    expect(JSON.stringify(credential)).not.toContain('sk-w03-secret-value');
    expect(store.values.get(credential.credentialId)).toBe('sk-w03-secret-value');

    const credentialConfig = await module.service.createRuntimeConfig({
      name: 'Credential config',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      credentialIds: [credential.credentialId]
    });
    const credentialRole = await module.service.createRole({
      name: 'Credential role',
      instructions: 'use credential',
      runtimeConfigId: credentialConfig.runtimeConfigId
    });
    const assignment = await module.service.resolveExecution({
      roleRef: { roleId: credentialRole.roleId, revision: 1 }
    });
    expect(assignment.settings.credentialIds).toEqual([credential.credentialId]);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const table of tables) {
      const rows = db.prepare(`SELECT * FROM "${table.name}"`).all();
      expect(JSON.stringify(rows)).not.toContain('sk-w03-secret-value');
    }

    const secret = await module.secrets.read(
      { actor: 'local-owner', purpose: 'credential-check' },
      { credentialId: credential.credentialId }
    );
    expect(secret).toBe('sk-w03-secret-value');
    const versioned = await module.secrets.readWithVersion(
      { actor: 'local-owner', purpose: 'execution', scopeId: '33333333-3333-4333-8333-333333333333' },
      { credentialId: credential.credentialId }
    );
    expect(versioned).toEqual({
      credentialId: credential.credentialId,
      version: credential.version,
      value: 'sk-w03-secret-value'
    });

    const rotated = await module.service.setCredentialSecret(
      credential.credentialId,
      credential.version,
      'sk-w03-rotated'
    );
    expect(rotated.version).toBe(4);
    expect(JSON.stringify(rotated)).not.toContain('sk-w03-rotated');
    expect(store.values.get(credential.credentialId)).toBe('sk-w03-rotated');
    expect(store.replaceCount).toBe(1);
    expect(
      db
        .prepare(
          'SELECT version FROM catalog_credential_revisions WHERE credential_id = ? ORDER BY version'
        )
        .all(credential.credentialId)
    ).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);

    const revoked = await module.service.revokeCredential(credential.credentialId, rotated.version);
    expect(revoked.status).toBe('revoked');
    expect(store.deleteCount).toBe(1);
    expect((await module.service.listCredentials()).map((item) => item.credentialId)).not.toContain(
      credential.credentialId
    );
    expect(
      (await module.service.listCredentials({ includeRevoked: true })).map(
        (item) => item.credentialId
      )
    ).toContain(credential.credentialId);

    db.close();
  });

  it('authorizes before reading and reports secret-store failures without storing a key', async () => {
    const db = createDatabase();
    const store = new FakeSecretStore();
    const denyModule = createCatalogModule({
      database: databasePort(db),
      secretStore: store,
      authorizer: { authorize: () => { throw new CatalogModuleError('forbidden', 'denied'); } }
    });
    const credential = await denyModule.service.createCredential({
      alias: 'Denied',
      secret: 'sk-denied'
    });
    const readsBefore = store.readCount;
    await expect(
      denyModule.secrets.read(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(store.readCount).toBe(readsBefore);

    const failingStore = new FakeSecretStore();
    failingStore.failNextPut = new CatalogModuleError(
      'credential_store_locked',
      'Keychain locked'
    );
    const failingDb = createDatabase();
    const failingModule = createCatalogModule({
      database: databasePort(failingDb),
      secretStore: failingStore,
      authorizer: new LocalOwnerSecretAuthorizer()
    });
    await expect(
      failingModule.service.createCredential({ alias: 'Locked', secret: 'sk-locked' })
    ).rejects.toMatchObject({ code: 'credential_store_locked' });
    const failed = await failingModule.service.listCredentials();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: 'failed', failureCode: 'credential_store_locked' });
    await expect(
      failingModule.secrets.read(
        { actor: 'local-owner', purpose: 'credential-check' },
        { credentialId: failed[0]!.credentialId }
      )
    ).rejects.toMatchObject({ code: 'credential_unresolved' });

    await expect(
      failingModule.service.createCredential({ alias: 'Native', source: 'native_account' })
    ).rejects.toMatchObject({ code: 'credential_source_unavailable' });

    failingDb.close();
    db.close();
  });
});

describe('runtime config auth source', () => {
  it('stores native-current explicitly, rejects a fake credential mix, and resolves without a credential read', async () => {
    const db = createDatabase();
    const secrets = new FakeSecretStore();
    const service = makeService(db, secrets);

    const nativeConfig = await service.createRuntimeConfig({
      name: 'Native current',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      authSource: 'native_current'
    });
    expect(nativeConfig).toMatchObject({
      authSource: 'native_current',
      credentialIds: [],
      runnable: true,
      revision: 1
    });

    const credential = await service.createCredential({
      alias: 'Legacy key',
      source: 'macos_keychain',
      secret: 'synthetic-legacy'
    });
    await expect(
      service.createRuntimeConfig({
        name: 'Conflicting',
        runtimeId: RUNTIME_ID,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        authSource: 'native_current',
        credentialIds: [credential.credentialId]
      })
    ).rejects.toMatchObject({ reasonCode: 'auth_source_conflict' });

    const role = await service.createRole({
      name: 'Native role',
      instructions: 'Use the selected native account.',
      runtimeConfigId: nativeConfig.runtimeConfigId
    });
    const resolved = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(resolved.settings).toMatchObject({
      authSource: 'native_current',
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    expect(resolved.settings.credentialIds).toBeUndefined();
    expect(resolved.runnable).toBe(true);
    expect(secrets.readCount).toBe(0);
  });
});

describe('RUX-5 optional instructions and description', () => {
  it('treats roles with empty instructions and empty description as runnable and resolves instructions to []', async () => {
    const db = createDatabase();
    const secrets = new FakeSecretStore();
    const service = makeService(db, secrets);

    const config = await service.createRuntimeConfig({
      name: 'Minimal config',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current'
    });
    const minimalRole = await service.createRole({
      name: '零指令助手',
      description: '   ',
      instructions: '   ',
      runtimeConfigId: config.runtimeConfigId
    });
    expect(minimalRole.runnable).toBe(true);
    expect(minimalRole.missing).toEqual([]);

    const resolved = await service.resolveExecution({
      roleRef: { roleId: minimalRole.roleId, revision: minimalRole.revision }
    });
    expect(resolved.runnable).toBe(true);
    expect(resolved.missing).toEqual([]);
    expect(resolved.settings.instructions).toEqual([]);
    db.close();
  });
});
