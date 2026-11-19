import { accessSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  catalogMigrations,
  createCatalogModule,
  type CatalogDatabase,
  type CredentialRef,
  type SecretStore
} from '@workbench/catalog';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { MemoryConnectionService } from '../src/memory/connections.js';
import { MemoryConnectionError } from '../src/memory/errors.js';
import { MEMORY_ENTRY_SHA256, resolveMemoryEngine, type MemoryEngine } from '../src/memory/engine.js';

const directories: string[] = [];
const apps: WorkbenchApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-memory-connections-'));
  directories.push(directory);
  return directory;
}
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
function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of catalogMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}
const engine: MemoryEngine = {
  name: 'server-memory', version: '2.1.1', transport: 'stdio',
  nodePath: '/usr/bin/node', entryPath: '/opt/memory/dist/index.js', entrySha256: 'a'.repeat(64)
};
function makeService(options: { readonly idFactory?: () => string; readonly resolveEngine?: () => MemoryEngine; readonly access?: (path: string, mode: number) => void; readonly mkdir?: (path: string, mode: number) => void } = {}) {
  const db = database();
  const catalogRoot = path.join(temporaryDirectory(), 'catalog-resources');
  const dataRoot = path.join(temporaryDirectory(), 'memory-connections');
  const catalog = createCatalogModule({
    database: db as unknown as CatalogDatabase,
    secretStore: new FakeSecretStore(),
    authorizer: new LocalOwnerSecretAuthorizer(),
    resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
    resourceRoot: catalogRoot,
    idFactory: options.idFactory ?? (() => `00000000-0000-4000-8000-${String(Date.now()).slice(-12)}`)
  });
  const service = new MemoryConnectionService({
    catalog,
    root: dataRoot,
    resolveEngine: options.resolveEngine ?? (() => engine),
    ...(options.access === undefined ? {} : { access: options.access }),
    ...(options.mkdir === undefined ? {} : { mkdir: options.mkdir })
  });
  return { db, catalog, service, dataRoot };
}

describe('pinned memory engine resolution', () => {
  it('resolves the exact installed package entry without starting it', () => {
    const resolved = resolveMemoryEngine();
    expect(resolved.name).toBe('server-memory');
    expect(resolved.version).toBe('2.1.1');
    expect(resolved.transport).toBe('stdio');
    expect(resolved.entrySha256).toBe(MEMORY_ENTRY_SHA256);
    expect(resolved.entryPath.endsWith('/server-memory/dist/index.js')).toBe(true);
    expect(path.isAbsolute(resolved.nodePath)).toBe(true);
  });
});

describe('MemoryConnectionService', () => {
  it('creates isolated data files and preserves them across archive', async () => {
    let next = 0;
    const { db, service, dataRoot } = makeService({ idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}` });
    const first = await service.create({ name: 'First' });
    const second = await service.create({ name: 'Second' });
    expect(first.connectionId).not.toBe(second.connectionId);
    const firstDirectory = path.join(dataRoot, first.connectionId);
    const secondDirectory = path.join(dataRoot, second.connectionId);
    expect(statSync(firstDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(firstDirectory, 'memory.jsonl')).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(firstDirectory, 'memory.jsonl'))).toBe(true);
    expect(existsSync(path.join(secondDirectory, 'memory.jsonl'))).toBe(true);
    const archived = await service.archive(first.connectionId, first.resourceRef.revision);
    expect(archived.status).toBe('archived');
    expect(existsSync(path.join(firstDirectory, 'memory.jsonl'))).toBe(true);
    expect((await service.get(first.connectionId)).status).toBe('archived');
    expect((await service.list()).map((item) => item.connectionId)).toEqual([second.connectionId]);
    expect((await service.list({ includeArchived: true })).length).toBe(2);
    db.close();
  });

  it('reloads the same resource and data location without allocating a new path', async () => {
    const { db, catalog, service, dataRoot } = makeService();
    const created = await service.create({ name: 'Restart' });
    const reloadedService = new MemoryConnectionService({ catalog, root: dataRoot, resolveEngine: () => engine });
    const reloaded = await reloadedService.get(created.connectionId);
    expect(reloaded.resourceRef).toEqual(created.resourceRef);
    expect(reloaded.location).toEqual(created.location);
    expect(existsSync(path.join(dataRoot, created.connectionId, 'memory.jsonl'))).toBe(true);
    db.close();
  });

  it('fails closed on missing, unsafe data and restores the same file without recreating it', async () => {
    const { db, service, dataRoot } = makeService();
    const created = await service.create({ name: 'Data' });
    const file = path.join(dataRoot, created.connectionId, 'memory.jsonl');
    const definition = {
      format: 'workbench-mcp-v1' as const,
      transport: 'stdio' as const,
      enabled: true,
      command: [engine.nodePath, engine.entryPath],
      environment: { MEMORY_FILE_PATH: { kind: 'literal' as const, value: file } }
    };
    await service.assertRuntimeDefinition({ summary: await service.get(created.connectionId), definition });
    unlinkSync(file);
    const missingSummary = await service.get(created.connectionId);
    expect(missingSummary.status).toBe('data-unavailable');
    await expect(service.assertRuntimeDefinition({ summary: missingSummary, definition }))
      .rejects.toMatchObject({ code: 'memory_data_unavailable' });
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, '', { mode: 0o600 });
    const restoredSummary = await service.get(created.connectionId);
    await service.assertRuntimeDefinition({ summary: restoredSummary, definition });
    await expect(service.assertRuntimeDefinition({
      summary: restoredSummary,
      definition: { ...definition, command: ['/usr/bin/node', '/wrong'] }
    })).rejects.toMatchObject({ code: 'memory_connection_incomplete' });
    db.close();
  });

  it('rejects symlinked data without following or creating a replacement', async () => {
    const { db, service, dataRoot } = makeService();
    const created = await service.create({ name: 'Symlink' });
    const file = path.join(dataRoot, created.connectionId, 'memory.jsonl');
    const target = path.join(temporaryDirectory(), 'outside.jsonl');
    writeFileSync(target, '');
    unlinkSync(file);
    symlinkSync(target, file);
    const symlinkSummary = await service.get(created.connectionId);
    expect(symlinkSummary.status).toBe('data-unavailable');
    expect(existsSync(target)).toBe(true);
    await expect(service.assertRuntimeDefinition({
      summary: symlinkSummary,
      definition: {
        format: 'workbench-mcp-v1', transport: 'stdio', enabled: true,
        command: [engine.nodePath, engine.entryPath],
        environment: { MEMORY_FILE_PATH: { kind: 'literal', value: file } }
      }
    })).rejects.toMatchObject({ code: 'memory_data_unavailable' });
    db.close();
  });

  it('marks a pinned definition drift incomplete without changing data', async () => {
    const { db, catalog, service, dataRoot } = makeService();
    const created = await service.create({ name: 'Drift' });
    const file = path.join(dataRoot, created.connectionId, 'memory.jsonl');
    const changedEngine: MemoryEngine = { ...engine, entryPath: '/opt/memory-other/dist/index.js' };
    const restarted = new MemoryConnectionService({ catalog, root: dataRoot, resolveEngine: () => changedEngine });
    const changed = await restarted.get(created.connectionId);
    expect(changed.status).toBe('incomplete');
    expect(changed.missing).toContain('definition');
    const listed = (await restarted.list()).find((item) => item.connectionId === created.connectionId);
    expect(listed?.status).toBe('incomplete');
    expect(listed?.missing).toContain('definition');
    await expect(restarted.assertRuntimeDefinition({
      summary: changed,
      definition: {
        format: 'workbench-mcp-v1', transport: 'stdio', enabled: true,
        command: [engine.nodePath, engine.entryPath],
        environment: { MEMORY_FILE_PATH: { kind: 'literal', value: file } }
      }
    })).rejects.toMatchObject({ code: 'memory_connection_incomplete' });
    expect(existsSync(file)).toBe(true);
    expect((await service.get(created.connectionId)).status).toBe('ready');
    db.close();
  });

  it('marks a non-writable connection directory data-unavailable without recreating', async () => {
    let denied: string | undefined;
    const { db, service, dataRoot } = makeService({
      access: (target, mode) => {
        if (target === denied) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return accessSync(target, mode);
      }
    });
    const created = await service.create({ name: 'Permissions' });
    const directory = path.join(dataRoot, created.connectionId);
    const file = path.join(directory, 'memory.jsonl');
    denied = directory;
    const deniedSummary = await service.get(created.connectionId);
    expect(deniedSummary.status).toBe('data-unavailable');
    await expect(service.assertRuntimeDefinition({
      summary: deniedSummary,
      definition: {
        format: 'workbench-mcp-v1', transport: 'stdio', enabled: true,
        command: [engine.nodePath, engine.entryPath],
        environment: { MEMORY_FILE_PATH: { kind: 'literal', value: file } }
      }
    })).rejects.toMatchObject({ code: 'memory_data_unavailable' });
    expect(existsSync(file)).toBe(true);
    denied = undefined;
    expect((await service.get(created.connectionId)).status).toBe('ready');
    db.close();
  });

  it('classifies connection mkdir EACCES as unavailable, not collision', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const { db, service } = makeService({
      idFactory: () => id,
      mkdir: (target, mode) => {
        if (path.basename(target) === id) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        mkdirSync(target, { mode });
      }
    });
    await expect(service.create({ name: 'Permission denied' })).rejects.toMatchObject({ code: 'memory_path_unavailable' });
    expect((await service.list()).length).toBe(0);
    db.close();
  });

  it('rejects path collision and missing engine before publication', async () => {
    let next = 0;
    const collision = makeService({ idFactory: () => '00000000-0000-4000-8000-000000000001' });
    await collision.service.create({ name: 'One' });
    await expect(collision.service.create({ name: 'Two' })).rejects.toMatchObject({ code: 'memory_path_collision' });
    expect((await collision.service.list()).length).toBe(1);
    collision.db.close();

    const missing = makeService({ resolveEngine: () => { throw new MemoryConnectionError('memory_engine_unavailable', 'missing'); } });
    await expect(missing.service.create({ name: 'No engine' })).rejects.toMatchObject({ code: 'memory_engine_unavailable' });
    expect((await missing.service.list()).length).toBe(0);
    missing.db.close();
  });
});

describe('memory connection HTTP surface', () => {
  it('rejects explicit null ownership at the public POST before publication', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir, catalogSecretStore: new FakeSecretStore() });
    apps.push(workbench);
    const response = await workbench.app.inject({
      method: 'POST', url: '/api/memory-connections',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'Null ownership', ownership: null })
    });
    expect(response.statusCode).toBe(400);
    const list = await workbench.app.inject({ method: 'GET', url: '/api/memory-connections?includeArchived=true' });
    expect(list.json().data).toEqual([]);
    expect(existsSync(path.join(dataDir, 'memory-connections'))).toBe(false);
  });

  it('creates, lists, reads, archives and rejects generic managed edits', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir, catalogSecretStore: new FakeSecretStore() });
    apps.push(workbench);
    const initial = await workbench.app.inject({ method: 'GET', url: '/api/memory-connections' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toEqual([]);
    const createdResponse = await workbench.app.inject({
      method: 'POST', url: '/api/memory-connections',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'HTTP Memory', description: 'managed' })
    });
    expect(createdResponse.statusCode).toBe(201);
    const created = createdResponse.json().data;
    expect(created.status).toBe('ready');
    expect(created.location.relativeDirectory).toBe(`memory-connections/${created.connectionId}`);
    const file = path.join(dataDir, 'memory-connections', created.connectionId, 'memory.jsonl');
    expect(lstatSync(file).isFile()).toBe(true);
    expect(readFileSync(file).length).toBe(0);

    const get = await workbench.app.inject({ method: 'GET', url: `/api/memory-connections/${created.connectionId}` });
    expect(get.statusCode).toBe(200);
    expect(get.json().data.resourceRef).toEqual(created.resourceRef);

    const patch = await workbench.app.inject({
      method: 'PATCH', url: `/api/resources/${created.connectionId}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ expectedRevision: created.resourceRef.revision, description: 'edit' })
    });
    expect(patch.statusCode).toBe(403);
    const packageGet = await workbench.app.inject({ method: 'GET', url: `/api/resources/${created.connectionId}/package?revision=${created.resourceRef.revision}` });
    expect(packageGet.statusCode).toBe(403);
    const packagePut = await workbench.app.inject({
      method: 'PUT', url: `/api/resources/${created.connectionId}/package`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ expectedRevision: created.resourceRef.revision, package: {
        format: 'workbench-mcp-v1', transport: 'stdio', enabled: true,
        command: ['/usr/bin/node', '/opt/memory/dist/index.js'],
        environment: { MEMORY_FILE_PATH: { kind: 'literal', value: file } }
      } })
    });
    expect(packagePut.statusCode).toBe(403);
    const forged = await workbench.app.inject({
      method: 'POST', url: '/api/resources',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ kind: 'mcp', name: 'Forged', configuration: { workbenchPreset: 'memory-connection-v1' } })
    });
    expect(forged.statusCode).toBe(400);

    const archive = await workbench.app.inject({
      method: 'POST', url: `/api/memory-connections/${created.connectionId}/archive`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ expectedRevision: created.resourceRef.revision })
    });
    expect(archive.statusCode).toBe(200);
    expect(archive.json().data.status).toBe('archived');
    expect(existsSync(file)).toBe(true);
    const archivedGet = await workbench.app.inject({ method: 'GET', url: `/api/memory-connections/${created.connectionId}` });
    expect(archivedGet.statusCode).toBe(200);
    expect(archivedGet.json().data.status).toBe('archived');
    const staleArchive = await workbench.app.inject({
      method: 'POST', url: `/api/memory-connections/${created.connectionId}/archive`,
      headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ expectedRevision: 999 })
    });
    expect(staleArchive.statusCode).toBe(409);
    const active = await workbench.app.inject({ method: 'GET', url: '/api/memory-connections' });
    expect(active.json().data).toEqual([]);
    const all = await workbench.app.inject({ method: 'GET', url: '/api/memory-connections?includeArchived=true' });
    expect(all.json().data).toHaveLength(1);
    const missing = await workbench.app.inject({ method: 'GET', url: '/api/memory-connections/00000000-0000-4000-8000-000000000099' });
    expect(missing.statusCode).toBe(404);
    const invalid = await workbench.app.inject({
      method: 'POST', url: '/api/memory-connections',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'Bad', extra: true })
    });
    expect(invalid.statusCode).toBe(400);
  });
});
