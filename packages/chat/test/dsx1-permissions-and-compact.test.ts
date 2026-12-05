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
});
