import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@sidera/catalog';
import type { RuntimeExecutionGateway } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const temporaryDirectories: string[] = [];
const openApps: SideraApp[] = [];

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close().catch(() => undefined);
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

const catalog = {
  async getRole(reference: { roleId: string }) {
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
    throw new Error('resolveExecution is not used in this test');
  }
} as unknown as CatalogService;

const gateway = {} as unknown as RuntimeExecutionGateway;

async function app(): Promise<SideraApp> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-m1-api-'));
  temporaryDirectories.push(dataDir);
  const workbench = await createSideraApp({
    dataDir,
    catalogService: catalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 60_000
  });
  openApps.push(workbench);
  return workbench;
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown
) {
  const headers: Record<string, string> = { host: '127.0.0.1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

async function createChat(workbench: SideraApp, body: Record<string, unknown>) {
  const response = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    ...body
  });
  expect(response.statusCode).toBe(201);
  return response.json().data as {
    chatId: string;
    revision: number;
    title: string;
    parentChatId?: string;
    pinnedAt?: string;
    queuePaused: boolean;
    status: string;
  };
}

describe('CHAT-M1 chat triage and lineage HTTP contracts', () => {
  it('creates parent-linked chats and rejects an unknown parent with 404', async () => {
    const workbench = await app();
    const parent = await createChat(workbench, { title: 'Parent' });
    const child = await createChat(workbench, {
      title: 'Child',
      parentChatId: parent.chatId
    });
    expect(child.parentChatId).toBe(parent.chatId);

    const missing = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      parentChatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'parent_chat_not_found' });
  });

  it('renames without expectedRevision, keeps CAS when supplied and pins idempotently', async () => {
    const workbench = await app();
    const chat = await createChat(workbench, { title: 'First' });

    const renamed = await inject(workbench, 'PATCH', `/api/chats/${chat.chatId}`, {
      title: 'Second'
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.title).toBe('Second');

    const conflict = await inject(workbench, 'PATCH', `/api/chats/${chat.chatId}`, {
      expectedRevision: chat.revision,
      title: 'Stale'
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: 'revision_conflict' });

    const pinned = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/pin`, {
      pinned: true
    });
    expect(pinned.statusCode).toBe(200);
    const pinnedAt = pinned.json().data.pinnedAt as string;
    expect(typeof pinnedAt).toBe('string');
    const revision = pinned.json().data.revision as number;

    const again = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/pin`, {
      pinned: true
    });
    expect(again.json().data.pinnedAt).toBe(pinnedAt);
    expect(again.json().data.revision).toBe(revision);

    const unpinned = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/pin`, {
      pinned: false
    });
    expect(unpinned.json().data.pinnedAt).toBeUndefined();
  });

  it('rejects pinning archived chats, unarchives to active and deletes only after archiving', async () => {
    const workbench = await app();
    const chat = await createChat(workbench, { title: 'Triage' });
    const archived = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/archive`, {
      expectedRevision: chat.revision
    });
    expect(archived.statusCode).toBe(200);
    const archivedRevision = archived.json().data.revision as number;

    const pin = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/pin`, {
      pinned: true
    });
    expect(pin.statusCode).toBe(409);
    expect(pin.json()).toMatchObject({ error: 'chat_archived' });

    const unarchive = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/unarchive`, {
      expectedRevision: archivedRevision
    });
    expect(unarchive.statusCode).toBe(200);
    expect(unarchive.json().data).toMatchObject({ status: 'active', queuePaused: false });
    const activeRevision = unarchive.json().data.revision as number;

    const earlyDelete = await inject(workbench, 'DELETE', `/api/chats/${chat.chatId}`);
    expect(earlyDelete.statusCode).toBe(409);
    expect(earlyDelete.json()).toMatchObject({ error: 'chat_not_archived' });

    const rearchived = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/archive`, {
      expectedRevision: activeRevision
    });
    const deleted = await inject(workbench, 'DELETE', `/api/chats/${chat.chatId}`, {
      expectedRevision: rearchived.json().data.revision
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().data).toEqual({ deleted: true, chatId: chat.chatId });

    const gone = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(gone.statusCode).toBe(404);
  });

  it('detaches children when a parent is permanently deleted', async () => {
    const workbench = await app();
    const parent = await createChat(workbench, { title: 'Parent' });
    const child = await createChat(workbench, {
      title: 'Child',
      parentChatId: parent.chatId
    });
    const archived = await inject(workbench, 'POST', `/api/chats/${parent.chatId}/archive`, {
      expectedRevision: parent.revision
    });
    await inject(workbench, 'DELETE', `/api/chats/${parent.chatId}`, {
      expectedRevision: archived.json().data.revision
    });
    const childRead = await inject(workbench, 'GET', `/api/chats/${child.chatId}`);
    expect(childRead.statusCode).toBe(200);
    expect(childRead.json().data.parentChatId).toBeUndefined();
  });
});
