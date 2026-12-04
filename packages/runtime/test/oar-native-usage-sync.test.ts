import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
  resolvePreferredRuntimeInstallation,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeInstallation
} from '../src/index.js';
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
      expect(ocSummary.totals.inputTokens).toBe(1450);
      expect(ocSummary.totals.outputTokens).toBe(515);
      expect(ocSummary.totals.totalTokens).toBe(1965);
      expect(ocSummary.totals.cacheReadTokens).toBeLessThanOrEqual(ocSummary.totals.inputTokens);
      expect(ocSummary.byScope).toHaveLength(2);

      // Claude summary: 1 session, 1 turn (deduped from 2 streaming lines), 300 in + 80 out = 380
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
      expect(claudeSummary.totals.inputTokens).toBe(300);
      expect(claudeSummary.totals.outputTokens).toBe(80);
      expect(claudeSummary.totals.cacheReadTokens).toBe(200);
      expect(claudeSummary.totals.cacheWriteTokens).toBe(50);
      expect(claudeSummary.totals.totalTokens).toBe(380);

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
});
