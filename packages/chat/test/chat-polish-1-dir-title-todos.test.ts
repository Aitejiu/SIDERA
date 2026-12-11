import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  deriveAutoChatTitle,
  extractMarkdownTodoSummary,
  extractTodoSummaryFromRecords,
  extractTodoSummaryFromToolEvent,
  publicTodoSummary,
  stripTodoInlineMarkdown,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort
} from '../src/index.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const TARGET_ROLE_ID = '33333333-3333-4333-8333-333333333333';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setup(options: {
  readonly move?: ChatRuntimePort['moveSessionForAttempt'];
  readonly runtime?: Partial<ChatRuntimePort>;
  readonly roleName?: string;
  readonly pollIntervalMs?: number;
} = {}): {
  db: Database.Database;
  service: ChatModule['service'];
  root: string;
  move: ReturnType<typeof vi.fn>;
  catalog: ChatCatalogPort;
} {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-polish-')));
  tempDirs.push(root);
  const db = new Database(':memory:');
  dbs.push(db);
  db.pragma('foreign_keys = ON');
  for (const migration of chatMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const catalog: ChatCatalogPort = {
    async getRole(reference) {
      return {
        roleId: reference.roleId,
        name: options.roleName ?? 'manger',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
        archived: false,
        resources: [],
        missing: [],
        runnable: true
      };
    },
    async resolveExecution(request) {
      return {
        role: request.roleRef,
        runtimeId: RUNTIME_ID,
        scopeId: 'scope-fixture',
        settings: {
          roleRevision: request.roleRef.revision,
          scopeId: 'scope-fixture',
          model: { providerId: 'fixture', modelId: 'fixture-model' },
          instructions: [],
          skills: [],
          mcp: []
        },
        configHash: 'fixture',
        fieldSources: {},
        runnable: true,
        missing: []
      } as never;
    }
  };
  const move = vi.fn(options.move ?? (async () => ({
    status: 'refused' as const,
    reasonCode: 'oar_resume_cwd_unsupported'
  })));
  const runtime = {
    moveSessionForAttempt: move,
    ...options.runtime
  } as unknown as ChatRuntimePort;
  const module = createChatModule({
    database: db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: root,
    projectRoots: [root],
    pollIntervalMs: options.pollIntervalMs ?? 60_000
  });
  modules.push(module);
  return { db, service: module.service, root, move, catalog };
}

function dir(root: string, name: string): string {
  return realpathSync(mkdtempSync(path.join(root, name)));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function nativeSession(db: Database.Database, chatId: string, settings?: unknown): void {
  db.prepare(
    'UPDATE chat_chats SET native_session_ref_json = ?, settings_json = ? WHERE chat_id = ?'
  ).run(
    JSON.stringify({ runtimeId: RUNTIME_ID, sessionId: 'native-session-1' }),
    JSON.stringify(settings ?? {}),
    chatId
  );
}

describe('CHAT-POLISH-1 setDirectory', () => {
  it('updates an unbound chat directly and writes no /cd input', async () => {
    const { db, service, root } = setup();
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Direct', directory: from });
    const before = await service.read(chat.chatId);
    const receipt = await service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: to
    });
    expect(receipt.status).toBe('accepted');
    expect(receipt.changed).toBe(true);
    expect(receipt.handoffArmed).toBe(false);
    expect(receipt.chat.directory).toBe(to);
    expect(receipt.chat.revision).toBe(before.revision + 1);
    const inputs = db.prepare('SELECT COUNT(*) AS count FROM chat_inputs WHERE chat_id = ?').get(chat.chatId) as { count: number };
    expect(inputs.count).toBe(0);
    const record = db.prepare(
      "SELECT kind, data_json FROM chat_records WHERE chat_id = ? AND kind = 'directory.changed'"
    ).get(chat.chatId) as { kind: string; data_json: string };
    expect(JSON.parse(record.data_json)).toMatchObject({
      toDirectory: to,
      source: 'ui_direct',
      handoffArmed: false
    });
    const control = db.prepare(
      "SELECT kind, status FROM chat_controls WHERE chat_id = ? AND kind = 'set_directory'"
    ).get(chat.chatId) as { kind: string; status: string };
    expect(control).toEqual({ kind: 'set_directory', status: 'completed' });
  });

  it('is idempotent for the same operation and does not touch revision twice', async () => {
    const { service, root } = setup();
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Idem', directory: from });
    const operationId = randomUUID();
    const first = await service.setDirectory(chat.chatId, { operationId, directory: to });
    const second = await service.setDirectory(chat.chatId, { operationId, directory: to });
    expect(first.status).toBe('accepted');
    expect(second.status).toBe('duplicate');
    expect(second.chat.revision).toBe(first.chat.revision);
  });

  it('returns changed=false without bumping revision for the current directory', async () => {
    const { db, service, root } = setup();
    const from = dir(root, 'from-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Same', directory: from });
    const before = await service.read(chat.chatId);
    const receipt = await service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: from
    });
    expect(receipt.changed).toBe(false);
    expect(receipt.chat.revision).toBe(before.revision);
    const count = db.prepare(
      "SELECT COUNT(*) AS count FROM chat_records WHERE chat_id = ? AND kind = 'directory.changed'"
    ).get(chat.chatId) as { count: number };
    expect(count.count).toBe(0);
  });

  it('treats a symlink alias of the current directory as unchanged', async () => {
    const { db, service, root, move } = setup();
    const real = dir(root, 'real-');
    const alias = path.join(root, `alias-${randomUUID()}`);
    symlinkSync(real, alias, 'dir');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Alias', directory: alias });
    nativeSession(db, chat.chatId);
    const before = await service.read(chat.chatId);
    for (const directory of [alias, real]) {
      const receipt = await service.setDirectory(chat.chatId, {
        operationId: randomUUID(),
        directory
      });
      expect(receipt.changed).toBe(false);
      expect(receipt.chat.revision).toBe(before.revision);
      expect(receipt.chat.directory).toBe(alias);
      expect(receipt.chat.nativeSessionRef).toEqual({
        runtimeId: RUNTIME_ID,
        sessionId: 'native-session-1'
      });
    }
    expect(move).not.toHaveBeenCalled();
    const count = db.prepare(
      "SELECT COUNT(*) AS count FROM chat_records WHERE chat_id = ? AND kind = 'directory.changed'"
    ).get(chat.chatId) as { count: number };
    expect(count.count).toBe(0);
  });

  it('arms a directory_switched handoff when native move is refused and preserves overrides', async () => {
    const { db, service, root, move } = setup();
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Handoff', directory: from });
    nativeSession(db, chat.chatId, {
      model: { providerId: 'fixture', modelId: 'fixture-model' },
      thinking: { variant: 'high' },
      permissionMode: 'plan'
    });
    const receipt = await service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: to
    });
    expect(move).toHaveBeenCalledTimes(1);
    expect(receipt.handoffArmed).toBe(true);
    expect(receipt.chat.directory).toBe(to);
    expect(receipt.chat.nativeSessionRef).toBeUndefined();
    expect(receipt.chat.settings).toMatchObject({
      model: { providerId: 'fixture', modelId: 'fixture-model' },
      thinking: { variant: 'high' },
      permissionMode: 'plan'
    });
    const row = db.prepare(
      'SELECT pending_handoff_json FROM chat_chats WHERE chat_id = ?'
    ).get(chat.chatId) as { pending_handoff_json: string };
    expect(JSON.parse(row.pending_handoff_json)).toMatchObject({
      reason: 'directory_switched',
      fromRuntimeId: RUNTIME_ID
    });
  });

  it('updates the native reference after a confirmed move', async () => {
    const { db, service, root } = setup({
      move: async (_reference, directory) => ({
        status: 'confirmed',
        runtimeId: RUNTIME_ID,
        sessionId: 'native-session-2',
        directory
      })
    });
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Move', directory: from });
    nativeSession(db, chat.chatId);
    const receipt = await service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: to
    });
    expect(receipt.handoffArmed).toBe(false);
    expect(receipt.chat.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: 'native-session-2'
    });
  });

  it('fails closed on session_busy and keeps the native reference', async () => {
    const { db, service, root } = setup({
      move: async () => ({ status: 'refused', reasonCode: 'session_busy' })
    });
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Busy move', directory: from });
    nativeSession(db, chat.chatId);
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: to })
    ).rejects.toMatchObject({ code: 'chat_busy', reasonCode: 'session_busy' });
    expect((await service.read(chat.chatId)).nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: 'native-session-1'
    });
  });

  it('rejects an unbound context restart boundary', async () => {
    const { db, service, root } = setup();
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Boundary', directory: from });
    db.prepare(
      `INSERT INTO chat_controls
       (operation_id, chat_id, kind, request_hash, status, created_at, updated_at)
       VALUES (?, ?, 'context_restart', 'hash', 'accepted', ?, ?)`
    ).run(
      randomUUID(),
      chat.chatId,
      '2026-12-11T00:00:00.000Z',
      '2026-12-11T00:00:00.000Z'
    );
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: to })
    ).rejects.toMatchObject({ code: 'chat_busy' });
  });

  it('rejects a setDirectory when an accepted stop control outlives the stop owner', async () => {
    const at = '2026-12-11T00:00:00.000Z';
    const { db, service, root, move } = setup();
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Stop gate', directory: from });
    nativeSession(db, chat.chatId);
    db.prepare('UPDATE chat_chats SET stop_operation_id = NULL WHERE chat_id = ?').run(chat.chatId);
    db.prepare(
      `INSERT INTO chat_controls
       (operation_id, chat_id, kind, request_hash, status, created_at, updated_at)
       VALUES (?, ?, 'stop', 'hash', 'accepted', ?, ?)`
    ).run(randomUUID(), chat.chatId, at, at);
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: to })
    ).rejects.toMatchObject({ code: 'chat_busy' });
    expect(move).not.toHaveBeenCalled();
  });

  it('rejects a role switch that resumes while a directory switch is in flight', async () => {
    let releaseMove: (() => void) | undefined;
    let releaseTargetRole: (() => void) | undefined;
    let targetRoleRequested: (() => void) | undefined;
    const targetRoleStarted = new Promise<void>((resolve) => {
      targetRoleRequested = resolve;
    });
    const { db, service, root, catalog } = setup({
      move: async (_reference, directory) =>
        await new Promise((resolve) => {
          releaseMove = () =>
            resolve({
              status: 'confirmed',
              runtimeId: RUNTIME_ID,
              sessionId: 'native-session-1',
              directory
            });
        })
    });
    const baseGetRole = catalog.getRole.bind(catalog);
    catalog.getRole = async (reference) => {
      if (reference.roleId === TARGET_ROLE_ID) {
        targetRoleRequested!();
        await new Promise<void>((resolve) => {
          releaseTargetRole = resolve;
        });
      }
      return baseGetRole(reference);
    };
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Role race', directory: from });
    nativeSession(db, chat.chatId);
    const pendingSwitch = service.switchRole(chat.chatId, {
      operationId: randomUUID(),
      expectedRevision: chat.revision,
      roleId: TARGET_ROLE_ID
    });
    await targetRoleStarted;
    const pendingMove = service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: to
    });
    await waitFor(() => releaseMove !== undefined);
    releaseTargetRole!();
    await expect(pendingSwitch).rejects.toMatchObject({
      code: 'chat_busy',
      reasonCode: 'directory_switch_in_progress'
    });
    releaseMove!();
    await expect(pendingMove).resolves.toMatchObject({ status: 'accepted', changed: true });
  });

  it('mutually excludes concurrent directory switches and reports same-operation replay as duplicate', async () => {
    let releaseMove: (() => void) | undefined;
    const { service, root } = setup({
      move: async (_reference, directory) =>
        await new Promise((resolve) => {
          releaseMove = () =>
            resolve({
              status: 'confirmed',
              runtimeId: RUNTIME_ID,
              sessionId: 'native-session-1',
              directory
            });
        })
    });
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Concurrent', directory: from });
    const db = dbs[dbs.length - 1]!;
    nativeSession(db, chat.chatId);
    const firstId = randomUUID();
    const first = service.setDirectory(chat.chatId, { operationId: firstId, directory: to });
    await waitFor(() => releaseMove !== undefined);
    await expect(
      service.setDirectory(chat.chatId, { operationId: firstId, directory: to })
    ).rejects.toMatchObject({ code: 'chat_busy' });
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: to })
    ).rejects.toMatchObject({ code: 'chat_busy' });
    releaseMove!();
    await expect(first).resolves.toMatchObject({ status: 'accepted' });
    await expect(
      service.setDirectory(chat.chatId, { operationId: firstId, directory: to })
    ).resolves.toMatchObject({ status: 'duplicate' });
  });

  it('consumes the directory_switched ledger on the next message and keeps overrides', async () => {
    const executionId = randomUUID();
    const at = '2026-12-11T00:00:00.000Z';
    const runtime: Partial<ChatRuntimePort> = {
      start: vi.fn(async () => ({
        status: 'accepted',
        executionId,
        nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'new-native-session' }
      })) as unknown as ChatRuntimePort['start'],
      events: vi.fn(async () => ({
        events: [
          {
            contractVersion: 'sidera-runtime-v1',
            executionId,
            sequence: 1,
            kind: 'terminal',
            occurredAt: at,
            data: { outcome: 'succeeded', text: '完成' }
          }
        ],
        nextSequence: 1,
        hasMore: false
      })) as unknown as ChatRuntimePort['events'],
      observe: vi.fn(async () => ({
        contractVersion: 'sidera-runtime-v1',
        executionId,
        runtimeId: RUNTIME_ID,
        state: 'succeeded',
        requestedModel: { providerId: 'fixture', modelId: 'fixture-model' },
        lastEventSequence: 1
      })) as unknown as ChatRuntimePort['observe']
    };
    const { db, service, root } = setup({ runtime });
    const from = dir(root, 'from-');
    const to = dir(root, 'to-');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Handoff flow', directory: from });
    nativeSession(db, chat.chatId, {
      model: { providerId: 'fixture', modelId: 'fixture-model' },
      thinking: { variant: 'high' },
      permissionMode: 'plan'
    });
    const moved = await service.setDirectory(chat.chatId, {
      operationId: randomUUID(),
      directory: to
    });
    expect(moved.handoffArmed).toBe(true);
    const inputId = randomUUID();
    await service.submit(chat.chatId, {
      inputId,
      kind: 'message',
      text: '继续实现'
    });
    await waitFor(() => {
      const page = db.prepare(
        `SELECT COUNT(*) AS count FROM chat_records
         WHERE chat_id = ? AND kind = 'chat.runtime_handoff'`
      ).get(chat.chatId) as { count: number };
      return page.count === 1;
    });
    const record = db.prepare(
      `SELECT data_json FROM chat_records
       WHERE chat_id = ? AND kind = 'chat.runtime_handoff'`
    ).get(chat.chatId) as { data_json: string };
    expect(JSON.parse(record.data_json)).toMatchObject({
      reason: 'directory_switched',
      toRuntimeId: RUNTIME_ID
    });
    const read = await service.read(chat.chatId);
    expect(read.settings).toMatchObject({
      model: { providerId: 'fixture', modelId: 'fixture-model' },
      thinking: { variant: 'high' },
      permissionMode: 'plan'
    });
    expect(read.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: 'new-native-session'
    });
  });

  it('updates todoSummary from two-phase tool events and prefers tool over terminal markdown', async () => {
    const executionId = randomUUID();
    const at = '2026-12-11T00:00:00.000Z';
    const todoInput = JSON.stringify({
      todos: [
        { content: '读取配置', status: 'completed' },
        { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' }
      ]
    });
    const runtime: Partial<ChatRuntimePort> = {
      start: vi.fn(async () => ({
        status: 'accepted',
        executionId,
        nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'todo-session' }
      })) as unknown as ChatRuntimePort['start'],
      events: vi.fn(async () => ({
        events: [
          {
            contractVersion: 'sidera-runtime-v1',
            executionId,
            sequence: 1,
            kind: 'tool.start',
            occurredAt: at,
            data: { toolCallId: 'todo-1', name: 'todowrite', tool: 'todowrite' }
          },
          {
            contractVersion: 'sidera-runtime-v1',
            executionId,
            sequence: 2,
            kind: 'tool.update',
            occurredAt: at,
            data: { toolCallId: 'todo-1', inputDelta: todoInput }
          },
          {
            contractVersion: 'sidera-runtime-v1',
            executionId,
            sequence: 3,
            kind: 'terminal',
            occurredAt: at,
            data: {
              outcome: 'succeeded',
              text: '- [x] markdown only\n- [ ] should not override'
            }
          }
        ],
        nextSequence: 3,
        hasMore: false
      })) as unknown as ChatRuntimePort['events'],
      observe: vi.fn(async () => ({
        contractVersion: 'sidera-runtime-v1',
        executionId,
        runtimeId: RUNTIME_ID,
        state: 'succeeded',
        requestedModel: { providerId: 'fixture', modelId: 'fixture-model' },
        lastEventSequence: 3
      })) as unknown as ChatRuntimePort['observe']
    };
    const { service } = setup({ runtime, pollIntervalMs: 20 });
    const chat = await service.create({ roleId: ROLE_ID, title: 'Todo events' });
    await service.submit(chat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '实现导出'
    });
    let read = await service.read(chat.chatId);
    for (let attempt = 0; attempt < 100 && read.todoSummary === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      read = await service.read(chat.chatId);
    }
    expect(read.todoSummary).toMatchObject({
      total: 2,
      completed: 1,
      inProgress: 1,
      activeText: '正在实现导出',
      items: [
        { content: '读取配置', status: 'completed' },
        { content: '实现导出', status: 'in_progress' }
      ]
    });
  });

  it('rejects unauthorized, invalid, archived and busy chats', async () => {
    const { db, service, root } = setup();
    const workspace = dir(root, 'workspace-');
    const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-outside-')));
    tempDirs.push(outside);
    const chat = await service.create({ roleId: ROLE_ID, title: 'Guards', directory: workspace });
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: outside })
    ).rejects.toMatchObject({ reasonCode: 'project_not_authorized' });
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: '/does/not/exist' })
    ).rejects.toMatchObject({ reasonCode: 'invalid_directory' });
    for (const relative of ['.', 'apps', ' src']) {
      await expect(
        service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: relative })
      ).rejects.toMatchObject({ reasonCode: 'invalid_directory' });
    }
    db.prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision, request_hash, created_at, updated_at)
       VALUES (?, ?, 'message', 'pending', 'pending', 1, 1, 'hash', ?, ?)`
    ).run(randomUUID(), chat.chatId, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z');
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: dir(root, 'next-') })
    ).rejects.toMatchObject({ code: 'chat_busy' });
    db.prepare("UPDATE chat_chats SET status = 'archived' WHERE chat_id = ?").run(chat.chatId);
    await expect(
      service.setDirectory(chat.chatId, { operationId: randomUUID(), directory: workspace })
    ).rejects.toMatchObject({ code: 'chat_archived' });
  });
});

describe('CHAT-POLISH-1 auto title', () => {
  it('derives the first-message title from role placeholder and never overwrites custom titles', async () => {
    const { service } = setup({ roleName: 'manger' });
    const derived = await service.create({ roleId: ROLE_ID, directory: undefined });
    expect(derived.title).toBe('manger');
    await service.submit(derived.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '[Skill: review] 帮我修复登录流程并补充测试。'
    });
    expect((await service.read(derived.chatId)).title).toBe('帮我修复登录流程并补充测试');

    const custom = await service.create({ roleId: ROLE_ID, title: '我的自定义任务' });
    await service.submit(custom.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '另一个任务'
    });
    expect((await service.read(custom.chatId)).title).toBe('我的自定义任务');
  });

  it('falls back to the first project ref or attachment filename', () => {
    expect(deriveAutoChatTitle('[Skill: x] > 引用\n@src/app.ts\n')).toBe('引用');
    expect(
      deriveAutoChatTitle('[Skill: x] > 第一行引用\n> 第二行引用\n修复登录并发失败。')
    ).toBe('修复登录并发失败');
    expect(
      deriveAutoChatTitle('[Skill: x] > 第一行引用\n> 第二行引用\n')
    ).toBe('第一行引用 第二行引用');
    expect(deriveAutoChatTitle('', [{ relativePath: 'src/utils/formatter.ts' }])).toBe(
      'formatter.ts'
    );
    expect(deriveAutoChatTitle('', [], [{ filename: 'notes.md' }])).toBe('notes.md');
    expect(
      deriveAutoChatTitle('> 引用旧文\n@src/utils/formatter.ts', [
        { relativePath: 'src/utils/formatter.ts' }
      ])
    ).toBe('formatter.ts');
    expect(deriveAutoChatTitle('> 引用旧文\n@src/utils/formatter.ts')).toBe('引用旧文');
  });
});

describe('CHAT-POLISH-1 todo summary', () => {
  it('applies the 0011 migration and projects a bounded summary', async () => {
    const { db, service } = setup();
    const columns = db.prepare('PRAGMA table_info(chat_chats)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('todo_summary_json');
    const chat = await service.create({ roleId: ROLE_ID, title: 'Todo' });
    db.prepare('UPDATE chat_chats SET todo_summary_json = ? WHERE chat_id = ?').run(
      JSON.stringify({
        total: 2,
        completed: 1,
        inProgress: 1,
        activeText: '实现导出',
        items: [
          { content: '读取配置', status: 'completed' },
          { content: '实现导出', status: 'in_progress' }
        ],
        updatedAt: '2026-12-11T00:00:00.000Z',
        source: 'tool'
      }),
      chat.chatId
    );
    const read = await service.read(chat.chatId);
    expect(read.todoSummary).toEqual({
      total: 2,
      completed: 1,
      inProgress: 1,
      activeText: '实现导出',
      items: [
        { content: '读取配置', status: 'completed' },
        { content: '实现导出', status: 'in_progress' }
      ],
      updatedAt: '2026-12-11T00:00:00.000Z'
    });
  });

  it('parses todowrite/update_plan/update_steps and markdown fallback', () => {
    expect(
      extractTodoSummaryFromToolEvent(
        {
          name: 'todowrite',
          input: JSON.stringify({
            todos: [
              { content: '读取配置', status: 'completed' },
              { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' }
            ]
          })
        },
        '2026-12-11T00:00:00.000Z'
      )
    ).toMatchObject({
      total: 2,
      completed: 1,
      inProgress: 1,
      activeText: '正在实现导出',
      source: 'tool'
    });
    expect(
      extractTodoSummaryFromToolEvent(
        {
          name: 'update_plan',
          input: JSON.stringify({ plan: [{ step: '检查', status: 'pending' }, { step: '提交', status: 'completed' }] })
        },
        '2026-12-11T00:00:00.000Z'
      )?.total
    ).toBe(2);
    expect(
      extractTodoSummaryFromToolEvent(
        {
          name: 'update_steps',
          input: JSON.stringify({ steps: [{ title: '检查', status: 'done' }, { title: '提交', status: 'skipped' }] })
        },
        '2026-12-11T00:00:00.000Z'
      )
    ).toMatchObject({ total: 1, completed: 1 });
    expect(
      extractMarkdownTodoSummary(
        '说明\n```\n- [ ] 代码块内忽略\n- [x] 也忽略\n```\n- [ ] 规划\n- [x] 已完成',
        '2026-12-11T00:00:00.000Z'
      )
    ).toMatchObject({ total: 2, completed: 1, source: 'markdown' });
    expect(extractMarkdownTodoSummary('- [ ] only one', 'x')).toBeUndefined();
  });

  it('correlates two-phase tool.start and tool.update input deltas', () => {
    const payload = JSON.stringify({
      todos: [
        { content: '读取配置', status: 'completed' },
        { content: '实现导出', status: 'in_progress', activeForm: '正在实现导出' }
      ]
    });
    const first = payload.slice(0, 20);
    const second = payload.slice(20);
    const summary = extractTodoSummaryFromRecords(
      [
        { kind: 'tool.start', data: { toolCallId: 'call-1', name: 'todowrite', input: '' } },
        { kind: 'tool.update', data: { toolCallId: 'call-1', inputDelta: first } },
        { kind: 'tool.update', data: { toolCallId: 'call-1', inputDelta: second } }
      ],
      '2026-12-11T00:00:00.000Z'
    );
    expect(summary).toMatchObject({
      total: 2,
      completed: 1,
      inProgress: 1,
      activeText: '正在实现导出',
      source: 'tool'
    });
    expect(
      extractTodoSummaryFromRecords(
        [
          { kind: 'tool.start', data: { toolCallId: 'call-2', name: 'execute', input: '' } },
          {
            kind: 'tool.update',
            data: {
              toolCallId: 'call-2',
              name: 'update_plan',
              input: JSON.stringify({ plan: [{ step: '检查', status: 'pending' }] })
            }
          }
        ],
        '2026-12-11T00:00:00.000Z'
      )
    ).toMatchObject({ total: 1, source: 'tool' });
  });

  it('SIM-02: 清洗 Todo 内联 Markdown 与旧持久化 TodoSummary，并按规则提炼对话标题', () => {
    expect(
      stripTodoInlineMarkdown(
        '**实现** `src/app.ts` 中的 [登录校验](https://example.com) 与 `__init__.py` __逻辑__'
      )
    ).toBe('实现 src/app.ts 中的 登录校验 与 __init__.py 逻辑');
    expect(
      stripTodoInlineMarkdown('检查 src/__init__.py 与 __init__.py 和 __main__.py 导出，Done __bold__.')
    ).toBe('检查 src/__init__.py 与 __init__.py 和 __main__.py 导出，Done bold.');
    expect(stripTodoInlineMarkdown('确认 *.ts 与 `a_b` ~~废弃~~ 逻辑')).toBe(
      '确认 *.ts 与 a_b 废弃 逻辑'
    );
    expect(deriveAutoChatTitle('检查 src/__init__.py 与 __init__.py 导出')).toBe(
      '检查 src/__init__.py 与 __init__.py 导出'
    );

    const legacyProjection = publicTodoSummary({
      total: 2,
      completed: 1,
      inProgress: 1,
      pending: 0,
      source: 'markdown',
      updatedAt: '2026-12-11T00:00:00.000Z',
      activeText: '**校验** `WorkspaceDirectoryPicker.tsx` 高度',
      items: [
        { content: '[目录弹层](file:///tmp/a) 样式', status: 'completed' },
        { content: '**校验** `WorkspaceDirectoryPicker.tsx` 高度', status: 'in_progress' }
      ]
    });
    expect(legacyProjection).toMatchObject({
      activeText: '校验 WorkspaceDirectoryPicker.tsx 高度',
      items: [
        { content: '目录弹层 样式', status: 'completed' },
        { content: '校验 WorkspaceDirectoryPicker.tsx 高度', status: 'in_progress' }
      ]
    });

    const mdTodos = extractMarkdownTodoSummary(
      '- [x] 完成 **标题清洗**\n- [ ] 检查 [sidebar](https://example.com) 的 `branch` 显示',
      '2026-12-11T00:00:00.000Z'
    );
    expect(mdTodos?.items.map((item) => item.content)).toEqual([
      '完成 标题清洗',
      '检查 sidebar 的 branch 显示'
    ]);

    expect(deriveAutoChatTitle('/ 请帮我重构工作区目录弹窗自适应高度')).toBe(
      '重构工作区目录弹窗自适应高度'
    );
    expect(deriveAutoChatTitle('我想做一个可复用的工作区目录选择器组件')).toBe(
      '可复用的工作区目录选择器组件'
    );
    expect(deriveAutoChatTitle('帮我写一个支持中间省略的分支名工具函数')).toBe(
      '支持中间省略的分支名工具函数'
    );
    expect(deriveAutoChatTitle('请在当前仓库检查移动端活动时间线点击热区')).toBe(
      '仓库检查移动端活动时间线点击热区'
    );
    expect(deriveAutoChatTitle('帮我修复登录流程并补充测试')).toBe('帮我修复登录流程并补充测试');
    expect(
      deriveAutoChatTitle(
        '帮我深入排查并且彻底修复右侧工作区目录选择器在紧凑视口下高度被截断导致自定义路径无法点击的问题'
      )
    ).not.toMatch(/^帮我/);
    const backtickTitle = deriveAutoChatTitle(
      '请优化 `WorkspaceDirectoryPicker.tsx` 的弹出空间自适应定位逻辑'
    );
    expect(backtickTitle).not.toContain('`');
    expect(backtickTitle).toContain('WorkspaceDirectoryPicker.tsx');
    expect(
      deriveAutoChatTitle(
        '请帮我深入排查一下为什么左侧导航栏多工作区列表中分支名称过长以及 `ChatHeaderBar.tsx` 依然出现标签截断和冗余计数的问题'
      )
    ).toMatch(/^ChatHeaderBar\.tsx · /);
  });
});
