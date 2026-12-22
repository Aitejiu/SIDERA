import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeAuthStatus, RuntimeDescriptor, RuntimeEngine } from '@sidera/runtime';
import { createFakeRuntime } from '@sidera/agent';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  createHostRuntimeUpdater,
  type CommandRunRequest,
  type V2UpdaterHostPort
} from '../src/modules/runtimes/runtime-updater.js';
import type { SideraUsageReaderPort } from '../src/shared/usage-ports.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const UI = { 'x-sidera-client': 'ui' };

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function makeServer(options: Parameters<typeof createSideraServer>[0]) {
  const server = await createSideraServer(options);
  servers.push(server);
  return server;
}

function createMockOpenCodeDb(hostHomeDir: string, nowMs: number): {
  readonly dbPath: string;
  readonly content: Buffer;
  readonly mtimeMs: number;
} {
  const opencodeDir = path.join(hostHomeDir, '.local', 'share', 'opencode');
  fs.mkdirSync(opencodeDir, { recursive: true });
  const dbPath = path.join(opencodeDir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec(`
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    'INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)'
  );
  const records: Array<Record<string, unknown>> = [
    {
      id: 'msg-open-1',
      session: 'ses-open-1',
      model: 'deepseek-v4.1-flash',
      providerID: 'opencode-go',
      input: 1000,
      output: 200,
      cacheRead: 200,
      cacheWrite: 50,
      reasoning: 30
    },
    {
      id: 'msg-deep-1',
      session: 'ses-deep-1',
      model: 'deepseek-chat',
      providerID: 'deepseek',
      input: 500,
      output: 100,
      cacheRead: 100,
      cacheWrite: 0,
      reasoning: 10
    }
  ];
  for (const record of records) {
    const data = {
      role: 'assistant',
      providerID: record.providerID,
      modelID: record.model,
      time: { created: nowMs - 60_000 },
      tokens: {
        input: record.input,
        output: record.output,
        reasoning: record.reasoning,
        cache: { read: record.cacheRead, write: record.cacheWrite }
      }
    };
    insert.run(
      String(record.id),
      String(record.session),
      nowMs - 60_000,
      JSON.stringify(data)
    );
  }
  db.close();
  const stat = fs.statSync(dbPath);
  return {
    dbPath,
    content: fs.readFileSync(dbPath),
    mtimeMs: stat.mtimeMs
  };
}

describe('Step 3A runtimes + Magpie analytics', () => {
  it('reads real node:sqlite opencode.db read-only with real providers, CostSplit closure and zero file mutation', async () => {
    const dataDir = makeTempDir('sdr-step3a-usage-data-');
    const cwd = makeTempDir('sdr-step3a-usage-cwd-');
    const hostHomeDir = makeTempDir('sdr-step3a-usage-home-');
    const nowMs = Date.now();
    const dbBefore = createMockOpenCodeDb(hostHomeDir, nowMs);
    const sideraReader: SideraUsageReaderPort = {
      readUsage: () => [
        {
          sessionId: 'sidera-step3a-1',
          runtimeId: 'opencode',
          providerId: 'opencode-go',
          model: 'deepseek-v4.1-flash',
          timestamp: new Date(nowMs - 30_000).toISOString(),
          inputTokens: 400,
          outputTokens: 100,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          outcome: 'completed'
        }
      ]
    };
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir,
      sideraUsageReader: sideraReader
    });
    const localRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=local&refresh=1',
      headers: UI
    });
    expect(localRes.statusCode).toBe(200);
    const local = localRes.json().data as Record<string, any>;
    expect(local.totals).toMatchObject({
      requests: 2,
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      unpricedRequests: 0
    });
    expect(local.totals.cacheHitRate).toBeGreaterThan(0);
    expect(local.totals.cacheHitRate).toBeLessThanOrEqual(1);
    expect(local.totals.costUsd).toBeGreaterThan(0);
    expect(local.totals.baseCostUsd).toBeGreaterThanOrEqual(local.totals.costUsd);
    expect(local.totals.cacheSavingsUsd).toBeGreaterThanOrEqual(0);
    expect(local.byProvider.map((row: any) => row.providerId).sort()).toEqual([
      'deepseek',
      'opencode-go'
    ]);
    expect(local.byModel).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'opencode-go',
          modelId: 'deepseek-v4.1-flash',
          priced: true
        }),
        expect.objectContaining({
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          priced: true
        })
      ])
    );

    // DB is read-only: content, mtime and directory entries unchanged.
    expect(fs.readFileSync(dbBefore.dbPath)).toEqual(dbBefore.content);
    expect(fs.statSync(dbBefore.dbPath).mtimeMs).toBe(dbBefore.mtimeMs);
    expect(fs.readdirSync(path.dirname(dbBefore.dbPath)).sort()).toEqual(['opencode.db']);

    // Cache file persisted atomically at l4/ with 0600.
    const cachePath = path.join(dataDir, 'l4', 'runtime-usage-analytics-cache.json');
    expect(fs.existsSync(cachePath)).toBe(true);
    expect(fs.statSync(cachePath).mode & 0o777).toBe(0o600);

    const allRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=all&refresh=0',
      headers: UI
    });
    const sideraRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=sidera&refresh=0',
      headers: UI
    });
    const localAgain = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=local&refresh=0',
      headers: UI
    });
    const all = allRes.json().data as Record<string, any>;
    const sidera = sideraRes.json().data as Record<string, any>;
    const local2 = localAgain.json().data as Record<string, any>;
    for (const field of [
      'sessions',
      'requests',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'totalTokens',
      'costUsd',
      'cacheSavingsUsd'
    ] as const) {
      expect(all.totals[field]).toBeCloseTo(sidera.totals[field] + local2.totals[field], 8);
    }
    expect(all.totals.cacheHitRate).toBeLessThanOrEqual(1);

    // Series dimensional slices are strictly keyed and closed per day.
    const day = all.series[all.series.length - 1] as Record<string, any>;
    expect(day).toBeTruthy();
    const sumTokens = (items: any[]) =>
      items.reduce((sum, item) => sum + Number(item.totalTokens || 0), 0);
    const sumCost = (items: any[]) =>
      items.reduce((sum, item) => sum + Number(item.costUsd || 0), 0);
    expect(sumTokens(day.byModel)).toBe(day.totalTokens);
    expect(sumTokens(day.byProvider)).toBe(day.totalTokens);
    expect(sumTokens(day.byRuntimeKind)).toBe(day.totalTokens);
    expect(sumCost(day.byModel)).toBeCloseTo(day.costUsd, 8);
    expect(sumCost(day.byProvider)).toBeCloseTo(day.costUsd, 8);
    expect(sumCost(day.byRuntimeKind)).toBeCloseTo(day.costUsd, 8);
    const modelKeys = new Set(all.byModel.map((row: any) => row.modelKey));
    const providerIds = new Set(all.byProvider.map((row: any) => row.providerId));
    const kinds = new Set(all.byRuntimeKind.map((row: any) => row.kind));
    for (const slice of day.byModel) expect(modelKeys.has(slice.modelKey)).toBe(true);
    for (const slice of day.byProvider) expect(providerIds.has(slice.providerId)).toBe(true);
    for (const slice of day.byRuntimeKind) expect(kinds.has(slice.kind)).toBe(true);
  });

  it('does not report uninstalled optional CLIs as issues and reports only verified broken paths or low versions', async () => {
    const dataDir = makeTempDir('sdr-step3a-health-data-');
    const cwd = makeTempDir('sdr-step3a-health-cwd-');
    const healthy = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-step3a-health-home-')
    });
    const uiList = await healthy.app.inject({ method: 'GET', url: '/api/runtimes', headers: UI });
    const installs = uiList.json().data as Array<Record<string, any>>;
    expect(installs.map((entry) => entry.runtimeId).sort()).toEqual(['claude', 'codex']);
    expect(installs.every((entry) => entry.healthy === true && entry.issueReason === null)).toBe(true);
    const healthyPanorama = await healthy.app.inject({
      method: 'GET',
      url: '/api/federation/panorama',
      headers: UI
    });
    const healthyMachine = healthyPanorama.json().data.machines[0] as Record<string, any>;
    expect(healthyMachine.runtimesSummary).toMatchObject({
      totalCount: 2,
      availableCount: 2,
      issueCount: 0
    });
    expect(healthyMachine.counts.runtimeIssueCount).toBe(0);
    const healthyRawPanorama = await healthy.app.inject({
      method: 'GET',
      url: '/api/federation/panorama'
    });
    const healthyRawMachine = healthyRawPanorama.json().machines[0] as Record<string, any>;
    expect(
      (healthyRawMachine.runtimeDetails as Array<Record<string, any>>).every(
        (entry) => entry.installed === true && entry.healthy === true && entry.issueReason === null
      )
    ).toBe(true);

    // Low version is a real issue with exact reason.
    const lowDescriptors: readonly RuntimeDescriptor[] = [
      {
        id: 'claude',
        brand: { name: 'Claude Code', icon: 'claude' },
        binaryNames: ['claude'],
        binaryOverrideEnv: 'OAR_CLAUDE_BIN',
        minVersion: '2.0.0',
        supportsCrossCwdResume: true,
        supportsHistoryInjection: false
      },
      {
        id: 'codex',
        brand: { name: 'Codex', icon: 'codex' },
        binaryNames: ['codex'],
        binaryOverrideEnv: 'OAR_CODEX_BIN',
        supportsCrossCwdResume: true,
        supportsHistoryInjection: true
      },
      {
        id: 'antigravity',
        brand: { name: 'Antigravity', icon: 'antigravity' },
        binaryNames: ['agy'],
        binaryOverrideEnv: 'OAR_ANTIGRAVITY_BIN',
        supportsCrossCwdResume: false,
        supportsHistoryInjection: false
      }
    ];
    const lowEngine = createStubRuntimeEngine({
      descriptors: lowDescriptors,
      probes: {
        claude: { installed: true, version: '1.0.0', meetsMinVersion: false }
      }
    });
    const lowDataDir = makeTempDir('sdr-step3a-low-data-');
    const lowServer = await makeServer({
      dataDir: lowDataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: lowEngine,
      hostHomeDir: makeTempDir('sdr-step3a-low-home-')
    });
    const lowList = await lowServer.app.inject({ method: 'GET', url: '/api/runtimes', headers: UI });
    const lowClaude = (lowList.json().data as Array<Record<string, any>>).find(
      (entry) => entry.runtimeId === 'claude'
    );
    expect(lowClaude).toMatchObject({
      healthy: false,
      issueReason: '版本低于最低要求（当前 1.0.0，需 >= 2.0.0）'
    });
    const lowPanorama = await lowServer.app.inject({
      method: 'GET',
      url: '/api/federation/panorama',
      headers: UI
    });
    const lowMachine = lowPanorama.json().data.machines[0] as Record<string, any>;
    expect(lowMachine.runtimesSummary.issueCount).toBe(1);
    const lowRawPanorama = await lowServer.app.inject({
      method: 'GET',
      url: '/api/federation/panorama'
    });
    const lowRuntimes = (lowRawPanorama.json().machines[0] as Record<string, any>)
      .runtimeDetails as Array<Record<string, any>>;
    expect(
      lowRuntimes.find((entry) => entry.id === 'claude')
    ).toMatchObject({
      healthy: false,
      issueReason: '版本低于最低要求（当前 1.0.0，需 >= 2.0.0）'
    });

    // Registered broken executable path is a real issue and goes through L1 setBinaryOverride.
    const brokenDataDir = makeTempDir('sdr-step3a-broken-data-');
    const brokenEngine = createStubRuntimeEngine({
      probes: { antigravity: { installed: false } }
    });
    const overrideCalls: Array<[string, string | null]> = [];
    (brokenEngine as unknown as {
      setBinaryOverride: (id: string, target: string | null) => void;
    }).setBinaryOverride = (id, target) => {
      overrideCalls.push([id, target]);
    };
    const brokenServer = await makeServer({
      dataDir: brokenDataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: brokenEngine,
      hostHomeDir: makeTempDir('sdr-step3a-broken-home-')
    });
    const executable = path.join(brokenDataDir, 'broken-agy');
    writeFile(executable, '#!/bin/sh\nexit 0\n', 0o755);
    const put = await brokenServer.app.inject({
      method: 'PUT',
      url: '/api/runtimes/antigravity/binary-path',
      payload: { binaryPath: executable }
    });
    expect(put.statusCode).toBe(200);
    expect(overrideCalls).toEqual([['antigravity', executable]]);
    expect(fs.existsSync(path.join(brokenDataDir, 'l4', 'bin-shims', 'antigravity'))).toBe(false);
    const brokenList = await brokenServer.app.inject({
      method: 'GET',
      url: '/api/runtimes',
      headers: UI
    });
    expect(
      (brokenList.json().data as Array<Record<string, any>>).find(
        (entry) => entry.runtimeId === 'antigravity'
      )
    ).toMatchObject({
      healthy: false,
      issueReason: '已登记的可执行文件路径不可用或探测失败'
    });
    const brokenPanorama = await brokenServer.app.inject({
      method: 'GET',
      url: '/api/federation/panorama',
      headers: UI
    });
    expect(
      (brokenPanorama.json().data.machines[0] as Record<string, any>).runtimesSummary
    ).toMatchObject({
      totalCount: 3,
      availableCount: 2,
      issueCount: 1
    });
  });

  it('projects multi-provider auth-status configuredProviders with real model providers and persists 0600 status cache', async () => {
    const descriptor: RuntimeDescriptor = {
      id: 'opencode',
      brand: { name: 'OpenCode', icon: 'opencode' },
      binaryNames: ['opencode'],
      supportsCrossCwdResume: true,
      supportsHistoryInjection: false
    };
    const baseEngine = createStubRuntimeEngine({
      descriptors: [descriptor],
      models: {
        opencode: [
          {
            id: 'deepseek-v4.1-flash',
            label: 'DeepSeek V4.1 Flash',
            providerId: 'opencode-go',
            providerLabel: 'OpenCode Go',
            resolvedId: 'deepseek-v4.1-flash',
            effortLevels: ['low', 'high']
          },
          {
            id: 'deepseek-chat',
            label: 'DeepSeek Chat',
            providerId: 'deepseek',
            providerLabel: 'DeepSeek',
            resolvedId: 'deepseek-chat'
          }
        ] as any
      }
    });
    const engine: RuntimeEngine = {
      ...baseEngine,
      async authStatus(runtimeId): Promise<RuntimeAuthStatus> {
        return {
          runtimeId,
          authenticated: true,
          method: 'provider',
          detail: 'providers_configured',
          configuredProviders: [
            { providerId: 'opencode-go', configured: true, method: 'api-key' },
            { providerId: 'deepseek', configured: true, method: 'api-key' },
            { providerId: 'anthropic', configured: false }
          ]
        };
      }
    };
    const dataDir = makeTempDir('sdr-step3a-auth-data-');
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-step3a-auth-cwd-'),
      runtimeEngine: engine,
      hostHomeDir: makeTempDir('sdr-step3a-auth-home-')
    });
    const res = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/opencode/auth-status',
      headers: UI
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, any>;
    expect(data.auth).toMatchObject({
      providerId: 'opencode-go, deepseek',
      status: 'present',
      connectionCount: 2
    });
    expect(data.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'opencode-go',
          providerLabel: 'OpenCode Go',
          modelId: 'deepseek-v4.1-flash',
          effortLevels: ['low', 'high']
        }),
        expect.objectContaining({ providerId: 'deepseek', modelId: 'deepseek-chat' })
      ])
    );
    const cachePath = path.join(dataDir, 'l4', 'runtime-status-cache.json');
    expect(fs.existsSync(cachePath)).toBe(true);
    expect(fs.statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it('reads real-shape Claude JSONL cache tokens without double subtraction', async () => {
    const dataDir = makeTempDir('sdr-step3a-claude-cache-data-');
    const cwd = makeTempDir('sdr-step3a-claude-cache-cwd-');
    const hostHomeDir = makeTempDir('sdr-step3a-claude-cache-home-');
    const nowIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const logPath = path.join(
      hostHomeDir,
      '.claude',
      'projects',
      'demo',
      'session-claude-cache.jsonl'
    );
    writeFile(
      logPath,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'host-claude-cache',
        timestamp: nowIso,
        message: {
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 12,
            cache_read_input_tokens: 45000,
            cache_creation_input_tokens: 1200,
            output_tokens: 500
          }
        }
      })}\n`
    );
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir
    });
    const res = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=local&refresh=1',
      headers: UI
    });
    expect(res.statusCode).toBe(200);
    const totals = res.json().data.totals as Record<string, any>;
    expect(totals).toMatchObject({
      requests: 1,
      inputTokens: 46212,
      cacheReadTokens: 45000,
      cacheWriteTokens: 1200,
      outputTokens: 500,
      totalTokens: 46712
    });
    expect(totals.cacheHitRate).toBeGreaterThan(0);
    expect(totals.cacheHitRate).toBeLessThan(1);
  });

  it('blocks non-forced runtime updates while a session is actively running', async () => {
    const dataDir = makeTempDir('sdr-step3a-busy-data-');
    const cwd = makeTempDir('sdr-step3a-busy-cwd-');
    const hostHomeDir = makeTempDir('sdr-step3a-busy-home-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: 'busy hold',
          replyText: 'busy done',
          barrierId: 'cr02-busy-turn'
        }
      ]
    });
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      hostHomeDir
    });
    const chat = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd }
    });
    expect(chat.statusCode).toBe(200);
    const chatId = chat.json().chat.id as string;
    const send = await server.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'busy hold' }
    });
    expect(send.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('cr02-busy-turn', 5000);
    const updateRes = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes/claude/update',
      payload: {}
    });
    expect(updateRes.statusCode, updateRes.body).toBe(200);
    const jobId = updateRes.json().data.jobId as string;
    await waitForCondition(async () => {
      const jobsRes = await server.app.inject({
        method: 'GET',
        url: '/api/runtimes/update-jobs'
      });
      const job = (jobsRes.json().jobs as Array<Record<string, any>>).find(
        (entry) => entry.jobId === jobId
      );
      return Boolean(job && job.status !== 'queued' && job.status !== 'running');
    }, 4000, 25);
    const jobsRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/update-jobs'
    });
    const busyJob = (jobsRes.json().jobs as Array<Record<string, any>>).find(
      (entry) => entry.jobId === jobId
    );
    expect(busyJob).toMatchObject({
      status: 'failed',
      errorCode: 'runtime_busy_active_executions'
    });
    fakeRuntime.releaseBarrier('cr02-busy-turn');
    await waitForCondition(async () => {
      const detail = await server.app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 1;
    }, 5000, 25);
  });

  it('falls back to package-manager probe and upgrade paths with AbortSignal', async () => {
    const root = makeTempDir('sdr-step3a-npm-target-');
    const prefix = path.join(root, 'prefix');
    const packageDir = path.join(
      prefix,
      'lib',
      'node_modules',
      '@anthropic-ai',
      'claude-code'
    );
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '1.0.0' }),
      'utf8'
    );
    const executablePath = path.join(packageDir, 'cli.js');
    fs.writeFileSync(executablePath, '#!/usr/bin/env node\n', 'utf8');
    const installation = {
      runtimeId: 'claude',
      kind: 'claude',
      version: '1.0.0',
      executablePath
    };
    const signals: Array<AbortSignal | undefined> = [];
    const runCalls: CommandRunRequest[] = [];
    const host: V2UpdaterHostPort = {
      async listInstallations() {
        return [installation];
      },
      async describeInstallation() {
        return installation;
      },
      async checkUpdate() {
        return null;
      },
      async upgrade(_runtimeId, options) {
        signals.push(options?.signal);
        return { runtimeId: 'claude', kind: 'unsupported', reason: 'package_manager' };
      },
      async refreshProbe() {
        // no-op
      }
    };
    const updater = createHostRuntimeUpdater({
      host,
      fetch: (async () =>
        new Response(JSON.stringify({ version: '2.0.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })) as typeof fetch,
      runCommand: async (request) => {
        runCalls.push(request);
        return { exitCode: 0, signal: null, timedOut: false, stdout: 'ok', stderr: '' };
      },
      env: { PATH: process.env.PATH ?? '' },
      homeDir: root
    });
    try {
      const info = await updater.checkOne('claude', { refresh: true });
      expect(info).toMatchObject({
        runtimeId: 'claude',
        status: 'update_available',
        installedVersion: '1.0.0',
        latestVersion: '2.0.0',
        updateAvailable: true,
        strategy: 'npm_global'
      });
      const result = await updater.applyUpdate('claude', { force: true });
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(runCalls.some((call) => call.args.includes('install'))).toBe(true);
      expect(result.updated).toBe(true);
      expect(result.outputSummary).toContain('ok');
    } finally {
      await updater.close();
    }
  });


  it('keeps managedExternally results self_managed without network package-manager fallback', async () => {
    const root = makeTempDir('sdr-step3a-managed-target-');
    const prefix = path.join(root, 'prefix');
    const packageDir = path.join(prefix, 'lib', 'node_modules', 'opencode-ai');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: 'opencode-ai', version: '1.0.0' }),
      'utf8'
    );
    const executablePath = path.join(packageDir, 'bin.js');
    fs.writeFileSync(executablePath, '#!/usr/bin/env node\n', 'utf8');
    const installation = {
      runtimeId: 'opencode',
      kind: 'opencode',
      version: '1.0.0',
      executablePath
    };
    let fetchCalls = 0;
    const host: V2UpdaterHostPort = {
      async listInstallations() {
        return [installation];
      },
      async describeInstallation() {
        return installation;
      },
      async checkUpdate() {
        return {
          currentVersion: '1.0.0',
          updateAvailable: false,
          managedExternally: true
        };
      },
      async upgrade() {
        return { runtimeId: 'opencode', kind: 'unsupported', reason: 'managed_externally' };
      }
    };
    const updater = createHostRuntimeUpdater({
      host,
      fetch: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ version: '9.9.9' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }) as typeof fetch,
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: ''
      }),
      env: { PATH: process.env.PATH ?? '' },
      homeDir: root
    });
    try {
      const info = await updater.checkOne('opencode', { refresh: true });
      expect(info).toMatchObject({
        runtimeId: 'opencode',
        installedVersion: '1.0.0',
        latestVersion: null,
        status: 'self_managed',
        updateAvailable: false,
        canOneClickUpdate: false
      });
      expect(fetchCalls).toBe(0);
    } finally {
      await updater.close();
    }
  });

});
