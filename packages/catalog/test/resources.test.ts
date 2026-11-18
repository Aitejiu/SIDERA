import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  DenyAllResourceAuthorizer,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  SqliteCatalogService,
  catalogMigrations,
  type CatalogDatabase,
  type CredentialRef,
  type ResourceRef,
  type SecretStore
} from '../src/index.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000aa';
const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-resources-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

class FakeSecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  readCount = 0;
  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }
  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.values.set(ref.credentialId, secret);
  }
  async read(ref: CredentialRef): Promise<string> {
    this.readCount += 1;
    const value = this.values.get(ref.credentialId);
    if (value === undefined) throw new Error('missing');
    return value;
  }
  async deleteOwned(ref: CredentialRef): Promise<void> {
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
  options: {
    readonly root?: string;
    readonly secrets?: SecretStore;
    readonly resourceAuthorizer?: LocalOwnerResourceAuthorizer | DenyAllResourceAuthorizer;
  } = {}
): SqliteCatalogService {
  let next = 0;
  return new SqliteCatalogService({
    database: databasePort(db),
    secretStore: options.secrets ?? new FakeSecretStore(),
    authorizer: new LocalOwnerSecretAuthorizer(),
    resourceAuthorizer: options.resourceAuthorizer ?? new LocalOwnerResourceAuthorizer(),
    ...(options.root === undefined ? {} : { resourceRoot: options.root }),
    runtimeDescriptions: () => [
      { runtimeId: RUNTIME_ID, kind: 'opencode', displayName: 'Fake', capabilities: {} }
    ],
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
}

function skillPackage(name = 'probe-skill') {
  return {
    format: 'workbench-skill-v1' as const,
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8' as const,
        content: `---\nname: ${name}\ndescription: Synthetic package.\n---\n\nRead references/checklist.md.\n`
      },
      { path: 'references/checklist.md', encoding: 'utf8' as const, content: 'Check it.\n' }
    ]
  };
}
function mcpDefinition(
  credentialId?: string,
  enabled = true
) {
  return {
    format: 'workbench-mcp-v1' as const,
    transport: 'stdio' as const,
    enabled,
    command: ['/usr/bin/node', 'server.mjs'],
    environment: credentialId
      ? { TOKEN: { kind: 'secret' as const, credentialId } }
      : { PLAIN: { kind: 'literal' as const, value: 'visible' } }
  };
}

async function configuredRole(
  service: SqliteCatalogService,
  resources: readonly ResourceRef[] = []
) {
  const config = await service.createRuntimeConfig({
    name: 'Config',
    runtimeId: RUNTIME_ID,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
  });
  return service.createRole({
    name: 'Role',
    instructions: 'Use the selected resources.',
    runtimeConfigId: config.runtimeConfigId,
    resources
  });
}

describe('resource packages', () => {
  it('round-trips a full skill package and keeps metadata summaries content-free', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const skill = await service.createResource({
      kind: 'skill',
      name: 'probe-skill',
      ownership: { kind: 'shared' }
    });
    const saved = await service.saveResourcePackage(
      skill.resourceId,
      skill.revision,
      { actor: 'local-owner', action: 'manage' },
      skillPackage()
    );
    expect(saved.revision).toBe(2);
    expect(saved.runnable).toBe(true);
    expect(saved.package).toMatchObject({ format: 'workbench-skill-v1', root: 'SKILL.md' });
    expect(JSON.stringify(saved)).not.toContain('Read references/checklist.md.');
    const read = await service.readResourcePackage(
      { resourceId: skill.resourceId, revision: saved.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect('files' in read && read.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/checklist.md'
    ]);

    const renamed = await service.updateResource(skill.resourceId, saved.revision, {
      description: 'renamed'
    });
    expect(renamed.revision).toBe(3);
    expect(renamed.runnable).toBe(true);
    const afterRename = await service.readResourcePackage(
      { resourceId: skill.resourceId, revision: renamed.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect('files' in afterRename && afterRename.files[0]?.path).toBe('SKILL.md');

    const newer = await service.saveResourcePackage(
      skill.resourceId,
      renamed.revision,
      { actor: 'local-owner', action: 'manage' },
      skillPackage('probe-skill-v2')
    );
    expect(newer.revision).toBe(4);
    const old = await service.readResourcePackage(
      { resourceId: skill.resourceId, revision: renamed.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect('files' in old && old.files[0]?.content).toContain('probe-skill');
    db.close();
  });

  it('does not trust legacy path/hash metadata and reports a missing body', async () => {
    const db = createDatabase();
    const service = makeService(db);
    const legacy = await service.createResource({
      kind: 'skill',
      name: 'legacy',
      configuration: { path: '/tmp/legacy', packageHash: 'sha256:legacy' }
    });
    expect(legacy.runnable).toBe(false);
    expect(legacy.missing).toContain('body');
    const role = await configuredRole(service, [
      { resourceId: legacy.resourceId, revision: legacy.revision }
    ]);
    expect(role.runnable).toBe(false);
    const resolved = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(resolved.settings.skills).toEqual([]);
    expect(resolved.missing).toContain(`resource:${legacy.resourceId}:body`);
    db.close();
  });

  it('rejects malformed packages, unsafe paths, damaged bytes and symlinks', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const skill = await service.createResource({ kind: 'skill', name: 'probe-skill' });
    await expect(
      service.saveResourcePackage(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        {
          format: 'workbench-skill-v1',
          files: [{ path: '../SKILL.md', encoding: 'utf8', content: 'x' }]
        }
      )
    ).rejects.toBeInstanceOf(Error);
    expect((await service.getResource({ resourceId: skill.resourceId })).revision).toBe(1);

    const saved = await service.saveResourcePackage(
      skill.resourceId,
      skill.revision,
      { actor: 'local-owner', action: 'manage' },
      skillPackage()
    );
    const row = db
      .prepare('SELECT commit_id FROM catalog_resource_revisions WHERE resource_id = ? AND revision = ?')
      .get(skill.resourceId, saved.revision) as { commit_id: string };
    const file = path.join(root, 'commits', row.commit_id, 'files', 'references', 'checklist.md');
    unlinkSync(file);
    await expect(
      service.readResourcePackage(
        { resourceId: skill.resourceId, revision: saved.revision },
        { actor: 'local-owner', action: 'manage' }
      )
    ).rejects.toMatchObject({ code: 'resource_package_damaged' });
    db.close();
  });

  it('rejects a symlink in a committed package tree', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const skill = await service.createResource({ kind: 'skill', name: 'symlink' });
    const saved = await service.saveResourcePackage(
      skill.resourceId,
      skill.revision,
      { actor: 'local-owner', action: 'manage' },
      skillPackage('symlink')
    );
    const row = db
      .prepare('SELECT commit_id FROM catalog_resource_revisions WHERE resource_id = ? AND revision = ?')
      .get(skill.resourceId, saved.revision) as { commit_id: string };
    const file = path.join(root, 'commits', row.commit_id, 'files', 'references', 'checklist.md');
    unlinkSync(file);
    symlinkSync('../SKILL.md', file);
    await expect(
      service.readResourcePackage(
        { resourceId: skill.resourceId, revision: saved.revision },
        { actor: 'local-owner', action: 'manage' }
      )
    ).rejects.toMatchObject({ code: 'resource_package_damaged' });
    db.close();
  });

  it('rejects a parent-directory symlink that preserves file bytes', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const skill = await service.createResource({ kind: 'skill', name: 'parent-symlink' });
    const saved = await service.saveResourcePackage(
      skill.resourceId,
      skill.revision,
      { actor: 'local-owner', action: 'manage' },
      skillPackage('parent-symlink')
    );
    const row = db
      .prepare('SELECT commit_id FROM catalog_resource_revisions WHERE resource_id = ? AND revision = ?')
      .get(skill.resourceId, saved.revision) as { commit_id: string };
    const inside = path.join(root, 'commits', row.commit_id, 'files', 'references');
    const outside = path.join(temporaryDirectory(), 'outside-references');
    renameSync(inside, outside);
    symlinkSync(outside, inside, 'dir');
    await expect(
      service.readResourcePackage(
        { resourceId: skill.resourceId, revision: saved.revision },
        { actor: 'local-owner', action: 'manage' }
      )
    ).rejects.toMatchObject({ code: 'resource_package_damaged' });
    db.close();
  });

  it('default-deny authorizes before writing or reading package bytes', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root, resourceAuthorizer: new DenyAllResourceAuthorizer() });
    const skill = await service.createResource({ kind: 'skill', name: 'denied' });
    await expect(
      service.saveResourcePackage(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        skillPackage()
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(existsSync(path.join(root, 'commits'))).toBe(false);
    expect((await service.getResource({ resourceId: skill.resourceId })).revision).toBe(1);
    db.close();
  });

  it('enforces shared/role ownership and captured role revisions', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const ownerRole = await configuredRole(service);
    const otherRole = await configuredRole(service);
    const owned = await service.createResource({
      kind: 'skill',
      name: 'owned',
      ownership: { kind: 'role', roleId: ownerRole.roleId }
    });
    const saved = await service.saveResourcePackage(
      owned.resourceId,
      owned.revision,
      { actor: 'local-owner', action: 'manage', roleId: ownerRole.roleId },
      skillPackage('owned')
    );
    await expect(
      service.saveResourcePackage(
        owned.resourceId,
        saved.revision,
        { actor: 'local-owner', action: 'manage', roleId: otherRole.roleId },
        skillPackage('owned')
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      service.readResourcePackage(
        { resourceId: owned.resourceId, revision: saved.revision },
        { actor: 'local-owner', action: 'manage', roleId: otherRole.roleId }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      service.createRole({
        name: 'Wrong owner',
        resources: [{ resourceId: owned.resourceId, revision: saved.revision }]
      })
    ).rejects.toMatchObject({ code: 'forbidden' });

    const bound = await service.updateRole(ownerRole.roleId, ownerRole.revision, {
      resources: [{ resourceId: owned.resourceId, revision: saved.revision }]
    });
    await service.updateRole(bound.roleId, bound.revision, { resources: [] });
    const context = {
      actor: 'local-owner' as const,
      action: 'execute' as const,
      runtimeId: RUNTIME_ID,
      scopeId: ownerRole.roleId,
      roleId: ownerRole.roleId,
      roleRevision: bound.revision,
      resourceRef: { resourceId: owned.resourceId, revision: saved.revision }
    };
    await expect(
      service.readResourcePackage(
        { resourceId: owned.resourceId, revision: saved.revision },
        context
      )
    ).resolves.toBeTruthy();
    await expect(
      service.readResourcePackage(
        { resourceId: owned.resourceId, revision: saved.revision },
        { ...context, roleRevision: bound.revision + 1 }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    db.close();
  });

  it('lets only one concurrent save win and preserves the winner package', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const skill = await service.createResource({ kind: 'skill', name: 'race' });
    const results = await Promise.allSettled([
      service.saveResourcePackage(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        skillPackage('race-a')
      ),
      service.saveResourcePackage(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        skillPackage('race-b')
      )
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
    const current = await service.getResource({ resourceId: skill.resourceId });
    expect(current.revision).toBe(2);
    const read = await service.readResourcePackage(
      { resourceId: skill.resourceId, revision: current.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect('files' in read).toBe(true);
    db.close();
  });

  it('keeps metadata usable without a resource root and rejects package body operations', async () => {
    const db = createDatabase();
    const service = makeService(db);
    const skill = await service.createResource({ kind: 'skill', name: 'metadata-only' });
    await expect(
      service.saveResourcePackage(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        skillPackage()
      )
    ).rejects.toMatchObject({ code: 'resource_store_unavailable' });
    await expect(
      service.readResourcePackage(
        { resourceId: skill.resourceId, revision: skill.revision },
        { actor: 'local-owner', action: 'manage' }
      )
    ).rejects.toMatchObject({ code: 'resource_store_unavailable' });
    db.close();
  });
});

describe('MCP definitions and credential usage', () => {
  it('keeps MCP secrets out of summaries and authorizes the exact captured binding', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const secrets = new FakeSecretStore();
    const service = makeService(db, { root, secrets });
    const credential = await service.createCredential({
      alias: 'MCP token',
      usage: 'mcp',
      secret: 'synthetic-mcp-secret'
    });
    const mcp = await service.createResource({ kind: 'mcp', name: 'probe-mcp' });
    const saved = await service.saveResourcePackage(
      mcp.resourceId,
      mcp.revision,
      { actor: 'local-owner', action: 'manage' },
      mcpDefinition(credential.credentialId)
    );
    expect(saved.package).toMatchObject({ format: 'workbench-mcp-v1', transport: 'stdio' });
    expect(JSON.stringify(saved)).not.toContain('server.mjs');
    expect(JSON.stringify(saved)).not.toContain('synthetic-mcp-secret');
    const readDefinition = await service.readResourcePackage(
      { resourceId: mcp.resourceId, revision: saved.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect('definition' in readDefinition && readDefinition.definition.environment?.TOKEN).toEqual({
      kind: 'secret',
      credentialId: credential.credentialId
    });
    const role = await configuredRole(service, [
      { resourceId: mcp.resourceId, revision: saved.revision }
    ]);
    const resolved = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(resolved.settings.mcp[0]).toMatchObject({
      resourceId: mcp.resourceId,
      revision: saved.revision,
      credentialIds: [credential.credentialId]
    });
    expect(resolved.settings.mcp[0]?.configurationHash).toMatch(/^sha256:/);

    const context = {
      actor: 'local-owner' as const,
      purpose: 'mcp' as const,
      scopeId: role.roleId,
      roleRevision: role.revision,
      resourceRef: { resourceId: mcp.resourceId, revision: saved.revision }
    };
    await expect(
      service.readSecret(context, { credentialId: credential.credentialId })
    ).resolves.toBe('synthetic-mcp-secret');
    expect(secrets.readCount).toBe(1);
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'execution', scopeId: role.roleId },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'credential_usage_mismatch' });
    expect(secrets.readCount).toBe(1);
    await expect(
      service.readSecret(
        { ...context, resourceRef: { resourceId: mcp.resourceId, revision: 1 } },
        { credentialId: credential.credentialId }
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    db.close();
  });

  it('keeps model credentials separate and preserves usage across rotation', async () => {
    const db = createDatabase();
    const service = makeService(db);
    const model = await service.createCredential({
      alias: 'Model key',
      secret: 'synthetic-model-secret'
    });
    expect(model.usage).toBe('model-provider');
    const rotated = await service.setCredentialSecret(
      model.credentialId,
      model.version,
      'synthetic-model-secret-2'
    );
    expect(rotated.usage).toBe('model-provider');
    await expect(
      service.readSecret(
        { actor: 'local-owner', purpose: 'mcp', scopeId: model.credentialId },
        { credentialId: model.credentialId }
      )
    ).rejects.toMatchObject({ code: 'credential_usage_mismatch' });
    expect((await service.listCredentials()).find((item) => item.credentialId === model.credentialId)?.usage).toBe(
      'model-provider'
    );
    db.close();
  });
});

describe('resource archive resolution', () => {
  it('does not emit a new execution pin for an archived bound resource', async () => {
    const db = createDatabase();
    const root = path.join(temporaryDirectory(), 'catalog-resources');
    const service = makeService(db, { root });
    const mcp = await service.createResource({ kind: 'mcp', name: 'archived-mcp' });
    const saved = await service.saveResourcePackage(
      mcp.resourceId,
      mcp.revision,
      { actor: 'local-owner', action: 'manage' },
      mcpDefinition()
    );
    const role = await configuredRole(service, [
      { resourceId: mcp.resourceId, revision: saved.revision }
    ]);
    const before = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(before.runnable).toBe(true);
    expect(before.settings.mcp).toHaveLength(1);
    await service.archiveResource(mcp.resourceId, saved.revision);
    const after = await service.resolveExecution({
      roleRef: { roleId: role.roleId, revision: role.revision }
    });
    expect(after.runnable).toBe(false);
    expect(after.settings.mcp).toEqual([]);
    expect(after.missing).toContain(`resource:${mcp.resourceId}:archived`);
    db.close();
  });
});

describe('migration compatibility', () => {
  it('defaults old resources to shared and old credentials to model-provider', () => {
    const db = new Database(':memory:');
    for (const statement of catalogMigrations[0]!.statements) db.exec(statement);
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO catalog_resources (resource_id, current_revision, archived, created_at, updated_at) VALUES (?, 1, 0, ?, ?)'
    ).run('00000000-0000-4000-8000-000000000001', now, now);
    db.prepare(
      'INSERT INTO catalog_resource_revisions (resource_id, revision, kind, name, description, configuration_json, created_at) VALUES (?, 1, ?, ?, ?, ?, ?)'
    ).run('00000000-0000-4000-8000-000000000001', 'skill', 'old', '', '{}', now);
    db.prepare(
      'INSERT INTO catalog_credentials (credential_id, version, alias, source, status, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?)'
    ).run('00000000-0000-4000-8000-000000000002', 'old', 'macos_keychain', 'active', now, now);
    for (const statement of catalogMigrations[1]!.statements) db.exec(statement);
    expect(
      db.prepare('SELECT owner_kind, owner_role_id FROM catalog_resources WHERE resource_id = ?').get(
        '00000000-0000-4000-8000-000000000001'
      )
    ).toEqual({ owner_kind: 'shared', owner_role_id: null });
    expect(
      db.prepare('SELECT usage FROM catalog_credentials WHERE credential_id = ?').get(
        '00000000-0000-4000-8000-000000000002'
      )
    ).toEqual({ usage: 'model-provider' });
    db.close();
  });
});
