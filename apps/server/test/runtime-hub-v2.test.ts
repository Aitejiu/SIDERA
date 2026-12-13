import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  createHostRuntimeUpdater,
  type CommandRunRequest,
  type CommandRunResult,
  type RuntimeUpdateJobSnapshot
} from '../src/runtime-updater.js';
import type { UiEvent } from '../src/cli/ui-events.js';

const tempDirs: string[] = [];
const openApps: SideraApp[] = [];

function tempDir(prefix = 'sidera-runtime-hub-v2-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown,
  options?: {
    readonly headers?: Record<string, string>;
    readonly remoteAddress?: string;
  }
) {
  const headers: Record<string, string> = {
    host: '127.0.0.1',
    ...options?.headers
  };
  if (payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(options?.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

function listFilesRecursive(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else results.push(path.relative(rootDir, full));
    }
  };
  walk(rootDir);
  return results.sort();
}

afterEach(async () => {
  for (const workbench of openApps.splice(0)) {
    await workbench.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RUNTIME-HUB-V2 Task 1: persistent background update jobs, cross-manager concurrency & same-manager FIFO queue', () => {
  it('runs distinct lockKeys concurrently, queues distinct runtimeIds sharing the same lockKey in FIFO order, preserves 409 for duplicate same-runtimeId POST, and exposes live/completed jobs via GET /api/runtimes/updates + SSE', async () => {
    const sandbox = tempDir();
    const sharedNpmPrefix = path.join(sandbox, 'nvm-node');

    // 1. Codex via npm_global under sharedNpmPrefix
    const codexPkgDir = path.join(sharedNpmPrefix, 'lib', 'node_modules', '@openai', 'codex');
    const codexBin = path.join(codexPkgDir, 'bin', 'codex.js');
    writeJson(path.join(codexPkgDir, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
    writeExecutable(codexBin, '#!/bin/sh\necho "1.7.0"\n');
    writeExecutable(path.join(sharedNpmPrefix, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');

    // 2. OpenCode via npm_global under the SAME sharedNpmPrefix (same lockKey!)
    const ocPkgDir = path.join(sharedNpmPrefix, 'lib', 'node_modules', 'opencode-ai');
    const ocBin = path.join(ocPkgDir, 'bin', 'opencode');
    writeJson(path.join(ocPkgDir, 'package.json'), { name: 'opencode-ai', version: '1.19.0' });
    writeExecutable(ocBin, '#!/bin/sh\necho "1.19.0"\n');

    // 3. Claude via official native CLI (distinct lockKey!)
    const claudeBin = path.join(sandbox, '.local', 'bin', 'claude');
    writeExecutable(claudeBin, '#!/bin/sh\necho "2.1.322"\n');

    const versions = new Map<string, string>([
      [path.resolve(codexBin), 'v1.7.0'],
      [path.resolve(ocBin), 'v1.19.0'],
      [path.resolve(claudeBin), 'v2.1.322']
    ]);

    const startedTags: string[] = [];
    const activeTags = new Set<string>();
    const resolvers = new Map<string, () => void>();
    let sawClaudeAndCodexConcurrent = false;
    let sawSameNpmConcurrentViolation = false;

    const runCommandMock = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      const joined = `${req.command} ${req.args.join(' ')}`;
      let tag = 'unknown';
      if (joined.includes('@openai/codex')) tag = 'codex';
      else if (joined.includes('opencode-ai')) tag = 'opencode';
      else if (path.basename(req.command) === 'claude') tag = 'claude';

      startedTags.push(tag);
      activeTags.add(tag);
      if (activeTags.has('claude') && activeTags.has('codex')) {
        sawClaudeAndCodexConcurrent = true;
      }
      if (activeTags.has('codex') && activeTags.has('opencode')) {
        sawSameNpmConcurrentViolation = true;
      }

      await new Promise<void>((resolve) => {
        const done = () => {
          req.signal?.removeEventListener('abort', done);
          resolve();
        };
        if (req.signal?.aborted) {
          resolve();
          return;
        }
        req.signal?.addEventListener('abort', done, { once: true });
        resolvers.set(tag, done);
      });

      activeTags.delete(tag);
      if (tag === 'codex') versions.set(path.resolve(codexBin), 'v1.10.0');
      if (tag === 'opencode') versions.set(path.resolve(ocBin), 'v1.20.0');
      if (tag === 'claude') versions.set(path.resolve(claudeBin), 'v2.1.346');

      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `upgraded ${tag} ok`,
        stderr: ''
      };
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('@openai/codex/latest')) return jsonResponse({ version: '1.10.0' });
      if (url.includes('opencode-ai/latest')) return jsonResponse({ version: '1.20.0' });
      if (url.includes('@anthropic-ai/claude-code/latest')) return jsonResponse({ version: '2.1.346' });
      return new Response('missing', { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    let updaterRef: ReturnType<typeof createHostRuntimeUpdater> | undefined;
    const appRef = await createSideraApp({
      dataDir: tempDir(),
      runtimeDiscovery: {
        async discover() {
          return { observedAt: new Date().toISOString(), status: 'complete', candidates: [] };
        }
      },
      runtimeCodexHomeDirectory: path.join(sandbox, 'codex-home'),
      runtimeProbeVersion: async (execPath) =>
        path.basename(execPath) === 'claude'
          ? versions.get(path.resolve(claudeBin)) ?? 'v2.1.322'
          : path.basename(execPath) === 'codex.js'
            ? versions.get(path.resolve(codexBin)) ?? 'v1.7.0'
            : versions.get(path.resolve(ocBin)) ?? 'v1.19.0',
      runtimeUpdater: {
        checkAll: (opts) => updaterRef!.checkAll(opts),
        checkOne: (id, opts) => updaterRef!.checkOne(id, opts),
        applyUpdate: (id, opts) => updaterRef!.applyUpdate(id, opts),
        startBatchUpdates: (opts) => updaterRef!.startBatchUpdates!(opts),
        getJobsSnapshot: () => updaterRef!.getJobsSnapshot!(),
        close: () => updaterRef?.close() ?? Promise.resolve()
      }
    });
    openApps.push(appRef);

    const emittedEvents: UiEvent[] = [];
    const unsubscribe = appRef.uiEvents.subscribe((event) => {
      emittedEvents.push(event);
    });

    updaterRef = createHostRuntimeUpdater({
      runtime: appRef.modules.runtime,
      catalog: appRef.modules.catalog,
      homeDir: sandbox,
      codexHomeDirectory: path.join(sandbox, 'codex-home'),
      fetch: fetchMock,
      runCommand: runCommandMock,
      onJobChanged: (job) => {
        appRef.uiEvents.publish({
          type: 'runtimes.updates_changed',
          runtimeId: job.runtimeId,
          status: job.status
        });
      }
    });

    const codex = await appRef.modules.runtime.installations.register({
      executablePath: codexBin,
      kind: 'codex'
    });
    const opencode = await appRef.modules.runtime.installations.register({
      executablePath: ocBin,
      kind: 'opencode'
    });
    const claude = await appRef.modules.runtime.installations.register({
      executablePath: claudeBin,
      kind: 'claude'
    });

    // Warm checkAll first
    const initialCheck = await inject(appRef, 'GET', '/api/runtimes/updates');
    expect(initialCheck.statusCode).toBe(200);
    expect(initialCheck.json().data.items[codex.runtimeId].updateAvailable).toBe(true);
    expect(initialCheck.json().data.items[opencode.runtimeId].updateAvailable).toBe(true);
    expect(initialCheck.json().data.items[claude.runtimeId].updateAvailable).toBe(true);

    // Batch route validation
    expect((await inject(appRef, 'POST', '/api/runtimes/updates/batch', { extra: 1 })).statusCode).toBe(400);
    expect(
      (await inject(appRef, 'POST', '/api/runtimes/updates/batch', { runtimeIds: [123] })).statusCode
    ).toBe(400);
    expect(
      (
        await inject(
          appRef,
          'POST',
          '/api/runtimes/updates/batch',
          {},
          { remoteAddress: '203.0.113.5' }
        )
      ).statusCode
    ).toBe(403);

    // Trigger batch update for all 3 runtimes (returns immediately while jobs run in background!)
    const batchRes = await inject(appRef, 'POST', '/api/runtimes/updates/batch', {
      runtimeIds: [codex.runtimeId, opencode.runtimeId, claude.runtimeId]
    });
    expect(batchRes.statusCode).toBe(200);
    const batchJobs = batchRes.json().data.jobs as RuntimeUpdateJobSnapshot[];
    expect(batchJobs).toHaveLength(3);

    // Wait for both codex and claude to enter running concurrently
    await waitForCondition(() => resolvers.has('codex') && resolvers.has('claude'));
    expect(sawClaudeAndCodexConcurrent).toBe(true);
    expect(sawSameNpmConcurrentViolation).toBe(false);
    expect(resolvers.has('opencode')).toBe(false);

    // GET /api/runtimes/updates exposes live jobs map (codex running, claude running, opencode queued)
    const midFlightRes = await inject(appRef, 'GET', '/api/runtimes/updates');
    expect(midFlightRes.statusCode).toBe(200);
    const midJobs = midFlightRes.json().data.jobs as Record<string, RuntimeUpdateJobSnapshot>;
    expect(midJobs[codex.runtimeId]?.status).toBe('running');
    expect(midJobs[claude.runtimeId]?.status).toBe('running');
    expect(midJobs[opencode.runtimeId]?.status).toBe('queued');

    // Idempotent batch re-invocation reuses the exact active job
    const repeatBatch = await inject(appRef, 'POST', '/api/runtimes/updates/batch', {
      runtimeIds: [codex.runtimeId]
    });
    expect(repeatBatch.statusCode).toBe(200);
    expect(repeatBatch.json().data.jobs[0].jobId).toBe(midJobs[codex.runtimeId]!.jobId);

    // Direct POST /api/runtimes/:id/update for the SAME active/queued runtimeId STILL returns 409!
    const dupCodex = await inject(appRef, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    expect(dupCodex.statusCode).toBe(409);
    expect(dupCodex.json().error).toBe('runtime_update_in_progress');
    const dupOc = await inject(appRef, 'POST', `/api/runtimes/${opencode.runtimeId}/update`, {});
    expect(dupOc.statusCode).toBe(409);
    expect(dupOc.json().error).toBe('runtime_update_in_progress');

    // Complete codex -> opencode must automatically dequeue and start running!
    resolvers.get('codex')!();
    await waitForCondition(() => resolvers.has('opencode'));
    expect(sawSameNpmConcurrentViolation).toBe(false);

    // Complete opencode and claude
    resolvers.get('opencode')!();
    resolvers.get('claude')!();

    await waitForCondition(async () => {
      const check = (await inject(appRef, 'GET', '/api/runtimes/updates')).json().data
        .jobs as Record<string, RuntimeUpdateJobSnapshot>;
      return (
        check[codex.runtimeId]?.status === 'succeeded' &&
        check[opencode.runtimeId]?.status === 'succeeded' &&
        check[claude.runtimeId]?.status === 'succeeded'
      );
    });

    const finalJobs = (await inject(appRef, 'GET', '/api/runtimes/updates')).json().data
      .jobs as Record<string, RuntimeUpdateJobSnapshot>;
    expect(finalJobs[codex.runtimeId]).toMatchObject({
      status: 'succeeded',
      previousVersion: 'v1.7.0',
      currentVersion: 'v1.10.0',
      updated: true
    });
    expect(finalJobs[codex.runtimeId]!.outputSummary).toContain('upgraded codex ok');
    expect(finalJobs[opencode.runtimeId]).toMatchObject({
      status: 'succeeded',
      previousVersion: 'v1.19.0',
      currentVersion: 'v1.20.0',
      updated: true
    });
    expect(finalJobs[claude.runtimeId]).toMatchObject({
      status: 'succeeded',
      previousVersion: 'v2.1.322',
      currentVersion: 'v2.1.346',
      updated: true
    });

    // SSE notifications emitted across transitions
    const updateEvents = emittedEvents.filter((e) => e.type === 'runtimes.updates_changed');
    expect(updateEvents.length).toBeGreaterThanOrEqual(6);
    unsubscribe();
  });

  it('queues two distinct runtimeIds sharing the same lockKey when invoked via direct POST /api/runtimes/:id/update instead of failing with 409', async () => {
    const sandbox = tempDir();
    const sharedNpmPrefix = path.join(sandbox, 'nvm-node');
    const codexPkgDir = path.join(sharedNpmPrefix, 'lib', 'node_modules', '@openai', 'codex');
    const codexBin = path.join(codexPkgDir, 'bin', 'codex.js');
    writeJson(path.join(codexPkgDir, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
    writeExecutable(codexBin, '#!/bin/sh\necho "1.7.0"\n');
    writeExecutable(path.join(sharedNpmPrefix, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');

    const ocPkgDir = path.join(sharedNpmPrefix, 'lib', 'node_modules', 'opencode-ai');
    const ocBin = path.join(ocPkgDir, 'bin', 'opencode');
    writeJson(path.join(ocPkgDir, 'package.json'), { name: 'opencode-ai', version: '1.19.0' });
    writeExecutable(ocBin, '#!/bin/sh\necho "1.19.0"\n');

    const versions = new Map<string, string>([
      [path.resolve(codexBin), 'v1.7.0'],
      [path.resolve(ocBin), 'v1.19.0']
    ]);
    const resolvers = new Map<string, () => void>();
    const order: string[] = [];

    const runCommandMock = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      const tag = req.args.join(' ').includes('@openai/codex') ? 'codex' : 'opencode';
      order.push(`start:${tag}`);
      await new Promise<void>((resolve) => {
        resolvers.set(tag, resolve);
      });
      order.push(`end:${tag}`);
      if (tag === 'codex') versions.set(path.resolve(codexBin), 'v1.10.0');
      else versions.set(path.resolve(ocBin), 'v1.20.0');
      return { exitCode: 0, signal: null, timedOut: false, stdout: `${tag} ok`, stderr: '' };
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('@openai/codex/latest')) return jsonResponse({ version: '1.10.0' });
      if (url.includes('opencode-ai/latest')) return jsonResponse({ version: '1.20.0' });
      return new Response('missing', { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    let updaterRef: ReturnType<typeof createHostRuntimeUpdater> | undefined;
    const appRef = await createSideraApp({
      dataDir: tempDir(),
      runtimeDiscovery: {
        async discover() {
          return { observedAt: new Date().toISOString(), status: 'complete', candidates: [] };
        }
      },
      runtimeCodexHomeDirectory: path.join(sandbox, 'codex-home'),
      runtimeProbeVersion: async (execPath) =>
        path.basename(execPath) === 'codex.js'
          ? versions.get(path.resolve(codexBin)) ?? 'v1.7.0'
          : versions.get(path.resolve(ocBin)) ?? 'v1.19.0',
      runtimeUpdater: {
        checkAll: (opts) => updaterRef!.checkAll(opts),
        checkOne: (id, opts) => updaterRef!.checkOne(id, opts),
        applyUpdate: (id, opts) => updaterRef!.applyUpdate(id, opts),
        startBatchUpdates: (opts) => updaterRef!.startBatchUpdates!(opts),
        getJobsSnapshot: () => updaterRef!.getJobsSnapshot!(),
        close: () => updaterRef?.close() ?? Promise.resolve()
      }
    });
    openApps.push(appRef);

    updaterRef = createHostRuntimeUpdater({
      runtime: appRef.modules.runtime,
      catalog: appRef.modules.catalog,
      homeDir: sandbox,
      codexHomeDirectory: path.join(sandbox, 'codex-home'),
      fetch: fetchMock,
      runCommand: runCommandMock
    });

    const codex = await appRef.modules.runtime.installations.register({
      executablePath: codexBin,
      kind: 'codex'
    });
    const opencode = await appRef.modules.runtime.installations.register({
      executablePath: ocBin,
      kind: 'opencode'
    });

    const p1 = inject(appRef, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    await waitForCondition(() => resolvers.has('codex'));
    const p2 = inject(appRef, 'POST', `/api/runtimes/${opencode.runtimeId}/update`, {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(resolvers.has('opencode')).toBe(false);

    resolvers.get('codex')!();
    await waitForCondition(() => resolvers.has('opencode'));
    resolvers.get('opencode')!();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(order).toEqual(['start:codex', 'end:codex', 'start:opencode', 'end:opencode']);
  });
});

describe('RUNTIME-HUB-V2 Task 2: Magpie-aligned usage/cost analytics deep module & <15ms disk/memory SWR cache', () => {
  it('enforces exact all === sidera + local mathematical closure, CostSplit cacheRead discount pricing, kind=all aggregation, provider filtering, disk 0o600 SWR (<25ms) & zero external writes', async () => {
    const dataDir = tempDir('sidera-analytics-data-');
    const sandboxHome = tempDir('sidera-analytics-home-');

    const opencodeBin = path.join(sandboxHome, 'bin', 'opencode');
    const codexBin = path.join(sandboxHome, 'bin', 'codex');
    const claudeBin = path.join(sandboxHome, 'bin', 'claude');
    writeExecutable(opencodeBin, '#!/bin/sh\necho "1.20.0"\n');
    writeExecutable(codexBin, '#!/bin/sh\necho "1.10.0"\n');
    writeExecutable(claudeBin, '#!/bin/sh\necho "2.1.346"\n');

    const todayIso = new Date().toISOString();
    const todayDate = todayIso.slice(0, 10);
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();

    // Seed external native CLI logs (5 external local turns across 3 sessions = 500,000 tokens total):
    // 1. OpenCode legacy JSON: 2 turns in session 'ext_oc_1' on deepseek/deepseek-chat -> 450,000 cacheRead + 30,000 uncached input + 20,000 output = 500,000? Let's split across 3 kinds!
    // Let's construct exact 5 external turns across 3 sessions totaling 500,000 tokens:
    //   - OpenCode (ext_oc_s1, 2 turns on deepseek/deepseek-chat):
    //       turn 1: input=240,000 (cacheRead=225,000, uncached=15,000), output=10,000 => 250,000 total
    //       turn 2: input=240,000 (cacheRead=225,000, uncached=15,000), output=10,000 => 250,000 total
    //       Wait -> those 2 turns alone are 500,000 with 450,000 cacheRead! Let's split cleanly:
    //   Let's make:
    //     - Turn 1 (opencode, ext_oc_1, deepseek/deepseek-chat): rawInput=10,000, cacheRead=225,000, output=5,000 => input=235,000, total=240,000
    //     - Turn 2 (opencode, ext_oc_1, deepseek/deepseek-chat): rawInput=10,000, cacheRead=225,000, output=5,000 => input=235,000, total=240,000
    //       (Subtotal deepseek: 1 session, 2 requests, 470,000 input [450,000 cacheRead, 20,000 uncached], 10,000 output, 480,000 total)
    //     - Turn 3 (codex, ext_cx_1, openai/gpt-5.4): input=8,000 (cached=4,000), output=2,000 => 10,000 total
    //     - Turn 4 (claude, ext_cl_1, anthropic/claude-sonnet-4-5): rawInput=4,000, cacheRead=1,000, output=1,000 => input=5,000, total=6,000
    //     - Turn 5 (claude, ext_cl_1, custom-corp/private-model-v9): rawInput=3,000, cacheRead=0, output=1,000 => input=3,000, total=4,000 (unpriced!)
    //   Total external local: 3 sessions (ext_oc_1, ext_cx_1, ext_cl_1), 5 requests, 500,000 totalTokens (450,000 cacheRead on deepseek/deepseek-chat)!

    // Also write a duplicate record for SIDERA's known session 'ses_sidera_shared' inside OpenCode legacy JSON to prove zero double counting!
    const ocMsgDir = path.join(sandboxHome, '.local', 'share', 'opencode', 'storage', 'message');
    writeJson(path.join(ocMsgDir, 'ext_oc_1', 'msg_1.json'), {
      role: 'assistant',
      sessionID: 'ext_oc_1',
      providerID: 'deepseek',
      modelID: 'deepseek-chat',
      time: { completed: Date.parse(todayIso) },
      tokens: {
        input: 10_000,
        output: 5_000,
        cache: { read: 225_000, write: 0 },
        total: 240_000
      }
    });
    writeJson(path.join(ocMsgDir, 'ext_oc_1', 'msg_2.json'), {
      role: 'assistant',
      sessionID: 'ext_oc_1',
      providerID: 'deepseek',
      modelID: 'deepseek-chat',
      time: { completed: Date.parse(yesterdayIso) },
      tokens: {
        input: 10_000,
        output: 5_000,
        cache: { read: 225_000, write: 0 },
        total: 240_000
      }
    });
    writeJson(path.join(ocMsgDir, 'ses_sidera_shared', 'msg_dup.json'), {
      role: 'assistant',
      sessionID: 'ses_sidera_shared',
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-5',
      time: { completed: Date.parse(todayIso) },
      tokens: {
        input: 50_000,
        output: 50_000,
        cache: { read: 0, write: 0 },
        total: 100_000
      }
    });

    // Codex external JSONL
    const codexSessionFile = path.join(sandboxHome, '.codex', 'sessions', '2026', 'ext_cx_1.jsonl');
    mkdirSync(path.dirname(codexSessionFile), { recursive: true });
    writeFileSync(
      codexSessionFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'ext_cx_1', model_provider: 'openai', model: 'gpt-5.4' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: todayIso,
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 8_000,
                cached_input_tokens: 4_000,
                output_tokens: 2_000,
                reasoning_output_tokens: 500
              },
              total_token_usage: {
                input_tokens: 8_000,
                cached_input_tokens: 4_000,
                output_tokens: 2_000,
                reasoning_output_tokens: 500
              }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    // Claude external JSONL (2 turns in 1 session: 1 priced claude-sonnet-4-5, 1 unpriced custom model)
    const claudeSessionFile = path.join(
      sandboxHome,
      '.claude',
      'projects',
      'demo',
      'ext_cl_1.jsonl'
    );
    mkdirSync(path.dirname(claudeSessionFile), { recursive: true });
    writeFileSync(
      claudeSessionFile,
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'ext_cl_1',
          timestamp: todayIso,
          message: {
            id: 'cl_msg_1',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: {
              input_tokens: 4_000,
              cache_read_input_tokens: 1_000,
              cache_creation_input_tokens: 0,
              output_tokens: 1_000
            }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'ext_cl_1',
          timestamp: todayIso,
          message: {
            id: 'cl_msg_2',
            role: 'assistant',
            model: 'custom-corp/private-model-v9',
            usage: {
              input_tokens: 3_000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 1_000
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const externalFilesBefore = listFilesRecursive(sandboxHome);

    const app1 = await createSideraApp({
      dataDir,
      runtimeNativeHistoricalUsage: {
        enabled: true,
        homeDir: sandboxHome,
        env: { HOME: sandboxHome, XDG_DATA_HOME: path.join(sandboxHome, '.local', 'share') }
      },
      runtimeProbeVersion: async (execPath) => {
        if (execPath.endsWith('codex')) return 'v1.10.0';
        if (execPath.endsWith('claude')) return 'v2.1.346';
        return 'v1.20.0';
      }
    });
    openApps.push(app1);

    const ocInst = await app1.modules.runtime.installations.register({
      executablePath: opencodeBin,
      kind: 'opencode'
    });
    await app1.modules.runtime.installations.register({
      executablePath: codexBin,
      kind: 'codex'
    });
    await app1.modules.runtime.installations.register({
      executablePath: claudeBin,
      kind: 'claude'
    });

    const cfg = await app1.modules.catalog.service.createRuntimeConfig({
      name: 'OpenCode Default',
      runtimeId: ocInst.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });
    const role = await app1.modules.catalog.service.createRole({
      name: '架构分析员',
      description: '分析架构',
      instructions: 'Be helpful',
      runtimeConfigId: cfg.runtimeConfigId
    });

    // Seed 2 SIDERA executions sharing 1 native_session_id = 'ses_sidera_shared', 5,000 tokens each = 10,000 tokens total
    for (let i = 0; i < 2; i += 1) {
      const execId = randomUUID();
      app1.database.db
        .prepare(
          `INSERT INTO runtime_executions
           (execution_id, operation_id, runtime_id, scope_id, native_session_id, state,
            requested_model_json, reported_model_json, last_event_sequence, claim_active,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ses_sidera_shared', 'succeeded', ?, ?, 1, 0, ?, ?)`
        )
        .run(
          execId,
          randomUUID(),
          ocInst.runtimeId,
          role.roleId,
          JSON.stringify({ providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }),
          JSON.stringify({ providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }),
          todayIso,
          todayIso
        );
      app1.database.db
        .prepare(
          `INSERT INTO runtime_execution_events
           (execution_id, sequence, kind, data_json, occurred_at)
           VALUES (?, 1, 'usage', ?, ?)`
        )
        .run(
          execId,
          JSON.stringify({
            usage: {
              tokens: {
                input: 4_000,
                output: 1_000,
                cacheRead: 2_000,
                cacheWrite: 0
              }
            }
          }),
          todayIso
        );
    }

    // Query validation checks
    expect((await inject(app1, 'GET', '/api/runtimes/usage?days=15')).statusCode).toBe(400);
    expect((await inject(app1, 'GET', '/api/runtimes/usage?scope=invalid')).statusCode).toBe(400);
    expect((await inject(app1, 'GET', '/api/runtimes/usage?kind=not-a-cli')).statusCode).toBe(400);
    expect((await inject(app1, 'GET', '/api/runtimes/usage?unknown=1')).statusCode).toBe(400);

    // 1. scope=all, kind=all
    const allRes = await inject(app1, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all&refresh=1');
    expect(allRes.statusCode).toBe(200);
    const allData = allRes.json().data;
    expect(allData.totals.sessions).toBe(4);
    expect(allData.totals.requests).toBe(7);
    expect(allData.totals.totalTokens).toBe(510_000);
    expect(allData.totals.unpricedRequests).toBe(1);
    expect(allData.totals.pricedRequests).toBe(6);

    // scopeTotals closure: all === sidera + local
    expect(allData.scopeTotals.sidera).toMatchObject({
      sessions: 1,
      requests: 2,
      totalTokens: 10_000
    });
    expect(allData.scopeTotals.local).toMatchObject({
      sessions: 3,
      requests: 5,
      totalTokens: 500_000
    });
    expect(allData.scopeTotals.all.sessions).toBe(
      allData.scopeTotals.sidera.sessions + allData.scopeTotals.local.sessions
    );
    expect(allData.scopeTotals.all.requests).toBe(
      allData.scopeTotals.sidera.requests + allData.scopeTotals.local.requests
    );
    expect(allData.scopeTotals.all.totalTokens).toBe(
      allData.scopeTotals.sidera.totalTokens + allData.scopeTotals.local.totalTokens
    );

    // Series, byModel, byProvider, byRuntimeKind mathematical closure
    const sumSeriesReq = allData.series.reduce(
      (acc: number, row: { requests: number }) => acc + row.requests,
      0
    );
    const sumSeriesTokens = allData.series.reduce(
      (acc: number, row: { totalTokens: number }) => acc + row.totalTokens,
      0
    );
    const sumModelsTokens = allData.byModel.reduce(
      (acc: number, row: { totalTokens: number }) => acc + row.totalTokens,
      0
    );
    const sumProvidersTokens = allData.byProvider.reduce(
      (acc: number, row: { totalTokens: number }) => acc + row.totalTokens,
      0
    );
    const sumKindsTokens = allData.byRuntimeKind.reduce(
      (acc: number, row: { totalTokens: number }) => acc + row.totalTokens,
      0
    );
    expect(sumSeriesReq).toBe(7);
    expect(sumSeriesTokens).toBe(510_000);
    expect(sumModelsTokens).toBe(510_000);
    expect(sumProvidersTokens).toBe(510_000);
    expect(sumKindsTokens).toBe(510_000);

    // Every day bucket's byModel slices sum identically to bucket totalTokens
    const todayBucket = allData.series.find((b: { date: string }) => b.date === todayDate);
    expect(todayBucket).toBeDefined();
    expect(
      todayBucket.byModel.reduce(
        (acc: number, s: { totalTokens: number }) => acc + s.totalTokens,
        0
      )
    ).toBe(todayBucket.totalTokens);

    // byRuntimeKind covers opencode + codex + claude
    expect(allData.byRuntimeKind.map((r: { kind: string }) => r.kind)).toEqual(
      expect.arrayContaining(['opencode', 'codex', 'claude'])
    );

    // Unpriced custom model honestly marked priced: false with costUsd: 0
    const unpricedRow = allData.byModel.find(
      (r: { modelId: string }) => r.modelId === 'private-model-v9'
    );
    expect(unpricedRow).toMatchObject({ priced: false, costUsd: 0, totalTokens: 4_000 });

    // 2. scope=sidera vs scope=local
    const sideraData = (
      await inject(app1, 'GET', '/api/runtimes/usage?days=30&scope=sidera&kind=all')
    ).json().data;
    expect(sideraData.totals).toMatchObject({
      sessions: 1,
      requests: 2,
      totalTokens: 10_000
    });
    expect(sideraData.byRole).toHaveLength(1);
    expect(sideraData.byRole[0]).toMatchObject({
      roleId: role.roleId,
      name: '架构分析员',
      sessions: 1,
      requests: 2,
      totalTokens: 10_000
    });

    const localData = (
      await inject(app1, 'GET', '/api/runtimes/usage?days=30&scope=local&kind=all')
    ).json().data;
    expect(localData.totals).toMatchObject({
      sessions: 3,
      requests: 5,
      totalTokens: 500_000
    });

    // 3. provider=deepseek filter + CostSplit verification (450,000 cacheReadTokens discounted, NOT full price!)
    const dsData = (
      await inject(app1, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all&provider=deepseek')
    ).json().data;
    expect(dsData.providerFilter).toBe('deepseek');
    expect(dsData.totals).toMatchObject({
      sessions: 1,
      requests: 2,
      inputTokens: 470_000,
      uncachedInputTokens: 20_000,
      cacheReadTokens: 450_000,
      outputTokens: 10_000,
      totalTokens: 480_000,
      pricedRequests: 2,
      unpricedRequests: 0
    });
    // deepseek-chat: uncached 20k * 0.28/1M = 0.0056; cacheRead 450k * 0.028/1M = 0.0126; output 10k * 0.42/1M = 0.0042 => total ~ $0.0224
    // Full uncached base: 470k * 0.28/1M = 0.1316 + 0.0042 = $0.1358 -> savings ~ $0.1134
    expect(dsData.totals.costUsd).toBeGreaterThan(0.01);
    expect(dsData.totals.costUsd).toBeLessThan(0.05);
    expect(dsData.totals.baseCostUsd).toBeGreaterThan(dsData.totals.costUsd * 4);
    expect(dsData.totals.cacheSavingsUsd).toBeCloseTo(
      dsData.totals.baseCostUsd - dsData.totals.costUsd,
      5
    );
    // availableProviders keeps all providers visible so user can switch filter pills
    expect(dsData.availableProviders.map((p: { providerId: string }) => p.providerId)).toEqual(
      expect.arrayContaining(['deepseek', 'openai', 'anthropic'])
    );

    // 4. Persisted 0o600 disk cache verification
    const cacheFile = path.join(dataDir, 'runtime-usage-analytics-cache.json');
    expect(existsSync(cacheFile)).toBe(true);
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

    // Close app1 and reopen fresh app2 on the SAME dataDir
    await app1.close();
    openApps.pop();

    const app2 = await createSideraApp({
      dataDir,
      runtimeNativeHistoricalUsage: {
        enabled: true,
        homeDir: sandboxHome,
        env: { HOME: sandboxHome, XDG_DATA_HOME: path.join(sandboxHome, '.local', 'share') }
      },
      runtimeProbeVersion: async () => 'v1.20.0'
    });
    openApps.push(app2);

    const sseEvents: UiEvent[] = [];
    const unsub2 = app2.uiEvents.subscribe((event) => {
      sseEvents.push(event);
    });

    // Cold restart serves from persisted disk snapshot in <25ms without blocking scan
    const t0 = performance.now();
    const fastRes = await inject(app2, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all');
    const elapsedMs = performance.now() - t0;
    expect(fastRes.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(25);
    expect(fastRes.json().data.totals.totalTokens).toBe(510_000);

    // Wait for initial background check to settle
    await waitForCondition(async () => {
      const check = (await inject(app2, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all'))
        .json().data;
      return check.refreshing === false;
    });

    // Mutate external fixture file -> background refresh detects change, emits SSE, updates totals!
    const eventsBeforeMutation = sseEvents.filter((e) => e.type === 'runtimes.usage_updated').length;
    writeFileSync(
      claudeSessionFile,
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'ext_cl_1',
          timestamp: todayIso,
          message: {
            id: 'cl_msg_1',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 4_000, cache_read_input_tokens: 1_000, output_tokens: 1_000 }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'ext_cl_1',
          timestamp: todayIso,
          message: {
            id: 'cl_msg_2',
            role: 'assistant',
            model: 'custom-corp/private-model-v9',
            usage: { input_tokens: 3_000, cache_read_input_tokens: 0, output_tokens: 1_000 }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'ext_cl_2',
          timestamp: todayIso,
          message: {
            id: 'cl_msg_3',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 8_000, cache_read_input_tokens: 0, output_tokens: 2_000 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    // Trigger SWR read -> returns fast immediately while kicking off background refresh
    await inject(app2, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all');
    await waitForCondition(
      () =>
        sseEvents.filter((e) => e.type === 'runtimes.usage_updated').length > eventsBeforeMutation
    );

    const updatedData = (
      await inject(app2, 'GET', '/api/runtimes/usage?days=30&scope=all&kind=all')
    ).json().data;
    expect(updatedData.totals.sessions).toBe(5);
    expect(updatedData.totals.requests).toBe(8);
    expect(updatedData.totals.totalTokens).toBe(520_000);

    // Zero extra files written into external CLI sandboxHome
    expect(listFilesRecursive(sandboxHome)).toEqual(externalFilesBefore);
    unsub2();
  });
});
