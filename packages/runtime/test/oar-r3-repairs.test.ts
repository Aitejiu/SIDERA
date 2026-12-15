import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

import {
  SessionNotFoundError,
  type ControlOutcome,
  type Event,
  type EventObserver,
  type RawEvent,
  type Session
} from '@botiverse/oar';
import { installedSessionCapabilities } from '@botiverse/oar/capabilities';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import { bottegaRuntime } from '@botiverse/oar/runtimes/bottega';
import { claudeRuntime } from '@botiverse/oar/runtimes/claude';
import { codebuddyRuntime } from '@botiverse/oar/runtimes/codebuddy';
import { codexRuntime } from '@botiverse/oar/runtimes/codex';
import { createCursorRuntime } from '@botiverse/oar/runtimes/cursor';
import { devinRuntime } from '@botiverse/oar/runtimes/devin';
import { dshRuntime } from '@botiverse/oar/runtimes/dsh';
import { factoryRuntime } from '@botiverse/oar/runtimes/factory';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';
import { kimiRuntime } from '@botiverse/oar/runtimes/kimi';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { createPiRuntime } from '@botiverse/oar/runtimes/pi';
import { qoderRuntime } from '@botiverse/oar/runtimes/qoder';
import { qwenRuntime } from '@botiverse/oar/runtimes/qwen';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  defaultMakeFifo,
  LocalOwnerRuntimeAuthorizer,
  runtimeMigrations,
  RuntimeModuleError,
  RuntimeStore,
  upgradeTransitionalOarCapabilities,
  validateMcpDefinition,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeInstallation,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  createScriptedOarAdapter,
  CREDENTIAL_ID,
  PNG_1X1,
  SCOPE_ID,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function trackedDir(prefix: string): string {
  const dir = temporaryDirectory(prefix);
  tempDirs.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  return db;
}

function defaultSecretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: `secret-for-${credentialId}` };
    }
  };
}

function writeExecutableScript(filePath: string, jsBody: string): string {
  writeFileSync(filePath, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

describe('OAR-2 R3 final repairs (R2-01..R2-12)', () => {
  it('R2-01: enforces real thread/resume RPC params.sandbox="read-only" on Codex verification opens while keeping normal opens unattended', async () => {
    const root = trackedDir('workbench-r201-');
    const ws1 = workspace(root, 'ws1');
    const ws2 = workspace(root, 'ws2');
    const codexHome = workspace(root, 'codex-home');
    const rpcLogPath = path.join(root, 'codex-rpc-log.jsonl');
    const db = createDb();

    // Synthetic Codex CLI speaking real OAR app-server JSON-RPC over stdio
    const fakeCodex = writeExecutableScript(
      path.join(root, 'fake-codex'),
      `
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(rpcLogPath)};
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write('codex-cli 0.170.0\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: codex app-server --listen stdio://\\n');
  process.exit(0);
}
fs.appendFileSync(logPath, JSON.stringify({ event: 'spawn', args, sandboxEnv: process.env.OAR_CODEX_SANDBOX ?? null }) + '\\n');
let threadCounter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  fs.appendFileSync(logPath, JSON.stringify({ event: 'rpc', method: msg.method, params: msg.params }) + '\\n');
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli/0.170.0' } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/start') {
    threadCounter += 1;
    const id = 'thr_real_' + threadCounter + '_' + process.pid;
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id }, model: msg.params?.model ?? 'gpt-5' }
    }) + '\\n');
    return;
  }
  if (msg.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id: msg.params.threadId }, model: msg.params?.model ?? 'gpt-5' }
    }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') { process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n'); return; }
  process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
});
rl.on('close', () => process.exit(0));
`
    );

    const prevHostSandbox = process.env.OAR_CODEX_SANDBOX;
    delete process.env.OAR_CODEX_SANDBOX;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: codexHome,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: createDefaultOarRuntimeAdapter()
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: fakeCodex,
        kind: 'codex'
      });

      // 1. Normal coding session open
      const prep1 = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws1,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const session1 = await runtime.nativeSessions.createSession({
        preparationId: prep1.preparationId
      });

      // 2. Verification-only open during moveSessionForAttempt -> MUST send sandbox: "read-only" on thread/resume RPC
      const moved = await runtime.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: session1.nativeSessionId },
        ws2,
        randomUUID()
      );
      expect(moved.status).toBe('confirmed');
      // Host process env must be cleanly restored synchronously after verification open
      expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();

      // 3. Subsequent normal coding session open MUST remain unattended (danger-full-access)
      const prep2 = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws2,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prep2.preparationId });

      const entries = readFileSync(rpcLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      const threadStarts = entries.filter((e) => e.event === 'rpc' && e.method === 'thread/start');
      const threadResumes = entries.filter((e) => e.event === 'rpc' && e.method === 'thread/resume');
      const spawns = entries.filter((e) => e.event === 'spawn');

      expect(threadStarts).toHaveLength(2);
      expect((spawns[0]!.args as string[]).join(' ')).toContain('sandbox_mode="danger-full-access"');
      expect((spawns[2]!.args as string[]).join(' ')).toContain('sandbox_mode="danger-full-access"');
      expect((threadStarts[0]!.params as Record<string, unknown>).sandbox).not.toBe('read-only');
      expect((threadStarts[1]!.params as Record<string, unknown>).sandbox).not.toBe('read-only');

      expect(threadResumes).toHaveLength(1);
      expect((threadResumes[0]!.params as Record<string, unknown>).sandbox).toBe('read-only');
      expect((threadResumes[0]!.params as Record<string, unknown>).cwd).toBe(ws2);
      expect((spawns[1]!.args as string[]).join(' ')).toContain('sandbox_mode="read-only"');
    } finally {
      if (prevHostSandbox !== undefined) process.env.OAR_CODEX_SANDBOX = prevHostSandbox;
      else delete process.env.OAR_CODEX_SANDBOX;
      await runtime.close();
      db.close();
    }
  });

  it('R2-02: enforces strict zero-file-fallback FIFO handoff for Claude/Qoder MCP secrets on openSession', async () => {
    const root = trackedDir('workbench-r202-');
    const ws = workspace(root, 'project');
    const claudeConfig = workspace(root, 'claude-config');
    const spawnMarker = path.join(root, 'claude-spawned.json');
    const db1 = createDb();
    const db2 = createDb();

    const mcpResId = randomUUID();
    const mcpCredId = randomUUID();
    const mcpSecretValue = 'Bearer super-secret-fifo-token-9999';
    const validatedMcp = validateMcpDefinition({
      format: 'sidera-mcp-v1',
      transport: 'http',
      url: 'https://mcp.example.invalid/rpc',
      headers: {
        Authorization: { kind: 'secret', credentialId: mcpCredId }
      },
      enabled: true
    });

    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, sel) {
        return {
          skills: [],
          mcp: sel.mcp.map((pin) => ({ pin, definition: validatedMcp }))
        };
      }
    };
    const secretReader: RuntimeSecretReader = {
      async read(_ctx, credentialId) {
        return { credentialId, version: 1, value: mcpSecretValue };
      }
    };

    const fakeClaude = writeExecutableScript(
      path.join(root, 'fake-claude'),
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.322 (Claude Code)\\n');
  process.exit(0);
}
const idx = args.indexOf('--mcp-config');
const mcpPath = idx >= 0 ? args[idx + 1] : null;
const isFifo = mcpPath ? fs.lstatSync(mcpPath).isFIFO() : false;
const content = mcpPath ? fs.readFileSync(mcpPath, 'utf8') : null;
fs.writeFileSync(${JSON.stringify(spawnMarker)}, JSON.stringify({ mcpPath, isFifo, content }));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
`
    );

    const fakeQoder = writeExecutableScript(
      path.join(root, 'fake-qoder'),
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.2.0\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: qodercli [options]\\nQoder CLI\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(spawnMarker)}, JSON.stringify({ qoderSpawned: true, args }));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
`
    );

    // Case (a): prepare() preflight passes, then makeFifo fails during openSession ->
    // MUST throw mcp_credentials_unsupported, NEVER spawn claude, ZERO regular files created!
    const failingAdapter = createDefaultOarRuntimeAdapter({
      makeFifo: async () => false
    });
    const runtimeFail = createRuntimeModule({
      database: db1 as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-fail'),
      claudeConfigDirectory: claudeConfig,
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: failingAdapter,
      probeFifoAvailable: async () => true
    });

    try {
      const claude = await runtimeFail.installations.register({
        executablePath: fakeClaude,
        kind: 'claude'
      });
      const prep = await runtimeFail.nativeSessions.prepare({
        runtimeId: claude.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'secret-http',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              credentialIds: [mcpCredId],
              enabled: true
            }
          ]
        }
      });

      await expect(
        runtimeFail.nativeSessions.createSession({ preparationId: prep.preparationId })
      ).rejects.toMatchObject({ reasonCode: 'mcp_credentials_unsupported' });
      expect(existsSync(spawnMarker)).toBe(false);

      // Same strict FIFO fail-closed check for Qoder (never falls back to regular file)
      const qoder = await runtimeFail.installations.register({
        executablePath: fakeQoder,
        kind: 'qoder'
      });
      const qoderPrep = await runtimeFail.nativeSessions.prepare({
        runtimeId: qoder.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'qoder', modelId: 'qoder-1' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'secret-http',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              credentialIds: [mcpCredId],
              enabled: true
            }
          ]
        }
      });
      await expect(
        runtimeFail.nativeSessions.createSession({ preparationId: qoderPrep.preparationId })
      ).rejects.toMatchObject({ reasonCode: 'mcp_credentials_unsupported' });
      expect(existsSync(spawnMarker)).toBe(false);
    } finally {
      await runtimeFail.close();
      db1.close();
    }

    // Case (b): Real POSIX FIFO handoff delivers secret JSON through a verified FIFO and cleans up on close()
    const createdFifoDirs: string[] = [];
    const trackingAdapter = createDefaultOarRuntimeAdapter({
      makeFifo: async (filePath) => {
        createdFifoDirs.push(path.dirname(filePath));
        return defaultMakeFifo(filePath);
      }
    });
    const runtimeOk = createRuntimeModule({
      database: db2 as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-ok'),
      claudeConfigDirectory: claudeConfig,
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: trackingAdapter
    });

    try {
      const claude = await runtimeOk.installations.register({
        executablePath: fakeClaude,
        kind: 'claude'
      });
      const prep = await runtimeOk.nativeSessions.prepare({
        runtimeId: claude.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'secret-http',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              credentialIds: [mcpCredId],
              enabled: true
            }
          ]
        }
      });

      await runtimeOk.nativeSessions.createSession({ preparationId: prep.preparationId });
      await waitFor(() => existsSync(spawnMarker), (ok) => ok);

      const observed = JSON.parse(readFileSync(spawnMarker, 'utf8')) as {
        mcpPath: string;
        isFifo: boolean;
        content: string;
      };
      expect(observed.isFifo).toBe(true);
      const parsedDoc = JSON.parse(observed.content) as {
        mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>;
      };
      expect(parsedDoc.mcpServers['secret-http']).toEqual({
        type: 'http',
        url: 'https://mcp.example.invalid/rpc',
        headers: { Authorization: mcpSecretValue }
      });

      await runtimeOk.close();
      expect(createdFifoDirs.length).toBeGreaterThanOrEqual(1);
      for (const dir of createdFifoDirs) {
        expect(existsSync(dir)).toBe(false);
      }
    } finally {
      await runtimeOk.close();
      db2.close();
    }
  });

  it('R2-03: authorizes pending move targetDirectory before opening verification session in reconcileSession and verifyMove', async () => {
    const root = trackedDir('workbench-r203-');
    const ws1 = workspace(root, 'ws1');
    const ws2 = workspace(root, 'ws2');
    const db = createDb();

    let denyTarget = false;
    const authorizer: RuntimeAuthorizer = {
      authorize(_action, ctx) {
        if (
          denyTarget &&
          (ctx.workspaceDirectory === ws2 || ctx.targetDirectory === ws2)
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Target workspace denied by headless host policy.',
            'target_workspace_denied'
          );
        }
      }
    };

    let transientMove = false;
    const harness = createScriptedOarAdapter({
      overrideSessionId: (_k, _i, opts, def) => opts.resume ?? def,
      beforeOpenSession: (_k, _i, opts) => {
        if (transientMove && opts.resume !== undefined && opts.cwd === ws2) {
          throw new Error('transient timeout');
        }
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer,
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws1,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const session = await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      const attemptId = randomUUID();
      transientMove = true;
      const moveRes = await runtime.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        ws2,
        attemptId
      );
      expect(moveRes.status).toBe('unresolved');

      // Now headless host denies ws2: reconcileSession and verifySessionMove MUST fail BEFORE any openSession!
      transientMove = false;
      denyTarget = true;
      const opensBefore = harness.openedSessions.length;

      await expect(
        runtime.nativeSessions.reconcileSession({
          runtimeId: codex.runtimeId,
          sessionId: session.nativeSessionId
        })
      ).rejects.toMatchObject({ reasonCode: 'target_workspace_denied' });

      await expect(
        runtime.executions.verifySessionMove({
          reference: { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
          attemptId,
          fromDirectory: ws1,
          targetDirectory: ws2
        })
      ).rejects.toMatchObject({ reasonCode: 'target_workspace_denied' });

      expect(harness.openedSessions.length).toBe(opensBefore);
      denyTarget = false;
      expect(
        (await runtime.nativeSessions.getSession({
          runtimeId: codex.runtimeId,
          sessionId: session.nativeSessionId
        })).directory
      ).toBe(ws1);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-04: atomically clears legacy kind="move" session claim when rejecting a pending move so executions.start succeeds immediately', async () => {
    const root = trackedDir('workbench-r204-');
    const ws1 = workspace(root, 'ws1');
    const ws2 = workspace(root, 'ws2');
    const db = createDb();

    const harness = createScriptedOarAdapter({
      overrideSessionId: (_k, _i, opts, def) => opts.resume ?? def,
      beforeOpenSession: (_k, _i, opts) => {
        if (opts.resume !== undefined && opts.cwd === ws2) {
          throw new SessionNotFoundError(opts.resume, 'missing at target', {
            method: 'thread/resume',
            native: {}
          });
        }
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws1,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const session = await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      const reservationId = randomUUID();
      const attemptId = randomUUID();

      // Seed both pending move AND legacy OAR-1 `kind='move'` claim bound to the same reservationId
      db.prepare(
        `INSERT INTO runtime_session_moves
         (native_session_id, runtime_id, scope_id, from_directory, target_directory,
          reservation_id, attempt_id, state, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z')`
      ).run(session.nativeSessionId, codex.runtimeId, SCOPE_ID, ws1, ws2, reservationId, attemptId);
      db.prepare(
        `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, 'move', '2026-12-03T00:00:00.000Z')`
      ).run(session.nativeSessionId, reservationId);

      // Verify move converges to rejected and atomically clears BOTH rows
      const verifyRes = await runtime.executions.verifySessionMove({
        reference: { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        attemptId,
        fromDirectory: ws1,
        targetDirectory: ws2
      });
      expect(verifyRes.status).toBe('rejected');

      expect(
        db.prepare('SELECT COUNT(*) AS c FROM runtime_session_moves WHERE native_session_id = ?').get(session.nativeSessionId)
      ).toEqual({ c: 0 });
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM runtime_session_claims WHERE native_session_id = ?').get(session.nativeSessionId)
      ).toEqual({ c: 0 });

      // Subsequent start on the session immediately acquires the claim and succeeds
      const started = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws1,
        nativeSessionRef: { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        input: { text: 'runs after rejected legacy move' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(started.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(started.executionId!),
        (s) => s.state === 'succeeded'
      );
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-05: synchronous tryRecordExecutionDispatchIntent closes the final microtask gap so an interrupt right after image write prevents prompt dispatch', async () => {
    const root = trackedDir('workbench-r205-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let enteredOpen!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      enteredOpen = resolve;
    });
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });

    const harness = createScriptedOarAdapter({
      beforeOpenSession: async () => {
        enteredOpen();
        await openGate;
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const opId = randomUUID();
      const startPromise = runtime.executions.start({
        operationId: opId,
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: {
          text: 'interrupted right before sync dispatch gate',
          images: [{ mimeType: 'image/png', data: PNG_1X1 }]
        },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });

      await openEntered;
      const execRow = db
        .prepare('SELECT execution_id FROM runtime_executions WHERE operation_id = ?')
        .get(opId) as { execution_id: string };

      // Interrupt right as openSession resolves
      releaseOpen();
      const stopReceipt = await runtime.executions.interrupt(execRow.execution_id, randomUUID());
      expect(stopReceipt.status).toBe('stopped');

      const startReceipt = await startPromise;
      expect(startReceipt).toMatchObject({
        operationId: opId,
        status: 'rejected',
        reasonCode: 'interrupted_before_dispatch'
      });

      const persisted = db
        .prepare('SELECT state, native_input_id FROM runtime_executions WHERE execution_id = ?')
        .get(execRow.execution_id) as { state: string; native_input_id: string | null };
      expect(persisted.state).toBe('interrupted');
      expect(persisted.native_input_id).toBeNull();
      expect(harness.inputs).toHaveLength(0);
    } finally {
      releaseOpen();
      await runtime.close();
      db.close();
    }
  });

  it('R2-06: stores interrupt receipts in dedicated runtime_interrupt_operations, hides them from getOperation, enforces auth & cross-table operation_conflict', async () => {
    const root = trackedDir('workbench-r206-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let denyInterrupt = false;
    const authorizer: RuntimeAuthorizer = {
      authorize(action) {
        if (denyInterrupt && action === 'execution.interrupt') {
          throw new RuntimeModuleError('runtime_unavailable', 'denied', 'interrupt_denied');
        }
      }
    };

    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer,
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const turn = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'hello' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        () => runtime.executions.observe(turn.executionId!),
        (s) => s.state === 'succeeded'
      );

      const interruptOpId = randomUUID();
      const firstStop = await runtime.executions.interrupt(turn.executionId!, interruptOpId);
      expect(firstStop).toEqual({ operationId: interruptOpId, status: 'stopped' });

      // (a) Replay succeeds when authorized, and still enforces execution.interrupt authorizer
      expect(await runtime.executions.interrupt(turn.executionId!, interruptOpId)).toEqual(firstStop);
      denyInterrupt = true;
      await expect(
        runtime.executions.interrupt(turn.executionId!, interruptOpId)
      ).rejects.toMatchObject({ reasonCode: 'interrupt_denied' });
      denyInterrupt = false;

      // (b) Interrupt receipt is stored in runtime_interrupt_operations (NOT runtime_operations)
      // and executions.getOperation(interruptOpId) rejects with operation_not_found
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM runtime_interrupt_operations WHERE operation_id = ?').get(interruptOpId)
      ).toEqual({ c: 1 });
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM runtime_operations WHERE operation_id = ?').get(interruptOpId)
      ).toEqual({ c: 0 });
      await expect(runtime.executions.getOperation(interruptOpId)).rejects.toMatchObject({
        reasonCode: 'operation_not_found'
      });

      // (c) Reusing interruptOpId on executions.start returns rejected / operation_conflict
      const startConflict = await runtime.executions.start({
        operationId: interruptOpId,
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'reuse interrupt op id for start' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(startConflict).toMatchObject({
        operationId: interruptOpId,
        status: 'rejected',
        reasonCode: 'operation_conflict'
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-07: clears native_input_id on definite busy rejection so same-operationId retry succeeds, while retaining intent & claim on post-send runtime_exited rejection', async () => {
    const root = trackedDir('workbench-r207-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let promptMode: 'busy' | 'ok' | 'runtime_exited' = 'busy';
    const harness = createScriptedOarAdapter({
      onPrompt: async (_input, _opts, _sid, basePrompt) => {
        if (promptMode === 'busy') {
          return {
            kind: 'rejected',
            code: 'busy',
            reason: 'Session currently busy',
            requestId: 'req-busy',
            seq: 1,
            receivedAt: new Date().toISOString()
          } as unknown as ControlOutcome;
        }
        if (promptMode === 'runtime_exited') {
          return {
            kind: 'rejected',
            code: 'runtime_exited',
            reason: 'Child exited after RPC write',
            requestId: 'req-exited',
            seq: 2,
            receivedAt: new Date().toISOString()
          } as unknown as ControlOutcome;
        }
        return basePrompt();
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const retryOpId = randomUUID();
      const baseReq = {
        operationId: retryOpId,
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'retryable after busy' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current' as const,
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      };

      // (a) Definite busy rejection clears native_input_id & releases claim -> retry with SAME operationId succeeds!
      const busyReceipt = await runtime.executions.start(baseReq);
      expect(busyReceipt).toMatchObject({
        operationId: retryOpId,
        status: 'busy',
        reasonCode: 'session_busy'
      });
      const afterBusyRow = db
        .prepare('SELECT state, native_input_id, claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(busyReceipt.executionId!) as { state: string; native_input_id: string | null; claim_active: number };
      expect(afterBusyRow).toEqual({ state: 'failed', native_input_id: null, claim_active: 0 });

      promptMode = 'ok';
      const retried = await runtime.executions.start(baseReq);
      expect(retried).toMatchObject({
        operationId: retryOpId,
        executionId: busyReceipt.executionId!,
        status: 'accepted'
      });
      await waitFor(
        () => runtime.executions.observe(retried.executionId!),
        (s) => s.state === 'succeeded'
      );

      // (b) Post-send runtime_exited rejection MUST settle unknown / dispatch_outcome_unknown and keep intent & claim!
      promptMode = 'runtime_exited';
      const uncertainOp = randomUUID();
      const uncertain = await runtime.executions.start({
        ...baseReq,
        operationId: uncertainOp,
        nativeSessionRef: retried.nativeSessionRef!,
        input: { text: 'sent right before exit' }
      });
      expect(uncertain).toMatchObject({
        operationId: uncertainOp,
        status: 'unknown',
        reasonCode: 'dispatch_outcome_unknown'
      });
      const uncertainRow = db
        .prepare('SELECT state, reason_code, native_input_id, claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(uncertain.executionId!) as {
        state: string;
        reason_code: string;
        native_input_id: string | null;
        claim_active: number;
      };
      expect(uncertainRow.state).toBe('unknown');
      expect(uncertainRow.reason_code).toBe('dispatch_outcome_unknown');
      expect(uncertainRow.native_input_id).toBeTruthy();
      expect(uncertainRow.claim_active).toBe(1);
      expect(
        db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(retried.nativeSessionRef!.sessionId)
      ).toEqual({ claim_id: uncertain.executionId!, kind: 'execution' });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-08: recoverExecution never aborts a running predecessor of a queued input (withdraws when supported, refuses safely otherwise)', async () => {
    const root = trackedDir('workbench-r208-');
    const ws = workspace(root, 'project');

    for (const supportWithdraw of [false, true]) {
      const db = createDb();
      let abortCalls = 0;
      const withdrawnIds: string[] = [];
      let seq = 5;

      const harness = createScriptedOarAdapter({
        wrapSession: (base) => {
          const wrapped: Session = {
            ...base,
            status: () => ({
              seq,
              value: { kind: 'running', phase: 'thinking', sinceSeq: 1 }
            }),
            records: () => [] as RawEvent[],
            events: () => () => undefined,
            queue: async () => ({
              kind: 'accepted',
              requestId: 'req-q',
              seq: ++seq,
              receivedAt: new Date().toISOString()
            }) as unknown as ControlOutcome,
            abort: async () => {
              abortCalls += 1;
              return base.abort();
            },
            ...(supportWithdraw
              ? {
                  withdraw: async (inputId: string) => {
                    withdrawnIds.push(inputId);
                    return {
                      kind: 'accepted',
                      requestId: 'req-w',
                      seq: ++seq,
                      receivedAt: new Date().toISOString()
                    } as unknown as ControlOutcome;
                  }
                }
              : { withdraw: undefined })
          };
          return wrapped;
        }
      });

      const runtime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, `runtime-${String(supportWithdraw)}`),
        secretReader: defaultSecretReader(),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter
      });

      try {
        const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
        const queued = await runtime.executions.start({
          operationId: randomUUID(),
          runtimeId: codex.runtimeId,
          workspaceDirectory: ws,
          input: { text: 'queued behind native predecessor', delivery: 'queue' },
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-5' },
            instructions: [],
            skills: [],
            mcp: []
          }
        });
        expect(queued.status).toBe('accepted');

        // Transition execution to `unknown` so recoverExecution runs while predecessor is still running
        db.prepare(
          `UPDATE runtime_executions SET state = 'unknown', reason_code = 'reconcile_native_unavailable'
           WHERE execution_id = ?`
        ).run(queued.executionId!);

        const recovery = await runtime.executions.recoverExecution(queued.executionId!, {
          operationId: randomUUID(),
          intent: 'cancel'
        });

        expect(abortCalls).toBe(0);
        if (supportWithdraw) {
          expect(recovery.status).toBe('resolved');
          expect(recovery.snapshot?.state).toBe('interrupted');
          expect(recovery.snapshot?.reasonCode).toBe('recovered_withdrawn');
          expect(withdrawnIds).toHaveLength(1);
        } else {
          expect(recovery).toMatchObject({
            status: 'rejected',
            reasonCode: 'recovery_target_not_active'
          });
        }
      } finally {
        await runtime.close();
        db.close();
      }
    }
  });

  it('R2-09: reports runtime_release_incomplete on hanging openSession or hanging prompt, persisting unknown/runtime_closed before close() returns', async () => {
    const root = trackedDir('workbench-r209-');
    const ws = workspace(root, 'project');

    // Part A: Hanging underlying openSession inside real DefaultOarRuntimeAdapter
    const dbA = createDb();
    const codexHome = workspace(root, 'codex-hang');
    const hangingCodex = writeExecutableScript(
      path.join(root, 'hanging-codex'),
      `
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write('codex-cli 0.170.0\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('Usage: codex app-server --listen stdio://\\n');
  process.exit(0);
}
// Deliberately never answer initialize so runtime.session() hangs past shutdown timeout;
// self-exit after 1500ms so no orphan test child lingers.
setTimeout(() => process.exit(0), 1500);
process.stdin.resume();
`
    );

    const runtimeA = createRuntimeModule({
      database: dbA as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-a'),
      codexHomeDirectory: codexHome,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: createDefaultOarRuntimeAdapter(),
      terminationTimeoutMs: 80
    });

    try {
      const codex = await runtimeA.installations.register({ executablePath: hangingCodex, kind: 'codex' });
      const prep = await runtimeA.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const createSettled = runtimeA.nativeSessions
        .createSession({ preparationId: prep.preparationId })
        .catch((error: unknown) => error);
      // Allow child process to spawn
      await new Promise((resolve) => setTimeout(resolve, 60));

      await expect(runtimeA.close()).rejects.toMatchObject({
        reasonCode: 'runtime_release_incomplete'
      });
      expect(await createSettled).toMatchObject({ reasonCode: 'runtime_closed' });
    } finally {
      dbA.close();
    }

    // Part B: Hanging live.session.prompt during runtime.close() ->
    // close() rejects with runtime_release_incomplete AND SQLite ALREADY has unknown/runtime_closed persisted!
    const dbB = createDb();
    let enteredPrompt!: () => void;
    const promptEntered = new Promise<void>((resolve) => {
      enteredPrompt = resolve;
    });
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const harnessB = createScriptedOarAdapter({
      onPrompt: async (_i, _o, _s, basePrompt) => {
        enteredPrompt();
        await promptGate;
        return basePrompt();
      }
    });
    const runtimeB = createRuntimeModule({
      database: dbB as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-b'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harnessB.adapter,
      terminationTimeoutMs: 60
    });

    const codexB = await runtimeB.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
    const opB = randomUUID();
    const startB = runtimeB.executions.start({
      operationId: opB,
      runtimeId: codexB.runtimeId,
      workspaceDirectory: ws,
      input: { text: 'hangs during close' },
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5' },
        instructions: [],
        skills: [],
        mcp: []
      }
    });
    await promptEntered;

    await expect(runtimeB.close()).rejects.toMatchObject({
      reasonCode: 'runtime_release_incomplete'
    });

    // At the exact moment close() rejected, SQLite ALREADY holds unknown/runtime_closed + preserved claim!
    const opRow = dbB
      .prepare('SELECT status, receipt_json FROM runtime_operations WHERE operation_id = ?')
      .get(opB) as { status: string; receipt_json: string };
    expect(opRow.status).toBe('unknown');
    expect(JSON.parse(opRow.receipt_json)).toMatchObject({
      operationId: opB,
      status: 'unknown',
      reasonCode: 'runtime_closed'
    });
    const execRow = dbB
      .prepare('SELECT state, reason_code, claim_active FROM runtime_executions WHERE operation_id = ?')
      .get(opB) as { state: string; reason_code: string; claim_active: number };
    expect(execRow).toEqual({
      state: 'unknown',
      reason_code: 'runtime_closed',
      claim_active: 1
    });

    // Closing DB and resolving the hanging prompt afterwards must NOT throw unhandled errors
    dbB.close();
    releasePrompt();
    const lateReceipt = await startB;
    expect(lateReceipt).toMatchObject({
      operationId: opB,
      status: 'unknown',
      reasonCode: 'runtime_closed'
    });
  });

  it('R2-10: persists updated auth_source on successful resume rebind so subsequent same-authSource SessionNotFoundError settles session_resume_not_found', async () => {
    const root = trackedDir('workbench-r210-');
    const ws = workspace(root, 'project');
    const codexHome = workspace(root, 'codex-home');
    const db = createDb();

    let failResume = false;
    const harness = createScriptedOarAdapter({
      overrideSessionId: (_k, _i, opts, def) => opts.resume ?? def,
      beforeOpenSession: (_k, _i, opts) => {
        if (failResume && opts.resume !== undefined) {
          throw new SessionNotFoundError(opts.resume, 'gone after auth switch', {
            method: 'thread/resume',
            native: {}
          });
        }
      }
    });

    const runtime1 = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      codexHomeDirectory: codexHome,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    let runtime2: ReturnType<typeof createRuntimeModule> | undefined;
    try {
      const codex = await runtime1.installations.register({ executablePath: '/opt/codex', kind: 'codex' });

      // Turn 1: native_current
      const turn1 = await runtime1.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'turn 1 native' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        () => runtime1.executions.observe(turn1.executionId!),
        (s) => s.state === 'succeeded'
      );
      const ref = turn1.nativeSessionRef!;

      // Turn 2: switch to workbench_credential and resume successfully -> updates runtime_sessions.auth_source!
      const turn2 = await runtime1.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: ref,
        input: { text: 'turn 2 credential' },
        settings: {
          roleRevision: 2,
          scopeId: SCOPE_ID,
          authSource: 'workbench_credential',
          credentialIds: [CREDENTIAL_ID],
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        () => runtime1.executions.observe(turn2.executionId!),
        (s) => s.state === 'succeeded'
      );
      const boundRow = db
        .prepare('SELECT auth_source FROM runtime_sessions WHERE native_session_id = ?')
        .get(ref.sessionId) as { auth_source: string };
      expect(boundRow.auth_source).toBe('workbench_credential');
      await runtime1.close();

      // Turn 3: restart under the SAME workbench_credential; SessionNotFoundError settles session_resume_not_found!
      failResume = true;
      runtime2 = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime'),
        codexHomeDirectory: codexHome,
        secretReader: defaultSecretReader(),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter
      });
      const missing = await runtime2.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: ref,
        input: { text: 'turn 3 missing under same workbench_credential' },
        settings: {
          roleRevision: 2,
          scopeId: SCOPE_ID,
          authSource: 'workbench_credential',
          credentialIds: [CREDENTIAL_ID],
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(missing).toMatchObject({
        status: 'rejected',
        reasonCode: 'session_resume_not_found'
      });
    } finally {
      await runtime2?.close();
      await runtime1.close();
      db.close();
    }
  });

  it('R2-11: separates inspectedAt from observedAt and immediately invalidates live status when handle exits', async () => {
    const root = trackedDir('workbench-r211-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const mcpResId = randomUUID();
    const validatedMcp = validateMcpDefinition({
      format: 'sidera-mcp-v1',
      transport: 'http',
      url: 'https://docs.example.invalid/mcp',
      enabled: true
    });
    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, sel) {
        return { skills: [], mcp: sel.mcp.map((pin) => ({ pin, definition: validatedMcp })) };
      }
    };

    const observers: EventObserver[] = [];
    const harness = createScriptedOarAdapter({
      wrapSession: (base) => ({
        ...base,
        events: (obs, opts) => {
          observers.push(obs);
          return base.events(obs, opts);
        }
      })
    });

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
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'docs-http',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              enabled: true
            }
          ]
        }
      });

      // Stage 1: Before any session opens -> status: unverified, inspectedAt set, observedAt OMITTED!
      const beforeOpen = await runtime.nativeSessions.getPreparationResources(prep.preparationId);
      expect(beforeOpen.status).toBe('unverified');
      expect(beforeOpen.verified).toBe(true);
      expect(beforeOpen.inspectedAt).toBeTruthy();
      expect(beforeOpen.observedAt).toBeUndefined();
      expect(beforeOpen.resources[0]).toMatchObject({
        status: 'not_reported',
        observed: false,
        verified: true
      });
      expect(beforeOpen.resources[0]?.observedAt).toBeUndefined();

      // Stage 2: Open session & emit mcp_server_startup(ready) -> status: ready + real observedAt!
      const created = await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      for (const obs of observers) {
        obs({
          kind: 'mcp_server_startup',
          server: 'docs-http',
          status: 'ready',
          sessionId: created.nativeSessionId,
          agentPath: [],
          seq: 1,
          receivedAt: new Date().toISOString()
        } as unknown as Event);
      }
      const whileLive = await runtime.nativeSessions.getPreparationResources(prep.preparationId);
      expect(whileLive.status).toBe('ready');
      expect(whileLive.verified).toBe(true);
      expect(whileLive.inspectedAt).toBeTruthy();
      expect(whileLive.observedAt).toBeTruthy();
      expect(whileLive.resources[0]).toMatchObject({
        status: 'available',
        observed: true,
        verified: true
      });
      expect(whileLive.resources[0]?.observedAt).toBeTruthy();

      // Stage 3: Handle emits exited -> immediately invalidated to unavailable with NO observedAt!
      for (const obs of observers) {
        obs({
          kind: 'exited',
          code: 0,
          sessionId: created.nativeSessionId,
          agentPath: [],
          seq: 2,
          receivedAt: new Date().toISOString()
        } as unknown as Event);
      }
      const afterExit = await runtime.nativeSessions.getPreparationResources(prep.preparationId);
      expect(afterExit.status).toBe('unavailable');
      expect(afterExit.verified).toBe(false);
      expect(afterExit.inspectedAt).toBeTruthy();
      expect(afterExit.observedAt).toBeUndefined();
      expect(afterExit.resources[0]).toMatchObject({
        status: 'unavailable',
        observed: false,
        verified: false,
        reasonCode: 'preparation_process_unavailable'
      });
      expect(afterExit.resources[0]?.observedAt).toBeUndefined();
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-12: upgrades persisted oar_session_pending_cutover rows via pinned OAR capability declarations across all 14 CLI runtimes (incl. opencode v1/v2) and cursor', () => {
    const cases: Array<{
      readonly kind: string;
      readonly version: string;
      readonly runtime: Parameters<typeof installedSessionCapabilities>[0];
    }> = [
      { kind: 'opencode', version: '1.19.0', runtime: opencodeRuntime },
      { kind: 'opencode', version: '2.4.3', runtime: opencodeRuntime },
      { kind: 'codex', version: '0.170.0', runtime: codexRuntime },
      { kind: 'claude', version: '2.1.322', runtime: claudeRuntime },
      {
        kind: 'pi',
        version: '1.5.2',
        runtime: createPiRuntime({
          execution: 'subprocess',
          command: '/opt/pi',
          projectTrusted: false,
          allowProjectPackageInstall: false
        })
      },
      { kind: 'antigravity', version: '1.6.0', runtime: antigravityRuntime },
      { kind: 'kimi', version: '1.0.0', runtime: kimiRuntime },
      { kind: 'grok', version: '1.0.0', runtime: grokRuntime },
      { kind: 'qwen', version: '1.0.0', runtime: qwenRuntime },
      { kind: 'dsh', version: '1.0.0', runtime: dshRuntime },
      { kind: 'factory', version: '1.0.0', runtime: factoryRuntime },
      { kind: 'qoder', version: '1.2.0', runtime: qoderRuntime },
      { kind: 'codebuddy', version: '1.0.0', runtime: codebuddyRuntime },
      { kind: 'devin', version: '1.0.0', runtime: devinRuntime },
      { kind: 'bottega', version: '0.3.0', runtime: bottegaRuntime },
      {
        kind: 'cursor',
        version: '1.5.3',
        runtime: createCursorRuntime({ execution: 'subprocess', sdkModule: '@cursor/sdk' })
      }
    ];

    for (const item of cases) {
      const executablePath = `/opt/${item.kind}`;
      const expectedCaps = installedSessionCapabilities(item.runtime, {
        kind: 'available',
        via: 'executable',
        command: executablePath,
        version: item.version
      });
      const legacyRow: RuntimeInstallation = {
        runtimeId: randomUUID(),
        kind: item.kind,
        executablePath,
        version: `v${item.version}`,
        capabilities: {
          version: { status: 'supported', reasonCode: 'version-probed', constraints: {} },
          metadata: { status: 'supported', reasonCode: 'oar-native-metadata', constraints: {} },
          session: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover', constraints: {} },
          move: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover', constraints: {} },
          execution: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover', constraints: {} },
          approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions', constraints: {} },
          resources: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover', constraints: {} }
        },
        registeredAt: '2026-12-03T00:00:00.000Z'
      };

      const upgraded = upgradeTransitionalOarCapabilities(legacyRow);
      expect(upgraded.capabilities.session.status).toBe('supported');
      expect(upgraded.capabilities.execution.status).toBe('supported');
      expect(upgraded.capabilities.execution.constraints).toEqual({
        ...(expectedCaps.steer === undefined ? {} : { steer: expectedCaps.steer }),
        ...(expectedCaps.images === undefined ? {} : { images: expectedCaps.images }),
        ...(item.kind === 'claude' ||
        item.kind === 'codex' ||
        item.kind === 'opencode' ||
        item.kind === 'antigravity' ||
        item.kind === 'pi' ||
        item.kind === 'dsh'
          ? { builderReadOnly: true }
          : {})
      });

      const expectedTransports = expectedCaps.mcpTransports ?? [];
      if (expectedTransports.length > 0) {
        expect(upgraded.capabilities.resources.status).toBe('supported');
        expect(upgraded.capabilities.resources.constraints).toEqual({
          mcpTransports: [...expectedTransports],
          ...(expectedCaps.refusedSessionOptions?.mcpServerCredentials === undefined
            ? {}
            : { mcpServerCredentialsRefused: true }),
          ...(expectedCaps.refusedSessionOptions?.appendSystemPrompt === undefined
            ? {}
            : { appendSystemPromptRefused: true })
        });
      } else {
        expect(upgraded.capabilities.resources.status).toBe('unsupported');
      }
    }
  });
});
