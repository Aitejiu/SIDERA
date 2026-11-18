import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '@workbench/catalog';

import { runtimeMigrations, type RuntimeDatabase, type RuntimeSecretReader } from '@workbench/runtime';

import { createWorkbenchModules } from '../src/composition.js';
import type { MemoryEngine } from '../src/memory/engine.js';

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new Error('missing');
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.values.delete(ref.credentialId);
  }
}

const temporaryDirectories: string[] = [];
function requireTemporary(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-memory-composition-'));
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

const MEMORY_ENGINE: MemoryEngine = {
  name: 'server-memory', version: '2.1.1', transport: 'stdio',
  nodePath: '/usr/bin/node', entryPath: '/opt/memory/dist/index.js', entrySha256: 'a'.repeat(64)
};

describe('server memory composition', () => {
  it('wires the managed memory root and preserves a private data path', async () => {
    const db = database();
    const dataDir = path.join(requireTemporary(), 'data');
    const modules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase,
      catalogSecretStore: new FakeSecretStore(),
      catalogResourceRoot: path.join(dataDir, 'catalog-resources'),
      memoryConnectionsRoot: path.join(dataDir, 'memory-connections'),
      memoryEngine: () => MEMORY_ENGINE
    });
    expect(modules.memoryConnections).toBeDefined();
    const created = await modules.memoryConnections!.create({ name: 'Composition memory' });
    expect(created.status).toBe('ready');
    expect(existsSync(path.join(dataDir, 'memory-connections', created.connectionId, 'memory.jsonl'))).toBe(true);
    db.close();
  });

  it('fails closed for a managed pin without a root before the secret port, while ordinary MCP reaches it', async () => {
    const db = database();
    const dataDir = path.join(requireTemporary(), 'data');
    const workspace = path.join(dataDir, 'workspace');
    const resourceRoot = path.join(dataDir, 'catalog-resources');
    const memoryRoot = path.join(dataDir, 'memory-connections');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    let rootSecretReads = 0;
    let noRootSecretReads = 0;
    const rootSecret: RuntimeSecretReader = {
      async read() { rootSecretReads += 1; throw new Error('synthetic root secret'); }
    };
    const noRootSecret: RuntimeSecretReader = {
      async read() { noRootSecretReads += 1; throw new Error('synthetic no-root secret'); }
    };
    const rootModules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase,
      runtimeDatabase: db as unknown as RuntimeDatabase,
      runtimeDataRoot: path.join(dataDir, 'runtime'),
      runtimeProbeVersion: async () => 'v2.2.7',
      runtimeSecretReader: rootSecret,
      catalogSecretStore: new FakeSecretStore(),
      catalogResourceRoot: resourceRoot,
      memoryConnectionsRoot: memoryRoot,
      memoryEngine: () => MEMORY_ENGINE
    });
    const noRootModules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase,
      runtimeDatabase: db as unknown as RuntimeDatabase,
      runtimeDataRoot: path.join(dataDir, 'runtime'),
      runtimeProbeVersion: async () => 'v2.2.7',
      runtimeSecretReader: noRootSecret,
      catalogSecretStore: new FakeSecretStore(),
      catalogResourceRoot: resourceRoot
      // deliberately no memoryConnectionsRoot: managed pins must fail closed
    });
    try {
      const installation = await rootModules.runtime.installations.register({ executablePath: '/tmp/workbench-fake-opencode' });
      const credential = await rootModules.catalog.service.createCredential({ alias: 'Model', secret: 'fake' });
      const config = await rootModules.catalog.service.createRuntimeConfig({
        name: 'Config', runtimeId: installation.runtimeId,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        credentialIds: [credential.credentialId]
      });
      const managed = await rootModules.memoryConnections!.create({ name: 'Managed' });
      const managedFile = path.join(memoryRoot, managed.connectionId, 'memory.jsonl');
      rmSync(managedFile);
      const managedRole = await rootModules.catalog.service.createRole({
        name: 'Managed role', instructions: 'Use managed memory.',
        runtimeConfigId: config.runtimeConfigId, resources: [managed.resourceRef]
      });
      const managedSettings = (await rootModules.catalog.service.resolveExecution({
        roleRef: { roleId: managedRole.roleId, revision: managedRole.revision }
      })).settings;
      rootSecretReads = 0;
      await expect(rootModules.runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId, scopeId: managedRole.roleId,
        workspaceDirectory: workspace, settings: managedSettings
      })).rejects.toMatchObject({ reasonCode: 'resource_read_failed' });
      expect(rootSecretReads).toBe(0);
      expect(existsSync(managedFile)).toBe(false);

      noRootSecretReads = 0;
      await expect(noRootModules.runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId, scopeId: managedRole.roleId,
        workspaceDirectory: workspace, settings: managedSettings
      })).rejects.toMatchObject({ reasonCode: 'resource_read_failed' });
      expect(noRootSecretReads).toBe(0);
      expect(existsSync(managedFile)).toBe(false);

      const ordinary = await rootModules.catalog.service.createResource({ kind: 'mcp', name: 'Ordinary control' });
      const ordinarySaved = await rootModules.catalog.service.saveResourcePackage(
        ordinary.resourceId, ordinary.revision,
        { actor: 'local-owner', action: 'manage' },
        {
          format: 'workbench-mcp-v1', transport: 'stdio', enabled: true,
          command: ['/usr/bin/node', '/opt/ordinary/server.mjs']
        }
      );
      const ordinaryRole = await rootModules.catalog.service.createRole({
        name: 'Ordinary role', instructions: 'Use ordinary MCP.',
        runtimeConfigId: config.runtimeConfigId,
        resources: [{ resourceId: ordinary.resourceId, revision: ordinarySaved.revision }]
      });
      const ordinarySettings = (await rootModules.catalog.service.resolveExecution({
        roleRef: { roleId: ordinaryRole.roleId, revision: ordinaryRole.revision }
      })).settings;
      noRootSecretReads = 0;
      await expect(noRootModules.runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId, scopeId: ordinaryRole.roleId,
        workspaceDirectory: workspace, settings: ordinarySettings
      })).rejects.toMatchObject({ reasonCode: 'model_credential_unavailable' });
      expect(noRootSecretReads).toBe(1);
    } finally {
      await rootModules.runtime.close();
      await noRootModules.runtime.close();
      db.close();
    }
  });
});

describe('server catalog credential composition', () => {
  it('selects the host source for production defaults without touching a vault', async () => {
    const db = database();
    const modules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase
    });
    const credential = await modules.catalog.service.createCredential({ alias: 'Detect source' });
    expect(credential.source).toBe(
      process.platform === 'linux' ? 'linux_secret_service' : 'macos_keychain'
    );
    expect(credential.status).toBe('pending');
    db.close();
  });

  it('keeps legacy macos semantics for an explicitly injected secret store', async () => {
    const db = database();
    const store = new FakeSecretStore();
    const modules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase,
      catalogSecretStore: store
    });
    const credential = await modules.catalog.service.createCredential({
      alias: 'Legacy store',
      secret: 'fake-legacy'
    });
    expect(credential).toMatchObject({ source: 'macos_keychain', status: 'active' });
    expect(store.values.get(credential.credentialId)).toBe('fake-legacy');
    db.close();
  });

  it('uses an explicit local source and rejects a mismatched source before the vault', async () => {
    const db = database();
    const store = new FakeSecretStore();
    const modules = createWorkbenchModules({
      catalogDatabase: db as unknown as CatalogDatabase,
      catalogSecretStore: store,
      catalogLocalCredentialSource: 'linux_secret_service'
    });
    const credential = await modules.catalog.service.createCredential({
      alias: 'Linux override',
      secret: 'fake-linux'
    });
    expect(credential).toMatchObject({ source: 'linux_secret_service', status: 'active' });

    await expect(
      modules.catalog.service.createCredential({
        alias: 'Wrong source',
        source: 'macos_keychain',
        secret: 'fake-wrong'
      })
    ).rejects.toMatchObject({ reasonCode: 'credential_source_mismatch' });
    expect(store.values.size).toBe(1);
    expect((await modules.catalog.service.listCredentials()).length).toBe(1);
    db.close();
  });
});
