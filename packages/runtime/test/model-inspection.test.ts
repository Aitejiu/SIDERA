import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  SECRET,
  SECRET_ENV_NAME,
  createFakeNativeServer,
  temporaryDirectory,
  workspace
} from './native-fixtures.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function secretReader(): RuntimeSecretReader & { readonly calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async (_context, credentialId: string) => ({
    credentialId,
    version: 7,
    value: SECRET
  }));
  return { calls, read: calls as RuntimeSecretReader['read'] };
}

function runtime(
  root: string,
  spawner: FakeSpawner,
  server: ReturnType<typeof createFakeNativeServer>,
  options: {
    readonly authorizer?: RuntimeAuthorizer;
    readonly reader?: RuntimeSecretReader;
    readonly metadataTimeoutMs?: number;
    readonly metadataPollIntervalMs?: number;
  } = {}
) {
  const db = database();
  let nextPort = spawner.portBase;
  const module = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader: options.reader ?? secretReader(),
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => nextPort++,
    fetchImpl: server.fetchImpl,
    ...(options.metadataTimeoutMs === undefined ? {} : { metadataTimeoutMs: options.metadataTimeoutMs }),
    ...(options.metadataPollIntervalMs === undefined
      ? {}
      : { metadataPollIntervalMs: options.metadataPollIntervalMs })
  });
  return { module, db };
}

async function register(module: ReturnType<typeof createRuntimeModule>): Promise<string> {
  return (await module.installations.register({ executablePath: '/tmp/opencode-inspection' }))
    .runtimeId;
}

function inspectionConfig(root: string): Record<string, any> {
  const found = (function walk(directory: string): string | undefined {
    for (const name of readdirSync(directory)) {
      const full = path.join(directory, name);
      if (statSync(full).isDirectory()) {
        const nested = walk(full);
        if (nested !== undefined) return nested;
      } else if (name === 'opencode.jsonc') {
        return full;
      }
    }
    return undefined;
  })(root);
  if (found === undefined) throw new Error('inspection config missing');
  return JSON.parse(readFileSync(found, 'utf8'));
}

describe('W07 A1 model inspection', () => {
  it('returns an observed multi-provider snapshot with no credential read and no Session', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: () => [
        { id: 'opencode-go', canonical: 'opencode-go', name: 'OpenCode Go', activation: 'enabled' },
        { id: 'other-provider', name: 'Other', activation: 'disabled' }
      ],
      models: () => [
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          variants: [{ id: 'low' }, { id: 'max' }],
          status: 'active',
          enabled: true
        },
        {
          providerID: 'other-provider',
          id: 'other-model',
          name: 'Other Model',
          variants: [],
          status: 'beta',
          enabled: false
        }
      ]
    });
    const reader = secretReader();
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);

    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID
    });

    expect(result).toMatchObject({
      contractVersion: 'workbench.v1',
      runtimeId,
      status: 'observed',
      providers: [
        { providerId: 'opencode-go', canonicalProviderId: 'opencode-go', name: 'OpenCode Go' },
        { providerId: 'other-provider', name: 'Other', activation: 'disabled' }
      ],
      models: [
        {
          providerId: 'opencode-go',
          modelId: 'deepseek-v4.1-flash',
          variants: ['low', 'max'],
          enabled: true,
          nativeStatus: 'active'
        },
        {
          providerId: 'other-provider',
          modelId: 'other-model',
          enabled: false,
          nativeStatus: 'beta'
        }
      ]
    });
    expect(result.selection).toBeUndefined();
    expect(reader.calls).not.toHaveBeenCalled();
    expect(server.posts).toBe(0);
    expect(server.requests.every((request) => !request.includes('/api/session'))).toBe(true);
    expect(spawner.count).toBe(1);
    expect(spawner.envs[0]?.[SECRET_ENV_NAME]).toBeUndefined();
    const config = inspectionConfig(root);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    await run.module.close();
    expect(spawner.children.every((child) => child.killed && child.exited)).toBe(true);
    run.db.close();
  });

  it('reads only the selected credential and maps the inspection alias back to the requested provider', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) =>
        base.map((provider) => ({
          ...provider,
          canonical: 'opencode-go',
          name: 'OpenCode Go',
          activation: 'enabled'
        })),
      models: (base, { config }) => {
        const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
        return [
          ...base,
          {
            providerID: alias,
            canonical: 'opencode-go',
            id: 'deepseek-v4.1-flash',
            modelID: 'deepseek-v4.1-flash',
            variants: [{ id: 'low' }, { id: 'max' }],
            status: 'active',
            enabled: true
          }
        ];
      }
    });
    const reader = secretReader();
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);

    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      credentialId: CREDENTIAL_ID,
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    });

    expect(reader.calls).toHaveBeenCalledTimes(1);
    expect(reader.calls.mock.calls[0]?.[0]).toMatchObject({
      purpose: 'credential-check',
      scopeId: SCOPE_ID
    });
    expect(result.selection).toEqual({
      requestedModel: {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      },
      status: 'matched'
    });
    expect(result.models.every((model) => model.providerId === 'opencode-go')).toBe(true);
    expect(spawner.envs[0]?.[SECRET_ENV_NAME]).toBe(SECRET);
    const config = inspectionConfig(root);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    for (const secretValue of [SECRET]) {
      expect(JSON.stringify(config)).not.toContain(secretValue);
    }
    expect(server.posts).toBe(0);
    await run.module.close();
    run.db.close();
  });

  it('returns mismatch/unverified selection states and validates field dependencies', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: () => [
        { id: 'opencode-go', canonical: 'opencode-go', name: 'Go', activation: 'enabled' }
      ],
      models: () => [
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ]
    });
    const reader = secretReader();
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);

    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        credentialId: CREDENTIAL_ID
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        modelId: 'deepseek-v4.1-flash'
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        variant: 'max'
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'owned-generated-alias'
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

    const mismatch = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'high'
    });
    expect(mismatch.selection).toMatchObject({
      status: 'mismatch',
      reasonCode: 'variant_not_observed'
    });
    expect(reader.calls).not.toHaveBeenCalled();
    expect(spawner.count).toBe(1);
    await run.module.close();
    run.db.close();
  });

  it('returns unconfirmed when the metadata endpoints fail and leaves no owned process', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: () => {
        throw new Error('provider unavailable');
      },
      models: () => {
        throw new Error('model unavailable');
      }
    });
    const run = runtime(root, spawner, server, { metadataTimeoutMs: 80, metadataPollIntervalMs: 5 });
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash'
    });
    expect(result).toMatchObject({
      status: 'unconfirmed',
      providers: [],
      models: [],
      selection: { status: 'unverified', reasonCode: 'metadata_unconfirmed' }
    });
    await run.module.close();
    expect(spawner.children.every((child) => child.killed && child.exited)).toBe(true);
    run.db.close();
  });

  it('does not spawn when the selected credential read fails', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const reader: RuntimeSecretReader = {
      async read() {
        throw new RuntimeModuleError('credential_store_locked', 'locked', 'secret_service_locked');
      }
    };
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);
    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        credentialId: CREDENTIAL_ID
      })
    ).rejects.toMatchObject({ reasonCode: 'secret_service_locked' });
    expect(spawner.count).toBe(0);
    run.db.close();
  });

  it('does not read a credential or spawn when authorization is denied', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const reader = secretReader();
    const deny: RuntimeAuthorizer = {
      authorize: () => {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'denied',
          'model_inspection_denied'
        );
      }
    };
    const run = runtime(root, spawner, server, { authorizer: deny, reader });
    const runtimeId = await register(run.module);
    await expect(
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        credentialId: CREDENTIAL_ID
      })
    ).rejects.toMatchObject({ reasonCode: 'model_inspection_denied' });
    expect(reader.calls).not.toHaveBeenCalled();
    expect(spawner.count).toBe(0);
    run.db.close();
  });

  it('uses the configured workspace and exposes no native alias as a public provider', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const target = workspace(root, 'target');
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) => base,
      models: (base, { config }) => {
        const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
        return [
          ...base,
          {
            providerID: alias,
            canonical: 'opencode-go',
            id: 'deepseek-v4.1-flash',
            modelID: 'deepseek-v4.1-flash',
            variants: [{ id: 'max' }],
            status: 'active',
            enabled: true
          }
        ];
      }
    });
    const run = runtime(root, spawner, server);
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: target,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash'
    });
    expect(result.providers.map((provider) => provider.providerId)).toEqual(['opencode-go']);
    expect(result.models.map((model) => model.providerId)).toEqual(['opencode-go']);
    expect(JSON.stringify(result)).not.toContain('inspect-');
    await run.module.close();
    run.db.close();
  });

  it('M01 red: different credential refs with the same version must not share a child or env', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) => base,
      models: (base, { config }) => {
        const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
        return [
          ...base,
          {
            providerID: alias,
            id: 'deepseek-v4.1-flash',
            variants: [{ id: 'max' }],
            status: 'active',
            enabled: true
          }
        ];
      }
    });
    const calls: Array<{ id: string; value: string }> = [];
    const reader: RuntimeSecretReader = {
      async read(_context, credentialId) {
        const value = credentialId === '44444444-4444-4444-8444-444444444444'
          ? 'synthetic-secret-a'
          : 'synthetic-secret-b';
        calls.push({ id: credentialId, value });
        return { credentialId, version: 2, value };
      }
    };
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);
    const base = {
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    };
    const [first, second] = await Promise.all([
      run.module.models.inspect({ ...base, credentialId: '44444444-4444-4444-8444-444444444444' }),
      run.module.models.inspect({ ...base, credentialId: '55555555-5555-4555-8555-555555555555' })
    ]);
    expect(first.selection?.status).toBe('matched');
    expect(second.selection?.status).toBe('matched');
    expect(calls).toHaveLength(2);
    expect(spawner.count).toBe(2);
    expect(spawner.envs.map((env) => env[SECRET_ENV_NAME]).sort()).toEqual([
      'synthetic-secret-a',
      'synthetic-secret-b'
    ]);
    expect(JSON.stringify(first)).not.toContain('synthetic-secret-a');
    expect(JSON.stringify(second)).not.toContain('synthetic-secret-b');
    await run.module.close();
    run.db.close();
  });

  it('M02 red: a Native canonical conflict is never matched from the request', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) =>
        base.map((provider) => ({
          ...provider,
          canonical: 'other-provider',
          name: 'Other',
          activation: 'enabled'
        })),
      models: (base, { config }) => [
        ...base,
        {
          providerID: String(Object.keys(config.providers ?? {})[0] ?? ''),
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ]
    });
    const run = runtime(root, spawner, server);
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    });
    expect(result.selection?.status).toBe('mismatch');
    expect(result.selection?.reasonCode).toBe('canonical_mismatch');
    await run.module.close();
    run.db.close();
  });

  it('M02 red: missing canonical evidence is unverified, not matched or filled from the request', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) => base.map(({ canonical: _canonical, ...provider }) => provider),
      models: (base, { config }) => [
        {
          providerID: String(Object.keys(config.providers ?? {})[0] ?? ''),
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ]
    });
    const run = runtime(root, spawner, server);
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    });
    expect(result.selection?.status).toBe('unverified');
    expect(result.selection?.reasonCode).toBe('canonical_unverified');
    await run.module.close();
    run.db.close();
  });

  it('M03 red: a cold empty snapshot waits bounded and converges to matched', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    let modelCalls = 0;
    const server = createFakeNativeServer(root, spawner, {
      providers: () => [
        { id: 'opencode-go', canonical: 'opencode-go', name: 'Go', activation: 'enabled' }
      ],
      models: () => {
        modelCalls += 1;
        return modelCalls === 1
          ? []
          : [
              {
                providerID: 'opencode-go',
                id: 'deepseek-v4.1-flash',
                variants: [{ id: 'max' }],
                status: 'active',
                enabled: true
              }
            ];
      }
    });
    const run = runtime(root, spawner, server, { metadataTimeoutMs: 500, metadataPollIntervalMs: 10 });
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    });
    expect(result.selection?.status).toBe('matched');
    expect(modelCalls).toBeGreaterThanOrEqual(2);
    await run.module.close();
    run.db.close();
  });

  it('M03 red: an expired cold snapshot is unverified, not mismatch', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: () => [
        { id: 'opencode-go', canonical: 'opencode-go', name: 'Go', activation: 'enabled' }
      ],
      models: () => []
    });
    const run = runtime(root, spawner, server, { metadataTimeoutMs: 80, metadataPollIntervalMs: 5 });
    const runtimeId = await register(run.module);
    const result = await run.module.models.inspect({
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash'
    });
    expect(result.selection?.status).toBe('unverified');
    expect(result.selection?.reasonCode).toBe('metadata_unconfirmed');
    await run.module.close();
    run.db.close();
  });

  it('shares a selected credential ref/version for concurrent identical inspections', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: (base) => base,
      models: (base, { config }) => [
        ...base,
        {
          providerID: String(Object.keys(config.providers ?? {})[0] ?? ''),
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ]
    });
    const reader = secretReader();
    const run = runtime(root, spawner, server, { reader });
    const runtimeId = await register(run.module);
    const request = {
      runtimeId,
      workspaceDirectory: root,
      scopeId: SCOPE_ID,
      providerId: 'opencode-go',
      credentialId: CREDENTIAL_ID,
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    };
    const [first, second] = await Promise.all([
      run.module.models.inspect(request),
      run.module.models.inspect(request)
    ]);
    expect(first.selection?.status).toBe('matched');
    expect(second.selection?.status).toBe('matched');
    expect(spawner.count).toBe(1);
    expect(reader.calls).toHaveBeenCalledTimes(2);
    expect(spawner.envs[0]?.[SECRET_ENV_NAME]).toBe(SECRET);
    await run.module.close();
    run.db.close();
  });

  it('shares one inspected process for identical concurrent requests and releases it after both', async () => {
    const root = temporaryDirectory('workbench-w07-inspect-');
    roots.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      providers: () => [
        { id: 'opencode-go', canonical: 'opencode-go', name: 'Go', activation: 'enabled' }
      ],
      models: () => [
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ]
    });
    const run = runtime(root, spawner, server);
    const runtimeId = await register(run.module);
    const [first, second] = await Promise.all([
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID
      }),
      run.module.models.inspect({
        runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID
      })
    ]);
    expect(first.status).toBe('observed');
    expect(second.status).toBe('observed');
    expect(spawner.count).toBe(1);
    await run.module.close();
    expect(spawner.children.every((child) => child.killed && child.exited)).toBe(true);
    run.db.close();
  });
});
