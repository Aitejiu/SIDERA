import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '../src/index.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000ee';

class GatedStore implements SecretStore {
  readonly values = new Map<string, string>();
  replaceCalls = 0;
  deleteCalls = 0;
  readCalls = 0;
  gate: Promise<void> | undefined;
  gateId: string | undefined;
  replaceStarted: (() => void) | undefined;
  replaceError: Error | undefined;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.replaceCalls += 1;
    this.replaceStarted?.();
    if (this.gate && (this.gateId === undefined || this.gateId === ref.credentialId)) {
      await this.gate;
    }
    if (this.replaceError) throw this.replaceError;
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

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function service(db: CatalogDatabase, store: SecretStore): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: db,
    secretStore: store,
    authorizer: new LocalOwnerSecretAuthorizer(),
    runtimeDescriptions: () => [
      { runtimeId: RUNTIME_ID, kind: 'opencode', displayName: 'Fake', capabilities: {} }
    ],
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

async function activeCredential(
  catalog: SqliteCatalogService,
  store: GatedStore
): Promise<{ credentialId: string; version: number }> {
  const credential = await catalog.createCredential({ alias: 'Concurrent', secret: 'fake-one' });
  expect(credential.status).toBe('active');
  expect(store.values.get(credential.credentialId)).toBe('fake-one');
  return { credentialId: credential.credentialId, version: credential.version };
}

describe('W03-R01 credential consistency', () => {
  it('serializes concurrent rotations and rejects the stale second request before vault', async () => {
    const db = database();
    const store = new GatedStore();
    const catalogA = service(db as unknown as CatalogDatabase, store);
    const catalogB = service(db as unknown as CatalogDatabase, store);
    const credential = await activeCredential(catalogA, store);

    const gate = deferred();
    const started = deferred();
    store.gate = gate.promise;
    store.gateId = credential.credentialId;
    store.replaceStarted = started.resolve;

    const first = catalogA.setCredentialSecret(credential.credentialId, credential.version, 'fake-two');
    await started.promise;
    expect(
      db
        .prepare('SELECT status FROM catalog_credentials WHERE credential_id = ?')
        .get(credential.credentialId)
    ).toEqual({ status: 'pending' });
    const second = catalogB.setCredentialSecret(
      credential.credentialId,
      credential.version,
      'fake-three'
    );

    expect(store.replaceCalls).toBe(1);
    gate.resolve();
    const firstResult = await first;
    expect(firstResult.status).toBe('active');
    expect(firstResult.version).toBe(credential.version + 2);
    await expect(second).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(store.replaceCalls).toBe(1);
    expect(store.values.get(credential.credentialId)).toBe('fake-two');
    db.close();
  });

  it('serializes rotate/revoke and read/mutation on the same credential', async () => {
    const db = database();
    const store = new GatedStore();
    const catalog = service(db as unknown as CatalogDatabase, store);
    const credential = await activeCredential(catalog, store);

    const gate = deferred();
    const started = deferred();
    store.gate = gate.promise;
    store.replaceStarted = started.resolve;
    const rotation = catalog.setCredentialSecret(
      credential.credentialId,
      credential.version,
      'fake-rotated'
    );
    await started.promise;

    const revocation = catalog.revokeCredential(credential.credentialId, credential.version);
    const read = catalog.readSecret(
      { actor: 'local-owner', purpose: 'execution' },
      { credentialId: credential.credentialId }
    );
    expect(store.deleteCalls).toBe(0);
    expect(store.readCalls).toBe(0);

    gate.resolve();
    await expect(rotation).resolves.toMatchObject({ status: 'active' });
    await expect(revocation).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(read).resolves.toBe('fake-rotated');
    expect(store.deleteCalls).toBe(0);
    expect(store.readCalls).toBe(1);
    db.close();
  });

  it('does not block a different credential reference on the same database handle', async () => {
    const db = database();
    const store = new GatedStore();
    const catalog = service(db as unknown as CatalogDatabase, store);
    const firstCredential = await activeCredential(catalog, store);
    const secondCredential = await activeCredential(catalog, store);

    const gate = deferred();
    const started = deferred();
    store.gate = gate.promise;
    store.gateId = firstCredential.credentialId;
    store.replaceStarted = started.resolve;

    const first = catalog.setCredentialSecret(
      firstCredential.credentialId,
      firstCredential.version,
      'first-rotated'
    );
    await started.promise;
    const second = await catalog.setCredentialSecret(
      secondCredential.credentialId,
      secondCredential.version,
      'second-rotated'
    );
    expect(second.status).toBe('active');
    expect(store.values.get(secondCredential.credentialId)).toBe('second-rotated');

    gate.resolve();
    await expect(first).resolves.toMatchObject({ status: 'active' });
    expect(store.values.get(firstCredential.credentialId)).toBe('first-rotated');
    db.close();
  });

  it('persists pending/failed state when the vault fails and keeps it unreadable after restart', async () => {    const db = database();
    const store = new GatedStore();
    const catalog = service(db as unknown as CatalogDatabase, store);
    const credential = await activeCredential(catalog, store);
    store.replaceError = new CatalogModuleError('credential_store_locked', 'locked');

    await expect(
      catalog.setCredentialSecret(credential.credentialId, credential.version, 'fake-failed')
    ).rejects.toMatchObject({
      code: 'credential_store_locked',
      details: {
        credentialId: credential.credentialId,
        version: credential.version + 2,
        failureCode: 'credential_store_locked'
      }
    });

    const restarted = service(db as unknown as CatalogDatabase, new GatedStore());
    const failed = await restarted.getCredential(credential.credentialId);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'credential_store_locked' });
    await expect(
      restarted.readSecret(
        { actor: 'local-owner', purpose: 'execution' },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'credential_unresolved' });
    db.close();
  });
});
