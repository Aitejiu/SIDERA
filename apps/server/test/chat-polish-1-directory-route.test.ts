import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@sidera/catalog';
import type { RuntimeExecutionGateway } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const roots: string[] = [];
const apps: SideraApp[] = [];

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close().catch(() => undefined);
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Directory Assistant',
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
  async resolveExecution() {
    throw new Error('resolveExecution is not used in this test');
  }
} as unknown as CatalogService;

async function app(): Promise<{ workbench: SideraApp; root: string }> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-polish-route-')));
  roots.push(root);
  const workbench = await createSideraApp({
    dataDir: path.join(root, 'data'),
    catalogService: catalog,
    runtimeExecutionGateway: {} as RuntimeExecutionGateway,
    chatPollIntervalMs: 60_000,
    projectRoots: [root]
  });
  apps.push(workbench);
  return { workbench, root };
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST',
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

async function createChat(workbench: SideraApp, directory: string) {
  const response = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    directory
  });
  expect(response.statusCode).toBe(201);
  return response.json().data as { chatId: string; revision: number };
}

describe('CHAT-POLISH-1 directory route', () => {
  it('maps a direct directory change and keeps the operation idempotent', async () => {
    const { workbench, root } = await app();
    const from = realpathSync(mkdtempSync(path.join(root, 'from-')));
    const to = realpathSync(mkdtempSync(path.join(root, 'to-')));
    const chat = await createChat(workbench, from);
    const operationId = randomUUID();
    const body = { operationId, directory: to };

    const first = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/directory`, body);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({
      operationId,
      chatId: chat.chatId,
      status: 'accepted',
      changed: true,
      handoffArmed: false,
      chat: { directory: to }
    });
    const second = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/directory`, body);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.status).toBe('duplicate');
    expect(second.json().data.chat.revision).toBe(first.json().data.chat.revision);
  });

  it('maps invalid, unauthorized, archived and unknown-field errors', async () => {
    const { workbench, root } = await app();
    const from = realpathSync(mkdtempSync(path.join(root, 'from-')));
    const chat = await createChat(workbench, from);
    const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-polish-outside-')));
    roots.push(outside);

    const invalid = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/directory`, {
      operationId: randomUUID(),
      directory: '/does/not/exist'
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: 'invalid_directory' });
    const relative = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/directory`, {
      operationId: randomUUID(),
      directory: '.'
    });
    expect(relative.statusCode).toBe(400);
    expect(relative.json()).toMatchObject({ error: 'invalid_directory' });

    const unauthorized = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/directory`,
      { operationId: randomUUID(), directory: outside }
    );
    expect(unauthorized.statusCode).toBe(403);
    expect(unauthorized.json()).toMatchObject({ error: 'project_not_authorized' });

    const unknown = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/directory`, {
      operationId: randomUUID(),
      directory: from,
      extra: true
    });
    expect(unknown.statusCode).toBe(400);

    const archived = await createChat(workbench, from);
    const archivedResponse = await inject(
      workbench,
      'POST',
      `/api/chats/${archived.chatId}/archive`,
      { expectedRevision: archived.revision }
    );
    expect(archivedResponse.statusCode).toBe(200);
    const archivedDirectory = await inject(
      workbench,
      'POST',
      `/api/chats/${archived.chatId}/directory`,
      { operationId: randomUUID(), directory: from }
    );
    expect(archivedDirectory.statusCode).toBe(409);
    expect(archivedDirectory.json()).toMatchObject({ error: 'chat_archived' });
  });
});
