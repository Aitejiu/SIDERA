import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DenyAllRuntimeAuthorizer,
  LocalOwnerRuntimeAuthorizer,
  RUNTIME_SCHEMA_VERSION,
  RuntimeModuleError,
  createRuntimeModule,
  readNativeHistoricalUsage,
  resolvePreferredRuntimeInstallation,
  runtimeMigrations,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeInstallation
} from '../src/index.js';
import {
  readOpenCodeHistoricalUsage,
  type SqliteSnapshotReadBytes
} from '../src/oar/native-usage-reader.js';
import {
  createScriptedOarAdapter,
  temporaryDirectory
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-rux1-'): string {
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

function seedWorkbenchExecution(
  db: Database.Database,
  input: {
    readonly executionId?: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly nativeSessionId?: string;
    readonly state: 'running' | 'succeeded' | 'failed' | 'interrupted';
    readonly claimActive?: 0 | 1;
    readonly requestedModel: { providerId: string; modelId: string; variant?: string };
    readonly createdAt: string;
    readonly updatedAt?: string;
    readonly tokens?: {
      readonly input: number;
      readonly output: number;
      readonly reasoning?: number;
      readonly cacheRead?: number;
      readonly cacheWrite?: number;
    };
  }
): string {
  const executionId = input.executionId ?? randomUUID();
  const updatedAt = input.updatedAt ?? input.createdAt;
  db.prepare(
    `INSERT INTO runtime_executions
     (execution_id, operation_id, runtime_id, scope_id, native_session_id, state,
      requested_model_json, reported_model_json, last_event_sequence, claim_active,
      created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    executionId,
    randomUUID(),
    input.runtimeId,
    input.scopeId,
    input.nativeSessionId ?? null,
    input.state,
    JSON.stringify(input.requestedModel),
    input.tokens ? 1 : 0,
    input.claimActive ?? 0,
    input.createdAt,
    updatedAt
  );
  if (input.tokens !== undefined) {
    db.prepare(
      `INSERT INTO runtime_execution_events
       (execution_id, sequence, kind, occurred_at, data_json)
       VALUES (?, 1, 'usage', ?, ?)`
    ).run(
      executionId,
      updatedAt,
      JSON.stringify({ usage: { tokens: input.tokens } })
    );
  }
  return executionId;
}

function seedWorkbenchSession(
  db: Database.Database,
  input: {
    readonly nativeSessionId: string;
    readonly runtimeId: string;
    readonly scopeId: string;
    readonly createdAt: string;
  }
): void {
  db.prepare(
    `INSERT INTO runtime_sessions
     (native_session_id, runtime_id, scope_id, snapshot_hash, preparation_id, directory,
      model_json, agent_id, title, state, created_at, updated_at)
     VALUES (?, ?, ?, 'hash', ?, '/tmp/ws', ?, 'agent-1', 'Session', 'ready', ?, ?)`
  ).run(
    input.nativeSessionId,
    input.runtimeId,
    input.scopeId,
    randomUUID(),
    JSON.stringify({ providerId: 'opencode', modelId: 'gpt-5' }),
    input.createdAt,
    input.createdAt
  );
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RUX-1 syncDiscovered, preferences, and native historical usage', () => {
  it('syncDiscovered bounds concurrency, isolates broken candidates into warnings, coalesces concurrent calls, enforces auth, and drains safely on close', async () => {
    expect(RUNTIME_SCHEMA_VERSION).toBe(14);
    const root = trackedDir('workbench-rux1-sync-');
    const db = createRuntimeDb();

    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let discoverCalls = 0;
    const probedPaths: string[] = [];

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        discoverCalls += 1;
        return {
          observedAt: '2026-12-04T12:00:00.000Z',
          status: 'complete',
          candidates: [
            {
              kind: 'opencode',
              executablePath: '/opt/homebrew/bin/opencode',
              observedPath: '/opt/homebrew/bin/opencode',
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'opencode_adapter' }
            },
            {
              kind: 'codex',
              executablePath: '/opt/homebrew/bin/codex',
              observedPath: '/opt/homebrew/bin/codex',
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            },
            {
              kind: 'claude',
              executablePath: '/opt/broken/claude',
              observedPath: '/opt/broken/claude',
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'claude_adapter' }
            },
            {
              kind: 'pi',
              executablePath: '/opt/homebrew/bin/pi',
              observedPath: '/opt/homebrew/bin/pi',
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'pi_adapter' }
            },
            {
              kind: 'dsh',
              executablePath: '/opt/unimplemented/dsh',
              observedPath: '/opt/unimplemented/dsh',
              source: 'path',
              version: null,
              adapter: { status: 'not_implemented', reasonCode: 'adapter_not_implemented' }
            }
          ]
        };
      }
    };

    const probeVersion = async (executablePath: string, kind?: string): Promise<string> => {
      activeProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
      probedPaths.push(executablePath);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (executablePath === '/opt/broken/claude') {
          throw new Error('probe timed out');
        }
        if (kind === 'opencode') return 'v2.3.2';
        if (kind === 'codex') return 'v0.170.0';
        return 'v1.6.0';
      } finally {
        activeProbes -= 1;
      }
    };

    // Unauthorized host fails closed BEFORE discovery or probing
    const deniedRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'denied'),
      discovery,
      probeVersion,
      authorizer: new DenyAllRuntimeAuthorizer()
    });
    await expect(deniedRuntime.installations.syncDiscovered()).rejects.toMatchObject({
      code: 'runtime_unavailable',
      reasonCode: 'runtime_preparation_denied'
    });
    expect(discoverCalls).toBe(0);
    expect(probedPaths).toEqual([]);
    await deniedRuntime.close();

    // Authorized host coalesces concurrent calls and respects concurrency limit
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'ok'),
      discovery,
      probeVersion,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      clock: () => '2026-12-04T12:00:00.000Z'
    });

    const [first, second] = await Promise.all([
      runtime.installations.syncDiscovered({ concurrency: 2 }),
      runtime.installations.syncDiscovered({ concurrency: 2 })
    ]);

    expect(discoverCalls).toBe(1);
    expect(maxConcurrentProbes).toBeLessThanOrEqual(2);
    expect(first).toEqual(second);
    expect(first.discoveryStatus).toBe('complete');
    expect(first.syncedAt).toBe('2026-12-04T12:00:00.000Z');
    expect(first.installations.map((item) => item.kind).sort()).toEqual([
      'codex',
      'opencode',
      'pi'
    ]);
    expect(first.warnings).toEqual([
      expect.objectContaining({
        kind: 'claude',
        executablePath: '/opt/broken/claude',
        reasonCode: 'installation_probe_failed'
      })
    ]);

    await runtime.close();

    // Drain test: closing while a sync probe is in flight must not write to a closed DB
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });

    const closingDb = createRuntimeDb();
    const closingRuntime = createRuntimeModule({
      database: closingDb as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'closing'),
      discovery: {
        async discover() {
          return {
            observedAt: '2026-12-04T12:00:00.000Z',
            status: 'complete',
            candidates: [
              {
                kind: 'codex',
                executablePath: '/opt/slow/codex',
                observedPath: '/opt/slow/codex',
                source: 'path',
                version: null,
                adapter: { status: 'available', reasonCode: 'codex_adapter' }
              }
            ]
          };
        }
      },
      probeVersion: async () => {
        probeStarted();
        await probeGate;
        return 'v0.170.0';
      },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });

    const inFlightSync = closingRuntime.installations.syncDiscovered().catch((err) => err);
    await probeStartedPromise;
    const closePromise = closingRuntime.close();
    releaseProbe();
    await closePromise;
    closingDb.close();
    await inFlightSync;
    db.close();
  });

  it('orders preferred runtime installations deterministically and persists valid preferences', async () => {
    const mkInstall = (
      overrides: Partial<RuntimeInstallation> & Pick<RuntimeInstallation, 'runtimeId' | 'kind' | 'executablePath' | 'version'>
    ): RuntimeInstallation => ({
      capabilities: {
        execution: { status: 'supported', reasonCode: 'oar-execution', constraints: {} }
      },
      registeredAt: '2026-12-01T00:00:00.000Z',
      ...overrides
    });

    const unsupportedHigh = mkInstall({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/opt/homebrew/bin/codex',
      version: 'v9.0.0',
      capabilities: {
        execution: { status: 'unsupported', reasonCode: 'codex_version_unsupported', constraints: {} }
      }
    });
    const desktopSameVer = mkInstall({
      runtimeId: '22222222-2222-4222-8222-222222222222',
      kind: 'codex',
      executablePath: '/Applications/Codex.app/Contents/Resources/codex',
      version: 'v0.104.0'
    });
    const nvmSameVer = mkInstall({
      runtimeId: '33333333-3333-4333-8333-333333333333',
      kind: 'codex',
      executablePath: '/Users/dev/.nvm/versions/node/v24.0.0/bin/codex',
      version: 'v0.104.0'
    });
    const homebrewSameVer = mkInstall({
      runtimeId: '44444444-4444-4444-8444-444444444444',
      kind: 'codex',
      executablePath: '/opt/homebrew/bin/codex',
      version: 'v0.104.0'
    });
    const prereleaseSameVer = mkInstall({
      runtimeId: '55555555-5555-4555-8555-555555555555',
      kind: 'codex',
      executablePath: '/usr/local/bin/codex',
      version: 'v0.104.0-rc.1'
    });
    const olderVer = mkInstall({
      runtimeId: '66666666-6666-4666-8666-666666666666',
      kind: 'codex',
      executablePath: '/opt/homebrew/bin/codex-old',
      version: 'v0.98.0'
    });

    const all = [
      unsupportedHigh,
      olderVer,
      prereleaseSameVer,
      desktopSameVer,
      nvmSameVer,
      homebrewSameVer
    ];

    // Auto preference: supported > numeric semver 0.104.0 > stable over rc > Homebrew > nvm > desktop
    expect(resolvePreferredRuntimeInstallation('codex', all)?.runtimeId).toBe(
      homebrewSameVer.runtimeId
    );
    expect(
      resolvePreferredRuntimeInstallation('codex', [desktopSameVer, nvmSameVer])?.runtimeId
    ).toBe(nvmSameVer.runtimeId);
    // Pinned runtimeId overrides automatic ordering
    expect(
      resolvePreferredRuntimeInstallation('codex', all, desktopSameVer.runtimeId)?.runtimeId
    ).toBe(desktopSameVer.runtimeId);
    // Stale pinned runtimeId falls back to automatic ordering
    expect(
      resolvePreferredRuntimeInstallation('codex', all, '99999999-9999-4999-8999-999999999999')
        ?.runtimeId
    ).toBe(homebrewSameVer.runtimeId);

    // Persistence & validation
    const root = trackedDir('workbench-rux1-pref-');
    const db = createRuntimeDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      probeVersion: async (p) => (p.includes('codex') ? 'v0.170.0' : 'v2.3.2'),
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const codexA = await runtime.installations.register({
        executablePath: '/opt/homebrew/bin/codex',
        kind: 'codex'
      });
      const codexB = await runtime.installations.register({
        executablePath: '/Applications/Codex.app/Contents/Resources/codex',
        kind: 'codex'
      });
      const opencode = await runtime.installations.register({
        executablePath: '/opt/homebrew/bin/opencode',
        kind: 'opencode'
      });

      expect(await runtime.installations.getPreferences()).toEqual({});

      await runtime.installations.setPreferred('codex', codexB.runtimeId);
      expect(await runtime.installations.getPreferences()).toEqual({
        codex: codexB.runtimeId
      });

      // Kind mismatch -> invalid_request
      await expect(
        runtime.installations.setPreferred('codex', opencode.runtimeId)
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'invalid_request'
      });

      // Missing runtimeId -> runtime_not_found
      await expect(
        runtime.installations.setPreferred('codex', randomUUID())
      ).rejects.toMatchObject({
        code: 'runtime_not_found'
      });

      // Invalid UUID / empty kind -> invalid_request
      await expect(
        runtime.installations.setPreferred('', codexA.runtimeId)
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
      await expect(
        runtime.installations.setPreferred('codex', 'not-a-uuid')
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      // Stale preference pointing to a deleted installation is filtered out of getPreferences()
      db.prepare('DELETE FROM runtime_installations WHERE runtime_id = ?').run(codexB.runtimeId);
      expect(await runtime.installations.getPreferences()).toEqual({});
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('parses OpenCode v1/v2 SQLite + legacy JSON, Claude streaming JSONL, Codex delta/cumulative JSONL, and Pi JSONL while deduplicating workbench sessions and avoiding 2x brand counting', async () => {
    const root = trackedDir('workbench-rux1-native-usage-');
    const homeDir = path.join(root, 'home');
    const now = '2026-12-04T12:00:00.000Z';
    const inWindowMs = Date.parse('2026-12-03T10:00:00.000Z');
    const inWindowMs2 = Date.parse('2026-12-04T09:00:00.000Z');
    const outOfWindowMs = Date.parse('2026-11-10T10:00:00.000Z');

    // --- 1. OpenCode SQLite (v1 message + part dedup, v2 session_message dedup, session summary fallback, legacy JSON) ---
    const opencodeDir = path.join(homeDir, '.local', 'share', 'opencode');
    mkdirSync(path.join(opencodeDir, 'storage', 'message', 'ses_legacy_only'), { recursive: true });
    mkdirSync(path.join(opencodeDir, 'storage', 'message', 'ses_oc_msg'), { recursive: true });
    const ocDbPath = path.join(opencodeDir, 'opencode.db');
    const ocDb = new DatabaseSync(ocDbPath);
    ocDb.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, secret TEXT);
      INSERT INTO account VALUES ('acc1', 'must-never-be-read');
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        time_updated INTEGER,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER,
        tokens_reasoning INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    // 1a. Workbench-owned session in opencode.db -> MUST BE SKIPPED during native scan!
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_wb_1',
        'ses_workbench_owned',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 99999, input: 90000, output: 9999, cache: { read: 0, write: 0 } }
        })
      );

    // 1b. Terminal-only session with BOTH message.tokens AND part step-finish for msg_oc_1:
    // ONLY message.tokens (input: 100 + cache 300 + write 50 = 450, output: 150, total: 600) must count!
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_oc_1',
        'ses_oc_msg',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 600, input: 100, output: 150, reasoning: 30, cache: { read: 300, write: 50 } }
        })
      );
    ocDb
      .prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'prt_dup_1',
        'msg_oc_1',
        'ses_oc_msg',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          type: 'step-finish',
          tokens: { total: 600, input: 100, output: 150, cache: { read: 300, write: 50 } }
        })
      );
    // Second message in same session WITHOUT message-level tokens -> MUST count its step-finish part (200 in, 50 out)!
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_oc_2',
        'ses_oc_msg',
        inWindowMs2,
        inWindowMs2,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash'
        })
      );
    ocDb
      .prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'prt_only_2',
        'msg_oc_2',
        'ses_oc_msg',
        inWindowMs2,
        inWindowMs2,
        JSON.stringify({
          type: 'step-finish',
          tokens: { input: 200, output: 50, cache: { read: 80, write: 0 } }
        })
      );

    // 1c. Dual-table coexistence: session_message has duplicate of ses_oc_msg (SKIP) + new v2 session ses_v2_only (COUNT: 300 in, 100 out)
    ocDb
      .prepare('INSERT INTO session_message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'v2_dup',
        'ses_oc_msg',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 600, input: 100, output: 150, cache: { read: 300, write: 50 } }
        })
      );
    ocDb
      .prepare('INSERT INTO session_message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'v2_unique',
        'ses_v2_only',
        inWindowMs2,
        inWindowMs2,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'glm-5',
          tokens: { total: 400, input: 300, output: 100, cache: { read: 100, write: 0 } }
        })
      );

    // 1d. Session table fallback for ses_summary_only (100 in, 40 out) + out-of-window message (SKIP)
    ocDb
      .prepare(
        'INSERT INTO session (id, time_updated, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, tokens_reasoning) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('ses_summary_only', inWindowMs, 100, 40, 20, 0, 0);
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_old',
        'ses_old',
        outOfWindowMs,
        outOfWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 7777, input: 7000, output: 777 }
        })
      );
    ocDb.close();

    // 1e. Legacy JSON: ses_oc_msg (already in SQLite -> SKIP) + ses_legacy_only (COUNT: input 20 + cacheRead 80 = 100, output 25)
    writeFileSync(
      path.join(opencodeDir, 'storage', 'message', 'ses_oc_msg', 'msg_dup.json'),
      JSON.stringify({
        sessionID: 'ses_oc_msg',
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4.1-flash',
        time: { completed: inWindowMs },
        tokens: { input: 5000, output: 5000 }
      })
    );
    const legacyFile = path.join(opencodeDir, 'storage', 'message', 'ses_legacy_only', 'msg_leg.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({
        sessionID: 'ses_legacy_only',
        role: 'assistant',
        providerID: 'opencode',
        modelID: 'legacy-model',
        time: { completed: inWindowMs2 },
        tokens: { input: 20, output: 25, cache: { read: 80, write: 0 } }
      })
    );
    utimesSync(legacyFile, new Date(inWindowMs2), new Date(inWindowMs2));

    // --- 2. Claude Code JSONL (streaming duplicate lines + symlink skip) ---
    const claudeProjDir = path.join(homeDir, '.claude', 'projects', '-Users-dev-repo');
    mkdirSync(claudeProjDir, { recursive: true });
    const claudeSessionFile = path.join(claudeProjDir, 'claude-sess-1.jsonl');
    writeFileSync(
      claudeSessionFile,
      [
        // Streaming partial 1 for msg_c1 (must be overwritten by final line!)
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess-1',
          timestamp: '2026-12-03T11:00:00.000Z',
          message: {
            id: 'msg_c1',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 10 }
          }
        }),
        // Streaming final line for msg_c1 -> input = 50 + 200 + 50 = 300, output = 80
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess-1',
          timestamp: '2026-12-03T11:00:05.000Z',
          message: {
            id: 'msg_c1',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, output_tokens: 80 }
          }
        }),
        // Out of window line -> skipped
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess-1',
          timestamp: '2026-10-01T11:00:00.000Z',
          message: {
            id: 'msg_c_old',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 9000, output_tokens: 1000 }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(claudeSessionFile, new Date(inWindowMs2), new Date(inWindowMs2));
    // Symlink must be skipped
    symlinkSync(claudeSessionFile, path.join(claudeProjDir, 'claude-symlink.jsonl'));

    // --- 3. Codex JSONL (last_token_usage incremental + total_token_usage-only delta + duplicate suppression) ---
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '04');
    mkdirSync(codexDir, { recursive: true });
    // Session 1: has last_token_usage + duplicate total_token_usage line
    const codexFile1 = path.join(codexDir, 'rollout-1.jsonl');
    writeFileSync(
      codexFile1,
      [
        JSON.stringify({ timestamp: '2026-12-04T08:00:00.000Z', type: 'session_meta', payload: { id: 'codex-thread-1' } }),
        JSON.stringify({ timestamp: '2026-12-04T08:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5-codex' } }),
        JSON.stringify({
          timestamp: '2026-12-04T08:01:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Duplicate repeat of exact same cumulative total -> must NOT double count!
        JSON.stringify({
          timestamp: '2026-12-04T08:01:01.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Turn 2: total=800/150, last=300/50
        JSON.stringify({
          timestamp: '2026-12-04T08:02:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 800, cached_input_tokens: 300, output_tokens: 150, reasoning_output_tokens: 35 },
              last_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 15 }
            }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(codexFile1, new Date(inWindowMs2), new Date(inWindowMs2));

    // Session 2: ONLY total_token_usage (no last_token_usage), with pre-window baseline!
    const codexFile2 = path.join(codexDir, 'rollout-2.jsonl');
    writeFileSync(
      codexFile2,
      [
        JSON.stringify({ timestamp: '2026-11-01T08:00:00.000Z', type: 'session_meta', payload: { id: 'codex-thread-2' } }),
        JSON.stringify({ timestamp: '2026-11-01T08:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5-mini' } }),
        // Pre-window total: 1000 in / 200 out (establishes baseline only!)
        JSON.stringify({
          timestamp: '2026-11-01T08:01:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 10 }
            }
          }
        }),
        // In-window turn: cumulative 1400 in / 260 out -> delta MUST be 400 in / 60 out (cache delta 100, reasoning delta 5)
        JSON.stringify({
          timestamp: '2026-12-04T09:30:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1400, cached_input_tokens: 500, output_tokens: 260, reasoning_output_tokens: 15 }
            }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(codexFile2, new Date(inWindowMs2), new Date(inWindowMs2));

    // --- 4. Pi JSONL ---
    const piDir = path.join(homeDir, '.pi', 'agent', 'sessions', '--Users-dev-repo--');
    mkdirSync(piDir, { recursive: true });
    const piFile = path.join(piDir, 'pi-sess-1.jsonl');
    writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-sess-1', timestamp: '2026-12-04T07:00:00.000Z' }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-04T07:05:00.000Z',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            usage: { input: 100, output: 60, cacheRead: 150, cacheWrite: 50, reasoning: 10 }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(piFile, new Date(inWindowMs2), new Date(inWindowMs2));

    // --- Setup Runtime module with TWO OpenCode installations + Claude + Codex + Pi + DSH ---
    const db = createRuntimeDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-data'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      nativeHistoricalUsage: {
        enabled: true,
        homeDir,
        env: {}
      }
    });

    try {
      const ocA = await runtime.installations.register({
        executablePath: '/opt/homebrew/bin/opencode',
        kind: 'opencode'
      });
      const ocB = await runtime.installations.register({
        executablePath: '/Users/dev/.opencode/bin/opencode',
        kind: 'opencode'
      });
      await runtime.installations.register({ executablePath: '/opt/homebrew/bin/claude', kind: 'claude' });
      await runtime.installations.register({ executablePath: '/opt/homebrew/bin/codex', kind: 'codex' });
      await runtime.installations.register({ executablePath: '/opt/homebrew/bin/pi', kind: 'pi' });
      await runtime.installations.register({ executablePath: '/opt/homebrew/bin/dsh', kind: 'dsh' });

      const scope1 = randomUUID();
      const scope2 = randomUUID();

      // Seed workbench session ses_workbench_owned on ocA (100 in, 50 out) AND another exec on ocB (200 in, 100 out)
      seedWorkbenchSession(db, {
        nativeSessionId: 'ses_workbench_owned',
        runtimeId: ocA.runtimeId,
        scopeId: scope1,
        createdAt: '2026-12-03T10:00:00.000Z'
      });
      seedWorkbenchExecution(db, {
        runtimeId: ocA.runtimeId,
        scopeId: scope1,
        nativeSessionId: 'ses_workbench_owned',
        state: 'succeeded',
        requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        createdAt: '2026-12-03T10:00:00.000Z',
        tokens: { input: 100, output: 50, cacheRead: 20 }
      });
      seedWorkbenchExecution(db, {
        runtimeId: ocB.runtimeId,
        scopeId: scope2,
        nativeSessionId: 'ses_wb_only_b',
        state: 'succeeded',
        requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        createdAt: '2026-12-04T08:00:00.000Z',
        tokens: { input: 200, output: 100, cacheRead: 50 }
      });

      // Brand-level OpenCode summary: combines ocA (150) + ocB (300) = 450 workbench tokens
      // PLUS native opencode.db counted EXACTLY ONCE:
      //   ses_oc_msg msg_oc_1: 450 in + 150 out = 600
      //   ses_oc_msg msg_oc_2 (part): 200 in + 50 out = 250
      //   ses_v2_only: 300 in + 100 out = 400
      //   ses_summary_only: 100 in + 40 out = 140
      //   ses_legacy_only: 100 in + 25 out = 125
      //   (ses_workbench_owned SKIPPED!)
      // Native subtotal: 4 sessions, 5 turns, input=1150, output=365, total=1515
      // Grand total: input=1450, output=515, total=1965
      const ocSummary = await runtime.executions.summarizeKindUsage({
        kind: 'opencode',
        days: 7,
        now
      });
      expect(ocSummary.nativeUsage).toEqual({
        supported: true,
        sessions: 4,
        turns: 5,
        totalTokens: 1515
      });
      // RUX1-07: Only the 2 real workbench executions count in totals.executions / succeeded!
      expect(ocSummary.totals.executions).toBe(2);
      expect(ocSummary.totals.succeeded).toBe(2);
      expect(ocSummary.totals.successRate).toBe(1);
      expect(ocSummary.totals.inputTokens).toBe(1450);
      expect(ocSummary.totals.outputTokens).toBe(515);
      expect(ocSummary.totals.totalTokens).toBe(1965);
      expect(ocSummary.totals.cacheReadTokens).toBeLessThanOrEqual(ocSummary.totals.inputTokens);
      expect(ocSummary.byScope).toHaveLength(2);

      // RUX1-03: Single-installation summarizeUsage stays strictly scoped to ocA's workbench executions only
      const singleOcUsage = await runtime.executions.summarizeUsage({
        runtimeId: ocA.runtimeId,
        days: 7,
        now
      });
      expect(singleOcUsage.nativeUsage).toBeUndefined();
      expect(singleOcUsage.totals.executions).toBe(1);
      expect(singleOcUsage.totals.totalTokens).toBe(150);

      // Claude summary: 1 session, 1 turn (deduped from 2 streaming lines), 300 in + 80 out = 380
      // RUX1-07: Native-only brand has totals.executions === 0 and successRate === null
      const claudeSummary = await runtime.executions.summarizeKindUsage({
        kind: 'claude',
        days: 7,
        now
      });
      expect(claudeSummary.nativeUsage).toEqual({
        supported: true,
        sessions: 1,
        turns: 1,
        totalTokens: 380
      });
      expect(claudeSummary.totals.executions).toBe(0);
      expect(claudeSummary.totals.succeeded).toBe(0);
      expect(claudeSummary.totals.successRate).toBeNull();
      expect(claudeSummary.totals.inputTokens).toBe(300);
      expect(claudeSummary.totals.outputTokens).toBe(80);
      expect(claudeSummary.totals.cacheReadTokens).toBe(200);
      expect(claudeSummary.totals.cacheWriteTokens).toBe(50);
      expect(claudeSummary.totals.totalTokens).toBe(380);
      expect(claudeSummary.byModel[0]?.executions).toBe(0);

      // Codex summary: 2 sessions, 3 turns
      //   thread-1: (500+100) + (300+50) = 950 (duplicate skipped!)
      //   thread-2: delta (400+60) = 460 (pre-window 1200 subtracted!)
      //   Total: input=1200, output=210, total=1410, cacheRead=400, reasoning=40
      const codexSummary = await runtime.executions.summarizeKindUsage({
        kind: 'codex',
        days: 7,
        now
      });
      expect(codexSummary.nativeUsage).toEqual({
        supported: true,
        sessions: 2,
        turns: 3,
        totalTokens: 1410
      });
      expect(codexSummary.totals.executions).toBe(0);
      expect(codexSummary.totals.successRate).toBeNull();
      expect(codexSummary.totals.inputTokens).toBe(1200);
      expect(codexSummary.totals.outputTokens).toBe(210);
      expect(codexSummary.totals.reasoningTokens).toBe(40);
      expect(codexSummary.totals.cacheReadTokens).toBe(400);
      expect(codexSummary.totals.totalTokens).toBe(1410);
      expect(codexSummary.byModel.map((m) => m.modelId).sort()).toEqual([
        'gpt-5-codex',
        'gpt-5-mini'
      ]);

      // Pi summary: 1 session, 1 turn, input = 100 + 150 + 50 = 300, output = 60, total = 360
      const piSummary = await runtime.executions.summarizeKindUsage({
        kind: 'pi',
        days: 7,
        now
      });
      expect(piSummary.nativeUsage).toEqual({
        supported: true,
        sessions: 1,
        turns: 1,
        totalTokens: 360
      });
      expect(piSummary.totals.executions).toBe(0);
      expect(piSummary.totals.successRate).toBeNull();
      expect(piSummary.totals.inputTokens).toBe(300);
      expect(piSummary.totals.outputTokens).toBe(60);
      expect(piSummary.totals.cacheReadTokens).toBe(150);
      expect(piSummary.totals.cacheWriteTokens).toBe(50);
      expect(piSummary.totals.totalTokens).toBe(360);

      // Unsupported kind (dsh): supported: false, zero native usage
      const dshSummary = await runtime.executions.summarizeKindUsage({
        kind: 'dsh',
        days: 7,
        now
      });
      expect(dshSummary.nativeUsage).toEqual({
        supported: false,
        sessions: 0,
        turns: 0,
        totalTokens: 0
      });

      // Invalid kind rejected
      await expect(
        runtime.executions.summarizeKindUsage({ kind: 'not-a-runtime', days: 7, now })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('RUX1-01: converges concurrent syncDiscovered() and manual register() on the same path into one runtimeId', async () => {
    const root = trackedDir('workbench-rux1-race-reg-');
    const db = createRuntimeDb();
    let releaseProbes!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbes = resolve;
    });
    let startedCount = 0;
    let bothStarted!: () => void;
    const bothStartedPromise = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: {
        async discover() {
          return {
            observedAt: '2026-12-04T12:00:00.000Z',
            status: 'complete',
            candidates: [
              {
                kind: 'codex',
                executablePath: '/opt/homebrew/bin/codex',
                observedPath: '/opt/homebrew/bin/codex',
                source: 'path',
                version: null,
                adapter: { status: 'available', reasonCode: 'codex_adapter' }
              }
            ]
          };
        }
      },
      probeVersion: async () => {
        startedCount += 1;
        if (startedCount === 2) bothStarted();
        await probeGate;
        return 'v0.170.0';
      },
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });

    try {
      const syncPromise = runtime.installations.syncDiscovered();
      const manualPromise = runtime.installations.register({
        kind: 'codex',
        executablePath: '/opt/homebrew/bin/codex'
      });
      await bothStartedPromise;
      releaseProbes();

      const [syncResult, manualResult] = await Promise.all([syncPromise, manualPromise]);
      const all = await runtime.installations.list();
      expect(all).toHaveLength(1);
      expect(syncResult.installations).toHaveLength(1);
      expect(syncResult.installations[0]!.runtimeId).toBe(manualResult.runtimeId);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('RUX1-02 & Main Decision #1/#2: rejects ancestor/intermediate directory symlinks, honors valid OPENCODE_DB, and preserves WAL opencode.db bytes identically', async () => {
    const root = trackedDir('workbench-rux1-sec-wal-');
    const now = '2026-12-04T12:00:00.000Z';
    const nowMs = Date.parse(now);
    const windowStartMs = nowMs - 7 * 86_400_000;
    const inWindowMs = Date.parse('2026-12-04T09:00:00.000Z');
    const sha256 = (filePath: string): string =>
      createHash('sha256').update(readFileSync(filePath)).digest('hex');

    // 1. Directory symlink escape fixtures:
    //    (a) <homeDir>/.claude -> externalDir (contains real projects/p1/s1.jsonl)
    //    (b) <homeDir>/.local/share/opencode/storage -> externalStorage (contains real message/s1/m1.json)
    const homeWithSymlinks = path.join(root, 'home-sym');
    const externalClaude = path.join(root, 'external-claude');
    const externalStorage = path.join(root, 'external-storage');
    mkdirSync(path.join(externalClaude, 'projects', 'p1'), { recursive: true });
    const extClaudeFile = path.join(externalClaude, 'projects', 'p1', 's1.jsonl');
    writeFileSync(
      extClaudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'ext-claude-sess',
        timestamp: '2026-12-04T09:00:00.000Z',
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 500, output_tokens: 100 }
        }
      }) + '\n'
    );
    utimesSync(extClaudeFile, new Date(inWindowMs), new Date(inWindowMs));

    mkdirSync(path.join(externalStorage, 'message', 'ses_ext'), { recursive: true });
    const extLegacyFile = path.join(externalStorage, 'message', 'ses_ext', 'm1.json');
    writeFileSync(
      extLegacyFile,
      JSON.stringify({
        role: 'assistant',
        sessionID: 'ses_ext',
        providerID: 'opencode-go',
        modelID: 'gpt-5',
        time: { completed: inWindowMs },
        tokens: { total: 300, input: 200, output: 100 }
      })
    );
    utimesSync(extLegacyFile, new Date(inWindowMs), new Date(inWindowMs));

    mkdirSync(path.join(homeWithSymlinks, '.local', 'share', 'opencode'), { recursive: true });
    symlinkSync(externalClaude, path.join(homeWithSymlinks, '.claude'));
    symlinkSync(
      externalStorage,
      path.join(homeWithSymlinks, '.local', 'share', 'opencode', 'storage')
    );

    const claudeSymlinkRes = await readNativeHistoricalUsage({
      kind: 'claude',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: homeWithSymlinks,
      env: {}
    });
    expect(claudeSymlinkRes.records).toEqual([]);

    const ocStorageSymlinkRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: homeWithSymlinks,
      env: {}
    });
    expect(ocStorageSymlinkRes.records).toEqual([]);

    // 2. Valid OPENCODE_DB (non-symlink) vs symlinked parent directory OPENCODE_DB
    const customDbDir = path.join(root, 'custom-oc-db');
    mkdirSync(customDbDir, { recursive: true });
    const customDbPath = path.join(customDbDir, 'opencode.db');
    const walDb = new DatabaseSync(customDbPath);
    walDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    walDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_wal_1',
        'ses_wal_1',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 500, input: 400, output: 100, cache: { read: 100, write: 0 } }
        })
      );
    walDb.close();

    // Symlinked ancestor for OPENCODE_DB must be rejected
    const symCustomParent = path.join(root, 'sym-custom-oc');
    symlinkSync(customDbDir, symCustomParent);
    const symEnvDbRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: path.join(root, 'empty-home'),
      env: { OPENCODE_DB: path.join(symCustomParent, 'opencode.db') }
    });
    expect(symEnvDbRes.records).toEqual([]);

    // RUX1-02: Symlinked ancestor ABOVE homeDir must ALSO be rejected for both default and explicit OPENCODE_DB paths
    const realParent = path.join(root, 'real-parent');
    const realHome = path.join(realParent, 'home');
    const realHomeDefaultOcDir = path.join(realHome, '.local', 'share', 'opencode');
    mkdirSync(realHomeDefaultOcDir, { recursive: true });
    const realHomeDefaultDb = path.join(realHomeDefaultOcDir, 'opencode.db');
    const realHomeCustomDb = path.join(realHome, 'custom-opencode.db');
    copyFileSync(customDbPath, realHomeDefaultDb);
    copyFileSync(customDbPath, realHomeCustomDb);

    const linkedParent = path.join(root, 'linked-parent');
    symlinkSync(realParent, linkedParent);
    const homeUnderLinkedParent = path.join(linkedParent, 'home');

    const linkedParentDefaultRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: homeUnderLinkedParent,
      env: {}
    });
    expect(linkedParentDefaultRes.records).toEqual([]);

    const linkedParentExplicitRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: homeUnderLinkedParent,
      env: { OPENCODE_DB: path.join(homeUnderLinkedParent, 'custom-opencode.db') }
    });
    expect(linkedParentExplicitRes.records).toEqual([]);

    // Positive control on real (non-symlink) parent chain succeeds
    const realParentExplicitRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: realHome,
      env: { OPENCODE_DB: realHomeCustomDb }
    });
    expect(realParentExplicitRes.records).toHaveLength(1);

    // 3a. Idle WAL-mode DB (after writer closed): byte SHA-256 and directory entries MUST remain identical
    const idleFilesBefore = readdirSync(customDbDir).sort();
    const idleDbShaBefore = sha256(customDbPath);
    const validEnvDbRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: path.join(root, 'empty-home'),
      env: { OPENCODE_DB: customDbPath }
    });
    expect(validEnvDbRes.records).toHaveLength(1);
    expect(validEnvDbRes.records[0]!.inputTokens + validEnvDbRes.records[0]!.outputTokens).toBe(500);
    expect(readdirSync(customDbDir).sort()).toEqual(idleFilesBefore);
    expect(sha256(customDbPath)).toBe(idleDbShaBefore);

    // 3b. Active WAL-mode DB with uncheckpointed -wal frame: reads new WAL row while leaving DB & -wal bytes untouched
    const liveWriter = new DatabaseSync(customDbPath);
    try {
      liveWriter.exec('PRAGMA wal_autocheckpoint = 0;');
      liveWriter
        .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
        .run(
          'msg_wal_2',
          'ses_wal_2',
          inWindowMs + 1000,
          inWindowMs + 1000,
          JSON.stringify({
            role: 'assistant',
            providerID: 'opencode-go',
            modelID: 'deepseek-v4.1-flash',
            tokens: { total: 250, input: 200, output: 50, cache: { read: 0, write: 0 } }
          })
        );
      const liveFilesBefore = readdirSync(customDbDir).sort();
      expect(liveFilesBefore).toContain('opencode.db-wal');
      const liveDbShaBefore = sha256(customDbPath);
      const liveWalShaBefore = sha256(`${customDbPath}-wal`);

      const liveRes = await readNativeHistoricalUsage({
        kind: 'opencode',
        windowStartMs,
        windowEndMs: nowMs,
        knownWorkbenchSessionIds: new Set(),
        homeDir: path.join(root, 'empty-home'),
        env: { OPENCODE_DB: customDbPath }
      });
      expect(liveRes.records).toHaveLength(2);
      const liveTotal = liveRes.records.reduce((acc, r) => acc + r.inputTokens + r.outputTokens, 0);
      expect(liveTotal).toBe(750);
      expect(readdirSync(customDbDir).sort()).toEqual(liveFilesBefore);
      expect(sha256(customDbPath)).toBe(liveDbShaBefore);
      expect(sha256(`${customDbPath}-wal`)).toBe(liveWalShaBefore);

      // 3c. RUX1-M02: Closed writer with ONLY opencode.db + opencode.db-wal (NO -shm) in a writable directory:
      // MUST read uncheckpointed WAL tokens via pure-memory merge while NEVER creating opencode.db-shm
      // and keeping both opencode.db and opencode.db-wal SHA-256 hashes 100% identical!
      const walOnlyDir = path.join(root, 'wal-only-no-shm');
      mkdirSync(walOnlyDir, { recursive: true });
      const walOnlyDbPath = path.join(walOnlyDir, 'opencode.db');
      copyFileSync(customDbPath, walOnlyDbPath);
      copyFileSync(`${customDbPath}-wal`, `${walOnlyDbPath}-wal`);
      expect(readdirSync(walOnlyDir).sort()).toEqual(['opencode.db', 'opencode.db-wal']);
      const walOnlyDbShaBefore = sha256(walOnlyDbPath);
      const walOnlyWalShaBefore = sha256(`${walOnlyDbPath}-wal`);

      const walOnlyRes = await readNativeHistoricalUsage({
        kind: 'opencode',
        windowStartMs,
        windowEndMs: nowMs,
        knownWorkbenchSessionIds: new Set(),
        homeDir: path.join(root, 'empty-home'),
        env: { OPENCODE_DB: walOnlyDbPath }
      });
      expect(walOnlyRes.records).toHaveLength(2);
      const walOnlyTotal = walOnlyRes.records.reduce((acc, r) => acc + r.inputTokens + r.outputTokens, 0);
      expect(walOnlyTotal).toBe(750);
      expect(readdirSync(walOnlyDir).sort()).toEqual(['opencode.db', 'opencode.db-wal']);
      expect(sha256(walOnlyDbPath)).toBe(walOnlyDbShaBefore);
      expect(sha256(`${walOnlyDbPath}-wal`)).toBe(walOnlyWalShaBefore);
    } finally {
      liveWriter.close();
    }
  });

  it('RUX1-03, RUX1-04 & RUX1-05: enforces single-install scope isolation, closes mid-scan dedup race, and drains cleanly on close()', async () => {
    const root = trackedDir('workbench-rux1-iso-race-');
    const homeDir = path.join(root, 'home');
    const now = '2026-12-04T12:00:00.000Z';
    const inWindowMs = Date.parse('2026-12-04T10:00:00.000Z');

    const claudeProj = path.join(homeDir, '.claude', 'projects', 'p1');
    mkdirSync(claudeProj, { recursive: true });
    const claudeFile = path.join(claudeProj, 'race.jsonl');
    writeFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'ses_race_bind',
        timestamp: '2026-12-04T10:00:00.000Z',
        message: {
          id: 'm_race',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 400, output_tokens: 100 }
        }
      }) + '\n'
    );
    utimesSync(claudeFile, new Date(inWindowMs), new Date(inWindowMs));

    const db = createRuntimeDb();
    const harness = createScriptedOarAdapter();

    // RUX1-03: Custom headless authorizer allowing ONLY one specific runtimeId (denying global brand scope)
    let allowedRuntimeId = '';
    const singleInstallAuthorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        if (action === 'runtime.usage' && context.scopeId !== allowedRuntimeId) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Brand-wide usage denied by host policy.',
            'runtime_preparation_denied'
          );
        }
      }
    };

    const scopedRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'scoped-data'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: singleInstallAuthorizer,
      oarAdapter: harness.adapter,
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} }
    });
    const claudeInst = await scopedRuntime.installations.register({
      executablePath: '/opt/homebrew/bin/claude',
      kind: 'claude'
    });
    allowedRuntimeId = claudeInst.runtimeId;

    // Single-install usage succeeds and NEVER leaks brand native history
    const scopedSingle = await scopedRuntime.executions.summarizeUsage({
      runtimeId: claudeInst.runtimeId,
      days: 7,
      now
    });
    expect(scopedSingle.nativeUsage).toBeUndefined();
    expect(scopedSingle.totals.totalTokens).toBe(0);
    // Brand-level usage is denied
    await expect(
      scopedRuntime.executions.summarizeKindUsage({ kind: 'claude', days: 7, now })
    ).rejects.toMatchObject({ reasonCode: 'runtime_preparation_denied' });
    await scopedRuntime.close();

    // RUX1-04: Mid-scan workbench session binding race must NOT double-count ses_race_bind
    const raceRuntime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'race-data'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} }
    });

    const origOpendir = fsPromises.opendir.bind(fsPromises);
    let pauseOnProjects = true;
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let scanPaused!: () => void;
    const scanPausedPromise = new Promise<void>((resolve) => {
      scanPaused = resolve;
    });

    const opendirSpy = vi.spyOn(fsPromises, 'opendir').mockImplementation((async (
      dir: Parameters<typeof fsPromises.opendir>[0],
      opts?: Parameters<typeof fsPromises.opendir>[1]
    ) => {
      if (pauseOnProjects && String(dir) === path.join(homeDir, '.claude', 'projects')) {
        pauseOnProjects = false;
        scanPaused();
        await scanGate;
      }
      return origOpendir(dir, opts);
    }) as typeof fsPromises.opendir);

    try {
      const summaryPromise = raceRuntime.executions.summarizeKindUsage({
        kind: 'claude',
        days: 7,
        now
      });
      await scanPausedPromise;
      // While native disk scan is paused, bind ses_race_bind in Workbench SQLite!
      const scopeId = randomUUID();
      seedWorkbenchSession(db, {
        nativeSessionId: 'ses_race_bind',
        runtimeId: claudeInst.runtimeId,
        scopeId,
        createdAt: '2026-12-04T10:00:00.000Z'
      });
      seedWorkbenchExecution(db, {
        runtimeId: claudeInst.runtimeId,
        scopeId,
        nativeSessionId: 'ses_race_bind',
        state: 'succeeded',
        requestedModel: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        createdAt: '2026-12-04T10:00:00.000Z',
        tokens: { input: 400, output: 100 }
      });
      releaseScan();

      const summary = await summaryPromise;
      expect(summary.totals.executions).toBe(1);
      expect(summary.totals.totalTokens).toBe(500);
      expect(summary.nativeUsage).toEqual({
        supported: true,
        sessions: 0,
        turns: 0,
        totalTokens: 0
      });

      // RUX1-05 (graceful drain): Closing runtime while summarizeKindUsage is mid-scan drains cleanly without touching closed DB
      let releaseCloseGate!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseCloseGate = resolve;
      });
      let closeScanPaused!: () => void;
      const closeScanPausedPromise = new Promise<void>((resolve) => {
        closeScanPaused = resolve;
      });
      let pauseForClose = true;
      opendirSpy.mockImplementation((async (
        dir: Parameters<typeof fsPromises.opendir>[0],
        opts?: Parameters<typeof fsPromises.opendir>[1]
      ) => {
        if (pauseForClose && String(dir) === path.join(homeDir, '.claude', 'projects')) {
          pauseForClose = false;
          closeScanPaused();
          await closeGate;
        }
        return origOpendir(dir, opts);
      }) as typeof fsPromises.opendir);

      const inFlightUsage = raceRuntime.executions
        .summarizeKindUsage({ kind: 'claude', days: 7, now })
        .catch((err) => err);
      await closeScanPausedPromise;
      const closing = raceRuntime.close();
      releaseCloseGate();
      await closing;
      db.close();

      const usageOutcome = await inFlightUsage;
      expect(usageOutcome).toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'runtime_closed'
      });
      await expect(
        raceRuntime.executions.summarizeUsage({ runtimeId: claudeInst.runtimeId, days: 7, now })
      ).rejects.toMatchObject({ reasonCode: 'runtime_closed' });
      await expect(
        raceRuntime.executions.summarizeKindUsage({ kind: 'claude', days: 7, now })
      ).rejects.toMatchObject({ reasonCode: 'runtime_closed' });
    } finally {
      opendirSpy.mockRestore();
      if (db.open) db.close();
    }
  });

  it('RUX1-05: resolves close() cleanly without runtime_release_incomplete when only a read-only usage scan exceeds terminationTimeoutMs', async () => {
    const root = trackedDir('workbench-rux1-close-timeout-');
    const homeDir = path.join(root, 'home');
    const now = '2026-12-04T12:00:00.000Z';
    const inWindowMs = Date.parse('2026-12-04T10:00:00.000Z');

    const claudeProj = path.join(homeDir, '.claude', 'projects', 'slow');
    mkdirSync(claudeProj, { recursive: true });
    const claudeFile = path.join(claudeProj, 'slow.jsonl');
    writeFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'ses_slow_scan',
        timestamp: '2026-12-04T10:00:00.000Z',
        message: {
          id: 'm_slow',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, output_tokens: 50 }
        }
      }) + '\n'
    );
    utimesSync(claudeFile, new Date(inWindowMs), new Date(inWindowMs));

    const db = createRuntimeDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-data'),
      secretReader: { async read() { throw new Error('unused'); } },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      terminationTimeoutMs: 30,
      nativeHistoricalUsage: { enabled: true, homeDir, env: {} }
    });

    const origOpendir = fsPromises.opendir.bind(fsPromises);
    let releaseSlowScan!: () => void;
    const slowScanGate = new Promise<void>((resolve) => {
      releaseSlowScan = resolve;
    });
    let scanEntered!: () => void;
    const scanEnteredPromise = new Promise<void>((resolve) => {
      scanEntered = resolve;
    });
    let pauseOnce = true;

    const opendirSpy = vi.spyOn(fsPromises, 'opendir').mockImplementation((async (
      dir: Parameters<typeof fsPromises.opendir>[0],
      opts?: Parameters<typeof fsPromises.opendir>[1]
    ) => {
      if (pauseOnce && String(dir) === path.join(homeDir, '.claude', 'projects')) {
        pauseOnce = false;
        scanEntered();
        await slowScanGate;
      }
      return origOpendir(dir, opts);
    }) as typeof fsPromises.opendir);

    try {
      const slowUsagePromise = runtime.executions
        .summarizeKindUsage({ kind: 'claude', days: 7, now })
        .catch((err) => err);
      await scanEnteredPromise;

      // No in-flight dispatches exist: close() MUST resolve cleanly after terminationTimeoutMs
      // rather than throwing runtime_release_incomplete.
      await expect(runtime.close()).resolves.toBeUndefined();
      db.close();

      // When the abandoned read-only scan later completes, it MUST reject cleanly with runtime_closed
      // and NEVER touch the closed SQLite database.
      releaseSlowScan();
      const slowOutcome = await slowUsagePromise;
      expect(slowOutcome).toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'runtime_closed'
      });
    } finally {
      releaseSlowScan();
      opendirSpy.mockRestore();
      if (db.open) db.close();
    }
  });

  it('RUX1-06: enforces SQL-level oversized payload filtering and bounded file count budgets', async () => {
    const root = trackedDir('workbench-rux1-budget-');
    const homeDir = path.join(root, 'home');
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
    const windowStartMs = nowMs - 7 * 86_400_000;
    const inWindowMs = Date.parse('2026-12-04T10:00:00.000Z');

    // 1. OpenCode DB containing one >2MiB data row and one valid row -> SQL WHERE skips oversized row cleanly
    const ocDir = path.join(homeDir, '.local', 'share', 'opencode');
    mkdirSync(ocDir, { recursive: true });
    const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
    ocDb.exec(`
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const hugeBlob = JSON.stringify({
      role: 'assistant',
      providerID: 'opencode-go',
      modelID: 'gpt-5',
      padding: 'x'.repeat(2 * 1024 * 1024 + 512),
      tokens: { total: 9999, input: 9000, output: 999 }
    });
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run('msg_huge', 'ses_huge', inWindowMs, inWindowMs, hugeBlob);
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_small',
        'ses_small',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'gpt-5',
          tokens: { total: 120, input: 100, output: 20 }
        })
      );
    ocDb.close();

    const ocBudgetRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir,
      env: {}
    });
    expect(ocBudgetRes.records).toHaveLength(1);
    expect(ocBudgetRes.records[0]!.sessionId).toBe('ses_small');

    // 2. Claude directory with 520 JSONL files -> bounded to at most 500 newest files
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'many');
    mkdirSync(claudeProj, { recursive: true });
    for (let i = 0; i < 520; i += 1) {
      const filePath = path.join(claudeProj, `sess-${String(i).padStart(4, '0')}.jsonl`);
      const tsMs = inWindowMs + i * 1000;
      writeFileSync(
        filePath,
        JSON.stringify({
          type: 'assistant',
          sessionId: `c-sess-${i}`,
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id: `m-${i}`,
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 10, output_tokens: 5 }
          }
        }) + '\n'
      );
      utimesSync(filePath, new Date(tsMs), new Date(tsMs));
    }

    const claudeBudgetRes = await readNativeHistoricalUsage({
      kind: 'claude',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir,
      env: {}
    });
    expect(claudeBudgetRes.records).toHaveLength(500);
    // Newest session (519) MUST be retained while oldest (0) was evicted
    const ids = new Set(claudeBudgetRes.records.map((r) => r.sessionId));
    expect(ids.has('c-sess-519')).toBe(true);
    expect(ids.has('c-sess-0')).toBe(false);

    // 3. RUX1-06: Single oversized directory (>5,000 entries) stops streaming opendir.read()
    //    at MAX_VISITED_DIR_ENTRIES without enumerating remaining entries and closes handle.
    const hugeHome = path.join(root, 'huge-home');
    const hugeDir = path.join(hugeHome, '.claude', 'projects', 'huge');
    mkdirSync(hugeDir, { recursive: true });
    for (let i = 0; i < 5_050; i += 1) {
      writeFileSync(path.join(hugeDir, `entry-${String(i).padStart(4, '0')}.txt`), '');
    }

    const origOpendir = fsPromises.opendir.bind(fsPromises);
    let hugeDirReadCalls = 0;
    let hugeDirClosed = false;
    const opendirSpy = vi.spyOn(fsPromises, 'opendir').mockImplementation((async (
      dir: Parameters<typeof fsPromises.opendir>[0],
      opts?: Parameters<typeof fsPromises.opendir>[1]
    ) => {
      const handle = await origOpendir(dir, opts);
      if (String(dir) === hugeDir) {
        const origRead = handle.read.bind(handle);
        const origClose = handle.close.bind(handle);
        handle.read = (async () => {
          hugeDirReadCalls += 1;
          return origRead();
        }) as typeof handle.read;
        handle.close = (async () => {
          hugeDirClosed = true;
          return origClose();
        }) as typeof handle.close;
      }
      return handle;
    }) as typeof fsPromises.opendir);

    try {
      const hugeRes = await readNativeHistoricalUsage({
        kind: 'claude',
        windowStartMs,
        windowEndMs: nowMs,
        knownWorkbenchSessionIds: new Set(),
        homeDir: hugeHome,
        env: {}
      });
      expect(hugeRes.records).toEqual([]);
      expect(hugeDirReadCalls).toBeLessThanOrEqual(5_000);
      expect(hugeDirReadCalls).toBeLessThan(5_050);
      expect(hugeDirClosed).toBe(true);
    } finally {
      opendirSpy.mockRestore();
    }
  });

  it('RUX1-M03: retries and recovers exact 700 tokens on concurrent checkpoint + WAL reset instead of returning phantom 500', async () => {
    const root = trackedDir('workbench-rux1-aba-recover-');
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
    const windowStartMs = nowMs - 7 * 86_400_000;
    const inWindowMs = Date.parse('2026-12-04T10:00:00.000Z');

    const dbDir = path.join(root, 'oc');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'opencode.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      const insertMsg = writer.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
      );
      // tx1 (100 tokens) checkpointed into main DB
      insertMsg.run(
        'msg_tx1',
        'ses_tx1',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'gpt-5',
          tokens: { total: 100, input: 80, output: 20 }
        })
      );
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');

      // tx2 (200 tokens) uncheckpointed in WAL
      insertMsg.run(
        'msg_tx2',
        'ses_tx2',
        inWindowMs + 1000,
        inWindowMs + 1000,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'gpt-5',
          tokens: { total: 200, input: 150, output: 50 }
        })
      );

      const seenAttempts = new Set<number>();
      let injectedReset = false;
      const readBytes: SqliteSnapshotReadBytes = (filePath, phase, attempt) => {
        seenAttempts.add(attempt);
        const bytes = readFileSync(filePath);
        if (!injectedReset && attempt === 0 && phase === 'main1') {
          injectedReset = true;
          // After main1 (containing only tx1=100) was read, checkpoint tx2 into main DB,
          // reset the WAL salt/generation, and commit tx3=400 into the new WAL generation.
          // Without ABA validation, stale main1 + new WAL would compute phantom 100 + 400 = 500!
          writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          insertMsg.run(
            'msg_tx3',
            'ses_tx3',
            inWindowMs + 2000,
            inWindowMs + 2000,
            JSON.stringify({
              role: 'assistant',
              providerID: 'opencode-go',
              modelID: 'gpt-5',
              tokens: { total: 400, input: 300, output: 100 }
            })
          );
        }
        return bytes;
      };

      const records = await readOpenCodeHistoricalUsage(
        {
          kind: 'opencode',
          windowStartMs,
          windowEndMs: nowMs,
          knownWorkbenchSessionIds: new Set(),
          homeDir: path.join(root, 'empty-home'),
          env: { OPENCODE_DB: dbPath }
        },
        readBytes
      );

      expect([...seenAttempts].sort((a, b) => a - b)).toEqual([0, 1]);
      expect(records).toHaveLength(3);
      const totalTokens = records.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0);
      expect(totalTokens).toBe(700);
    } finally {
      writer.close();
    }
  });

  it('RUX1-M03 & RUX1-M02: aborts cleanly with 0 records after 3 persistent concurrent WAL resets or corrupt non-empty WAL (never silently falling back to stale main DB)', async () => {
    const root = trackedDir('workbench-rux1-aba-exhaust-');
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
    const windowStartMs = nowMs - 7 * 86_400_000;
    const inWindowMs = Date.parse('2026-12-04T10:00:00.000Z');

    const dbDir = path.join(root, 'oc');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'opencode.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      const insertMsg = writer.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
      );
      insertMsg.run(
        'msg_base',
        'ses_base',
        inWindowMs,
        inWindowMs,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'gpt-5',
          tokens: { total: 100, input: 80, output: 20 }
        })
      );
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      insertMsg.run(
        'msg_wal_init',
        'ses_wal_init',
        inWindowMs + 1000,
        inWindowMs + 1000,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'gpt-5',
          tokens: { total: 200, input: 150, output: 50 }
        })
      );

      const seenAttempts = new Set<number>();
      const readBytes: SqliteSnapshotReadBytes = (filePath, phase, attempt) => {
        seenAttempts.add(attempt);
        const bytes = readFileSync(filePath);
        if (phase === 'main1') {
          writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          insertMsg.run(
            `msg_reset_${attempt}`,
            `ses_reset_${attempt}`,
            inWindowMs + 2000 + attempt * 1000,
            inWindowMs + 2000 + attempt * 1000,
            JSON.stringify({
              role: 'assistant',
              providerID: 'opencode-go',
              modelID: 'gpt-5',
              tokens: { total: 400, input: 300, output: 100 }
            })
          );
        }
        return bytes;
      };

      const records = await readOpenCodeHistoricalUsage(
        {
          kind: 'opencode',
          windowStartMs,
          windowEndMs: nowMs,
          knownWorkbenchSessionIds: new Set(),
          homeDir: path.join(root, 'empty-home'),
          env: { OPENCODE_DB: dbPath }
        },
        readBytes
      );

      expect([...seenAttempts].sort((a, b) => a - b)).toEqual([0, 1, 2]);
      expect(records).toEqual([]);
    } finally {
      writer.close();
    }

    // RUX1-M02: Corrupt non-empty -wal MUST NOT silently fall back to stale main DB
    const corruptDir = path.join(root, 'corrupt-wal');
    mkdirSync(corruptDir, { recursive: true });
    const corruptDbPath = path.join(corruptDir, 'opencode.db');
    copyFileSync(dbPath, corruptDbPath);
    writeFileSync(`${corruptDbPath}-wal`, Buffer.from('not-a-valid-sqlite-wal-header-bytes-0123456789'));

    const corruptRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: path.join(root, 'empty-home'),
      env: { OPENCODE_DB: corruptDbPath }
    });
    expect(corruptRes.records).toEqual([]);
  });

  it('Real OpenCode v2 schema & large-DB WAL immutable fallback: parses session_message type=assistant, data.model.id, session_v2, ms SQL filter, and >maxSnapshotBytes main DB with -wal without creating -shm', async () => {
    const root = trackedDir('workbench-rux1-real-ocv2-');
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
    const windowStartMs = nowMs - 30 * 86_400_000;
    const inWindowMs1 = Date.parse('2026-12-03T10:00:00.000Z');
    const inWindowMs2 = Date.parse('2026-12-04T09:00:00.000Z');
    const oldMonthMs = Date.parse('2026-10-01T00:00:00.000Z');
    const sha256 = (filePath: string): string =>
      createHash('sha256').update(readFileSync(filePath)).digest('hex');

    const stagingDir = path.join(root, 'staging');
    const targetDir = path.join(root, 'large-wal-dir');
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });

    const stagedDbPath = path.join(stagingDir, 'opencode.db');
    const writer = new DatabaseSync(stagedDbPath);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          model TEXT,
          tokens_input INTEGER NOT NULL,
          tokens_output INTEGER NOT NULL,
          tokens_cache_read INTEGER NOT NULL,
          tokens_cache_write INTEGER NOT NULL,
          tokens_reasoning INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL
        );
      `);
      const insertSm = writer.prepare(
        'INSERT INTO session_message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
      );
      // Real OpenCode v2 assistant rows: NO role column, data has NO role, nested model.id, multi-KB content/snapshot
      insertSm.run(
        'sm_1',
        'ses_v2_real_1',
        'assistant',
        inWindowMs1,
        inWindowMs1,
        JSON.stringify({
          model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' },
          tokens: { total: 600, input: 100, output: 150, cache: { read: 300, write: 50 } },
          content: 'A'.repeat(12_000),
          snapshot: 'S'.repeat(8_000)
        })
      );
      insertSm.run(
        'sm_2',
        'ses_v2_real_1',
        'assistant',
        inWindowMs2,
        inWindowMs2,
        JSON.stringify({
          model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' },
          tokens: { total: 400, input: 200, output: 100, cache: { read: 100, write: 0 } },
          content: 'B'.repeat(10_000)
        })
      );
      // User row -> must be skipped
      insertSm.run(
        'sm_user',
        'ses_v2_real_1',
        'user',
        inWindowMs2,
        inWindowMs2,
        JSON.stringify({ content: 'hello user prompt' })
      );
      // Old-month millisecond row -> must be excluded in SQL by millisecond-adaptive filter
      insertSm.run(
        'sm_old',
        'ses_v2_old',
        'assistant',
        oldMonthMs,
        oldMonthMs,
        JSON.stringify({
          model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' },
          tokens: { total: 9999, input: 9000, output: 999 },
          content: 'OLD'.repeat(4_000)
        })
      );

      // Layer 4 session_v2 rows: one duplicate of ses_v2_real_1 (SKIP), one unique fallback session (COUNT)
      const insertS2 = writer.prepare(
        'INSERT INTO session_v2 (id, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, tokens_reasoning, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      insertS2.run(
        'ses_v2_real_1',
        JSON.stringify({ id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' }),
        9999,
        9999,
        0,
        0,
        0,
        inWindowMs2,
        inWindowMs2
      );
      insertS2.run(
        'ses_v2_fallback_only',
        JSON.stringify({ id: 'glm-5', providerID: 'opencode-go', variant: 'high' }),
        250,
        75,
        100,
        0,
        10,
        inWindowMs2,
        inWindowMs2
      );

      // Checkpoint all rows above into main opencode.db, then write an uncheckpointed WAL row so -wal is non-empty
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      insertSm.run(
        'sm_wal_extra',
        'ses_v2_wal_extra',
        'assistant',
        inWindowMs2 + 1000,
        inWindowMs2 + 1000,
        JSON.stringify({
          model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' },
          tokens: { total: 200, input: 150, output: 50 }
        })
      );

      copyFileSync(stagedDbPath, path.join(targetDir, 'opencode.db'));
      copyFileSync(`${stagedDbPath}-wal`, path.join(targetDir, 'opencode.db-wal'));
    } finally {
      writer.close();
    }

    const dbPath = path.join(targetDir, 'opencode.db');
    expect(readdirSync(targetDir).sort()).toEqual(['opencode.db', 'opencode.db-wal']);
    const dbShaBefore = sha256(dbPath);
    const walShaBefore = sha256(`${dbPath}-wal`);

    // 1. In-budget read (default 64 MiB): reads main + WAL rows = 2 session_message + 1 WAL session_message + 1 session_v2 fallback = 4 records (1525 tokens)
    const fullRes = await readNativeHistoricalUsage({
      kind: 'opencode',
      windowStartMs,
      windowEndMs: nowMs,
      knownWorkbenchSessionIds: new Set(),
      homeDir: path.join(root, 'empty-home'),
      env: { OPENCODE_DB: dbPath }
    });
    expect(fullRes.records).toHaveLength(4);
    const realMsgRecords = fullRes.records.filter((r) => r.sessionId === 'ses_v2_real_1');
    expect(realMsgRecords).toHaveLength(2);
    for (const r of realMsgRecords) {
      expect(r.providerId).toBe('opencode-go');
      expect(r.modelId).toBe('deepseek-v4.1-flash');
      expect(r.variant).toBe('max');
    }
    const fallbackRec = fullRes.records.find((r) => r.sessionId === 'ses_v2_fallback_only');
    expect(fallbackRec).toMatchObject({
      providerId: 'opencode-go',
      modelId: 'glm-5',
      variant: 'high',
      inputTokens: 250,
      outputTokens: 75,
      cacheReadTokens: 100,
      reasoningTokens: 10
    });
    expect(fullRes.records.some((r) => r.sessionId === 'ses_v2_old')).toBe(false);

    // 2. Large-DB (> maxSnapshotBytes) with -wal present: safely falls back to ?mode=ro&immutable=1
    //    reading all 3 checkpointed main-DB records (1325 tokens) without returning 0 or creating -shm!
    const largeFallbackRecords = await readOpenCodeHistoricalUsage(
      {
        kind: 'opencode',
        windowStartMs,
        windowEndMs: nowMs,
        knownWorkbenchSessionIds: new Set(),
        homeDir: path.join(root, 'empty-home'),
        env: { OPENCODE_DB: dbPath }
      },
      undefined,
      1024
    );
    expect(largeFallbackRecords).toHaveLength(3);
    const largeTotal = largeFallbackRecords.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0);
    expect(largeTotal).toBe(1325);
    expect(readdirSync(targetDir).sort()).toEqual(['opencode.db', 'opencode.db-wal']);
    expect(sha256(dbPath)).toBe(dbShaBefore);
    expect(sha256(`${dbPath}-wal`)).toBe(walShaBefore);
  });
});
