import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CredentialRef, SecretStore } from '@workbench/catalog';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000bb';
const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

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

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-catalog-api-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function createApp(
  dataDir: string,
  secretStore: SecretStore,
  runtimeAdapters = [
    {
      descriptor: {
        runtimeId: RUNTIME_ID,
        kind: 'opencode',
        displayName: 'Fake OpenCode',
        capabilities: {}
      }
    }
  ]
): Promise<WorkbenchApp> {
  const app = await createWorkbenchApp({ dataDir, catalogSecretStore: secretStore, runtimeAdapters });
  openApps.push(app);
  return app;
}

interface InjectOptions {
  readonly payload?: unknown;
  readonly headers?: Record<string, string>;
}

function inject(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  options: InjectOptions = {}
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(options.payload === undefined
      ? {}
      : { payload: typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload) })
  });
}

afterEach(async () => {
  for (const app of openApps.splice(0)) await app.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('catalog HTTP API', () => {
  it('manages configs, roles, revisions, resolution and archive through HTTP', async () => {
    const dataDir = temporaryDirectory();
    const secretStore = new FakeSecretStore();
    const workbench = await createApp(dataDir, secretStore);

    const configResponse = await inject(workbench, 'POST', '/api/runtime-configs', {
      payload: {
        name: 'OpenCode Go',
        runtimeId: RUNTIME_ID,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
      }
    });
    expect(configResponse.statusCode).toBe(201);
    const config = configResponse.json().data;
    expect(config.runnable).toBe(true);

    const skillResponse = await inject(workbench, 'POST', '/api/resources', {
      payload: {
        kind: 'skill',
        name: 'probe-skill'
      }
    });
    expect(skillResponse.statusCode).toBe(201);
    const skill = skillResponse.json().data;
    const packageResponse = await inject(
      workbench,
      'PUT',
      `/api/resources/${skill.resourceId}/package`,
      {
        payload: {
          expectedRevision: skill.revision,
          package: {
            format: 'workbench-skill-v1',
            files: [
              {
                path: 'SKILL.md',
                encoding: 'utf8',
                content: '---\nname: probe-skill\ndescription: Probe skill.\n---\n'
              }
            ]
          }
        }
      }
    );
    expect(packageResponse.statusCode).toBe(200);
    const savedSkill = packageResponse.json().data;
    expect(savedSkill.runnable).toBe(true);
    expect(savedSkill.package.format).toBe('workbench-skill-v1');
    expect(JSON.stringify(savedSkill)).not.toContain('Probe skill.');
    const readPackage = await inject(
      workbench,
      'GET',
      `/api/resources/${skill.resourceId}/package?revision=${savedSkill.revision}`
    );
    expect(readPackage.statusCode).toBe(200);
    expect(readPackage.json().data.files[0].path).toBe('SKILL.md');

    const roleResponse = await inject(workbench, 'POST', '/api/roles', {
      payload: {
        name: 'Developer',
        description: 'first',
        instructions: 'do the work',
        runtimeConfigId: config.runtimeConfigId,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'high' },
        thinking: { variant: 'high' },
        resources: [{ resourceId: skill.resourceId, revision: savedSkill.revision }]
      }
    });
    expect(roleResponse.statusCode).toBe(201);
    const role = roleResponse.json().data;
    expect(role.runnable).toBe(true);
    expect(role.missing).toEqual([]);

    const secondRoleResponse = await inject(workbench, 'POST', '/api/roles', {
      payload: {
        name: 'Researcher',
        instructions: 'research',
        runtimeConfigId: config.runtimeConfigId
      }
    });
    expect(secondRoleResponse.statusCode).toBe(201);

    const updateResponse = await inject(
      workbench,
      'PATCH',
      `/api/roles/${role.roleId}`,
      { payload: { expectedRevision: 1, description: 'second' } }
    );
    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json().data.revision).toBe(2);
    expect(updateResponse.json().data.description).toBe('second');

    const oldRevisionResponse = await inject(
      workbench,
      'GET',
      `/api/roles/${role.roleId}?revision=1`
    );
    expect(oldRevisionResponse.statusCode).toBe(200);
    expect(oldRevisionResponse.json().data.description).toBe('first');

    const conflictResponse = await inject(
      workbench,
      'PATCH',
      `/api/roles/${role.roleId}`,
      { payload: { expectedRevision: 1, description: 'stale' } }
    );
    expect(conflictResponse.statusCode).toBe(409);
    expect(conflictResponse.json()).toMatchObject({
      error: 'revision_conflict',
      details: { expectedRevision: 1, currentRevision: 2 }
    });

    const resolvedResponse = await inject(
      workbench,
      'POST',
      `/api/roles/${role.roleId}/resolve`,
      { payload: { revision: 2 } }
    );
    expect(resolvedResponse.statusCode).toBe(200);
    const resolved = resolvedResponse.json().data;
    expect(resolved.role.revision).toBe(2);
    expect(resolved.runtimeId).toBe(config.runtimeId);
    expect(resolved.fieldSources.model).toBe('role');
    expect(resolved.settings.skills).toHaveLength(1);
    expect(resolved.scopeId).toBe(role.roleId);

    const controlResponse = await inject(
      workbench,
      'POST',
      `/api/roles/${role.roleId}/resolve`,
      {
        payload: {
          revision: 2,
          control: {
            model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'low' }
          },
          overrides: { thinking: { variant: 'low' } }
        }
      }
    );
    expect(controlResponse.json().data.fieldSources).toMatchObject({
      model: 'control',
      thinking: 'chat-override'
    });

    const unknownArchive = await inject(workbench, 'POST', `/api/roles/${role.roleId}/archive`, {
      payload: { expectedRevision: 2, unexpected: true }
    });
    expect(unknownArchive.statusCode).toBe(400);
    expect((await inject(workbench, 'GET', `/api/roles/${role.roleId}`)).json().data.archived).toBe(
      false
    );

    const unknownConfigArchive = await inject(
      workbench,
      'POST',
      `/api/runtime-configs/${config.runtimeConfigId}/archive`,
      { payload: { expectedRevision: 1, unexpected: true } }
    );
    expect(unknownConfigArchive.statusCode).toBe(400);
    expect(
      (await inject(workbench, 'GET', `/api/runtime-configs/${config.runtimeConfigId}`)).json().data
        .archived
    ).toBe(false);

    const unknownResourceArchive = await inject(
      workbench,
      'POST',
      `/api/resources/${skill.resourceId}/archive`,
      { payload: { expectedRevision: 1, unexpected: true } }
    );
    expect(unknownResourceArchive.statusCode).toBe(400);
    expect(
      (await inject(workbench, 'GET', `/api/resources/${skill.resourceId}`)).json().data.archived
    ).toBe(false);

    const archiveResponse = await inject(workbench, 'POST', `/api/roles/${role.roleId}/archive`, {
      payload: { expectedRevision: 2 }
    });
    expect(archiveResponse.statusCode).toBe(200);
    expect(archiveResponse.json().data.archived).toBe(true);

    const currentList = await inject(workbench, 'GET', '/api/roles');
    expect(currentList.json().data.map((item: { roleId: string }) => item.roleId)).not.toContain(
      role.roleId
    );
    const archivedList = await inject(workbench, 'GET', '/api/roles?includeArchived=true');
    expect(
      archivedList.json().data.map((item: { roleId: string }) => item.roleId)
    ).toContain(role.roleId);

    await workbench.close();
    openApps.splice(openApps.indexOf(workbench), 1);
    const restarted = await createApp(dataDir, secretStore);
    const restored = await inject(restarted, 'GET', `/api/roles/${secondRoleResponse.json().data.roleId}`);
    expect(restored.statusCode).toBe(200);
    expect(restored.json().data.name).toBe('Researcher');
  });

  it('clears optional overrides with explicit null over HTTP', async () => {
    const workbench = await createApp(temporaryDirectory(), new FakeSecretStore());
    const configResponse = await inject(workbench, 'POST', '/api/runtime-configs', {
      payload: {
        name: 'Config',
        runtimeId: RUNTIME_ID,
        model: { providerId: 'p', modelId: 'config-model' },
        nativeDefaults: { model: { providerId: 'p', modelId: 'native-model' } }
      }
    });
    const config = configResponse.json().data;
    const roleResponse = await inject(workbench, 'POST', '/api/roles', {
      payload: {
        name: 'Role',
        instructions: 'keep instructions',
        runtimeConfigId: config.runtimeConfigId,
        model: { providerId: 'p', modelId: 'role-model' },
        thinking: { variant: 'high' }
      }
    });
    const role = roleResponse.json().data;

    const clearedModel = await inject(workbench, 'PATCH', `/api/roles/${role.roleId}`, {
      payload: { expectedRevision: 1, model: null }
    });
    expect(clearedModel.statusCode).toBe(200);
    expect(clearedModel.json().data.model).toBeUndefined();
    expect(clearedModel.json().data.thinking).toEqual({ variant: 'high' });
    expect(clearedModel.json().data.instructions).toBe('keep instructions');

    const clearedAll = await inject(workbench, 'PATCH', `/api/roles/${role.roleId}`, {
      payload: { expectedRevision: 2, thinking: null, runtimeConfigId: null }
    });
    expect(clearedAll.statusCode).toBe(200);
    expect(clearedAll.json().data.runtimeConfigId).toBeUndefined();
    expect(clearedAll.json().data.thinking).toBeUndefined();
    expect(clearedAll.json().data.model).toBeUndefined();
    expect(clearedAll.json().data.missing).toEqual(expect.arrayContaining(['runtime-config']));

    const clearedConfig = await inject(
      workbench,
      'PATCH',
      `/api/runtime-configs/${config.runtimeConfigId}`,
      { payload: { expectedRevision: 1, model: null, nativeDefaults: null, runtimeId: null } }
    );
    expect(clearedConfig.statusCode).toBe(200);
    expect(clearedConfig.json().data.model).toBeUndefined();
    expect(clearedConfig.json().data.nativeDefaults).toBeUndefined();
    expect(clearedConfig.json().data.runtimeId).toBeUndefined();
  });

  it('keeps raw secrets out of HTTP responses and SQLite', async () => {
    const dataDir = temporaryDirectory();
    const secretStore = new FakeSecretStore();
    const workbench = await createApp(dataDir, secretStore);

    const createResponse = await inject(workbench, 'POST', '/api/credentials', {
      payload: {
        alias: 'Go route',
        source: 'macos_keychain',
        secret: 'sk-w03-api-secret'
      }
    });
    expect(createResponse.statusCode).toBe(201);
    const credential = createResponse.json().data;
    expect(JSON.stringify(credential)).not.toContain('sk-w03-api-secret');
    expect(secretStore.values.get(credential.credentialId)).toBe('sk-w03-api-secret');

    const listResponse = await inject(workbench, 'GET', '/api/credentials');
    expect(JSON.stringify(listResponse.json())).not.toContain('sk-w03-api-secret');

    const rotateResponse = await inject(
      workbench,
      'PUT',
      `/api/credentials/${credential.credentialId}/secret`,
      { payload: { expectedVersion: credential.version, secret: 'sk-w03-api-rotated' } }
    );
    expect(rotateResponse.statusCode).toBe(200);
    expect(rotateResponse.json().data.version).toBe(4);
    expect(JSON.stringify(rotateResponse.json())).not.toContain('sk-w03-api-rotated');

    const tables = workbench.database.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const table of tables) {
      expect(JSON.stringify(workbench.database.db.prepare(`SELECT * FROM "${table.name}"`).all())).not.toContain(
        'sk-w03-api'
      );
    }

    const revokeResponse = await inject(
      workbench,
      'POST',
      `/api/credentials/${credential.credentialId}/revoke`,
      { payload: { expectedVersion: 4 } }
    );
    expect(revokeResponse.statusCode).toBe(200);
    expect(revokeResponse.json().data.status).toBe('revoked');
    const afterRevoke = await inject(workbench, 'GET', '/api/credentials');
    expect(afterRevoke.json().data).toHaveLength(0);
    const includeRevoked = await inject(workbench, 'GET', '/api/credentials?includeRevoked=true');
    expect(includeRevoked.json().data).toHaveLength(1);
  });

  it('rejects a credential source the host did not select without touching the vault', async () => {
    const secretStore = new FakeSecretStore();
    const workbench = await createApp(temporaryDirectory(), secretStore);
    const response = await inject(workbench, 'POST', '/api/credentials', {
      payload: {
        alias: 'Wrong source',
        source: 'linux_secret_service',
        secret: 'fake-wrong-source'
      }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: 'credential_source_unavailable',
      reasonCode: 'credential_source_mismatch'
    });
    expect(secretStore.values.size).toBe(0);
    expect((await inject(workbench, 'GET', '/api/credentials')).json().data).toHaveLength(0);
  });

  it('does not write raw secrets into request logs', async () => {
    const logs: string[] = [];
    const store = new FakeSecretStore();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      catalogSecretStore: store,
      logger: { level: 'info', stream: { write: (line: string) => logs.push(line) } }
    });
    openApps.push(workbench);

    const secret = 'sk-w03-log-secret';
    const response = await inject(workbench, 'POST', '/api/credentials', {
      payload: { alias: 'Log check', secret }
    });
    expect(response.statusCode).toBe(201);
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('rejects non-local writes, non-JSON writes, malformed JSON and unknown fields', async () => {
    const workbench = await createApp(temporaryDirectory(), new FakeSecretStore());

    const badHost = await inject(workbench, 'POST', '/api/roles', {
      payload: {},
      headers: { host: 'evil.example' }
    });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.json().error).toBe('forbidden_host');

    const badOrigin = await inject(workbench, 'POST', '/api/roles', {
      payload: {},
      headers: { origin: 'https://evil.example' }
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json().error).toBe('forbidden_origin');

    const wrongMedia = await inject(workbench, 'POST', '/api/roles', {
      payload: '{}',
      headers: { 'content-type': 'text/plain' }
    });
    expect(wrongMedia.statusCode).toBe(415);

    const malformed = await inject(workbench, 'POST', '/api/roles', {
      payload: '{"name":'
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error).toBe('invalid_json');

    const unknown = await inject(workbench, 'POST', '/api/roles', {
      payload: { name: 'x', unknown: true }
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toBe('invalid_request');

    const getWithBadHost = await inject(workbench, 'GET', '/api/roles', {
      headers: { host: 'evil.example' }
    });
    expect(getWithBadHost.statusCode).toBe(200);
  });

  it('serves authorized role-owned packages and isolates the 4MiB package body limit', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createApp(dataDir, new FakeSecretStore());
    const owner = await inject(workbench, 'POST', '/api/roles', {
      payload: { name: 'Owner role', instructions: 'owner' }
    });
    const other = await inject(workbench, 'POST', '/api/roles', {
      payload: { name: 'Other role', instructions: 'other' }
    });
    const skill = await inject(workbench, 'POST', '/api/resources', {
      payload: {
        kind: 'skill',
        name: 'owned-skill',
        ownership: { kind: 'role', roleId: owner.json().data.roleId }
      }
    });
    const saved = await inject(workbench, 'PUT', `/api/resources/${skill.json().data.resourceId}/package`, {
      payload: {
        expectedRevision: 1,
        roleId: owner.json().data.roleId,
        package: {
          format: 'workbench-skill-v1',
          files: [
            {
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '---\nname: owned-skill\ndescription: Owned package.\n---\n'
            }
          ]
        }
      }
    });
    expect(saved.statusCode).toBe(200);
    const read = await inject(
      workbench,
      'GET',
      `/api/resources/${skill.json().data.resourceId}/package?revision=2&roleId=${owner.json().data.roleId}`
    );
    expect(read.statusCode).toBe(200);
    const denied = await inject(
      workbench,
      'GET',
      `/api/resources/${skill.json().data.resourceId}/package?revision=2&roleId=${other.json().data.roleId}`
    );
    expect(denied.statusCode).toBe(403);

    const large = await inject(workbench, 'POST', '/api/resources', {
      payload: { kind: 'skill', name: 'large-skill' }
    });
    const largeFiles = Array.from({ length: 5 }, (_, index) => ({
      path: `references/large-${index}.md`,
      encoding: 'utf8',
      content: 'x'.repeat(220_000)
    }));
    const largeSaved = await inject(
      workbench,
      'PUT',
      `/api/resources/${large.json().data.resourceId}/package`,
      {
        payload: {
          expectedRevision: 1,
          package: {
            format: 'workbench-skill-v1',
            files: [
              {
                path: 'SKILL.md',
                encoding: 'utf8',
                content: '---\nname: large-skill\ndescription: Large package.\n---\n'
              },
              ...largeFiles
            ]
          }
        }
      }
    );
    expect(largeSaved.statusCode).toBe(200);
  });

});
