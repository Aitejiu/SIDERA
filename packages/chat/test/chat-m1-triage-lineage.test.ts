import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setup(options: { attachments?: boolean } = {}): {
  db: Database.Database;
  service: ChatModule['service'];
  attachmentsDirectory?: string;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-m1-'));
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
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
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
  const runtime = {} as ChatRuntimePort;
  const attachmentsDirectory = options.attachments ? path.join(root, 'attachments') : undefined;
  const module = createChatModule({
    database: db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: root,
    ...(attachmentsDirectory === undefined ? {} : { attachmentsDirectory })
  });
  modules.push(module);
  return { db, service: module.service, ...(attachmentsDirectory ? { attachmentsDirectory } : {}) };
}

function insertPendingInput(db: Database.Database, chatId: string): void {
  db.prepare(
    `INSERT INTO chat_inputs
     (input_id, chat_id, kind, text, status, queue_order, revision, request_hash, created_at, updated_at)
     VALUES (?, ?, 'message', 'queued', 'pending', 1, 1, 'hash', ?, ?)`
  ).run('99999999-9999-4999-8999-999999999999', chatId, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
}

describe('CHAT-M1 triage and lineage contracts', () => {
  it('applies migration 0010 with parent and pinned columns plus the parent index', () => {
    const { db } = setup();
    const columns = db.prepare('PRAGMA table_info(chat_chats)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['parent_chat_id', 'pinned_at'])
    );
    const indexes = db.prepare('PRAGMA index_list(chat_chats)').all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name)).toContain('idx_chat_chats_parent');
  });

  it('creates a child chat with parentChatId and rejects an unknown parent as 404', async () => {
    const { service } = setup();
    const parent = await service.create({ roleId: ROLE_ID, title: 'Parent' });
    const child = await service.create({
      roleId: ROLE_ID,
      title: 'Child',
      parentChatId: parent.chatId
    });
    expect(child.parentChatId).toBe(parent.chatId);
    const created = await service.records(parent.chatId);
    expect(created.records[0]?.kind).toBe('chat.created');

    await expect(
      service.create({
        roleId: ROLE_ID,
        title: 'Orphan',
        parentChatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      })
    ).rejects.toMatchObject({
      code: 'chat_not_found',
      reasonCode: 'parent_chat_not_found'
    });
  });

  it('renames with CAS when asked and without revision while a running turn advances the chat', async () => {
    const { db, service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Rename me' });

    await expect(
      service.rename(chat.chatId, { expectedRevision: chat.revision + 5, title: 'No' })
    ).rejects.toMatchObject({ code: 'revision_conflict' });

    db.prepare('UPDATE chat_chats SET revision = revision + 7 WHERE chat_id = ?').run(chat.chatId);
    const renamed = await service.rename(chat.chatId, { title: 'Renamed mid-run' });
    expect(renamed.title).toBe('Renamed mid-run');
    expect(renamed.revision).toBeGreaterThan(chat.revision);

    await service.archive(chat.chatId, { expectedRevision: renamed.revision });
    await expect(
      service.rename(chat.chatId, { title: 'Archived' })
    ).rejects.toMatchObject({ code: 'chat_archived' });
  });

  it('pins idempotently, unpins and refuses archived chats', async () => {
    const { service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Pin me' });
    const pinned = await service.setPinned(chat.chatId, { pinned: true });
    expect(pinned.pinnedAt).toBeDefined();
    const again = await service.setPinned(chat.chatId, { pinned: true });
    expect(again.pinnedAt).toBe(pinned.pinnedAt);
    expect(again.revision).toBe(pinned.revision);

    const unpinned = await service.setPinned(chat.chatId, { pinned: false });
    expect(unpinned.pinnedAt).toBeUndefined();
    expect(unpinned.revision).toBe(pinned.revision + 1);

    await service.archive(chat.chatId, { expectedRevision: unpinned.revision });
    await expect(
      service.setPinned(chat.chatId, { pinned: true })
    ).rejects.toMatchObject({ code: 'chat_archived' });
  });

  it('unarchives an idle chat with the queue restored and is idempotent when already active', async () => {
    const { service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Idle' });
    const archived = await service.archive(chat.chatId, { expectedRevision: chat.revision });
    expect(archived.queuePaused).toBe(true);

    const restored = await service.unarchive(chat.chatId, {
      expectedRevision: archived.revision
    });
    expect(restored.status).toBe('active');
    expect(restored.queuePaused).toBe(false);

    const idempotent = await service.unarchive(chat.chatId, { expectedRevision: restored.revision });
    expect(idempotent.revision).toBe(restored.revision);
    expect(idempotent.queuePaused).toBe(false);
  });

  it('keeps the safety pause when unarchiving with pending input or an unbound context boundary', async () => {
    const pending = setup();
    const pendingChat = await pending.service.create({ roleId: ROLE_ID, title: 'Pending' });
    insertPendingInput(pending.db, pendingChat.chatId);
    const archivedPending = await pending.service.archive(pendingChat.chatId, {
      expectedRevision: pendingChat.revision
    });
    const restoredPending = await pending.service.unarchive(pendingChat.chatId, {
      expectedRevision: archivedPending.revision
    });
    expect(restoredPending.queuePaused).toBe(true);

    const boundary = setup();
    const boundaryChat = await boundary.service.create({ roleId: ROLE_ID, title: 'Boundary' });
    boundary.db
      .prepare(
        `INSERT INTO chat_controls
         (operation_id, chat_id, kind, request_hash, status, created_at, updated_at)
         VALUES (?, ?, 'context_restart', 'hash', 'accepted', ?, ?)`
      )
      .run(
        '88888888-8888-4888-8888-888888888888',
        boundaryChat.chatId,
        '2026-12-08T00:00:00.000Z',
        '2026-12-08T00:00:00.000Z'
      );
    const archivedBoundary = await boundary.service.archive(boundaryChat.chatId, {
      expectedRevision: boundaryChat.revision
    });
    const restoredBoundary = await boundary.service.unarchive(boundaryChat.chatId, {
      expectedRevision: archivedBoundary.revision
    });
    expect(restoredBoundary.queuePaused).toBe(true);
  });

  it('requires archiving before permanent deletion and rejects busy rows', async () => {
    const { db, service } = setup();
    const chat = await service.create({ roleId: ROLE_ID, title: 'Delete me' });
    await expect(
      service.deleteArchived(chat.chatId, {})
    ).rejects.toMatchObject({ code: 'chat_not_archived' });

    const archived = await service.archive(chat.chatId, { expectedRevision: chat.revision });
    db.prepare('UPDATE chat_chats SET current_input_id = ? WHERE chat_id = ?').run(
      '77777777-7777-4777-8777-777777777777',
      chat.chatId
    );
    await expect(
      service.deleteArchived(chat.chatId, { expectedRevision: archived.revision })
    ).rejects.toMatchObject({ code: 'chat_busy' });
  });

  it('cascades archived chat rows, detaches children and removes the attachment directory', async () => {
    const { db, service, attachmentsDirectory } = setup({ attachments: true });
    const parent = await service.create({ roleId: ROLE_ID, title: 'Parent' });
    const child = await service.create({
      roleId: ROLE_ID,
      title: 'Child',
      parentChatId: parent.chatId
    });
    const attachment = await service.stageAttachment(parent.chatId, {
      clientUploadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      filename: 'notes.txt',
      contentType: 'text/plain',
      body: (async function* () {
        yield new TextEncoder().encode('hello');
      })()
    });
    insertPendingInput(db, parent.chatId);
    const archived = await service.archive(parent.chatId, { expectedRevision: parent.revision });
    expect(attachment.attachmentId).toBeDefined();

    const receipt = await service.deleteArchived(parent.chatId, {
      expectedRevision: archived.revision
    });
    expect(receipt).toEqual({ deleted: true, chatId: parent.chatId });

    const childAfter = await service.read(child.chatId);
    expect(childAfter.parentChatId).toBeUndefined();
    await expect(service.read(parent.chatId)).rejects.toMatchObject({ code: 'chat_not_found' });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM chat_inputs WHERE chat_id = ?').get(parent.chatId)
    ).toEqual({ count: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM chat_records WHERE chat_id = ?').get(parent.chatId)
    ).toEqual({ count: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM chat_attachments WHERE chat_id = ?').get(parent.chatId)
    ).toEqual({ count: 0 });
    if (attachmentsDirectory !== undefined) {
      expect(existsSync(path.join(attachmentsDirectory, parent.chatId))).toBe(false);
    }
  });

  it('maps unknown parent errors to the public ChatModuleError shape', async () => {
    const { service } = setup();
    const error = await service
      .create({
        roleId: ROLE_ID,
        parentChatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatModuleError);
    expect((error as ChatModuleError).code).toBe('chat_not_found');
    expect((error as ChatModuleError).reasonCode).toBe('parent_chat_not_found');
  });
});
