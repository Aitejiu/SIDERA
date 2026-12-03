import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DenyAllRuntimeAuthorizer,
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase
} from '../src/index.js';
import {
  SCOPE_ID,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-oar-usage-'): string {
  const dir = temporaryDirectory(prefix);
  directories.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function seedExecution(
  db: Database.Database,
  input: {
    readonly executionId: string;
    readonly operationId?: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly state: 'preparing' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'interrupted' | 'unknown';
    readonly claimActive?: 0 | 1;
    readonly requestedModel: { providerId: string; modelId: string; variant?: string };
    readonly reportedModel?: { providerId: string; modelId: string; variant?: string };
    readonly createdAt: string;
    readonly updatedAt?: string;
  }
): void {
  const updatedAt = input.updatedAt ?? input.createdAt;
  db.prepare(
    `INSERT INTO runtime_executions
     (execution_id, operation_id, runtime_id, scope_id, state,
      requested_model_json, reported_model_json, last_event_sequence, claim_active,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    input.executionId,
    input.operationId ?? randomUUID(),
    input.runtimeId,
    input.scopeId,
    input.state,
    JSON.stringify(input.requestedModel),
    input.reportedModel === undefined ? null : JSON.stringify(input.reportedModel),
    input.claimActive ?? 0,
    input.createdAt,
    updatedAt
  );
}

function seedUsageEvent(
  db: Database.Database,
  input: {
    readonly executionId: string;
    readonly sequence: number;
    readonly data: Record<string, unknown>;
    readonly occurredAt: string;
  }
): void {
  db.prepare(
    `INSERT INTO runtime_execution_events
     (execution_id, sequence, kind, occurred_at, data_json)
     VALUES (?, ?, 'usage', ?, ?)`
  ).run(input.executionId, input.sequence, input.occurredAt, JSON.stringify(input.data));
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('OAR-3 runtime summarizeUsage contract', () => {
  it('deduplicates progressive cumulative usage events per execution via MAX(sequence), enforces totalTokens = input + output, and computes rates and breakdowns', async () => {
    const root = trackedDir();
    const db = createDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const other = await runtime.installations.register({
        executablePath: '/opt/claude',
        kind: 'claude'
      });

      const scopeA = randomUUID();
      const scopeB = randomUUID();
      const now = '2026-12-04T12:00:00.000Z';

      // Execution 1: multi-step progressive usage on 2026-12-04 (ONLY seq 9 counts!)
      const exec1 = randomUUID();
      seedExecution(db, {
        executionId: exec1,
        runtimeId: codex.runtimeId,
        scopeId: scopeA,
        state: 'succeeded',
        requestedModel: { providerId: 'openai', modelId: 'gpt-5', variant: 'medium' },
        reportedModel: { providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' },
        createdAt: '2026-12-04T08:00:00.000Z',
        updatedAt: '2026-12-04T08:05:00.000Z'
      });
      seedUsageEvent(db, {
        executionId: exec1,
        sequence: 2,
        occurredAt: '2026-12-04T08:01:00.000Z',
        data: { usage: { tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 30, cacheWrite: 10 } } }
      });
      seedUsageEvent(db, {
        executionId: exec1,
        sequence: 5,
        occurredAt: '2026-12-04T08:03:00.000Z',
        data: { usage: { tokens: { input: 260, output: 70, reasoning: 25, cacheRead: 120, cacheWrite: 20 } } }
      });
      seedUsageEvent(db, {
        executionId: exec1,
        sequence: 9,
        occurredAt: '2026-12-04T08:04:50.000Z',
        data: { usage: { tokens: { input: 400, output: 100, reasoning: 40, cacheRead: 200, cacheWrite: 30 } } }
      });

      // Execution 2: failed execution on 2026-12-02 with legacy nested cache.{read,write} shape
      const exec2 = randomUUID();
      seedExecution(db, {
        executionId: exec2,
        runtimeId: codex.runtimeId,
        scopeId: scopeB,
        state: 'failed',
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-mini' },
        createdAt: '2026-12-02T15:00:00.000Z',
        updatedAt: '2026-12-02T15:02:00.000Z'
      });
      seedUsageEvent(db, {
        executionId: exec2,
        sequence: 3,
        occurredAt: '2026-12-02T15:01:00.000Z',
        data: { usage: { tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 50, write: 15 } } } }
      });

      // Execution 3: currently running with claim_active = 1 on 2026-12-04 (0 usage events yet)
      const exec3 = randomUUID();
      seedExecution(db, {
        executionId: exec3,
        runtimeId: codex.runtimeId,
        scopeId: scopeA,
        state: 'running',
        claimActive: 1,
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' },
        createdAt: '2026-12-04T11:50:00.000Z',
        updatedAt: '2026-12-04T11:55:00.000Z'
      });

      // Execution 4: interrupted execution outside 7-day window (2026-11-20) -> excluded from 7d totals
      const execOld = randomUUID();
      seedExecution(db, {
        executionId: execOld,
        runtimeId: codex.runtimeId,
        scopeId: scopeB,
        state: 'interrupted',
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-mini' },
        createdAt: '2026-11-20T09:00:00.000Z',
        updatedAt: '2026-11-20T09:01:00.000Z'
      });
      seedUsageEvent(db, {
        executionId: execOld,
        sequence: 2,
        occurredAt: '2026-11-20T09:00:30.000Z',
        data: { usage: { tokens: { input: 9999, output: 8888 } } }
      });

      // Execution 5: different runtimeId -> must never bleed into codex totals
      const execOther = randomUUID();
      seedExecution(db, {
        executionId: execOther,
        runtimeId: other.runtimeId,
        scopeId: scopeA,
        state: 'succeeded',
        requestedModel: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        createdAt: '2026-12-04T10:00:00.000Z'
      });
      seedUsageEvent(db, {
        executionId: execOther,
        sequence: 1,
        occurredAt: '2026-12-04T10:00:10.000Z',
        data: { usage: { tokens: { input: 5000, output: 2000 } } }
      });

      const summary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 7,
        now
      });

      expect(summary.runtimeId).toBe(codex.runtimeId);
      expect(summary.days).toBe(7);
      expect(summary.windowStart).toBe('2026-11-28T00:00:00.000Z');
      expect(summary.windowEnd).toBe(now);
      expect(summary.activeExecutions).toBe(1);
      expect(summary.lastActiveAt).toBe('2026-12-04T11:55:00.000Z');

      // Totals: exec1 (400/100/40/200/30) + exec2 (100/50/10/50/15) + exec3 (0)
      expect(summary.totals).toEqual({
        executions: 3,
        succeeded: 1,
        failed: 1,
        interrupted: 0,
        running: 1,
        successRate: 0.5,
        inputTokens: 500,
        outputTokens: 150,
        reasoningTokens: 50,
        cacheReadTokens: 250,
        cacheWriteTokens: 45,
        totalTokens: 650, // strictly input (500) + output (150); reasoning & cacheRead NOT double-added
        cacheHitRate: 0.5 // 250 / 500
      });

      // Zero-filled 7-day UTC series ascending from 2026-11-28 to 2026-12-04
      expect(summary.daily).toHaveLength(7);
      expect(summary.daily.map((d) => d.date)).toEqual([
        '2026-11-28',
        '2026-11-29',
        '2026-11-30',
        '2026-12-01',
        '2026-12-02',
        '2026-12-03',
        '2026-12-04'
      ]);
      expect(summary.daily[0]).toEqual({
        date: '2026-11-28',
        executions: 0,
        succeeded: 0,
        failed: 0,
        interrupted: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0
      });
      expect(summary.daily[4]).toMatchObject({
        date: '2026-12-02',
        executions: 1,
        failed: 1,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150
      });
      expect(summary.daily[6]).toMatchObject({
        date: '2026-12-04',
        executions: 2,
        succeeded: 1,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500
      });

      // byScope sorted by totalTokens desc
      expect(summary.byScope).toEqual([
        {
          scopeId: scopeA,
          executions: 2,
          activeExecutions: 1,
          inputTokens: 400,
          outputTokens: 100,
          reasoningTokens: 40,
          cacheReadTokens: 200,
          cacheWriteTokens: 30,
          totalTokens: 500,
          lastUsedAt: '2026-12-04T11:55:00.000Z'
        },
        {
          scopeId: scopeB,
          executions: 1,
          activeExecutions: 0,
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 10,
          cacheReadTokens: 50,
          cacheWriteTokens: 15,
          totalTokens: 150,
          lastUsedAt: '2026-12-02T15:02:00.000Z'
        }
      ]);

      // byModel prefers reportedModel ?? requestedModel and groups with variant
      expect(summary.byModel).toEqual([
        {
          providerId: 'openai',
          modelId: 'gpt-5-codex',
          variant: 'high',
          executions: 2,
          inputTokens: 400,
          outputTokens: 100,
          reasoningTokens: 40,
          cacheReadTokens: 200,
          cacheWriteTokens: 30,
          totalTokens: 500
        },
        {
          providerId: 'openai',
          modelId: 'gpt-5-mini',
          executions: 1,
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 10,
          cacheReadTokens: 50,
          cacheWriteTokens: 15,
          totalTokens: 150
        }
      ]);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('deduplicates real RuntimeExecutionService progressive OAR usage events end-to-end', async () => {
    const root = trackedDir('workbench-oar-usage-e2e-');
    const ws = workspace(root, 'project');
    const db = createDb();
    const baseHarness = createScriptedOarAdapter();
    const adapter = {
      ...baseHarness.adapter,
      async openSession() {
        const sessionId = randomUUID();
        const listeners = new Set<(event: Record<string, unknown>) => void>();
        let seq = 0;
        let currentTotals: Record<string, number> | undefined;
        const emit = (event: Record<string, unknown>) => {
          seq += 1;
          const full = { seq, timestamp: Date.now(), sessionId, agentPath: [], ...event };
          for (const listener of listeners) listener(full);
        };
        return {
          id: sessionId,
          capabilities: { images: true, steer: true },
          records: () => [],
          status: () => ({ value: { kind: 'idle' } }),
          model: () => ({ value: 'gpt-5-codex' }),
          effort: () => ({ value: undefined }),
          usage: () => ({
            value: currentTotals === undefined ? {} : { total: currentTotals }
          }),
          events(listener: (event: Record<string, unknown>) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          async prompt(_input: string, opts?: { inputId?: string }) {
            const inputId = opts?.inputId ?? randomUUID();
            queueMicrotask(() => {
              emit({ kind: 'turn_active', inputIds: [inputId] });
              emit({ kind: 'text_delta', text: 'Step 1 ' });
              currentTotals = { input: 120, output: 30, reasoning: 10, cacheRead: 40, cacheWrite: 15 };
              emit({ kind: 'usage', usage: { total: currentTotals } });
              emit({ kind: 'text_delta', text: 'Step 2' });
              currentTotals = { input: 300, output: 80, reasoning: 35, cacheRead: 150, cacheWrite: 25 };
              emit({ kind: 'usage', usage: { total: currentTotals } });
              currentTotals = { input: 500, output: 120, reasoning: 50, cacheRead: 250, cacheWrite: 40 };
              emit({ kind: 'usage', usage: { total: currentTotals } });
              emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
            });
            return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
          },
          async abort() {
            return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
          },
          async dispose() {}
        } as never;
      }
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: adapter
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'multi-step tool call' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5-codex' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'succeeded'
      );

      const eventsPage = await runtime.executions.events(receipt.executionId!, 0, 50);
      const usageEvents = eventsPage.events.filter((e) => e.kind === 'usage');
      expect(usageEvents).toHaveLength(3);

      const summary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 7
      });
      expect(summary.totals).toEqual({
        executions: 1,
        succeeded: 1,
        failed: 0,
        interrupted: 0,
        running: 0,
        successRate: 1,
        inputTokens: 500,
        outputTokens: 120,
        reasoningTokens: 50,
        cacheReadTokens: 250,
        cacheWriteTokens: 40,
        totalTokens: 620,
        cacheHitRate: 0.5
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('returns null rates when denominators are zero, clamps cacheHitRate to [0, 1], and keeps historical lastActiveAt', async () => {
    const db = createDb();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_installations
       (runtime_id, kind, executable_path, version, capabilities_json, registered_at)
       VALUES (?, 'codex', '/opt/codex', '0.120.0', '{}', ?)`
    ).run(runtimeId, '2026-11-01T00:00:00.000Z');

    // Empty runtime -> null rates, zero-filled 30 days, no lastActiveAt
    const empty = store.summarizeRuntimeUsage(runtimeId, 30, '2026-12-04T00:00:00.000Z');
    expect(empty.totals.successRate).toBeNull();
    expect(empty.totals.cacheHitRate).toBeNull();
    expect(empty.lastActiveAt).toBeUndefined();
    expect(empty.daily).toHaveLength(30);

    // Historical execution before window -> still populates lastActiveAt, window remains empty
    seedExecution(db, {
      executionId: randomUUID(),
      runtimeId,
      scopeId: SCOPE_ID,
      state: 'succeeded',
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      createdAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-01T10:05:00.000Z'
    });
    const historicalOnly = store.summarizeRuntimeUsage(runtimeId, 7, '2026-12-04T00:00:00.000Z');
    expect(historicalOnly.totals.executions).toBe(0);
    expect(historicalOnly.lastActiveAt).toBe('2026-10-01T10:05:00.000Z');

    // Abnormal cacheRead > input -> clamped to 1; only running execution -> successRate null
    const execClamp = randomUUID();
    seedExecution(db, {
      executionId: execClamp,
      runtimeId,
      scopeId: SCOPE_ID,
      state: 'waiting',
      claimActive: 1,
      requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:01:00.000Z'
    });
    seedUsageEvent(db, {
      executionId: execClamp,
      sequence: 1,
      occurredAt: '2026-12-03T10:00:30.000Z',
      data: { usage: { tokens: { input: 100, output: 10, cacheRead: 250 } } }
    });
    const clamped = store.summarizeRuntimeUsage(runtimeId, 7, '2026-12-04T00:00:00.000Z');
    expect(clamped.totals.running).toBe(1);
    expect(clamped.totals.successRate).toBeNull();
    expect(clamped.totals.cacheHitRate).toBe(1);

    db.close();
  });

  it('enforces authorization, input bounds, registration checks, and unavailable gateway behavior', async () => {
    const root = trackedDir('workbench-oar-usage-auth-');
    const db = createDb();
    const deniedRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new DenyAllRuntimeAuthorizer()
    });
    const okRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    const unavailable = createRuntimeModule();

    try {
      // Unavailable gateway without DB/authorizer
      await expect(
        unavailable.executions.summarizeUsage({ runtimeId: randomUUID() })
      ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'not_implemented' });

      // Invalid UUID / days / now rejected before store lookup
      await expect(
        okRuntime.executions.summarizeUsage({ runtimeId: 'not-a-uuid' })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
      for (const badDays of [0, -1, 366, 1.5, Number.NaN]) {
        await expect(
          okRuntime.executions.summarizeUsage({ runtimeId: randomUUID(), days: badDays })
        ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
      }
      // R1-04: strictly reject non-ISO, timezone-less, impossible calendar, and out-of-range offset strings
      for (const badNow of [
        'not-a-date',
        'Dec 4, 2026',
        '2026-12-04',
        '2026-12-04T12:00:00',
        '2026-02-30T00:00:00Z',
        '2025-02-29T00:00:00Z',
        '2026-12-04T25:00:00Z',
        '2026-12-04T12:00:00+25:00'
      ]) {
        await expect(
          okRuntime.executions.summarizeUsage({ runtimeId: randomUUID(), now: badNow }),
          `expected invalid_request for now=${badNow}`
        ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
      }

      // Authorization fails closed BEFORE unregistered lookup
      await expect(
        deniedRuntime.executions.summarizeUsage({ runtimeId: randomUUID() })
      ).rejects.toBeInstanceOf(RuntimeModuleError);
      await expect(
        deniedRuntime.executions.summarizeUsage({ runtimeId: randomUUID() })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'runtime_preparation_denied'
      });

      // Unregistered runtimeId -> 404 runtime_not_registered
      await expect(
        okRuntime.executions.summarizeUsage({ runtimeId: randomUUID() })
      ).rejects.toMatchObject({ code: 'runtime_not_found', reasonCode: 'runtime_not_registered' });
    } finally {
      await deniedRuntime.close();
      await okRuntime.close();
      await unavailable.close();
      db.close();
    }
  });

  it('R1-03 & R1-04: preserves pre-window active claims in byScope with zero window totals and normalizes explicit timezone offsets to UTC daily buckets', async () => {
    const root = trackedDir('workbench-oar-usage-r2-');
    const db = createDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });

      const longRunningScope = randomUUID();
      // Execution started 10 days before 2026-12-03 UTC and STILL holds claim_active = 1
      const preWindowActiveExec = randomUUID();
      seedExecution(db, {
        executionId: preWindowActiveExec,
        runtimeId: codex.runtimeId,
        scopeId: longRunningScope,
        state: 'running',
        claimActive: 1,
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-codex' },
        createdAt: '2026-11-20T08:00:00.000Z',
        updatedAt: '2026-12-03T18:00:00.000Z'
      });
      seedUsageEvent(db, {
        executionId: preWindowActiveExec,
        sequence: 1,
        occurredAt: '2026-11-20T08:01:00.000Z',
        data: { usage: { tokens: { input: 9999, output: 8888 } } }
      });

      // Explicit +08:00 timestamp -> 2026-12-04T02:30:00+08:00 === 2026-12-03T18:30:00.000Z (previous UTC day!)
      const summary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 7,
        now: '2026-12-04T02:30:00+08:00'
      });

      expect(summary.windowEnd).toBe('2026-12-03T18:30:00.000Z');
      expect(summary.windowStart).toBe('2026-11-27T00:00:00.000Z');
      expect(summary.daily.map((d) => d.date)).toEqual([
        '2026-11-27',
        '2026-11-28',
        '2026-11-29',
        '2026-11-30',
        '2026-12-01',
        '2026-12-02',
        '2026-12-03'
      ]);
      // Window totals exclude pre-window execution and its tokens
      expect(summary.totals.executions).toBe(0);
      expect(summary.totals.totalTokens).toBe(0);
      // Global and per-scope live activeExecutions preserve the pre-window claim honestly
      expect(summary.activeExecutions).toBe(1);
      expect(summary.lastActiveAt).toBe('2026-12-03T18:00:00.000Z');
      expect(summary.byScope).toEqual([
        {
          scopeId: longRunningScope,
          executions: 0,
          activeExecutions: 1,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          lastUsedAt: '2026-12-03T18:00:00.000Z'
        }
      ]);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-04: compares and orders offset-clock (+08:00 / -05:00) execution timestamps by true UTC instant in SQL and handles low-year ISO calendar validation', async () => {
    const root = trackedDir('workbench-oar-usage-r3-');
    const db = createDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      clock: () => '2026-12-04T03:30:00+08:00',
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });

      const scopeOffset = randomUUID();
      // Execution 1: stored with +08:00 offset -> true UTC 2026-12-03T19:30:00.000Z (lexicographically > '2026-12-03T20:00:00.000Z'!)
      const execPlus8 = randomUUID();
      seedExecution(db, {
        executionId: execPlus8,
        runtimeId: codex.runtimeId,
        scopeId: scopeOffset,
        state: 'succeeded',
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-codex' },
        createdAt: '2026-12-04T03:30:00+08:00',
        updatedAt: '2026-12-04T03:35:00+08:00' // 2026-12-03T19:35:00.000Z
      });
      seedUsageEvent(db, {
        executionId: execPlus8,
        sequence: 1,
        occurredAt: '2026-12-04T03:35:00+08:00',
        data: { usage: { tokens: { input: 300, output: 120 } } }
      });

      // Execution 2: stored with -05:00 offset -> true UTC 2026-12-03T19:50:00.000Z (lexicographically < +08:00 string, but chronologically LATER!)
      const execMinus5 = randomUUID();
      seedExecution(db, {
        executionId: execMinus5,
        runtimeId: codex.runtimeId,
        scopeId: scopeOffset,
        state: 'running',
        claimActive: 1,
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-codex' },
        createdAt: '2026-12-03T14:40:00-05:00', // 2026-12-03T19:40:00.000Z
        updatedAt: '2026-12-03T14:50:00-05:00'  // 2026-12-03T19:50:00.000Z
      });
      seedUsageEvent(db, {
        executionId: execMinus5,
        sequence: 1,
        occurredAt: '2026-12-03T14:50:00-05:00',
        data: { usage: { tokens: { input: 200, output: 80 } } }
      });

      const summary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 7,
        now: '2026-12-03T20:00:00.000Z'
      });

      expect(summary.totals.executions).toBe(2);
      expect(summary.totals.inputTokens).toBe(500);
      expect(summary.totals.outputTokens).toBe(200);
      expect(summary.totals.totalTokens).toBe(700);
      expect(summary.activeExecutions).toBe(1);
      // True UTC max of 19:35Z (+08:00) and 19:50Z (-05:00) is 19:50Z (NOT raw text max '2026-12-04T03:35:00+08:00'!)
      expect(summary.lastActiveAt).toBe('2026-12-03T19:50:00.000Z');
      expect(summary.byScope).toEqual([
        {
          scopeId: scopeOffset,
          executions: 2,
          activeExecutions: 1,
          inputTokens: 500,
          outputTokens: 200,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 700,
          lastUsedAt: '2026-12-03T19:50:00.000Z'
        }
      ]);
      const dec3 = summary.daily.find((d) => d.date === '2026-12-03');
      expect(dec3).toMatchObject({
        date: '2026-12-03',
        executions: 2,
        succeeded: 1,
        inputTokens: 500,
        outputTokens: 200,
        totalTokens: 700
      });

      // Low-year calendar validation: 0099-01-02 (valid) & 0096-02-29 (leap year) pass; 0099-02-29 (non-leap) rejected
      const lowYearSummary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 7,
        now: '0099-01-02T03:04:05Z'
      });
      expect(lowYearSummary.windowEnd).toBe('0099-01-02T03:04:05.000Z');
      expect(lowYearSummary.windowStart).toBe('0098-12-27T00:00:00.000Z');
      expect(lowYearSummary.daily.map((d) => d.date)).toEqual([
        '0098-12-27',
        '0098-12-28',
        '0098-12-29',
        '0098-12-30',
        '0098-12-31',
        '0099-01-01',
        '0099-01-02'
      ]);

      const lowLeapSummary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 1,
        now: '0096-02-29T00:00:00Z'
      });
      expect(lowLeapSummary.windowEnd).toBe('0096-02-29T00:00:00.000Z');

      await expect(
        runtime.executions.summarizeUsage({
          runtimeId: codex.runtimeId,
          days: 7,
          now: '0099-02-29T00:00:00Z'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      // R2-04 (Post-R3): sub-millisecond boundary equality aligns SQLite strftime('%f') rounding with JS windowEnd
      const boundaryScope = randomUUID();
      const boundaryExec = randomUUID();
      const boundaryTs = '2026-12-04T04:00:00.0009+08:00'; // rounds to 2026-12-03T20:00:00.001Z in both SQLite and JS
      seedExecution(db, {
        executionId: boundaryExec,
        runtimeId: codex.runtimeId,
        scopeId: boundaryScope,
        state: 'succeeded',
        requestedModel: { providerId: 'openai', modelId: 'gpt-5-codex' },
        createdAt: boundaryTs,
        updatedAt: boundaryTs
      });
      seedUsageEvent(db, {
        executionId: boundaryExec,
        sequence: 1,
        occurredAt: boundaryTs,
        data: { usage: { tokens: { input: 250, output: 100 } } }
      });

      const boundarySummary = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 1,
        now: boundaryTs
      });
      expect(boundarySummary.windowEnd).toBe('2026-12-03T20:00:00.001Z');
      expect(boundarySummary.totals.executions).toBe(3); // execPlus8 + execMinus5 + boundaryExec (all on 2026-12-03 UTC)
      expect(boundarySummary.totals.totalTokens).toBe(1050);
      expect(boundarySummary.lastActiveAt).toBe('2026-12-03T20:00:00.001Z');
      expect(boundarySummary.daily).toEqual([
        expect.objectContaining({
          date: '2026-12-03',
          executions: 3,
          totalTokens: 1050
        })
      ]);
      const boundaryScopeRow = boundarySummary.byScope.find((s) => s.scopeId === boundaryScope);
      expect(boundaryScopeRow).toMatchObject({
        scopeId: boundaryScope,
        executions: 1,
        totalTokens: 350,
        lastUsedAt: '2026-12-03T20:00:00.001Z'
      });

      // R3-01 (Post-R3): year-zero single-day window succeeds with well-formed 4-digit YYYY-MM-DD key;
      // negative BCE crossings (offset before 0000-01-01T00:00:00Z or days > 1 at 0000-01-01) reject with invalid_request.
      const yearZeroOk = await runtime.executions.summarizeUsage({
        runtimeId: codex.runtimeId,
        days: 1,
        now: '0000-01-01T12:00:00Z'
      });
      expect(yearZeroOk.windowStart).toBe('0000-01-01T00:00:00.000Z');
      expect(yearZeroOk.windowEnd).toBe('0000-01-01T12:00:00.000Z');
      expect(yearZeroOk.daily).toHaveLength(1);
      expect(yearZeroOk.daily[0]?.date).toBe('0000-01-01');

      await expect(
        runtime.executions.summarizeUsage({
          runtimeId: codex.runtimeId,
          days: 1,
          now: '0000-01-01T00:00:00+01:00'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      await expect(
        runtime.executions.summarizeUsage({
          runtimeId: codex.runtimeId,
          days: 2,
          now: '0000-01-01T00:00:00Z'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});
