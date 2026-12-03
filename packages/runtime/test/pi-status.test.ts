import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, promises as fsp, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import { PiNativeService } from '../src/pi-service.js';
import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeModuleError,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeAuthorizer,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeProcessSpawner
} from '../src/index.js';
import { piLoginGuidance, piSessionDirectory, writePiSessionRecord } from '../src/adapters/pi/client.js';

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
const MODELS = [{ id: MODEL, provider: PROVIDER, name: 'Synthetic', reasoning: true }];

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
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

function fakePi(options: {
  readonly authStatus?: 'ready' | 'not_ready' | 'invalid';
  readonly models?: readonly unknown[];
  readonly authOutput?: string;
  readonly assistant?: {
    readonly provider?: string;
    readonly model?: string;
    readonly thinkingLevel?: string;
    readonly text?: string;
    readonly nested?: boolean;
  };
} = {}): {
  readonly spawner: RuntimeProcessSpawner;
  readonly records: Array<readonly string[]>;
  readonly prompts: Array<Record<string, unknown>>;
} {
  const records: Array<readonly string[]> = [];
  const prompts: Array<Record<string, unknown>> = [];
  const spawner: RuntimeProcessSpawner = {
    spawn(_command, args, spawnOptions) {
      records.push([...args]);
      const sessionFlag = args.indexOf('--session');
      const sessionIdFlag = args.indexOf('--session-id');
      const sessionDirFlag = args.indexOf('--session-dir');
      const sessionId =
        sessionIdFlag >= 0 && typeof args[sessionIdFlag + 1] === 'string'
          ? args[sessionIdFlag + 1]
          : RUNTIME_ID;
      let sessionFile =
        sessionFlag >= 0 && typeof args[sessionFlag + 1] === 'string'
          ? args[sessionFlag + 1]
          : sessionDirFlag >= 0 && typeof args[sessionDirFlag + 1] === 'string'
            ? path.join(args[sessionDirFlag + 1], 'transcript.jsonl')
            : spawnOptions.cwd;
      let nativeSessionId = sessionId;
      try {
        const record = JSON.parse(
          readFileSync(path.join(path.dirname(sessionFile), 'session.json'), 'utf8')
        ) as { sessionId?: unknown; sessionFile?: unknown };
        if (typeof record.sessionId === 'string') nativeSessionId = record.sessionId;
        if (typeof record.sessionFile === 'string') sessionFile = record.sessionFile;
      } catch {
        // first turn has no saved mapping yet
      }
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
      const child: RuntimeChildProcess = {
        pid: 2468,
        stdin,
        stdout,
        stderr,
        kill() {
          setImmediate(() => emitter.emit('exit', 0, null));
          return true;
        },
        on(event, listener) {
          emitter.on(event, listener);
          return child;
        }
      };
      const send = (value: unknown): void => { stdout.write(`${JSON.stringify(value)}\n`); };
      const exit = (code = 0): void => { setImmediate(() => emitter.emit('exit', code, null)); };
      if (args.includes('auth')) {
        stdout.write(options.authOutput ?? JSON.stringify({
          status: options.authStatus ?? 'ready',
          provider: PROVIDER,
          ...(options.authStatus === 'ready' ? { authType: 'api_key' } : { reason: 'not logged in' })
        }));
        exit(options.authStatus === 'invalid' ? 2 : options.authStatus === 'not_ready' ? 1 : 0);
        return child;
      }
      const models = options.models ?? MODELS;
      let buffer = '';
      stdin.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim() === '') continue;
          const message = JSON.parse(line) as Record<string, unknown>;
          const id = message.id;
          if (typeof id !== 'string') continue;
          switch (message.type) {
            case 'get_available_models':
              send({ id, type: 'response', command: 'get_available_models', success: true, data: { models } });
              break;
            case 'set_model':
              send({
                id,
                type: 'response',
                command: 'set_model',
                success: true,
                data: models[0] ?? MODELS[0]
              });
              break;
            case 'get_available_thinking_levels':
              send({
                id,
                type: 'response',
                command: 'get_available_thinking_levels',
                success: true,
                data: { levels: ['off', 'minimal', 'low', 'medium', 'high'] }
              });
              break;
            case 'get_state':
              send({
                id,
                type: 'response',
                command: 'get_state',
                success: true,
                data: {
                  model: models[0] ?? MODELS[0],
                  thinkingLevel: 'high',
                  sessionId: nativeSessionId,
                  sessionFile
                }
              });
              break;
            case 'prompt': {
              prompts.push(message);
              send({ id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
              if (options.assistant !== undefined) {
                mkdirSync(path.dirname(sessionFile), { recursive: true });
                writeFileSync(sessionFile, `${JSON.stringify({ role: 'assistant' })}\n`, {
                  mode: 0o600
                });
                const text = options.assistant.text ?? 'shape';
                send({ type: 'message_start', message: { role: 'assistant' } });
                send({
                  type: 'message_update',
                  assistantMessageEvent: { type: 'text_delta', delta: text }
                });
                send({
                  type: 'message_end',
                  message: {
                    role: 'assistant',
                    stopReason: 'stop',
                    content: [{ type: 'text', text }],
                    ...(options.assistant.nested === true
                      ? {
                          model: {
                            provider: options.assistant.provider,
                            model: options.assistant.model
                          }
                        }
                      : {
                          provider: options.assistant.provider,
                          model: options.assistant.model
                        }),
                    ...(options.assistant.thinkingLevel === undefined
                      ? {}
                      : { thinkingLevel: options.assistant.thinkingLevel })
                  }
                });
                send({ type: 'agent_settled', aborted: false });
              }
              break;
            }
            case 'abort':
              send({ id, type: 'response', command: 'abort', success: true });
              break;
            default:
              send({ id, type: 'response', command: message.type, success: false, error: 'unsupported' });
          }
        }
      });
      stdin.on('end', () => exit(0));
      return child;
    }
  };
  return { spawner, records, prompts };
}

function mockPiOarAdapter(overrides: Partial<OarRuntimeAdapter> = {}): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '1.5.2'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => undefined),
    providers: vi.fn(async () => [
      { providerId: PROVIDER, configured: true, methods: [] }
    ]),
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
    piAgentDirectory: configDir,
    ...(environment === undefined ? {} : { piEnvironment: environment }),
    oarAdapter
  });
}

function service(root: string, spawner: RuntimeProcessSpawner) {
  return new PiNativeService({
    store: store(),
    runtimeId: RUNTIME_ID,
    dataRoot: path.join(root, 'runtime'),
    piAgentDirectory: path.join(root, 'agent'),
    piEnvironment: { HOME: path.join(root, 'home') },
    processSpawner: spawner,
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });
}

describe('Pi continuation identity', () => {
  it('rejects a missing transcript after the session was observed ready, without a new Session or prompt', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    mkdirSync(agent, { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner, records } = fakePi();
    const native = service(root, spawner);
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
    const session = await native.createSession({ preparationId: preparation.preparationId });
    const directory = piSessionDirectory(path.join(root, 'runtime'), session.nativeSessionId);
    const transcript = path.join(directory, 'transcript.jsonl');
    writeFileSync(transcript, '\n', { mode: 0o600 });
    await writePiSessionRecord(directory, { sessionId: session.nativeSessionId, sessionFile: transcript });
    await expect(native.getSession(session.nativeSessionId)).resolves.toMatchObject({ status: 'ready' });
    rmSync(path.join(directory, 'session.json'), { force: true });
    const before = records.length;
    const port = await native.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    await expect(port.prompt({ messageId: 'message-1', text: 'hello' })).rejects.toMatchObject({
      reasonCode: 'session_reconcile_not_found'
    });
    expect(records).toHaveLength(before);
  });
});

describe('Pi public execution route', () => {
  it('preserves the native provider/model in reportedModel without inventing effort', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    for (const dir of [agent, home, workspace]) mkdirSync(dir, { recursive: true });
    const { spawner } = fakePi({
      assistant: { provider: PROVIDER, model: MODEL, text: 'public route' }
    });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) for (const statement of migration.statements) db.exec(statement);
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      probeVersion: async () => 'v1.5.2',
      processSpawner: spawner,
      piAgentDirectory: agent,
      piEnvironment: { HOME: home },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: { async read() { throw new Error('unused'); } }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });
      const receipt = await runtime.executions.start({
        operationId: '11111111-1111-4111-8111-111111111111',
        runtimeId: installation.runtimeId,
        workspaceDirectory: workspace,
        input: { text: 'public route' },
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
      expect(receipt.status).toBe('accepted');
      const deadline = Date.now() + 5000;
      let snapshot = await runtime.executions.observe(receipt.executionId!);
      while (snapshot.state !== 'succeeded' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        snapshot = await runtime.executions.observe(receipt.executionId!);
      }
      expect(snapshot.state).toBe('succeeded');
      expect(snapshot.requestedModel).toEqual({
        providerId: PROVIDER,
        modelId: MODEL,
        variant: 'high'
      });
      expect(snapshot.reportedModel).toEqual({
        providerId: PROVIDER,
        modelId: MODEL
      });
      const stored = db
        .prepare('SELECT reported_model_json FROM runtime_executions WHERE execution_id = ?')
        .get(receipt.executionId!) as { reported_model_json?: string | null };
      expect(stored.reported_model_json).toContain(PROVIDER);
      expect(stored.reported_model_json).toContain(MODEL);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('Pi native message shape', () => {
  async function runTurn(assistant: {
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    text?: string;
    nested?: boolean;
  }) {
    const root = temp();
    mkdirSync(path.join(root, 'agent'), { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner } = fakePi({ assistant });
    const native = service(root, spawner);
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
    const session = await native.createSession({ preparationId: preparation.preparationId });
    const directory = piSessionDirectory(path.join(root, 'runtime'), session.nativeSessionId);
    const transcript = path.join(directory, 'transcript.jsonl');
    writeFileSync(transcript, '\n', { mode: 0o600 });
    await writePiSessionRecord(directory, { sessionId: session.nativeSessionId, sessionFile: transcript });
    await native.getSession(session.nativeSessionId);
    const port = await native.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    await port.prompt({ messageId: 'message-1', text: 'shape' });
    const messages = await port.listMessages();
    return messages.find((message) => message.type === 'assistant');
  }

  it('reads the actual top-level provider/model and does not claim a missing effort', async () => {
    const assistant = await runTurn({
      provider: PROVIDER,
      model: MODEL,
      text: 'top level'
    });
    expect(assistant?.model).toEqual({ providerID: PROVIDER, id: MODEL });
    expect(assistant?.modelSource).toBe('reported');
  });

  it('keeps a reported thinking level and still accepts the older nested model shape', async () => {
    const reported = await runTurn({
      provider: PROVIDER,
      model: MODEL,
      thinkingLevel: 'high',
      text: 'with effort'
    });
    expect(reported?.model).toEqual({
      providerID: PROVIDER,
      id: MODEL,
      variant: 'high'
    });
    const nested = await runTurn({
      provider: PROVIDER,
      model: MODEL,
      text: 'nested',
      nested: true
    });
    expect(nested?.model).toEqual({ providerID: PROVIDER, id: MODEL });
    expect(nested?.modelSource).toBe('reported');
  });

  it('keeps configured model and effort as configured evidence when Native reports none', async () => {
    const assistant = await runTurn({ text: 'configured' });
    expect(assistant?.model).toEqual({
      providerID: PROVIDER,
      id: MODEL,
      variant: 'high'
    });
    expect(assistant?.modelSource).toBe('configured');
  });
});

describe('Pi installation identity', () => {
  it('registers Pi with truthful native capabilities and rejects an unknown kind', async () => {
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
        session: { status: 'supported' },
        execution: { status: 'supported' },
        move: { status: 'unsupported', reasonCode: 'pi_session_move_unsupported' },
        approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions' },
        resources: { status: 'unsupported', reasonCode: 'pi_resources_unsupported' }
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
    expect(status.models).toEqual([{
      providerId: PROVIDER,
      modelId: MODEL,
      displayName: 'Synthetic',
      defaultEffort: 'high',
      efforts: ['off', 'minimal', 'low', 'medium', 'high'],
      catalogSource: 'live'
    }]);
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

describe('Pi image input', () => {
  it('sends ordered PNG RPC images only for a model reporting image input', async () => {
    const root = temp();
    mkdirSync(path.join(root, 'agent'), { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner, prompts } = fakePi({
      models: [
        {
          id: MODEL,
          provider: PROVIDER,
          name: 'Synthetic',
          reasoning: true,
          input: ['text', 'image']
        }
      ],
      assistant: { provider: PROVIDER, model: MODEL }
    });
    const native = service(root, spawner);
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
    const session = await native.createSession({ preparationId: preparation.preparationId });
    const port = await native.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('pixel')
    ]);
    await port.prompt({
      messageId: 'msg_00000000000000000000000001',
      text: '',
      images: [{ mimeType: 'image/png', data: png }]
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.message).toBe('');
    expect(prompts[0]!.images).toEqual([
      { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
    ]);
  });

  it('rejects image input for a text-only model before prompting', async () => {
    const root = temp();
    mkdirSync(path.join(root, 'agent'), { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner, prompts } = fakePi({
      models: [{ id: MODEL, provider: PROVIDER, name: 'Text', input: ['text'] }],
      assistant: { provider: PROVIDER, model: MODEL }
    });
    const native = service(root, spawner);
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
    const session = await native.createSession({ preparationId: preparation.preparationId });
    const port = await native.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    await expect(
      port.prompt({
        messageId: 'msg_00000000000000000000000002',
        text: '',
        images: [
          {
            mimeType: 'image/png',
            data: Buffer.from('89504e470d0a1a0a706978656c', 'hex')
          }
        ]
      })
    ).rejects.toMatchObject({ reasonCode: 'pi_image_unsupported' });
    expect(prompts).toEqual([]);
  });
});

describe('Pi profile resolution', () => {
  it('resolves a home-prefixed selected profile for status and preparation', async () => {
    const root = temp();
    const home = path.join(root, 'home');
    const selected = path.join(home, '.pi', 'second');
    mkdirSync(selected, { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner } = fakePi();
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

    const native = new PiNativeService({
      store: store(),
      runtimeId: RUNTIME_ID,
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: '~/.pi/second',
      piEnvironment: { HOME: home },
      processSpawner: spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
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
        instructions: ['PI_ROLE_TEST'],
        skills: [],
        mcp: []
      }
    });
    expect(preparation.status).toBe('ready');
  });

  it('uses the environment-selected home profile for preparation and rejects an environment relative path', async () => {
    const root = temp();
    const home = path.join(root, 'home');
    mkdirSync(path.join(home, '.pi', 'second'), { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner } = fakePi();
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = '~/.pi/second';
      const native = new PiNativeService({
        store: store(),
        runtimeId: RUNTIME_ID,
        dataRoot: path.join(root, 'runtime'),
        piEnvironment: { HOME: home },
        processSpawner: spawner,
        authorizer: new LocalOwnerRuntimeAuthorizer()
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

      process.env.PI_CODING_AGENT_DIR = 'relative-profile';
      const relative = new PiNativeService({
        store: store(),
        runtimeId: RUNTIME_ID,
        dataRoot: path.join(root, 'runtime-relative'),
        piEnvironment: { HOME: home },
        processSpawner: spawner,
        authorizer: new LocalOwnerRuntimeAuthorizer()
      });
      await expect(relative.prepare({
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
      })).rejects.toMatchObject({ reasonCode: 'pi_agent_dir_relative' });
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it('rejects an ordinary relative profile instead of silently using the default profile', async () => {
    const root = temp();
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner, records } = fakePi();
    const adapter = mockPiOarAdapter();
    await expect(new OarNativeStatusService({
      store: store(),
      dataRoot: path.join(root, 'runtime-status'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      piAgentDirectory: 'relative-profile',
      piEnvironment: { HOME: path.join(root, 'home') },
      oarAdapter: adapter
    }).inspect({ runtimeId: RUNTIME_ID, providerId: PROVIDER })).rejects.toMatchObject({
      reasonCode: 'pi_agent_dir_relative'
    });
    expect(adapter.providers).not.toHaveBeenCalled();
    const native = new PiNativeService({
      store: store(),
      runtimeId: RUNTIME_ID,
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: 'relative-profile',
      piEnvironment: { HOME: path.join(root, 'home') },
      processSpawner: spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    await expect(native.prepare({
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
    })).rejects.toMatchObject({ reasonCode: 'pi_agent_dir_relative' });
    expect(records).toEqual([]);
  });

  it('keeps the no-provider login command executable and the /login guidance separate', () => {
    const guidance = piLoginGuidance('/opt/pi');
    expect(guidance.display).toBe("'/opt/pi'");
    expect(guidance.hint).toContain('/login');
    expect(guidance.display).not.toContain('/login');
    expect(piLoginGuidance('/opt/pi', PROVIDER, '/opt/pi profile').display).toBe("PI_CODING_AGENT_DIR='/opt/pi profile' '/opt/pi' auth login 'workbench-probe'");
  });
});

describe('Pi transcript identity', () => {
  it('rejects a recorded transcript that disappeared before sending a prompt', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    mkdirSync(agent, { recursive: true });
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    const { spawner, records } = fakePi();
    const native = service(root, spawner);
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
    const session = await native.createSession({ preparationId: preparation.preparationId });
    const directory = piSessionDirectory(path.join(root, 'runtime'), session.nativeSessionId);
    await writePiSessionRecord(directory, {
      sessionId: session.nativeSessionId,
      sessionFile: path.join(directory, 'missing.jsonl')
    });
    await expect(native.getSession(session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_reconcile_not_found'
    });
    const port = await native.openExecutionPort(session.nativeSessionId, preparation.preparationId);
    await expect(port.prompt({ messageId: 'message-1', text: 'hello' })).rejects.toMatchObject({
      reasonCode: 'session_reconcile_not_found'
    });
    expect(records.some((args) => args.includes('--session'))).toBe(false);
  });
});

describe('OAR1-R1-03 execution capability gate', () => {
  it('rejects SDK-missing Pi at public nativeSessions.prepare with zero writes and zero spawns', async () => {
    const root = temp();
    const workspace = path.join(root, 'workspace');
    const agent = path.join(root, 'agent');
    const dataRoot = path.join(root, 'runtime-data');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agent, { recursive: true });

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    let spawnCount = 0;
    const spawner: RuntimeProcessSpawner = {
      spawn(): RuntimeChildProcess {
        spawnCount += 1;
        throw new Error('must not spawn when Pi SDK dependency is missing');
      }
    };

    let authorizations = 0;
    const baseAuthorizer = new LocalOwnerRuntimeAuthorizer();
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        authorizations += 1;
        baseAuthorizer.authorize(action, context);
      }
    };

    const adapter = mockPiOarAdapter({
      probeInstallation: vi.fn(async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/opt/pi',
        version: '1.5.2',
        sdkDependencyMissing: true
      }))
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      piAgentDirectory: agent,
      piEnvironment: { HOME: root },
      processSpawner: spawner,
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
        workspaceDirectory: workspace,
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
      expect(spawnCount).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_preparations').get()).toEqual({ count: 0 });
    } finally {
      mkdirSpy.mockRestore();
      mkdtempSpy.mockRestore();
      await runtime.close();
      db.close();
    }
  });

  it('blocks createSession, openExecutionPort, and openRecoveryPort on degraded Pi without blocking dispose', async () => {
    const root = temp();
    const agent = path.join(root, 'agent');
    const workspace = path.join(root, 'workspace');
    mkdirSync(agent, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const runtimeStore = store('pi');
    const { spawner } = fakePi();
    const native = new PiNativeService({
      store: runtimeStore,
      runtimeId: RUNTIME_ID,
      dataRoot: path.join(root, 'runtime'),
      piAgentDirectory: agent,
      piEnvironment: { HOME: root },
      processSpawner: spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });

    const preparation = await native.prepare({
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      workspaceDirectory: workspace,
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
    const session = await native.createSession({ preparationId: preparation.preparationId });

    runtimeStore.updateInstallationVersion(RUNTIME_ID, 'v1.5.2', {
      session: { status: 'unsupported', reasonCode: 'pi_sdk_dependency_missing', constraints: {} },
      execution: { status: 'unsupported', reasonCode: 'pi_sdk_dependency_missing', constraints: {} }
    });

    await expect(
      native.createSession({ preparationId: preparation.preparationId })
    ).rejects.toMatchObject({
      code: 'runtime_unavailable',
      reasonCode: 'pi_sdk_dependency_missing'
    });
    await expect(
      native.openExecutionPort(session.nativeSessionId, preparation.preparationId)
    ).rejects.toMatchObject({
      code: 'runtime_unavailable',
      reasonCode: 'pi_sdk_dependency_missing'
    });
    await expect(native.openRecoveryPort()).rejects.toMatchObject({
      code: 'runtime_unavailable',
      reasonCode: 'pi_sdk_dependency_missing'
    });
    await expect(native.dispose()).resolves.toBeUndefined();
  });

  it('enforces unsupported capabilities consistently across codex, claude, and pending-cutover CLIs with zero writes', async () => {
    const root = temp();
    const workspace = path.join(root, 'workspace');
    const dataRoot = path.join(root, 'runtime-data');
    mkdirSync(workspace, { recursive: true });

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    let spawnCount = 0;
    const spawner: RuntimeProcessSpawner = {
      spawn(): RuntimeChildProcess {
        spawnCount += 1;
        throw new Error('must not spawn for unsupported installation');
      }
    };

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
      })
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      codexHomeDirectory: path.join(root, 'missing-codex-home'),
      claudeConfigDirectory: path.join(root, 'missing-claude-config'),
      claudeEnvironment: { ANTHROPIC_API_KEY: 'sk-ant-should-not-create-dir' },
      processSpawner: spawner,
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
          workspaceDirectory: workspace,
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
          workspaceDirectory: workspace,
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

      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: dsh.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: workspace,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'oar_session_pending_cutover'
      });

      expect(existsSync(dataRoot)).toBe(false);
      expect(existsSync(path.join(root, 'missing-claude-config'))).toBe(false);
      expect(spawnCount).toBe(0);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});
