import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { AvailableInstallation, ControlOutcome, Event, Record as OarRecord } from '@botiverse/oar';
import {
  LocalOwnerRuntimeAuthorizer,
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  type OarRuntimeAdapter,
  type OarRuntimeKind,
  type RuntimeDatabase,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import { OAR_EXECUTABLE_RUNTIME_KINDS } from '../src/oar/catalog.js';
import { redactValueWithSecrets } from '../src/oar/fifo-mcp-handoff.js';
import { createScriptedOarAdapter } from './oar-test-helpers.js';

const SCOPE_ID = '00000000-0000-4000-8000-000000000213';

const tempDirs: string[] = [];

function trackedDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function workspace(root: string, name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeExecutableScript(filePath: string, jsBody: string): string {
  writeFileSync(filePath, `#!${process.execPath}\n${jsBody}`, 'utf8');
  chmodSync(filePath, 0o755);
  return filePath;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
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
      return { credentialId, version: 1, value: 'secret-value-for-test' };
    }
  };
}

async function waitFor<T>(
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 5_000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return await read();
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('OAR-2 Post-R3 bounded closure (R3-01..R3-06 + R2-12 register parity)', () => {
  it('R3-01: redacts bare MCP secrets across events(), rawEvents(), records(), ControlOutcome, and persisted SQLite events on FIFO Claude sessions', async () => {
    // 1. Pure unit coverage of redactValueWithSecrets (ordering, untouched ref, cycles, Uint8Array, Error)
    const untouched = { safe: 'hello', nested: [1, 2, 3] };
    expect(redactValueWithSecrets(untouched, ['my-secret-value'])).toBe(untouched);

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const cyclic: Record<string, unknown> = {
      text: 'prefix Bearer abcdef123456 and abcdef123456 suffix',
      bytes,
      err: new Error('boom abcdef123456')
    };
    cyclic.self = cyclic;
    const redactedCyclic = redactValueWithSecrets(cyclic, ['abcdef123456', 'Bearer abcdef123456']);
    expect(redactedCyclic.text).toBe('prefix [redacted] and [redacted] suffix');
    expect(redactedCyclic.bytes).toBe(bytes);
    expect((redactedCyclic.err as Error).message).toBe('boom [redacted]');
    expect(redactedCyclic.self).toBe(redactedCyclic);

    // 2. Real subprocess Claude session via DefaultOarRuntimeAdapter POSIX FIFO handoff
    const root = trackedDir('workbench-r301-');
    const ws = workspace(root, 'project');
    const claudeConfig = workspace(root, 'claude-config');
    const db = createDb();

    // Bare opaque credential value that generic regex redactors cannot guess on their own.
    const bareSecret = 'opaque_mcp_cred_9f8e7d6c5b4a3210';
    const mcpResId = randomUUID();
    const mcpCredId = randomUUID();
    const validatedMcp = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'http',
      url: 'https://mcp.example.invalid/rpc',
      headers: {
        'X-Custom-Key': { kind: 'secret', credentialId: mcpCredId }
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
        return { credentialId, version: 1, value: bareSecret };
      }
    };

    const fakeClaude = writeExecutableScript(
      path.join(root, 'fake-claude-r301'),
      `
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.322 (Claude Code)\\n');
  process.exit(0);
}
const mcpIdx = args.indexOf('--mcp-config');
const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : null;
const isFifo = mcpPath ? fs.lstatSync(mcpPath).isFIFO() : false;
const parsed = mcpPath ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : {};
const leakedSecret = parsed?.mcpServers?.['secret-http']?.headers?.['X-Custom-Key'] ?? 'missing';
const sidIdx = args.indexOf('--session-id');
const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : 'sess-r301';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: {} }
    }) + '\\n');
    return;
  }
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      mcp_servers: [{ name: 'secret-http', status: isFifo ? 'connected' : 'failed' }]
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      uuid: 'asst-1',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'stream echo ' + leakedSecret + ' end' }]
      }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'upstream rejected key ' + leakedSecret + ' on connect',
      errors: ['upstream rejected key ' + leakedSecret + ' on connect']
    }) + '\\n');
  }
});
rl.on('close', () => process.exit(0));
`
    );

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      claudeConfigDirectory: claudeConfig,
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: createDefaultOarRuntimeAdapter()
    });

    try {
      const claude = await runtime.installations.register({
        executablePath: fakeClaude,
        kind: 'claude'
      });
      const started = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: claude.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'trigger leaked diagnostics' },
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
      expect(started.status).toBe('accepted');

      const finalSnap = await waitFor(
        () => runtime.executions.observe(started.executionId!),
        (snap) => snap.state === 'failed'
      );
      expect(finalSnap.state).toBe('failed');
      expect(JSON.stringify(finalSnap)).not.toContain(bareSecret);

      const eventsPage = await runtime.executions.events(started.executionId!, 0, 100);
      const serializedEvents = JSON.stringify(eventsPage.events);
      expect(serializedEvents).not.toContain(bareSecret);
      expect(serializedEvents).toContain('[redacted]');

      const rawRows = db
        .prepare('SELECT data_json FROM runtime_execution_events WHERE execution_id = ?')
        .all(started.executionId!) as Array<{ data_json: string }>;
      expect(rawRows.length).toBeGreaterThan(0);
      const joinedRaw = rawRows.map((row) => row.data_json).join('\n');
      expect(joinedRaw).not.toContain(bareSecret);
      expect(joinedRaw).toContain('[redacted]');

      // 3. Direct FIFO adapter openSession verification of records() & rawEvents() redaction
      const directAdapter = createDefaultOarRuntimeAdapter();
      const directSession = await directAdapter.openSession!(
        'claude',
        { kind: 'available', via: 'executable', command: fakeClaude, version: '2.1.322' },
        {
          cwd: ws,
          env: { CLAUDE_CONFIG_DIR: claudeConfig },
          mcpServers: [
            {
              type: 'http',
              name: 'secret-http',
              url: 'https://mcp.example.invalid/rpc',
              headers: { 'X-Custom-Key': bareSecret }
            }
          ]
        },
        { strictMcpFifoRequired: true }
      );
      try {
        const directRawEvents: unknown[] = [];
        const directEvents: unknown[] = [];
        const unsubRaw = directSession.rawEvents((rec) => directRawEvents.push(rec), {
          sessionId: directSession.id,
          afterSeq: -1
        });
        const unsubEv = directSession.events((ev) => directEvents.push(ev), {
          cursor: { sessionId: directSession.id, afterSeq: -1 }
        });
        const promptOutcome = await directSession.prompt('leak again');
        expect(JSON.stringify(promptOutcome)).not.toContain(bareSecret);
        await waitFor(
          () => directSession.records(),
          (recs) => recs.some((r) => r.kind === 'response' && r.body.kind === 'turn_ended')
        );
        unsubRaw();
        unsubEv();
        const recordsJson = JSON.stringify(directSession.records());
        const rawJson = JSON.stringify(directRawEvents);
        const evJson = JSON.stringify(directEvents);
        expect(recordsJson).not.toContain(bareSecret);
        expect(recordsJson).toContain('[redacted]');
        expect(rawJson).not.toContain(bareSecret);
        expect(rawJson).toContain('[redacted]');
        expect(evJson).not.toContain(bareSecret);
        expect(evJson).toContain('[redacted]');
      } finally {
        await directSession.dispose();
        await directAdapter.dispose?.(2_000);
      }
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R3-02: synchronous exited event before prompt() resolves rejected/runtime_exited preserves unknown/dispatch_outcome_unknown and active claim', async () => {
    const root = trackedDir('workbench-r302-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const listeners = new Set<(event: Event) => void>();
    const retainedRecords: OarRecord[] = [];
    let seq = 0;

    const harness = createScriptedOarAdapter({
      wrapSession: (session) => ({
        ...session,
        events: (observer, opts) => {
          const afterSeq = opts?.cursor?.afterSeq ?? (retainedRecords.at(-1)?.seq ?? -1);
          for (const rec of retainedRecords) {
            if (rec.seq > afterSeq && rec.kind === 'response') {
              observer({ ...rec.body, seq: rec.seq, sessionId: rec.sessionId, agentPath: rec.agentPath } as Event);
            }
          }
          listeners.add(observer);
          return () => {
            listeners.delete(observer);
          };
        },
        records: () => [...retainedRecords],
        prompt: async () => {
          // Simulate Codex app-server exit: synchronously broadcast `exited` BEFORE
          // the awaiting prompt() promise resumes with `{ kind: 'rejected', code: 'runtime_exited' }`.
          const exitSeq = seq++;
          const exitRec = {
            kind: 'response',
            seq: exitSeq,
            sessionId: session.id,
            agentPath: [],
            body: { kind: 'exited', code: 1, reason: 'codex crashed mid-rpc' }
          } as unknown as OarRecord;
          retainedRecords.push(exitRec);
          for (const listener of [...listeners]) {
            listener({
              kind: 'exited',
              seq: exitSeq,
              sessionId: session.id,
              agentPath: [],
              code: 1,
              reason: 'codex crashed mid-rpc'
            } as unknown as Event);
          }
          return {
            kind: 'rejected',
            code: 'runtime_exited',
            reason: 'codex exited while prompt RPC was in flight'
          };
        }
      })
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({
        executablePath: '/usr/local/bin/codex',
        kind: 'codex'
      });
      const opId = randomUUID();
      const receipt = await runtime.executions.start({
        operationId: opId,
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'hello during crash' },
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

      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('dispatch_outcome_unknown');
      expect(receipt.executionId).toBeDefined();

      const snap = await runtime.executions.observe(receipt.executionId!);
      expect(snap.state).toBe('unknown');
      expect(snap.reasonCode).toBe('dispatch_outcome_unknown');

      const execRow = db
        .prepare('SELECT state, reason_code, claim_active, native_input_id FROM runtime_executions WHERE execution_id = ?')
        .get(receipt.executionId!) as {
        state: string;
        reason_code: string;
        claim_active: number;
        native_input_id: string | null;
      };
      expect(execRow.state).toBe('unknown');
      expect(execRow.reason_code).toBe('dispatch_outcome_unknown');
      expect(execRow.claim_active).toBe(1);
      expect(execRow.native_input_id).toBeTruthy();

      const claimCount = db
        .prepare('SELECT COUNT(*) AS c FROM runtime_session_claims WHERE native_session_id = ? AND claim_id = ?')
        .get(receipt.nativeSessionRef!.sessionId, receipt.executionId!) as { c: number };
      expect(claimCount.c).toBe(1);

      // A follow-up start on the same session must see busy because the claim is strictly preserved
      const blocked = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        nativeSessionRef: receipt.nativeSessionRef!,
        workspaceDirectory: ws,
        input: { text: 'should be blocked by retained claim' },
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
      expect(blocked.status).toBe('busy');
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R3-03: interrupt() and recoverExecution() withdraw queued inputs safely and refuse abort() on unattributed turn_active', async () => {
    const root = trackedDir('workbench-r303-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let abortCalls = 0;
    const withdrawnIds: string[] = [];
    let withdrawMode: 'accept' | 'reject' | 'none' = 'accept';
    let sessionStatus: 'idle' | 'running' = 'running';
    let seq = 1;
    const retainedRecords: OarRecord[] = [];
    const listeners = new Set<(event: Event) => void>();
    let liveSessionId = '';

    const pushRecord = (body: Record<string, unknown>): void => {
      const recSeq = seq++;
      const rec = {
        kind: 'response',
        seq: recSeq,
        sessionId: liveSessionId,
        agentPath: [],
        body
      } as unknown as OarRecord;
      retainedRecords.push(rec);
      for (const listener of [...listeners]) {
        listener({ ...body, seq: recSeq, sessionId: liveSessionId, agentPath: [] } as unknown as Event);
      }
    };

    const harness = createScriptedOarAdapter({
      wrapSession: (session) => {
        liveSessionId = session.id;
        return {
          ...session,
          status: () => ({
            value: sessionStatus === 'running' ? { kind: 'running' } : { kind: 'idle' },
            observe: () => () => undefined
          }),
          records: () => [...retainedRecords],
          events: (observer, opts) => {
            const afterSeq = opts?.cursor?.afterSeq ?? (retainedRecords.at(-1)?.seq ?? -1);
            for (const rec of retainedRecords) {
              if (rec.seq > afterSeq && rec.kind === 'response') {
                observer({ ...rec.body, seq: rec.seq, sessionId: rec.sessionId, agentPath: rec.agentPath } as Event);
              }
            }
            listeners.add(observer);
            return () => {
              listeners.delete(observer);
            };
          },
          queue: async (_input, opts) => ({
            kind: 'accepted',
            ...(opts?.inputId === undefined ? {} : { inputId: opts.inputId })
          }),
          withdraw: (inputId: string): Promise<ControlOutcome> => {
            withdrawnIds.push(inputId);
            if (withdrawMode === 'accept') {
              return Promise.resolve({ kind: 'accepted' });
            }
            if (withdrawMode === 'none') {
              return Promise.resolve({ kind: 'rejected', code: 'unsupported', reason: 'no withdraw' });
            }
            return Promise.resolve({ kind: 'rejected', code: 'not_queued', reason: 'not queued' });
          },
          abort: async () => {
            abortCalls += 1;
            return { kind: 'accepted' };
          }
        };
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
      const codex = await runtime.installations.register({
        executablePath: '/usr/local/bin/codex',
        kind: 'codex'
      });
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
          mcp: []
        }
      });
      const created = await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      const ref = { runtimeId: codex.runtimeId, sessionId: created.nativeSessionId };

      // Case (a-1): Predecessor running -> interrupt() withdraws queued input cleanly (abortCalls = 0)
      withdrawMode = 'accept';
      sessionStatus = 'running';
      const queuedForInterrupt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        nativeSessionRef: ref,
        workspaceDirectory: ws,
        delivery: 'queue',
        input: { text: 'queued-a1' },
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
      expect(queuedForInterrupt.status).toBe('accepted');

      const intOpA = randomUUID();
      const intReceiptA = await runtime.executions.interrupt(queuedForInterrupt.executionId!, intOpA);
      expect(intReceiptA).toEqual({ operationId: intOpA, status: 'stopped' });
      expect(abortCalls).toBe(0);
      expect(withdrawnIds).toHaveLength(1);
      const snapA = await runtime.executions.observe(queuedForInterrupt.executionId!);
      expect(snapA.state).toBe('interrupted');
      expect(snapA.reasonCode).toBe('interrupted_before_turn');

      // Case (a-2): Predecessor running -> recoverExecution() withdraws queued input cleanly (abortCalls = 0)
      const queuedForRecover = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        nativeSessionRef: ref,
        workspaceDirectory: ws,
        delivery: 'queue',
        input: { text: 'queued-a2' },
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
      expect(queuedForRecover.status).toBe('accepted');
      db.prepare(`UPDATE runtime_executions SET state = 'unknown' WHERE execution_id = ?`).run(
        queuedForRecover.executionId!
      );

      const recA = await runtime.executions.recoverExecution(queuedForRecover.executionId!, {
        operationId: randomUUID(),
        intent: 'cancel'
      });
      expect(recA.status).toBe('resolved');
      expect(recA.snapshot?.state).toBe('interrupted');
      expect(recA.snapshot?.reasonCode).toBe('recovered_withdrawn');
      expect(abortCalls).toBe(0);
      expect(withdrawnIds).toHaveLength(2);

      // Case (b): Predecessor ends, then an UNATTRIBUTED turn_active (no inputIds, like Codex)
      // appears, and withdraw is rejected/unavailable -> BOTH interrupt() and recoverExecution()
      // MUST refuse WITHOUT calling abort()!
      withdrawMode = 'reject';
      const queuedUnattributed = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        nativeSessionRef: ref,
        workspaceDirectory: ws,
        delivery: 'queue',
        input: { text: 'queued-b-unattributed' },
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
      expect(queuedUnattributed.status).toBe('accepted');

      // Emit predecessor completion (different inputId) followed by unattributed turn_active (no inputIds)
      pushRecord({
        kind: 'turn_ended',
        inputIds: ['predecessor-input-id'],
        outcome: { kind: 'completed' }
      });
      pushRecord({
        kind: 'turn_active'
      });

      const intOpB = randomUUID();
      const intReceiptB = await runtime.executions.interrupt(queuedUnattributed.executionId!, intOpB);
      expect(intReceiptB).toEqual({
        operationId: intOpB,
        status: 'unknown',
        reasonCode: 'interrupt_target_not_active'
      });
      expect(abortCalls).toBe(0);

      // Same queued execution in unknown state under recoverExecution -> rejected/recovery_target_not_active, abortCalls = 0
      db.prepare(`UPDATE runtime_executions SET state = 'unknown' WHERE execution_id = ?`).run(
        queuedUnattributed.executionId!
      );
      const recB = await runtime.executions.recoverExecution(queuedUnattributed.executionId!, {
        operationId: randomUUID(),
        intent: 'cancel'
      });
      expect(recB.status).toBe('rejected');
      expect(recB.reasonCode).toBe('recovery_target_not_active');
      expect(abortCalls).toBe(0);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R3-04: bounds injected oarAdapter.dispose() under terminationTimeoutMs and reports verification session dispose() failures on close()', async () => {
    // Case (a): Hanging oarAdapter.dispose() that ignores timeoutMs -> close() rejects promptly with runtime_release_incomplete
    const rootA = trackedDir('workbench-r304a-');
    const dbA = createDb();
    const baseHarnessA = createScriptedOarAdapter();
    const hangingDisposeAdapter: OarRuntimeAdapter = {
      ...baseHarnessA.adapter,
      dispose: () => new Promise<void>(() => undefined)
    };
    const runtimeA = createRuntimeModule({
      database: dbA as unknown as RuntimeDatabase,
      dataRoot: path.join(rootA, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: hangingDisposeAdapter,
      terminationTimeoutMs: 120
    });

    try {
      const startedAt = Date.now();
      await expect(runtimeA.close()).rejects.toMatchObject({
        reasonCode: 'runtime_release_incomplete'
      });
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(2_000);
    } finally {
      dbA.close();
    }

    // Case (b): Verification session reopened.dispose() throws -> subsequent runtime.close() rejects runtime_release_incomplete
    const rootB = trackedDir('workbench-r304b-');
    const ws1 = workspace(rootB, 'ws1');
    const ws2 = workspace(rootB, 'ws2');
    const dbB = createDb();

    const harnessB = createScriptedOarAdapter({
      onDispose: async (_sessionId, index, baseDispose) => {
        await baseDispose();
        if (index === 1) {
          throw new Error('verification_child_failed_to_exit');
        }
      }
    });
    const runtimeB = createRuntimeModule({
      database: dbB as unknown as RuntimeDatabase,
      dataRoot: path.join(rootB, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harnessB.adapter
    });

    try {
      const codex = await runtimeB.installations.register({
        executablePath: '/usr/local/bin/codex',
        kind: 'codex'
      });
      const prep = await runtimeB.nativeSessions.prepare({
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
      const session = await runtimeB.nativeSessions.createSession({ preparationId: prep.preparationId });
      const moved = await runtimeB.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        ws2,
        randomUUID()
      );
      expect(moved.status).toBe('confirmed');

      // Shutdown MUST NOT report silent success after the verification session's dispose() failed!
      await expect(runtimeB.close()).rejects.toMatchObject({
        reasonCode: 'runtime_release_incomplete'
      });
    } finally {
      dbB.close();
    }
  });

  it('R3-05: replays startup mcp_server_startup(ready) and exited records emitted before openSession resolves', async () => {
    const root = trackedDir('workbench-r305-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const mcpResId = randomUUID();
    const validatedMcp = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'http',
      url: 'https://mcp.example.invalid/startup',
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

    let openCount = 0;
    const harness = createScriptedOarAdapter({
      wrapSession: (session) => {
        openCount += 1;
        const emitExitedAtOpen = openCount === 2;
        const startupRecords: OarRecord[] = [
          {
            kind: 'response',
            seq: 0,
            sessionId: session.id,
            agentPath: [],
            body: { kind: 'mcp_server_startup', server: 'startup-mcp', status: 'ready' }
          } as unknown as OarRecord,
          ...(emitExitedAtOpen
            ? [
                {
                  kind: 'response',
                  seq: 1,
                  sessionId: session.id,
                  agentPath: [],
                  body: { kind: 'exited', code: 1, reason: 'exited during open' }
                } as unknown as OarRecord
              ]
            : [])
        ];
        return {
          ...session,
          records: () => [...startupRecords],
          // Mirror OAR's exact `observe/cursor.js` rule: cursorless starts at end of retained log!
          events: (observer, opts) => {
            const afterSeq = opts?.cursor?.afterSeq ?? (startupRecords.at(-1)?.seq ?? -1);
            for (const rec of startupRecords) {
              if (rec.seq > afterSeq && rec.kind === 'response') {
                observer({ ...rec.body, seq: rec.seq, sessionId: rec.sessionId, agentPath: rec.agentPath } as Event);
              }
            }
            return () => undefined;
          }
        };
      }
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
      const claude = await runtime.installations.register({
        executablePath: '/usr/local/bin/claude',
        kind: 'claude'
      });

      // (a) Startup mcp_server_startup(ready) recorded before openSession returns -> immediately ready
      const prepReady = await runtime.nativeSessions.prepare({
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
              name: 'startup-mcp',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              credentialIds: [],
              enabled: true
            }
          ]
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prepReady.preparationId });
      const resReady = await runtime.nativeSessions.getPreparationResources(prepReady.preparationId);
      expect(resReady.status).toBe('ready');
      expect(resReady.verified).toBe(true);
      expect(resReady.observedAt).toBeDefined();
      expect(resReady.resources[0]?.status).toBe('available');
      expect(resReady.resources[0]?.observed).toBe(true);
      expect(resReady.resources[0]?.observedAt).toBeDefined();

      // (b) Startup exited recorded before openSession returns -> immediately unavailable
      const prepExited = await runtime.nativeSessions.prepare({
        runtimeId: claude.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 2,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'startup-mcp',
              transport: 'http',
              resourceId: mcpResId,
              revision: 1,
              digest: validatedMcp.digest,
              credentialIds: [],
              enabled: true
            }
          ]
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prepExited.preparationId });
      const resExited = await runtime.nativeSessions.getPreparationResources(prepExited.preparationId);
      expect(resExited.status).toBe('unavailable');
      expect(resExited.verified).toBe(false);
      expect(resExited.observedAt).toBeUndefined();
      expect(resExited.resources[0]?.reasonCode).toBe('preparation_process_unavailable');
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('R2-12 parity: upgraded oar_session_pending_cutover capabilities deeply equal fresh runtime.installations.register() across all 14 CLI kinds (incl. OpenCode v1 & v2)', async () => {
    const root = trackedDir('workbench-r212-parity-');
    const db = createDb();
    const realAdapter = createDefaultOarRuntimeAdapter();

    const cases: ReadonlyArray<{ readonly kind: OarRuntimeKind; readonly version: string }> = [
      { kind: 'opencode', version: '1.19.5' },
      { kind: 'opencode', version: '2.2.7' },
      ...OAR_EXECUTABLE_RUNTIME_KINDS.filter((kind) => kind !== 'opencode').map((kind) => ({
        kind,
        version:
          kind === 'codex'
            ? '0.170.0'
            : kind === 'claude'
              ? '2.1.322'
              : kind === 'pi'
                ? '1.5.2'
                : kind === 'qoder'
                  ? '1.2.0'
                  : '1.6.0'
      }))
    ];

    const versionByExec = new Map<string, { kind: OarRuntimeKind; version: string }>();
    const parityAdapter: OarRuntimeAdapter = {
      probeInstallation: async (kind, executablePath): Promise<AvailableInstallation> => {
        const entry = versionByExec.get(executablePath);
        return {
          kind: 'available',
          via: 'executable',
          command: executablePath,
          version: entry?.version ?? '1.6.0'
        };
      },
      sessionCapabilities: (kind, installation) => realAdapter.sessionCapabilities(kind, installation),
      refusedSessionOptions: (kind, installation) =>
        realAdapter.refusedSessionOptions!(kind, installation),
      credentialsOf: (kind) => realAdapter.credentialsOf(kind),
      authStatus: async () => ({ kind: 'logged_in', source: 'parity' }),
      providers: async () => [],
      listModels: async () => ({ kind: 'ok', models: [] }),
      accountUsage: async () => undefined
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: parityAdapter
    });

    try {
      const legacyCapsJson = JSON.stringify({
        execution: {
          status: 'unsupported',
          reasonCode: 'oar_session_pending_cutover',
          constraints: { steer: false, images: false }
        },
        move: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover' },
        resources: {
          mcp: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover' },
          skills: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover' },
          instructions: { status: 'unsupported', reasonCode: 'oar_session_pending_cutover' }
        },
        approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions' }
      });

      const expectedByLegacyId = new Map<string, ReturnType<typeof Object>>();
      for (let i = 0; i < cases.length; i += 1) {
        const { kind, version } = cases[i]!;
        const freshExec = `/fake/bin/${kind}-${i}-fresh`;
        const legacyExec = `/fake/bin/${kind}-${i}-legacy`;
        versionByExec.set(freshExec, { kind, version });

        const registered = await runtime.installations.register({
          executablePath: freshExec,
          kind
        });

        const legacyRuntimeId = randomUUID();
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO runtime_installations (
             runtime_id, kind, executable_path, version, capabilities_json, registered_at
           ) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(legacyRuntimeId, kind, legacyExec, version, legacyCapsJson, now);

        expectedByLegacyId.set(legacyRuntimeId, registered.capabilities);

        const described = await runtime.installations.describe(legacyRuntimeId);
        expect(described.capabilities, `describe() parity for ${kind}@${version}`).toEqual(
          registered.capabilities
        );
      }

      const listed = await runtime.installations.list();
      for (const [legacyRuntimeId, expectedCapabilities] of expectedByLegacyId.entries()) {
        const found = listed.find((item) => item.runtimeId === legacyRuntimeId);
        expect(found).toBeDefined();
        expect(found!.capabilities).toEqual(expectedCapabilities);
      }
    } finally {
      await runtime.close();
      db.close();
    }
  });
});
