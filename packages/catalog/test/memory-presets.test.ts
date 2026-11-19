import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  MANAGED_MEMORY_PRESET,
  DenyAllResourceAuthorizer,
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
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  async putNew(ref: CredentialRef, secret: string): Promise<void> { this.values.set(ref.credentialId, secret); }
  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> { this.values.set(ref.credentialId, secret); }
  async read(ref: CredentialRef): Promise<string> {
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new Error('missing');
    return value;
  }
  async deleteOwned(ref: CredentialRef): Promise<void> { this.values.delete(ref.credentialId); }
}
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-memory-presets-'));
  directories.push(directory);
  return directory;
}
function createDatabase(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}
function databasePort(db: Database.Database): CatalogDatabase {
  return db as unknown as CatalogDatabase;
}
function makeService(
  db: Database.Database,
  options: { readonly root?: string; readonly authorizer?: LocalOwnerResourceAuthorizer | DenyAllResourceAuthorizer } = {}
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: databasePort(db),
    secretStore: new FakeSecretStore(),
    authorizer: new LocalOwnerSecretAuthorizer(),
    resourceAuthorizer: options.authorizer ?? new LocalOwnerResourceAuthorizer(),
    ...(options.root === undefined ? {} : { resourceRoot: options.root }),
    runtimeDescriptions: () => [{ runtimeId: RUNTIME_ID, kind: 'opencode', displayName: 'Fake', capabilities: {} }],
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}
function mcpDefinition(filePath = '/tmp/workbench-memory/memory.jsonl') {
  return {
    format: 'workbench-mcp-v1' as const,
    transport: 'stdio' as const,
    enabled: true,
    command: ['/usr/bin/node', '/tmp/workbench-memory/dist/index.js'],
    environment: { MEMORY_FILE_PATH: { kind: 'literal' as const, value: filePath } }
  };
}

describe('managed memory preset publication', () => {
  it('publishes a managed mcp resource atomically only through the host-only path', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root });
    const prepared: string[] = [];
    const summary = await service.createManagedMemory(
      { name: 'Memory', description: 'Managed local graph', ownership: { kind: 'shared' } },
      (resourceId) => {
        prepared.push(resourceId);
        return mcpDefinition(`/tmp/workbench-memory/${resourceId}/memory.jsonl`);
      }
    );
    expect(summary.kind).toBe('mcp');
    expect(summary.configuration.workbenchPreset).toBe(MANAGED_MEMORY_PRESET);
    expect(summary.package).toMatchObject({ format: 'workbench-mcp-v1', transport: 'stdio' });
    expect(summary.runnable).toBe(true);
    expect(prepared).toEqual([summary.resourceId]);
    expect(existsSync(path.join(root, 'commits'))).toBe(false);

    const manage = { actor: 'local-owner' as const, action: 'manage' as const };
    await expect(
      service.readResourcePackage({ resourceId: summary.resourceId, revision: summary.revision }, manage)
    ).rejects.toMatchObject({ reasonCode: 'managed_memory_package_redacted' });
    await expect(
      service.updateResource(summary.resourceId, summary.revision, { description: 'changed' })
    ).rejects.toMatchObject({ reasonCode: 'managed_memory_update_denied' });
    await expect(
      service.saveResourcePackage(summary.resourceId, summary.revision, manage, mcpDefinition())
    ).rejects.toMatchObject({ reasonCode: 'managed_memory_package_denied' });
    await expect(
      service.createResource({
        kind: 'mcp',
        name: 'Forged preset',
        configuration: { workbenchPreset: MANAGED_MEMORY_PRESET }
      })
    ).rejects.toMatchObject({ reasonCode: 'managed_memory_preset_forbidden' });

    const config = await service.createRuntimeConfig({
      name: 'Config', runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    const role = await service.createRole({
      name: 'Memory role', instructions: 'Use memory.',
      runtimeConfigId: config.runtimeConfigId,
      resources: [{ resourceId: summary.resourceId, revision: summary.revision }]
    });
    const resolved = await service.resolveExecution({ roleRef: { roleId: role.roleId, revision: role.revision } });
    expect(resolved.runnable).toBe(true);
    expect(resolved.settings.mcp).toEqual([
      expect.objectContaining({
        resourceId: summary.resourceId,
        revision: summary.revision,
        transport: 'stdio',
        name: 'Memory'
      })
    ]);
    const execute = {
      actor: 'local-owner' as const, action: 'execute' as const,
      runtimeId: RUNTIME_ID, scopeId: role.roleId, roleId: role.roleId,
      roleRevision: role.revision, resourceRef: { resourceId: summary.resourceId, revision: summary.revision }
    };
    const body = await service.readResourcePackage(
      { resourceId: summary.resourceId, revision: summary.revision }, execute
    );
    expect('definition' in body && body.definition.environment?.MEMORY_FILE_PATH).toEqual({
      kind: 'literal', value: `/tmp/workbench-memory/${summary.resourceId}/memory.jsonl`
    });
    db.close();
  });

  it('denies authorization before calling the host prepare callback', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root, authorizer: new DenyAllResourceAuthorizer() });
    let calls = 0;
    await expect(
      service.createManagedMemory({ name: 'Denied' }, () => {
        calls += 1;
        return mcpDefinition();
      })
    ).rejects.toMatchObject({ reasonCode: 'resource_access_denied' });
    expect(calls).toBe(0);
    expect((await service.listResources()).length).toBe(0);
    db.close();
  });

  it('does not publish a resource when the host prepare callback throws', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root });
    await expect(
      service.createManagedMemory({ name: 'Broken' }, () => {
        throw new CatalogModuleError('invalid_request', 'synthetic prepare failure', 'memory_path_unavailable');
      })
    ).rejects.toMatchObject({ reasonCode: 'memory_path_unavailable' });
    expect((await service.listResources()).length).toBe(0);
    db.close();
  });

  it('rejects explicit null ownership before authorization, preparation or publication', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root });
    let prepared = 0;
    await expect(
      service.createManagedMemory(
        { name: 'Null ownership', ownership: null } as never,
        () => {
          prepared += 1;
          return mcpDefinition();
        }
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(prepared).toBe(0);
    expect(await service.listResources()).toHaveLength(0);
    db.close();
  });

  it('defaults only omitted ownership to shared and keeps explicit role ownership', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root });
    const omitted = await service.createManagedMemory(
      { name: 'Omitted ownership' },
      () => mcpDefinition('/tmp/workbench-memory/omitted/memory.jsonl')
    );
    expect(omitted.ownership).toEqual({ kind: 'shared' });
    const owner = await service.createRole({ name: 'Memory owner' });
    const roleOwned = await service.createManagedMemory(
      { name: 'Role ownership', ownership: { kind: 'role', roleId: owner.roleId } },
      () => mcpDefinition('/tmp/workbench-memory/role/memory.jsonl')
    );
    expect(roleOwned.ownership).toEqual({ kind: 'role', roleId: owner.roleId });
    db.close();
  });

  it('keeps ordinary MCP and legacy memory metadata outside the managed preset', async () => {
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const db = createDatabase();
    const service = makeService(db, { root });
    const ordinary = await service.createResource({ kind: 'mcp', name: 'Ordinary MCP' });
    const saved = await service.saveResourcePackage(
      ordinary.resourceId, ordinary.revision,
      { actor: 'local-owner', action: 'manage' }, mcpDefinition()
    );
    expect(saved.configuration.workbenchPreset).toBeUndefined();
    const legacy = await service.createResource({ kind: 'memory', name: 'Legacy metadata' });
    expect(legacy.kind).toBe('memory');
    expect(legacy.package).toBeUndefined();
    expect((await service.listResources()).filter((item) => item.kind === 'memory')).toHaveLength(1);
    db.close();
  });

  it('exposes the host-only managed capability only when a package store exists', () => {
    const db = createDatabase();
    const withRoot = createCatalogModule({
      database: databasePort(db), secretStore: new FakeSecretStore(),
      authorizer: new LocalOwnerSecretAuthorizer(), resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
      resourceRoot: path.join(temporaryDirectory(), 'catalog-resources')
    });
    const withoutRoot = createCatalogModule({
      database: databasePort(db), secretStore: new FakeSecretStore(),
      authorizer: new LocalOwnerSecretAuthorizer(), resourceAuthorizer: new LocalOwnerResourceAuthorizer()
    });
    expect(typeof withRoot.managedMemory?.create).toBe('function');
    expect(withoutRoot.managedMemory).toBeUndefined();
    db.close();
  });
});
