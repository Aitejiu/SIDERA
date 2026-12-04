import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import { projectInteractiveTerminalCapability } from '../src/installations.js';
import { createScriptedOarAdapter } from './oar-test-helpers.js';

const SCOPE_ID = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];

function trackedDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function workspace(root: string, name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const stmt of migration.statements) db.exec(stmt);
  }
  return db;
}

function defaultSecretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: 'unused-secret-value' };
    }
  };
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const val = await fn();
    if (predicate(val)) return val;
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out: last value = ${JSON.stringify(val)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const EXPECTED_CLAUDE_DISALLOWED_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
  'MultiEdit',
  'Read',
  'Glob',
  'Grep',
  'LS',
  'Task',
  'Agent',
  'WebFetch',
  'WebSearch',
  'TodoWrite'
];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('RUX-5 builder_readonly permission profile (RUX5-R2-01 & RUX5-R2-02)', () => {
  it('exposes builderReadOnly for both codex and claude, enforces isolation across fresh open & resume, and fails closed on unsupported runtimes and refused userConfiguration', async () => {
    const root = trackedDir('workbench-builder-ro-');
    const ws = workspace(root, 'builder-ws');
    const db = createDb();

    const harness = createScriptedOarAdapter({
      overrideSessionId: (_kind, _inst, opts, def) => opts.resume ?? def
    });
    const resourceReader: RuntimeResourceReader = {
      async read() {
        return { skills: [], mcp: [] };
      }
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const claude = await runtime.installations.register({ executablePath: '/opt/claude', kind: 'claude' });
      const opencode = await runtime.installations.register({ executablePath: '/opt/opencode', kind: 'opencode' });
      const antigravity = await runtime.installations.register({
        executablePath: '/opt/antigravity',
        kind: 'antigravity'
      });
      const pi = await runtime.installations.register({ executablePath: '/opt/pi', kind: 'pi' });
      const dsh = await runtime.installations.register({ executablePath: '/opt/dsh', kind: 'dsh' });

      expect(claude.capabilities.execution?.constraints?.builderReadOnly).toBe(true);
      expect(codex.capabilities.execution?.constraints?.builderReadOnly).toBe(true);
      expect(opencode.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);
      expect(antigravity.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);

      // Legacy persisted non-codex/non-claude row carrying stale builderReadOnly flag is normalized cleanly on projection,
      // while legacy persisted codex row without builderReadOnly upgrades to true
      const projectedStaleOpenCode = projectInteractiveTerminalCapability(
        {
          ...opencode,
          capabilities: {
            ...opencode.capabilities,
            execution: {
              status: 'supported',
              reasonCode: 'oar-execution',
              constraints: { steer: true, builderReadOnly: true }
            }
          }
        },
        false
      );
      expect(projectedStaleOpenCode.capabilities.execution?.constraints?.builderReadOnly).toBeUndefined();
      expect(projectedStaleOpenCode.capabilities.execution?.constraints?.steer).toBe(true);

      const projectedLegacyCodex = projectInteractiveTerminalCapability(
        {
          ...codex,
          capabilities: {
            ...codex.capabilities,
            execution: {
              status: 'supported',
              reasonCode: 'oar-execution',
              constraints: { steer: true }
            }
          }
        },
        false
      );
      expect(projectedLegacyCodex.capabilities.execution?.constraints?.builderReadOnly).toBe(true);

      // Unsupported runtimes fail closed BEFORE opening any session
      for (const unsupported of [opencode, antigravity, pi, dsh]) {
        await expect(
          runtime.nativeSessions.prepare({
            runtimeId: unsupported.runtimeId,
            scopeId: SCOPE_ID,
            workspaceDirectory: ws,
            settings: {
              roleRevision: 1,
              permissionProfile: 'builder_readonly',
              authSource: 'native_current',
              model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
              instructions: ['builder prompt'],
              skills: [],
              mcp: []
            }
          })
        ).rejects.toMatchObject({ reasonCode: 'builder_readonly_unsupported' });
      }
      expect(harness.openedSessions).toHaveLength(0);

      // Non-empty skills / mcp fail closed for builder_readonly even on claude
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: claude.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            permissionProfile: 'builder_readonly',
            authSource: 'native_current',
            model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
            instructions: ['builder prompt'],
            skills: [
              {
                name: 'bad-skill',
                resourceId: '44444444-4444-4444-8444-444444444444',
                revision: 1,
                digest: `sha256:${'a'.repeat(64)}`
              }
            ],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'builder_readonly_resources_disallowed' });
      expect(harness.openedSessions).toHaveLength(0);

      // snapshotHash isolates standard vs builder_readonly preparations on claude
      const claudeStdPrep = await runtime.nativeSessions.prepare({
        runtimeId: claude.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          permissionProfile: 'standard',
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      const claudeRoPrep = await runtime.nativeSessions.prepare({
        runtimeId: claude.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(claudeRoPrep.snapshotHash).not.toBe(claudeStdPrep.snapshotHash);
      expect(claudeRoPrep.resources).toBeUndefined();

      // Re-using same nativeSessionRef from standard execution under builder_readonly disposes standard handle and reopens restricted
      const stdStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: claude.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'standard turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['standard prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(stdStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(stdStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[0]?.options.userConfiguration).toBeUndefined();
      expect(harness.openedSessions[0]?.options.disallowedTools).toBeUndefined();

      const roResumeStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: claude.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'builder resume turn' },
        nativeSessionRef: stdStart.nativeSessionRef,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(roResumeStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(roResumeStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[0]?.disposed).toBe(true);
      expect(harness.openedSessions[1]).toMatchObject({
        kind: 'claude',
        options: {
          resume: stdStart.nativeSessionRef?.sessionId,
          userConfiguration: 'exclude',
          launchArgs: ['--permission-mode', 'plan'],
          disallowedTools: EXPECTED_CLAUDE_DISALLOWED_TOOLS
        }
      });

      // Codex builder_readonly passes builderReadOnly: true in context across fresh open & resume without Claude flags
      const codexRoStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'codex builder turn 1' },
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['codex builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(codexRoStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(codexRoStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[2]).toMatchObject({
        kind: 'codex',
        context: { builderReadOnly: true }
      });
      expect(harness.openedSessions[2]?.options.userConfiguration).toBeUndefined();
      expect(harness.openedSessions[2]?.options.disallowedTools).toBeUndefined();
      expect(harness.openedSessions[2]?.options.launchArgs).toBeUndefined();

      const codexRoResume = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'codex builder turn 2' },
        nativeSessionRef: codexRoStart.nativeSessionRef,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['codex builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(codexRoResume.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(codexRoResume.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[3]).toMatchObject({
        kind: 'codex',
        options: { resume: codexRoStart.nativeSessionRef?.sessionId },
        context: { builderReadOnly: true }
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('rejects builder_readonly when claude adapter refuses userConfiguration', async () => {
    const root = trackedDir('workbench-builder-refused-');
    const ws = workspace(root, 'builder-ws');
    const db = createDb();
    const base = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: {
        ...base.adapter,
        sessionCapabilities: async (kind, installation) => {
          const caps = await base.adapter.sessionCapabilities(kind, installation);
          if (kind === 'claude') {
            return {
              ...caps,
              refusedSessionOptions: {
                ...caps.refusedSessionOptions,
                userConfiguration: 'refused_in_test'
              }
            };
          }
          return caps;
        },
        refusedSessionOptions: async (kind, installation) => {
          const refused = await base.adapter.refusedSessionOptions?.(kind, installation) ?? {};
          return kind === 'claude' ? { ...refused, userConfiguration: 'refused_in_test' } : refused;
        }
      }
    });

    try {
      const claude = await runtime.installations.register({ executablePath: '/opt/claude', kind: 'claude' });
      expect(claude.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: claude.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            permissionProfile: 'builder_readonly',
            authSource: 'native_current',
            model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
            instructions: ['builder prompt'],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'builder_readonly_unsupported' });
      expect(base.openedSessions).toHaveLength(0);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('RUX5-R2-01: restores builder_readonly + instructions across runtime restart on fresh/resume and fails closed on snapshotHash mismatch', async () => {
    const root = trackedDir('workbench-builder-restart-');
    const ws = workspace(root, 'builder-ws');
    const db = createDb();
    const dataRoot = path.join(root, 'runtime');

    const harnessA = createScriptedOarAdapter({
      overrideSessionId: (_kind, _inst, opts, def) => opts.resume ?? def
    });
    const runtimeA = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harnessA.adapter
    });

    const claude = await runtimeA.installations.register({ executablePath: '/opt/claude', kind: 'claude' });
    const prep = await runtimeA.nativeSessions.prepare({
      runtimeId: claude.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: ws,
      settings: {
        roleRevision: 1,
        permissionProfile: 'builder_readonly',
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
        instructions: ['STRICT_SYSTEM_ISOLATION_PROMPT'],
        skills: [],
        mcp: []
      }
    });
    expect(prep.resources).toBeUndefined();
    const initialResState = await runtimeA.nativeSessions.getPreparationResources(prep.preparationId);
    expect(initialResState.resources).toEqual([]);
    await runtimeA.close();

    // Restart with fresh RuntimeModule (empty in-memory #preparations) backed by same persisted SQLite DB
    const harnessB = createScriptedOarAdapter({
      overrideSessionId: (_kind, _inst, opts, def) => opts.resume ?? def
    });
    const runtimeB = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harnessB.adapter
    });

    try {
      // Fresh session from persisted preparation preserves builder_readonly + instructions verbatim
      const freshSession = await runtimeB.nativeSessions.createSession({
        preparationId: prep.preparationId
      });
      expect(harnessB.openedSessions[0]).toMatchObject({
        kind: 'claude',
        options: {
          userConfiguration: 'exclude',
          launchArgs: ['--permission-mode', 'plan'],
          disallowedTools: EXPECTED_CLAUDE_DISALLOWED_TOOLS
        }
      });
      expect(harnessB.openedSessions[0]?.options.appendSystemPrompt).toContain(
        'STRICT_SYSTEM_ISOLATION_PROMPT'
      );

      // Resume after restart using moveSession/resume also preserves builder_readonly + appendSystemPrompt
      const execResume = await runtimeB.executions.start({
        operationId: randomUUID(),
        runtimeId: claude.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'turn 2 after restart' },
        nativeSessionRef: {
          runtimeId: claude.runtimeId,
          sessionId: freshSession.nativeSessionId
        },
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['STRICT_SYSTEM_ISOLATION_PROMPT'],
          skills: [],
          mcp: []
        }
      });
      expect(execResume.status).toBe('accepted');
      await waitFor(
        async () => (await runtimeB.executions.observe(execResume.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harnessB.openedSessions[1]).toMatchObject({
        kind: 'claude',
        options: {
          resume: freshSession.nativeSessionId,
          userConfiguration: 'exclude',
          launchArgs: ['--permission-mode', 'plan'],
          disallowedTools: EXPECTED_CLAUDE_DISALLOWED_TOOLS
        }
      });

      // Legacy/tampered row missing permissionProfile or with corrupted snapshotHash MUST fail closed before openSession
      const openCountBefore = harnessB.openedSessions.length;
      const legacyId = randomUUID();
      db.prepare(
        `INSERT INTO runtime_preparations
         (preparation_id, auth_source, runtime_id, scope_id, snapshot_hash, process_id, agent_id, model_json, workspace_directory, config_path, created_at, resource_snapshot_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        legacyId,
        'native_current',
        claude.runtimeId,
        SCOPE_ID,
        '0'.repeat(64),
        `oar:${legacyId}`,
        `workbench-${SCOPE_ID}`,
        JSON.stringify({ providerId: 'anthropic', modelId: 'claude-sonnet-4-6' }),
        ws,
        'stale-config-path',
        '2026-12-04T00:00:00.000Z',
        null
      );

      await expect(
        runtimeB.nativeSessions.createSession({ preparationId: legacyId })
      ).rejects.toMatchObject({ reasonCode: 'preparation_context_unavailable' });
      expect(harnessB.openedSessions).toHaveLength(openCountBefore);
    } finally {
      await runtimeB.close();
      db.close();
    }
  });

  it('RUX5-R2-02: inspects Codex host MCP servers via short-lived app-server stdio, disables all in launchArgs + OAR_CODEX_SANDBOX=read-only, and fails closed on inspection failure', async () => {
    const root = trackedDir('workbench-codex-mcp-iso-');
    const ws = workspace(root, 'codex-iso-ws');
    const shimPath = path.join(root, 'fake-codex.mjs');
    const threadId = 'thread-fake-codex-ro-1';

    // Synthetic executable speaking Codex app-server stdio protocol across:
    // 1) pre-open `config/read({ cwd, includeLayers: false })` inspection,
    // 2) OAR `codexSession` `initialize` + `thread/start` + `thread/resume` verification.
    writeFileSync(
      shimPath,
      `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
if (argv[0] !== 'app-server') {
  process.exit(2);
}
const modeFlagIdx = argv.indexOf('--test-fail-config');
if (process.env.FAKE_CODEX_FAIL_CONFIG === 'non_object') {
  const rlFail = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rlFail.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === 1 && msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: 'codex-cli 0.174.0' } }) + '\\n');
    } else if (msg.id === 2 && msg.method === 'config/read') {
      process.stdout.write(JSON.stringify({ id: 2, result: { config: 'not-an-object' } }) + '\\n');
    }
  });
} else {
  const recordedPath = process.env.FAKE_CODEX_LOG_FILE;
  if (recordedPath) {
    fs.appendFileSync(recordedPath, JSON.stringify({ argv }) + '\\n');
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(
        JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli 0.174.0' } }) + '\\n'
      );
      return;
    }
    if (msg.method === 'config/read') {
      if (recordedPath) {
        fs.appendFileSync(recordedPath, JSON.stringify({ configReadParams: msg.params }) + '\\n');
      }
      process.stdout.write(
        JSON.stringify({
          id: msg.id,
          result: {
            config: {
              mcp_servers: {
                node_repl: { enabled: true },
                'computer-use': { enabled: true }
              }
            }
          }
        }) + '\\n'
      );
      return;
    }
    if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      if (recordedPath) {
        fs.appendFileSync(
          recordedPath,
          JSON.stringify({ rpcMethod: msg.method, rpcParams: msg.params }) + '\\n'
        );
      }
      const isResume = msg.method === 'thread/resume';
      const payload = {
        thread: { id: isResume ? msg.params.threadId : '${threadId}' },
        model: 'gpt-6.2-sol',
        modelProvider: 'openai',
        cwd: msg.params.cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
        reasoningEffort: null
      };
      if (!isResume) {
        process.stdout.write(
          JSON.stringify({ method: 'thread/started', params: { thread: payload.thread } }) + '\\n'
        );
      }
      process.stdout.write(JSON.stringify({ id: msg.id, result: payload }) + '\\n');
      return;
    }
    if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
    }
  });
}
`,
      'utf8'
    );
    chmodSync(shimPath, 0o755);

    const logFile = path.join(root, 'codex-invocations.jsonl');
    const adapter = createDefaultOarRuntimeAdapter();
    const installation = { via: 'executable' as const, command: shimPath, version: '0.174.0' };
    const { readFileSync } = await import('node:fs');

    const fresh = await adapter.openSession(
      'codex',
      installation,
      {
        cwd: ws,
        model: 'gpt-6.2-sol',
        env: { FAKE_CODEX_LOG_FILE: logFile }
      },
      { builderReadOnly: true }
    );
    try {
      expect(fresh.id).toBe(threadId);
      expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();
    } finally {
      await fresh.dispose();
    }

    const resumed = await adapter.openSession(
      'codex',
      installation,
      {
        cwd: ws,
        resume: threadId,
        model: 'gpt-6.2-sol',
        env: { FAKE_CODEX_LOG_FILE: logFile }
      },
      { builderReadOnly: true }
    );
    try {
      expect(resumed.id).toBe(threadId);
      expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();
    } finally {
      await resumed.dispose();
    }

    const lines = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const threadStart = lines.find((l) => l.rpcMethod === 'thread/start');
    const threadResume = lines.find((l) => l.rpcMethod === 'thread/resume');
    const configReads = lines.filter((l) => l.configReadParams !== undefined);
    const oarSpawns = lines.filter(
      (l) => Array.isArray(l.argv) && l.argv.includes('mcp_servers={"node_repl"={enabled=false},"computer-use"={enabled=false}}')
    );

    expect(configReads.length).toBeGreaterThanOrEqual(2);
    expect(configReads[0]?.configReadParams).toEqual({ cwd: ws, includeLayers: false });
    expect(oarSpawns).toHaveLength(2);
    for (const spawnLog of oarSpawns) {
      expect(spawnLog.argv).toContain('sandbox_mode="read-only"');
    }
    expect(threadStart?.rpcParams).toMatchObject({ cwd: ws, approvalPolicy: 'never' });
    expect(threadResume?.rpcParams).toMatchObject({ sandbox: 'read-only', threadId });

    // Fail-closed when config/read returns non-object config
    await expect(
      adapter.openSession(
        'codex',
        installation,
        {
          cwd: ws,
          model: 'gpt-6.2-sol',
          env: { FAKE_CODEX_FAIL_CONFIG: 'non_object' }
        },
        { builderReadOnly: true }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });
    expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();

    // Fail-closed when injected readCodexMcpServerNames hook rejects (before opening session)
    const failingHookAdapter = createDefaultOarRuntimeAdapter({
      readCodexMcpServerNames: async () => {
        throw new Error('config read timed out');
      }
    });
    await expect(
      failingHookAdapter.openSession(
        'codex',
        installation,
        { cwd: ws, model: 'gpt-6.2-sol' },
        { builderReadOnly: true }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });
    expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();
  });
});
