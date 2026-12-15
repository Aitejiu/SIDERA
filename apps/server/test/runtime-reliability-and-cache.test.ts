import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CatalogService } from '@sidera/catalog';
import { chatMigrations, createChatModule, type ChatDatabase } from '@sidera/chat';
import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  classifyOarError,
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  formatOarModelSelection,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeNativeStatus,
  type RuntimeSecretReader
} from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { createSideraModules } from '../src/composition.js';
import { registerRuntimeRoutes } from '../src/routes/runtimes.js';
import { RuntimeStatusCache, buildRuntimeStatusCacheKey } from '../src/runtime-status-cache.js';
import { openDatabase } from '../src/storage/database.js';
import {
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter
} from '../../../packages/runtime/test/oar-test-helpers.js';

const tempDirs: string[] = [];
const openApps: SideraApp[] = [];

function makeTempDir(prefix = 'sidera-b1-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWorkspace(root: string, name = 'workspace'): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function makePresentStatus(
  runtimeId: string,
  overrides: Partial<RuntimeNativeStatus> = {}
): RuntimeNativeStatus {
  return {
    runtimeId,
    executablePath: '/opt/bin/codex',
    executableVersion: 'v0.170.0',
    checkedAt: '2026-12-01T00:00:00.000Z',
    nativeStore: { status: 'ready' },
    models: [{ providerId: 'openai', modelId: 'gpt-5', displayName: 'GPT-5', catalogSource: 'live' }],
    auth: { providerId: 'openai', status: 'present', reasonCode: 'native_account_present' },
    ...overrides
  };
}

async function waitFor<T>(
  check: () => T | Promise<T | undefined> | undefined,
  timeoutMs = 3_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown
) {
  const headers: Record<string, string> = { host: '127.0.0.1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

afterEach(async () => {
  for (const workbench of openApps.splice(0)) {
    await workbench.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('B1 Task 1: RuntimeStatusCache & OarNativeStatusService persistence', () => {
  it('persists 0o600 cache across restarts, serves fresh hits immediately, and isolates version changes', async () => {
    const root = makeTempDir('sidera-b1-cache-');
    const filePath = path.join(root, 'runtime-auth-status-cache.json');
    const runtimeId = randomUUID();
    let nowMs = 1_700_000_000_000;
    const status = makePresentStatus(runtimeId);

    const cache1 = new RuntimeStatusCache({ filePath, staleAfterMs: 60_000, now: () => nowMs });
    const fetcher1 = vi.fn(async () => status);
    const miss = await cache1.get(
      { runtimeId, executablePath: status.executablePath, version: status.executableVersion },
      fetcher1
    );
    expect(miss.cacheState).toBe('miss');
    expect(miss.status.models).toHaveLength(1);
    expect(fetcher1).toHaveBeenCalledTimes(1);

    const mode = statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);
    await cache1.close();

    // New instance reloads from disk (even when checkedAt is in the past relative to nowMs)
    const cache2 = new RuntimeStatusCache({ filePath, staleAfterMs: 60_000, now: () => nowMs + 5_000 });
    const fetcher2 = vi.fn(async () => makePresentStatus(runtimeId, { models: [] }));
    const t0 = performance.now();
    const hit = await cache2.get(
      { runtimeId, executablePath: status.executablePath, version: status.executableVersion },
      fetcher2
    );
    const elapsedMs = performance.now() - t0;
    expect(hit.cacheState).toBe('hit');
    expect(hit.status.models[0]?.modelId).toBe('gpt-5');
    expect(fetcher2).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(150);

    // Version bump misses cache key and refreshes
    const upgraded = makePresentStatus(runtimeId, { executableVersion: 'v0.171.0' });
    const fetcher3 = vi.fn(async () => upgraded);
    const bumped = await cache2.get(
      { runtimeId, executablePath: upgraded.executablePath, version: upgraded.executableVersion },
      fetcher3
    );
    expect(bumped.cacheState).toBe('miss');
    expect(fetcher3).toHaveBeenCalledTimes(1);
    expect(
      buildRuntimeStatusCacheKey({ runtimeId, executablePath: '/a', version: '1', providerId: 'p' })
    ).toBe(`${runtimeId}::/a::1::p`);
    await cache2.close();
  });

  it('serves stale entries immediately with single-flight background refresh, supports refresh bypass, and never caches non-present states', async () => {
    const root = makeTempDir('sidera-b1-swr-');
    const filePath = path.join(root, 'cache.json');
    const runtimeId = randomUUID();
    let nowMs = 1_700_000_000_000;
    const onUpdated = vi.fn();

    const cache = new RuntimeStatusCache({
      filePath,
      staleAfterMs: 10_000,
      now: () => nowMs,
      onUpdated
    });

    await cache.get(
      { runtimeId, executablePath: '/opt/bin/codex', version: 'v1' },
      async () => makePresentStatus(runtimeId, { executableVersion: 'v1' })
    );
    expect(onUpdated).toHaveBeenCalledTimes(1);

    // Advance past staleAfterMs
    nowMs += 15_000;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const bgFetcher = vi.fn(async () => {
      await refreshGate;
      return makePresentStatus(runtimeId, {
        executableVersion: 'v1',
        models: [{ providerId: 'openai', modelId: 'gpt-5.1', catalogSource: 'live' }]
      });
    });

    const [staleA, staleB] = await Promise.all([
      cache.get({ runtimeId, executablePath: '/opt/bin/codex', version: 'v1' }, bgFetcher),
      cache.get({ runtimeId, executablePath: '/opt/bin/codex', version: 'v1' }, bgFetcher)
    ]);
    expect(staleA.cacheState).toBe('stale');
    expect(staleB.cacheState).toBe('stale');
    expect(staleA.status.models[0]?.modelId).toBe('gpt-5');
    expect(bgFetcher).toHaveBeenCalledTimes(1);
    expect(bgFetcher).toHaveBeenCalledWith(true);

    releaseRefresh();
    await waitFor(() => onUpdated.mock.calls.length === 2);

    const fresh = await cache.get(
      { runtimeId, executablePath: '/opt/bin/codex', version: 'v1' },
      vi.fn()
    );
    expect(fresh.cacheState).toBe('hit');
    expect(fresh.status.models[0]?.modelId).toBe('gpt-5.1');

    // Explicit refresh bypasses cache
    const bypass = await cache.get(
      { runtimeId, executablePath: '/opt/bin/codex', version: 'v1', refresh: true },
      async () =>
        makePresentStatus(runtimeId, {
          executableVersion: 'v1',
          models: [{ providerId: 'openai', modelId: 'gpt-5.2', catalogSource: 'live' }]
        })
    );
    expect(bypass.cacheState).toBe('bypass');
    expect(bypass.status.models[0]?.modelId).toBe('gpt-5.2');

    // Non-present auth statuses are never cached
    for (const authStatus of ['absent', 'invalid', 'unknown'] as const) {
      const otherId = randomUUID();
      const nonPresentFetcher = vi.fn(async () =>
        makePresentStatus(otherId, {
          executableVersion: 'v1',
          auth: { providerId: 'openai', status: authStatus, reasonCode: `test_${authStatus}` }
        })
      );
      await cache.get(
        { runtimeId: otherId, executablePath: '/opt/bin/codex', version: 'v1' },
        nonPresentFetcher
      );
      await cache.get(
        { runtimeId: otherId, executablePath: '/opt/bin/codex', version: 'v1' },
        nonPresentFetcher
      );
      expect(nonPresentFetcher).toHaveBeenCalledTimes(2);
    }

    await cache.close();
  });

  it('refuses symlinked cache files and symlinked parent directories without overwriting targets', async () => {
    const root = makeTempDir('sidera-b1-symlink-');
    const decoy = path.join(root, 'decoy.txt');
    writeFileSync(decoy, 'DO_NOT_TOUCH', 'utf8');
    const linkFile = path.join(root, 'cache-link.json');
    symlinkSync(decoy, linkFile);

    const runtimeId = randomUUID();
    const cache = new RuntimeStatusCache({ filePath: linkFile });
    await cache.get(
      { runtimeId, executablePath: '/opt/bin/codex', version: 'v1' },
      async () => makePresentStatus(runtimeId, { executableVersion: 'v1' })
    );
    expect(readFileSync(decoy, 'utf8')).toBe('DO_NOT_TOUCH');
    await cache.close();

    const realDir = path.join(root, 'real-dir');
    mkdirSync(realDir, { recursive: true });
    const linkDir = path.join(root, 'link-dir');
    symlinkSync(realDir, linkDir);
    const dirCache = new RuntimeStatusCache({ filePath: path.join(linkDir, 'cache.json') });
    await dirCache.get(
      { runtimeId, executablePath: '/opt/bin/codex', version: 'v1' },
      async () => makePresentStatus(runtimeId, { executableVersion: 'v1' })
    );
    expect(() => statSync(path.join(realDir, 'cache.json'))).toThrow();
    await dirCache.close();
  });

  it('runs background warmup and periodic refresh when enabled and cleans up on Fastify close', async () => {
    const runtimeId = randomUUID();
    const installation: RuntimeInstallation = {
      runtimeId,
      kind: 'codex',
      executablePath: '/opt/bin/codex',
      version: 'v0.170.0',
      capabilities: { metadata: { status: 'supported' } },
      registeredAt: '2026-12-04T00:00:00.000Z'
    };
    const inspect = vi.fn(async () => makePresentStatus(runtimeId));
    const base = createSideraModules();
    const fastify = Fastify();
    registerRuntimeRoutes(
      fastify,
      {
        ...base.runtime,
        availability: {
          ...base.runtime.availability,
          installations: 'available',
          nativeStatus: 'available'
        },
        installations: {
          ...base.runtime.installations,
          list: async () => [installation],
          describe: async () => installation
        },
        nativeStatus: { inspect }
      },
      {
        available: false,
        label: 'none',
        active: false,
        takeSigintWhileActive: () => false,
        open: async () => ({ status: 'unavailable', reasonCode: 'test' }),
        cancelActive: () => false,
        close: async () => undefined
      },
      undefined,
      {
        enableBackgroundRefresh: true,
        statusWarmupDelayMs: 10,
        statusRefreshIntervalMs: 40,
        statusStaleAfterMs: 60_000
      }
    );

    await waitFor(() => inspect.mock.calls.length >= 2);
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/runtimes/${runtimeId}/auth-status`
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-sidera-status-cache']).toBe('hit');
    await fastify.close();
    const countAfterClose = inspect.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(inspect.mock.calls.length).toBe(countAfterClose);
  });

  it('persists OarNativeStatusService snapshots on disk without leaking proxy credentials or emails', async () => {
    const root = makeTempDir('sidera-b1-native-status-');
    const dataRoot = path.join(root, 'runtime');
    const codexHome = path.join(root, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = randomUUID();
    store.createInstallation({
      runtimeId,
      kind: 'codex',
      executablePath: '/opt/bin/codex',
      version: 'v0.170.0',
      capabilities: { metadata: { status: 'supported' } },
      registeredAt: '2026-12-04T00:00:00.000Z'
    });

    const proxyPassword = 'SUPER_SECRET_PROXY_PASS_9988';
    const userEmail = 'private-owner@example.test';
    const authStatus = vi.fn(async () => ({
      kind: 'logged_in' as const,
      source: 'codex-auth-file',
      account: { email: userEmail, displayName: 'Secret Name' }
    }));
    const listModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gpt-5', displayName: 'GPT-5' }]
    }));
    const accountUsage = vi.fn(async () => ({
      kind: 'available' as const,
      email: userEmail,
      rateLimited: false,
      windows: [{ label: '5h', usedRatio: 0.25 }]
    }));
    const adapter: OarRuntimeAdapter = {
      probeInstallation: vi.fn(),
      sessionCapabilities: vi.fn(),
      openSession: vi.fn(),
      credentialsOf: vi.fn(),
      authStatus,
      providers: vi.fn(async () => undefined),
      listModels,
      accountUsage
    };

    const nowIso = '2026-12-15T00:00:00.000Z';
    const service1 = new OarNativeStatusService({
      store,
      dataRoot,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: codexHome,
      hostEnv: { HOME: root, HTTPS_PROXY: `http://alice:${proxyPassword}@127.0.0.1:7897` },
      oarAdapter: adapter,
      persistCache: true,
      now: () => nowIso
    });
    const first = await service1.inspect({ runtimeId });
    expect(first.auth?.status).toBe('present');
    expect(authStatus).toHaveBeenCalledTimes(1);

    const persistedPath = path.join(dataRoot, 'native-status-cache.json');
    expect(statSync(persistedPath).mode & 0o777).toBe(0o600);
    const rawDisk = readFileSync(persistedPath, 'utf8');
    expect(rawDisk).not.toContain(proxyPassword);
    expect(rawDisk).not.toContain(userEmail);

    // Second instance reloads from disk without calling adapter
    const service2 = new OarNativeStatusService({
      store,
      dataRoot,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      codexHomeDirectory: codexHome,
      hostEnv: { HOME: root, HTTPS_PROXY: `http://alice:${proxyPassword}@127.0.0.1:7897` },
      oarAdapter: adapter,
      persistCache: true,
      now: () => '2026-12-15T00:01:00.000Z'
    });
    const second = await service2.inspect({ runtimeId });
    expect(second.auth?.status).toBe('present');
    expect(second.models[0]?.modelId).toBe('gpt-5');
    expect(authStatus).toHaveBeenCalledTimes(1);

    // Explicit refresh bypasses and updates disk cache
    await service2.inspect({ runtimeId, refresh: true });
    expect(authStatus).toHaveBeenCalledTimes(2);
    db.close();
  });
});

describe('B1 Task 2: Antigravity timeout tuning, model formatting & AcpError classification', () => {
  it('raises OAR antigravityAcpProfile open timeout to >= 60_000ms and formats gemini-4-carbon cleanly', async () => {
    const adapter = createDefaultOarRuntimeAdapter();
    await adapter.credentialsOf('antigravity');
    const req = createRequire(import.meta.url);
    const assetPath = req.resolve('@botiverse/oar/assets/suggested-versions.json');
    const sessionUrl = pathToFileURL(
      path.join(path.dirname(path.dirname(assetPath)), 'dist', 'runtimes', 'antigravity', 'session.js')
    ).href;
    const mod = (await import(/* @vite-ignore */ sessionUrl)) as {
      antigravityAcpProfile: { requestTimeoutMs: number; sessionStartTimeoutMs?: number };
    };
    expect(mod.antigravityAcpProfile.requestTimeoutMs).toBeGreaterThanOrEqual(60_000);
    expect(mod.antigravityAcpProfile.sessionStartTimeoutMs).toBeGreaterThanOrEqual(60_000);

    expect(
      formatOarModelSelection('antigravity', {
        providerId: 'google',
        modelId: 'gemini-4-carbon',
        variant: 'high'
      })
    ).toBe('gemini-4-carbon');

    const acpTimeout = Object.assign(new Error('ACP request session/new timed out after 60000ms'), {
      name: 'AcpError',
      kind: 'timeout',
      method: 'session/new',
      timeoutMs: 60_000
    });
    const classified = classifyOarError(acpTimeout);
    expect(classified.reasonCode).toBe('oar_session_open_failed');
    expect(classified.message).toContain('session/new');
    expect(classified.message).toContain('60s');
  });

  it('defaults antigravity native status probe timeout to 30_000ms when unspecified', async () => {
    const root = makeTempDir('sidera-b1-agy-timeout-');
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = randomUUID();
    store.createInstallation({
      runtimeId,
      kind: 'antigravity',
      executablePath: '/opt/bin/agy',
      version: '1.5.31',
      capabilities: { metadata: { status: 'supported' } },
      registeredAt: '2026-12-04T00:00:00.000Z'
    });
    let seenTimeout: number | undefined;
    const service = new OarNativeStatusService({
      store,
      dataRoot: path.join(root, 'runtime'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: {
        probeInstallation: vi.fn(),
        sessionCapabilities: vi.fn(),
        openSession: vi.fn(),
        credentialsOf: vi.fn(),
        authStatus: vi.fn(async (_k, _i, opts) => {
          seenTimeout = opts?.timeoutMs;
          return { kind: 'logged_out' as const, source: 'test' };
        }),
        providers: vi.fn(async () => undefined),
        listModels: vi.fn(async () => ({ kind: 'unauthenticated' as const })),
        accountUsage: vi.fn(async () => undefined)
      }
    });
    await service.inspect({ runtimeId });
    expect(seenTimeout).toBe(30_000);
    db.close();
  });
});

describe('B1 Task 2 & 3: Preparing stop, errorMessage persistence, resume route & cross-runtime switch', () => {
  it('immediately stops a turn stuck in preparing/openSession, disposes late session, and records redacted errorMessage on rejection', async () => {
    const root = makeTempDir('sidera-b1-stop-');
    const project = makeWorkspace(root, 'project');
    const runtimeDb = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) runtimeDb.exec(statement);
    }

    let isOpenStarted = false;
    let openStarted!: () => void;
    let releaseOpen!: () => void;
    const openStartedPromise = new Promise<void>((resolve) => {
      openStarted = () => {
        isOpenStarted = true;
        resolve();
      };
    });
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let failSecondOpen = false;
    const leakedSecret = 'sk-b1-test-secret-1234567890';

    const harness = createScriptedOarAdapter({
      beforeOpenSession: async (_kind, _inst, _opts) => {
        if (!failSecondOpen) {
          openStarted();
          await openGate;
        } else {
          throw new Error(`ACP request session/new timed out (token=${leakedSecret})`);
        }
      }
    });

    const runtime = createRuntimeModule({
      database: runtimeDb as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: makeWorkspace(root, 'codex-home'),
      oarAdapter: harness.adapter,
      secretReader: {
        async read(_ctx, credentialId) {
          return { credentialId, version: 1, value: SECRET };
        }
      } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    const installation = await runtime.installations.register({
      executablePath: '/tmp/agy-b1-test',
      kind: 'antigravity'
    });

    const roleId = randomUUID();
    const catalog = {
      async getRole(ref: { roleId: string }) {
        return {
          roleId: ref.roleId,
          name: 'Antigravity',
          description: '',
          instructions: 'Be helpful.',
          revision: 1,
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution(req: { roleRef: { roleId: string; revision: number } }) {
        return {
          role: req.roleRef,
          runtimeId: installation.runtimeId,
          scopeId: SCOPE_ID,
          settings: {
            roleRevision: req.roleRef.revision,
            scopeId: SCOPE_ID,
            authSource: 'native_current' as const,
            model: { providerId: 'google', modelId: 'gemini-4-carbon', variant: 'high' },
            instructions: ['Be helpful.'],
            skills: [],
            mcp: [],
            credentialIds: []
          },
          configHash: 'b1-agy',
          fieldSources: {},
          runnable: true,
          missing: []
        };
      }
    } as unknown as CatalogService;

    const chatHandle = openDatabase({
      dataDir: path.join(root, 'chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const chatModule = createChatModule({
      database: chatHandle.db as unknown as ChatDatabase,
      catalog,
      runtime: runtime.executions,
      defaultWorkspaceDirectory: project,
      pollIntervalMs: 50
    });
    const base = createSideraModules();
    const workbench = await createSideraApp({
      dataDir: path.join(root, 'app-data'),
      modules: { ...base, runtime, chat: chatModule, catalog: { ...base.catalog, availability: 'available', service: catalog } }
    });
    openApps.push(workbench);

    try {
      const created = await inject(workbench, 'POST', '/api/chats', { roleId, title: 'Agy Stop Test' });
      expect(created.statusCode).toBe(201);
      const chatId = created.json().data.chatId as string;

      const inputId = randomUUID();
      const submitRes = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
        inputId,
        kind: 'message',
        text: 'hello agy'
      });
      expect(submitRes.statusCode).toBe(202);
      await waitFor(async () => {
        if (isOpenStarted) return true;
        const inp = await chatModule.service.readInput(chatId, inputId);
        if (inp.status === 'rejected' || inp.status === 'failed') {
          throw new Error(`Input unexpectedly ${inp.status}: ${inp.reasonCode ?? 'unknown'}`);
        }
        return false;
      });
      await openStartedPromise;

      const t0 = performance.now();
      const stopRes = await inject(workbench, 'POST', `/api/chats/${chatId}/stop`, {
        operationId: randomUUID()
      });
      const stopElapsed = performance.now() - t0;
      expect(stopRes.statusCode).toBe(202);
      expect(stopElapsed).toBeLessThan(2_000);

      await waitFor(async () => {
        const inp = await chatModule.service.readInput(chatId, inputId);
        return inp.status === 'rejected' ? inp : undefined;
      });
      expect(harness.inputs).toHaveLength(0);

      // Late-resolving session handle must be disposed
      releaseOpen();
      await waitFor(() => harness.openedSessions.length === 1 && harness.openedSessions[0]!.disposed);

      // POST /resume accepts { operationId } and {} and rejects unknown fields with 400
      const badResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {
        extra: true
      });
      expect(badResume.statusCode).toBe(400);
      const okResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {
        operationId: randomUUID()
      });
      expect(okResume.statusCode).toBe(200);
      expect(okResume.json().data.queuePaused).toBe(false);

      // Second turn fails during openSession -> redacted errorMessage persisted on input.rejected
      failSecondOpen = true;
      const input2 = randomUUID();
      await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
        inputId: input2,
        kind: 'message',
        text: 'trigger failure'
      });
      const rejectedRecord = await waitFor(async () => {
        const page = await chatModule.service.records(chatId, 0, 200);
        return page.records.find(
          (rec) => rec.kind === 'input.rejected' && rec.data.inputId === input2
        );
      });
      expect(rejectedRecord.data.reasonCode).toBe('oar_session_open_failed');
      expect(String(rejectedRecord.data.errorMessage)).toContain('session/new timed out');
      expect(String(rejectedRecord.data.errorMessage)).not.toContain(leakedSecret);

      // Empty body resume also works
      const emptyResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
      expect(emptyResume.statusCode).toBe(200);
    } finally {
      releaseOpen();
      await chatModule.close();
      chatHandle.close();
      await runtime.close();
      runtimeDb.close();
    }
  });

  it('clears stale nativeSessionRef when switching from Codex to Antigravity', async () => {
    const root = makeTempDir('sidera-b1-switch-');
    const project = makeWorkspace(root, 'project');
    const runtimeDb = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) runtimeDb.exec(statement);
    }
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: runtimeDb as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: makeWorkspace(root, 'codex-home'),
      oarAdapter: harness.adapter,
      secretReader: {
        async read(_ctx, credentialId) {
          return { credentialId, version: 1, value: SECRET };
        }
      } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    const codexInstall = await runtime.installations.register({
      executablePath: '/tmp/codex-b1-switch',
      kind: 'codex'
    });
    const agyInstall = await runtime.installations.register({
      executablePath: '/tmp/agy-b1-switch',
      kind: 'antigravity'
    });
    const codexRoleId = randomUUID();
    const agyRoleId = randomUUID();
    const catalog = {
      async getRole(ref: { roleId: string }) {
        return {
          roleId: ref.roleId,
          name: ref.roleId === codexRoleId ? 'Codex' : 'Antigravity',
          description: '',
          instructions: 'work',
          revision: 1,
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution(req: {
        roleRef: { roleId: string; revision: number };
        overrides?: { model?: { providerId: string; modelId: string; variant?: string } };
      }) {
        const isCodex = req.roleRef.roleId === codexRoleId;
        return {
          role: req.roleRef,
          runtimeId: isCodex ? codexInstall.runtimeId : agyInstall.runtimeId,
          scopeId: SCOPE_ID,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current' as const,
            model:
              req.overrides?.model ??
              (isCodex
                ? { providerId: 'openai', modelId: 'gpt-5' }
                : { providerId: 'google', modelId: 'gemini-4-carbon', variant: 'high' }),
            instructions: ['work'],
            skills: [],
            mcp: [],
            credentialIds: []
          },
          configHash: isCodex ? 'codex' : 'agy',
          fieldSources: {},
          runnable: true,
          missing: []
        };
      }
    } as unknown as CatalogService;

    const chatHandle = openDatabase({
      dataDir: path.join(root, 'chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const chatModule = createChatModule({
      database: chatHandle.db as unknown as ChatDatabase,
      catalog,
      runtime: runtime.executions,
      defaultWorkspaceDirectory: project,
      pollIntervalMs: 30
    });

    try {
      const chat = await chatModule.service.create({ roleId: codexRoleId, title: 'Switch Test' });
      const firstId = randomUUID();
      await chatModule.service.submit(chat.chatId, { inputId: firstId, kind: 'message', text: 'first' });
      await waitFor(async () => {
        const inp = await chatModule.service.readInput(chat.chatId, firstId);
        if (inp.status === 'rejected' || inp.status === 'failed') {
          throw new Error(`First input ${inp.status}: ${inp.reasonCode ?? 'unknown'}`);
        }
        return inp.status === 'succeeded' ? inp : undefined;
      });
      expect(harness.openedSessions).toHaveLength(1);
      expect(harness.openedSessions[0]!.kind).toBe('codex');

      const latest = await chatModule.service.read(chat.chatId);
      await chatModule.service.switchRole(chat.chatId, {
        operationId: randomUUID(),
        roleId: agyRoleId,
        expectedRevision: latest.revision
      });

      const secondId = randomUUID();
      await chatModule.service.submit(chat.chatId, { inputId: secondId, kind: 'message', text: 'second' });
      await waitFor(async () => {
        const inp = await chatModule.service.readInput(chat.chatId, secondId);
        if (inp.status === 'rejected' || inp.status === 'failed') {
          throw new Error(`Second input ${inp.status}: ${inp.reasonCode ?? 'unknown'}`);
        }
        return inp.status === 'succeeded' ? inp : undefined;
      });
      expect(harness.openedSessions).toHaveLength(2);
      expect(harness.openedSessions[1]!.kind).toBe('antigravity');
      expect(harness.openedSessions[1]!.options.resume).toBeUndefined();
      expect(harness.openedSessions[1]!.options.model).toBe('gemini-4-carbon');
    } finally {
      await chatModule.close();
      chatHandle.close();
      await runtime.close();
      runtimeDb.close();
    }
  });
});
