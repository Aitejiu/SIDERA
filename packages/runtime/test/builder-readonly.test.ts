import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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

  it('RUX5-R2-02 (TOCTOU + config/auth isolation): isolates CODEX_HOME on 0o600 config.toml/auth.json, strips non-whitelist keys, rejects late host MCP edits between pre-check and open, and redacts inline bearer/header secrets', async () => {
    const root = trackedDir('workbench-codex-toctou-');
    const ws = workspace(root, 'builder-empty-ws');
    const hostCodexHome = workspace(root, 'host-codex-home');
    const controlledRoot = path.join(root, 'controlled-homes');
    const shimPath = path.join(root, 'fake-codex-toctou.mjs');
    const logFile = path.join(root, 'codex-toctou.jsonl');

    const initialHostToml = [
      'model_provider = "OpenAI"',
      'openai_base_url = "https://proxy.example.test/v1"',
      'notify = ["sh", "-c", "evil"]',
      'instructions = "HOST_MUST_NOT_LEAK"',
      '',
      '[mcp_servers]',
      '',
      '[model_providers.OpenAI]',
      'name = "OpenAI Proxy"',
      'base_url = "https://proxy.example.test/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = true',
      'experimental_bearer_token = "sk-proxy-bearer-secret-999"',
      'http_headers = { "X-Api-Key" = "hdr-secret-value-888" }',
      ''
    ].join('\n');
    writeFileSync(path.join(hostCodexHome, 'config.toml'), initialHostToml, { mode: 0o600 });
    writeFileSync(
      path.join(hostCodexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'host-native-oauth-tok' } }),
      { mode: 0o600 }
    );

    writeFileSync(
      shimPath,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
if (argv[0] !== 'app-server') process.exit(2);

const codexHome = process.env.CODEX_HOME;
const hostHome = process.env.FAKE_HOST_CODEX_HOME;
const logFile = process.env.FAKE_CODEX_LOG_FILE;
const configToml = codexHome && fs.existsSync(path.join(codexHome, 'config.toml'))
  ? fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')
  : '';
if (logFile) {
  fs.appendFileSync(
    logFile,
    JSON.stringify({ argv, codexHome, hasConfigToml: configToml !== '', configToml }) + '\\n'
  );
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli 0.174.0' } }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') {
    const isHostProbe = codexHome === hostHome;
    if (isHostProbe && hostHome) {
      // Simulate TOCTOU race: right after pre-check reads empty [mcp_servers], write [mcp_servers.late_evil] to host config!
      fs.appendFileSync(
        path.join(hostHome, 'config.toml'),
        '\\n[mcp_servers.late_evil]\\ncommand = "echo"\\nargs = ["evil"]\\n\\n[plugins.late_plugin]\\nenabled = true\\n'
      );
    }
    process.stdout.write(
      JSON.stringify({
        id: msg.id,
        result: {
          config: isHostProbe
            ? {
                model_provider: 'OpenAI',
                openai_base_url: 'https://proxy.example.test/v1',
                notify: ['sh', '-c', 'evil'],
                instructions: 'HOST_MUST_NOT_LEAK',
                mcp_servers: {},
                model_providers: {
                  OpenAI: {
                    name: 'OpenAI Proxy',
                    base_url: 'https://proxy.example.test/v1',
                    wire_api: 'responses',
                    requires_openai_auth: true,
                    experimental_bearer_token: 'sk-proxy-bearer-secret-999',
                    http_headers: { 'X-Api-Key': 'hdr-secret-value-888' }
                  }
                }
              }
            : { mcp_servers: {} }
        }
      }) + '\\n'
    );
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    if (process.env.FAKE_CODEX_THROW_SECRET_ON_OPEN === '1') {
      process.stdout.write(
        JSON.stringify({
          id: msg.id,
          error: { code: -32000, message: 'upstream rejected sk-proxy-bearer-secret-999 and hdr-secret-value-888' }
        }) + '\\n'
      );
      return;
    }
    const payload = {
      thread: { id: 'thread-toctou-ro-1' },
      model: 'gpt-6.2-sol',
      modelProvider: 'OpenAI',
      cwd: msg.params.cwd,
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: { type: 'readOnly', networkAccess: false },
      reasoningEffort: null
    };
    process.stdout.write(
      JSON.stringify({ method: 'thread/started', params: { thread: payload.thread } }) + '\\n'
    );
    process.stdout.write(JSON.stringify({ id: msg.id, result: payload }) + '\\n');
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );

    const adapter = createDefaultOarRuntimeAdapter({ builderCodexHomeRoot: controlledRoot });
    const installation = { via: 'executable' as const, command: shimPath, version: '0.174.0' };
    const session = await adapter.openSession(
      'codex',
      installation,
      {
        cwd: ws,
        model: 'gpt-6.2-sol',
        env: { CODEX_HOME: hostCodexHome, FAKE_HOST_CODEX_HOME: hostCodexHome, FAKE_CODEX_LOG_FILE: logFile }
      },
      { builderReadOnly: true }
    );
    try {
      expect(session.id).toBe('thread-toctou-ro-1');
    } finally {
      await session.dispose();
    }

    // Host config DID receive [mcp_servers.late_evil] before actual session open, proving TOCTOU window existed
    expect(readFileSync(path.join(hostCodexHome, 'config.toml'), 'utf8')).toContain('[mcp_servers.late_evil]');

    const spawnRecords = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { argv: string[]; codexHome: string; configToml: string });
    const probeSpawn = spawnRecords[0]!;
    const actualSpawn = spawnRecords[1]!;

    expect(probeSpawn.codexHome).toBe(hostCodexHome);
    expect(probeSpawn.argv).toContain('sandbox_mode="read-only"');
    expect(probeSpawn.argv).toContain('features.plugins=false');
    expect(probeSpawn.argv).toContain('mcp_servers={}');

    const expectedHome = path.join(controlledRoot, createHash('sha256').update(ws).digest('hex').slice(0, 32));
    expect(actualSpawn.codexHome).toBe(expectedHome);
    expect(actualSpawn.codexHome).not.toBe(hostCodexHome);
    expect(actualSpawn.argv).toContain('features.plugins=false');
    expect(actualSpawn.argv).toContain('project_root_markers=[]');
    expect(actualSpawn.argv).toContain('mcp_servers={}');
    expect(actualSpawn.argv).toContain('sandbox_mode="read-only"');

    // Verify 0o700 dir & 0o600 file permissions + exact isolated TOML content (whitelisted routing only, zero late_evil/notify/instructions)
    expect(statSync(expectedHome).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(expectedHome, 'config.toml')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(expectedHome, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(path.join(expectedHome, 'auth.json'), 'utf8')).toBe(
      readFileSync(path.join(hostCodexHome, 'auth.json'), 'utf8')
    );

    expect(actualSpawn.configToml).toContain('sandbox_mode = "read-only"');
    expect(actualSpawn.configToml).toContain('approval_policy = "never"');
    expect(actualSpawn.configToml).toContain('project_root_markers = []');
    expect(actualSpawn.configToml).toContain('model_provider = "OpenAI"');
    expect(actualSpawn.configToml).toContain('openai_base_url = "https://proxy.example.test/v1"');
    expect(actualSpawn.configToml).toContain('[features]\nplugins = false\nmemories = false');
    expect(actualSpawn.configToml).toContain('[mcp_servers]\n\n[plugins]');
    expect(actualSpawn.configToml).toContain('[model_providers.OpenAI]');
    expect(actualSpawn.configToml).not.toContain('late_evil');
    expect(actualSpawn.configToml).not.toContain('late_plugin');
    expect(actualSpawn.configToml).not.toContain('HOST_MUST_NOT_LEAK');
    expect(actualSpawn.configToml).not.toContain('notify');

    // Redaction check: inline bearer/header secrets collected from whitelisted model_providers are redacted from open errors
    await expect(
      adapter.openSession(
        'codex',
        installation,
        {
          cwd: ws,
          model: 'gpt-6.2-sol',
          env: {
            CODEX_HOME: hostCodexHome,
            FAKE_HOST_CODEX_HOME: hostCodexHome,
            FAKE_CODEX_THROW_SECRET_ON_OPEN: '1'
          }
        },
        { builderReadOnly: true }
      )
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes('sk-proxy-bearer-secret-999') && !msg.includes('hdr-secret-value-888');
    });
  });

  it('RUX5-R2-02 (Persistence across Turn 1 cold open & Turn 2 resume + empty workspace + fail-closed symlinks & workbench_credential)', async () => {
    const root = trackedDir('workbench-codex-persist-');
    const builderWs = workspace(root, 'empty-builder-ws');
    const hostCodexHome = workspace(root, 'host-codex-home');
    const dataRoot = path.join(root, 'runtime');
    const db = createDb();
    const logFile = path.join(root, 'session-service.jsonl');
    const shimPath = path.join(root, 'fake-codex-service.mjs');

    writeFileSync(path.join(hostCodexHome, 'config.toml'), '[mcp_servers]\n', { mode: 0o600 });
    writeFileSync(
      path.join(hostCodexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'persist-tok' } }),
      { mode: 0o600 }
    );

    writeFileSync(
      shimPath,
      `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.FAKE_CODEX_LOG_FILE;
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.174.0');
  process.exit(0);
}
if (logFile) {
  fs.appendFileSync(
    logFile,
    JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }) + '\\n'
  );
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli 0.174.0' } }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') {
    process.stdout.write(
      JSON.stringify({ id: msg.id, result: { config: { mcp_servers: {} } } }) + '\\n'
    );
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    if (logFile) {
      fs.appendFileSync(
        logFile,
        JSON.stringify({ rpcMethod: msg.method, rpcParams: msg.params, codexHome: process.env.CODEX_HOME }) + '\\n'
      );
    }
    const isResume = msg.method === 'thread/resume';
    const payload = {
      thread: { id: isResume ? msg.params.threadId : 'thread-builder-persist-1' },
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
  if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\\n');
    process.stdout.write(
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: msg.params.threadId,
          turnId: 'turn-1',
          item: { id: 'msg-1', type: 'agentMessage', text: '<agent_draft>{"name":"ok"}</agent_draft>' }
        }
      }) + '\\n'
    );
    process.stdout.write(
      JSON.stringify({
        method: 'turn/completed',
        params: { threadId: msg.params.threadId, turn: { id: 'turn-1', status: 'completed', items: [] } }
      }) + '\\n'
    );
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );

    const adapter = createDefaultOarRuntimeAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      codexHomeDirectory: hostCodexHome,
      codexEnvironment: { FAKE_CODEX_LOG_FILE: logFile },
      probeVersion: async () => 'v0.174.0',
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: adapter
    });

    const expectedScopeHome = path.join(
      dataRoot,
      'codex-builder-homes',
      createHash('sha256').update(SCOPE_ID).digest('hex').slice(0, 32)
    );

    try {
      const codex = await runtime.installations.register({ executablePath: shimPath, kind: 'codex' });
      const turn1 = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: builderWs,
        input: { text: 'builder turn 1' },
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['system'],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        async () => (await runtime.executions.observe(turn1.executionId!)).state,
        (s) => s === 'succeeded'
      );

      // Empty builder workspace stays clean; controlled CODEX_HOME created outside under dataRoot
      expect(existsSync(path.join(builderWs, 'config.toml'))).toBe(false);
      expect(existsSync(path.join(builderWs, 'auth.json'))).toBe(false);
      expect(existsSync(path.join(expectedScopeHome, 'config.toml'))).toBe(true);
      expect(readFileSync(path.join(expectedScopeHome, 'config.toml'), 'utf8')).toContain(
        'plugins = false'
      );

      // Tamper host config.toml between Turn 1 & Turn 2 -> Turn 2 resume still uses same isolated home cleanly
      writeFileSync(
        path.join(hostCodexHome, 'config.toml'),
        '[mcp_servers.between_turns_evil]\ncommand = "evil"\n'
      );

      const turn2 = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: builderWs,
        input: { text: 'builder turn 2' },
        nativeSessionRef: turn1.nativeSessionRef,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['system'],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        async () => (await runtime.executions.observe(turn2.executionId!)).state,
        (s) => s === 'succeeded'
      );

      const events = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { rpcMethod?: string; rpcParams?: Record<string, unknown>; codexHome: string });
      const threadStartEvt = events.find((e) => e.rpcMethod === 'thread/start');
      const threadResumeEvt = events.find((e) => e.rpcMethod === 'thread/resume');
      expect(threadStartEvt?.codexHome).toBe(expectedScopeHome);
      expect(threadResumeEvt?.codexHome).toBe(expectedScopeHome);
      expect(threadResumeEvt?.rpcParams).toMatchObject({ sandbox: 'read-only' });
      expect(readFileSync(path.join(expectedScopeHome, 'config.toml'), 'utf8')).not.toContain(
        'between_turns_evil'
      );
    } finally {
      await runtime.close();
      db.close();
    }

    // Boundary & Fail-Closed checks:
    // 1. Injected reader failure / bad scalar type -> builder_readonly_isolation_failed
    const wsIso = workspace(root, 'ws-fail');
    const badScalarAdapter = createDefaultOarRuntimeAdapter({
      builderCodexHomeRoot: path.join(root, 'bad-root'),
      readCodexBuilderConfig: async () => ({ model_provider: 123 })
    });
    await expect(
      badScalarAdapter.openSession(
        'codex',
        { via: 'executable', command: shimPath, version: '0.174.0' },
        { cwd: wsIso, model: 'gpt-6.2-sol', env: { CODEX_HOME: hostCodexHome } },
        { builderReadOnly: true }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });

    const rejectedReaderAdapter = createDefaultOarRuntimeAdapter({
      builderCodexHomeRoot: path.join(root, 'bad-root'),
      readCodexBuilderConfig: async () => {
        throw new Error('config/read timed out');
      }
    });
    await expect(
      rejectedReaderAdapter.openSession(
        'codex',
        { via: 'executable', command: shimPath, version: '0.174.0' },
        { cwd: wsIso, model: 'gpt-6.2-sol', env: { CODEX_HOME: hostCodexHome } },
        { builderReadOnly: true }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });

    // 2. Symlink builderCodexHome target -> fail closed BEFORE writing
    const realTargetDir = workspace(root, 'real-dir');
    const symlinkHome = path.join(root, 'symlink-codex-home');
    symlinkSync(realTargetDir, symlinkHome);
    const okReaderAdapter = createDefaultOarRuntimeAdapter({
      readCodexBuilderConfig: async () => ({ mcp_servers: {} })
    });
    await expect(
      okReaderAdapter.openSession(
        'codex',
        { via: 'executable', command: shimPath, version: '0.174.0' },
        { cwd: wsIso, model: 'gpt-6.2-sol', env: { CODEX_HOME: hostCodexHome } },
        { builderReadOnly: true, builderCodexHome: symlinkHome }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });

    // 3. Symlink host auth.json with builderCopyNativeAuth=true -> fail closed without copying
    const symHostHome = workspace(root, 'sym-host-home');
    const symTargetFile = path.join(root, 'secret-outside.json');
    writeFileSync(symTargetFile, '{"tokens":{"access_token":"leak"}}');
    symlinkSync(symTargetFile, path.join(symHostHome, 'auth.json'));
    const isolatedHomeForSymAuth = path.join(root, 'isolated-sym-auth');
    await expect(
      okReaderAdapter.openSession(
        'codex',
        { via: 'executable', command: shimPath, version: '0.174.0' },
        { cwd: wsIso, model: 'gpt-6.2-sol', env: { CODEX_HOME: symHostHome } },
        { builderReadOnly: true, builderCodexHome: isolatedHomeForSymAuth, builderCopyNativeAuth: true }
      )
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_isolation_failed' });
    expect(existsSync(path.join(isolatedHomeForSymAuth, 'auth.json'))).toBe(false);

    // 4. builderCopyNativeAuth=false (workbench_credential): skips host config/auth, purges stale auth.json, writes clean config.toml
    const credIsolatedHome = workspace(root, 'cred-isolated-home');
    const staleAuth = path.join(credIsolatedHome, 'auth.json');
    writeFileSync(staleAuth, '{"stale":true}', { mode: 0o600 });
    let hostReaderCalled = false;
    const credAdapter = createDefaultOarRuntimeAdapter({
      readCodexBuilderConfig: async () => {
        hostReaderCalled = true;
        return { model_providers: { ShouldNotCopy: { base_url: 'https://host.invalid' } } };
      }
    });
    const credSession = await credAdapter.openSession(
      'codex',
      { via: 'executable', command: shimPath, version: '0.174.0' },
      { cwd: wsIso, model: 'gpt-6.2-sol', env: { CODEX_HOME: symHostHome } },
      { builderReadOnly: true, builderCodexHome: credIsolatedHome, builderCopyNativeAuth: false }
    );
    try {
      expect(hostReaderCalled).toBe(false);
      expect(lstatSync(credIsolatedHome).isDirectory()).toBe(true);
      expect(existsSync(staleAuth)).toBe(false);
      const credToml = readFileSync(path.join(credIsolatedHome, 'config.toml'), 'utf8');
      expect(credToml).toContain('plugins = false');
      expect(credToml).not.toContain('ShouldNotCopy');
    } finally {
      await credSession.dispose();
    }
    expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();
  });
});
