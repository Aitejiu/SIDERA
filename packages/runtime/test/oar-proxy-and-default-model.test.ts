import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DefaultOarRuntimeAdapter,
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  computeStoreLocationFingerprint,
  createRuntimeModule,
  defaultMakeFifo,
  resolveOarRuntimeEnvironment,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';
import { wrapSessionWithFifoAndRedaction } from '../src/oar/adapter.js';
import {
  extractProxySensitiveValues,
  redactProtocolValueWithSecrets,
  redactValueWithSecrets
} from '../src/oar/fifo-mcp-handoff.js';
import { createScriptedOarAdapter, SCOPE_ID, waitFor, workspace } from './oar-test-helpers.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function tempDir(prefix = 'workbench-rux4a-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createOpenCodeDataRoot(root: string): string {
  const dataDir = path.join(root, 'xdg-data');
  mkdirSync(path.join(dataDir, 'opencode'), { recursive: true });
  writeFileSync(path.join(dataDir, 'opencode', 'opencode.db'), '');
  return dataDir;
}

function createStoreWithInstallation(
  kind: string,
  executablePath = `/opt/test/${kind}`,
  version = kind === 'opencode' ? 'v2.4.3' : 'v1.6.0'
): { db: Database.Database; store: RuntimeStore; runtimeId: string } {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const store = new RuntimeStore(db as unknown as RuntimeDatabase);
  const runtimeId = '11111111-1111-4111-8111-111111111111';
  const installation: RuntimeInstallation = {
    runtimeId,
    kind,
    executablePath,
    version,
    capabilities: {},
    registeredAt: '2026-12-04T00:00:00.000Z'
  };
  store.createInstallation(installation);
  return { db, store, runtimeId };
}

function createStatusMockAdapter(overrides: Partial<OarRuntimeAdapter> = {}): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '2.4.3'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => undefined),
    providers: vi.fn(async () => [
      {
        providerId: 'opencode-go',
        name: 'OpenCode Go',
        configured: true,
        methods: [{ type: 'api_key' as const, label: 'API key' }]
      }
    ]),
    listModels: vi.fn(async () => ({ kind: 'ok' as const, models: [] })),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RUX-4A: OAR proxy environment safe forwarding', () => {
  it('forwards the 8 standard proxy keys from hostEnv into resolvedEnv.env while excluding unrelated host secrets', () => {
    const resolved = resolveOarRuntimeEnvironment('antigravity', {
      homeDirectory: '/tmp/home-proxy-test',
      pathEnvironment: '/usr/bin:/bin',
      tmpDirectory: '/tmp',
      hostEnv: {
        HOME: '/tmp/home-proxy-test',
        PATH: '/usr/bin:/bin',
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'socks5://127.0.0.1:7898',
        NO_PROXY: 'corp.local',
        http_proxy: 'http://127.0.0.1:7897',
        https_proxy: 'http://127.0.0.1:7897',
        all_proxy: 'socks5://127.0.0.1:7898',
        no_proxy: 'internal.local',
        OPENAI_API_KEY: 'sk-unrelated-host-secret',
        MY_SECRET: 'top-secret-must-not-forward'
      }
    });

    expect(resolved.env.HTTP_PROXY).toBe('http://127.0.0.1:7897');
    expect(resolved.env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(resolved.env.ALL_PROXY).toBe('socks5://127.0.0.1:7898');
    expect(resolved.env.http_proxy).toBe('http://127.0.0.1:7897');
    expect(resolved.env.https_proxy).toBe('http://127.0.0.1:7897');
    expect(resolved.env.all_proxy).toBe('socks5://127.0.0.1:7898');
    expect(resolved.env.NO_PROXY).toBe('corp.local,localhost,127.0.0.1,::1');
    expect(resolved.env.no_proxy).toBe('internal.local,localhost,127.0.0.1,::1');
    expect(resolved.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(resolved.env).not.toHaveProperty('MY_SECRET');
  });

  it('auto-populates loopback NO_PROXY and no_proxy when any proxy URL is active and preserves existing entries without duplicates', () => {
    const bareProxy = resolveOarRuntimeEnvironment('opencode', {
      homeDirectory: '/tmp/home-bare-proxy',
      nativeDataDirectory: '/tmp/data-bare-proxy',
      hostEnv: {
        HOME: '/tmp/home-bare-proxy',
        HTTPS_PROXY: 'http://127.0.0.1:7897'
      }
    });
    expect(bareProxy.env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(bareProxy.env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(bareProxy.env.no_proxy).toBe('localhost,127.0.0.1,::1');

    const withExistingNoProxy = resolveOarRuntimeEnvironment('opencode', {
      homeDirectory: '/tmp/home-existing-noproxy',
      nativeDataDirectory: '/tmp/data-existing-noproxy',
      hostEnv: {
        HOME: '/tmp/home-existing-noproxy',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: 'corp.local, 127.0.0.1, .internal, LOCALHOST'
      }
    });
    expect(withExistingNoProxy.env.NO_PROXY).toBe('corp.local,127.0.0.1,.internal,LOCALHOST,::1');
    expect(withExistingNoProxy.env.no_proxy).toBe('corp.local,127.0.0.1,.internal,LOCALHOST,::1');

    const lowercaseOnly = resolveOarRuntimeEnvironment('codex', {
      homeDirectory: '/tmp/home-lower-proxy',
      codexHomeDirectory: '/tmp/codex-lower-proxy',
      hostEnv: {
        HOME: '/tmp/home-lower-proxy',
        all_proxy: 'socks5h://127.0.0.1:1080'
      }
    });
    expect(lowercaseOnly.env.all_proxy).toBe('socks5h://127.0.0.1:1080');
    expect(lowercaseOnly.env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(lowercaseOnly.env.no_proxy).toBe('localhost,127.0.0.1,::1');

    const noProxyActive = resolveOarRuntimeEnvironment('antigravity', {
      homeDirectory: '/tmp/home-no-proxy',
      hostEnv: {
        HOME: '/tmp/home-no-proxy',
        HTTPS_PROXY: '   '
      }
    });
    expect(noProxyActive.env).not.toHaveProperty('HTTPS_PROXY');
    expect(noProxyActive.env).not.toHaveProperty('NO_PROXY');
    expect(noProxyActive.env).not.toHaveProperty('no_proxy');
  });

  it('supports runtimeEnvironmentOverrides proxy overrides and explicit empty-string clearing', () => {
    const overridden = resolveOarRuntimeEnvironment('antigravity', {
      homeDirectory: '/tmp/home-override',
      hostEnv: {
        HOME: '/tmp/home-override',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        HTTP_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: 'corp.local'
      },
      runtimeEnvironmentOverrides: {
        antigravity: {
          HTTPS_PROXY: 'http://127.0.0.1:9999',
          HTTP_PROXY: '',
          NO_PROXY: 'custom.local'
        }
      }
    });
    expect(overridden.env.HTTPS_PROXY).toBe('http://127.0.0.1:9999');
    expect(overridden.env).not.toHaveProperty('HTTP_PROXY');
    expect(overridden.env.NO_PROXY).toBe('custom.local,localhost,127.0.0.1,::1');
    expect(overridden.env.no_proxy).toBe('custom.local,localhost,127.0.0.1,::1');

    const clearedAll = resolveOarRuntimeEnvironment('antigravity', {
      homeDirectory: '/tmp/home-clear',
      hostEnv: {
        HOME: '/tmp/home-clear',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        https_proxy: 'http://127.0.0.1:7897',
        NO_PROXY: 'corp.local'
      },
      runtimeEnvironmentOverrides: {
        antigravity: {
          HTTPS_PROXY: '',
          https_proxy: '',
          NO_PROXY: ''
        }
      }
    });
    expect(clearedAll.env).not.toHaveProperty('HTTPS_PROXY');
    expect(clearedAll.env).not.toHaveProperty('https_proxy');
    expect(clearedAll.env).not.toHaveProperty('NO_PROXY');
    expect(clearedAll.env).not.toHaveProperty('no_proxy');

    const clearedNoProxyOnly = resolveOarRuntimeEnvironment('antigravity', {
      homeDirectory: '/tmp/home-clear-noproxy',
      hostEnv: {
        HOME: '/tmp/home-clear-noproxy',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: 'corp.local',
        no_proxy: 'corp.local'
      },
      runtimeEnvironmentOverrides: {
        antigravity: {
          NO_PROXY: '',
          no_proxy: ''
        }
      }
    });
    expect(clearedNoProxyOnly.env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(clearedNoProxyOnly.env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(clearedNoProxyOnly.env.no_proxy).toBe('localhost,127.0.0.1,::1');
  });

  it('never leaks proxy credentials into loginEnv or public login plan DTOs', async () => {
    const authProxy = 'http://alice:secret@127.0.0.1:7897';
    const root = tempDir();
    const { db, store, runtimeId } = createStoreWithInstallation('codex', '/opt/codex', 'v0.170.0');
    try {
      const resolved = resolveOarRuntimeEnvironment('codex', {
        homeDirectory: root,
        codexHomeDirectory: path.join(root, 'codex-home'),
        hostEnv: {
          HOME: root,
          HTTPS_PROXY: authProxy,
          HTTP_PROXY: authProxy,
          ALL_PROXY: authProxy,
          NO_PROXY: 'corp.local',
          https_proxy: authProxy,
          http_proxy: authProxy,
          all_proxy: authProxy,
          no_proxy: 'corp.local'
        },
        runtimeEnvironmentOverrides: {
          codex: {
            HTTPS_PROXY: authProxy
          }
        }
      });

      for (const key of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'NO_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
        'no_proxy'
      ]) {
        expect(resolved.loginEnv).not.toHaveProperty(key);
      }
      expect(JSON.stringify(resolved.loginEnv)).not.toContain('alice');
      expect(JSON.stringify(resolved.loginEnv)).not.toContain('secret');
      expect(JSON.stringify(resolved.loginEnv)).not.toContain('7897');

      const service = new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        homeDirectory: root,
        codexHomeDirectory: path.join(root, 'missing-codex-home'),
        hostEnv: {
          HOME: root,
          HTTPS_PROXY: authProxy,
          HTTP_PROXY: authProxy,
          ALL_PROXY: authProxy,
          NO_PROXY: 'corp.local'
        }
      });

      const plan = await service.planLogin({ runtimeId });
      const planJson = JSON.stringify(plan);
      expect(planJson).not.toContain('alice');
      expect(planJson).not.toContain('secret');
      expect(planJson).not.toContain('7897');
      expect(plan.env).not.toHaveProperty('HTTPS_PROXY');
      expect(plan.env).not.toHaveProperty('NO_PROXY');

      const status = await service.inspect({ runtimeId });
      expect(status.login).toBeDefined();
      const statusJson = JSON.stringify(status);
      expect(statusJson).not.toContain('alice');
      expect(statusJson).not.toContain('secret');
      expect(statusJson).not.toContain('7897');
    } finally {
      db.close();
    }
  });

  it('keeps computeStoreLocationFingerprint invariant across proxy environment changes', () => {
    const withoutProxy = resolveOarRuntimeEnvironment('opencode', {
      homeDirectory: '/tmp/home-fp',
      nativeDataDirectory: '/tmp/data-fp',
      hostEnv: { HOME: '/tmp/home-fp' }
    });
    const withProxy = resolveOarRuntimeEnvironment('opencode', {
      homeDirectory: '/tmp/home-fp',
      nativeDataDirectory: '/tmp/data-fp',
      hostEnv: {
        HOME: '/tmp/home-fp',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'socks5://127.0.0.1:7898',
        NO_PROXY: 'corp.local'
      }
    });
    const withDifferentProxy = resolveOarRuntimeEnvironment('opencode', {
      homeDirectory: '/tmp/home-fp',
      nativeDataDirectory: '/tmp/data-fp',
      hostEnv: {
        HOME: '/tmp/home-fp',
        HTTPS_PROXY: 'http://127.0.0.1:9999'
      }
    });

    const fp1 = computeStoreLocationFingerprint('opencode', 'native_current', withoutProxy);
    const fp2 = computeStoreLocationFingerprint('opencode', 'native_current', withProxy);
    const fp3 = computeStoreLocationFingerprint('opencode', 'native_current', withDifferentProxy);
    expect(fp2).toBe(fp1);
    expect(fp3).toBe(fp1);
  });

  it('delivers proxy vars and loopback NO_PROXY through real toOarEnv and buildControlledSessionEnv while stripping unrelated host secrets', async () => {
    const root = tempDir();
    const ws = workspace(root);
    const prevEnv = {
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      https_proxy: process.env.https_proxy,
      http_proxy: process.env.http_proxy,
      all_proxy: process.env.all_proxy,
      no_proxy: process.env.no_proxy,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      MY_SECRET: process.env.MY_SECRET
    };

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    try {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:7897';
      process.env.HTTP_PROXY = 'http://127.0.0.1:7897';
      process.env.ALL_PROXY = 'socks5://127.0.0.1:7898';
      delete process.env.NO_PROXY;
      delete process.env.https_proxy;
      delete process.env.http_proxy;
      delete process.env.all_proxy;
      delete process.env.no_proxy;
      process.env.OPENAI_API_KEY = 'sk-host-ambient-must-be-stripped';
      process.env.MY_SECRET = 'ambient-secret-must-be-stripped';

      // 1. Verify real DefaultOarRuntimeAdapter.toOarEnv -> child process environment
      const envDumpFile = path.join(root, 'child-env.json');
      const fakeAgy = path.join(root, 'fake-agy');
      writeFileSync(
        fakeAgy,
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({`,
          '  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,',
          '  HTTP_PROXY: process.env.HTTP_PROXY ?? null,',
          '  ALL_PROXY: process.env.ALL_PROXY ?? null,',
          '  NO_PROXY: process.env.NO_PROXY ?? null,',
          '  no_proxy: process.env.no_proxy ?? null,',
          '  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,',
          '  MY_SECRET: process.env.MY_SECRET ?? null',
          '}));',
          'console.log("Not logged in");',
          'process.exit(1);'
        ].join('\n'),
        { mode: 0o755 }
      );
      chmodSync(fakeAgy, 0o755);

      const resolved = resolveOarRuntimeEnvironment('antigravity', {
        homeDirectory: root
      });
      const realAdapter = new DefaultOarRuntimeAdapter();
      await realAdapter.authStatus(
        'antigravity',
        { kind: 'available', via: 'executable', command: fakeAgy, version: '1.6.0' },
        { env: resolved.env, timeoutMs: 5_000 }
      );
      const childObserved = JSON.parse(await readFile(envDumpFile, 'utf8')) as Record<
        string,
        string | null
      >;
      expect(childObserved).toEqual({
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        HTTP_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'socks5://127.0.0.1:7898',
        NO_PROXY: 'localhost,127.0.0.1,::1',
        no_proxy: 'localhost,127.0.0.1,::1',
        OPENAI_API_KEY: null,
        MY_SECRET: null
      });

      // 2. Verify buildControlledSessionEnv in OarNativeSessionService
      const harness = createScriptedOarAdapter();
      const runtime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-data'),
        secretReader: { async read() { throw new Error('unused'); } },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter,
        probeVersion: async () => 'v1.6.0'
      });
      try {
        const installation = await runtime.installations.register({
          executablePath: fakeAgy,
          kind: 'antigravity'
        });
        const prep = await runtime.nativeSessions.prepare({
          runtimeId: installation.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'google', modelId: 'gemini-4-neon-xhigh' },
            instructions: [],
            skills: [],
            mcp: []
          }
        });
        await runtime.nativeSessions.createSession({
          preparationId: prep.preparationId,
          workspaceDirectory: ws
        });
        expect(harness.openedSessions).toHaveLength(1);
        const sessionEnv = harness.openedSessions[0]!.options.env;
        expect(sessionEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
        expect(sessionEnv?.HTTP_PROXY).toBe('http://127.0.0.1:7897');
        expect(sessionEnv?.ALL_PROXY).toBe('socks5://127.0.0.1:7898');
        expect(sessionEnv?.NO_PROXY).toBe('localhost,127.0.0.1,::1');
        expect(sessionEnv?.no_proxy).toBe('localhost,127.0.0.1,::1');
        expect(sessionEnv?.OPENAI_API_KEY).toBeNull();
        expect(sessionEnv?.MY_SECRET).toBeNull();
      } finally {
        await runtime.close();
      }

      // 3. Verify empty-string runtimeEnvironmentOverrides strips proxy vars to null in buildControlledSessionEnv
      const clearedHarness = createScriptedOarAdapter();
      const clearedDb = new Database(':memory:');
      for (const migration of runtimeMigrations) {
        for (const statement of migration.statements) clearedDb.exec(statement);
      }
      const clearedRuntime = createRuntimeModule({
        database: clearedDb as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-data-cleared'),
        secretReader: { async read() { throw new Error('unused'); } },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: clearedHarness.adapter,
        probeVersion: async () => 'v1.6.0',
        runtimeEnvironmentOverrides: {
          antigravity: {
            HTTPS_PROXY: '',
            HTTP_PROXY: '',
            ALL_PROXY: ''
          }
        }
      });
      try {
        const installation = await clearedRuntime.installations.register({
          executablePath: fakeAgy,
          kind: 'antigravity'
        });
        const prep = await clearedRuntime.nativeSessions.prepare({
          runtimeId: installation.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'google', modelId: 'gemini-4-neon-xhigh' },
            instructions: [],
            skills: [],
            mcp: []
          }
        });
        await clearedRuntime.nativeSessions.createSession({
          preparationId: prep.preparationId,
          workspaceDirectory: ws
        });
        const clearedSessionEnv = clearedHarness.openedSessions[0]!.options.env;
        expect(clearedSessionEnv?.HTTPS_PROXY).toBeNull();
        expect(clearedSessionEnv?.HTTP_PROXY).toBeNull();
        expect(clearedSessionEnv?.ALL_PROXY).toBeNull();
        expect(clearedSessionEnv?.OPENAI_API_KEY).toBeNull();
      } finally {
        await clearedRuntime.close();
        clearedDb.close();
      }
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      db.close();
    }
  });
});

describe('RUX-4A: OpenCode read-only default model recognition', () => {
  it('marks the configured model from opencode.jsonc (comments, URLs, trailing commas) as isDefault and sorts it first without exposing apiKey', async () => {
    const root = tempDir();
    const dataDir = createOpenCodeDataRoot(root);
    const configDir = path.join(root, '.config', 'opencode');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      `{
        // Leading comment and URL inside string must remain intact
        "$schema": "https://opencode.ai/config.json",
        /* Block comment with // nested slashes and "quoted" text */
        "model": "opencode-go/deepseek-v4.1-flash", // inline comment after trailing comma
        "provider": {
          "opencode-go": {
            "options": {
              "apiKey": "sk-opencode-secret-must-never-leak",
            },
          },
        },
      }`
    );

    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    try {
      const adapter = createStatusMockAdapter({
        listModels: vi.fn(async () => ({
          kind: 'ok' as const,
          models: [
            { id: 'anthropic/claude-sonnet-4-5', displayName: 'Claude Sonnet' },
            { id: 'opencode-go/beam-contributor', displayName: 'Beam Contributor', default: true },
            { id: 'opencode-go/deepseek-v4.1-flash', displayName: 'DeepSeek v4.1 Flash' },
            { id: 'opencode-go/glm-5', displayName: 'GLM 5' }
          ]
        }))
      });
      const service = new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: { HOME: root },
        oarAdapter: adapter
      });

      const status = await service.inspect({ runtimeId });
      expect(status.models.map((m) => `${m.providerId}/${m.modelId}`)).toEqual([
        'opencode-go/deepseek-v4.1-flash',
        'anthropic/claude-sonnet-4-5',
        'opencode-go/beam-contributor',
        'opencode-go/glm-5'
      ]);
      expect(status.models[0]?.isDefault).toBe(true);
      expect(status.models[1]?.isDefault).toBeUndefined();
      expect(status.models[2]?.isDefault).toBeUndefined();
      expect(status.models[3]?.isDefault).toBeUndefined();
      expect(JSON.stringify(status)).not.toContain('sk-opencode-secret-must-never-leak');
    } finally {
      db.close();
    }
  });

  it('falls back to opencode.json and respects OPENCODE_CONFIG -> OPENCODE_CONFIG_DIR -> XDG_CONFIG_HOME precedence', async () => {
    const root = tempDir();
    const dataDir = createOpenCodeDataRoot(root);
    const xdgConfig = path.join(root, 'xdg-config');
    const customDir = path.join(root, 'custom-dir');
    const explicitFile = path.join(root, 'explicit.jsonc');
    mkdirSync(path.join(xdgConfig, 'opencode'), { recursive: true });
    mkdirSync(customDir, { recursive: true });

    writeFileSync(
      path.join(xdgConfig, 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'opencode-go/model-xdg' })
    );

    const models = [
      { id: 'opencode-go/beam-contributor' },
      { id: 'opencode-go/model-xdg' },
      { id: 'opencode-go/model-dir' },
      { id: 'openrouter/anthropic/claude-sonnet-4-5' }
    ];
    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    try {
      const adapter = createStatusMockAdapter({
        listModels: vi.fn(async () => ({ kind: 'ok' as const, models }))
      });

      // 1. XDG_CONFIG_HOME/opencode/opencode.json
      const xdgStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-1'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: { HOME: root, XDG_CONFIG_HOME: xdgConfig },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(xdgStatus.models[0]).toMatchObject({
        providerId: 'opencode-go',
        modelId: 'model-xdg',
        isDefault: true
      });

      // 2. OPENCODE_CONFIG_DIR overrides XDG_CONFIG_HOME
      writeFileSync(
        path.join(customDir, 'opencode.jsonc'),
        '{\n  "model": "opencode-go/model-dir",\n}\n'
      );
      const dirStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-2'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: { HOME: root, XDG_CONFIG_HOME: xdgConfig, OPENCODE_CONFIG_DIR: customDir },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(dirStatus.models[0]).toMatchObject({
        providerId: 'opencode-go',
        modelId: 'model-dir',
        isDefault: true
      });

      // 3. OPENCODE_CONFIG overrides OPENCODE_CONFIG_DIR (including multi-segment model id)
      writeFileSync(
        explicitFile,
        '/* explicit */ { "model": "openrouter/anthropic/claude-sonnet-4-5" }'
      );
      const explicitStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-3'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: {
          HOME: root,
          XDG_CONFIG_HOME: xdgConfig,
          OPENCODE_CONFIG_DIR: customDir,
          OPENCODE_CONFIG: explicitFile
        },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(explicitStatus.models[0]).toMatchObject({
        providerId: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4-5',
        isDefault: true
      });

      // 4. Higher-precedence file without top-level model falls through to lower-precedence file
      writeFileSync(explicitFile, '{ "theme": "dark" }');
      const fallthroughStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-4'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: {
          HOME: root,
          XDG_CONFIG_HOME: xdgConfig,
          OPENCODE_CONFIG_DIR: customDir,
          OPENCODE_CONFIG: explicitFile
        },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(fallthroughStatus.models[0]).toMatchObject({
        providerId: 'opencode-go',
        modelId: 'model-dir',
        isDefault: true
      });

      // 5. Higher-precedence explicit unmatched model takes precedence and does not fall back to lower layer
      writeFileSync(explicitFile, '{ "model": "opencode-go/not-available-now" }');
      const unmatchedHigherStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-5'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: root,
        hostEnv: {
          HOME: root,
          XDG_CONFIG_HOME: xdgConfig,
          OPENCODE_CONFIG_DIR: customDir,
          OPENCODE_CONFIG: explicitFile
        },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(unmatchedHigherStatus.models[0]?.modelId).toBe('beam-contributor');
      expect(unmatchedHigherStatus.models.some((m) => m.isDefault)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rejects symlinked config files or directories and oversized (>256 KiB) files while accepting <=256 KiB', async () => {
    const root = tempDir();
    const dataDir = createOpenCodeDataRoot(root);
    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    const adapter = createStatusMockAdapter({
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'opencode-go/beam-contributor' },
          { id: 'opencode-go/deepseek-v4.1-flash' }
        ]
      }))
    });

    try {
      // 1. Direct symlinked file rejected
      const realTarget = path.join(root, 'real-target.jsonc');
      writeFileSync(realTarget, '{"model":"opencode-go/deepseek-v4.1-flash"}');
      const symlinkHome = path.join(root, 'symlink-home');
      mkdirSync(path.join(symlinkHome, '.config', 'opencode'), { recursive: true });
      symlinkSync(realTarget, path.join(symlinkHome, '.config', 'opencode', 'opencode.jsonc'));

      const symlinkFileStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-sym-file'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: symlinkHome,
        hostEnv: { HOME: symlinkHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(symlinkFileStatus.models[0]?.modelId).toBe('beam-contributor');
      expect(symlinkFileStatus.models.some((m) => m.isDefault)).toBe(false);

      // 2. Symlinked parent directory rejected
      const realDir = path.join(root, 'real-opencode-dir');
      mkdirSync(realDir, { recursive: true });
      writeFileSync(path.join(realDir, 'opencode.jsonc'), '{"model":"opencode-go/deepseek-v4.1-flash"}');
      const symlinkDirHome = path.join(root, 'symlink-dir-home');
      mkdirSync(path.join(symlinkDirHome, '.config'), { recursive: true });
      symlinkSync(realDir, path.join(symlinkDirHome, '.config', 'opencode'));

      const symlinkDirStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-sym-dir'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: symlinkDirHome,
        hostEnv: { HOME: symlinkDirHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(symlinkDirStatus.models[0]?.modelId).toBe('beam-contributor');
      expect(symlinkDirStatus.models.some((m) => m.isDefault)).toBe(false);

      // 3. Oversized (256 KiB + 1 byte) rejected
      const oversizeHome = path.join(root, 'oversize-home');
      mkdirSync(path.join(oversizeHome, '.config', 'opencode'), { recursive: true });
      const prefix = '{"model":"opencode-go/deepseek-v4.1-flash"}';
      const padOversize = ' '.repeat(256 * 1024 + 1 - Buffer.byteLength(prefix, 'utf8'));
      writeFileSync(
        path.join(oversizeHome, '.config', 'opencode', 'opencode.jsonc'),
        `${prefix}${padOversize}`
      );
      const oversizeStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-oversize'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: oversizeHome,
        hostEnv: { HOME: oversizeHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(oversizeStatus.models[0]?.modelId).toBe('beam-contributor');
      expect(oversizeStatus.models.some((m) => m.isDefault)).toBe(false);

      // 4. Exact 256 KiB accepted
      const boundaryHome = path.join(root, 'boundary-home');
      mkdirSync(path.join(boundaryHome, '.config', 'opencode'), { recursive: true });
      const padExact = ' '.repeat(256 * 1024 - Buffer.byteLength(prefix, 'utf8'));
      writeFileSync(
        path.join(boundaryHome, '.config', 'opencode', 'opencode.jsonc'),
        `${prefix}${padExact}`
      );
      const boundaryStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-boundary'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: boundaryHome,
        hostEnv: { HOME: boundaryHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(boundaryStatus.models[0]).toMatchObject({
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        isDefault: true
      });
    } finally {
      db.close();
    }
  });

  it('never fabricates missing or disabled models and silently ignores malformed config', async () => {
    const root = tempDir();
    const dataDir = createOpenCodeDataRoot(root);
    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    const adapter = createStatusMockAdapter({
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'opencode-go/beam-contributor' },
          { id: 'opencode-go/disabled-model', disabled: 'deprecated' }
        ]
      }))
    });

    try {
      // 1. Unmatched model -> untouched, never fabricated
      const unmatchedHome = path.join(root, 'unmatched-home');
      mkdirSync(path.join(unmatchedHome, '.config', 'opencode'), { recursive: true });
      writeFileSync(
        path.join(unmatchedHome, '.config', 'opencode', 'opencode.jsonc'),
        '{"model": "opencode-go/nonexistent-model"}'
      );
      const unmatchedStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-unmatched'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: unmatchedHome,
        hostEnv: { HOME: unmatchedHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(unmatchedStatus.models).toEqual([
        {
          providerId: 'opencode-go',
          modelId: 'beam-contributor',
          catalogSource: 'live'
        }
      ]);

      // 2. Disabled model -> excluded by OAR projection, never fabricated
      writeFileSync(
        path.join(unmatchedHome, '.config', 'opencode', 'opencode.jsonc'),
        '{"model": "opencode-go/disabled-model"}'
      );
      const disabledStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-disabled'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: unmatchedHome,
        hostEnv: { HOME: unmatchedHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(disabledStatus.models).toEqual([
        {
          providerId: 'opencode-go',
          modelId: 'beam-contributor',
          catalogSource: 'live'
        }
      ]);

      // 3. Malformed JSONC / unclosed block comment -> silently ignored
      writeFileSync(
        path.join(unmatchedHome, '.config', 'opencode', 'opencode.jsonc'),
        '{"model": "opencode-go/beam-contributor" /* unclosed comment'
      );
      const malformedStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-malformed'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: unmatchedHome,
        hostEnv: { HOME: unmatchedHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(malformedStatus.models).toEqual([
        {
          providerId: 'opencode-go',
          modelId: 'beam-contributor',
          catalogSource: 'live'
        }
      ]);
    } finally {
      db.close();
    }
  });

  it('does not apply OpenCode config default model recognition to non-opencode runtimes', async () => {
    const root = tempDir();
    const configDir = path.join(root, '.config', 'opencode');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'opencode.jsonc'),
      '{"model":"google/gemini-4-neon-xhigh"}'
    );
    const { db, store, runtimeId } = createStoreWithInstallation('antigravity');
    try {
      const adapter = createStatusMockAdapter({
        authStatus: vi.fn(async () => ({ kind: 'logged_in' as const, source: 'agy status' })),
        providers: vi.fn(async () => undefined),
        listModels: vi.fn(async () => ({
          kind: 'ok' as const,
          models: [
            { id: 'google/gemini-3-flash' },
            { id: 'google/gemini-4-neon-xhigh' }
          ]
        }))
      });
      const status = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        homeDirectory: root,
        hostEnv: { HOME: root },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(status.models[0]?.modelId).toBe('gemini-3-flash');
      expect(status.models.some((m) => m.isDefault)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('RUX-4A R2 repairs: host-HTTP quota, proxy diagnostic redaction, TOCTOU identity, and loopback proof', () => {
  it('RUX-4A-01: passes real OAR accountUsageEnvironment for factory and kimi under host proxy/TLS env while stripping unrelated secrets and failing closed on explicit proxy overrides', async () => {
    const root = tempDir('workbench-rux4a-r2-01-');
    const prevEnv = {
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      https_proxy: process.env.https_proxy,
      http_proxy: process.env.http_proxy,
      all_proxy: process.env.all_proxy,
      no_proxy: process.env.no_proxy,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY
    };

    try {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:7897';
      delete process.env.HTTP_PROXY;
      delete process.env.ALL_PROXY;
      delete process.env.NO_PROXY;
      delete process.env.https_proxy;
      delete process.env.http_proxy;
      delete process.env.all_proxy;
      delete process.env.no_proxy;
      process.env.NODE_EXTRA_CA_CERTS = path.join(root, 'corp-ca.pem');
      process.env.OPENAI_API_KEY = 'sk-unrelated-must-be-stripped';

      const fakeDroid = path.join(root, 'fake-droid');
      writeFileSync(fakeDroid, '#!/bin/sh\necho "0.50.0"\n', { mode: 0o755 });
      chmodSync(fakeDroid, 0o755);

      const kimiDump = path.join(root, 'kimi-env.json');
      const fakeKimi = path.join(root, 'fake-kimi');
      writeFileSync(
        fakeKimi,
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(kimiDump)}, JSON.stringify({`,
          '  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,',
          '  NO_PROXY: process.env.NO_PROXY ?? null,',
          '  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null,',
          '  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null',
          '}));',
          'process.exit(1);'
        ].join('\n'),
        { mode: 0o755 }
      );
      chmodSync(fakeKimi, 0o755);

      const realAdapter = new DefaultOarRuntimeAdapter();

      // 1. Factory without explicit proxy override: passes real OAR accountUsageEnvironment (returns reauth_required, NOT UnsupportedOptionError!)
      const factoryEnv = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root
      });
      // Subprocess env still gets loopback NO_PROXY protection
      expect(factoryEnv.env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
      // Dedicated accountUsageEnv omits synthetic NO_PROXY
      expect(factoryEnv.accountUsageEnv).toBeDefined();
      expect(factoryEnv.accountUsageEnv).not.toHaveProperty('NO_PROXY');
      expect(factoryEnv.accountUsageEnv).not.toHaveProperty('no_proxy');

      const factoryUsage = await realAdapter.accountUsage(
        'factory',
        { kind: 'available', via: 'executable', command: fakeDroid, version: '0.50.0' },
        { env: factoryEnv.accountUsageEnv, timeoutMs: 5_000 }
      );
      expect(factoryUsage?.kind).toBe('reauth_required');

      // 2. Kimi without explicit proxy override: passes real OAR accountUsageEnvironment while stripping OPENAI_API_KEY
      const kimiEnv = resolveOarRuntimeEnvironment('kimi', {
        homeDirectory: root
      });
      expect(kimiEnv.accountUsageEnv).toBeDefined();
      const kimiUsage = await realAdapter.accountUsage(
        'kimi',
        { kind: 'available', via: 'executable', command: fakeKimi, version: '1.5.0' },
        { env: kimiEnv.accountUsageEnv, timeoutMs: 5_000 }
      );
      expect(kimiUsage?.kind).toBe('unsupported');
      const observedKimiEnv = JSON.parse(await readFile(kimiDump, 'utf8')) as Record<
        string,
        string | null
      >;
      expect(observedKimiEnv).toEqual({
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NO_PROXY: null,
        NODE_EXTRA_CA_CERTS: path.join(root, 'corp-ca.pem'),
        OPENAI_API_KEY: null
      });

      // 3. Explicit runtimeEnvironmentOverrides proxy override is forwarded faithfully and rejected fail-closed by OAR
      const overriddenFactoryEnv = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          factory: { HTTPS_PROXY: 'http://127.0.0.1:9999' }
        }
      });
      expect(overriddenFactoryEnv.accountUsageEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:9999');
      await expect(
        realAdapter.accountUsage(
          'factory',
          { kind: 'available', via: 'executable', command: fakeDroid, version: '0.50.0' },
          { env: overriddenFactoryEnv.accountUsageEnv, timeoutMs: 5_000 }
        )
      ).rejects.toMatchObject({ name: 'UnsupportedOptionError' });

      // 4. Explicit empty-string proxy clear is forwarded as null and rejected fail-closed by OAR
      const clearedFactoryEnv = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          factory: { HTTPS_PROXY: '' }
        }
      });
      expect(clearedFactoryEnv.accountUsageEnv?.HTTPS_PROXY).toBeNull();
      await expect(
        realAdapter.accountUsage(
          'factory',
          { kind: 'available', via: 'executable', command: fakeDroid, version: '0.50.0' },
          { env: clearedFactoryEnv.accountUsageEnv, timeoutMs: 5_000 }
        )
      ).rejects.toMatchObject({ name: 'UnsupportedOptionError' });

      // 5. Via OarNativeStatusService: normal host proxy succeeds (reauth_required), explicit override maps to account_usage_unavailable
      const { db, store, runtimeId } = createStoreWithInstallation('factory', fakeDroid, 'v0.50.0');
      try {
        const normalStatus = await new OarNativeStatusService({
          store,
          dataRoot: path.join(root, 'status-normal'),
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          homeDirectory: root,
          oarAdapter: realAdapter
        }).inspect({ runtimeId });
        expect(normalStatus.accountUsage?.status).toBe('reauth_required');

        const overrideStatus = await new OarNativeStatusService({
          store,
          dataRoot: path.join(root, 'status-override'),
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          homeDirectory: root,
          runtimeEnvironmentOverrides: {
            factory: { HTTPS_PROXY: 'http://127.0.0.1:9999' }
          },
          oarAdapter: realAdapter
        }).inspect({ runtimeId });
        expect(overrideStatus.accountUsage).toEqual({
          status: 'unavailable',
          reasonCode: 'account_usage_unavailable',
          windows: []
        });
      } finally {
        db.close();
      }
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('RUX-4A-02: redacts username-only proxy URLs and short proxy passwords across adapter diagnostics, session streams, and execution terminal events', async () => {
    const root = tempDir('workbench-rux4a-r2-02-');
    const ws = workspace(root);
    const usernameOnlyProxy = 'http://proxy_tok_only@127.0.0.1:7897';
    const shortPasswordProxy = 'http://alice:p9x4@127.0.0.1:7897';

    // 1. DefaultOarRuntimeAdapter.authStatus redacts username-only & short-password proxy leaks in returned diagnostics
    const fakeAgy = path.join(root, 'fake-agy-leak');
    writeFileSync(
      fakeAgy,
      [
        '#!/usr/bin/env node',
        `console.log("Proxy failed via ${usernameOnlyProxy} and ${shortPasswordProxy}; tok=proxy_tok_only pw=p9x4");`,
        'process.exit(1);'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeAgy, 0o755);

    const realAdapter = new DefaultOarRuntimeAdapter();
    const authDiag = await realAdapter.authStatus(
      'antigravity',
      { kind: 'available', via: 'executable', command: fakeAgy, version: '1.6.0' },
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: root,
          HTTP_PROXY: usernameOnlyProxy,
          HTTPS_PROXY: shortPasswordProxy
        },
        timeoutMs: 5_000
      }
    );
    const authJson = JSON.stringify(authDiag);
    expect(authJson).not.toContain('proxy_tok_only');
    expect(authJson).not.toContain('p9x4');
    expect(authJson).not.toContain('alice:p9x4@');

    // 2. extractProxySensitiveValues + redactValueWithSecrets unit checks (percent-decoded password, short alpha word boundary safety, and non-FIFO session stream)
    const extracted = extractProxySensitiveValues({
      HTTP_PROXY: usernameOnlyProxy,
      HTTPS_PROXY: shortPasswordProxy,
      ALL_PROXY: 'socks5h://alice:p%40x4@127.0.0.1:1080',
      all_proxy: 'http://bob:for@127.0.0.1:1080'
    });
    expect(extracted).toContain(usernameOnlyProxy);
    expect(extracted).toContain('proxy_tok_only@');
    expect(extracted).toContain('proxy_tok_only');
    expect(extracted).toContain(shortPasswordProxy);
    expect(extracted).toContain('alice:p9x4@');
    expect(extracted).toContain('p9x4');
    expect(extracted).toContain('p@x4');
    expect(extracted).toContain('for');

    const redactedMsg = redactValueWithSecrets(
      {
        note: 'format remains intact while pw=for, pw2=p9x4, decoded=p@x4, user=proxy_tok_only',
        rawUrl: 'socks5://extra_user:extra_pw@127.0.0.1:7897/v1'
      },
      extracted
    );
    expect(redactedMsg.note).toContain('format remains intact');
    expect(redactedMsg.note).not.toContain('pw=for');
    expect(redactedMsg.note).not.toContain('p9x4');
    expect(redactedMsg.note).not.toContain('p@x4');
    expect(redactedMsg.note).not.toContain('proxy_tok_only');
    expect(redactedMsg.rawUrl).toBe('socks5://[redacted]@127.0.0.1:7897/v1');

    // 2b. Non-FIFO real DefaultOarRuntimeAdapter.openSession with fake Codex app-server streaming events containing standalone short password & username token
    const fakeCodexStream = path.join(root, 'fake-codex-stream');
    writeFileSync(
      fakeCodexStream,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version") || args.includes("-V")) { console.log("codex-cli 0.170.0"); process.exit(0); }',
        'if (args.includes("--help") || args.includes("-h")) { console.log("Usage: codex app-server [OPTIONS]\\n  --listen <URI>"); process.exit(0); }',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === undefined) return;',
        '  const p = msg.params ?? {};',
        '  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex-cli 0.170.0" } });',
        '  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });',
        '  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_proxy_redact_1", cwd: p.cwd, model: p.model ?? "gpt-6.2-sol", modelProvider: "openai" }, model: p.model ?? "gpt-6.2-sol", reasoningEffort: p.reasoningEffort ?? "high" } });',
        '  if (msg.method === "turn/start") {',
        '    send({ id: msg.id, result: { turn: { id: "turn_1" } } });',
        '    setTimeout(() => {',
        '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_proxy_redact_1", turn: { id: "turn_1" } } });',
        `      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_proxy_redact_1", turnId: "turn_1", itemId: "item_1", delta: "proxy leak check ${usernameOnlyProxy} ${shortPasswordProxy} tok=proxy_tok_only pw=p9x4" } });`,
        `      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_proxy_redact_1", turn: { id: "turn_1", status: "failed", error: { message: "upstream refused ${usernameOnlyProxy} pw=p9x4" } } } });`,
        '    }, 10);',
        '    return;',
        '  }',
        '  send({ id: msg.id, result: {} });',
        '});',
        'rl.on("close", () => process.exit(0));',
        'process.on("SIGTERM", () => process.exit(0));'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeCodexStream, 0o755);

    const liveSession = await realAdapter.openSession(
      'codex',
      { kind: 'available', via: 'executable', command: fakeCodexStream, version: '0.170.0' },
      {
        cwd: ws,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: root,
          HTTP_PROXY: usernameOnlyProxy,
          HTTPS_PROXY: shortPasswordProxy
        }
      }
    );
    try {
      const streamedEvents: unknown[] = [];
      let done = false;
      const unsub = liveSession.events((evt) => {
        streamedEvents.push(evt);
        if (evt.kind === 'turn_ended') done = true;
      });
      await liveSession.prompt('ping');
      await waitFor(() => done, (v) => v === true, 5_000);
      unsub();
      const allSessionData = JSON.stringify({
        events: streamedEvents,
        records: liveSession.records()
      });
      expect(allSessionData).not.toContain('proxy_tok_only');
      expect(allSessionData).not.toContain('p9x4');
      expect(allSessionData).not.toContain('alice:p9x4@');
    } finally {
      await liveSession.dispose();
    }

    // 2c. DefaultOarRuntimeAdapter.openSession redacts thrown startup errors on non-FIFO sessions
    const fakeCodexLeak = path.join(root, 'fake-codex-leak');
    writeFileSync(
      fakeCodexLeak,
      [
        '#!/usr/bin/env node',
        `console.error("fatal proxy error ${usernameOnlyProxy} ${shortPasswordProxy} secret=p9x4 user=proxy_tok_only");`,
        'process.exit(1);'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeCodexLeak, 0o755);

    let openErrText = '';
    try {
      await realAdapter.openSession(
        'codex',
        { kind: 'available', via: 'executable', command: fakeCodexLeak, version: '0.170.0' },
        {
          cwd: ws,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: root,
            HTTP_PROXY: usernameOnlyProxy,
            HTTPS_PROXY: shortPasswordProxy
          }
        }
      );
    } catch (error) {
      openErrText = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
    }
    expect(openErrText.length).toBeGreaterThan(0);
    expect(openErrText).not.toContain('proxy_tok_only');
    expect(openErrText).not.toContain('p9x4');
    expect(openErrText).not.toContain('alice:p9x4@');

    // 3. ExecutionService terminal failure event redacts URL userinfo even when emitted directly by an unredacted session,
    //    AND full DefaultOarRuntimeAdapter + RuntimeExecutionService pipeline redacts standalone proxy_tok_only & p9x4 into SQLite events
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const harness = createScriptedOarAdapter({
      turn: async () => {
        throw new Error(
          `upstream failed through ${usernameOnlyProxy} and ${shortPasswordProxy} (password=p9x4)`
        );
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      probeVersion: async () => 'v1.6.0'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeAgy,
        kind: 'antigravity'
      });
      const receipt = await runtime.executions.start({
        operationId: '44444444-4444-4444-8444-444444444444',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'trigger proxy failure' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'google', modelId: 'gemini-4-neon' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (s) => s.state === 'failed'
      );
      expect(snap.state).toBe('failed');
      const page = await runtime.executions.events(receipt.executionId!, 0, 100);
      const eventsJson = JSON.stringify(page.events);
      expect(eventsJson).not.toContain('proxy_tok_only@');
      expect(eventsJson).not.toContain('alice:p9x4@');
      expect(eventsJson).not.toContain('p9x4');
      expect(eventsJson).toContain('http://[redacted]@127.0.0.1:7897');
    } finally {
      await runtime.close();
      db.close();
    }

    // 3b. Full production pipeline (DefaultOarRuntimeAdapter + RuntimeExecutionService) with proxy credentials in env
    const e2eDb = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) e2eDb.exec(statement);
    }
    const e2eRuntime = createRuntimeModule({
      database: e2eDb as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-e2e'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: realAdapter,
      probeVersion: async () => 'v0.170.0',
      runtimeEnvironmentOverrides: {
        codex: {
          HTTP_PROXY: usernameOnlyProxy,
          HTTPS_PROXY: shortPasswordProxy
        }
      }
    });
    try {
      const installation = await e2eRuntime.installations.register({
        executablePath: fakeCodexStream,
        kind: 'codex'
      });
      const receipt = await e2eRuntime.executions.start({
        operationId: '55555555-5555-4555-8555-555555555555',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'trigger e2e proxy redaction' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => e2eRuntime.executions.observe(receipt.executionId!),
        (s) => s.state === 'failed'
      );
      expect(snap.state).toBe('failed');
      const page = await e2eRuntime.executions.events(receipt.executionId!, 0, 100);
      const e2eEventsJson = JSON.stringify(page.events);
      expect(e2eEventsJson).not.toContain('proxy_tok_only');
      expect(e2eEventsJson).not.toContain('p9x4');
      expect(e2eEventsJson).not.toContain('alice:p9x4@');
    } finally {
      await e2eRuntime.close();
      e2eDb.close();
    }
  });

  it('RUX-4A-03: silently skips OpenCode config when parent directory or file identity changes concurrently between verify and open', async () => {
    const root = tempDir('workbench-rux4a-r2-03-');
    const dataDir = createOpenCodeDataRoot(root);
    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    const adapter = createStatusMockAdapter({
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'opencode-go/beam-contributor' },
          { id: 'opencode-go/deepseek-v4.1-flash' }
        ]
      }))
    });

    try {
      // Case 1: Parent directory swapped to symlink between pre-verify and fs.open
      const home1 = path.join(root, 'home-dir-swap');
      const opencodeDir1 = path.join(home1, '.config', 'opencode');
      const target1 = path.join(opencodeDir1, 'opencode.jsonc');
      const backupDir1 = path.join(root, 'backup-dir-1');
      const evilDir1 = path.join(root, 'evil-dir-1');
      mkdirSync(opencodeDir1, { recursive: true });
      mkdirSync(evilDir1, { recursive: true });
      writeFileSync(target1, '{"model":"opencode-go/beam-contributor"}');
      writeFileSync(path.join(evilDir1, 'opencode.jsonc'), '{"model":"opencode-go/deepseek-v4.1-flash"}');

      const originalOpen = fsPromises.open;
      let swappedDir = false;
      const openSpy1 = vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, flags, mode) => {
        if (!swappedDir && String(filePath) === path.resolve(target1)) {
          swappedDir = true;
          renameSync(opencodeDir1, backupDir1);
          symlinkSync(evilDir1, opencodeDir1);
        }
        return originalOpen(filePath, flags, mode);
      });
      try {
        const status1 = await new OarNativeStatusService({
          store,
          dataRoot: path.join(root, 'runtime-1'),
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          nativeDataDirectory: dataDir,
          homeDirectory: home1,
          hostEnv: { HOME: home1 },
          oarAdapter: adapter
        }).inspect({ runtimeId });
        expect(swappedDir).toBe(true);
        expect(status1.models[0]?.modelId).toBe('beam-contributor');
        expect(status1.models.some((m) => m.isDefault)).toBe(false);
      } finally {
        openSpy1.mockRestore();
      }

      // Case 2: Regular file atomically replaced (new inode) between pre-verify and fs.open
      const home2 = path.join(root, 'home-inode-swap');
      const opencodeDir2 = path.join(home2, '.config', 'opencode');
      const target2 = path.join(opencodeDir2, 'opencode.jsonc');
      const replacement2 = path.join(opencodeDir2, 'opencode.jsonc.new');
      mkdirSync(opencodeDir2, { recursive: true });
      writeFileSync(target2, '{"model":"opencode-go/beam-contributor"}');

      let swappedInode = false;
      const openSpy2 = vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, flags, mode) => {
        if (!swappedInode && String(filePath) === path.resolve(target2)) {
          swappedInode = true;
          writeFileSync(replacement2, '{"model":"opencode-go/deepseek-v4.1-flash"}');
          renameSync(replacement2, target2);
        }
        return originalOpen(filePath, flags, mode);
      });
      try {
        const status2 = await new OarNativeStatusService({
          store,
          dataRoot: path.join(root, 'runtime-2'),
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          nativeDataDirectory: dataDir,
          homeDirectory: home2,
          hostEnv: { HOME: home2 },
          oarAdapter: adapter
        }).inspect({ runtimeId });
        expect(swappedInode).toBe(true);
        expect(status2.models[0]?.modelId).toBe('beam-contributor');
        expect(status2.models.some((m) => m.isDefault)).toBe(false);
      } finally {
        openSpy2.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it('proves real loopback HTTP requests bypass a local stub proxy (0 hits) while non-loopback requests route through it (>= 1 hit) under buildControlledSessionEnv', async () => {
    const root = tempDir('workbench-rux4a-r2-loopback-');
    const ws = workspace(root);
    const prevEnv = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
      all_proxy: process.env.all_proxy,
      no_proxy: process.env.no_proxy
    };

    let proxyHits = 0;
    const proxyTargets: string[] = [];
    const proxyServer = http.createServer((req, res) => {
      proxyHits += 1;
      proxyTargets.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ via: 'stub-proxy', target: req.url }));
    });
    // Node 24 undici EnvHttpProxyAgent uses HTTP CONNECT tunnels even for plain HTTP proxy targets.
    proxyServer.on('connect', (req, clientSocket) => {
      proxyHits += 1;
      proxyTargets.push(req.url ?? '');
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.once('data', () => {
        const body = JSON.stringify({ via: 'stub-proxy', target: req.url });
        clientSocket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        );
      });
    });
    const targetServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ via: 'loopback-target', path: req.url }));
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;
    const targetPort = (targetServer.address() as { port: number }).port;

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    try {
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
      delete process.env.ALL_PROXY;
      delete process.env.NO_PROXY;
      delete process.env.http_proxy;
      delete process.env.https_proxy;
      delete process.env.all_proxy;
      delete process.env.no_proxy;

      const fakeCli = path.join(root, 'fake-cli');
      writeFileSync(fakeCli, '#!/bin/sh\necho "1.6.0"\n', { mode: 0o755 });
      chmodSync(fakeCli, 0o755);

      const harness = createScriptedOarAdapter();
      const runtime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-loopback'),
        secretReader: { async read() { throw new Error('unused'); } },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter,
        probeVersion: async () => 'v1.6.0'
      });
      let controlledOverlay: Readonly<Record<string, string | null>> | undefined;
      try {
        const installation = await runtime.installations.register({
          executablePath: fakeCli,
          kind: 'antigravity'
        });
        const prep = await runtime.nativeSessions.prepare({
          runtimeId: installation.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'google', modelId: 'gemini-4-neon' },
            instructions: [],
            skills: [],
            mcp: []
          }
        });
        await runtime.nativeSessions.createSession({
          preparationId: prep.preparationId,
          workspaceDirectory: ws
        });
        controlledOverlay = harness.openedSessions[0]!.options.env;
      } finally {
        await runtime.close();
      }

      const childEnv: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: '1' };
      for (const [k, v] of Object.entries(controlledOverlay ?? {})) {
        if (typeof v === 'string') childEnv[k] = v;
      }

      const probeLoopback = await execFileAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const r = await fetch(${JSON.stringify(`http://127.0.0.1:${targetPort}/ping`)}); console.log(JSON.stringify({ status: r.status, body: await r.json() }));`
        ],
        { encoding: 'utf8', env: childEnv, timeout: 10_000 }
      );
      expect(JSON.parse(probeLoopback.stdout.trim())).toEqual({
        status: 200,
        body: { via: 'loopback-target', path: '/ping' }
      });
      expect(proxyHits).toBe(0);

      const probeExternal = await execFileAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const r = await fetch("http://non-loopback.invalid/ping"); console.log(JSON.stringify({ status: r.status, body: await r.json() }));`
        ],
        { encoding: 'utf8', env: childEnv, timeout: 10_000 }
      );
      expect(JSON.parse(probeExternal.stdout.trim())).toMatchObject({
        status: 200,
        body: { via: 'stub-proxy' }
      });
      expect(proxyHits).toBeGreaterThanOrEqual(1);
      expect(proxyTargets.some((t) => t.includes('non-loopback.invalid'))).toBe(true);
    } finally {
      proxyServer.close();
      targetServer.close();
      db.close();
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('RUX-4A R3 repairs: protocol-aware redaction, cross-delta streaming redaction, raw accountUsage HTTP/TLS overrides, and non-blocking FIFO safety', () => {
  it('RUX-4A-04: preserves protocol discriminators/codes (busy) while redacting proxy URL/password in diagnostic reason/message across adapter and RuntimeExecutionService', async () => {
    const root = tempDir('workbench-rux4a-r3-04-');
    const ws = workspace(root);
    const busyProxy = 'http://alice:busy@127.0.0.1:7897';
    const busySecrets = extractProxySensitiveValues({ HTTPS_PROXY: busyProxy });
    expect(busySecrets).toContain('busy');

    // 1. Real DefaultOarRuntimeAdapter.openSession('codex') with proxy password === 'busy':
    //    when a turn is active, OAR returns { kind: 'rejected', code: 'busy', reason: 'busy' }.
    //    Protocol field `code` MUST remain 'busy' while diagnostic `reason` is redacted.
    const fakeCodexBusy = path.join(root, 'fake-codex-busy');
    writeFileSync(
      fakeCodexBusy,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version") || args.includes("-V")) { console.log("codex-cli 0.170.0"); process.exit(0); }',
        'if (args.includes("--help") || args.includes("-h")) { console.log("Usage: codex app-server [OPTIONS]\\n  --listen <URI>"); process.exit(0); }',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === undefined) return;',
        '  const p = msg.params ?? {};',
        '  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex-cli 0.170.0" } });',
        '  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_busy_1", cwd: p.cwd, model: p.model ?? "gpt-6.2-sol", modelProvider: "openai" }, model: p.model ?? "gpt-6.2-sol", reasoningEffort: p.reasoningEffort ?? "high" } });',
        '  if (msg.method === "turn/start") {',
        '    send({ id: msg.id, result: { turn: { id: "turn_busy_1" } } });',
        '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_busy_1", turn: { id: "turn_busy_1" } } });',
        '    return;',
        '  }',
        '  send({ id: msg.id, result: {} });',
        '});',
        'rl.on("close", () => process.exit(0));',
        'process.on("SIGTERM", () => process.exit(0));'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeCodexBusy, 0o755);

    const realAdapter = new DefaultOarRuntimeAdapter();
    const liveSession = await realAdapter.openSession(
      'codex',
      { kind: 'available', via: 'executable', command: fakeCodexBusy, version: '0.170.0' },
      {
        cwd: ws,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: root,
          HTTPS_PROXY: busyProxy
        }
      }
    );
    try {
      const firstOutcome = await liveSession.prompt('hold turn open');
      expect(firstOutcome.kind).toBe('accepted');
      const secondOutcome = await liveSession.prompt('hit busy');
      expect(secondOutcome.kind).toBe('rejected');
      if (secondOutcome.kind === 'rejected') {
        expect(secondOutcome.code).toBe('busy');
        expect(secondOutcome.reason).toBe('[redacted]');
        expect(secondOutcome.response.body.kind).toBe('rejected');
        if (secondOutcome.response.body.kind === 'rejected') {
          expect(secondOutcome.response.body.code).toBe('busy');
          expect(secondOutcome.response.body.reason).toBe('[redacted]');
        }
      }
    } finally {
      await liveSession.dispose();
    }

    // 2. Full RuntimeExecutionService dispatch with wrapSessionWithFifoAndRedaction when
    //    OAR rejects with { kind: 'rejected', code: 'busy', reason/message containing busy + proxy URL }:
    //    execution-service MUST classify as retryable session_busy (NOT dispatch_outcome_unknown),
    //    release the claim so a subsequent retry succeeds, and redact reason/message.
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    let rejectFirstAsBusy = true;
    let observedWrappedOutcome: Record<string, unknown> | undefined;
    const baseHarness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say('retry succeeded');
      }
    });
    const wrappingAdapter: OarRuntimeAdapter = {
      ...baseHarness.adapter,
      openSession: async (kind, installation, options, context) => {
        const rawSession = await baseHarness.adapter.openSession(kind, installation, options, context);
        const origPrompt = rawSession.prompt.bind(rawSession);
        const patchedSession = {
          ...rawSession,
          prompt: async (input: string, opts?: Parameters<typeof rawSession.prompt>[1]) => {
            if (rejectFirstAsBusy) {
              rejectFirstAsBusy = false;
              const rawRejected = {
                kind: 'rejected' as const,
                seq: 2,
                requestId: 'req-busy-1',
                code: 'busy' as const,
                reason: `busy: proxy ${busyProxy} failed`,
                message: `busy: proxy ${busyProxy} failed`,
                failure: 'runtime' as const,
                request: {
                  kind: 'request' as const,
                  id: 'req-busy-1',
                  seq: 1,
                  receivedAt: Date.now(),
                  sessionId: rawSession.id,
                  agentPath: [] as readonly string[],
                  direction: 'toRuntime' as const,
                  body: { kind: 'prompt' as const, input }
                },
                response: {
                  kind: 'response' as const,
                  requestId: 'req-busy-1',
                  seq: 2,
                  receivedAt: Date.now(),
                  sessionId: rawSession.id,
                  agentPath: [] as readonly string[],
                  body: {
                    kind: 'rejected' as const,
                    code: 'busy' as const,
                    reason: `busy: proxy ${busyProxy} failed`
                  }
                }
              };
              return rawRejected as unknown as Awaited<ReturnType<typeof rawSession.prompt>>;
            }
            return origPrompt(input, opts);
          }
        };
        const wrapped = wrapSessionWithFifoAndRedaction(
          patchedSession,
          undefined,
          extractProxySensitiveValues(options.env)
        );
        const wrappedPrompt = wrapped.prompt.bind(wrapped);
        return {
          ...wrapped,
          prompt: async (input, opts) => {
            const outcome = await wrappedPrompt(input, opts);
            if (observedWrappedOutcome === undefined) {
              observedWrappedOutcome = outcome as unknown as Record<string, unknown>;
            }
            return outcome;
          }
        };
      }
    };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-busy'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: wrappingAdapter,
      probeVersion: async () => 'v0.170.0',
      runtimeEnvironmentOverrides: {
        codex: { HTTPS_PROXY: busyProxy }
      }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeCodexBusy,
        kind: 'codex'
      });
      const busyReceipt = await runtime.executions.start({
        operationId: '66666666-6666-4666-8666-666666666661',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'first attempt hits busy' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });

      // Must be retryable session_busy, NOT unknown / dispatch_outcome_unknown
      expect(busyReceipt.status).toBe('busy');
      expect(busyReceipt.reasonCode).toBe('session_busy');

      // Wrapped outcome preserved protocol code while redacting reason & message
      expect(observedWrappedOutcome?.kind).toBe('rejected');
      expect(observedWrappedOutcome?.code).toBe('busy');
      expect(String(observedWrappedOutcome?.reason)).not.toContain('alice:busy@');
      expect(String(observedWrappedOutcome?.reason)).not.toMatch(/\bbusy\b/);
      expect(String(observedWrappedOutcome?.message)).not.toContain('alice:busy@');
      expect(String(observedWrappedOutcome?.message)).not.toMatch(/\bbusy\b/);

      // No claim left locked in SQLite; immediate retry succeeds cleanly
      const claimRow = db
        .prepare('SELECT COUNT(*) AS count FROM runtime_session_claims')
        .get() as { count: number };
      expect(claimRow.count).toBe(0);

      const retryReceipt = await runtime.executions.start({
        operationId: '66666666-6666-4666-8666-666666666662',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: busyReceipt.nativeSessionRef,
        input: { text: 'retry after busy' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(retryReceipt.status).toBe('accepted');
      const retrySnap = await waitFor(
        () => runtime.executions.observe(retryReceipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(retrySnap.state).toBe('succeeded');

      // 3. Protocol-aware redaction also preserves event discriminators (input_dropped.reason,
      //    turn_ended.outcome.kind/failure, tool_call_started.callId/toolName) while redacting
      //    diagnostic messages and free-form tool inputs even when proxy password matches a keyword.
      const keywordSecrets = extractProxySensitiveValues({
        HTTP_PROXY: 'http://alice:turn_interrupted@127.0.0.1:7897',
        HTTPS_PROXY: busyProxy
      });
      const redactedInputDropped = redactProtocolValueWithSecrets(
        {
          kind: 'input_dropped',
          sessionId: 'busy',
          agentPath: [],
          seq: 10,
          receivedAt: 1,
          reason: 'turn_interrupted',
          message: 'dropped via http://alice:turn_interrupted@127.0.0.1:7897'
        },
        keywordSecrets
      );
      expect(redactedInputDropped.kind).toBe('input_dropped');
      expect(redactedInputDropped.sessionId).toBe('busy');
      expect(redactedInputDropped.reason).toBe('turn_interrupted');
      expect(redactedInputDropped.message).not.toContain('turn_interrupted');

      const redactedToolStart = redactProtocolValueWithSecrets(
        {
          kind: 'tool_call_started',
          sessionId: 'busy',
          agentPath: [],
          seq: 11,
          receivedAt: 2,
          callId: 'busy',
          tool: 'bash',
          toolName: 'busy',
          input: { code: 'busy', command: `curl ${busyProxy}` }
        },
        keywordSecrets
      );
      expect(redactedToolStart.callId).toBe('busy');
      expect(redactedToolStart.toolName).toBe('busy');
      expect(redactedToolStart.input.code).toBe('[redacted]');
      expect(redactedToolStart.input.command).not.toContain('alice:busy@');
      expect(redactedToolStart.input.command).not.toMatch(/\bbusy\b/);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('RUX-4A-02: redacts proxy credentials split across adjacent text_delta and reasoning chunks in both persisted reply.delta replay and terminal.text', async () => {
    const root = tempDir('workbench-rux4a-r3-02-');
    const ws = workspace(root);
    const splitProxy = 'http://alice:p9x4@127.0.0.1:7897';
    const longPrefix = 'L'.repeat(48);

    // 1. Full DefaultOarRuntimeAdapter + RuntimeExecutionService with fake Codex peer emitting
    //    2-chunk split, 3-chunk split, long-prefix split, and split reasoning deltas
    const fakeCodexSplit = path.join(root, 'fake-codex-split');
    writeFileSync(
      fakeCodexSplit,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version") || args.includes("-V")) { console.log("codex-cli 0.170.0"); process.exit(0); }',
        'if (args.includes("--help") || args.includes("-h")) { console.log("Usage: codex app-server [OPTIONS]\\n  --listen <URI>"); process.exit(0); }',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === undefined) return;',
        '  const p = msg.params ?? {};',
        '  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex-cli 0.170.0" } });',
        '  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });',
        '  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_split_1", cwd: p.cwd, model: p.model ?? "gpt-6.2-sol", modelProvider: "openai" }, model: p.model ?? "gpt-6.2-sol", reasoningEffort: p.reasoningEffort ?? "high" } });',
        '  if (msg.method === "turn/start") {',
        '    send({ id: msg.id, result: { turn: { id: "turn_split_1" } } });',
        '    setTimeout(() => {',
        '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_split_1", turn: { id: "turn_split_1" } } });',
        '      send({ jsonrpc: "2.0", method: "rawResponseItem/completed", params: { threadId: "thr_split_1", item: { type: "reasoning", summary: [{ text: "think p9" }] } } });',
        '      send({ jsonrpc: "2.0", method: "rawResponseItem/completed", params: { threadId: "thr_split_1", item: { type: "reasoning", summary: [{ text: "x4 done" }] } } });',
        `      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_split_1", turnId: "turn_split_1", itemId: "item_1", delta: ${JSON.stringify(`${longPrefix} prefix p9`)} } });`,
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_split_1", turnId: "turn_split_1", itemId: "item_1", delta: "x4 suffix | tri p" } });',
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_split_1", turnId: "turn_split_1", itemId: "item_1", delta: "9x" } });',
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_split_1", turnId: "turn_split_1", itemId: "item_1", delta: "4 end" } });',
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_split_1", turn: { id: "turn_split_1", status: "completed" } } });',
        '    }, 10);',
        '    return;',
        '  }',
        '  send({ id: msg.id, result: {} });',
        '});',
        'rl.on("close", () => process.exit(0));',
        'process.on("SIGTERM", () => process.exit(0));'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeCodexSplit, 0o755);

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const realAdapter = new DefaultOarRuntimeAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-split'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: realAdapter,
      probeVersion: async () => 'v0.170.0',
      runtimeEnvironmentOverrides: {
        codex: { HTTPS_PROXY: splitProxy }
      }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeCodexSplit,
        kind: 'codex'
      });
      const receipt = await runtime.executions.start({
        operationId: '77777777-7777-4777-8777-777777777771',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'stream split proxy secret' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(snap.state).toBe('succeeded');

      const page = await runtime.executions.events(receipt.executionId!, 0, 200);
      const replyText = page.events
        .filter((e) => e.kind === 'reply.delta')
        .map((e) => String(e.data.delta ?? ''))
        .join('');
      const reasoningText = page.events
        .filter((e) => e.kind === 'reasoning.delta')
        .map((e) => String(e.data.delta ?? ''))
        .join('');
      const terminalEvent = page.events.find((e) => e.kind === 'terminal');
      const terminalText = String(terminalEvent?.data.text ?? '');

      expect(replyText).toBe(`${longPrefix} prefix [redacted] suffix | tri [redacted] end`);
      expect(replyText).not.toContain('p9x4');
      expect(terminalText).toBe(`${longPrefix} prefix [redacted] suffix | tri [redacted] end`);
      expect(terminalText).not.toContain('p9x4');
      expect(reasoningText).toBe('think [redacted] done');
      expect(reasoningText).not.toContain('p9x4');
    } finally {
      await runtime.close();
      db.close();
    }

    // 2. Defense-in-depth in execution-service.ts: even if an unredacted adapter splits a proxy URL
    //    across text_delta chunks, persisted terminal.text still redacts URL userinfo via redactText().
    const db2 = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db2.exec(statement);
    }
    const fakeCli = path.join(root, 'fake-cli-unredacted');
    writeFileSync(fakeCli, '#!/bin/sh\necho "1.6.0"\n', { mode: 0o755 });
    chmodSync(fakeCli, 0o755);
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say('via http://bob:sec');
        turn.say('ret9@127.0.0.1:7897 ok');
      }
    });
    const runtime2 = createRuntimeModule({
      database: db2 as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-terminal-redact'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      probeVersion: async () => 'v1.6.0'
    });
    try {
      const installation = await runtime2.installations.register({
        executablePath: fakeCli,
        kind: 'antigravity'
      });
      const receipt = await runtime2.executions.start({
        operationId: '77777777-7777-4777-8777-777777777772',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'split url in terminal' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'google', modelId: 'gemini-4-neon' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime2.executions.observe(receipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(snap.state).toBe('succeeded');
      const page = await runtime2.executions.events(receipt.executionId!, 0, 100);
      const terminalEvent = page.events.find((e) => e.kind === 'terminal');
      expect(String(terminalEvent?.data.text ?? '')).toBe('via http://[redacted]@127.0.0.1:7897 ok');
    } finally {
      await runtime2.close();
      db2.close();
    }

    // 3. Streaming idempotency & short-alpha boundary safety:
    //    - proxy password === 'redacted' never causes recursive [[redacted]] blowup across chunks;
    //    - short alpha password === 'busy' preserves 'busyness' across chunk boundaries while redacting standalone 'busy'.
    const emitted: string[] = [];
    const baseSession = {
      id: 'sess-stream-edge',
      events: (observer: (evt: unknown) => void) => {
        const send = (evt: unknown) => observer(evt);
        send({ kind: 'text_delta', sessionId: 'sess-stream-edge', agentPath: [], seq: 1, receivedAt: 1, text: `${'A'.repeat(40)} redacted ` });
        send({ kind: 'text_delta', sessionId: 'sess-stream-edge', agentPath: [], seq: 2, receivedAt: 2, text: 'hello busy' });
        send({ kind: 'text_delta', sessionId: 'sess-stream-edge', agentPath: [], seq: 3, receivedAt: 3, text: 'ness and busy' });
        send({ kind: 'turn_ended', sessionId: 'sess-stream-edge', agentPath: [], seq: 4, receivedAt: 4, outcome: { kind: 'completed' } });
        return () => undefined;
      },
      records: () => [],
      prompt: async () => ({ kind: 'accepted' }),
      queue: async () => ({ kind: 'accepted' }),
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => undefined
    } as unknown as Parameters<typeof wrapSessionWithFifoAndRedaction>[0];
    const edgeWrapped = wrapSessionWithFifoAndRedaction(
      baseSession,
      undefined,
      extractProxySensitiveValues({
        HTTP_PROXY: 'http://alice:redacted@127.0.0.1:7897',
        HTTPS_PROXY: 'http://bob:busy@127.0.0.1:7897'
      })
    );
    edgeWrapped.events((evt) => {
      if (evt.kind === 'text_delta') emitted.push(evt.text);
    });
    expect(emitted.join('')).toBe(`${'A'.repeat(40)} [redacted] hello busyness and [redacted]`);
  });

  it('RUX-4A-01: forwards explicit HTTP/TLS overrides to factory/kimi accountUsageEnv without .trim() so trailing-space paths fail closed in OAR', async () => {
    const root = tempDir('workbench-rux4a-r3-01-');
    const prevCert = process.env.SSL_CERT_FILE;
    const baseCertPath = path.join(root, 'cert.pem');
    const trailingSpaceCertPath = `${baseCertPath} `;

    try {
      process.env.SSL_CERT_FILE = baseCertPath;

      const factoryResolved = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          factory: { SSL_CERT_FILE: trailingSpaceCertPath }
        }
      });
      expect(factoryResolved.accountUsageEnv?.SSL_CERT_FILE).toBe(trailingSpaceCertPath);

      const kimiResolved = resolveOarRuntimeEnvironment('kimi', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          kimi: { SSL_CERT_FILE: trailingSpaceCertPath }
        }
      });
      expect(kimiResolved.accountUsageEnv?.SSL_CERT_FILE).toBe(trailingSpaceCertPath);

      const whitespaceOnlyResolved = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          factory: { SSL_CERT_FILE: ' ' }
        }
      });
      expect(whitespaceOnlyResolved.accountUsageEnv?.SSL_CERT_FILE).toBe(' ');

      const exactEmptyResolved = resolveOarRuntimeEnvironment('factory', {
        homeDirectory: root,
        runtimeEnvironmentOverrides: {
          factory: { SSL_CERT_FILE: '' }
        }
      });
      expect(exactEmptyResolved.accountUsageEnv?.SSL_CERT_FILE).toBeNull();

      const fakeDroid = path.join(root, 'fake-droid');
      writeFileSync(fakeDroid, '#!/bin/sh\necho "0.50.0"\n', { mode: 0o755 });
      chmodSync(fakeDroid, 0o755);

      const realAdapter = new DefaultOarRuntimeAdapter();
      await expect(
        realAdapter.accountUsage(
          'factory',
          { kind: 'available', via: 'executable', command: fakeDroid, version: '0.50.0' },
          { env: factoryResolved.accountUsageEnv, timeoutMs: 5_000 }
        )
      ).rejects.toMatchObject({ name: 'UnsupportedOptionError' });
    } finally {
      if (prevCert === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = prevCert;
    }
  });

  it('RUX-4A-03: returns undefined non-blockingly when opencode.jsonc is a writerless POSIX FIFO (both direct and swapped after pre-verify)', async () => {
    if (process.platform === 'win32') return;
    const root = tempDir('workbench-rux4a-r3-03-');
    const dataDir = createOpenCodeDataRoot(root);
    const { db, store, runtimeId } = createStoreWithInstallation('opencode');
    const adapter = createStatusMockAdapter({
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'opencode-go/beam-contributor' },
          { id: 'opencode-go/deepseek-v4.1-flash' }
        ]
      }))
    });

    try {
      // Case 1: Direct writerless POSIX FIFO at opencode.jsonc
      const directHome = path.join(root, 'home-direct-fifo');
      const directConfigDir = path.join(directHome, '.config', 'opencode');
      const directFifo = path.join(directConfigDir, 'opencode.jsonc');
      mkdirSync(directConfigDir, { recursive: true });
      expect(await defaultMakeFifo(directFifo)).toBe(true);

      const directStatus = await new OarNativeStatusService({
        store,
        dataRoot: path.join(root, 'runtime-direct-fifo'),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        nativeDataDirectory: dataDir,
        homeDirectory: directHome,
        hostEnv: { HOME: directHome },
        oarAdapter: adapter
      }).inspect({ runtimeId });
      expect(directStatus.models[0]?.modelId).toBe('beam-contributor');
      expect(directStatus.models.some((m) => m.isDefault)).toBe(false);

      // Case 2: Regular file replaced by a writerless POSIX FIFO between pre-verify and fs.open
      const swapHome = path.join(root, 'home-swap-fifo');
      const swapConfigDir = path.join(swapHome, '.config', 'opencode');
      const swapTarget = path.join(swapConfigDir, 'opencode.jsonc');
      const stagedFifo = path.join(swapConfigDir, 'opencode.jsonc.fifo');
      mkdirSync(swapConfigDir, { recursive: true });
      writeFileSync(swapTarget, '{"model":"opencode-go/deepseek-v4.1-flash"}');
      expect(await defaultMakeFifo(stagedFifo)).toBe(true);

      const originalOpen = fsPromises.open;
      let swappedToFifo = false;
      const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, flags, mode) => {
        if (!swappedToFifo && String(filePath) === path.resolve(swapTarget)) {
          swappedToFifo = true;
          renameSync(stagedFifo, swapTarget);
        }
        return originalOpen(filePath, flags, mode);
      });
      try {
        const inspectPromise = new OarNativeStatusService({
          store,
          dataRoot: path.join(root, 'runtime-swap-fifo'),
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          nativeDataDirectory: dataDir,
          homeDirectory: swapHome,
          hostEnv: { HOME: swapHome },
          oarAdapter: adapter
        }).inspect({ runtimeId });

        const swapStatus = await Promise.race([
          inspectPromise,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error('readBoundedUtf8FileNoSymlink blocked on writerless FIFO')),
              2_000
            );
            timer.unref?.();
          })
        ]);

        expect(swappedToFifo).toBe(true);
        expect(swapStatus.models[0]?.modelId).toBe('beam-contributor');
        expect(swapStatus.models.some((m) => m.isDefault)).toBe(false);
      } finally {
        openSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });
});

describe('RUX-4A Post-R3 closure: unbounded streaming redactor with atomic [redacted], tool other.value freeform redaction, and full terminal.text without 8192 truncation', () => {
  it('RUX-4A-02: redacts 513-code-unit proxy passwords split across adjacent deltas and emits atomic [redacted] when proxy password is literally redacted', async () => {
    const root = tempDir('workbench-rux4a-postr3-02-');
    const ws = workspace(root);
    const longPassword = `p9x${'k'.repeat(507)}z7q`;
    expect(longPassword.length).toBe(513);
    const longProxy = `http://alice:${longPassword}@127.0.0.1:7897`;
    const leadPrefix = 'X'.repeat(600);
    const tailSuffix = 'Y'.repeat(600);

    // 1. 513-code-unit password split across two adjacent text_delta chunks through full
    //    DefaultOarRuntimeAdapter + RuntimeExecutionService pipeline
    const fakeCodexLongPw = path.join(root, 'fake-codex-long-pw');
    writeFileSync(
      fakeCodexLongPw,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version") || args.includes("-V")) { console.log("codex-cli 0.170.0"); process.exit(0); }',
        'if (args.includes("--help") || args.includes("-h")) { console.log("Usage: codex app-server [OPTIONS]\\n  --listen <URI>"); process.exit(0); }',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === undefined) return;',
        '  const p = msg.params ?? {};',
        '  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex-cli 0.170.0" } });',
        '  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });',
        '  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_longpw_1", cwd: p.cwd, model: p.model ?? "gpt-6.2-sol", modelProvider: "openai" }, model: p.model ?? "gpt-6.2-sol", reasoningEffort: p.reasoningEffort ?? "high" } });',
        '  if (msg.method === "turn/start") {',
        '    send({ id: msg.id, result: { turn: { id: "turn_longpw_1" } } });',
        '    setTimeout(() => {',
        '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_longpw_1", turn: { id: "turn_longpw_1" } } });',
        `      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_longpw_1", turnId: "turn_longpw_1", itemId: "item_1", delta: ${JSON.stringify(`${leadPrefix} ${longPassword.slice(0, 512)}`)} } });`,
        `      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_longpw_1", turnId: "turn_longpw_1", itemId: "item_1", delta: ${JSON.stringify(`${longPassword.slice(512)} ${tailSuffix}`)} } });`,
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_longpw_1", turn: { id: "turn_longpw_1", status: "completed" } } });',
        '    }, 10);',
        '    return;',
        '  }',
        '  send({ id: msg.id, result: {} });',
        '});',
        'rl.on("close", () => process.exit(0));',
        'process.on("SIGTERM", () => process.exit(0));'
      ].join('\n'),
      { mode: 0o755 }
    );
    chmodSync(fakeCodexLongPw, 0o755);

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-longpw'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: new DefaultOarRuntimeAdapter(),
      probeVersion: async () => 'v0.170.0',
      runtimeEnvironmentOverrides: {
        codex: { HTTPS_PROXY: longProxy }
      }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeCodexLongPw,
        kind: 'codex'
      });
      const receipt = await runtime.executions.start({
        operationId: '88888888-8888-4888-8888-888888888881',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'stream 513-char password' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(snap.state).toBe('succeeded');

      const page = await runtime.executions.events(receipt.executionId!, 0, 200);
      const replyText = page.events
        .filter((e) => e.kind === 'reply.delta')
        .map((e) => String(e.data.delta ?? ''))
        .join('');
      const terminalEvent = page.events.find((e) => e.kind === 'terminal');
      const terminalText = String(terminalEvent?.data.text ?? '');

      expect(replyText).toBe(`${leadPrefix} [redacted] ${tailSuffix}`);
      expect(replyText).not.toContain(longPassword);
      expect(replyText).not.toContain('p9xkkk');
      expect(terminalText).toBe(`${leadPrefix} [redacted] ${tailSuffix}`);
      expect(terminalText).not.toContain(longPassword);
    } finally {
      await runtime.close();
      db.close();
    }

    // 2. Proxy password === 'redacted' across chunk boundaries where a naive tail slice would
    //    split '[redacted]' in half and re-redact into '[[redacted]]'
    const emittedChunks: string[] = [];
    const baseSession = {
      id: 'sess-atomic-redacted',
      events: (observer: (evt: unknown) => void) => {
        // Chunk 1 has length 71 after redaction ('A'*34 + '[redacted] ' + 'B'*26 = 71; keepTail=35 -> splitAt=36),
        // which in a naive redacted-tail buffer splits '[' from 'redacted] ' and triggers '[[redacted]]' on chunk 2.
        const chunks = [
          `${'A'.repeat(34)}redacted ${'B'.repeat(26)}`,
          ' mid redac',
          'ted tail'
        ];
        chunks.forEach((text, idx) => {
          observer({
            kind: 'text_delta',
            sessionId: 'sess-atomic-redacted',
            agentPath: [],
            seq: idx + 1,
            receivedAt: idx + 1,
            text
          });
        });
        observer({
          kind: 'turn_ended',
          sessionId: 'sess-atomic-redacted',
          agentPath: [],
          seq: chunks.length + 1,
          receivedAt: chunks.length + 1,
          outcome: { kind: 'completed' }
        });
        return () => undefined;
      },
      records: () => [],
      prompt: async () => ({ kind: 'accepted' }),
      queue: async () => ({ kind: 'accepted' }),
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => undefined
    } as unknown as Parameters<typeof wrapSessionWithFifoAndRedaction>[0];

    const wrapped = wrapSessionWithFifoAndRedaction(
      baseSession,
      undefined,
      extractProxySensitiveValues({ HTTPS_PROXY: 'http://alice:redacted@127.0.0.1:7897' })
    );
    wrapped.events((evt) => {
      if (evt.kind === 'text_delta') emittedChunks.push(evt.text);
    });

    // Every emitted chunk must emit '[redacted]' atomically (never split '[redac' / 'ted]')
    for (const chunk of emittedChunks) {
      expect(chunk).not.toContain('[[redacted]]');
      const stripped = chunk.split('[redacted]').join('');
      expect(stripped).not.toContain('[redac');
      expect(stripped).not.toContain('cted]');
    }
    expect(emittedChunks.join('')).toBe(
      `${'A'.repeat(34)}[redacted] ${'B'.repeat(26)} mid [redacted] tail`
    );
  });

  it('RUX-4A-04: redacts OAR ToolOutputPart other.value subtree as freeform while preserving outer type: other through execution-service projection', async () => {
    const root = tempDir('workbench-rux4a-postr3-04-');
    const ws = workspace(root);
    const proxyPw = 'p9x4_other_secret';
    const proxyUrl = `http://alice:${proxyPw}@127.0.0.1:7897`;

    const fakeCli = path.join(root, 'fake-cli-other-tool');
    writeFileSync(fakeCli, '#!/bin/sh\necho "1.6.0"\n', { mode: 0o755 });
    chmodSync(fakeCli, 0o755);

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const baseHarness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say('tool done');
      }
    });
    const wrappingAdapter: OarRuntimeAdapter = {
      ...baseHarness.adapter,
      openSession: async (kind, installation, options, context) => {
        const rawSession = await baseHarness.adapter.openSession(kind, installation, options, context);
        const origEvents = rawSession.events.bind(rawSession);
        const patchedSession = {
          ...rawSession,
          events: (observer: Parameters<typeof rawSession.events>[0], opts?: Parameters<typeof rawSession.events>[1]) =>
            origEvents((evt) => {
              if (evt.kind === 'turn_ended') {
                observer({
                  kind: 'tool_call_started',
                  sessionId: evt.sessionId,
                  agentPath: evt.agentPath,
                  seq: evt.seq,
                  receivedAt: evt.receivedAt,
                  callId: 'call_other_1',
                  tool: 'custom_tool',
                  toolName: 'custom_tool'
                });
                observer({
                  kind: 'tool_call_ended',
                  sessionId: evt.sessionId,
                  agentPath: evt.agentPath,
                  seq: evt.seq,
                  receivedAt: evt.receivedAt,
                  callId: 'call_other_1',
                  result: 'ok',
                  content: [
                    {
                      type: 'other',
                      value: {
                        status: proxyPw,
                        nested: {
                          code: proxyPw,
                          kind: proxyPw
                        }
                      }
                    }
                  ]
                });
              }
              observer(evt);
            }, opts)
        };
        return wrapSessionWithFifoAndRedaction(
          patchedSession,
          undefined,
          extractProxySensitiveValues(options.env)
        );
      }
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-other-tool'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: wrappingAdapter,
      probeVersion: async () => 'v1.6.0',
      runtimeEnvironmentOverrides: {
        antigravity: { HTTPS_PROXY: proxyUrl }
      }
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeCli,
        kind: 'antigravity'
      });
      const receipt = await runtime.executions.start({
        operationId: '88888888-8888-4888-8888-888888888882',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'run custom tool' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'google', modelId: 'gemini-4-neon' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(snap.state).toBe('succeeded');

      const page = await runtime.executions.events(receipt.executionId!, 0, 100);
      const toolResultEvent = page.events.find((e) => e.kind === 'tool.result');
      expect(toolResultEvent).toBeDefined();
      const content = toolResultEvent?.data.content as Array<{
        type?: unknown;
        value?: { status?: unknown; nested?: { code?: unknown; kind?: unknown } };
      }>;
      expect(content[0]?.type).toBe('other');
      expect(content[0]?.value?.status).toBe('[redacted]');
      expect(content[0]?.value?.nested?.code).toBe('[redacted]');
      expect(content[0]?.value?.nested?.kind).toBe('[redacted]');
      expect(JSON.stringify(page.events)).not.toContain(proxyPw);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('RUX-4A-05: preserves full multi-delta >9000-byte body in terminal.text without 8192-byte truncation while still redacting secrets', async () => {
    const root = tempDir('workbench-rux4a-postr3-05-');
    const ws = workspace(root);
    const fakeCli = path.join(root, 'fake-cli-long-text');
    writeFileSync(fakeCli, '#!/bin/sh\necho "1.6.0"\n', { mode: 0o755 });
    chmodSync(fakeCli, 0o755);

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const chunk1 = `CHUNK1_${'a'.repeat(3200)} via http://bob:sec`;
    const chunk2 = `ret9@127.0.0.1:7897 CHUNK2_${'b'.repeat(3200)} Bearer tok_live_secret_12345 `;
    const chunk3 = `CHUNK3_${'c'.repeat(3200)}_FINAL_SUFFIX_OVER_9000`;

    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say(chunk1);
        turn.say(chunk2);
        turn.say(chunk3);
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'exec-runtime-long-text'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      probeVersion: async () => 'v1.6.0'
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: fakeCli,
        kind: 'antigravity'
      });
      const receipt = await runtime.executions.start({
        operationId: '88888888-8888-4888-8888-888888888883',
        runtimeId: installation.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'produce >9000 byte reply' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'google', modelId: 'gemini-4-neon' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snap = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (s) => s.state === 'succeeded'
      );
      expect(snap.state).toBe('succeeded');

      const page = await runtime.executions.events(receipt.executionId!, 0, 100);
      const replyText = page.events
        .filter((e) => e.kind === 'reply.delta')
        .map((e) => String(e.data.delta ?? ''))
        .join('');
      const terminalEvent = page.events.find((e) => e.kind === 'terminal');
      const terminalText = String(terminalEvent?.data.text ?? '');

      expect(Buffer.byteLength(replyText, 'utf8')).toBeGreaterThan(9_000);
      expect(replyText).toContain('FINAL_SUFFIX_OVER_9000');
      expect(replyText).not.toContain('…[truncated]');

      expect(Buffer.byteLength(terminalText, 'utf8')).toBeGreaterThan(9_000);
      expect(terminalText).toContain('FINAL_SUFFIX_OVER_9000');
      expect(terminalText).not.toContain('…[truncated]');
      expect(terminalText).toContain('http://[redacted]@127.0.0.1:7897');
      expect(terminalText).not.toContain('bob:secret9@');
      expect(terminalText).not.toContain('tok_live_secret_12345');
    } finally {
      await runtime.close();
      db.close();
    }
  });
});
