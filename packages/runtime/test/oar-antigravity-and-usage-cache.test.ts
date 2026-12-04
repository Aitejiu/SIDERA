import { randomUUID } from 'node:crypto';
import fsSync, {
  mkdirSync,
  promises as fsPromises,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  NativeHistoricalUsageCache,
  createRuntimeModule,
  readNativeHistoricalUsage,
  runtimeMigrations,
  type RuntimeDatabase
} from '../src/index.js';
import {
  readOpenCodeHistoricalUsage,
  type SqliteSnapshotReadBytes
} from '../src/oar/native-usage-reader.js';
import { temporaryDirectory } from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-rux3-'): string {
  const dir = temporaryDirectory(prefix);
  directories.push(dir);
  return dir;
}

function createRuntimeDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

const noopSecretReader = {
  async read(_ctx: unknown, credentialId: string) {
    return { credentialId, version: 1, value: 'unused' };
  }
};

function writeTranscript(
  brainDir: string,
  convId: string,
  lines: readonly string[],
  mtime: Date
): string {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  utimesSync(filePath, mtime, mtime);
  return filePath;
}

function createOpenCodeMessageDb(
  dbPath: string,
  rows: readonly {
    readonly id: string;
    readonly sessionId: string;
    readonly createdMs: number;
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly modelId?: string;
  }[],
  walMode = false
): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (walMode) {
      db.exec('PRAGMA journal_mode = WAL');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      'INSERT OR REPLACE INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    );
    for (const row of rows) {
      insert.run(
        row.id,
        row.sessionId,
        row.createdMs,
        row.createdMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: row.modelId ?? 'deepseek-v4.1-flash',
          time: { created: row.createdMs, completed: row.createdMs },
          tokens: {
            input: row.input,
            output: row.output,
            cache: { read: row.cacheRead ?? 0, write: 0 }
          }
        })
      );
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RUX-3 Antigravity native usage reader & incremental fingerprint cache', () => {
  it('parses Antigravity CLI and Desktop brain transcripts, normalizes cache tokens, deduplicates cross-dir & workbench sessions, and rejects symlinks', async () => {
    const homeDir = trackedDir('workbench-rux3-agy-home-');
    const cliBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
    const desktopBrain = path.join(homeDir, '.gemini', 'antigravity', 'brain');

    const nowIso = '2026-12-04T12:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const day1Iso = '2026-12-03T10:00:00.000Z';
    const day1Date = new Date(day1Iso);
    const day20Iso = '2026-11-14T10:00:00.000Z';
    const day20Date = new Date(day20Iso);
    const day60Iso = '2026-10-05T10:00:00.000Z';
    const day60Date = new Date(day60Iso);

    // 1. CLI conversation with Gemini + Claude + thinking + cache_write + duplicate step_index + non-MODEL/non-DONE/GENERIC rows
    writeTranscript(
      cliBrain,
      'conv-cli-1',
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: day1Iso,
          content: 'secret user prompt text'
        }),
        // Earlier snapshot of step_index 1 -> superseded by later line with same step_index
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 100,
          cache_read_tokens: 200,
          output_tokens: 10
        }),
        // Final snapshot of step_index 1: rawInput=2225, cacheRead=506029, output=400, thinking=150
        // Normalized: inputTokens = 2225 + 506029 = 508254, cacheReadTokens = 506029, outputTokens = 400, reasoningTokens = 150
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 2225,
          cache_read_tokens: 506029,
          output_tokens: 400,
          thinking_tokens: 150
        }),
        // GENERIC tool output row (source=MODEL but 0 tokens -> skipped)
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: day1Iso,
          content: 'tool result'
        }),
        // RUNNING row (status !== DONE -> skipped)
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 9999,
          output_tokens: 999
        }),
        // Claude model row with cache_creation_tokens and omitted status (undefined is allowed)
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: day1Iso,
          model: 'claude-sonnet-5-5-high',
          input_tokens: 300,
          cache_read_tokens: 700,
          cache_creation_tokens: 100,
          output_tokens: 250
        }),
        // Missing model row -> providerId: 'antigravity', modelId: 'unknown'
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          input_tokens: 50,
          output_tokens: 25
        })
      ],
      new Date(day1Date.getTime() + 5_000)
    );

    // Add unrelated large sibling directory under conv-cli-1 to prove we never traverse artifacts
    const artifactsDir = path.join(cliBrain, 'conv-cli-1', 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(path.join(artifactsDir, 'notes.md'), 'not traversed');

    // 2. Duplicate conversationId in desktop brain (older copy of step 1 + unique step 9)
    // step 1 must be deduplicated against CLI copy; step 9 must be included once!
    writeTranscript(
      desktopBrain,
      'conv-cli-1',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 2225,
          cache_read_tokens: 506029,
          output_tokens: 400,
          thinking_tokens: 150
        }),
        JSON.stringify({
          step_index: 9,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day20Iso,
          model: 'custom-model-v1',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200
        })
      ],
      day1Date
    );

    // 3. Desktop-only conversation at day 60 (visible in 90d, excluded in 7d and 30d)
    writeTranscript(
      desktopBrain,
      'conv-desktop-60d',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day60Iso,
          model: 'gemini-4-carbon-high',
          input_tokens: 4000,
          cache_read_tokens: 6000,
          output_tokens: 500
        })
      ],
      day60Date
    );

    // 4. Workbench-owned conversation (must be excluded via knownWorkbenchSessionIds)
    writeTranscript(
      cliBrain,
      'conv-workbench-owned',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 80000,
          output_tokens: 10000
        })
      ],
      day1Date
    );

    // 5. Symlinked conversation directory & symlinked transcript.jsonl (must be rejected)
    const outsideTarget = trackedDir('workbench-rux3-agy-outside-');
    const outsideFile = writeTranscript(
      outsideTarget,
      'conv-outside',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 55555,
          output_tokens: 5555
        })
      ],
      day1Date
    );
    symlinkSync(path.join(outsideTarget, 'conv-outside'), path.join(cliBrain, 'conv-symlink-dir'));
    const symlinkFileLogsDir = path.join(cliBrain, 'conv-symlink-file', '.system_generated', 'logs');
    mkdirSync(symlinkFileLogsDir, { recursive: true });
    symlinkSync(outsideFile, path.join(symlinkFileLogsDir, 'transcript.jsonl'));

    // Also test symlinked `.system_generated` directory
    const symlinkSysGenConv = path.join(cliBrain, 'conv-symlink-sysgen');
    mkdirSync(symlinkSysGenConv, { recursive: true });
    symlinkSync(
      path.join(outsideTarget, 'conv-outside', '.system_generated'),
      path.join(symlinkSysGenConv, '.system_generated')
    );

    const res90 = await readNativeHistoricalUsage({
      kind: 'antigravity',
      windowStartMs: nowMs - 89 * 86_400_000,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(['conv-workbench-owned']),
      homeDir,
      env: {}
    });

    expect(res90.supported).toBe(true);
    // Expected records:
    // - conv-cli-1 step 1 (gemini-4-neon-xhigh, google): in=508254, out=400, cacheRead=506029, reasoning=150
    // - conv-cli-1 step 4 (claude-sonnet-5-5-high, anthropic): in=1100, out=250, cacheRead=700, cacheWrite=100
    // - conv-cli-1 step 5 (unknown, antigravity): in=50, out=25
    // - conv-cli-1 step 9 (custom-model-v1, google): in=1000, out=200 (from desktop brain, step 1 deduped!)
    // - conv-desktop-60d step 1 (gemini-4-carbon-high, google): in=10000, out=500, cacheRead=6000
    expect(res90.records).toHaveLength(5);

    const byModelId = new Map(res90.records.map((rec) => [rec.modelId, rec]));
    expect(byModelId.get('gemini-4-neon-xhigh')).toMatchObject({
      sessionId: 'conv-cli-1',
      providerId: 'google',
      inputTokens: 508254,
      outputTokens: 400,
      reasoningTokens: 150,
      cacheReadTokens: 506029,
      cacheWriteTokens: 0
    });
    expect(byModelId.get('claude-sonnet-5-5-high')).toMatchObject({
      sessionId: 'conv-cli-1',
      providerId: 'anthropic',
      inputTokens: 1100,
      outputTokens: 250,
      cacheReadTokens: 700,
      cacheWriteTokens: 100
    });
    expect(byModelId.get('unknown')).toMatchObject({
      sessionId: 'conv-cli-1',
      providerId: 'antigravity',
      inputTokens: 50,
      outputTokens: 25
    });
    expect(byModelId.get('custom-model-v1')).toMatchObject({
      sessionId: 'conv-cli-1',
      providerId: 'google',
      inputTokens: 1000,
      outputTokens: 200
    });
    expect(byModelId.get('gemini-4-carbon-high')).toMatchObject({
      sessionId: 'conv-desktop-60d',
      providerId: 'google',
      inputTokens: 10000,
      outputTokens: 500,
      cacheReadTokens: 6000
    });

    // Direct GEMINI_HOME profile override pointing at `<customRoot>/brain`
    const customProfileRoot = trackedDir('workbench-rux3-agy-profile-');
    writeTranscript(
      path.join(customProfileRoot, 'brain'),
      'conv-direct-profile',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-high',
          input_tokens: 700,
          cache_read_tokens: 300,
          output_tokens: 100
        })
      ],
      day1Date
    );
    const directRes = await readNativeHistoricalUsage({
      kind: 'antigravity',
      windowStartMs: nowMs - 6 * 86_400_000,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir,
      env: { GEMINI_HOME: customProfileRoot }
    });
    expect(directRes.records).toHaveLength(1);
    expect(directRes.records[0]).toMatchObject({
      sessionId: 'conv-direct-profile',
      providerId: 'google',
      modelId: 'gemini-4-neon-high',
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 300
    });
  });

  it('reuses cached file & SQLite fingerprints with zero content re-reads across 30d -> 7d -> 90d window switches and isolates instances on close', async () => {
    const homeDir = trackedDir('workbench-rux3-cache-home-');
    const dataRoot = trackedDir('workbench-rux3-cache-data-');
    const nowIso = '2026-12-04T12:00:00.000Z';
    const day2Iso = '2026-12-02T12:00:00.000Z'; // in 7d, 30d, 90d
    const day20Iso = '2026-11-14T12:00:00.000Z'; // in 30d, 90d
    const day60Iso = '2026-10-05T12:00:00.000Z'; // in 90d only

    // Seed Antigravity transcripts across 7d, 30d, 90d
    const agyBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
    writeTranscript(
      agyBrain,
      'agy-2d',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day2Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 600,
          cache_read_tokens: 400,
          output_tokens: 100
        })
      ],
      new Date(day2Iso)
    );
    writeTranscript(
      agyBrain,
      'agy-20d',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day20Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1500,
          cache_read_tokens: 500,
          output_tokens: 200
        })
      ],
      new Date(day20Iso)
    );
    writeTranscript(
      agyBrain,
      'agy-60d',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day60Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 3000,
          cache_read_tokens: 1000,
          output_tokens: 500
        })
      ],
      new Date(day60Iso)
    );

    // Seed Claude JSONL across 7d, 30d, 90d
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'proj-1');
    mkdirSync(claudeProj, { recursive: true });
    const claudeFile = path.join(claudeProj, 'claude-sess.jsonl');
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess',
          timestamp: day2Iso,
          message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 } }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess',
          timestamp: day20Iso,
          message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 30 } }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess',
          timestamp: day60Iso,
          message: { id: 'm3', model: 'claude-sonnet-4-5', usage: { input_tokens: 400, cache_read_input_tokens: 200, output_tokens: 40 } }
        })
      ].join('\n') + '\n'
    );
    utimesSync(claudeFile, new Date(day2Iso), new Date(day2Iso));

    // Seed OpenCode SQLite + legacy JSON across 7d, 30d, 90d
    const opencodeDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    createOpenCodeMessageDb(
      opencodeDbPath,
      [
        { id: 'oc-1', sessionId: 'oc-sess-1', createdMs: Date.parse(day2Iso), input: 500, output: 100 },
        { id: 'oc-2', sessionId: 'oc-sess-2', createdMs: Date.parse(day20Iso), input: 1000, output: 200 },
        { id: 'oc-3', sessionId: 'oc-sess-3', createdMs: Date.parse(day60Iso), input: 2000, output: 300 }
      ],
      true
    );
    const legacyDir = path.join(homeDir, '.local', 'share', 'opencode', 'storage', 'message', 'legacy-sess');
    mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, 'msg-1.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({
        role: 'assistant',
        sessionID: 'legacy-sess',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        time: { completed: Date.parse(day2Iso) },
        tokens: { input: 80, output: 20 }
      })
    );
    utimesSync(legacyFile, new Date(day2Iso), new Date(day2Iso));

    const db = createRuntimeDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: noopSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      clock: () => nowIso
    });

    const streamSpy = vi.spyOn(fsSync, 'createReadStream');
    const readFileSpy = vi.spyOn(fsPromises, 'readFile');
    const readFileSyncSpy = vi.spyOn(fsSync, 'readFileSync');

    // --- Antigravity: 30d (populates 90d superset) -> 7d (0 reads) -> 90d (0 reads) ---
    const agy30 = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30, now: nowIso });
    expect(agy30.totals.totalTokens).toBe(1100 + 2200);
    expect(agy30.nativeUsage).toEqual({ supported: true, sessions: 2, turns: 2, totalTokens: 3300 });
    expect(streamSpy).toHaveBeenCalledTimes(3); // all 3 files within 90d horizon parsed once

    streamSpy.mockClear();
    const agy7 = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 7, now: nowIso });
    const agy90 = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 90, now: nowIso });
    expect(streamSpy).toHaveBeenCalledTimes(0); // ZERO file content re-reads!
    expect(agy7.totals.totalTokens).toBe(1100);
    expect(agy7.nativeUsage).toEqual({ supported: true, sessions: 1, turns: 1, totalTokens: 1100 });
    expect(agy90.totals.totalTokens).toBe(1100 + 2200 + 4500);
    expect(agy90.nativeUsage).toEqual({ supported: true, sessions: 3, turns: 3, totalTokens: 7800 });

    // --- Claude: 30d -> 7d -> 90d ---
    streamSpy.mockClear();
    const claude30 = await runtime.executions.summarizeKindUsage({ kind: 'claude', days: 30, now: nowIso });
    expect(claude30.totals.totalTokens).toBe(170 + 330);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    streamSpy.mockClear();
    const claude7 = await runtime.executions.summarizeKindUsage({ kind: 'claude', days: 7, now: nowIso });
    const claude90 = await runtime.executions.summarizeKindUsage({ kind: 'claude', days: 90, now: nowIso });
    expect(streamSpy).toHaveBeenCalledTimes(0); // ZERO file content re-reads!
    expect(claude7.totals.totalTokens).toBe(170);
    expect(claude90.totals.totalTokens).toBe(170 + 330 + 640);

    // --- OpenCode SQLite + legacy JSON: 30d -> 7d -> 90d ---
    readFileSpy.mockClear();
    readFileSyncSpy.mockClear();
    const oc30 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
    expect(oc30.totals.totalTokens).toBe(600 + 1200 + 100);
    expect(readFileSyncSpy.mock.calls.length).toBeGreaterThan(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    readFileSpy.mockClear();
    readFileSyncSpy.mockClear();
    const oc7 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 7, now: nowIso });
    const oc90 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 90, now: nowIso });
    expect(readFileSyncSpy).toHaveBeenCalledTimes(0); // ZERO SQLite reads/opens!
    expect(readFileSpy).toHaveBeenCalledTimes(0); // ZERO legacy JSON reads!
    expect(oc7.totals.totalTokens).toBe(600 + 100);
    expect(oc90.totals.totalTokens).toBe(600 + 1200 + 2300 + 100);

    // --- Direct OpenCode readBytes spy with NativeHistoricalUsageCache ---
    const directCache = new NativeHistoricalUsageCache();
    const readBytesSpy = vi.fn<SqliteSnapshotReadBytes>((fp) => fsSync.readFileSync(fp));
    const horizon90Ms = Date.parse('2026-09-06T00:00:00.000Z');
    const direct30 = await readOpenCodeHistoricalUsage(
      {
        kind: 'opencode',
        windowStartMs: Date.parse('2026-11-05T00:00:00.000Z'),
        windowEndMs: Date.parse(nowIso),
        knownWorkbenchSessionIds: new Set(),
        homeDir,
        env: {},
        cache: directCache,
        cacheHorizonStartMs: horizon90Ms
      },
      readBytesSpy
    );
    expect(direct30).toHaveLength(3); // 2 sqlite + 1 legacy
    expect(readBytesSpy.mock.calls.length).toBeGreaterThan(0);
    expect(directCache.getStats().sqliteMisses).toBe(1);

    readBytesSpy.mockClear();
    const direct7 = await readOpenCodeHistoricalUsage(
      {
        kind: 'opencode',
        windowStartMs: Date.parse('2026-11-28T00:00:00.000Z'),
        windowEndMs: Date.parse(nowIso),
        knownWorkbenchSessionIds: new Set(),
        homeDir,
        env: {},
        cache: directCache,
        cacheHorizonStartMs: horizon90Ms
      },
      readBytesSpy
    );
    const direct90 = await readOpenCodeHistoricalUsage(
      {
        kind: 'opencode',
        windowStartMs: horizon90Ms,
        windowEndMs: Date.parse(nowIso),
        knownWorkbenchSessionIds: new Set(),
        homeDir,
        env: {},
        cache: directCache,
        cacheHorizonStartMs: horizon90Ms
      },
      readBytesSpy
    );
    expect(readBytesSpy).toHaveBeenCalledTimes(0);
    expect(direct7).toHaveLength(2);
    expect(direct90).toHaveLength(4);
    expect(directCache.getStats().sqliteHits).toBe(2);

    // Instance isolation: a second RuntimeModule instance does NOT share cache with the first
    const db2 = createRuntimeDb();
    const runtime2 = createRuntimeModule({
      database: db2 as unknown as RuntimeDatabase,
      dataRoot: trackedDir('workbench-rux3-cache-data2-'),
      secretReader: noopSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      clock: () => nowIso
    });
    streamSpy.mockClear();
    const agyFromSecondInstance = await runtime2.executions.summarizeKindUsage({
      kind: 'antigravity',
      days: 7,
      now: nowIso
    });
    expect(agyFromSecondInstance.totals.totalTokens).toBe(1100);
    expect(streamSpy).toHaveBeenCalledTimes(3); // independent instance read from disk

    await runtime.close();
    await runtime2.close();
    db.close();
    db2.close();
  });

  it('invalidates cache immediately on file/DB writes, dynamically deduplicates newly claimed workbench sessions on cache hit, and evicts paths turned into symlinks', async () => {
    const homeDir = trackedDir('workbench-rux3-inval-home-');
    const dataRoot = trackedDir('workbench-rux3-inval-data-');
    const nowIso = '2026-12-04T12:00:00.000Z';
    const day1Iso = '2026-12-03T12:00:00.000Z';
    const day1Date = new Date(day1Iso);

    const agyBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
    const transcriptS1 = writeTranscript(
      agyBrain,
      'session-S1',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 400,
          cache_read_tokens: 600,
          output_tokens: 100
        })
      ],
      day1Date
    );
    const transcriptS2 = writeTranscript(
      agyBrain,
      'session-S2',
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 200,
          cache_read_tokens: 300,
          output_tokens: 50
        })
      ],
      day1Date
    );

    const opencodeDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    createOpenCodeMessageDb(
      opencodeDbPath,
      [{ id: 'oc-1', sessionId: 'oc-live-1', createdMs: Date.parse(day1Iso), input: 500, output: 100 }],
      true
    );

    const db = createRuntimeDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: noopSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      clock: () => nowIso
    });

    // T1: Prime caches for both Antigravity and OpenCode
    const t1Agy = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30, now: nowIso });
    expect(t1Agy.totals.totalTokens).toBe(1100 + 550);
    expect(t1Agy.nativeUsage).toEqual({ supported: true, sessions: 2, turns: 2, totalTokens: 1650 });

    const t1Oc = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
    expect(t1Oc.totals.totalTokens).toBe(600);

    // (a) Append new turn to transcriptS2 & update mtime + insert new row into opencode.db -> immediate invalidation!
    writeFileSync(
      transcriptS2,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 200,
          cache_read_tokens: 300,
          output_tokens: 50
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          status: 'DONE',
          created_at: day1Iso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 500,
          cache_read_tokens: 500,
          output_tokens: 100
        })
      ].join('\n') + '\n'
    );
    const updatedMtime = new Date(day1Date.getTime() + 10_000);
    utimesSync(transcriptS2, updatedMtime, updatedMtime);

    // Keep WAL open / write new row into opencode.db
    createOpenCodeMessageDb(
      opencodeDbPath,
      [
        { id: 'oc-1', sessionId: 'oc-live-1', createdMs: Date.parse(day1Iso), input: 500, output: 100 },
        { id: 'oc-2', sessionId: 'oc-live-2', createdMs: Date.parse(day1Iso), input: 800, output: 200 }
      ],
      true
    );
    utimesSync(opencodeDbPath, updatedMtime, updatedMtime);

    const streamSpy = vi.spyOn(fsSync, 'createReadStream');
    const t2Agy = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30, now: nowIso });
    // Only transcriptS2 was re-read; transcriptS1 hit cache!
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(t2Agy.totals.totalTokens).toBe(1100 + 550 + 1100);

    const t2Oc = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
    expect(t2Oc.totals.totalTokens).toBe(600 + 1000);

    // (b) Dynamic workbench dedup WITHOUT modifying transcriptS1 on disk (100% cache hit!):
    // Register an antigravity installation and bind `native_session_id = 'session-S1'` in workbench DB.
    const agyRuntimeId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_installations
       (runtime_id, kind, executable_path, version, capabilities_json, registered_at)
       VALUES (?, 'antigravity', '/usr/local/bin/agy', '1.5.20', '{}', ?)`
    ).run(agyRuntimeId, nowIso);
    const execId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, state,
        requested_model_json, reported_model_json, last_event_sequence, claim_active,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, 'session-S1', 'succeeded', ?, NULL, 1, 0, ?, ?)`
    ).run(
      execId,
      randomUUID(),
      agyRuntimeId,
      randomUUID(),
      JSON.stringify({ providerId: 'google', modelId: 'gemini-4-neon-xhigh' }),
      day1Iso,
      day1Iso
    );
    db.prepare(
      `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
       VALUES (?, 1, 'usage', ?, ?)`
    ).run(execId, day1Iso, JSON.stringify({ usage: { tokens: { input: 1000, output: 100 } } }));

    streamSpy.mockClear();
    const t3Agy = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30, now: nowIso });
    // Zero disk re-reads (both files hit cache!), yet session-S1 is excluded from nativeUsage so it is NOT double-counted!
    expect(streamSpy).toHaveBeenCalledTimes(0);
    expect(t3Agy.totals.executions).toBe(1);
    expect(t3Agy.nativeUsage).toEqual({
      supported: true,
      sessions: 1,
      turns: 2,
      totalTokens: 1650 // only session-S2!
    });
    expect(t3Agy.totals.totalTokens).toBe(1100 + 1650); // 1100 workbench (S1) + 1650 native (S2), zero double-count!

    // (c) Replace cached transcriptS2 & cached opencode.db with symlinks -> immediate cache eviction!
    const outsideDir = trackedDir('workbench-rux3-symlink-swap-');
    const outsideTranscript = path.join(outsideDir, 'outside-transcript.jsonl');
    writeFileSync(
      outsideTranscript,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        status: 'DONE',
        created_at: day1Iso,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 99999,
        output_tokens: 1
      })}\n`
    );
    unlinkSync(transcriptS2);
    symlinkSync(outsideTranscript, transcriptS2);

    const outsideDb = path.join(outsideDir, 'outside-opencode.db');
    createOpenCodeMessageDb(outsideDb, [
      { id: 'oc-evil', sessionId: 'oc-evil-sess', createdMs: Date.parse(day1Iso), input: 77777, output: 1 }
    ]);
    unlinkSync(opencodeDbPath);
    symlinkSync(outsideDb, opencodeDbPath);

    const t4Agy = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30, now: nowIso });
    // session-S2 was turned into a symlink -> evicted immediately; only workbench execution for S1 remains!
    expect(t4Agy.nativeUsage).toEqual({ supported: true, sessions: 0, turns: 0, totalTokens: 0 });
    expect(t4Agy.totals.totalTokens).toBe(1100);

    const t4Oc = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
    // opencode.db was turned into a symlink -> evicted immediately; zero tokens leaked!
    expect(t4Oc.nativeUsage).toEqual({ supported: true, sessions: 0, turns: 0, totalTokens: 0 });
    expect(t4Oc.totals.totalTokens).toBe(0);

    await runtime.close();
    db.close();
  });

  it('expands cached OpenCode SQLite horizon when a wider window (> 90d) is requested', async () => {
    const homeDir = trackedDir('workbench-rux3-wide-home-');
    const nowIso = '2026-12-04T12:00:00.000Z';
    const day10Iso = '2026-11-24T12:00:00.000Z';
    const day200Iso = '2026-05-18T12:00:00.000Z';

    const opencodeDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    createOpenCodeMessageDb(opencodeDbPath, [
      { id: 'm-10', sessionId: 's-10', createdMs: Date.parse(day10Iso), input: 300, output: 50 },
      { id: 'm-200', sessionId: 's-200', createdMs: Date.parse(day200Iso), input: 900, output: 100 }
    ]);

    const db = createRuntimeDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: trackedDir('workbench-rux3-wide-data-'),
      secretReader: noopSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      clock: () => nowIso
    });

    // First query: 30d (caches 90d horizon -> only m-10)
    const r30 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
    expect(r30.totals.totalTokens).toBe(350);

    // Wider query: 365d -> expands horizon, reads m-200 too
    const r365 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 365, now: nowIso });
    expect(r365.totals.totalTokens).toBe(1350);

    // Subsequent 90d and 365d queries hit the expanded 365d cache with 0 SQLite reads
    const readFileSyncSpy = vi.spyOn(fsSync, 'readFileSync');
    const r90 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 90, now: nowIso });
    const r365Again = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 365, now: nowIso });
    expect(readFileSyncSpy).toHaveBeenCalledTimes(0);
    expect(r90.totals.totalTokens).toBe(350);
    expect(r365Again.totals.totalTokens).toBe(1350);

    await runtime.close();
    db.close();
  });

  it('reuses cached codex & pi JSONL fingerprints (0 re-reads) and invalidates OpenCode SQLite cache on WAL-only writes or WAL symlink swaps', async () => {
    const homeDir = trackedDir('workbench-rux3-codex-pi-wal-home-');
    const nowIso = '2026-12-04T12:00:00.000Z';
    const day2Iso = '2026-12-02T12:00:00.000Z';
    const day45Iso = '2026-10-20T12:00:00.000Z';

    // Seed Codex JSONL
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12');
    mkdirSync(codexDir, { recursive: true });
    const codexFile = path.join(codexDir, 'codex-1.jsonl');
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sess-1', model: 'gpt-6.2-sol' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: day45Iso,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: day2Iso,
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1600, cached_input_tokens: 700, output_tokens: 250, reasoning_output_tokens: 50 }
            }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(codexFile, new Date(day2Iso), new Date(day2Iso));

    // Seed Pi JSONL
    const piDir = path.join(homeDir, '.pi', 'agent', 'sessions', '--proj--');
    mkdirSync(piDir, { recursive: true });
    const piFile = path.join(piDir, 'pi-1.jsonl');
    writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-sess-1', timestamp: day45Iso }),
        JSON.stringify({
          type: 'message',
          timestamp: day45Iso,
          message: { role: 'assistant', provider: 'openai', model: 'gpt-5', usage: { input: 300, cacheRead: 100, cacheWrite: 0, output: 50 } }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: day2Iso,
          message: { role: 'assistant', provider: 'openai', model: 'gpt-5', usage: { input: 200, cacheRead: 50, cacheWrite: 0, output: 30 } }
        })
      ].join('\n') + '\n'
    );
    utimesSync(piFile, new Date(day2Iso), new Date(day2Iso));

    // Open a live WAL-mode OpenCode DB and keep writer handle open so new commits land in `-wal`
    const opencodeDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    mkdirSync(path.dirname(opencodeDbPath), { recursive: true });
    const writer = new DatabaseSync(opencodeDbPath);
    const db = createRuntimeDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: trackedDir('workbench-rux3-codex-pi-wal-data-'),
      secretReader: noopSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      clock: () => nowIso
    });

    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec(`
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      const insert = writer.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
      );
      insert.run(
        'wal-m1',
        'wal-s1',
        Date.parse(day2Iso),
        Date.parse(day2Iso),
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          time: { completed: Date.parse(day2Iso) },
          tokens: { input: 400, output: 100 }
        })
      );

      // Codex & Pi: 30d populates 90d cache; 7d and 90d do 0 file reads
      const streamSpy = vi.spyOn(fsSync, 'createReadStream');
      const codex30 = await runtime.executions.summarizeKindUsage({ kind: 'codex', days: 30, now: nowIso });
      const pi30 = await runtime.executions.summarizeKindUsage({ kind: 'pi', days: 30, now: nowIso });
      expect(codex30.totals.totalTokens).toBe(600 + 150);
      expect(pi30.totals.totalTokens).toBe(250 + 30);
      expect(streamSpy).toHaveBeenCalledTimes(2);

      streamSpy.mockClear();
      const codex7 = await runtime.executions.summarizeKindUsage({ kind: 'codex', days: 7, now: nowIso });
      const codex90 = await runtime.executions.summarizeKindUsage({ kind: 'codex', days: 90, now: nowIso });
      const pi7 = await runtime.executions.summarizeKindUsage({ kind: 'pi', days: 7, now: nowIso });
      const pi90 = await runtime.executions.summarizeKindUsage({ kind: 'pi', days: 90, now: nowIso });
      expect(streamSpy).toHaveBeenCalledTimes(0);
      expect(codex7.totals.totalTokens).toBe(750);
      expect(codex90.totals.totalTokens).toBe(1100 + 750);
      expect(pi7.totals.totalTokens).toBe(280);
      expect(pi90.totals.totalTokens).toBe(450 + 280);

      // OpenCode WAL-only update invalidates cache immediately
      const wal1 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
      expect(wal1.totals.totalTokens).toBe(500);

      const readFileSyncSpy = vi.spyOn(fsSync, 'readFileSync');
      const wal1Cached = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 7, now: nowIso });
      expect(wal1Cached.totals.totalTokens).toBe(500);
      expect(readFileSyncSpy).toHaveBeenCalledTimes(0);

      // Commit second row into `-wal` without touching main db checkpoint
      insert.run(
        'wal-m2',
        'wal-s2',
        Date.parse(day2Iso),
        Date.parse(day2Iso),
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          time: { completed: Date.parse(day2Iso) },
          tokens: { input: 900, output: 100 }
        })
      );
      const wal2 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
      expect(wal2.totals.totalTokens).toBe(1500);

      // Close writer and swap `-wal` to a symlink -> cache must be evicted & rejected!
      writer.close();
      const walPath = `${opencodeDbPath}-wal`;
      const outsideWal = path.join(trackedDir('workbench-rux3-outside-wal-'), 'fake-wal');
      writeFileSync(outsideWal, 'fake-wal');
      if (fsSync.existsSync(walPath)) unlinkSync(walPath);
      symlinkSync(outsideWal, walPath);

      const walSymlinkRes = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30, now: nowIso });
      expect(walSymlinkRes.totals.totalTokens).toBe(0);
    } finally {
      try {
        writer.close();
      } catch {
        // already closed
      }
      await runtime.close();
      db.close();
    }
  });
});
