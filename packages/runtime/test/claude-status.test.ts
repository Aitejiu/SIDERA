import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-claude-status-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const RUNTIME_ID = '11111111-1111-4111-8111-111111111111';

function store(kind = 'claude'): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: RUNTIME_ID,
    kind,
    executablePath: '/opt/claude',
    version: 'v2.1.322',
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

function mockClaudeOarAdapter(
  overrides: Partial<OarRuntimeAdapter> = {}
): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '2.1.322'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => ({ kind: 'logged_in' as const, source: 'claude auth status' })),
    providers: vi.fn(async () => undefined),
    listModels: vi.fn(async () => ({
      kind: 'ok' as const,
      models: [
        {
          id: 'claude-opus-5-5',
          displayName: 'Opus',
          effortLevels: ['low', 'high']
        },
        {
          id: 'claude-haiku-5-5',
          displayName: 'Haiku'
        },
        {
          id: 'claude-hidden-5-5',
          displayName: 'Hidden',
          disabled: 'deprecated'
        },
        {
          id: 'claude-sonnet-5-5',
          displayName: 'Sonnet',
          effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          default: true
        }
      ]
    })),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

function statusService(
  root: string,
  oarAdapter: OarRuntimeAdapter,
  configDir: string,
  environment?: Record<string, string>
) {
  return new OarNativeStatusService({
    store: store(),
    dataRoot: path.join(root, 'runtime'),
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    claudeConfigDirectory: configDir,
    ...(environment === undefined ? {} : { claudeEnvironment: environment }),
    oarAdapter
  });
}

function withoutHostAuth<T>(run: () => Promise<T>): Promise<T> {
  const key = process.env.ANTHROPIC_API_KEY;
  const token = process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  return run().finally(() => {
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
    if (token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = token;
  });
}

describe('Claude installation identity', () => {
  it('registers Claude with truthful OAR-2 capabilities and rejects an unknown kind', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(temp(), 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      probeVersion: async () => 'v2.1.322'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/claude',
        kind: 'claude'
      });
      expect(installation.kind).toBe('claude');
      expect(installation.version).toBe('v2.1.322');
      expect(installation.brand?.name).toBe('Claude Code');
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

describe('Claude OAR native account metadata', () => {
  it('reads typed account and live catalog, filtering disabled models', async () => {
    const root = temp();
    const configDir = path.join(root, 'claude');
    mkdirSync(configDir, { recursive: true });
    const adapter = mockClaudeOarAdapter();
    const status = await statusService(root, adapter, configDir).inspect({
      runtimeId: RUNTIME_ID,
      providerId: 'anthropic'
    });
    expect(status.nativeStore).toEqual({ status: 'ready' });
    expect(status.brand?.name).toBe('Claude Code');
    expect(status.auth).toEqual({
      providerId: 'anthropic',
      status: 'present',
      reasonCode: 'native_account_present'
    });
    expect(status.login).toBeUndefined();
    expect(status.models).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        displayName: 'Opus',
        efforts: ['low', 'high'],
        catalogSource: 'live'
      },
      {
        providerId: 'anthropic',
        modelId: 'claude-haiku-5-5',
        displayName: 'Haiku',
        catalogSource: 'live'
      },
      {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        displayName: 'Sonnet',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        catalogSource: 'live',
        isDefault: true
      }
    ]);
    expect(JSON.stringify(status)).not.toContain('claude-hidden-5-5');
  });

  it('distinguishes typed absence with official login guidance from an unconfirmed read', async () => {
    const root = temp();
    const configDir = path.join(root, 'claude');
    mkdirSync(configDir, { recursive: true });
    const absentStatus = await statusService(
      root,
      mockClaudeOarAdapter({ authStatus: async () => ({ kind: 'logged_out', source: 'claude auth status' }) }),
      configDir
    ).inspect({
      runtimeId: RUNTIME_ID,
      providerId: 'anthropic'
    });
    expect(absentStatus.auth).toMatchObject({ status: 'absent', reasonCode: 'no_native_account' });
    expect(absentStatus.login?.display).toContain('auth login');

    const unknownStatus = await statusService(
      root,
      mockClaudeOarAdapter({ authStatus: async () => ({ kind: 'unknown', detail: 'bad json' }) }),
      configDir
    ).inspect({
      runtimeId: RUNTIME_ID,
      providerId: 'anthropic'
    });
    expect(unknownStatus.auth).toMatchObject({ status: 'unknown', reasonCode: 'native_auth_unknown' });
    expect(unknownStatus.login).toBeUndefined();
  });

  it('does not treat a missing profile as a missing login when host native auth is supplied', async () => {
    const root = temp();
    const configDir = path.join(root, 'cold-profile');
    let observedConfigDir: string | null | undefined;
    const adapter = mockClaudeOarAdapter({
      authStatus: vi.fn(async (_kind, _inst, opts) => {
        observedConfigDir = opts?.env?.CLAUDE_CONFIG_DIR;
        return { kind: 'logged_in' as const, source: 'claude auth status' };
      })
    });
    const status = await statusService(root, adapter, configDir, {
      ANTHROPIC_API_KEY: 'sk-ant-synthetic-status-not-real'
    }).inspect({ runtimeId: RUNTIME_ID, providerId: 'anthropic' });
    expect(status.nativeStore).toEqual({ status: 'missing', reasonCode: 'claude_config_missing' });
    expect(status.auth).toEqual({
      providerId: 'anthropic',
      status: 'present',
      reasonCode: 'native_account_present'
    });
    expect(status.models.length).toBe(3);
    expect(status.login).toBeUndefined();
    expect(observedConfigDir).toBeTruthy();
    expect(observedConfigDir).not.toBe(configDir);
    expect(existsSync(configDir)).toBe(false);
    expect(JSON.stringify(status)).not.toContain('sk-ant-synthetic-status-not-real');
    expect(readdirSync(path.join(root, 'runtime')).some((name) => name.startsWith('oar-claude-profile-'))).toBe(false);
  });

  it('keeps a cold profile missing and unknown without native auth', async () => {
    const root = temp();
    const configDir = path.join(root, 'cold-profile');
    const adapter = mockClaudeOarAdapter();
    const status = await withoutHostAuth(() =>
      statusService(root, adapter, configDir).inspect({ runtimeId: RUNTIME_ID, providerId: 'anthropic' })
    );
    expect(status.nativeStore).toEqual({ status: 'missing', reasonCode: 'claude_config_missing' });
    expect(status.auth).toMatchObject({ status: 'unknown', reasonCode: 'claude_config_missing' });
    expect(status.models).toEqual([]);
    expect(status.login?.display).toContain('auth login');
    expect(adapter.authStatus).not.toHaveBeenCalled();
    expect(adapter.listModels).not.toHaveBeenCalled();
    expect(existsSync(configDir)).toBe(false);
  });
});
