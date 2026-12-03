import { existsSync, mkdirSync, mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeSessionService,
  OarNativeStatusService,
  RuntimeModuleError,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';
import { createScriptedOarAdapter } from './oar-test-helpers.js';

const directories: string[] = [];
function temp(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-pi-status-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const RUNTIME_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE_ID = '22222222-2222-4222-8222-222222222222';
const PROVIDER = 'workbench-probe';
const MODEL = 'gpt-5-test';

function store(kind = 'pi'): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: RUNTIME_ID,
    kind,
    executablePath: '/opt/pi',
    version: 'v1.5.2',
    capabilities: {
      session: { status: 'supported', reasonCode: 'oar_session', constraints: {} },
      execution: { status: 'supported', reasonCode: 'oar_session', constraints: {} }
    },
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

function mockPiOarAdapter(overrides: Partial<OarRuntimeAdapter> = {}): OarRuntimeAdapter {
  const harness = createScriptedOarAdapter({
    versions: { pi: '1.5.2' },
    overrides: {
      authStatus: vi.fn(async () => undefined),
      providers: vi.fn(async () => [{ providerId: PROVIDER, configured: true, methods: [] }]),
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          {
            id: `${PROVIDER}/${MODEL}`,
            displayName: 'Synthetic',
            defaultEffort: 'high',
            effortLevels: ['off', 'minimal', 'low', 'medium', 'high']
          }
        ]
      })),
      ...overrides
    }
  });
  return harness.adapter;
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
    piAgentDirectory: configDir,
    ...(environment === undefined ? {} : { piEnvironment: environment }),
    oarAdapter
  });
}

describe('Pi installation identity', () => {
  it('registers Pi with truthful OAR-2 capabilities and rejects an unknown kind', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(temp(), 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      probeVersion: async () => 'v1.5.2'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });
      expect(installation.kind).toBe('pi');
      expect(installation.version).toBe('v1.5.2');
      expect(installation.brand?.name).toBe('Pi');
      expect(installation.capabilities).toMatchObject({
        metadata: { status: 'supported' },
        session: { status: 'supported', reasonCode: 'oar-session' },
        execution: { status: 'supported', reasonCode: 'oar-execution' },
        move: { status: 'unsupported', reasonCode: 'oar_resume_cwd_unsupported' },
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

describe('Pi OAR native account and catalog metadata', () => {
  it('reads typed per-provider readiness and per-model effort levels via OAR', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    mkdirSync(agent, { recursive: true });
    const adapter = mockPiOarAdapter();
    const status = await statusService(root, adapter, agent).inspect({
      runtimeId: RUNTIME_ID,
      providerId: PROVIDER
    });
    expect(status.nativeStore).toEqual({ status: 'ready' });
    expect(status.brand?.name).toBe('Pi');
    expect(status.auth).toEqual({
      providerId: PROVIDER,
      status: 'present',
      reasonCode: 'native_connection_present',
      connectionCount: 1
    });
    expect(status.login).toBeUndefined();
    expect(status.models).toEqual([
      {
        providerId: PROVIDER,
        modelId: MODEL,
        displayName: 'Synthetic',
        defaultEffort: 'high',
        efforts: ['off', 'minimal', 'low', 'medium', 'high'],
        catalogSource: 'live'
      }
    ]);
    expect(adapter.providers).toHaveBeenCalledWith(
      'pi',
      expect.objectContaining({ command: '/opt/pi', version: '1.5.2' }),
      expect.objectContaining({ resolve: false, piAgentDirectory: agent })
    );
  });

  it('does not invent a login for an unrecognized provider or a failed provider read', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    mkdirSync(agent, { recursive: true });
    const unknownStatus = await statusService(root, mockPiOarAdapter(), agent).inspect({
      runtimeId: RUNTIME_ID,
      providerId: 'no-such-provider'
    });
    expect(unknownStatus.auth).toMatchObject({
      providerId: 'no-such-provider',
      status: 'unknown',
      reasonCode: 'native_provider_unconfirmed'
    });
    expect(unknownStatus.login).toBeUndefined();

    const failedStatus = await statusService(
      root,
      mockPiOarAdapter({
        providers: async () => {
          throw new Error('auth unavailable');
        }
      }),
      agent
    ).inspect({
      runtimeId: RUNTIME_ID,
      providerId: PROVIDER
    });
    expect(failedStatus.auth).toMatchObject({
      providerId: PROVIDER,
      status: 'unknown'
    });
    expect(failedStatus.login).toBeUndefined();
  });

  it('keeps every native model identity across a large catalog', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    mkdirSync(agent, { recursive: true });
    const models = Array.from({ length: 70 }, (_, index) => ({
      id: `${PROVIDER}/model-${String(index).padStart(2, '0')}`,
      displayName: `Model ${index}`,
      effortLevels: ['off', 'minimal', 'low', 'medium', 'high']
    }));
    const status = await statusService(
      root,
      mockPiOarAdapter({ listModels: async () => ({ kind: 'ok', models }) }),
      agent
    ).inspect({
      runtimeId: RUNTIME_ID,
      providerId: PROVIDER
    });
    expect(status.models).toHaveLength(70);
    expect(status.models[69]).toMatchObject({
      providerId: PROVIDER,
      modelId: 'model-69',
      efforts: ['off', 'minimal', 'low', 'medium', 'high']
    });
  });

  it('keeps a missing agent directory missing and offers the interactive login path', async () => {
    const root = temp();
    const agent = path.join(root, 'not-created');
    const adapter = mockPiOarAdapter();
    const status = await statusService(root, adapter, agent).inspect({
      runtimeId: RUNTIME_ID
    });
    expect(status.nativeStore).toEqual({ status: 'missing', reasonCode: 'pi_agent_dir_missing' });
    expect(status.auth).toMatchObject({ status: 'unknown', reasonCode: 'pi_agent_dir_missing' });
    expect(status.login?.display).toContain("PI_CODING_AGENT_DIR='");
    expect(status.login?.display).toContain("'/opt/pi'");
    expect(status.login?.hint).toContain('/login');
    expect(adapter.providers).not.toHaveBeenCalled();
    expect(adapter.listModels).not.toHaveBeenCalled();
  });
});

describe('Pi profile resolution', () => {
  it('resolves a home-prefixed selected profile for status and OAR session preparation', async () => {
    const root = temp();
    const home = path.join(root, 'home');
    const selected = path.join(home, '.pi', 'second');
    mkdirSync(selected, { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });

    const status = await new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime-status'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      piAgentDirectory: '~/.pi/second',
      piEnvironment: { HOME: home },
      oarAdapter: mockPiOarAdapter()
    }).inspect({ runtimeId: RUNTIME_ID, providerId: PROVIDER });
    expect(status.nativeStore).toEqual({ status: 'ready' });
    expect(status.models).toHaveLength(1);

    const harness = createScriptedOarAdapter({ versions: { pi: '1.5.2' } });
    const native = new OarNativeSessionService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: '~/.pi/second',
      piEnvironment: { HOME: home },
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });
    try {
      const preparation = await native.prepare({
        runtimeId: RUNTIME_ID,
        scopeId: SCOPE_ID,
        workspaceDirectory: path.join(root, 'workspace'),
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
          thinking: { variant: 'high' },
          instructions: ['PI_ROLE_TEST'],
          skills: [],
          mcp: []
        }
      });
      expect(preparation.status).toBe('ready');
      await native.createSession({ preparationId: preparation.preparationId });
      expect(harness.openedSessions[0]?.options.env?.PI_CODING_AGENT_DIR).toBe(selected);
    } finally {
      await native.dispose();
    }
  });

  it('uses the environment-selected home profile for preparation and rejects a relative path', async () => {
    const root = temp();
    const home = path.join(root, 'home');
    mkdirSync(path.join(home, '.pi', 'second'), { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = '~/.pi/second';
      const harness = createScriptedOarAdapter({ versions: { pi: '1.5.2' } });
      const native = new OarNativeSessionService({
        store: store(),
        dataRoot: path.join(root, 'runtime'),
        piEnvironment: { HOME: home },
        secretReader: { async read() { throw new Error('unused'); } },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter
      });
      const preparation = await native.prepare({
        runtimeId: RUNTIME_ID,
        scopeId: SCOPE_ID,
        workspaceDirectory: path.join(root, 'workspace'),
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
          thinking: { variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(preparation.status).toBe('ready');
      await native.dispose();

      process.env.PI_CODING_AGENT_DIR = 'relative-profile';
      const relative = new OarNativeSessionService({
        store: store(),
        dataRoot: path.join(root, 'runtime-relative'),
        piEnvironment: { HOME: home },
        secretReader: { async read() { throw new Error('unused'); } },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter
      });
      await expect(
        relative.prepare({
          runtimeId: RUNTIME_ID,
          scopeId: SCOPE_ID,
          workspaceDirectory: path.join(root, 'workspace'),
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
            thinking: { variant: 'high' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'pi_agent_dir_relative' });
      await relative.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it('rejects an ordinary relative profile instead of silently using the default profile', async () => {
    const root = temp();
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const adapter = mockPiOarAdapter();
    await expect(
      new OarNativeStatusService({
        store: store(),
        dataRoot: path.join(root, 'runtime-status'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        piAgentDirectory: 'relative-profile',
        piEnvironment: { HOME: path.join(root, 'home') },
        oarAdapter: adapter
      }).inspect({ runtimeId: RUNTIME_ID, providerId: PROVIDER })
    ).rejects.toMatchObject({
      reasonCode: 'pi_agent_dir_relative'
    });
    expect(adapter.providers).not.toHaveBeenCalled();

    const openSession = vi.fn();
    const native = new OarNativeSessionService({
      store: store(),
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: 'relative-profile',
      piEnvironment: { HOME: path.join(root, 'home') },
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: mockPiOarAdapter({ openSession })
    });
    await expect(
      native.prepare({
        runtimeId: RUNTIME_ID,
        scopeId: SCOPE_ID,
        workspaceDirectory: path.join(root, 'workspace'),
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
          thinking: { variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        }
      })
    ).rejects.toMatchObject({ reasonCode: 'pi_agent_dir_relative' });
    expect(openSession).not.toHaveBeenCalled();
    await native.dispose();
  });
});

describe('OAR1-R1-03 execution capability gate', () => {
  it('rejects SDK-missing Pi at public nativeSessions.prepare with zero writes and zero OAR session opens', async () => {
    const root = temp();
    const workspaceDir = path.join(root, 'workspace');
    const agent = path.join(root, 'agent');
    const dataRoot = path.join(root, 'runtime-data');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(agent, { recursive: true });

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    let authorizations = 0;
    const baseAuthorizer = new LocalOwnerRuntimeAuthorizer();
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        authorizations += 1;
        baseAuthorizer.authorize(action, context);
      }
    };

    const openSession = vi.fn();
    const adapter = mockPiOarAdapter({
      probeInstallation: vi.fn(async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/opt/pi',
        version: '1.5.2',
        sdkDependencyMissing: true
      })),
      openSession
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      piAgentDirectory: agent,
      piEnvironment: { HOME: root },
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer,
      oarAdapter: adapter
    });

    const mkdirSpy = vi.spyOn(fsp, 'mkdir');
    const mkdtempSpy = vi.spyOn(fsp, 'mkdtemp');
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });
      expect(installation.capabilities.session).toMatchObject({
        status: 'unsupported',
        reasonCode: 'pi_sdk_dependency_missing'
      });
      expect(installation.capabilities.execution).toMatchObject({
        status: 'unsupported',
        reasonCode: 'pi_sdk_dependency_missing'
      });

      const preparePromise = runtime.nativeSessions.prepare({
        runtimeId: installation.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: workspaceDir,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
          thinking: { variant: 'high' },
          instructions: ['PI_ROLE_TEST'],
          skills: [],
          mcp: []
        }
      });

      await expect(preparePromise).rejects.toBeInstanceOf(RuntimeModuleError);
      await expect(preparePromise).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'pi_sdk_dependency_missing'
      });
      expect(authorizations).toBe(1);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(mkdtempSpy).not.toHaveBeenCalled();
      expect(existsSync(dataRoot)).toBe(false);
      expect(openSession).not.toHaveBeenCalled();
      expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_preparations').get()).toEqual({
        count: 0
      });
    } finally {
      mkdirSpy.mockRestore();
      mkdtempSpy.mockRestore();
      await runtime.close();
      db.close();
    }
  });

  it('blocks new createSession/start on degraded Pi while preserving active execution interrupt and close (R1-05 & OAR1-R3-01)', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    const workspaceDir = path.join(root, 'workspace');
    mkdirSync(agent, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);

    let releaseTurn!: () => void;
    const holdTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const harness = createScriptedOarAdapter({
      versions: { pi: '1.5.2' },
      turn: async (turn) => {
        await holdTurn;
        turn.say('done');
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: agent,
      piEnvironment: { HOME: root },
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });

      // R1-05: public nativeSessions must not expose internal live-session bypasses
      expect('openLiveSession' in runtime.nativeSessions).toBe(false);
      expect('getExistingLiveSession' in runtime.nativeSessions).toBe(false);

      const started = await runtime.executions.start({
        operationId: '11111111-1111-4111-8111-111111111101',
        runtimeId: installed.runtimeId,
        workspaceDirectory: workspaceDir,
        input: { text: 'hold active pi turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
          thinking: { variant: 'high' },
          instructions: ['PI_ROLE_TEST'],
          skills: [],
          mcp: []
        }
      });
      expect(started.status).toBe('accepted');

      // Downgrade Pi installation in SQLite while the active execution is still running
      runtimeStore.updateInstallationVersion(installed.runtimeId, 'v1.5.2', {
        session: { status: 'unsupported', reasonCode: 'pi_sdk_dependency_missing', constraints: {} },
        execution: { status: 'unsupported', reasonCode: 'pi_sdk_dependency_missing', constraints: {} }
      });

      // New sessions / starts are blocked by pi_sdk_dependency_missing
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: installed.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: workspaceDir,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: PROVIDER, modelId: MODEL, variant: 'high' },
            instructions: ['PI_ROLE_TEST'],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'pi_sdk_dependency_missing'
      });

      // Existing live session remains reachable for post-downgrade interrupt (OAR1-R3-01)
      const stopReceipt = await runtime.executions.interrupt(
        started.executionId!,
        '11111111-1111-4111-8111-111111111102'
      );
      expect(stopReceipt.status).not.toBe('failed');

      releaseTurn();
      await expect(runtime.close()).resolves.toBeUndefined();
      expect(harness.openedSessions[0]?.disposed).toBe(true);
    } finally {
      releaseTurn();
      db.close();
    }
  });

  it('enforces version-unsupported gates for codex and claude with zero writes while unlocking dsh in OAR-2', async () => {
    const root = temp();
    const workspaceDir = path.join(root, 'workspace');
    const dataRoot = path.join(root, 'runtime-data');
    mkdirSync(workspaceDir, { recursive: true });

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const openSession = vi.fn();
    const adapter = mockPiOarAdapter({
      probeInstallation: vi.fn(async (kind, executablePath) => {
        if (kind === 'codex') {
          return {
            kind: 'unsupported' as const,
            code: 'version_unsupported' as const,
            via: 'executable' as const,
            command: executablePath,
            installedVersion: '0.100.0',
            requiredVersion: '>=0.114.0',
            reason: 'Codex 0.100.0 is below 0.114.0.'
          };
        }
        if (kind === 'claude') {
          return {
            kind: 'unsupported' as const,
            code: 'version_unsupported' as const,
            via: 'executable' as const,
            command: executablePath,
            installedVersion: '1.0.0',
            requiredVersion: '>=2.1.76',
            reason: 'Claude 1.0.0 is below 2.1.76.'
          };
        }
        return {
          kind: 'available' as const,
          via: 'executable' as const,
          command: executablePath,
          version: '1.0.0'
        };
      }),
      openSession
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      codexHomeDirectory: path.join(root, 'missing-codex-home'),
      claudeConfigDirectory: path.join(root, 'missing-claude-config'),
      claudeEnvironment: { ANTHROPIC_API_KEY: 'sk-ant-should-not-create-dir' },
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const claude = await runtime.installations.register({ executablePath: '/opt/claude', kind: 'claude' });
      const dsh = await runtime.installations.register({ executablePath: '/opt/dsh', kind: 'dsh' });

      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: codex.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: workspaceDir,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-5', variant: 'high' },
            thinking: { variant: 'high' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'codex_version_unsupported'
      });

      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: claude.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: workspaceDir,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'anthropic', modelId: 'claude-sonnet', variant: 'high' },
            thinking: { variant: 'high' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'claude_version_unsupported'
      });

      // OAR-2 unlocked: dsh prepares cleanly under native_current
      const dshPrep = await runtime.nativeSessions.prepare({
        runtimeId: dsh.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: workspaceDir,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(dshPrep.status).toBe('ready');

      expect(existsSync(dataRoot)).toBe(false);
      expect(existsSync(path.join(root, 'missing-claude-config'))).toBe(false);
      expect(openSession).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      db.close();
    }
  });
});
