import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  RuntimeModuleError,
  type ExecutionPermissionMode,
  type RuntimeCompactionRequest,
  type RuntimeExecutionRequest
} from '@workbench/runtime';
import {
  chatMigrations,
  createChatModule,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRecord,
  type ChatRuntimePort
} from '../src/index.js';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = 'native-session-dsx1-1';

afterEach(async () => {
  while (modules.length > 0) {
    await modules.pop()!.close().catch(() => undefined);
  }
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitFor<T>(read: () => Promise<T> | T, pred: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const val = await read();
    if (pred(val)) return val;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('DSX-1 Chat permissionMode precedence & manual compaction', () => {
  it('applies chat.settings.permissionMode ?? roleSettings.permissionMode on dispatch and supports idempotent compact + records', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-dsx1-chat-'));
    tempDirs.push(root);
    const defaultWs = path.join(root, 'ws');
    mkdirSync(defaultWs, { recursive: true });

    const db = new Database(':memory:');
    dbs.push(db);
    for (const migration of chatMigrations) {
      for (const stmt of migration.statements) db.exec(stmt);
    }

    let rolePermissionMode: ExecutionPermissionMode | undefined = 'accept-edits';
    const startCalls: RuntimeExecutionRequest[] = [];
    const compactCalls: RuntimeCompactionRequest[] = [];
    let executionState: 'running' | 'succeeded' = 'succeeded';
    let compactionSupported = true;
    const execSeqByOp = new Map<string, string>();

    const catalog: ChatCatalogPort = {
      async getRole(ref) {
        return {
          roleId: ref.roleId,
          name: 'Dev Role',
          description: '',
          instructions: '',
          revision: 1,
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
          archived: false,
          permissionMode: rolePermissionMode,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution(req) {
        const effectiveMode =
          req.control?.permissionMode ?? req.overrides?.permissionMode ?? rolePermissionMode;
        return {
          role: { roleId: req.roleRef.roleId, revision: 1 },
          runtimeId: RUNTIME_ID,
          scopeId: req.roleRef.roleId,
          settings: {
            roleRevision: 1,
            scopeId: req.roleRef.roleId,
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-5.2' },
            ...(effectiveMode === undefined ? {} : { permissionMode: effectiveMode }),
            instructions: [],
            skills: [],
            mcp: []
          },
          configHash: 'cfg-hash',
          fieldSources: {
            model: 'role',
            thinking: 'role',
            instructions: 'role',
            skills: 'role',
            mcp: 'role'
          },
          runnable: true,
          missing: []
        };
      }
    };

    const runtime: ChatRuntimePort = {
      async start(request) {
        startCalls.push(request);
        const execId = randomUUID();
        execSeqByOp.set(request.operationId, execId);
        return {
          contractVersion: 'workbench.v1',
          operationId: request.operationId,
          status: 'accepted',
          executionId: execId,
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID }
        };
      },
      async getOperation(operationId) {
        return {
          contractVersion: 'workbench.v1',
          operationId,
          status: 'accepted',
          executionId: execSeqByOp.get(operationId)!,
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID }
        };
      },
      async observe(executionId) {
        return {
          contractVersion: 'workbench.v1',
          executionId,
          runtimeId: RUNTIME_ID,
          state: executionState,
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID },
          reasonCode: executionState === 'succeeded' ? 'completed' : 'running',
          startedAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:01.000Z'
        };
      },
      async events(executionId, afterSequence) {
        if (afterSequence >= 1 || executionState !== 'succeeded') {
          return { events: [], nextSequence: afterSequence, hasMore: false };
        }
        return {
          events: [
            {
              contractVersion: 'workbench.v1',
              executionId,
              sequence: 1,
              kind: 'terminal',
              occurredAt: '2026-12-05T00:00:01.000Z',
              data: { outcome: 'succeeded', text: 'done' }
            }
          ],
          nextSequence: 1,
          hasMore: false
        };
      },
      async interrupt() {
        throw new Error('unexpected interrupt');
      },
      async replyApproval() {
        throw new Error('unexpected approval');
      },
      async reconcile(executionId) {
        return this.observe(executionId);
      },
      async moveSessionForAttempt() {
        return { status: 'moved', reference: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID } };
      },
      async verifySessionMove() {
        return { status: 'confirmed' };
      },
      async compactSession(request) {
        compactCalls.push(request);
        if (!compactionSupported) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Compaction not supported',
            'compaction_unsupported'
          );
        }
        return {
          contractVersion: 'workbench.v1',
          operationId: request.operationId,
          status: 'completed',
          nativeSessionRef: request.nativeSessionRef,
          contextUsage: { contextTokens: 4_000, contextWindow: 200_000 }
        };
      }
    };

    const mod = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime,
      defaultWorkspaceDirectory: defaultWs,
      pollIntervalMs: 10
    });
    modules.push(mod);

    // 1. Create chat without permissionMode -> uses role default ('accept-edits')
    const chatA = await mod.service.create({ roleId: ROLE_ID, title: 'Chat A' });
    expect(chatA.settings.permissionMode).toBeUndefined();

    // Cannot compact before any session is bound
    await expect(
      mod.service.compact(chatA.chatId, { operationId: randomUUID() })
    ).rejects.toMatchObject({ code: 'chat_not_runnable', reasonCode: 'native_session_missing' });

    await mod.service.submit(chatA.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'first turn'
    });
    await waitFor(
      () => mod.service.read(chatA.chatId),
      (s) => s.currentExecutionId === undefined && s.nativeSessionRef !== undefined
    );
    expect(startCalls[0]?.settings.permissionMode).toBe('accept-edits');

    // 2. Override permissionMode on chat settings -> wins over role default
    const updated = await mod.service.updateSettings(chatA.chatId, {
      expectedRevision: (await mod.service.read(chatA.chatId)).revision,
      permissionMode: 'plan'
    });
    expect(updated.settings.permissionMode).toBe('plan');

    await mod.service.submit(chatA.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'second turn'
    });
    await waitFor(
      () => mod.service.read(chatA.chatId),
      (s) => startCalls.length === 2 && s.currentExecutionId === undefined
    );
    expect(startCalls[1]?.settings.permissionMode).toBe('plan');

    // Clear override with null -> falls back to role default
    const cleared = await mod.service.updateSettings(chatA.chatId, {
      expectedRevision: (await mod.service.read(chatA.chatId)).revision,
      permissionMode: null
    });
    expect(cleared.settings.permissionMode).toBeUndefined();

    // 3. Subscribe records & test manual compaction idempotency + record persistence
    const streamedRecords: ChatRecord[] = [];
    const unsubscribe = mod.service.subscribeRecords(chatA.chatId, (rec) => streamedRecords.push(rec));
    const compactOpId = randomUUID();
    const compactReceipt = await mod.service.compact(chatA.chatId, { operationId: compactOpId });
    unsubscribe();

    expect(compactReceipt).toEqual({
      operationId: compactOpId,
      chatId: chatA.chatId,
      status: 'completed',
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID },
      contextUsage: { contextTokens: 4_000, contextWindow: 200_000 }
    });
    expect(compactCalls).toHaveLength(1);
    expect(streamedRecords.some((r) => r.kind === 'chat.compacted')).toBe(true);

    // Same operationId replays without calling runtime again
    const replay = await mod.service.compact(chatA.chatId, { operationId: compactOpId });
    expect(replay).toEqual(compactReceipt);
    expect(compactCalls).toHaveLength(1);

    // Unsupported runtime -> 409 compaction_unsupported
    compactionSupported = false;
    await expect(
      mod.service.compact(chatA.chatId, { operationId: randomUUID() })
    ).rejects.toMatchObject({ code: 'runtime_incompatible', reasonCode: 'compaction_unsupported' });
    compactionSupported = true;

    // Running turn -> 409 chat_busy
    executionState = 'running';
    await mod.service.submit(chatA.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'active turn'
    });
    await waitFor(
      () => mod.service.read(chatA.chatId),
      (s) => s.currentExecutionId !== undefined
    );
    await expect(
      mod.service.compact(chatA.chatId, { operationId: randomUUID() })
    ).rejects.toMatchObject({ code: 'chat_busy' });
    executionState = 'succeeded';
    await waitFor(
      () => mod.service.read(chatA.chatId),
      (s) => s.currentExecutionId === undefined
    );

    // Archived chat -> 409 chat_archived (and chat created with initial permissionMode works)
    const chatB = await mod.service.create({
      roleId: ROLE_ID,
      title: 'Chat B',
      permissionMode: 'auto'
    });
    expect(chatB.settings.permissionMode).toBe('auto');
    rolePermissionMode = undefined;

    await mod.service.archive(chatA.chatId, {
      expectedRevision: (await mod.service.read(chatA.chatId)).revision
    });
    await expect(
      mod.service.compact(chatA.chatId, { operationId: randomUUID() })
    ).rejects.toMatchObject({ code: 'chat_archived' });
  });

  it('DSX1-R1-03 & DSX1-R1-04: preserves unconfirmed compaction, recovers crashed locks, enforces archive/restart/role/move exclusion, and rejects stale completion', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wb-chat-dsx1-r2-'));
    tempDirs.push(root);
    const ws = path.join(root, 'ws');
    const ws2 = path.join(root, 'ws2');
    mkdirSync(ws, { recursive: true });
    mkdirSync(ws2, { recursive: true });

    const db = new Database(path.join(root, 'chat.sqlite3'));
    for (const m of chatMigrations) {
      for (const s of m.statements) db.exec(s);
    }
    dbs.push(db);

    const ROLE_2_ID = '33333333-3333-4333-8333-333333333333';
    let holdCompact = false;
    let compactStartedResolve: (() => void) | undefined;
    let releaseCompactResolve: (() => void) | undefined;
    let compactMode: 'completed' | 'unconfirmed' = 'completed';
    let compactCallCount = 0;

    const runtime: ChatRuntimePort = {
      async start(req: RuntimeExecutionRequest) {
        return {
          contractVersion: 'workbench.v1',
          operationId: req.operationId,
          status: 'accepted',
          executionId: randomUUID(),
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID }
        };
      },
      async getOperation(opId: string) {
        return { contractVersion: 'workbench.v1', operationId: opId, status: 'rejected' };
      },
      async observe(executionId: string) {
        return {
          contractVersion: 'workbench.v1',
          executionId,
          runtimeId: RUNTIME_ID,
          state: 'succeeded',
          requestedModel: { providerId: 'openai', modelId: 'gpt-5.2' },
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: SESSION_ID },
          lastEventSequence: 1,
          reasonCode: 'completed'
        };
      },
      async events(executionId: string, afterSequence: number) {
        if (afterSequence >= 1) {
          return {
            contractVersion: 'workbench.v1',
            events: [],
            hasMore: false,
            nextSequence: afterSequence
          };
        }
        return {
          contractVersion: 'workbench.v1',
          events: [
            {
              contractVersion: 'workbench.v1',
              executionId,
              sequence: 1,
              kind: 'terminal',
              occurredAt: '2026-12-05T00:00:01.000Z',
              data: { outcome: 'succeeded', text: 'done' }
            }
          ],
          hasMore: false,
          nextSequence: 1
        };
      },
      async interrupt(_execId: string, opId: string) {
        return { contractVersion: 'workbench.v1', operationId: opId, chatId: '0', executionId: '0', status: 'stopped' } as never;
      },
      async replyApproval() {},
      async reconcile(executionId: string) {
        return this.observe(executionId);
      },
      async moveSessionForAttempt() {
        return { status: 'confirmed', attemptId: 'a', reservationId: 'r', directory: ws2 } as never;
      },
      async verifySessionMove() {
        return { status: 'confirmed' } as never;
      },
      async compactSession(req: RuntimeCompactionRequest) {
        compactCallCount += 1;
        if (holdCompact) {
          compactStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseCompactResolve = resolve;
          });
        }
        if (compactMode === 'unconfirmed') {
          return {
            contractVersion: 'workbench.v1',
            operationId: req.operationId,
            status: 'unconfirmed',
            reasonCode: 'compaction_unconfirmed',
            nativeSessionRef: req.nativeSessionRef
          };
        }
        return {
          contractVersion: 'workbench.v1',
          operationId: req.operationId,
          status: 'completed',
          nativeSessionRef: req.nativeSessionRef,
          contextUsage: { contextTokens: 2000, contextWindow: 200000 }
        };
      }
    };

    const catalog: ChatCatalogPort = {
      async getRole(req) {
        return {
          roleId: req.roleId,
          name: 'Role',
          description: '',
          instructions: '',
          revision: 1,
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution(req) {
        return {
          role: { roleId: req.roleRef.roleId, revision: 1 },
          runtimeId: RUNTIME_ID,
          scopeId: req.roleRef.roleId,
          settings: {
            roleRevision: 1,
            scopeId: req.roleRef.roleId,
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-5.2' },
            instructions: [],
            skills: [],
            mcp: []
          },
          configHash: 'h',
          fieldSources: { model: 'role' },
          runnable: true,
          missing: []
        };
      }
    };

    const mod1 = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime,
      defaultWorkspaceDirectory: ws,
      projectRoots: [ws, ws2],
      pollIntervalMs: 10
    });
    modules.push(mod1);

    const chat = await mod1.service.create({ roleId: ROLE_ID, title: 'Lifecycle Chat', directory: ws });
    const seedInputId = randomUUID();
    await mod1.service.submit(chat.chatId, { inputId: seedInputId, kind: 'message', text: 'turn 1' });
    await waitFor(
      () => mod1.service.read(chat.chatId),
      (s) => s.currentExecutionId === undefined && s.nativeSessionRef !== undefined
    );

    // 1. Live unconfirmed preserves chat_controls row ('unknown') and replays without second runtime call
    compactMode = 'unconfirmed';
    const unconfirmedOp = randomUUID();
    const unconfirmedRes = await mod1.service.compact(chat.chatId, { operationId: unconfirmedOp });
    expect(unconfirmedRes).toMatchObject({
      operationId: unconfirmedOp,
      chatId: chat.chatId,
      status: 'unconfirmed',
      reasonCode: 'compaction_unconfirmed'
    });
    const controlRow = db
      .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
      .get(unconfirmedOp) as { status: string } | undefined;
    expect(controlRow?.status).toBe('unknown');

    const replayUnconfirmed = await mod1.service.compact(chat.chatId, { operationId: unconfirmedOp });
    expect(replayUnconfirmed).toEqual(unconfirmedRes);
    expect(compactCallCount).toBe(1);

    // 2. While compaction is in flight: new submit returns 409 compaction_in_progress while existing inputId replays,
    // archive & role switch reject cleanly, and post-await native_session_ref mutation rejects stale commit
    compactMode = 'completed';
    holdCompact = true;
    const compactStarted = new Promise<void>((resolve) => {
      compactStartedResolve = resolve;
    });
    const inflightOp = randomUUID();
    const inflightPromise = mod1.service.compact(chat.chatId, { operationId: inflightOp });
    await compactStarted;

    // Existing inputId idempotent replay still returns duplicate while compact is in flight
    const replayExistingInput = await mod1.service.submit(chat.chatId, {
      inputId: seedInputId,
      kind: 'message',
      text: 'turn 1'
    });
    expect(replayExistingInput.status).toBe('duplicate');

    // Brand-new inputId during active compaction is rejected at durable admission
    await expect(
      mod1.service.submit(chat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: 'blocked during compact'
      })
    ).rejects.toMatchObject({ code: 'chat_busy', reasonCode: 'compaction_in_progress' });

    const currentSnap = await mod1.service.read(chat.chatId);
    await expect(
      mod1.service.archive(chat.chatId, { expectedRevision: currentSnap.revision })
    ).rejects.toMatchObject({ code: 'chat_busy' });

    await expect(
      mod1.service.switchRole(chat.chatId, {
        operationId: randomUUID(),
        expectedRevision: currentSnap.revision,
        roleId: ROLE_2_ID
      })
    ).rejects.toMatchObject({ code: 'chat_busy', reasonCode: 'control_pending' });

    // Mutate nativeSessionRef out-of-band while compaction was running -> completeCompact rejects stale write!
    db.prepare('UPDATE chat_chats SET native_session_ref_json = ? WHERE chat_id = ?').run(
      JSON.stringify({ runtimeId: RUNTIME_ID, sessionId: 'session-generation-2' }),
      chat.chatId
    );
    holdCompact = false;
    releaseCompactResolve!();
    await expect(inflightPromise).rejects.toMatchObject({ reasonCode: 'context_evidence_stale' });
    const recordsAfterStale = await mod1.service.records(chat.chatId);
    expect(recordsAfterStale.records.some((r) => r.kind === 'chat.compacted')).toBe(false);

    // 3. Simulate crashed 'preparing' compact lock in SQLite -> constructor recovery settles to 'unknown' and avoids chat deadlock
    const crashedCompactOp = randomUUID();
    db.prepare(
      `INSERT INTO chat_controls (operation_id, chat_id, kind, request_hash, status, receipt_json, created_at, updated_at)
       VALUES (?, ?, 'compact', 'h', 'preparing', ?, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`
    ).run(
      crashedCompactOp,
      chat.chatId,
      JSON.stringify({
        operationId: crashedCompactOp,
        chatId: chat.chatId,
        status: 'preparing',
        nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'session-generation-2' }
      })
    );
    await mod1.close();

    const mod2 = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime,
      defaultWorkspaceDirectory: ws,
      projectRoots: [ws, ws2],
      pollIntervalMs: 10
    });
    modules.push(mod2);

    const recoveredRow = db
      .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
      .get(crashedCompactOp) as { status: string };
    expect(recoveredRow.status).toBe('unknown');

    // Chat is unlocked for a fresh compaction with new operationId
    const freshCompact = await mod2.service.compact(chat.chatId, { operationId: randomUUID() });
    expect(freshCompact.status).toBe('completed');
    expect(freshCompact.nativeSessionRef.sessionId).toBe('session-generation-2');
  });
});
