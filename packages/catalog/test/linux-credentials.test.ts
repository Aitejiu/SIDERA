import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  DenyAllSecretAuthorizer,
  LinuxSecretServiceSecretStore,
  LocalOwnerSecretAuthorizer,
  MacOSKeychainSecretStore,
  SqliteCatalogService,
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type LocalCredentialSource,
  type SecretStore
} from '../src/index.js';

class RecordingStore implements SecretStore {
  readonly values = new Map<string, string>();
  putCalls = 0;
  replaceCalls = 0;
  readCalls = 0;
  deleteCalls = 0;
  putError: Error | undefined;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.putCalls += 1;
    if (this.putError) throw this.putError;
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.replaceCalls += 1;
    this.values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    this.readCalls += 1;
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new CatalogModuleError('credential_unresolved', 'missing');
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.deleteCalls += 1;
    this.values.delete(ref.credentialId);
  }
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function service(
  db: CatalogDatabase,
  store: SecretStore,
  localCredentialSource: LocalCredentialSource,
  authorizer = new LocalOwnerSecretAuthorizer()
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: db,
    secretStore: store,
    localCredentialSource,
    authorizer,
    runtimeDescriptions: () => [],
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

describe('Linux credential source and platform boundaries', () => {
  it('uses the host-selected source by default and rejects other sources before vault access', async () => {
    const db = database();
    const store = new RecordingStore();
    const catalog = service(db as unknown as CatalogDatabase, store, 'linux_secret_service');

    const linux = await catalog.createCredential({ alias: 'Linux', secret: 'fake-linux' });
    expect(linux).toMatchObject({ source: 'linux_secret_service', status: 'active' });
    expect(store.putCalls).toBe(1);

    await expect(
      catalog.createCredential({
        alias: 'Wrong host',
        source: 'macos_keychain',
        secret: 'fake-mac'
      })
    ).rejects.toMatchObject({
      code: 'credential_source_unavailable',
      reasonCode: 'credential_source_mismatch'
    });
    expect(store.putCalls).toBe(1);
    expect(await catalog.listCredentials()).toHaveLength(1);

    await expect(
      catalog.createCredential({ alias: 'Native', source: 'native_account', secret: 'fake-native' })
    ).rejects.toMatchObject({
      code: 'credential_source_unavailable',
      reasonCode: 'native_account_unavailable'
    });
    expect(store.putCalls).toBe(1);
    db.close();
  });

  it('keeps a mismatched active reference non-ready and leaves read/rotate/revoke metadata untouched', async () => {
    const db = database();
    const macStore = new RecordingStore();
    const macCatalog = service(db as unknown as CatalogDatabase, macStore, 'macos_keychain');
    const credential = await macCatalog.createCredential({
      alias: 'Mac credential',
      secret: 'fake-mac'
    });
    const config = await macCatalog.createRuntimeConfig({
      name: 'Bound config',
      credentialIds: [credential.credentialId]
    });
    const role = await macCatalog.createRole({
      name: 'Bound role',
      instructions: 'do not run',
      runtimeConfigId: config.runtimeConfigId
    });

    const linuxStore = new RecordingStore();
    const linuxCatalog = service(db as unknown as CatalogDatabase, linuxStore, 'linux_secret_service');
    expect(await linuxCatalog.getRuntimeConfig({ runtimeConfigId: config.runtimeConfigId })).toMatchObject({
      runnable: false,
      missing: expect.arrayContaining([`credential:${credential.credentialId}:source-mismatch`])
    });
    expect(await linuxCatalog.getRole({ roleId: role.roleId })).toMatchObject({
      runnable: false,
      missing: expect.arrayContaining([`credential:${credential.credentialId}:source-mismatch`])
    });
    const resolved = await linuxCatalog.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(resolved.runnable).toBe(false);
    expect(resolved.missing).toContain(`credential:${credential.credentialId}:source-mismatch`);

    await expect(
      linuxCatalog.readSecret(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({
      code: 'credential_source_unavailable',
      reasonCode: 'credential_source_mismatch'
    });
    await expect(
      linuxCatalog.setCredentialSecret(credential.credentialId, credential.version, 'fake-rotate')
    ).rejects.toMatchObject({
      code: 'credential_source_unavailable',
      reasonCode: 'credential_source_mismatch'
    });
    await expect(
      linuxCatalog.revokeCredential(credential.credentialId, credential.version)
    ).rejects.toMatchObject({
      code: 'credential_source_unavailable',
      reasonCode: 'credential_source_mismatch'
    });
    expect(linuxStore.readCalls).toBe(0);
    expect(linuxStore.replaceCalls).toBe(0);
    expect(linuxStore.deleteCalls).toBe(0);
    expect(await linuxCatalog.getCredential(credential.credentialId)).toMatchObject({
      source: 'macos_keychain',
      status: 'active',
      version: credential.version
    });
    await expect(
      linuxCatalog.createCredential({
        alias: 'Explicit mac',
        source: 'macos_keychain',
        secret: 'fake-explicit-mac'
      })
    ).rejects.toMatchObject({ reasonCode: 'credential_source_mismatch' });
    expect(linuxStore.putCalls).toBe(0);
    db.close();
  });

  it('authorization denial performs zero vault access', async () => {
    const db = database();
    const store = new RecordingStore();
    const catalog = service(
      db as unknown as CatalogDatabase,
      store,
      'linux_secret_service',
      new DenyAllSecretAuthorizer()
    );
    const credential = await catalog.createCredential({ alias: 'Denied', secret: 'fake-denied' });
    await expect(
      catalog.readSecret(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(store.readCalls).toBe(0);
    db.close();
  });

  it('preserves Linux version/rotation/revocation semantics with the selected source', async () => {
    const db = database();
    const store = new RecordingStore();
    const catalog = service(db as unknown as CatalogDatabase, store, 'linux_secret_service');
    const credential = await catalog.createCredential({ alias: 'Rotate', secret: 'fake-one' });
    const rotated = await catalog.setCredentialSecret(
      credential.credentialId,
      credential.version,
      'fake-two'
    );
    expect(rotated).toMatchObject({
      source: 'linux_secret_service',
      status: 'active',
      version: credential.version + 2
    });
    expect(store.values.get(credential.credentialId)).toBe('fake-two');
    const revoked = await catalog.revokeCredential(rotated.credentialId, rotated.version);
    expect(revoked).toMatchObject({ status: 'revoked', version: rotated.version + 2 });
    expect(store.values.has(credential.credentialId)).toBe(false);
    db.close();
  });

  it('keeps a failed Linux vault write discoverable and non-readable', async () => {
    const db = database();
    const store = new RecordingStore();
    store.putError = new CatalogModuleError(
      'credential_store_unavailable',
      'The Linux Secret Service is unavailable.',
      'secret_service_unavailable'
    );
    const catalog = service(db as unknown as CatalogDatabase, store, 'linux_secret_service');
    await expect(
      catalog.createCredential({ alias: 'Unavailable', secret: 'fake-unavailable' })
    ).rejects.toMatchObject({
      code: 'credential_store_unavailable',
      details: { failureCode: 'credential_store_unavailable' }
    });
    const [failed] = await catalog.listCredentials();
    expect(failed).toMatchObject({
      source: 'linux_secret_service',
      status: 'failed',
      failureCode: 'credential_store_unavailable'
    });
    await expect(
      catalog.readSecret(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: failed.credentialId }
      )
    ).rejects.toMatchObject({ code: 'credential_unresolved' });
    expect(store.readCalls).toBe(0);
    db.close();
  });

  it('rejects the wrong-platform adapter before touching a backend', async () => {
    if (process.platform === 'linux') {
      await expect(
        new MacOSKeychainSecretStore().read({
          credentialId: '00000000-0000-4000-8000-000000000001'
        })
      ).rejects.toMatchObject({
        code: 'credential_store_unavailable',
        reasonCode: 'credential_store_platform_mismatch'
      });
    }
    if (process.platform === 'darwin') {
      await expect(
        new LinuxSecretServiceSecretStore().read({
          credentialId: '00000000-0000-4000-8000-000000000001'
        })
      ).rejects.toMatchObject({
        code: 'credential_store_unavailable',
        reasonCode: 'credential_store_platform_mismatch'
      });
    }
  });
});
