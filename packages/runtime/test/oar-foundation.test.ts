import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OAR_EXECUTABLE_RUNTIME_KINDS,
  OarNativeStatusService,
  RuntimeStore,
  getOarRuntimeCatalogEntry,
  listOarRuntimeCatalog,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase
} from '../src/index.js';

const directories: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-oar-foundation-'));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OAR-1 foundation invariants', () => {
  it('exposes complete static non-secret metadata for all 14 OAR CLI runtimes', () => {
    const catalog = listOarRuntimeCatalog();
    expect(catalog).toHaveLength(14);
    expect(catalog.map((entry) => entry.kind)).toEqual([...OAR_EXECUTABLE_RUNTIME_KINDS]);

    for (const entry of catalog) {
      expect(getOarRuntimeCatalogEntry(entry.kind)).toEqual(entry);
      expect(entry.displayName.length).toBeGreaterThan(0);
      expect(entry.brand.name).toBe(entry.displayName);
      expect(entry.commands.length).toBeGreaterThan(0);
      expect(entry.binEnvVar).toMatch(/^OAR_[A-Z0-9_]+_BIN$/);
    }

    expect(getOarRuntimeCatalogEntry('antigravity')?.primaryCommand).toBe('agy');
    expect(getOarRuntimeCatalogEntry('factory')?.primaryCommand).toBe('droid');
    expect(getOarRuntimeCatalogEntry('qoder')?.primaryCommand).toBe('qodercli');
    expect(getOarRuntimeCatalogEntry('claude')?.brand.icon).toMatch(/^data:image\/svg\+xml/);
    expect(getOarRuntimeCatalogEntry('codex')?.brand.icons?.light).toMatch(/^data:image\/svg\+xml/);
    expect(getOarRuntimeCatalogEntry('codex')?.brand.icons?.dark).toMatch(/^data:image\/svg\+xml/);
  });

  it('imports the @workbench/runtime root entry with zero subprocess spawns, writes, network calls, or secret reads', () => {
    const entryUrl = pathToFileURL(path.resolve(process.cwd(), 'packages/runtime/dist/index.js')).href;
    const probeScript = [
      "import childProcess from 'node:child_process';",
      "import fs from 'node:fs';",
      "import http from 'node:http';",
      "import https from 'node:https';",
      "const originalSpawn = childProcess.spawn;",
      "const originalExecFile = childProcess.execFile;",
      "const originalWriteFileSync = fs.writeFileSync;",
      "const originalReadFileSync = fs.readFileSync;",
      "const originalFetch = globalThis.fetch;",
      "const originalHttpRequest = http.request;",
      "const originalHttpsRequest = https.request;",
      "let sideEffects = [];",
      "childProcess.spawn = (...args) => { sideEffects.push('spawn'); return originalSpawn(...args); };",
      "childProcess.execFile = (...args) => { sideEffects.push('execFile'); return originalExecFile(...args); };",
      "fs.writeFileSync = (...args) => { sideEffects.push('writeFileSync'); return originalWriteFileSync(...args); };",
      "fs.readFileSync = (filePath, ...rest) => {",
      "  const s = String(filePath);",
      "  if (/(?:auth\\.json|\\.codex|\\.claude|\\.pi|opencode\\.db|\\.env)/i.test(s)) sideEffects.push(`secretRead:${s}`);",
      "  return originalReadFileSync(filePath, ...rest);",
      "};",
      "globalThis.fetch = (...args) => { sideEffects.push('fetch'); return originalFetch(...args); };",
      "http.request = (...args) => { sideEffects.push('http.request'); return originalHttpRequest(...args); };",
      "https.request = (...args) => { sideEffects.push('https.request'); return originalHttpsRequest(...args); };",
      `const mod = await import(${JSON.stringify(entryUrl)});`,
      "console.log(JSON.stringify({ kinds: mod.OAR_EXECUTABLE_RUNTIME_KINDS.length, sideEffects }));"
    ].join('\n');

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME }
    });
    const parsed = JSON.parse(stdout.trim()) as { kinds: number; sideEffects: string[] };
    expect(parsed).toEqual({ kinds: 14, sideEffects: [] });
  });

  it('inspects all 10 additional OAR CLIs uniformly with sanitized quota windows and per-runtime env overrides', async () => {
    const root = tempDir();
    const additionalKinds = [
      'antigravity',
      'kimi',
      'grok',
      'qwen',
      'dsh',
      'factory',
      'qoder',
      'codebuddy',
      'devin',
      'bottega'
    ] as const;

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);

    const observedEnvs = new Map<string, Readonly<Record<string, string | null | undefined>>>();
    const adapter: OarRuntimeAdapter = {
      probeInstallation: vi.fn(async (_kind, executablePath) => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: executablePath,
        version: '2.5.0'
      })),
      sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio'] })),
      credentialsOf: vi.fn(async () => undefined),
      authStatus: vi.fn(async (kind, _inst, opts) => {
        observedEnvs.set(kind, { ...(opts?.env ?? {}) });
        return { kind: 'logged_in' as const, source: `${kind} status` };
      }),
      providers: vi.fn(async () => undefined),
      listModels: vi.fn(async (kind) => ({
        kind: 'ok' as const,
        models: [
          {
            id: `${kind}-default-model`,
            displayName: `${kind} Default`,
            effortLevels: ['low', 'high'],
            default: true
          }
        ]
      })),
      accountUsage: vi.fn(async () => ({
        kind: 'available' as const,
        email: 'owner@private.invalid',
        displayName: 'Hidden Display Name',
        plan: 'team',
        rateLimited: false,
        windows: [
          {
            id: 'weekly',
            label: 'Weekly',
            usedRatio: 0.18,
            resetsAt: '2026-12-10T00:00:00.000Z' as never,
            durationMs: 604_800_000
          }
        ]
      }))
    };

    const service = new OarNativeStatusService({
      store,
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: adapter,
      runtimeEnvironmentOverrides: {
        antigravity: { WORKBENCH_CUSTOM_FLAG: 'enabled', GEMINI_API_KEY: 'secret-never-in-login-plan' }
      }
    });

    try {
      for (let index = 0; index < additionalKinds.length; index += 1) {
        const kind = additionalKinds[index]!;
        const runtimeId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
        store.createInstallation({
          runtimeId,
          kind,
          executablePath: `/opt/oar/${kind}`,
          version: 'v2.5.0',
          capabilities: {},
          registeredAt: '2026-12-03T00:00:00.000Z'
        });

        const status = await service.inspect({ runtimeId });
        expect(status.brand?.name).toBe(getOarRuntimeCatalogEntry(kind)?.displayName);
        expect(status.auth).toMatchObject({ status: 'present', reasonCode: 'native_account_present' });
        expect(status.models).toHaveLength(1);
        expect(status.accountUsage).toMatchObject({
          status: 'available',
          plan: 'team',
          rateLimited: false,
          windows: [{ id: 'weekly', usedRatio: 0.18, usedPercent: 18 }]
        });
        const json = JSON.stringify(status);
        expect(json).not.toContain('owner@private.invalid');
        expect(json).not.toContain('Hidden Display Name');
      }

      expect(observedEnvs.get('antigravity')?.WORKBENCH_CUSTOM_FLAG).toBe('enabled');

      const loginPlan = await service.planLogin({
        runtimeId: '00000000-0000-4000-8000-000000000001'
      });
      expect(loginPlan.argv).toEqual(['acp', '--login']);
      expect(loginPlan.env).not.toHaveProperty('WORKBENCH_CUSTOM_FLAG');
      expect(loginPlan.env).not.toHaveProperty('GEMINI_API_KEY');
    } finally {
      db.close();
    }
  });

  it('OAR1-R1-05: does not infer auth.present from non-empty model catalogs for runtimes without authStatus/providers (DSH/Bottega)', async () => {
    const root = tempDir();
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    store.createInstallation({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      kind: 'dsh',
      executablePath: '/opt/dsh',
      version: 'v0.3.0',
      capabilities: {},
      registeredAt: '2026-12-03T00:00:00.000Z'
    });
    store.createInstallation({
      runtimeId: '22222222-2222-4222-8222-222222222222',
      kind: 'bottega',
      executablePath: '/opt/bottega',
      version: 'v0.4.0',
      capabilities: {},
      registeredAt: '2026-12-03T00:00:00.000Z'
    });

    const service = new OarNativeStatusService({
      store,
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: {
        probeInstallation: vi.fn(),
        sessionCapabilities: vi.fn(),
        credentialsOf: vi.fn(),
        authStatus: vi.fn(async () => undefined),
        providers: vi.fn(async () => undefined),
        listModels: vi.fn(async (kind) =>
          kind === 'dsh'
            ? {
                kind: 'ok' as const,
                models: [{ id: 'deepseek/deepseek-reasoner', displayName: 'DeepSeek Reasoner' }]
              }
            : { kind: 'unauthenticated' as const, detail: 'missing credentials' }
        ),
        accountUsage: vi.fn(async () => undefined)
      }
    });

    try {
      const dshStatus = await service.inspect({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'deepseek'
      });
      expect(dshStatus.models).toHaveLength(1);
      expect(dshStatus.auth).toEqual({
        providerId: 'deepseek',
        status: 'unknown',
        reasonCode: 'native_auth_unconfirmed'
      });

      const bottegaStatus = await service.inspect({
        runtimeId: '22222222-2222-4222-8222-222222222222',
        providerId: 'anthropic'
      });
      expect(bottegaStatus.models).toEqual([]);
      expect(bottegaStatus.auth).toEqual({
        providerId: 'anthropic',
        status: 'absent',
        reasonCode: 'native_unauthenticated'
      });
    } finally {
      db.close();
    }
  });

  it('handles reauth_required accountUsage without leaking lastAccount PII', async () => {
    const root = tempDir();
    const codexHome = path.join(root, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    store.createInstallation({
      runtimeId,
      kind: 'codex',
      executablePath: '/opt/codex',
      version: 'v0.170.0',
      capabilities: {},
      registeredAt: '2026-12-03T00:00:00.000Z'
    });

    const service = new OarNativeStatusService({
      store,
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: codexHome,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: {
        probeInstallation: vi.fn(),
        sessionCapabilities: vi.fn(),
        credentialsOf: vi.fn(),
        authStatus: vi.fn(async () => ({ kind: 'logged_out' as const, source: 'codex app-server' })),
        providers: vi.fn(async () => undefined),
        listModels: vi.fn(async () => ({ kind: 'unauthenticated' as const })),
        accountUsage: vi.fn(async () => ({
          kind: 'reauth_required' as const,
          reason: 'not_authenticated' as const,
          lastAccount: {
            email: 'former@private.invalid',
            displayName: 'Former User'
          }
        }))
      }
    });

    try {
      const status = await service.inspect({ runtimeId });
      expect(status.accountUsage).toEqual({
        status: 'reauth_required',
        reasonCode: 'not_authenticated',
        windows: []
      });
      const json = JSON.stringify(status);
      expect(json).not.toContain('former@private.invalid');
      expect(json).not.toContain('Former User');
    } finally {
      db.close();
    }
  });
});
