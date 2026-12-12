import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  extractTodoSummaryFromRecords,
  type ChatCallerEnvironmentContext,
  type ChatCallerEnvironmentProvider,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRecord,
  type ChatRuntimePort
} from '../src/index.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const EXEC_ID = '33333333-3333-4333-8333-333333333333';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function waitFor<T>(
  predicate: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 4_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await predicate();
    if (val !== undefined && val !== false) return val;
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('CLI-M1 chat operations & callerEnvironmentProvider hook', () => {
  it('supports updateTodos (including clearing []), appendAgentNote, appendUiCommand, and live records', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-cli-chat-ops-'));
    tempDirs.push(root);
    const db = new Database(':memory:');
    dbs.push(db);
    db.pragma('foreign_keys = ON');
    for (const migration of chatMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const catalog: ChatCatalogPort = {
      async getRole(ref) {
        return {
          roleId: ref.roleId,
          name: 'Developer',
          description: '',
          instructions: '',
          revision: 1,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution() {
        throw new Error('unused');
      }
    };
    const mod = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime: {} as ChatRuntimePort,
      defaultWorkspaceDirectory: root
    });
    modules.push(mod);

    const chat = await mod.service.create({ roleId: ROLE_ID });
    const received: ChatRecord[] = [];
    const unsubscribe = mod.service.subscribeRecords(chat.chatId, (r) => received.push(r));

    try {
      const todoReceipt = await mod.service.updateTodos(chat.chatId, {
        items: [
          { content: 'Write routes', status: 'in_progress', activeForm: 'Writing routes' },
          { content: 'Run tests', status: 'pending' }
        ]
      });
      expect(todoReceipt.todoSummary?.total).toBe(2);
      expect(todoReceipt.todoSummary?.inProgress).toBe(1);
      expect(todoReceipt.record.kind).toBe('chat.todo_updated');

      const afterUpdate = await mod.service.read(chat.chatId);
      expect(afterUpdate.todoSummary?.items).toHaveLength(2);
      expect(received.some((r) => r.kind === 'chat.todo_updated')).toBe(true);

      // Replaying tool + chat.todo_updated records overrides prior tool todos and supports clearing.
      const cleared = await mod.service.updateTodos(chat.chatId, { items: [] });
      expect(cleared.todoSummary).toBeUndefined();
      const afterClear = await mod.service.read(chat.chatId);
      expect(afterClear.todoSummary).toBeUndefined();

      const page = await mod.service.records(chat.chatId, 0, 50);
      const replayed = extractTodoSummaryFromRecords(
        [
          {
            kind: 'tool.start',
            data: {
              toolCallId: 'call-1',
              name: 'todowrite',
              input: JSON.stringify({ todos: [{ content: 'Old tool todo', status: 'pending' }] })
            }
          },
          ...page.records
        ],
        '2026-12-12T00:00:00.000Z'
      );
      expect(replayed).toBeUndefined();

      // appendAgentNote
      const note = await mod.service.appendAgentNote(chat.chatId, {
        text: 'Completed schema check',
        status: 'ready'
      });
      expect(note.kind).toBe('chat.agent_note');
      expect(note.data).toEqual({ text: 'Completed schema check', status: 'ready' });

      await expect(
        mod.service.appendAgentNote(chat.chatId, { text: '   ' })
      ).rejects.toMatchObject({ code: 'invalid_request' });

      // appendUiCommand
      const openFile = await mod.service.appendUiCommand(chat.chatId, {
        action: 'open_file',
        path: 'src/index.ts'
      });
      expect(openFile.kind).toBe('ui.command');
      expect(openFile.data).toEqual({ action: 'open_file', path: 'src/index.ts' });

      const openDiff = await mod.service.appendUiCommand(chat.chatId, {
        action: 'open_diff',
        path: 'src/index.ts',
        layout: 'split',
        executionId: EXEC_ID
      });
      expect(openDiff.data).toEqual({
        action: 'open_diff',
        path: 'src/index.ts',
        layout: 'split',
        executionId: EXEC_ID
      });

      await expect(
        mod.service.appendUiCommand(chat.chatId, { action: 'open_file' })
      ).rejects.toMatchObject({ code: 'invalid_request' });

      // Archived chat rejects CLI mutations
      const latest = await mod.service.read(chat.chatId);
      await mod.service.archive(chat.chatId, { expectedRevision: latest.revision });
      await expect(
        mod.service.updateTodos(chat.chatId, { items: [{ content: 'x', status: 'pending' }] })
      ).rejects.toBeInstanceOf(ChatModuleError);
      await expect(
        mod.service.appendAgentNote(chat.chatId, { text: 'late' })
      ).rejects.toMatchObject({ code: 'chat_archived' });
      await expect(
        mod.service.appendUiCommand(chat.chatId, { action: 'focus_chat' })
      ).rejects.toMatchObject({ code: 'chat_archived' });
    } finally {
      unsubscribe();
    }
  });

  it('wires callerEnvironmentProvider through dispatch, session bind, and archive/delete revocation', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-cli-chat-prov-'));
    tempDirs.push(root);
    const db = new Database(':memory:');
    dbs.push(db);
    db.pragma('foreign_keys = ON');
    for (const migration of chatMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const catalog: ChatCatalogPort = {
      async getRole(ref) {
        return {
          roleId: ref.roleId,
          name: 'Developer',
          description: '',
          instructions: '',
          revision: 1,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution() {
        return {
          role: { roleId: ROLE_ID, revision: 1 },
          runtimeId: RUNTIME_ID,
          scopeId: ROLE_ID,
          settings: {
            roleRevision: 1,
            scopeId: ROLE_ID,
            authSource: 'native_current',
            model: { providerId: 'codex', modelId: 'gpt-5' },
            instructions: [],
            skills: [],
            mcp: [],
            permissionMode: 'auto'
          },
          configHash: 'hash',
          fieldSources: {},
          runnable: true,
          missing: []
        };
      }
    };

    const startSpy = vi.fn(async () => ({
      operationId: randomUUID(),
      status: 'accepted' as const,
      executionId: EXEC_ID,
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'native-sess-42' }
    }));
    let settled = false;
    const runtime = {
      start: startSpy,
      observe: vi.fn(async () => {
        settled = true;
        return {
          executionId: EXEC_ID,
          runtimeId: RUNTIME_ID,
          state: 'succeeded' as const,
          reasonCode: 'completed',
          lastEventSequence: 0,
          nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'native-sess-42' },
          updatedAt: '2026-12-12T00:00:01.000Z'
        };
      }),
      events: vi.fn(async () => ({ events: [], nextAfterSequence: 0, hasMore: false }))
    } as unknown as ChatRuntimePort;

    const resolvedContexts: ChatCallerEnvironmentContext[] = [];
    const boundSessions: Array<{ chatId: string; nativeSessionRef: { runtimeId: string; sessionId: string } }> = [];
    const revokedChats: string[] = [];

    const provider: ChatCallerEnvironmentProvider = {
      resolveTurnEnvironment(ctx) {
        resolvedContexts.push(ctx);
        return {
          sessionEnvironment: { SIDERA_CALLER_TOKEN: 'tok-per-turn' },
          prependPath: ['/opt/cli-bin']
        };
      },
      bindNativeSession(input) {
        boundSessions.push(input);
      },
      revokeChat(chatId) {
        revokedChats.push(chatId);
      }
    };

    const mod = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime,
      defaultWorkspaceDirectory: root,
      pollIntervalMs: 20,
      callerEnvironmentProvider: provider
    });
    modules.push(mod);

    const chat = await mod.service.create({ roleId: ROLE_ID });
    await mod.service.submit(chat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'hello'
    });

    await waitFor(() => (settled ? true : false));
    await waitFor(async () => {
      const current = await mod.service.read(chat.chatId);
      return current.currentInputId === undefined ? current : undefined;
    });

    expect(resolvedContexts).toHaveLength(1);
    expect(resolvedContexts[0]).toMatchObject({
      chatId: chat.chatId,
      roleId: ROLE_ID,
      workspaceDirectory: root,
      runtimeId: RUNTIME_ID,
      permissionMode: 'auto'
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    const startArg = (startSpy.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(startArg.sessionEnvironment).toEqual({ SIDERA_CALLER_TOKEN: 'tok-per-turn' });
    expect(startArg.prependPath).toEqual(['/opt/cli-bin']);

    expect(boundSessions.length).toBeGreaterThanOrEqual(1);
    expect(boundSessions[0]).toEqual({
      chatId: chat.chatId,
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'native-sess-42' }
    });

    // R2-01 / R2-04 / R2-05:
    // - updateTodos increments chat.revision monotonically
    // - appendUiCommand validates & preserves lineStart/lineEnd and diff source
    // - resumed turn passes nativeSessionRef into resolveTurnEnvironment before runtime.start()
    // - bindNativeSession exceptions never abort turn execution
    const revBeforeTodo = (await mod.service.read(chat.chatId)).revision;
    await mod.service.updateTodos(chat.chatId, {
      items: [{ content: 'Verify revision bump', status: 'in_progress' }]
    });
    const revAfterTodo = (await mod.service.read(chat.chatId)).revision;
    expect(revAfterTodo).toBeGreaterThan(revBeforeTodo);

    const uiFileCmd = await mod.service.appendUiCommand(chat.chatId, {
      action: 'open_file',
      path: 'src/store.mjs',
      lineStart: 10,
      lineEnd: 24
    });
    expect(uiFileCmd.data).toMatchObject({
      action: 'open_file',
      path: 'src/store.mjs',
      lineStart: 10,
      lineEnd: 24
    });
    const uiDiffCmd = await mod.service.appendUiCommand(chat.chatId, {
      action: 'open_diff',
      source: 'working-tree',
      layout: 'split'
    });
    expect(uiDiffCmd.data).toMatchObject({
      action: 'open_diff',
      source: 'working-tree',
      layout: 'split'
    });
    await expect(
      mod.service.appendUiCommand(chat.chatId, {
        action: 'open_file',
        path: 'src/store.mjs',
        lineStart: 20,
        lineEnd: 10
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

    const throwProvider = provider as {
      bindNativeSession?: (input: { chatId: string; nativeSessionRef: { runtimeId: string; sessionId: string } }) => void;
    };
    throwProvider.bindNativeSession = () => {
      throw new Error('simulated lease write failure');
    };
    settled = false;
    await mod.service.submit(chat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'second turn with nativeSessionRef pre-check'
    });
    await waitFor(() => (settled ? true : false));
    await waitFor(async () => {
      const current = await mod.service.read(chat.chatId);
      return current.currentInputId === undefined ? current : undefined;
    });
    expect(resolvedContexts).toHaveLength(2);
    expect(resolvedContexts[1]?.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: 'native-sess-42'
    });

    const latest = await mod.service.read(chat.chatId);
    await mod.service.archive(chat.chatId, { expectedRevision: latest.revision });
    expect(revokedChats).toContain(chat.chatId);
  });
});
