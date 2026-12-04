import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  createRuntimeModule,
  defaultNativeDataDirectory,
  nativeDatabasePath,
  RuntimeStore,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-native-status-'));
  temporaryDirectories.push(directory);
  return directory;
}

function nativeData(root: string): string {
  const data = path.join(root, 'native-data');
  mkdirSync(path.join(data, 'opencode'), { recursive: true });
  writeFileSync(path.join(data, 'opencode', 'opencode.db'), '');
  return data;
}

function store(version = 'v2.3.2'): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: '11111111-1111-4111-8111-111111111111',
    kind: 'opencode',
    executablePath: '/opt/test bin/opencode',
    version,
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

function authorizer() {
  return {
    authorize: vi.fn()
  };
}

function mockAdapter(overrides: Partial<OarRuntimeAdapter> = {}): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '2.3.2'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => undefined),
    providers: vi.fn(async () => []),
    listModels: vi.fn(async () => ({ kind: 'ok' as const, models: [] })),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('OpenCode version capabilities', () => {
  it('keeps an unsupported old installation visible but marks its adapter capabilities unsupported', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(temporaryDirectory(), 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      probeVersion: async () => 'v1.17.0'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/opencode-1.17.0',
        kind: 'opencode'
      });
      expect(installation.version).toBe('v1.17.0');
      expect(installation.capabilities.execution).toMatchObject({
        status: 'unsupported',
        reasonCode: 'opencode_version_unsupported'
      });
      expect(installation.capabilities.resources).toMatchObject({
        status: 'unsupported',
        reasonCode: 'opencode_version_unsupported'
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OpenCode preparation revalidation', () => {
  it('rejects a same-path downgrade discovered while secret preparation is waiting', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    let version = 'v2.3.2';
    let releaseSecret = () => undefined;
    let secretStarted = false;
    const secretGate = new Promise<void>((resolve) => { releaseSecret = resolve; });
    const openSession = vi.fn();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      probeVersion: async () => version,
      oarAdapter: mockAdapter({
        credentialsOf: vi.fn(async () => ({
          scope: 'per_provider' as const,
          management: 'native' as const,
          env: [{ name: 'OPENCODE_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'opencode' }]
        })),
        openSession
      }),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: {
        async read(_context, credentialId) {
          secretStarted = true;
          await secretGate;
          return { credentialId, version: 1, value: 'synthetic' };
        }
      }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: path.join(root, 'opencode'),
        kind: 'opencode'
      });
      const pending = runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: '22222222-2222-4222-8222-222222222222',
        workspaceDirectory: workspace,
        settings: {
          roleRevision: 1,
          scopeId: '22222222-2222-4222-8222-222222222222',
          authSource: 'workbench_credential',
          credentialIds: ['33333333-3333-4333-8333-333333333333'],
          model: { providerId: 'opencode', modelId: 'fixture' },
          thinking: { variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const deadline = Date.now() + 2000;
      while (!secretStarted && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(secretStarted).toBe(true);
      version = 'v1.17.0';
      await runtime.installations.register({
        executablePath: path.join(root, 'opencode'),
        kind: 'opencode'
      });
      releaseSecret();
      await expect(pending).rejects.toMatchObject({
        reasonCode: 'opencode_version_unsupported'
      });
      expect(openSession).not.toHaveBeenCalled();
      expect(existsSync(path.join(root, 'runtime', installation.runtimeId))).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OpenCode unsupported version side effects', () => {
  it('rejects preparation and model inspection before config, secret or process side effects', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    const secretReads = { count: 0 };
    const adapter = mockAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      oarAdapter: adapter,
      probeVersion: async () => 'v1.17.0',
      secretReader: {
        async read(_context, credentialId) {
          secretReads.count += 1;
          return { credentialId, version: 1, value: 'secret' };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: path.join(root, 'opencode'),
        kind: 'opencode'
      });
      const request = {
        runtimeId: installation.runtimeId,
        scopeId: '22222222-2222-4222-8222-222222222222',
        workspaceDirectory: workspace,
        settings: {
          roleRevision: 1,
          scopeId: '22222222-2222-4222-8222-222222222222',
          authSource: 'native_current' as const,
          model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
          thinking: { variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        }
      };
      await expect(runtime.nativeSessions.prepare(request)).rejects.toMatchObject({
        reasonCode: 'opencode_version_unsupported'
      });
      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          scopeId: request.scopeId,
          workspaceDirectory: workspace,
          providerId: 'opencode-go',
          credentialId: '33333333-3333-4333-8333-333333333333'
        })
      ).rejects.toMatchObject({
        reasonCode: 'opencode_version_unsupported'
      });
      expect(secretReads.count).toBe(0);
      expect(adapter.listModels).not.toHaveBeenCalled();
      expect(existsSync(path.join(root, 'runtime', installation.runtimeId))).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OAR native OpenCode account metadata', () => {
  it('uses the XDG data root OpenCode actually consumes, including HOME-only macOS', () => {
    expect(defaultNativeDataDirectory({ HOME: '/tmp/example-home' }, 'darwin', '/tmp/example-home')).toBe('/tmp/example-home/.local/share');
    expect(defaultNativeDataDirectory({ XDG_DATA_HOME: '/tmp/example-xdg' }, 'darwin', '/tmp/example-home')).toBe('/tmp/example-xdg');
    expect(nativeDatabasePath('/tmp/example-xdg')).toBe('/tmp/example-xdg/opencode/opencode.db');
    expect(nativeDatabasePath('/tmp/example-xdg', { OPENCODE_DB: '/tmp/selected.db' })).toBeUndefined();
    expect(nativeDatabasePath('/tmp/example-xdg', { OPENCODE_DB: 'relative.db' })).toBeUndefined();
    expect(nativeDatabasePath('/tmp/example-xdg', { OPENCODE_DB: ':memory:' })).toBeUndefined();
  });

  it('returns login guidance without inventing auth for a supported missing store and no provider', async () => {
    const root = temporaryDirectory();
    const emptyData = path.join(root, 'empty-data');
    mkdirSync(emptyData, { recursive: true });
    const adapter = mockAdapter();
    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: emptyData,
      oarAdapter: adapter
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111'
    });
    expect(status.nativeStore).toMatchObject({
      status: 'missing',
      reasonCode: 'native_store_missing'
    });
    expect(status.auth).toBeUndefined();
    expect(status.models).toEqual([]);
    expect(status.login?.display).toContain("'/opt/test bin/opencode' auth login");
    expect(adapter.listModels).not.toHaveBeenCalled();
    expect(adapter.providers).not.toHaveBeenCalled();
  });

  it('marks an OpenCode version below the OAR floor as unsupported without offering login', async () => {
    const root = temporaryDirectory();
    const adapter = mockAdapter();
    const service = new OarNativeStatusService({
      store: store('v1.17.0'),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      oarAdapter: adapter
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'opencode-go'
    });
    expect(status.auth).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
    });
    expect(status.login).toBeUndefined();
    expect(status.models).toEqual([]);
    expect(adapter.listModels).not.toHaveBeenCalled();
    expect(existsSync(path.join(root, 'runtime'))).toBe(false);
  });

  it('returns models and a single native connection as present without secret material', async () => {
    const root = temporaryDirectory();
    const auth = authorizer();
    const adapter = mockAdapter({
      providers: vi.fn(async () => [
        {
          providerId: 'synth-native',
          name: 'Synthetic',
          configured: true,
          methods: [{ type: 'api_key' as const, label: 'API key' }]
        }
      ]),
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'synth-native/l0-test', displayName: 'L0 Test', default: true },
          { id: 'opencode/free', displayName: 'Free' }
        ]
      }))
    });
    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: auth,
      nativeDataDirectory: nativeData(root),
      now: () => '2026-11-21T00:00:00.000Z',
      oarAdapter: adapter
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'synth-native'
    });
    expect(auth.authorize).toHaveBeenCalledWith(
      'native.status',
      expect.objectContaining({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'synth-native'
      })
    );
    expect(status.brand?.name).toBe('OpenCode');
    expect(status.models).toEqual([
      {
        providerId: 'synth-native',
        modelId: 'l0-test',
        displayName: 'L0 Test',
        catalogSource: 'live',
        isDefault: true
      },
      {
        providerId: 'opencode',
        modelId: 'free',
        displayName: 'Free',
        catalogSource: 'live'
      }
    ]);
    expect(status.auth).toEqual({
      providerId: 'synth-native',
      status: 'present',
      reasonCode: 'native_connection_present',
      connectionCount: 1
    });
    expect(status.login).toBeUndefined();
  });

  it('distinguishes absence, multiple connections, unconfirmed providers, and failed queries', async () => {
    const root = temporaryDirectory();
    const runtimeStore = store();
    const data = nativeData(root);

    const absentService = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: data,
      now: () => '2026-11-21T00:00:00.000Z',
      oarAdapter: mockAdapter({
        providers: async () => [{ providerId: 'synth-native', configured: false, methods: [] }],
        listModels: async () => ({
          kind: 'ok',
          models: [{ id: 'synth-native/l0-test' }]
        })
      })
    });
    const absent = await absentService.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'synth-native'
    });
    expect(absent.auth).toMatchObject({ status: 'absent', reasonCode: 'no_native_connection' });
    expect(absent.login?.display).toBe(`XDG_DATA_HOME='${data}' '/opt/test bin/opencode' auth login`);
    expect(absent.login?.argv).toEqual(['auth', 'login']);

    const multipleService = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: data,
      oarAdapter: mockAdapter({
        providers: async () => [
          { providerId: 'synth-native', configured: true, methods: [] },
          { providerId: 'synth-native', configured: true, methods: [] }
        ]
      })
    });
    const multiple = await multipleService.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'synth-native'
    });
    expect(multiple.auth).toMatchObject({
      status: 'present',
      reasonCode: 'multiple_native_connections',
      connectionCount: 2
    });
    expect(multiple.login).toBeUndefined();

    const failedService = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: data,
      oarAdapter: mockAdapter({
        providers: async () => {
          throw new Error('query failed');
        },
        authStatus: async () => {
          throw new Error('auth query failed');
        }
      })
    });
    const failed = await failedService.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'synth-native'
    });
    expect(failed.auth?.status).toBe('unknown');
    expect(failed.login).toBeUndefined();
  });

  it('fails closed when authorizer is omitted and rejects unregistered runtimes', async () => {
    const root = temporaryDirectory();
    const withoutAuthorizer = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      nativeDataDirectory: nativeData(root),
      oarAdapter: mockAdapter()
    });
    await expect(
      withoutAuthorizer.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' })
    ).rejects.toMatchObject({ reasonCode: 'runtime_preparation_denied' });

    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      oarAdapter: mockAdapter()
    });
    await expect(
      service.inspect({ runtimeId: '22222222-2222-4222-8222-222222222222' })
    ).rejects.toMatchObject({ reasonCode: 'runtime_not_registered' });
  });

  it('OAR1-R1-05: keeps OpenCode v1 auth unknown even when listModels returns non-empty catalog without provider auth evidence', async () => {
    const root = temporaryDirectory();
    const service = new OarNativeStatusService({
      store: store('v1.19.5'),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      homeDirectory: root,
      hostEnv: { HOME: root },
      oarAdapter: mockAdapter({
        authStatus: vi.fn(async () => undefined),
        providers: vi.fn(async () => undefined),
        listModels: vi.fn(async () => ({
          kind: 'ok' as const,
          models: [
            { id: 'opencode-go/deepseek-v4.1-flash', displayName: 'DeepSeek' }
          ]
        }))
      })
    });

    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'opencode-go'
    });
    expect(status.models).toEqual([
      {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        displayName: 'DeepSeek',
        catalogSource: 'live'
      }
    ]);
    expect(status.auth).toEqual({
      providerId: 'opencode-go',
      status: 'unknown',
      reasonCode: 'native_auth_unconfirmed'
    });
    expect(status.login).toBeUndefined();
  });
});

describe('native account store availability', () => {
  it('rejects unsupported OPENCODE_DB overrides before preparation spawns a process', async () => {
    const original = process.env.OPENCODE_DB;
    const root = temporaryDirectory();
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    const openSession = vi.fn();
    const secretReader: RuntimeSecretReader = { async read() { throw new Error('must not read'); } };
    const resourceReader: RuntimeResourceReader = {
      async read() { throw new Error('must not read resources'); }
    };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      nativeDataDirectory: path.join(root, 'native-data'),
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: mockAdapter({ openSession }),
      probeVersion: async () => 'v2.3.2'
    });
    const installation = await runtime.installations.register({ executablePath: '/tmp/opencode' });
    try {
      for (const value of ['/absolute.db', 'relative.db', ':memory:']) {
        process.env.OPENCODE_DB = value;
        await expect(runtime.nativeSessions.prepare({
          runtimeId: installation.runtimeId,
          scopeId: '11111111-1111-4111-8111-111111111111',
          workspaceDirectory: root,
          settings: {
            roleRevision: 1,
            scopeId: '11111111-1111-4111-8111-111111111111',
            authSource: 'native_current',
            model: { providerId: 'fixture-provider', modelId: 'fixture-only' },
            instructions: [],
            skills: [],
            mcp: [{
              name: 'must-not-read',
              transport: 'stdio',
              resourceId: '44444444-4444-4444-8444-444444444444',
              revision: 1,
              digest: `sha256:${'a'.repeat(64)}`,
              enabled: true
            }]
          }
        })).rejects.toMatchObject({ reasonCode: 'native_db_override_unsupported' });
      }
      expect(openSession).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = original;
      await runtime.close();
      db.close();
    }
  });

  it('distinguishes an unreadable store and does not offer a login command for it', async () => {
    const root = temporaryDirectory();
    const data = nativeData(root);
    chmodSync(path.join(data, 'opencode'), 0o000);
    const adapter = mockAdapter();
    try {
      const service = new OarNativeStatusService({
        store: store(),
        dataRoot: path.join(root, 'runtime'),
        authorizer: authorizer(),
        nativeDataDirectory: data,
        oarAdapter: adapter
      });
      const status = await service.inspect({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'opencode-go'
      });
      expect(status.nativeStore?.status).toBe('unreadable');
      expect(status.login).toBeUndefined();
      expect(adapter.listModels).not.toHaveBeenCalled();
    } finally {
      chmodSync(path.join(data, 'opencode'), 0o700);
    }
  });

  it('guides login for a truly missing store without launching OpenCode or inventing absence', async () => {
    const root = temporaryDirectory();
    const adapter = mockAdapter();
    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: path.join(root, 'missing-native-data'),
      oarAdapter: adapter
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'opencode-go'
    });
    expect(status.nativeStore).toEqual({
      status: 'missing',
      reasonCode: 'native_store_missing'
    });
    expect(status.models).toEqual([]);
    expect(status.login?.display).toContain('auth login');
    expect(status.auth?.status).toBe('unknown');
    expect(adapter.listModels).not.toHaveBeenCalled();
  });
});

describe('OPENCODE_DB selection', () => {
  const original = process.env.OPENCODE_DB;
  afterEach(() => {
    if (original === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = original;
  });

  it('refuses absolute, relative, and :memory: OPENCODE_DB overrides before calling OAR', async () => {
    const root = temporaryDirectory();
    const selected = path.join(root, 'selected.db');
    writeFileSync(selected, '');
    for (const value of [selected, 'relative.db', ':memory:']) {
      process.env.OPENCODE_DB = value;
      const adapter = mockAdapter();
      const service = new OarNativeStatusService({
        store: store(),
        dataRoot: path.join(root, 'runtime'),
        authorizer: authorizer(),
        nativeDataDirectory: path.join(root, 'default-data'),
        oarAdapter: adapter
      });
      const status = await service.inspect({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'fixture-provider'
      });
      expect(status.nativeStore).toEqual({
        status: 'unknown',
        reasonCode: 'native_db_override_unsupported'
      });
      expect(status.models).toEqual([]);
      expect(status.login).toBeUndefined();
      expect(status.auth).toMatchObject({
        status: 'unknown',
        reasonCode: 'native_db_override_unsupported'
      });
      expect(adapter.listModels).not.toHaveBeenCalled();
      expect(adapter.providers).not.toHaveBeenCalled();
    }
  });
});

describe('RUX-5 OarNativeStatusService snapshot cache and coalescing', () => {
  it('caches healthy snapshots across providerId projections, coalesces concurrent probes, invalidates on fingerprint/TTL, and supports refresh', async () => {
    const root = temporaryDirectory();
    const dataDir = nativeData(root);
    let executablePath = '/opt/test bin/opencode';
    let version = 'v2.2.7';
    let nowIso = '2026-12-04T00:00:00.000Z';
    let modelSuffix = 'first';

    const storeStub: RuntimeStore = {
      getInstallation(runtimeId: string) {
        if (runtimeId !== '11111111-1111-4111-8111-111111111111') return undefined;
        return {
          runtimeId,
          kind: 'opencode',
          executablePath,
          version,
          capabilities: { metadata: { status: 'supported' } },
          registeredAt: '2026-12-04T00:00:00.000Z',
          updatedAt: '2026-12-04T00:00:00.000Z',
          source: 'manual'
        };
      }
    } as unknown as RuntimeStore;

    let releaseListModels: (() => void) | undefined;
    const listModelsSpy = vi.fn(async () => {
      if (releaseListModels !== undefined) {
        const wait = releaseListModels;
        releaseListModels = undefined;
        await new Promise<void>((resolve) => {
          wait();
          setTimeout(resolve, 20);
        });
      }
      return {
        kind: 'ok' as const,
        models: [
          { id: `synth-a/model-${modelSuffix}`, displayName: 'Synth A', default: true },
          { id: `synth-b/model-${modelSuffix}`, displayName: 'Synth B' }
        ]
      };
    });
    const providersSpy = vi.fn(async () => [
      { providerId: 'synth-a', name: 'Synth A', configured: true, methods: [] },
      { providerId: 'synth-b', name: 'Synth B', configured: false, methods: [] }
    ]);
    const adapter = mockAdapter({
      providers: providersSpy,
      listModels: listModelsSpy
    });

    const service = new OarNativeStatusService({
      store: storeStub,
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: dataDir,
      cacheTtlMs: 60_000,
      now: () => nowIso,
      oarAdapter: adapter
    });

    // 1. Concurrent in-flight calls coalesce into 1 subprocess set while projecting distinct providerId
    let startedBarrier!: () => void;
    const gate = new Promise<void>((resolve) => {
      startedBarrier = resolve;
    });
    releaseListModels = startedBarrier;
    const [p1, p2] = await Promise.all([
      service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111', providerId: 'synth-a' }),
      service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111', providerId: 'synth-b' })
    ]);
    await gate;
    expect(listModelsSpy).toHaveBeenCalledTimes(1);
    expect(providersSpy).toHaveBeenCalledTimes(1);
    expect(p1.auth?.status).toBe('present');
    expect(p2.auth?.status).toBe('absent');

    // 2. Subsequent call for authenticated provider-a (or omitted default) hits cache with 0 adapter calls
    nowIso = '2026-12-04T00:00:30.000Z';
    const cachedHit = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'synth-a'
    });
    expect(listModelsSpy).toHaveBeenCalledTimes(1);
    expect(cachedHit.checkedAt).toBe('2026-12-04T00:00:00.000Z');
    expect(cachedHit.auth?.status).toBe('present');

    // 3. TTL expiry invalidates snapshot
    nowIso = '2026-12-04T00:01:01.000Z';
    modelSuffix = 'second';
    const afterTtl = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(listModelsSpy).toHaveBeenCalledTimes(2);
    expect(afterTtl.checkedAt).toBe('2026-12-04T00:01:01.000Z');
    expect(afterTtl.models[0]?.modelId).toBe('model-second');

    // 4. Fingerprint change (installation version bump) invalidates immediately
    version = 'v2.2.8';
    modelSuffix = 'third';
    const afterFingerprint = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111'
    });
    expect(listModelsSpy).toHaveBeenCalledTimes(3);
    expect(afterFingerprint.models[0]?.modelId).toBe('model-third');

    // 5. refresh: true bypasses valid cache and prevents stale earlier in-flight probe from overwriting snapshot
    let resolveStale!: () => void;
    let resolveFresh!: () => void;
    let callNum = 0;
    const raceAdapter = mockAdapter({
      providers: vi.fn(async () => [
        { providerId: 'synth-a', name: 'Synth A', configured: true, methods: [] }
      ]),
      listModels: vi.fn(async () => {
        callNum += 1;
        if (callNum === 1) {
          await new Promise<void>((resolve) => {
            resolveStale = resolve;
          });
          return { kind: 'ok' as const, models: [{ id: 'synth-a/stale-model' }] };
        }
        await new Promise<void>((resolve) => {
          resolveFresh = resolve;
        });
        return { kind: 'ok' as const, models: [{ id: 'synth-a/fresh-model' }] };
      })
    });
    const raceService = new OarNativeStatusService({
      store: storeStub,
      dataRoot: path.join(root, 'runtime-race'),
      authorizer: authorizer(),
      nativeDataDirectory: dataDir,
      now: () => nowIso,
      oarAdapter: raceAdapter
    });
    const staleCall = raceService.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    await vi.waitFor(() => expect(resolveStale).toBeTypeOf('function'));
    const freshCall = raceService.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      refresh: true
    });
    await vi.waitFor(() => expect(resolveFresh).toBeTypeOf('function'));
    resolveFresh();
    expect((await freshCall).models[0]?.modelId).toBe('fresh-model');
    resolveStale();
    await staleCall;
    const preserved = await raceService.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111'
    });
    expect(preserved.models[0]?.modelId).toBe('fresh-model');
  });

  it('does not cache preflight earlyReturn or rejected probe results', async () => {
    const root = temporaryDirectory();
    const missingDataDir = path.join(root, 'missing-xdg');
    const missingAdapter = mockAdapter();
    const earlyService = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime-early'),
      authorizer: authorizer(),
      nativeDataDirectory: missingDataDir,
      oarAdapter: missingAdapter
    });
    const r1 = await earlyService.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(r1.nativeStore?.status).toBe('missing');
    // Create the store on disk now — because earlyReturn wasn't cached, next inspect runs live probes
    mkdirSync(path.join(missingDataDir, 'opencode'), { recursive: true });
    writeFileSync(path.join(missingDataDir, 'opencode', 'opencode.db'), '');
    const r2 = await earlyService.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(r2.nativeStore?.status).toBe('ready');
    expect(missingAdapter.listModels).toHaveBeenCalledTimes(1);

    // Rejected modelsResult must not cache
    let shouldFail = true;
    const flakyModels = vi.fn(async () => {
      if (shouldFail) throw new Error('temporary failure');
      return { kind: 'ok' as const, models: [{ id: 'synth-native/ok-now' }] };
    });
    const flakyService = new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime-flaky'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      oarAdapter: mockAdapter({ listModels: flakyModels })
    });
    const f1 = await flakyService.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(f1.models).toEqual([]);
    shouldFail = false;
    const f2 = await flakyService.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(f2.models.map((m) => m.modelId)).toEqual(['ok-now']);
    expect(flakyModels).toHaveBeenCalledTimes(2);
  });

  it('RUX5-R1-03: clears in-flight entry on ENOTDIR without unhandledRejection', async () => {
    const root = temporaryDirectory();
    const blockingFile = path.join(root, 'not-a-directory');
    writeFileSync(blockingFile, 'occupied');

    const service = new OarNativeStatusService({
      store: store(),
      dataRoot: blockingFile,
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      oarAdapter: mockAdapter()
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        Promise.all([
          service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111', providerId: 'a' }),
          service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111', providerId: 'b' })
        ])
      ).rejects.toThrow();

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);

      // Re-invoking retries cleanly instead of clinging to a poisoned in-flight promise.
      await expect(
        service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' })
      ).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('RUX5-R1-04: never caches absent, invalid, or unknown auth status so post-login inspect reflects present immediately', async () => {
    const root = temporaryDirectory();
    const data = nativeData(root);
    let loggedIn = false;
    let reauthRequired = false;

    const codexDir = path.join(root, 'codex-home');
    mkdirSync(codexDir, { recursive: true });
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexDir;

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
    runtimeStore.createInstallation({
      runtimeId: '22222222-2222-4222-8222-222222222222',
      kind: 'codex',
      executablePath: '/opt/codex',
      version: 'v0.174.0',
      capabilities: {},
      registeredAt: '2026-12-04T00:00:00.000Z'
    });
    runtimeStore.createInstallation({
      runtimeId: '33333333-3333-4333-8333-333333333333',
      kind: 'opencode',
      executablePath: '/opt/opencode',
      version: 'v2.4.3',
      capabilities: {},
      registeredAt: '2026-12-04T00:00:00.000Z'
    });

    const codexAuthSpy = vi.fn(async () =>
      loggedIn ? ({ kind: 'logged_in' } as const) : ({ kind: 'logged_out' } as const)
    );
    const codexUsageSpy = vi.fn(async () =>
      reauthRequired
        ? ({ kind: 'reauth_required', reason: 'credentials_rejected', windows: [] } as const)
        : ({ kind: 'unavailable', reason: 'unsupported' } as const)
    );

    let openCodeConfigured = false;
    const ocProvidersSpy = vi.fn(async () => [
      { providerId: 'opencode-go', name: 'OpenCode Go', configured: openCodeConfigured, methods: [] }
    ]);

    const service = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime-auth'),
      authorizer: authorizer(),
      nativeDataDirectory: data,
      cacheTtlMs: 300_000,
      oarAdapter: mockAdapter({
        authStatus: async (kind) => (kind === 'codex' ? codexAuthSpy() : { kind: 'logged_in' }),
        accountUsage: async (kind) => (kind === 'codex' ? codexUsageSpy() : { kind: 'unavailable', reason: 'unsupported' }),
        providers: ocProvidersSpy,
        listModels: vi.fn(async (kind) => ({
          kind: 'ok' as const,
          models: [
            kind === 'codex'
              ? { id: 'openai/gpt-6.2-sol', default: true }
              : { id: 'opencode-go/minimax-m3', default: true }
          ]
        }))
      })
    });

    try {
      // 1. Codex logged_out -> absent -> NOT cached
      const absentRes = await service.inspect({ runtimeId: '22222222-2222-4222-8222-222222222222' });
      expect(absentRes.auth?.status).toBe('absent');

      // 2. Codex reauth_required -> invalid -> NOT cached
      loggedIn = true;
      reauthRequired = true;
      const invalidRes = await service.inspect({ runtimeId: '22222222-2222-4222-8222-222222222222' });
      expect(invalidRes.auth?.status).toBe('invalid');

      // 3. Codex fixed -> present -> NOW cached
      reauthRequired = false;
      const presentRes = await service.inspect({ runtimeId: '22222222-2222-4222-8222-222222222222' });
      expect(presentRes.auth?.status).toBe('present');
      expect(codexAuthSpy).toHaveBeenCalledTimes(3);

      // 4. Subsequent plain read hits cache (0 extra adapter calls)
      const cachedPresent = await service.inspect({
        runtimeId: '22222222-2222-4222-8222-222222222222'
      });
      expect(cachedPresent.auth?.status).toBe('present');
      expect(codexAuthSpy).toHaveBeenCalledTimes(3);

      // 5. OpenCode unknown/unconfigured -> NOT cached until configured=true
      const ocUnknown = await service.inspect({ runtimeId: '33333333-3333-4333-8333-333333333333' });
      expect(ocUnknown.auth?.status).toBe('unknown');
      openCodeConfigured = true;
      const ocPresent = await service.inspect({ runtimeId: '33333333-3333-4333-8333-333333333333' });
      expect(ocPresent.auth?.status).toBe('present');
      expect(ocProvidersSpy).toHaveBeenCalledTimes(2);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      db.close();
    }
  });

  it('RUX5-R2-03: refuses cache hit when requested provider auth is not present and skips cache when accountUsage rejects', async () => {
    const root = temporaryDirectory();
    const data = nativeData(root);

    let secondaryConfigured = false;
    let rejectUsage = true;
    const providersSpy = vi.fn(async () => [
      { providerId: 'provider-a', name: 'Provider A', configured: true, methods: [] },
      { providerId: 'provider-b', name: 'Provider B', configured: secondaryConfigured, methods: [] }
    ]);
    const usageSpy = vi.fn(async () => {
      if (rejectUsage) throw new Error('temporary usage failure');
      return { kind: 'unavailable' as const, reason: 'unsupported' };
    });

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
    runtimeStore.createInstallation({
      runtimeId: '44444444-4444-4444-8444-444444444444',
      kind: 'opencode',
      executablePath: '/opt/opencode',
      version: 'v2.4.3',
      capabilities: {},
      registeredAt: '2026-12-04T00:00:00.000Z'
    });

    const service = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime-r203'),
      authorizer: authorizer(),
      nativeDataDirectory: data,
      cacheTtlMs: 300_000,
      oarAdapter: mockAdapter({
        providers: providersSpy,
        accountUsage: usageSpy,
        listModels: vi.fn(async () => ({
          kind: 'ok' as const,
          models: [
            { id: 'provider-a/model-1', default: true },
            { id: 'provider-b/model-2' }
          ]
        }))
      })
    });

    try {
      // 1. Rejected usageResult MUST skip cache even when provider-a auth is present
      const firstProbe = await service.inspect({
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'provider-a'
      });
      expect(firstProbe.auth?.status).toBe('present');
      expect(firstProbe.accountUsage?.status).toBe('unavailable');
      expect(providersSpy).toHaveBeenCalledTimes(1);

      rejectUsage = false;
      const secondProbe = await service.inspect({
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'provider-a'
      });
      expect(secondProbe.auth?.status).toBe('present');
      // Probed again instead of hitting stale snapshot
      expect(providersSpy).toHaveBeenCalledTimes(2);

      // 2. Now snapshot IS cached with provider-a=present, provider-b=absent:
      // provider-a hits memory cache (0 extra probes)
      const cachedA = await service.inspect({
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'provider-a'
      });
      expect(cachedA.auth?.status).toBe('present');
      expect(providersSpy).toHaveBeenCalledTimes(2);

      // User logs into provider-b in terminal -> requesting provider-b MUST NOT serve cached absent!
      secondaryConfigured = true;
      const freshB = await service.inspect({
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'provider-b'
      });
      expect(freshB.auth?.status).toBe('present');
      expect(freshB.auth?.providerId).toBe('provider-b');
      expect(providersSpy).toHaveBeenCalledTimes(3);

      // Subsequent provider-b & provider-a both serve directly from updated cache
      const cachedB = await service.inspect({
        runtimeId: '44444444-4444-4444-8444-444444444444',
        providerId: 'provider-b'
      });
      expect(cachedB.auth?.status).toBe('present');
      expect(providersSpy).toHaveBeenCalledTimes(3);
    } finally {
      db.close();
    }
  });
});
