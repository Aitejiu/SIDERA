import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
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

async function app(): Promise<{ workbench: SideraApp; root: string }> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-uxh3-routes-'));
  temporaryDirectories.push(root);
  const workbench = await createSideraApp({
    dataDir: path.join(root, 'data'),
    catalogService: catalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 60_000,
    projectRoots: [root]
  });
  openApps.push(workbench);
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

async function createChat(
  workbench: SideraApp,
  body: Record<string, unknown> = {}
): Promise<{ chatId: string }> {
  const response = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    ...body
  });
  expect(response.statusCode).toBe(201);
  return response.json().data as { chatId: string };
}

describe('UX-HANDY-3 shell command and search HTTP routes', () => {
  it('runs a shell command, returns one record, and replays it as duplicate', async () => {
    const { workbench, root } = await app();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const chat = await createChat(workbench, { directory: workspace });
    const commandId = randomUUID();
    const body = { commandId, command: "printf 'route-ok'" };

    const first = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/shell-commands`,
      body
    );
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({
      commandId,
      chatId: chat.chatId,
      status: 'accepted',
      record: {
        kind: 'chat.shell_command',
        data: { stdout: 'route-ok', exitCode: 0, timedOut: false }
      }
    });

    const second = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/shell-commands`,
      body
    );
    expect(second.statusCode).toBe(200);
    expect(second.json().data.status).toBe('duplicate');
    expect(second.json().data.record.sequence).toBe(first.json().data.record.sequence);
  });

  it('maps shell command errors to 400, 403, 404 and 409', async () => {
    const { workbench, root } = await app();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const chat = await createChat(workbench, { directory: workspace });
    const unbound = await createChat(workbench);
    const outside = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-uxh3-outside-'));
    temporaryDirectories.push(outside);
    const outsideChat = await createChat(workbench, { directory: outside });

    const invalid = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/shell-commands`,
      { commandId: randomUUID(), command: '   ' }
    );
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: 'shell_command_invalid' });

    const unauthorized = await inject(
      workbench,
      'POST',
      `/api/chats/${outsideChat.chatId}/shell-commands`,
      { commandId: randomUUID(), command: 'printf nope' }
    );
    expect(unauthorized.statusCode).toBe(403);
    expect(unauthorized.json()).toMatchObject({ error: 'workspace_unauthorized' });

    const missing = await inject(
      workbench,
      'POST',
      `/api/chats/${randomUUID()}/shell-commands`,
      { commandId: randomUUID(), command: 'printf nope' }
    );
    expect(missing.statusCode).toBe(404);

    const required = await inject(
      workbench,
      'POST',
      `/api/chats/${unbound.chatId}/shell-commands`,
      { commandId: randomUUID(), command: 'printf nope' }
    );
    expect(required.statusCode).toBe(409);
    expect(required.json()).toMatchObject({ error: 'workspace_directory_required' });

    const archived = await createChat(workbench, { directory: workspace });
    const archivedReceipt = await inject(workbench, 'POST', `/api/chats/${archived.chatId}/archive`, {
      expectedRevision: 1
    });
    expect(archivedReceipt.statusCode).toBe(200);
    const archivedRun = await inject(
      workbench,
      'POST',
      `/api/chats/${archived.chatId}/shell-commands`,
      { commandId: randomUUID(), command: 'printf nope' }
    );
    expect(archivedRun.statusCode).toBe(409);
    expect(archivedRun.json()).toMatchObject({ error: 'chat_archived' });
  });

  it('searches inputs and shell output and keeps /help and /status intact', async () => {
    const { workbench, root } = await app();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const chat = await createChat(workbench, { directory: workspace });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/shell-commands`, {
      commandId: randomUUID(),
      command: 'printf "route-search-token"'
    });

    const hits = await inject(workbench, 'GET', '/api/chats/search?q=route-search-token');
    expect(hits.statusCode).toBe(200);
    expect(hits.json().data.hits).toEqual([
      expect.objectContaining({ chatId: chat.chatId })
    ]);
    const empty = await inject(workbench, 'GET', '/api/chats/search?q=%20%20');
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data.hits).toEqual([]);

    const help = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/local-commands`,
      { commandId: randomUUID(), text: '/help' }
    );
    expect(help.statusCode).toBe(200);
    expect(help.json().data.command).toBe('help');
    const status = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/local-commands`,
      { commandId: randomUUID(), text: '/status' }
    );
    expect(status.statusCode).toBe(200);
    expect(status.json().data.command).toBe('status');
  });
});
