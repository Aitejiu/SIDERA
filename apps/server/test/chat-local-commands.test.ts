import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatRecord,
  type ChatService
} from '@workbench/chat';
import type { ChatRuntimePort } from '@workbench/chat';
import type { RuntimeExecutionGateway } from '@workbench/runtime';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fixture', modelId: 'fixture' } as const;
const THINKING = { variant: 'high' } as const;

const TEMP: string[] = [];
const SERVICES: ChatService[] = [];
const DATABASES: DatabaseHandle[] = [];
const APPS: WorkbenchApp[] = [];

interface LocalCommandReceipt {
  readonly commandId: string;
  readonly chatId: string;
  readonly command: 'help' | 'status';
  readonly status: 'accepted' | 'duplicate';
  readonly record: ChatRecord;
}

interface LocalCommandService extends ChatService {
  runLocalCommand(
    chatId: string,
    request: { readonly commandId: string; readonly text: string }
  ): Promise<LocalCommandReceipt>;
}

interface RuntimeCalls {
  start: number;
  getOperation: number;
  observe: number;
  events: number;
  interrupt: number;
  replyApproval: number;
  reconcile: number;
  moveSessionForAttempt: number;
  verifySessionMove: number;
}

interface CatalogCalls {
  getRole: number;
  resolveExecution: number;
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly directory: string;
  readonly db: DatabaseHandle;
  readonly service: ChatService;
  readonly chatId: string;
  readonly runtime: ChatRuntimePort;
  readonly runtimeCalls: RuntimeCalls;
  readonly catalogCalls: CatalogCalls;
}

function temporaryDirectory(prefix = 'workbench-local-command-'): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP.push(directory);
  return directory;
}

function makeCatalog(calls: CatalogCalls): CatalogService {
  return {
    async getRole(reference: { roleId: string }) {
      calls.getRole += 1;
      return {
        roleId: reference.roleId,
        name: 'Local Command Reader',
        description: '',
        instructions: 'read status',
        revision: 1,
        createdAt: '2026-11-24T00:00:00.000Z',
        updatedAt: '2026-11-24T00:00:00.000Z',
        archived: false,
        resources: [],
        missing: [],
        runnable: true
      };
    },
    async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
      calls.resolveExecution += 1;
      return {
        role: request.roleRef,
        runtimeId: RUNTIME_ID,
        scopeId: SCOPE_ID,
        settings: {
          roleRevision: request.roleRef.revision,
          scopeId: SCOPE_ID,
          model: MODEL,
          instructions: ['read status'],
          skills: [],
          mcp: []
        },
        configHash: 'local-command-fixture',
        fieldSources: {},
        runnable: true,
        missing: []
      };
    }
  } as unknown as CatalogService;
}

function makeRuntime(calls: RuntimeCalls): ChatRuntimePort {
  const unexpected = async (name: string): Promise<never> => {
    calls[name as keyof RuntimeCalls] += 1;
    throw new Error(`unexpected runtime ${name}`);
  };
  return {
    start: () => unexpected('start'),
    getOperation: () => unexpected('getOperation'),
    observe: () => unexpected('observe'),
    events: () => unexpected('events'),
    interrupt: () => unexpected('interrupt'),
    replyApproval: () => unexpected('replyApproval'),
    reconcile: () => unexpected('reconcile'),
    moveSessionForAttempt: () => unexpected('moveSessionForAttempt'),
    verifySessionMove: () => unexpected('verifySessionMove')
  } as unknown as ChatRuntimePort;
}

function makeService(
  db: DatabaseHandle,
  catalog: CatalogService,
  runtime: ChatRuntimePort,
  workspace: string,
  projectRoot: string
): ChatService {
  const service = createChatModule({
    database: db.db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: workspace,
    projectRoots: [projectRoot],
    pollIntervalMs: 60_000
  }).service;
  SERVICES.push(service);
  return service;
}

function openChatDb(dataDir: string): DatabaseHandle {
  const db = openDatabase({
    dataDir,
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  DATABASES.push(db);
  return db;
}

async function fixture(): Promise<Fixture> {
  const root = temporaryDirectory();
  const workspace = path.join(root, 'workspace');
  const directory = path.join(root, 'project');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(directory, { recursive: true });
  const db = openChatDb(path.join(root, 'db'));
  const runtimeCalls: RuntimeCalls = {
    start: 0,
    getOperation: 0,
    observe: 0,
    events: 0,
    interrupt: 0,
    replyApproval: 0,
    reconcile: 0,
    moveSessionForAttempt: 0,
    verifySessionMove: 0
  };
  const catalogCalls: CatalogCalls = { getRole: 0, resolveExecution: 0 };
  const runtime = makeRuntime(runtimeCalls);
  const catalog = makeCatalog(catalogCalls);
  const service = makeService(db, catalog, runtime, workspace, root);
  const chat = await service.create({ roleId: ROLE_ID, directory });
  return {
    root,
    workspace,
    directory,
    db,
    service,
    chatId: chat.chatId,
    runtime,
    runtimeCalls,
    catalogCalls
  };
}

function runCommand(
  service: ChatService,
  chatId: string,
  commandId: string,
  text: string
): Promise<LocalCommandReceipt> {
  return Promise.resolve().then(() =>
    (service as LocalCommandService).runLocalCommand(chatId, { commandId, text })
  );
}

async function errorOf(promise: Promise<unknown>): Promise<ChatModuleError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChatModuleError);
    return error as ChatModuleError;
  }
  throw new Error('expected a ChatModuleError rejection');
}

function count(db: DatabaseHandle, sql: string, ...params: unknown[]): number {
  const row = db.db.prepare(sql).get(...params) as { value?: number } | undefined;
  return Number(row?.value ?? 0);
}

function recordCount(db: DatabaseHandle, chatId: string): number {
  return count(
    db,
    'SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ?',
    chatId
  );
}

function inputCount(db: DatabaseHandle, chatId: string): number {
  return count(
    db,
    'SELECT COUNT(*) AS value FROM chat_inputs WHERE chat_id = ?',
    chatId
  );
}

function controlCount(db: DatabaseHandle, chatId: string): number {
  return count(
    db,
    'SELECT COUNT(*) AS value FROM chat_controls WHERE chat_id = ?',
    chatId
  );
}

function controlRow(db: DatabaseHandle, operationId: string): Record<string, unknown> | undefined {
  return db.db
    .prepare('SELECT * FROM chat_controls WHERE operation_id = ?')
    .get(operationId) as Record<string, unknown> | undefined;
}

function chatRow(db: DatabaseHandle, chatId: string): Record<string, unknown> {
  return db.db
    .prepare('SELECT * FROM chat_chats WHERE chat_id = ?')
    .get(chatId) as Record<string, unknown>;
}

function allInputs(db: DatabaseHandle, chatId: string): Record<string, unknown>[] {
  return db.db
    .prepare('SELECT * FROM chat_inputs WHERE chat_id = ? ORDER BY queue_order ASC')
    .all(chatId) as Record<string, unknown>[];
}

function seedChat(
  db: DatabaseHandle,
  chatId: string,
  fields: {
    directory?: string | null;
    queuePaused: boolean;
    settings?: Record<string, unknown>;
    nativeSessionRef?: Record<string, unknown> | null;
    currentInputId?: string | null;
    currentExecutionId?: string | null;
    currentExecutionState?: string | null;
    revision: number;
  }
): void {
  db.db
    .prepare(
      `UPDATE chat_chats
       SET directory = ?, queue_paused = ?, settings_json = ?,
           native_session_ref_json = ?, current_input_id = ?,
           current_execution_id = ?, current_execution_state = ?, revision = ?
       WHERE chat_id = ?`
    )
    .run(
      fields.directory === undefined ? null : fields.directory,
      fields.queuePaused ? 1 : 0,
      JSON.stringify(fields.settings ?? {}),
      fields.nativeSessionRef === undefined || fields.nativeSessionRef === null
        ? null
        : JSON.stringify(fields.nativeSessionRef),
      fields.currentInputId ?? null,
      fields.currentExecutionId ?? null,
      fields.currentExecutionState ?? null,
      fields.revision,
      chatId
    );
}

function seedInput(
  db: DatabaseHandle,
  input: {
    inputId: string;
    chatId: string;
    kind: 'message' | 'directory_command';
    text: string;
    status: 'pending' | 'running' | 'unknown';
    queueOrder: number;
    executionId?: string;
  }
): void {
  db.db
    .prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision,
        operation_id, execution_id, request_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?)`
    )
    .run(
      input.inputId,
      input.chatId,
      input.kind,
      input.text,
      input.status,
      input.queueOrder,
      input.executionId ?? null,
      input.inputId,
      '2026-11-24T00:00:00.000Z',
      '2026-11-24T00:00:00.000Z'
    );
}

function seedControl(
  db: DatabaseHandle,
  operationId: string,
  chatId: string,
  kind: string,
  receipt: Record<string, unknown> = {}
): void {
  db.db
    .prepare(
      `INSERT INTO chat_controls
       (operation_id, chat_id, kind, request_hash, status, receipt_json,
        target_input_id, target_execution_id, interrupt_sent, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'accepted', ?, NULL, NULL, 0, ?, ?)`
    )
    .run(
      operationId,
      chatId,
      kind,
      kind === 'stop' ? 'stop' : `${kind}:fixture`,
      JSON.stringify(receipt),
      '2026-11-24T00:00:00.000Z',
      '2026-11-24T00:00:00.000Z'
    );
}

async function localRecords(service: ChatService, chatId: string): Promise<ChatRecord[]> {
  const records: ChatRecord[] = [];
  let after = 0;
  for (;;) {
    const page = await service.records(chatId, after, 1);
    records.push(...page.records);
    if (!page.hasMore) break;
    after = page.nextSequence;
  }
  return records.filter((record) => record.kind === 'local_command');
}

async function readSseFrame(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  predicate: (record: ChatRecord) => boolean,
  timeoutMs = 3000
): Promise<{ id: number; data: ChatRecord }> {
  let buffer = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('SSE frame timed out')), timeoutMs);
  });
  try {
    for (;;) {
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        let id: number | undefined;
        let data: ChatRecord | undefined;
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) id = Number(line.slice(4));
          if (line.startsWith('data: ')) {
            try {
              const parsed = JSON.parse(line.slice(6)) as unknown;
              if (
                parsed !== null &&
                typeof parsed === 'object' &&
                Number.isInteger((parsed as { sequence?: unknown }).sequence)
              ) {
                data = parsed as ChatRecord;
              }
            } catch {
              // Wait for a complete frame.
            }
          }
        }
        if (id !== undefined && data !== undefined && predicate(data)) {
          return { id, data };
        }
      }
      const step = await Promise.race([reader.read(), timeout]);
      if (step.done) throw new Error('SSE ended before the expected frame');
      buffer += new TextDecoder().decode(step.value, { stream: true });
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

afterEach(async () => {
  for (const app of APPS.splice(0).reverse()) await app.close();
  for (const service of SERVICES.splice(0).reverse()) await service.close();
  for (const db of DATABASES.splice(0).reverse()) db.close();
  for (const directory of TEMP.splice(0).reverse()) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W11 E1 deterministic local commands', () => {
  it('accepts exact help/status, persists one record, and exposes no extra top-level result', async () => {
    const run = await fixture();
    run.catalogCalls.getRole = 0;
    run.catalogCalls.resolveExecution = 0;

    const helpId = randomUUID();
    const help = await runCommand(run.service, run.chatId, helpId, '  /help\t ');
    expect(help).toMatchObject({
      commandId: helpId,
      chatId: run.chatId,
      command: 'help',
      status: 'accepted'
    });
    expect(Object.keys(help).sort()).toEqual([
      'chatId',
      'command',
      'commandId',
      'record',
      'status'
    ]);
    expect(help.record.chatId).toBe(run.chatId);
    expect(help.record.kind).toBe('local_command');
    expect(help.record.executionId).toBeUndefined();
    expect(help.record.runtimeSequence).toBeUndefined();
    expect(Object.keys(help.record).sort()).toEqual([
      'chatId',
      'createdAt',
      'data',
      'kind',
      'sequence'
    ]);
    expect(help.record.data).toEqual({
      schema: 'workbench.chat-local-command.v1',
      commandId: helpId,
      command: 'help',
      result: {
        command: 'help',
        commands: [
          { name: '/help', usage: '/help' },
          { name: '/status', usage: '/status' },
          { name: '/cd', usage: '/cd <path>' }
        ]
      }
    });

    const statusId = randomUUID();
    const status = await runCommand(run.service, run.chatId, statusId, '/status');
    const result = status.record.data.result as Record<string, unknown>;
    expect(result).toEqual({
      command: 'status',
      directory: run.directory,
      queuePaused: false,
      pendingCount: 0,
      current: null,
      nativeSession: 'none',
      modelOverride: false,
      thinkingOverride: false
    });
    expect(Object.keys(result).sort()).toEqual([
      'command',
      'current',
      'directory',
      'modelOverride',
      'nativeSession',
      'pendingCount',
      'queuePaused',
      'thinkingOverride'
    ]);
    expect(Object.keys(status.record.data).sort()).toEqual([
      'command',
      'commandId',
      'result',
      'schema'
    ]);
    expect(run.runtimeCalls.start).toBe(0);
    expect(run.runtimeCalls.observe).toBe(0);
    expect(run.runtimeCalls.events).toBe(0);
    expect(run.runtimeCalls.interrupt).toBe(0);
    expect(run.runtimeCalls.replyApproval).toBe(0);
    expect(run.runtimeCalls.moveSessionForAttempt).toBe(0);
    expect(run.runtimeCalls.verifySessionMove).toBe(0);
    expect(run.catalogCalls.getRole).toBe(0);
    expect(run.catalogCalls.resolveExecution).toBe(0);
    expect(await localRecords(run.service, run.chatId)).toHaveLength(2);
    expect(inputCount(run.db, run.chatId)).toBe(0);
    expect(controlCount(run.db, run.chatId)).toBe(2);
  });

  it('reports a null directory and no current for an idle chat without a project', async () => {
    const run = await fixture();
    const idle = await run.service.create({ roleId: ROLE_ID, title: 'no project' });
    const receipt = await runCommand(run.service, idle.chatId, randomUUID(), '/status');
    expect(receipt.record.data.result).toEqual({
      command: 'status',
      directory: null,
      queuePaused: false,
      pendingCount: 0,
      current: null,
      nativeSession: 'none',
      modelOverride: false,
      thinkingOverride: false
    });
    expect(run.runtimeCalls.start).toBe(0);
    expect(run.runtimeCalls.observe).toBe(0);
  });

  it('rejects invalid and unknown command text without claiming rows or echoing input', async () => {
    const run = await fixture();
    const beforeRecords = recordCount(run.db, run.chatId);
    const beforeControls = controlCount(run.db, run.chatId);

    for (const text of ['/help now', '/status\tnow', '/help\n', 'x\0/status', '/status\r']) {
      const commandId = randomUUID();
      const error = await errorOf(runCommand(run.service, run.chatId, commandId, text));
      expect(error.code).toBe('invalid_request');
      expect(error.reasonCode).toBe('local_command_invalid');
      expect(error.message).not.toContain(text);
      expect(error.message).not.toContain(commandId);
      expect(controlRow(run.db, commandId)).toBeUndefined();
    }

    for (const text of ['/helpfoo', 'hello', '', '   ', '/HELP', '/cd', '/cdx', '/status now']) {
      const commandId = randomUUID();
      const error = await errorOf(runCommand(run.service, run.chatId, commandId, text));
      expect(error.code).toBe('invalid_request');
      expect(error.reasonCode).toBe(
        text === '/status now' ? 'local_command_invalid' : 'local_command_unknown'
      );
      if (text !== '') expect(error.message).not.toContain(text);
      expect(error.message).not.toContain(commandId);
      expect(controlRow(run.db, commandId)).toBeUndefined();
    }

    expect(recordCount(run.db, run.chatId)).toBe(beforeRecords);
    expect(controlCount(run.db, run.chatId)).toBe(beforeControls);
    expect(inputCount(run.db, run.chatId)).toBe(0);
  });

  it('returns exact replay, conflicts on different raw text/chat, and survives archive and reopen', async () => {
    const run = await fixture();
    const commandId = randomUUID();
    const first = await runCommand(run.service, run.chatId, commandId, '/help');
    const firstRecordCount = recordCount(run.db, run.chatId);
    const firstResult = JSON.stringify(first.record.data.result);
    const firstControl = controlRow(run.db, commandId);

    seedChat(run.db, run.chatId, {
      directory: run.directory,
      queuePaused: true,
      settings: { model: MODEL, thinking: THINKING },
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_changed_after_command' },
      currentInputId: null,
      currentExecutionId: null,
      currentExecutionState: null,
      revision: 9
    });

    const replayPublished: ChatRecord[] = [];
    const unsubscribeReplay = run.service.subscribeRecords(run.chatId, (record) => {
      if (record.kind === 'local_command') replayPublished.push(record);
    });
    const duplicate = await runCommand(run.service, run.chatId, commandId, '/help');
    unsubscribeReplay();
    expect(duplicate.status).toBe('duplicate');
    expect(duplicate.record.sequence).toBe(first.record.sequence);
    expect(JSON.stringify(duplicate.record.data.result)).toBe(firstResult);
    expect(recordCount(run.db, run.chatId)).toBe(firstRecordCount);
    expect(replayPublished).toHaveLength(0);

    const equivalentButDifferent = await errorOf(
      runCommand(run.service, run.chatId, commandId, ' /help ')
    );
    expect(equivalentButDifferent.code).toBe('operation_conflict');
    expect(equivalentButDifferent.reasonCode).toBe('operation_conflict');
    expect(controlRow(run.db, commandId)).toEqual(firstControl);
    expect(recordCount(run.db, run.chatId)).toBe(firstRecordCount);

    const secondChat = await run.service.create({ roleId: ROLE_ID, title: 'second local command chat' });
    const secondChatRecords = recordCount(run.db, secondChat.chatId);
    const otherChat = await errorOf(
      runCommand(run.service, secondChat.chatId, commandId, '/help')
    );
    expect(otherChat.code).toBe('operation_conflict');
    expect(recordCount(run.db, secondChat.chatId)).toBe(secondChatRecords);

    const summary = await run.service.read(run.chatId);
    await run.service.archive(run.chatId, { expectedRevision: summary.revision });
    const archivedRecords = recordCount(run.db, run.chatId);
    const archivedReplay = await runCommand(run.service, run.chatId, commandId, '/help');
    expect(archivedReplay.status).toBe('duplicate');
    expect(archivedReplay.record.sequence).toBe(first.record.sequence);
    expect(recordCount(run.db, run.chatId)).toBe(archivedRecords);

    const freshArchivedCommand = randomUUID();
    const archivedError = await errorOf(
      runCommand(run.service, run.chatId, freshArchivedCommand, '/help')
    );
    expect(archivedError.code).toBe('chat_archived');
    expect(controlRow(run.db, freshArchivedCommand)).toBeUndefined();
    expect(recordCount(run.db, run.chatId)).toBe(archivedRecords);
  });

  it('does not recompute /status on exact replay after visible state changes', async () => {
    const run = await fixture();
    const originalId = randomUUID();
    const original = await runCommand(run.service, run.chatId, originalId, '/status');
    const originalResult = original.record.data.result;

    seedChat(run.db, run.chatId, {
      directory: run.directory,
      queuePaused: true,
      settings: { model: MODEL, thinking: THINKING },
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_status_changed' },
      currentInputId: null,
      currentExecutionId: null,
      currentExecutionState: null,
      revision: 9
    });
    const changed = await runCommand(run.service, run.chatId, randomUUID(), '/status');
    expect(changed.record.data.result).not.toEqual(originalResult);
    expect((changed.record.data.result as Record<string, unknown>).queuePaused).toBe(true);

    const replay = await runCommand(run.service, run.chatId, originalId, '/status');
    expect(replay.status).toBe('duplicate');
    expect(replay.record).toEqual(original.record);
    expect(replay.record.data.result).toEqual(originalResult);
    expect(await localRecords(run.service, run.chatId)).toHaveLength(2);
  });

  it('publishes only after both rows are visible and serves the same record via records', async () => {
    const run = await fixture();
    const commandId = randomUUID();
    const beforeRecords = recordCount(run.db, run.chatId);
    const beforeControls = controlCount(run.db, run.chatId);
    const published: ChatRecord[] = [];
    let duringNotification:
      | { records: number; controls: number; sequence: number; inTransaction: boolean }
      | undefined;
    const unsubscribe = run.service.subscribeRecords(run.chatId, (record) => {
      if (record.kind !== 'local_command') return;
      published.push(record);
      duringNotification = {
        records: recordCount(run.db, run.chatId),
        controls: controlCount(run.db, run.chatId),
        sequence: record.sequence,
        inTransaction: run.db.db.inTransaction
      };
    });
    try {
      const [left, right] = await Promise.all([
        runCommand(run.service, run.chatId, commandId, '/status'),
        runCommand(run.service, run.chatId, commandId, '/status')
      ]);
      expect([left.status, right.status].sort()).toEqual(['accepted', 'duplicate']);
      expect(left.record.sequence).toBe(right.record.sequence);
      expect(duringNotification).toEqual({
        records: beforeRecords + 1,
        controls: beforeControls + 1,
        sequence: left.record.sequence,
        inTransaction: false
      });
      expect(published).toHaveLength(1);
      expect(published[0]!.sequence).toBe(left.record.sequence);

      const page = await run.service.records(run.chatId, 0, 500);
      const served = page.records.find((record) => record.kind === 'local_command');
      expect(served).toEqual(left.record);
      expect(page.nextSequence).toBeGreaterThanOrEqual(left.record.sequence);

      const afterReplay = recordCount(run.db, run.chatId);
      const replay = await runCommand(run.service, run.chatId, commandId, '/status');
      expect(replay.status).toBe('duplicate');
      expect(replay.record).toEqual(left.record);
      expect(published).toHaveLength(1);
      expect(recordCount(run.db, run.chatId)).toBe(afterReplay);
    } finally {
      unsubscribe();
    }
  });

  it('rolls back the record and publishes nothing when the second write fails', async () => {
    const run = await fixture();
    run.db.db.exec(`
      CREATE TRIGGER fail_local_control
      BEFORE INSERT ON chat_controls
      WHEN NEW.kind = 'local_command'
      BEGIN
        SELECT RAISE(ABORT, 'local_control_failure')
        WHERE EXISTS (
          SELECT 1 FROM chat_records
          WHERE chat_id = NEW.chat_id AND kind = 'local_command'
        );
      END;
    `);
    const published: ChatRecord[] = [];
    expect(typeof (run.service as LocalCommandService).runLocalCommand).toBe('function');
    const unsubscribe = run.service.subscribeRecords(run.chatId, (record) => {
      if (record.kind === 'local_command') published.push(record);
    });
    try {
      await expect(
        runCommand(run.service, run.chatId, randomUUID(), '/status')
      ).rejects.toThrow();
      expect(await localRecords(run.service, run.chatId)).toHaveLength(0);
      expect(count(
        run.db,
        "SELECT COUNT(*) AS value FROM chat_controls WHERE chat_id = ? AND kind = 'local_command'",
        run.chatId
      )).toBe(0);
      expect(published).toHaveLength(0);
    } finally {
      unsubscribe();
      run.db.db.exec('DROP TRIGGER fail_local_control');
    }
  });

  it('keeps the observed status snapshot in one transaction and does not touch runtime, inputs, or chat state', async () => {
    const run = await fixture();
    const currentInputId = randomUUID();
    const pendingMessageId = randomUUID();
    const pendingDirectoryId = randomUUID();
    const executionId = randomUUID();
    seedChat(run.db, run.chatId, {
      directory: run.directory,
      queuePaused: true,
      settings: { model: MODEL, thinking: THINKING },
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_status_recorded' },
      currentInputId,
      currentExecutionId: executionId,
      currentExecutionState: 'running',
      revision: 7
    });
    seedInput(run.db, {
      inputId: currentInputId,
      chatId: run.chatId,
      kind: 'message',
      text: 'currently running',
      status: 'running',
      queueOrder: 1,
      executionId
    });
    seedInput(run.db, {
      inputId: pendingMessageId,
      chatId: run.chatId,
      kind: 'message',
      text: 'pending message',
      status: 'pending',
      queueOrder: 2
    });
    seedInput(run.db, {
      inputId: pendingDirectoryId,
      chatId: run.chatId,
      kind: 'directory_command',
      text: '/cd ../next',
      status: 'pending',
      queueOrder: 3
    });
    rmSync(run.directory, { recursive: true, force: true });

    const beforeChat = chatRow(run.db, run.chatId);
    const beforeInputs = allInputs(run.db, run.chatId);
    const beforeRecordCount = recordCount(run.db, run.chatId);
    const beforeControlCount = controlCount(run.db, run.chatId);
    run.runtimeCalls.start = 0;
    run.runtimeCalls.observe = 0;
    run.runtimeCalls.events = 0;
    run.runtimeCalls.interrupt = 0;
    run.runtimeCalls.replyApproval = 0;
    run.runtimeCalls.reconcile = 0;
    run.runtimeCalls.moveSessionForAttempt = 0;
    run.runtimeCalls.verifySessionMove = 0;
    run.catalogCalls.getRole = 0;
    run.catalogCalls.resolveExecution = 0;

    const commandId = randomUUID();
    const receipt = await runCommand(run.service, run.chatId, commandId, '/status');
    const result = receipt.record.data.result as Record<string, unknown>;
    expect(result).toEqual({
      command: 'status',
      directory: run.directory,
      queuePaused: true,
      pendingCount: 2,
      current: {
        kind: 'message',
        status: 'running',
        executionState: 'running'
      },
      nativeSession: 'recorded',
      modelOverride: true,
      thinkingOverride: true
    });
    expect(Object.keys(result).sort()).toEqual([
      'command',
      'current',
      'directory',
      'modelOverride',
      'nativeSession',
      'pendingCount',
      'queuePaused',
      'thinkingOverride'
    ]);
    expect(Object.keys(result.current as Record<string, unknown>).sort()).toEqual([
      'executionState',
      'kind',
      'status'
    ]);
    expect(JSON.stringify(result)).not.toContain(currentInputId);
    expect(JSON.stringify(result)).not.toContain(pendingMessageId);
    expect(JSON.stringify(result)).not.toContain(executionId);
    expect(JSON.stringify(result)).not.toContain('ses_status_recorded');

    expect(chatRow(run.db, run.chatId)).toEqual(beforeChat);
    expect(allInputs(run.db, run.chatId)).toEqual(beforeInputs);
    expect(recordCount(run.db, run.chatId)).toBe(beforeRecordCount + 1);
    expect(controlCount(run.db, run.chatId)).toBe(beforeControlCount + 1);
    expect(inputCount(run.db, run.chatId)).toBe(3);
    expect(run.runtimeCalls.start).toBe(0);
    expect(run.runtimeCalls.observe).toBe(0);
    expect(run.runtimeCalls.events).toBe(0);
    expect(run.runtimeCalls.interrupt).toBe(0);
    expect(run.runtimeCalls.replyApproval).toBe(0);
    expect(run.runtimeCalls.reconcile).toBe(0);
    expect(run.runtimeCalls.moveSessionForAttempt).toBe(0);
    expect(run.runtimeCalls.verifySessionMove).toBe(0);
    expect(run.catalogCalls.getRole).toBe(0);
    expect(run.catalogCalls.resolveExecution).toBe(0);
  });

  it('allows unknown current /cd state and omits execution state unless it is associated', async () => {
    const run = await fixture();
    const currentInputId = randomUUID();
    seedChat(run.db, run.chatId, {
      directory: run.directory,
      queuePaused: true,
      currentInputId,
      currentExecutionId: randomUUID(),
      currentExecutionState: 'running',
      revision: 4
    });
    seedInput(run.db, {
      inputId: currentInputId,
      chatId: run.chatId,
      kind: 'directory_command',
      text: '/cd ../next',
      status: 'unknown',
      queueOrder: 1
    });
    const before = chatRow(run.db, run.chatId);
    const receipt = await runCommand(run.service, run.chatId, randomUUID(), '/status');
    const result = receipt.record.data.result as Record<string, unknown>;
    expect(result.current).toEqual({
      kind: 'directory_command',
      status: 'unknown'
    });
    expect(chatRow(run.db, run.chatId)).toEqual(before);
    expect(run.runtimeCalls.moveSessionForAttempt).toBe(0);
    expect(run.runtimeCalls.start).toBe(0);
  });

  it('rejects closed, missing, and fresh archived chats without writes', async () => {
    const missing = await fixture();
    const occupiedId = randomUUID();
    await runCommand(missing.service, missing.chatId, occupiedId, '/help');
    const missingError = await errorOf(
      runCommand(missing.service, randomUUID(), occupiedId, '/help')
    );
    expect(missingError.code).toBe('chat_not_found');
    expect(controlRow(missing.db, occupiedId)).toBeDefined();

    const closed = await fixture();
    const closedRecords = recordCount(closed.db, closed.chatId);
    const closedControls = controlCount(closed.db, closed.chatId);
    await closed.service.close();
    const closedError = await errorOf(
      runCommand(closed.service, closed.chatId, randomUUID(), '/help')
    );
    expect(closedError.code).toBe('chat_closed');
    expect(recordCount(closed.db, closed.chatId)).toBe(closedRecords);
    expect(controlCount(closed.db, closed.chatId)).toBe(closedControls);
  });

  it('rejects a commandId bound to another control kind and does not let stop/approval reuse a command id', async () => {
    const run = await fixture();
    const commandId = randomUUID();
    await runCommand(run.service, run.chatId, commandId, '/help');
    const controlBefore = controlRow(run.db, commandId);
    const recordsBefore = recordCount(run.db, run.chatId);
    run.runtimeCalls.interrupt = 0;
    run.runtimeCalls.replyApproval = 0;

    const stopError = await errorOf(
      run.service.stop(run.chatId, { operationId: commandId })
    );
    expect(stopError.code).toBe('operation_conflict');
    expect(run.runtimeCalls.interrupt).toBe(0);
    expect(controlRow(run.db, commandId)).toEqual(controlBefore);
    expect(recordCount(run.db, run.chatId)).toBe(recordsBefore);

    const approvalError = await errorOf(
      run.service.replyApproval(run.chatId, randomUUID(), {
        operationId: commandId,
        executionId: randomUUID(),
        expectedCurrentInputId: randomUUID(),
        decision: 'once'
      })
    );
    expect(approvalError.reasonCode).toBe('approval_reply_conflict');
    expect(run.runtimeCalls.replyApproval).toBe(0);
    expect(controlRow(run.db, commandId)).toEqual(controlBefore);
    expect(recordCount(run.db, run.chatId)).toBe(recordsBefore);

    const priorityError = await errorOf(
      run.service.interruptAndSend(run.chatId, randomUUID(), {
        operationId: commandId,
        expectedCurrentInputId: randomUUID()
      })
    );
    expect(priorityError.code).toBe('operation_conflict');
    expect(run.runtimeCalls.interrupt).toBe(0);
    expect(controlRow(run.db, commandId)).toEqual(controlBefore);
    expect(recordCount(run.db, run.chatId)).toBe(recordsBefore);

    const stopId = randomUUID();
    seedControl(run.db, stopId, run.chatId, 'stop');
    const stopCollision = await errorOf(
      runCommand(run.service, run.chatId, stopId, '/help')
    );
    expect(stopCollision.code).toBe('operation_conflict');
    expect(recordCount(run.db, run.chatId)).toBe(recordsBefore);
    expect(controlRow(run.db, stopId)).toBeDefined();

    const approvalId = randomUUID();
    seedControl(run.db, approvalId, run.chatId, 'approval');
    const approvalCollision = await errorOf(
      runCommand(run.service, run.chatId, approvalId, '/help')
    );
    expect(approvalCollision.code).toBe('operation_conflict');
    expect(recordCount(run.db, run.chatId)).toBe(recordsBefore);
    expect(controlRow(run.db, approvalId)).toBeDefined();
  });

  it('reads persisted records by sequence and replays after close/reopen', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    const databaseDirectory = path.join(root, 'db');
    mkdirSync(workspace, { recursive: true });
    const calls: RuntimeCalls = {
      start: 0,
      getOperation: 0,
      observe: 0,
      events: 0,
      interrupt: 0,
      replyApproval: 0,
      reconcile: 0,
      moveSessionForAttempt: 0,
      verifySessionMove: 0
    };
    const catalogCalls: CatalogCalls = { getRole: 0, resolveExecution: 0 };
    const catalog = makeCatalog(catalogCalls);
    const runtime = makeRuntime(calls);
    const db = openChatDb(databaseDirectory);
    const service = makeService(db, catalog, runtime, workspace, root);
    const chat = await service.create({ roleId: ROLE_ID });
    const commandId = randomUUID();
    const first = await runCommand(service, chat.chatId, commandId, '/status');
    const firstSequence = first.record.sequence;
    await service.close();
    db.close();
    DATABASES.splice(DATABASES.indexOf(db), 1);

    const reopened = openChatDb(databaseDirectory);
    const reopenedService = makeService(reopened, catalog, runtime, workspace, root);
    const replay = await runCommand(reopenedService, chat.chatId, commandId, '/status');
    expect(replay.status).toBe('duplicate');
    expect(replay.record.sequence).toBe(firstSequence);
    await expect(localRecords(reopenedService, chat.chatId)).resolves.toHaveLength(1);
    expect(calls.start).toBe(0);
    expect(calls.observe).toBe(0);
  });
});

describe('W11 E1 local command HTTP route', () => {
  it('maps the thin route, shares the error boundary, and keeps the response shape exact', async () => {
    const dataDir = temporaryDirectory();
    const calls: RuntimeCalls = {
      start: 0,
      getOperation: 0,
      observe: 0,
      events: 0,
      interrupt: 0,
      replyApproval: 0,
      reconcile: 0,
      moveSessionForAttempt: 0,
      verifySessionMove: 0
    };
    const catalogCalls: CatalogCalls = { getRole: 0, resolveExecution: 0 };
    const gateway = makeRuntime(calls) as unknown as RuntimeExecutionGateway;
    const app = await createWorkbenchApp({
      dataDir,
      catalogService: makeCatalog(catalogCalls),
      runtimeExecutionGateway: gateway,
      chatPollIntervalMs: 60_000
    });
    APPS.push(app);
    const service = app.modules.chat.service;
    const chat = await service.create({ roleId: ROLE_ID });
    const local = (text: string, commandId = randomUUID()) => ({
      commandId,
      text
    });
    const inject = (url: string, payload: unknown, contentType = 'application/json') =>
      app.app.inject({
        method: 'POST',
        url,
        headers: {
          host: '127.0.0.1',
          ...(contentType === '' ? {} : { 'content-type': contentType })
        },
        payload: JSON.stringify(payload)
      });

    const valid = await inject(`/api/chats/${chat.chatId}/local-commands`, local('/help'));
    expect(valid.statusCode).toBe(200);
    const validBody = valid.json() as { data: LocalCommandReceipt };
    expect(validBody.data.command).toBe('help');
    expect(validBody.data.status).toBe('accepted');
    expect(validBody.data.record.kind).toBe('local_command');
    expect(inputCount(app.database, chat.chatId)).toBe(0);
    expect(recordCount(app.database, chat.chatId)).toBe(2);

    const recordsResponse = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/records?after=0&limit=500`,
      headers: { host: '127.0.0.1' }
    });
    expect(recordsResponse.statusCode).toBe(200);
    const served = (recordsResponse.json() as {
      data: { records: ChatRecord[]; nextSequence: number };
    }).data;
    expect(served.records.find((record) => record.sequence === validBody.data.record.sequence)).toEqual(
      validBody.data.record
    );
    expect(served.nextSequence).toBeGreaterThanOrEqual(validBody.data.record.sequence);

    const address = await app.app.listen({ port: 0, host: '127.0.0.1' });
    const sseController = new AbortController();
    const sseResponse = await fetch(
      `${address}/api/chats/${chat.chatId}/events?after=${validBody.data.record.sequence - 1}`,
      { signal: sseController.signal }
    );
    expect(sseResponse.status).toBe(200);
    const sseReader = sseResponse.body!.getReader();
    try {
      const frame = await readSseFrame(
        sseReader,
        (record) => record.kind === 'local_command'
      );
      expect(frame.id).toBe(validBody.data.record.sequence);
      expect(frame.data).toEqual(validBody.data.record);
      expect(served.nextSequence).toBe(frame.id);
    } finally {
      sseController.abort();
      await sseReader.cancel().catch(() => undefined);
    }

    const duplicate = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local('/help', validBody.data.commandId)
    );
    expect(duplicate.statusCode).toBe(200);
    expect((duplicate.json() as { data: LocalCommandReceipt }).data.status).toBe('duplicate');

    const conflict = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local(' /help ', validBody.data.commandId)
    );
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { error: string }).error).toBe('operation_conflict');

    const unknown = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local('/deploy')
    );
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as { error: string }).error).toBe('local_command_unknown');

    const invalid = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local('/help extra')
    );
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { error: string }).error).toBe('local_command_invalid');

    const extraField = await inject(`/api/chats/${chat.chatId}/local-commands`, {
      ...local('/help'),
      refs: []
    });
    expect(extraField.statusCode).toBe(400);
    expect(inputCount(app.database, chat.chatId)).toBe(0);

    const unsafeKey = '../private/secret-01a20ce7';
    const unsafeField = await inject(`/api/chats/${chat.chatId}/local-commands`, {
      ...local('/help'),
      [unsafeKey]: 'do-not-echo'
    });
    expect(unsafeField.statusCode).toBe(400);
    const unsafeText = JSON.stringify(unsafeField.json());
    expect(unsafeText).not.toContain(unsafeKey);
    expect(unsafeText).not.toContain('do-not-echo');
    expect(unsafeText).not.toContain('secret-01a20ce7');
    expect(recordCount(app.database, chat.chatId)).toBe(2);

    const badUuid = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      { commandId: 'not-a-uuid', text: '/help' }
    );
    expect(badUuid.statusCode).toBe(400);

    const badText = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      { commandId: randomUUID(), text: 1 }
    );
    expect(badText.statusCode).toBe(400);

    const badBody = await app.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.chatId}/local-commands`,
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json'
      },
      payload: '[]'
    });
    expect(badBody.statusCode).toBe(400);

    const missing = await inject(
      `/api/chats/${randomUUID()}/local-commands`,
      local('/help')
    );
    expect(missing.statusCode).toBe(404);

    const noJson = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local('/help'),
      'text/plain'
    );
    expect(noJson.statusCode).toBe(415);

    const revision = (await service.read(chat.chatId)).revision;
    await service.archive(chat.chatId, { expectedRevision: revision });
    const archived = await inject(
      `/api/chats/${chat.chatId}/local-commands`,
      local('/help')
    );
    expect(archived.statusCode).toBe(409);
    expect((archived.json() as { error: string }).error).toBe('chat_archived');
    expect(calls.start).toBe(0);
    expect(calls.observe).toBe(0);
  });
});
