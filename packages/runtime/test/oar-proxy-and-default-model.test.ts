import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DefaultOarRuntimeAdapter,
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  computeStoreLocationFingerprint,
  createRuntimeModule,
  resolveOarRuntimeEnvironment,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';
import { createScriptedOarAdapter, SCOPE_ID, workspace } from './oar-test-helpers.js';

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
