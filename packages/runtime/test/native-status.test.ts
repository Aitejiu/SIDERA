import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OpenCodeNativeStatusService,
  createRuntimeModule,
  defaultNativeDataDirectory,
  nativeDatabasePath,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeProcessSpawner,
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

function store(root: string, version = 'v2.3.2'): RuntimeStore {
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
      probeVersion: async () => 'v1.19.5'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/opencode-1.19.5',
        kind: 'opencode'
      });
      expect(installation.version).toBe('v1.19.5');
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
    const spawn = vi.fn();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      probeVersion: async () => version,
      processSpawner: { spawn } as never,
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
      version = 'v1.19.5';
      await runtime.installations.register({
        executablePath: path.join(root, 'opencode'),
        kind: 'opencode'
      });
      releaseSecret();
      await expect(pending).rejects.toMatchObject({
        reasonCode: 'opencode_version_unsupported'
      });
      expect(spawn).not.toHaveBeenCalled();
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
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      probeVersion: async () => 'v1.19.5',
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
        runtime.nativeSessions.inspectModels({
          runtimeId: installation.runtimeId,
          scopeId: request.scopeId,
          workspaceDirectory: workspace,
          providerId: 'opencode-go'
        })
      ).rejects.toMatchObject({
        reasonCode: 'opencode_version_unsupported'
      });
      expect(secretReads.count).toBe(0);
      expect(existsSync(path.join(root, 'runtime', installation.runtimeId))).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('native OpenCode account metadata', () => {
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
    const execFileImpl = vi.fn();
    const service = new OpenCodeNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: emptyData,
      execFileImpl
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
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('marks an OpenCode version without the adapter protocol as unsupported without offering login', async () => {
    const root = temporaryDirectory();
    const service = new OpenCodeNativeStatusService({
      store: store(root, 'v1.19.5'),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      execFileImpl: vi.fn()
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
    expect(existsSync(path.join(root, 'runtime'))).toBe(false);
  });

  it('returns models and a single native connection as present without secret material', async () => {
    const root = temporaryDirectory();
    const auth = authorizer();
    const execFileImpl = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === 'models') {
        return { stdout: 'synth-native/l0-test\nopencode/free\n', stderr: '' };
      }
      return {
        stdout: JSON.stringify([
          {
            id: 'synth-native',
            connections: [{ type: 'credential', id: 'c1', label: 'not-a-secret', method: 'key' }]
          }
        ]),
        stderr: ''
      };
    });
    const service = new OpenCodeNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: auth,
      nativeDataDirectory: nativeData(root),
      providerDefinitions: {
        'synth-native': { npm: '@ai-sdk/openai-compatible', models: { 'l0-test': {} } }
      },
      now: () => '2026-11-21T00:00:00.000Z',
      execFileImpl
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
    expect(status.models).toEqual([
      { providerId: 'synth-native', modelId: 'l0-test' },
      { providerId: 'opencode', modelId: 'free' }
    ]);
    expect(status.auth).toEqual({
      providerId: 'synth-native',
      status: 'present',
      reasonCode: 'native_connection_present',
      connectionCount: 1
    });
    expect(status.login).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain('not-a-secret');
  });

  it('distinguishes absence, ambiguity, invalid, unknown and failed queries', async () => {
    const root = temporaryDirectory();
    const runtimeStore = store(root);
    const run = async (authOutput: string | Error, providerId = 'synth-native') => {
      const service = new OpenCodeNativeStatusService({
        store: runtimeStore,
        dataRoot: path.join(root, 'runtime'),
        authorizer: authorizer(),
        nativeDataDirectory: nativeData(root),
        now: () => '2026-11-21T00:00:00.000Z',
        execFileImpl: async (_file, args) => {
          if (args[0] === 'models') return { stdout: 'synth-native/l0-test\n', stderr: '' };
          if (authOutput instanceof Error) throw authOutput;
          return { stdout: authOutput, stderr: '' };
        }
      });
      return service.inspect({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId
      });
    };

    const absent = await run('[]');
    expect(absent.auth?.status).toBe('absent');
    expect(absent.login?.display).toBe(`XDG_DATA_HOME='${nativeData(root)}' '/opt/test bin/opencode' auth login`);
    expect(absent.login?.argv).toEqual(['auth', 'login']);

    const ambiguous = await run(
      JSON.stringify([
        {
          id: 'synth-native',
          connections: [
            { type: 'credential', id: 'c1' },
            { type: 'credential', id: 'c2' }
          ]
        }
      ])
    );
    expect(ambiguous.auth).toMatchObject({
      status: 'present',
      reasonCode: 'multiple_native_connections',
      connectionCount: 2
    });
    expect(ambiguous.login).toBeUndefined();

    const invalid = await run(
      JSON.stringify([
        {
          id: 'synth-native',
          connections: [
            {
              type: 'credential',
              id: 'c1',
              status: { status: 'needs_auth' }
            }
          ]
        }
      ])
    );
    expect(invalid.auth).toMatchObject({ status: 'invalid', reasonCode: 'native_connection_needs_auth' });

    const invalidJson = await run('not json');
    expect(invalidJson.auth?.status).toBe('unknown');

    const failed = await run(new Error('query failed'));
    expect(failed.auth).toMatchObject({ status: 'unknown', reasonCode: 'auth_query_failed' });
  });

  it('rejects an unregistered runtime and unsupported kind without inventing account state', async () => {
    const root = temporaryDirectory();
    const service = new OpenCodeNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: nativeData(root),
      execFileImpl: async () => ({ stdout: '', stderr: '' })
    });
    await expect(
      service.inspect({ runtimeId: '22222222-2222-4222-8222-222222222222' })
    ).rejects.toMatchObject({ reasonCode: 'runtime_not_registered' });
  });
});

describe('native account store availability', () => {
  it('rejects unsupported OPENCODE_DB overrides before preparation spawns a process', async () => {
    const original = process.env.OPENCODE_DB;
    const root = temporaryDirectory();
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    let spawns = 0;
    const spawner: RuntimeProcessSpawner = {
      spawn() { spawns += 1; throw new Error('must not spawn'); }
    };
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
      processSpawner: spawner,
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
      expect(spawns).toBe(0);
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
    const execFileImpl = vi.fn(async () => {
      throw new Error('must not launch');
    });
    try {
      const service = new OpenCodeNativeStatusService({
        store: store(root), dataRoot: path.join(root, 'runtime'),
        authorizer: authorizer(), nativeDataDirectory: data, execFileImpl
      });
      const status = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111', providerId: 'opencode-go' });
      expect(status.nativeStore?.status).toBe('unreadable');
      expect(status.login).toBeUndefined();
      expect(execFileImpl).not.toHaveBeenCalled();
    } finally {
      chmodSync(path.join(data, 'opencode'), 0o700);
    }
  });

  it('guides login for a truly missing store without launching OpenCode or inventing absence', async () => {
    const root = temporaryDirectory();
    const execFileImpl = vi.fn(async () => {
      throw new Error('must not launch');
    });
    const service = new OpenCodeNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: path.join(root, 'missing-native-data'),
      execFileImpl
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
    expect(execFileImpl).not.toHaveBeenCalled();
  });
});

describe('OPENCODE_DB selection', () => {
  const original = process.env.OPENCODE_DB;
  afterEach(() => {
    if (original === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = original;
  });

  it('refuses an absolute OPENCODE_DB too, without falling back to the default store', async () => {
    const root = temporaryDirectory();
    const selected = path.join(root, 'selected.db');
    writeFileSync(selected, '');
    process.env.OPENCODE_DB = selected;
    const execFileImpl = vi.fn(async () => {
      throw new Error('must not launch');
    });
    const service = new OpenCodeNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: authorizer(),
      nativeDataDirectory: path.join(root, 'default-data'),
      providerDefinitions: { 'fixture-provider': { models: { 'fixture-only': {} } } },
      execFileImpl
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
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('refuses relative and :memory: overrides before launching any native command', async () => {
    for (const value of ['relative.db', ':memory:']) {
      const root = temporaryDirectory();
      process.env.OPENCODE_DB = value;
      const execFileImpl = vi.fn(async () => {
        throw new Error('must not launch');
      });
      const service = new OpenCodeNativeStatusService({
        store: store(root),
        dataRoot: path.join(root, 'runtime'),
        authorizer: authorizer(),
        nativeDataDirectory: path.join(root, 'default-data'),
        execFileImpl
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
      expect(status.auth).toMatchObject({ status: 'unknown', reasonCode: 'native_db_override_unsupported' });
      expect(execFileImpl).not.toHaveBeenCalled();
    }
  });
});
