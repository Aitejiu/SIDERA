import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort
} from '../src/index.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setup(): { db: Database.Database; service: ChatModule['service']; root: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-uxh3-'));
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
        name: 'Developer',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        archived: false,
        resources: [],
        missing: [],
        runnable: true
      };
    },
    async resolveExecution() {
      throw new Error('resolveExecution is not used in these tests');
    }
  };
  const module = createChatModule({
    database: db as unknown as ChatDatabase,
    catalog,
    runtime: {} as ChatRuntimePort,
    defaultWorkspaceDirectory: root,
    projectRoots: [root]
  });
  modules.push(module);
  return { db, service: module.service, root };
}

function commandId(): string {
  return randomUUID();
}

describe('UX-HANDY-3 shell commands and global search', () => {
  it('runs a command in the bound workspace, persists one terminal record, and replays idempotently', async () => {
    const { db, service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    const id = commandId();
    const command = "printf 'run\\n' >> runs.txt && printf 'hello'";
    const first = await service.runShellCommand(chat.chatId, { commandId: id, command });
    expect(first.status).toBe('accepted');
    expect(first.record.kind).toBe('chat.shell_command');
    expect(first.record.data).toMatchObject({
      schema: 'sidera.chat-shell-command.v1',
      commandId: id,
      command,
      exitCode: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      stdout: 'hello',
      stderr: ''
    });
    expect(readFileSync(path.join(workspace, 'runs.txt'), 'utf8')).toBe('run\n');

    const second = await service.runShellCommand(chat.chatId, { commandId: id, command });
    expect(second.status).toBe('duplicate');
    expect(second.record.sequence).toBe(first.record.sequence);
    expect(readFileSync(path.join(workspace, 'runs.txt'), 'utf8')).toBe('run\n');

    const page = await service.records(chat.chatId);
    expect(page.records.filter((record) => record.kind === 'chat.shell_command')).toHaveLength(1);
    const control = db
      .prepare('SELECT kind, status FROM chat_controls WHERE operation_id = ?')
      .get(id) as { kind: string; status: string };
    expect(control).toEqual({ kind: 'shell_command', status: 'completed' });
  });

  it('rejects a conflicting reuse of the command id without running the command again', async () => {
    const { service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    const other = await service.create({ roleId: ROLE_ID, title: 'Other', directory: workspace });
    const id = commandId();
    await service.runShellCommand(chat.chatId, { commandId: id, command: 'printf ok' });
    await expect(
      service.runShellCommand(chat.chatId, { commandId: id, command: 'printf different' })
    ).rejects.toMatchObject({ code: 'operation_conflict', reasonCode: 'operation_conflict' });
    await expect(
      service.runShellCommand(other.chatId, { commandId: id, command: 'printf ok' })
    ).rejects.toMatchObject({ code: 'operation_conflict', reasonCode: 'operation_conflict' });
  });

  it('requires an explicitly bound workspace and never falls back to the default directory', async () => {
    const { service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'No directory' });
    await expect(
      service.runShellCommand(chat.chatId, { commandId: commandId(), command: 'printf ok' })
    ).rejects.toMatchObject({
      code: 'chat_not_runnable',
      reasonCode: 'workspace_directory_required'
    });
  });

  it('rejects a directory outside the authorized roots', async () => {
    const { service } = setup();
    const outside = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-uxh3-outside-'));
    tempDirs.push(outside);
    const chat = await service.create({ roleId: ROLE_ID, title: 'Outside', directory: outside });
    await expect(
      service.runShellCommand(chat.chatId, { commandId: commandId(), command: 'printf ok' })
    ).rejects.toMatchObject({
      code: 'invalid_request',
      reasonCode: 'workspace_unauthorized'
    });
  });

  it('validates the command and clamps invalid timeouts', async () => {
    const { service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    for (const command of ['', '   ', 'x'.repeat(8193), 'echo \0 bad']) {
      await expect(
        service.runShellCommand(chat.chatId, { commandId: commandId(), command })
      ).rejects.toMatchObject({ code: 'invalid_request', reasonCode: 'shell_command_invalid' });
    }
    await expect(
      service.runShellCommand(chat.chatId, {
        commandId: commandId(),
        command: 'printf ok',
        timeoutMs: Number.NaN
      })
    ).rejects.toMatchObject({ code: 'invalid_request', reasonCode: 'shell_command_invalid' });
  });

  it('terminates a timed-out command and records the timeout flag', async () => {
    const { service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    const receipt = await service.runShellCommand(chat.chatId, {
      commandId: commandId(),
      command: 'sleep 5',
      timeoutMs: 500
    });
    expect(receipt.record.data).toMatchObject({
      timedOut: true,
      exitCode: null
    });
    expect(receipt.record.data.durationMs).toBeGreaterThanOrEqual(500);
    expect(receipt.record.data.durationMs).toBeLessThan(4000);
  });

  it('searches chat inputs and shell output, ignores empty queries, and clamps the limit', async () => {
    const { db, service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Search', directory: workspace });
    db.prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision, request_hash, created_at, updated_at)
       VALUES (?, ?, 'message', ?, 'succeeded', 1, 1, 'hash', ?, ?)`
    ).run(
      randomUUID(),
      chat.chatId,
      '[Skill: review] 请检查数据库迁移的搜索行为',
      '2026-12-10T00:00:00.000Z',
      '2026-12-10T00:00:00.000Z'
    );
    await service.runShellCommand(chat.chatId, {
      commandId: commandId(),
      command: 'printf "shell-search-token"'
    });
    expect(await service.search({ query: '   ' })).toEqual([]);
    const hits = await service.search({ query: '数据库迁移' });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ chatId: chat.chatId });
    expect(hits[0]!.snippet).not.toContain('[Skill:');
    const shellHits = await service.search({ query: 'shell-search-token' });
    expect(shellHits).toHaveLength(1);
    expect(shellHits[0]!.chatId).toBe(chat.chatId);
    const clamped = await service.search({ query: 'search', limit: 999 });
    expect(clamped.length).toBeLessThanOrEqual(50);
  });

  it('runs one child process for concurrent identical commandId requests', async () => {
    const { service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    const id = commandId();
    const command = "printf 'run\\n' >> concurrent.txt && sleep 0.3 && printf ok";
    const [first, second] = await Promise.all([
      service.runShellCommand(chat.chatId, { commandId: id, command }),
      service.runShellCommand(chat.chatId, { commandId: id, command })
    ]);
    expect([first.status, second.status].sort()).toEqual(['accepted', 'duplicate']);
    expect(readFileSync(path.join(workspace, 'concurrent.txt'), 'utf8')).toBe('run\n');
    const page = await service.records(chat.chatId);
    expect(page.records.filter((record) => record.kind === 'chat.shell_command')).toHaveLength(1);
  });

  it('rejects a concurrent conflicting commandId before spawning a second child', async () => {
    const { service, root } = setup();
    const workspace = mkdtempSync(path.join(root, 'workspace-'));
    const chat = await service.create({ roleId: ROLE_ID, title: 'Shell', directory: workspace });
    const id = commandId();
    const first = service.runShellCommand(chat.chatId, {
      commandId: id,
      command: "printf 'first\\n' >> first.txt && sleep 0.3"
    });
    await expect(
      service.runShellCommand(chat.chatId, {
        commandId: id,
        command: "printf 'second\\n' >> second.txt"
      })
    ).rejects.toMatchObject({ code: 'operation_conflict', reasonCode: 'operation_conflict' });
    await expect(first).resolves.toMatchObject({ status: 'accepted' });
    expect(existsSync(path.join(workspace, 'first.txt'))).toBe(true);
    expect(existsSync(path.join(workspace, 'second.txt'))).toBe(false);
  });

  it('does not let a long reply stream starve older chats and never matches JSON keys', async () => {
    const { db, service, root } = setup();
    const older = await service.create({ roleId: ROLE_ID, title: 'Older' });
    const newer = await service.create({ roleId: ROLE_ID, title: 'Newer' });
    db.prepare('UPDATE chat_chats SET updated_at = ? WHERE chat_id = ?').run(
      '2026-12-10T00:00:00.000Z',
      older.chatId
    );
    db.prepare('UPDATE chat_chats SET updated_at = ? WHERE chat_id = ?').run(
      '2026-12-10T01:00:00.000Z',
      newer.chatId
    );
    db.prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision, request_hash, created_at, updated_at)
       VALUES (?, ?, 'message', ?, 'succeeded', 1, 1, 'hash', ?, ?)`
    ).run(
      randomUUID(),
      older.chatId,
      'delta exit older-message-token',
      '2026-12-10T00:00:00.000Z',
      '2026-12-10T00:00:00.000Z'
    );
    const insertRecord = db.prepare(
      `INSERT INTO chat_records
       (chat_id, sequence, kind, data_json, execution_id, runtime_sequence, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`
    );
    for (let index = 1; index <= 450; index += 1) {
      insertRecord.run(
        newer.chatId,
        index + 10,
        'reply.delta',
        JSON.stringify({ delta: `filler-${index}` }),
        '2026-12-10T01:00:00.000Z'
      );
    }
    insertRecord.run(
      newer.chatId,
      500,
      'chat.shell_command',
      JSON.stringify({
        schema: 'sidera.chat-shell-command.v1',
        command: 'printf ok',
        stdout: 'ok',
        stderr: '',
        exitCode: 0
      }),
      '2026-12-10T01:00:00.000Z'
    );

    const deltaHits = await service.search({ query: 'delta' });
    expect(deltaHits.map((hit) => hit.chatId)).toEqual([older.chatId]);
    const exitHits = await service.search({ query: 'exit' });
    expect(exitHits.map((hit) => hit.chatId)).toEqual([older.chatId]);
  });

  it('keeps a tail keyword visible in the centered search snippet', async () => {
    const { db, service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Snippet' });
    const token = 'E2E_R3_MARK_TOKEN_9912';
    const text = `这是一段较长的中文讨论上下文用于核验搜索摘要窗口不会把尾部关键字挤出省略号：${token}`;
    db.prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision, request_hash, created_at, updated_at)
       VALUES (?, ?, 'message', ?, 'succeeded', 1, 1, 'hash', ?, ?)`
    ).run(
      randomUUID(),
      chat.chatId,
      text,
      '2026-12-10T00:00:00.000Z',
      '2026-12-10T00:00:00.000Z'
    );
    const [hit] = await service.search({ query: token });
    expect(hit).toBeDefined();
    expect(hit!.snippet.startsWith('…')).toBe(true);
    expect(hit!.snippet).toContain(token);
    expect(hit!.snippet.indexOf(token)).toBeLessThanOrEqual(14);
  });

  it('keeps W11-E1 /help and /status local commands unchanged', async () => {
    const { service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Local' });
    const help = await service.runLocalCommand(chat.chatId, {
      commandId: commandId(),
      text: '/help'
    });
    expect(help.command).toBe('help');
    expect(help.record.kind).toBe('local_command');
    const status = await service.runLocalCommand(chat.chatId, {
      commandId: commandId(),
      text: '/status'
    });
    expect(status.command).toBe('status');
    expect(status.record.data).toMatchObject({ schema: 'sidera.chat-local-command.v1' });
    await expect(
      service.runLocalCommand(chat.chatId, { commandId: commandId(), text: '!' })
    ).rejects.toBeInstanceOf(ChatModuleError);
  });
});
