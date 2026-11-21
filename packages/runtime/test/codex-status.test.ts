import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

import { CodexNativeService } from '../src/codex-service.js';

import {
  CodexNativeStatusService,
  LocalOwnerRuntimeAuthorizer,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeProcessSpawner
} from '../src/index.js';

const directories: string[] = [];
function temp(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-codex-status-'));
  directories.push(directory);
  return directory;
}
function store(root: string, kind = 'codex'): RuntimeStore {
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

function fakeCodexSpawner(handler: (message: Record<string, unknown>, send: (value: unknown) => void) => void): RuntimeProcessSpawner {
  return {
    spawn() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const emitter = new EventEmitter();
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
          handler(message, (value) => stdout.write(`${JSON.stringify(value)}\n`));
        }
      });
      stdin.on('end', () => queueMicrotask(() => emitter.emit('exit', 0, null)));
      const child: RuntimeChildProcess = {
        pid: 1234,
        stdin,
        stdout,
        stderr,
        kill() {
          queueMicrotask(() => emitter.emit('exit', 0, null));
          return true;
        },
        on(event, listener) {
          emitter.on(event, listener);
          return child;
        }
      };
      return child;
    }
  };
}

function appServer(
  account: unknown,
  requiresOpenaiAuth: boolean,
  settings: Record<string, unknown> = { type: 'customGateway', auth: { mode: 'none' } },
  providerId = 'fixture'
) {
  return fakeCodexSpawner((message, send) => {
    const id = message.id;
    if (typeof id !== 'number') return;
    if (message.method === 'initialize') {
      send({ id, result: { userAgent: 'fixture', codexHome: '/fixture', platformFamily: 'unix', platformOs: 'darwin' } });
    } else if (message.method === 'account/read') {
      send({ id, result: { account, requiresOpenaiAuth } });
    } else if (message.method === 'modelProvider/list') {
      send({ id, result: { data: [{ id: providerId, name: providerId, settings }], defaultProviderId: providerId, canChangeDefault: true } });
    } else if (message.method === 'model/list') {
      send({
        id,
        result: {
          data: [
            {
              id: 'gpt-6.2-sol',
              displayName: 'GPT-6.2 Sol',
              hidden: false,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low' },
                { reasoningEffort: 'high' }
              ],
              isDefault: true
            },
            {
              id: 'hidden-model',
              displayName: 'Hidden',
              hidden: true,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }]
            }
          ]
        }
      });
    }
  });
}

describe('Codex installation identity', () => {
  it('registers Codex with truthful native capabilities and rejects an unknown kind', async () => {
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
      expect(installation.capabilities).toMatchObject({
        metadata: { status: 'supported' },
        session: { status: 'supported' },
        execution: { status: 'supported' },
        move: { status: 'unsupported' },
        approvals: { status: 'unsupported' },
        resources: { status: 'unsupported' }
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

describe('Codex native account metadata', () => {
  it('reads typed account presence and the live per-model effort catalog without exposing values', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const service = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      processSpawner: appServer({ type: 'chatgpt', email: 'secret@example.invalid', planType: 'pro' }, true, { type: 'openai' }, 'openai')
    });
    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(status.nativeStore).toEqual({ status: 'ready' });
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
    expect(JSON.stringify(status)).not.toContain('secret@example.invalid');
    expect(JSON.stringify(status)).not.toContain('chatgpt');
  });

  it('distinguishes typed absence with official login guidance from unknown or malformed account data', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const absent = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      processSpawner: appServer(null, true, { type: 'openai' }, 'openai')
    });
    const absentStatus = await absent.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(absentStatus.auth).toMatchObject({ status: 'absent', reasonCode: 'no_native_account' });
    expect(absentStatus.login?.display).toContain('login');
  });

  it('does not infer OpenAI login when the provider list cannot be read', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const spawner = fakeCodexSpawner((message, send) => {
      const id = message.id;
      if (typeof id !== 'number') return;
      if (message.method === 'initialize') {
        send({ id, result: { userAgent: 'fixture', codexHome: home, platformFamily: 'unix', platformOs: 'darwin' } });
      } else if (message.method === 'account/read') {
        send({ id, result: { account: null, requiresOpenaiAuth: true } });
      } else if (message.method === 'modelProvider/list') {
        send({ id, error: { code: -32603, message: 'provider metadata unavailable' } });
      } else if (message.method === 'model/list') {
        send({
          id,
          result: {
            data: [{
              id: 'gpt-6.2-sol',
              hidden: false,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }]
            }]
          }
        });
      }
    });
    const service = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      processSpawner: spawner
    });
    const status = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(status.auth).toEqual({
      providerId: 'openai',
      status: 'unknown',
      reasonCode: 'native_provider_list_unavailable'
    });
    expect(status.login).toBeUndefined();
  });

  it('reports a custom provider with auth mode none as present without inventing an account', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const service = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      processSpawner: appServer(null, false)
    });
    const status = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(status.auth).toMatchObject({ status: 'present', reasonCode: 'native_provider_no_auth' });
    expect(status.login).toBeUndefined();
  });

  it('distinguishes a custom provider whose declared environment variable is unavailable from one that is configured', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    mkdirSync(home, { recursive: true });
    const provider = {
      type: 'customGateway',
      auth: { mode: 'environmentVariable', envKey: 'WB_FIXTURE_API_KEY' }
    };
    const missing = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      processSpawner: appServer(null, false, provider, 'fixture')
    });
    const missingStatus = await missing.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(missingStatus.auth).toEqual({
      providerId: 'fixture',
      status: 'absent',
      reasonCode: 'native_provider_env_missing',
      requiredEnvKey: 'WB_FIXTURE_API_KEY'
    });
    expect(missingStatus.login).toBeUndefined();

    const present = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: home,
      codexEnvironment: { WB_FIXTURE_API_KEY: 'not-returned' },
      processSpawner: appServer(null, false, provider, 'fixture')
    });
    const presentStatus = await present.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(presentStatus.auth).toEqual({
      providerId: 'fixture',
      status: 'present',
      reasonCode: 'native_provider_env_present',
      requiredEnvKey: 'WB_FIXTURE_API_KEY'
    });
    expect(presentStatus.login).toBeUndefined();
    expect(JSON.stringify(presentStatus)).not.toContain('not-returned');
  });

  it('rejects preparation when the selected provider requirement cannot be read', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const methods: string[] = [];
    const spawner = fakeCodexSpawner((message, send) => {
      methods.push(String(message.method));
      const id = message.id;
      if (typeof id !== 'number') return;
      if (message.method === 'initialize') {
        send({ id, result: { userAgent: 'fixture', codexHome: home, platformFamily: 'unix', platformOs: 'darwin' } });
      } else if (message.method === 'account/read') {
        send({ id, result: { account: null, requiresOpenaiAuth: true } });
      } else if (message.method === 'modelProvider/list') {
        send({ id, error: { code: -32603, message: 'provider metadata unavailable' } });
      } else if (message.method === 'model/list') {
        send({
          id,
          result: {
            data: [{
              id: 'gpt-6.2-sol',
              hidden: false,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }]
            }]
          }
        });
      }
    });
    const service = new CodexNativeService({
      store: store(root),
      runtimeId: '11111111-1111-4111-8111-111111111111',
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: home,
      processSpawner: spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    await expect(service.prepare({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      workspaceDirectory: workspace,
      settings: {
        roleRevision: 1,
        scopeId: '22222222-2222-4222-8222-222222222222',
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol', variant: 'low' },
        thinking: { variant: 'low' },
        instructions: [],
        skills: [],
        mcp: []
      }
    })).rejects.toMatchObject({ reasonCode: 'codex_provider_auth_unconfirmed' });
    expect(methods).not.toContain('thread/start');
  });

  it('rejects a custom provider with a missing declared env var before thread creation', async () => {
    const root = temp();
    const home = path.join(root, 'codex-home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const methods: string[] = [];
    const spawner = fakeCodexSpawner((message, send) => {
      methods.push(String(message.method));
      const id = message.id;
      if (typeof id !== 'number') return;
      if (message.method === 'initialize') {
        send({ id, result: { userAgent: 'fixture', codexHome: home, platformFamily: 'unix', platformOs: 'darwin' } });
      } else if (message.method === 'account/read') {
        send({ id, result: { account: null, requiresOpenaiAuth: false } });
      } else if (message.method === 'modelProvider/list') {
        send({
          id,
          result: {
            data: [{
              id: 'fixture',
              name: 'Fixture',
              settings: {
                type: 'customGateway',
                auth: { mode: 'environmentVariable', envKey: 'WB_FIXTURE_API_KEY' }
              }
            }],
            defaultProviderId: 'fixture',
            canChangeDefault: true
          }
        });
      } else if (message.method === 'model/list') {
        send({
          id,
          result: {
            data: [{
              id: 'gpt-6.2-sol',
              displayName: 'GPT-6.2 Sol',
              hidden: false,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              isDefault: true
            }]
          }
        });
      }
    });
    const service = new CodexNativeService({
      store: store(root),
      runtimeId: '11111111-1111-4111-8111-111111111111',
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: home,
      processSpawner: spawner,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    await expect(service.prepare({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      workspaceDirectory: workspace,
      settings: {
        roleRevision: 1,
        scopeId: '22222222-2222-4222-8222-222222222222',
        authSource: 'native_current',
        model: { providerId: 'fixture', modelId: 'gpt-6.2-sol', variant: 'high' },
        thinking: { variant: 'high' },
        instructions: [],
        skills: [],
        mcp: []
      }
    })).rejects.toMatchObject({ reasonCode: 'codex_provider_env_unavailable' });
    expect(methods).toContain('model/list');
    expect(methods).not.toContain('thread/start');
  });

  it('reports a missing store without spawning the native binary and never treats it as logged out', async () => {
    const root = temp();
    const spawn = vi.fn();
    const service = new CodexNativeStatusService({
      store: store(root),
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: path.join(root, 'missing-codex-home'),
      processSpawner: { spawn }
    });
    const status = await service.inspect({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(status.nativeStore).toEqual({ status: 'missing', reasonCode: 'codex_store_missing' });
    expect(status.auth).toMatchObject({ status: 'unknown', reasonCode: 'codex_store_missing' });
    expect(status.login?.display).toContain('login');
    expect(spawn).not.toHaveBeenCalled();
  });
});
