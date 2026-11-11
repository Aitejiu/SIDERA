import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  createCatalogModule,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000dd';

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  readCount = 0;
  onPutNew: ((ref: CredentialRef) => void) | undefined;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.onPutNew?.(ref);
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    this.readCount += 1;
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new CatalogModuleError('credential_unresolved', 'missing');
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.values.delete(ref.credentialId);
  }
}

function createDatabase(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function port(db: Database.Database): CatalogDatabase {
  return db as unknown as CatalogDatabase;
}

function service(
  db: Database.Database,
  store: SecretStore,
  runtimeDescriptions?: () => never[]
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: port(db),
    secretStore: store,
    authorizer: new LocalOwnerSecretAuthorizer(),
    ...(runtimeDescriptions === undefined
      ? {
          runtimeDescriptions: () => [
            {
              runtimeId: RUNTIME_ID,
              kind: 'opencode',
              displayName: 'Fake',
              capabilities: {}
            }
          ]
        }
      : { runtimeDescriptions }),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

describe('W03-R01 saved vs effective and clearing', () => {
  it('keeps role stored overrides separate from inherited effective values', async () => {
    const db = createDatabase();
    const catalog = service(db, new FakeSecretStore());
    const config = await catalog.createRuntimeConfig({
      name: 'Config',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'config-model', variant: 'max' },
      thinking: { variant: 'max' }
    });
    const role = await catalog.createRole({
      name: 'Inherited',
      instructions: 'instructions',
      runtimeConfigId: config.runtimeConfigId
    });
    const read = await catalog.getRole({ roleId: role.roleId });
    expect(read.model).toBeUndefined();
    expect(read.thinking).toBeUndefined();
    expect(read.runtimeConfigId).toBe(config.runtimeConfigId);

    const resolved = await catalog.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(resolved.settings.model?.modelId).toBe('config-model');
    expect(resolved.fieldSources.model).toBe('runtime-config');
    expect(resolved.runtimeId).toBe(config.runtimeId);

    const editedConfig = await catalog.updateRuntimeConfig(
      config.runtimeConfigId,
      config.revision,
      { model: { providerId: 'p', modelId: 'new-config-model' } }
    );
    expect(editedConfig.revision).toBe(2);
    expect((await catalog.getRole({ roleId: role.roleId })).model).toBeUndefined();
    const reresolved = await catalog.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(reresolved.settings.model?.modelId).toBe('new-config-model');
    db.close();
  });

  it('treats explicit null as clear for inheritable fields without clearing siblings', async () => {
    const db = createDatabase();
    const catalog = service(db, new FakeSecretStore());
    const config = await catalog.createRuntimeConfig({
      name: 'Config',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'config-model' },
      nativeDefaults: { model: { providerId: 'p', modelId: 'native-model' } }
    });
    const role = await catalog.createRole({
      name: 'Override',
      instructions: 'keep me',
      runtimeConfigId: config.runtimeConfigId,
      model: { providerId: 'p', modelId: 'role-model' },
      thinking: { variant: 'high' }
    });
    expect(role.model?.modelId).toBe('role-model');
    expect(role.thinking?.variant).toBe('high');

    const clearedModel = await catalog.updateRole(role.roleId, role.revision, { model: null });
    expect(clearedModel.model).toBeUndefined();
    expect(clearedModel.thinking?.variant).toBe('high');
    expect(clearedModel.instructions).toBe('keep me');
    expect(
      (
        await catalog.resolveExecution({
          roleRef: { roleId: role.roleId, revision: clearedModel.revision }
        })
      ).settings.model?.modelId
    ).toBe('config-model');

    const clearedBoth = await catalog.updateRole(role.roleId, clearedModel.revision, {
      thinking: null,
      runtimeConfigId: null
    });
    expect(clearedBoth.thinking).toBeUndefined();
    expect(clearedBoth.runtimeConfigId).toBeUndefined();
    expect(clearedBoth.model).toBeUndefined();
    expect(clearedBoth.missing).toContain('runtime-config');

    const clearedConfig = await catalog.updateRuntimeConfig(
      config.runtimeConfigId,
      config.revision,
      { model: null, nativeDefaults: null, runtimeId: null }
    );
    expect(clearedConfig.model).toBeUndefined();
    expect(clearedConfig.nativeDefaults).toBeUndefined();
    expect(clearedConfig.runtimeId).toBeUndefined();
    db.close();
  });
});

describe('W03-R01 readiness and default authorization', () => {
  it('reports pending/revoked credentials and credential-less configs only when appropriate', async () => {
    const db = createDatabase();
    const catalog = service(db, new FakeSecretStore());
    const pending = await catalog.createCredential({ alias: 'Pending' });
    expect(pending.status).toBe('pending');

    const config = await catalog.createRuntimeConfig({
      name: 'With credential',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'm' },
      credentialIds: [pending.credentialId]
    });
    expect(config.runnable).toBe(false);
    expect(config.missing).toContain(`credential:${pending.credentialId}:pending`);

    const role = await catalog.createRole({
      name: 'Role',
      instructions: 'instructions',
      runtimeConfigId: config.runtimeConfigId
    });
    expect(role.runnable).toBe(false);
    expect(role.missing).toContain(`credential:${pending.credentialId}:pending`);

    const active = await catalog.setCredentialSecret(pending.credentialId, pending.version, 'fake');
    expect(active.status).toBe('active');
    const readyConfig = await catalog.getRuntimeConfig({ runtimeConfigId: config.runtimeConfigId });
    expect(readyConfig.runnable).toBe(true);
    const readyRole = await catalog.getRole({ roleId: role.roleId });
    expect(readyRole.runnable).toBe(true);

    const revoked = await catalog.revokeCredential(active.credentialId, active.version);
    expect(revoked.status).toBe('revoked');
    const revokedConfig = await catalog.getRuntimeConfig({
      runtimeConfigId: config.runtimeConfigId
    });
    expect(revokedConfig.runnable).toBe(false);
    expect(revokedConfig.missing).toContain(`credential:${active.credentialId}:revoked`);
    db.close();
  });

  it('does not treat a missing or throwing runtime description provider as registered', async () => {
    const db = createDatabase();
    const throwing = service(db, new FakeSecretStore(), () => {
      throw new Error('provider failed');
    });
    const throwingConfig = await throwing.createRuntimeConfig({
      name: 'Throwing provider',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'm' }
    });
    expect(throwingConfig.runnable).toBe(false);
    expect(throwingConfig.missing).toContain('runtime-unverified');

    const noProviderDb = createDatabase();
    const noProvider = new SqliteCatalogService({
      database: port(noProviderDb),
      secretStore: new FakeSecretStore(),
      authorizer: new LocalOwnerSecretAuthorizer()
    });
    const noProviderConfig = await noProvider.createRuntimeConfig({
      name: 'No provider',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'p', modelId: 'm' }
    });
    expect(noProviderConfig.runnable).toBe(false);
    expect(noProviderConfig.missing).toContain('runtime-unverified');
    db.close();
    noProviderDb.close();
  });

  it('defaults headless credential reads to deny before touching metadata or vault', async () => {
    const db = createDatabase();
    const store = new FakeSecretStore();
    const module = createCatalogModule({ database: port(db), secretStore: store });
    const credential = await module.service.createCredential({
      alias: 'Default deny',
      secret: 'fake-secret'
    });
    expect(store.readCount).toBe(0);
    await expect(
      module.secrets.read(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(store.readCount).toBe(0);
    db.close();
  });

  it('persists the pending reference before invoking the vault', async () => {
    const db = createDatabase();
    const store = new FakeSecretStore();
    const catalog = service(db, store);
    let statusAtVault: string | undefined;
    store.onPutNew = (ref) => {
      statusAtVault = (
        db
          .prepare('SELECT status FROM catalog_credentials WHERE credential_id = ?')
          .get(ref.credentialId) as { status?: string } | undefined
      )?.status;
    };
    const credential = await catalog.createCredential({ alias: 'Pending first', secret: 'fake' });
    expect(statusAtVault).toBe('pending');
    expect(credential.status).toBe('active');
    db.close();
  });
});
