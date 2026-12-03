import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import { ClaudeNativeService } from '../src/claude-service.js';
import type { NativeEvent } from '../src/adapters/opencode/protocol.js';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeProcessSpawner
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
const SCOPE_ID = '22222222-2222-4222-8222-222222222222';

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

const MODELS = [
  {
    value: 'default',
    resolvedModel: 'claude-sonnet-5-5',
    displayName: 'Sonnet',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
  },
  {
    value: 'claude-opus-5-5',
    displayName: 'Opus',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high']
  },
  { value: 'claude-hidden-5-5', displayName: 'Hidden', disabled: true },
  { value: 'claude-haiku-5-5', displayName: 'Haiku' }
];

interface SpawnRecord {
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
}

interface TurnControl {
  readonly send: (value: unknown) => void;
  readonly exit: (code?: number) => void;
  readonly onUser: (handler: (text: string) => void) => void;
  readonly onInterrupt: (handler: (requestId: string) => void) => void;
}

function fakeClaude(options: {
  readonly auth?: string;
  readonly models?: readonly unknown[];
  readonly turn?: (control: TurnControl) => void;
}): { readonly spawner: RuntimeProcessSpawner; readonly records: SpawnRecord[] } {
  const records: SpawnRecord[] = [];
  const spawner: RuntimeProcessSpawner = {
    spawn(_command, args, spawnOptions) {
      records.push({ args: [...args], env: spawnOptions.env, cwd: spawnOptions.cwd });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
      const child: RuntimeChildProcess = {
        pid: 4321,
        stdin,
        stdout,
        stderr,
        kill() {
          setImmediate(() => emitter.emit('exit', 1, null));
          return true;
        },
        on(event, listener) {
          emitter.on(event, listener);
          return child;
        }
      };
      const send = (value: unknown): void => {
        stdout.write(`${JSON.stringify(value)}\n`);
      };
      const exit = (code = 0): void => {
        setImmediate(() => emitter.emit('exit', code, null));
      };
      if (args.includes('auth')) {
        stdout.write(options.auth ?? '');
        exit(0);
        return child;
      }
      if (args.includes('--print')) {
        let buffer = '';
        stdin.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const newline = buffer.indexOf('\n');
          if (newline < 0) return;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim() === '') return;
          const request = JSON.parse(line) as Record<string, unknown>;
          send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.request_id,
              response: { models: options.models ?? MODELS }
            }
          });
          exit(0);
        });
        return child;
      }
      if (options.turn !== undefined) {
        let buffer = '';
        let userHandler: (text: string) => void = () => undefined;
        let interruptHandler: (requestId: string) => void = () => undefined;
        const control: TurnControl = {
          send,
          exit,
          onUser(handler) { userHandler = handler; },
          onInterrupt(handler) { interruptHandler = handler; }
        };
        options.turn(control);
        stdin.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          for (;;) {
            const newline = buffer.indexOf('\n');
            if (newline < 0) break;
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim() === '') continue;
            const message = JSON.parse(line) as Record<string, unknown>;
            if (message.type === 'user') {
              const payload = message.message as { content?: Array<{ text?: string }> } | undefined;
              userHandler(payload?.content?.[0]?.text ?? '');
            } else if (message.type === 'control_request') {
              const request = message.request as { subtype?: string } | undefined;
              if (request?.subtype === 'interrupt') {
                interruptHandler(String(message.request_id));
              }
            }
          }
        });
        stdin.on('end', () => control.exit(1));
        return child;
      }
      exit(0);
      return child;
    }
  };
  return { spawner, records };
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
  it('registers Claude with truthful native capabilities and rejects an unknown kind', async () => {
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
        session: { status: 'supported' },
        execution: { status: 'supported' },
        move: { status: 'unsupported', reasonCode: 'claude_session_move_unsupported' },
        approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions' },
        resources: { status: 'unsupported', reasonCode: 'claude_resources_unsupported' }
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

  it('rejects preparation without native auth and initializes only the intended profile with it', async () => {
    const root = temp();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const settings = {
      roleRevision: 1,
      scopeId: SCOPE_ID,
      authSource: 'native_current' as const,
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5', variant: 'high' },
      thinking: { variant: 'high' },
      instructions: ['CLAUDE_ROLE_MARKER'],
      skills: [],
      mcp: []
    };
    const cold = path.join(root, 'without-env');
    const absent = fakeClaude({
      auth: JSON.stringify({ loggedIn: true }),
      models: MODELS
    });
    const without = new ClaudeNativeService({
      store: store(),
      runtimeId: RUNTIME_ID,
      dataRoot: path.join(root, 'runtime'),
      claudeConfigDirectory: cold,
      processSpawner: absent.spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    await expect(without.prepare({
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace,
      settings
    })).rejects.toMatchObject({ reasonCode: 'claude_config_unavailable' });
    expect(existsSync(cold)).toBe(false);

    const intended = path.join(root, 'intended');
    const present = fakeClaude({
      auth: JSON.stringify({ loggedIn: true, authMethod: 'api_key' }),
      models: MODELS
    });
    const service = new ClaudeNativeService({
      store: store(),
      runtimeId: RUNTIME_ID,
      dataRoot: path.join(root, 'runtime'),
      claudeConfigDirectory: intended,
      claudeEnvironment: { ANTHROPIC_API_KEY: 'sk-ant-synthetic-prepare-not-real' },
      processSpawner: present.spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    const preparation = await service.prepare({
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace,
      settings
    });
    expect(preparation.status).toBe('ready');
    expect(existsSync(intended)).toBe(true);
  });
});

describe('Claude native interruption', () => {
  function turnService(root: string, turn: (control: TurnControl) => void) {
    const workspace = path.join(root, 'workspace');
    const configDir = path.join(root, 'claude');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const { spawner, records } = fakeClaude({
      auth: JSON.stringify({ loggedIn: true, authMethod: 'api_key' }),
      models: MODELS,
      turn
    });
    return {
      records,
      configDir,
      service: new ClaudeNativeService({
        store: store(),
        runtimeId: RUNTIME_ID,
        dataRoot: path.join(root, 'runtime'),
        claudeConfigDirectory: configDir,
        claudeEnvironment: { ANTHROPIC_API_KEY: 'sk-ant-synthetic-turn-not-real' },
        processSpawner: spawner,
        authorizer: new LocalOwnerRuntimeAuthorizer()
      }),
      workspace
    };
  }

  async function prepared(service: ClaudeNativeService, workspace: string) {
    const preparation = await service.prepare({
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace,
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5', variant: 'high' },
        thinking: { variant: 'high' },
        instructions: ['CLAUDE_ROLE_MARKER'],
        skills: [],
        mcp: []
      }
    });
    const session = await service.createSession({ preparationId: preparation.preparationId, title: 'fixture' });
    return service.openExecutionPort(session.nativeSessionId, preparation.preparationId);
  }

  it('rejects a lost transcript after the session was observed ready instead of starting a new session', async () => {
    const root = temp();
    const { service, workspace, configDir, records } = turnService(root, () => undefined);
    const preparation = await service.prepare({
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace,
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5', variant: 'high' },
        thinking: { variant: 'high' },
        instructions: [],
        skills: [],
        mcp: []
      }
    });
    const session = await service.createSession({ preparationId: preparation.preparationId });
    const project = path.join(configDir, 'projects', 'fixture');
    mkdirSync(project, { recursive: true });
    const transcript = path.join(project, `${session.nativeSessionId}.jsonl`);
    writeFileSync(transcript, '\n', { mode: 0o600 });
    await expect(service.getSession(session.nativeSessionId)).resolves.toMatchObject({ status: 'ready' });
    rmSync(transcript, { force: true });
    const before = records.length;
    const port = await service.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    await expect(port.prompt({ messageId: 'message-1', text: 'hello' })).rejects.toMatchObject({
      reasonCode: 'session_reconcile_not_found'
    });
    expect(records).toHaveLength(before);
  });

  async function terminalEvents(port: Awaited<ReturnType<typeof prepared>>) {
    const events: NativeEvent[] = [];
    for await (const event of port.subscribe()) events.push(event);
    return events;
  }

  it('reports interrupted only after the correlated control success and the native aborted result exits', async () => {
    const root = temp();
    const { service, workspace } = turnService(root, (control) => {
      control.onUser(() => {
        control.send({
          type: 'assistant',
          message: {
            id: 'msg_fixture',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'PARTIAL' }]
          },
          uuid: 'assistant_fixture'
        });
      });
      control.onInterrupt((requestId) => {
        control.send({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: { still_queued: [] } }
        });
        control.send({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'aborted_streaming',
          session_id: 'fixture-session'
        });
        control.exit(1);
      });
    });
    const port = await prepared(service, workspace);
    await port.prompt({ messageId: 'm1', text: 'slow turn' });
    await expect(port.interrupt()).resolves.toEqual({ interrupted: true });
    const events = await terminalEvents(port);
    expect(events.map((event) => event.type)).toContain('session.execution.interrupted');
    expect(events.some((event) => event.type === 'session.execution.failed')).toBe(false);
  });

  it('does not turn an unexplained native error into an interruption', async () => {
    const root = temp();
    const { service, workspace } = turnService(root, (control) => {
      control.onUser(() => {
        control.send({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'aborted_streaming'
        });
        control.exit(1);
      });
    });
    const port = await prepared(service, workspace);
    await port.prompt({ messageId: 'm1', text: 'plain failure' });
    const events = await terminalEvents(port);
    expect(events.some((event) => event.type === 'session.execution.interrupted')).toBe(false);
    expect(events.at(-1)?.type).toBe('session.execution.failed');
  });

  it('fails closed when the native process exits after an acknowledgement but without a result', async () => {
    const root = temp();
    const { service, workspace } = turnService(root, (control) => {
      control.onUser(() => undefined);
      control.onInterrupt((requestId) => {
        control.send({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: { still_queued: [] } }
        });
        control.exit(1);
      });
    });
    const port = await prepared(service, workspace);
    await port.prompt({ messageId: 'm1', text: 'stop without result' });
    await expect(port.interrupt()).resolves.toEqual({ interrupted: true });
    const events = await terminalEvents(port);
    expect(events.some((event) => event.type === 'session.execution.interrupted')).toBe(false);
    expect(events.at(-1)?.type).toBe('session.execution.failed');
  });
});
