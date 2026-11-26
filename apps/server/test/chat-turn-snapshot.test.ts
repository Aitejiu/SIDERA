import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort,
  type ChatService
} from '@workbench/chat';
import type { ExecutionTurnSnapshot } from '@workbench/runtime';

import { registerChatRoutes, sendChatError } from '../src/routes/chats.js';
import { openDatabase } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const EXECUTION_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_EXECUTION_ID = '33333333-3333-4333-8333-333333333333';
const TEMP: string[] = [];
const CLOSERS: Array<() => Promise<void> | void> = [];

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Turn snapshot role',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: [],
      runnable: true
    };
  }
} as never;

interface Fixture {
  readonly service: ChatService;
  readonly module: ChatModule;
  readonly db: ReturnType<typeof openDatabase>;
  readonly chatId: string;
  readonly otherChatId: string;
  readonly calls: string[];
  readonly runtime: ChatRuntimePort;
  readonly app: ReturnType<typeof Fastify>;
}

function snapshot(executionId: string): ExecutionTurnSnapshot {
  return {
    executionId,
    source: 'native-turn-snapshot',
    status: 'ready',
    observedAt: '2026-11-26T00:00:00.000Z',
    files: [
      {
        file: 'src/a.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patchStatus: 'available',
        patch: '@@ -1 +1 @@',
        more: false
      }
    ],
    more: false,
    truncated: false
  };
}

async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-w12-turn-snapshot-'));
  TEMP.push(root);
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const db = openDatabase({
    dataDir: path.join(root, 'db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const calls: string[] = [];
  const runtime = {
    async executionTurnSnapshot(executionId: string) {
      calls.push(executionId);
      if (executionId === OTHER_EXECUTION_ID) {
        return {
          executionId,
          source: 'native-turn-snapshot',
          status: 'unavailable',
          reasonCode: 'native_input_missing'
        } satisfies ExecutionTurnSnapshot;
      }
      return snapshot(executionId);
    }
  } as unknown as ChatRuntimePort;
  const module = createChatModule({
    database: db.db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: workspace
  });
  const chat = await module.service.create({ roleId: ROLE_ID, directory: workspace });
  const other = await module.service.create({ roleId: ROLE_ID, directory: workspace });
  const app = Fastify();
  registerChatRoutes(app, module);
  app.setErrorHandler((error, _request, reply) =>
    sendChatError(reply, error as never)
  );
  CLOSERS.push(async () => {
    await app.close();
    await module.service.close();
    db.close();
  });
  return {
    service: module.service,
    module,
    db,
    chatId: chat.chatId,
    otherChatId: other.chatId,
    calls,
    runtime,
    app
  };
}

function addInput(
  f: Fixture,
  chatId: string,
  executionId: string,
  queueOrder: number
): void {
  const now = '2026-11-26T00:00:00.000Z';
  f.db.db
    .prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision,
        operation_id, execution_id, attempt_of_input_id, request_hash, reason_code,
        created_at, updated_at)
       VALUES (?, ?, 'message', 'fixture', 'succeeded', ?, 1, NULL, ?, NULL, 'hash', NULL, ?, ?)`
    )
    .run(randomUUID(), chatId, queueOrder, executionId, now, now);
}

afterEach(async () => {
  while (CLOSERS.length > 0) await CLOSERS.pop()!();
  while (TEMP.length > 0) rmSync(TEMP.pop()!, { recursive: true, force: true });
});

describe('W12 chat turn snapshot route', () => {
  it('reads a historical execution through the chat-scoped route with no-store', async () => {
    const f = await fixture();
    addInput(f, f.chatId, EXECUTION_ID, 1);
    const response = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      data: { executionId: EXECUTION_ID, source: 'native-turn-snapshot', status: 'ready' }
    });
    expect(f.calls).toEqual([EXECUTION_ID]);
  });

  it('rejects a wrong chat, duplicate ownership and invalid UUIDs without Runtime calls', async () => {
    const f = await fixture();
    addInput(f, f.chatId, EXECUTION_ID, 1);
    const wrong = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.otherChatId}/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(wrong.statusCode).toBe(404);
    expect(f.calls).toHaveLength(0);

    addInput(f, f.otherChatId, EXECUTION_ID, 1);
    const duplicate = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(duplicate.statusCode).toBe(409);
    expect(f.calls).toHaveLength(0);

    const invalid = await f.app.inject({
      method: 'GET',
      url: `/api/chats/not-a-uuid/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(invalid.statusCode).toBe(400);
    expect(f.calls).toHaveLength(0);
  });

  it('rejects wrong peer host/origin, query overrides and HEAD before Runtime', async () => {
    const f = await fixture();
    addInput(f, f.chatId, EXECUTION_ID, 1);
    const badHost = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`,
      headers: { host: 'example.com' }
    });
    expect(badHost.statusCode).toBe(403);
    const badOrigin = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`,
      headers: { origin: 'https://example.com' }
    });
    expect(badOrigin.statusCode).toBe(403);
    const override = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot?cwd=/tmp`
    });
    expect(override.statusCode).toBe(400);
    const head = await f.app.inject({
      method: 'HEAD',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(head.statusCode).toBe(404);
    expect(f.calls).toHaveLength(0);
  });

  it('returns unsupported when the injected gateway lacks the new method', async () => {
    const f = await fixture();
    addInput(f, f.chatId, EXECUTION_ID, 1);
    (f.runtime as { executionTurnSnapshot?: unknown }).executionTurnSnapshot = undefined;
    const response = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${EXECUTION_ID}/turn-snapshot`
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        executionId: EXECUTION_ID,
        status: 'unsupported',
        reasonCode: 'native_adapter_unsupported'
      }
    });
  });

  it('passes a safe unavailable result without native identifiers', async () => {
    const f = await fixture();
    addInput(f, f.chatId, OTHER_EXECUTION_ID, 1);
    const response = await f.app.inject({
      method: 'GET',
      url: `/api/chats/${f.chatId}/executions/${OTHER_EXECUTION_ID}/turn-snapshot`
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        executionId: OTHER_EXECUTION_ID,
        status: 'unavailable',
        reasonCode: 'native_input_missing'
      }
    });
    expect(response.body).not.toContain('nativeSessionId');
    expect(response.body).not.toContain('/workspace');
  });
});
