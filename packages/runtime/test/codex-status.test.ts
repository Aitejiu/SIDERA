import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';

const directories: string[] = [];
function temp(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-codex-status-'));
  directories.push(directory);
  return directory;
}

function store(kind = 'codex'): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: '11111111-1111-4111-8111-111111111111',
    kind,
    executablePath: '/opt/codex',
    version: 'v0.170.0',
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function mockAdapter(overrides: Partial<OarRuntimeAdapter> = {}): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '0.170.0'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => ({ kind: 'logged_in' as const, source: 'codex app-server' })),
    providers: vi.fn(async () => undefined),
    listModels: vi.fn(async () => ({
      kind: 'ok' as const,
      models: [
        {
          id: 'gpt-6.2-sol',
          displayName: 'GPT-6.2 Sol',
          defaultEffort: 'low',
          effortLevels: ['low', 'high'],
          default: true
        },
        {
          id: 'hidden-model',
          displayName: 'Hidden',
          disabled: 'hidden'
        }
      ]
    })),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('Codex installation identity', () => {
  it('registers Codex with truthful OAR-2 capabilities and rejects an unknown kind', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(temp(), 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      probeVersion: async () => 'v0.170.0'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      expect(installation.kind).toBe('codex');
      expect(installation.version).toBe('v0.170.0');
      expect(installation.brand?.name).toBe('Codex');
      expect(installation.capabilities).toMatchObject({
        metadata: { status: 'supported' },
        session: { status: 'supported', reasonCode: 'oar-session' },
        execution: { status: 'supported', reasonCode: 'oar-execution' },
        move: { status: 'supported', reasonCode: 'oar_cross_cwd_resume' },
        approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions' },
        resources: { status: 'supported', reasonCode: 'oar_mcp_transports' }
      });
      await expect(
        runtime.installations.register({ executablePath: '/opt/other', kind: 'unknown-runtime' })
      ).rejects.toMatchObject({ reasonCode: 'unsupported_runtime_kind' });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('Codex OAR native account metadata', () => {
  it('reads typed account presence, live per-model effort catalog, and sanitized quota usage without leaking PII', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const adapter = mockAdapter({
      accountUsage: vi.fn(async () => ({
        kind: 'available' as const,
        email: 'secret@example.invalid',
        displayName: 'Private Owner',
        plan: 'pro',
        rateLimited: false,
        windows: [
          {
            id: 'primary',
            label: '5h window',
            usedRatio: 0.42,
            resetsAt: '2026-12-03T18:00:00.000Z' as never,
            durationMs: 18_000_000
          }
        ]
      }))
    });
    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      oarAdapter: adapter
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(status.nativeStore).toEqual({ status: 'ready' });
    expect(status.brand?.name).toBe('Codex');
    expect(status.auth).toEqual({
      providerId: 'openai',
      status: 'present',
      reasonCode: 'native_account_present'
    });
    expect(status.login).toBeUndefined();
    expect(status.models).toEqual([
      {
        providerId: 'openai',
        modelId: 'gpt-6.2-sol',
        displayName: 'GPT-6.2 Sol',
        defaultEffort: 'low',
        efforts: ['low', 'high'],
        catalogSource: 'live',
        isDefault: true
      }
    ]);
    expect(status.accountUsage).toEqual({
      status: 'available',
      plan: 'pro',
      rateLimited: false,
      windows: [
        {
          id: 'primary',
          label: '5h window',
          usedRatio: 0.42,
          usedPercent: 42,
          resetsAt: '2026-12-03T18:00:00.000Z',
          durationMs: 18_000_000
        }
      ]
    });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('secret@example.invalid');
    expect(serialized).not.toContain('Private Owner');
    expect(serialized).not.toContain('hidden-model');
  });

  it('distinguishes typed absence with official login guidance from unknown account state', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const absent = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      oarAdapter: mockAdapter({
        authStatus: async () => ({ kind: 'logged_out', source: 'codex app-server', detail: 'sign in' })
      })
    });
    const absentStatus = await absent.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(absentStatus.auth).toMatchObject({ status: 'absent', reasonCode: 'no_native_account' });
    expect(absentStatus.login?.display).toContain('login');

    const unknown = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      oarAdapter: mockAdapter({
        authStatus: async () => ({ kind: 'unknown', detail: 'timeout' })
      })
    });
    const unknownStatus = await unknown.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(unknownStatus.auth).toMatchObject({
      status: 'unknown',
      reasonCode: 'native_auth_unknown'
    });
    expect(unknownStatus.login).toBeUndefined();
  });

  it('reports a missing store without calling OAR and never treats it as logged out', async () => {
    const root = temp();
    const adapter = mockAdapter();
    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: path.join(root, 'missing-codex-home'),
      oarAdapter: adapter
    });
    const status = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(status.nativeStore).toEqual({ status: 'missing', reasonCode: 'codex_store_missing' });
    expect(status.auth).toMatchObject({ status: 'unknown', reasonCode: 'codex_store_missing' });
    expect(status.login?.display).toContain('login');
    expect(adapter.authStatus).not.toHaveBeenCalled();
    expect(adapter.listModels).not.toHaveBeenCalled();
  });
});
