import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsp,
  rmSync,
  writeFileSync
} from 'node:fs';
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
  createDefaultOarRuntimeAdapter,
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

describe('OAR-3 R1-01 / R2-01 / R2-02 authoritative Pi RPC model input modality projection', () => {
  it('resolves Pi model input modalities solely from the selected Pi installation native RPC without static table conflicts or guessing', async () => {
    const root = temp();
    const agentDir = path.join(root, 'pi-agent');
    const workspaceDir = path.join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    // Even if models.json defines custom overrides or omits input on a built-in vision key,
    // the selected Pi binary's own RPC get_available_models is the single authoritative source.
    const fakePi = path.join(root, 'fake-pi');
    writeFileSync(
      fakePi,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.5.2\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('pi coding agent --mode rpc\\n');
  process.exit(0);
}
if (!args.includes('--mode')) {
  process.exit(0);
}
if (process.env.OAR_PI_RPC_DIRECTORY) {
  fs.writeFileSync(
    path.join(process.env.OAR_PI_RPC_DIRECTORY, 'ready'),
    JSON.stringify({ version: '1.5.2', modelRegistered: false })
  );
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_state',
      success: true,
      data: { sessionId: 'fake-pi-session', thinkingLevel: 'off' }
    }) + '\\n');
    return;
  }
  if (msg.type === 'get_available_models') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          // R2-02: Same provider/id as a built-in vision model, overridden by this Pi install to text-only!
          { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet Override', reasoning: false, input: ['text'] },
          // R2-02 (Post-R3): Raw RPC id containing provider/ prefix ('openrouter/auto') MUST NOT collide with sibling 'auto'
          { provider: 'openrouter', id: 'openrouter/auto', name: 'OpenRouter Auto Vision', reasoning: false, input: ['text', 'image'] },
          { provider: 'openrouter', id: 'auto', name: 'OpenRouter Plain Auto Text', reasoning: false, input: ['text'] },
          { provider: 'rpc-ext', id: 'rpc-vision', name: 'RPC Vision', reasoning: false, input: ['text', 'image'] },
          { provider: 'rpc-ext', id: 'rpc-text', name: 'RPC Text', reasoning: false, input: ['text'] },
          { provider: 'rpc-ext', id: 'rpc-unknown', name: 'RPC Unknown', reasoning: false }
        ]
      }
    }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );
    chmodSync(fakePi, 0o755);

    const db = new Database(':memory:');
    for (const m of runtimeMigrations) {
      for (const s of m.statements) db.exec(s);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-data'),
      piAgentDirectory: agentDir,
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });

    try {
      const pi = await runtime.installations.register({
        executablePath: fakePi,
        kind: 'pi'
      });
      const status = await runtime.nativeStatus.inspect({
        runtimeId: pi.runtimeId,
        providerId: 'rpc-ext'
      });
      const byKey = new Map(status.models.map((m) => [`${m.providerId}/${m.modelId}`, m]));

      // R2-02: Built-in vision model key overridden to ['text'] by selected Pi MUST stay ['text'] (never inherit static built-in image!)
      expect(byKey.get('anthropic/claude-sonnet-4-5')?.input).toEqual(['text']);
      // R2-02 (Post-R3): provider-prefixed native id ('openrouter/auto') and sibling 'auto' stay distinct without key collision
      expect(byKey.get('openrouter/openrouter/auto')?.input).toEqual(['text', 'image']);
      expect(byKey.get('openrouter/auto')?.input).toEqual(['text']);
      // Authoritative RPC modalities preserved
      expect(byKey.get('rpc-ext/rpc-vision')?.input).toEqual(['text', 'image']);
      expect(byKey.get('rpc-ext/rpc-text')?.input).toEqual(['text']);
      // Authoritatively absent modality stays undefined (NEVER guessed!)
      expect(byKey.get('rpc-ext/rpc-unknown')?.input).toBeUndefined();

      // Model inspection also preserves authoritative input modalities without fabricating
      const inspected = await runtime.models.inspect({
        runtimeId: pi.runtimeId,
        workspaceDirectory: workspaceDir,
        scopeId: SCOPE_ID
      });
      expect(inspected.status).toBe('observed');
      const inspectedByKey = new Map(
        inspected.models.map((m) => [`${m.providerId}/${m.modelId}`, m])
      );
      expect(inspectedByKey.get('anthropic/claude-sonnet-4-5')?.input).toEqual(['text']);
      expect(inspectedByKey.get('openrouter/openrouter/auto')?.input).toEqual(['text', 'image']);
      expect(inspectedByKey.get('openrouter/auto')?.input).toEqual(['text']);
      expect(inspectedByKey.get('rpc-ext/rpc-vision')?.input).toEqual(['text', 'image']);
      expect(inspectedByKey.get('rpc-ext/rpc-text')?.input).toEqual(['text']);
      expect(inspectedByKey.get('rpc-ext/rpc-unknown')?.input).toBeUndefined();
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-01: triggers a genuine async EPIPE on child.stdin and absorbs it cleanly with listenerCount > 0, leaving modalities undefined and host operational', async () => {
    const root = temp();
    const agentDir = path.join(root, 'pi-agent');
    mkdirSync(agentDir, { recursive: true });

    // Synthetic Pi CLI:
    // - When OAR_PI_RPC_DIRECTORY is set (1st OAR catalog RPC), returns models cleanly.
    // - When OAR_PI_RPC_DIRECTORY is absent (2nd modality RPC), closes ONLY fd 0 (stdin read end),
    //   signals "stdin-closed\n" on stdout, and stays alive briefly so the parent's write triggers a
    //   100% genuine OS-level kernel EPIPE error on child.stdin.
    const flakyPi = path.join(root, 'flaky-pi');
    writeFileSync(
      flakyPi,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.5.2\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('pi coding agent --mode rpc\\n');
  process.exit(0);
}
if (!args.includes('--mode')) {
  process.exit(0);
}
if (!process.env.OAR_PI_RPC_DIRECTORY) {
  fs.closeSync(0);
  process.stdout.write('stdin-closed\\n');
  setTimeout(() => process.exit(1), 500);
  return;
}
fs.writeFileSync(
  path.join(process.env.OAR_PI_RPC_DIRECTORY, 'ready'),
  JSON.stringify({ version: '1.5.2', modelRegistered: false })
);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_state',
      success: true,
      data: { sessionId: 'flaky-pi-session', thinkingLevel: 'off' }
    }) + '\\n');
    return;
  }
  if (msg.type === 'get_available_models') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet', reasoning: false, input: ['text', 'image'] }
        ]
      }
    }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );
    chmodSync(flakyPi, 0o755);

    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    let listenerCountBeforeWrite = 0;
    const observedStdinErrorCodes: string[] = [];
    const observedSpawn = ((command: string, args?: readonly string[], options?: Parameters<typeof spawn>[2]) => {
      const child = spawn(command, args ?? [], options ?? {});
      if (child.stdin !== null && child.stdout !== null) {
        const stdin = child.stdin;
        const origWrite = stdin.write.bind(stdin);
        let readyForEpipeResolve: (() => void) | undefined;
        const readyForEpipe = new Promise<void>((resolve) => {
          readyForEpipeResolve = resolve;
        });
        child.stdout.on('data', (chunk: Buffer | string) => {
          if (String(chunk).includes('stdin-closed')) {
            readyForEpipeResolve?.();
          }
        });
        stdin.write = ((chunk: unknown, encodingOrCb?: unknown, maybeCb?: unknown) => {
          // Verify adapter attached error listener synchronously BEFORE calling write()
          listenerCountBeforeWrite = stdin.listenerCount('error');
          stdin.on('error', (err: NodeJS.ErrnoException) => {
            if (typeof err.code === 'string') observedStdinErrorCodes.push(err.code);
          });
          // Wait until child has genuinely closed fd 0 at the OS level, then issue the real write -> genuine EPIPE!
          void readyForEpipe.then(() => {
            if (typeof encodingOrCb === 'function') {
              origWrite(chunk as string, encodingOrCb as (err?: Error | null) => void);
            } else if (typeof maybeCb === 'function') {
              origWrite(
                chunk as string,
                encodingOrCb as BufferEncoding,
                maybeCb as (err?: Error | null) => void
              );
            } else {
              origWrite(chunk as string);
            }
          });
          return true;
        }) as typeof stdin.write;
      }
      return child;
    }) as typeof spawn;

    const db = new Database(':memory:');
    for (const m of runtimeMigrations) {
      for (const s of m.statements) db.exec(s);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-data'),
      piAgentDirectory: agentDir,
      oarAdapter: createDefaultOarRuntimeAdapter({ spawnPiRpc: observedSpawn }),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });

    try {
      const pi = await runtime.installations.register({
        executablePath: flakyPi,
        kind: 'pi'
      });

      const status = await runtime.nativeStatus.inspect({
        runtimeId: pi.runtimeId,
        providerId: 'anthropic'
      });
      const sonnet = status.models.find(
        (m) => m.providerId === 'anthropic' && m.modelId === 'claude-sonnet-4-5'
      );
      expect(sonnet).toBeDefined();
      // Prove listener was attached before write AND real OS EPIPE fired and was absorbed
      expect(listenerCountBeforeWrite).toBeGreaterThan(0);
      expect(observedStdinErrorCodes).toContain('EPIPE');
      // Modality RPC failed with EPIPE -> MUST stay undefined (fail-closed, never guess)
      expect(sonnet?.input).toBeUndefined();

      // Host remains healthy and responsive to subsequent requests
      const listed = await runtime.installations.list();
      expect(listed.some((item) => item.runtimeId === pi.runtimeId)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      await runtime.close();
      db.close();
    }
  });
});
