import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ChatModuleError,
  createChatModule,
  type ChatService
} from '@workbench/chat';
import { registerChatRoutes, sendChatError } from '../src/routes/chats.js';

const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const ROLE_A = '22222222-2222-4222-8222-222222222222';
const ROLE_B = '33333333-3333-4333-8333-333333333333';
const RUNTIME_A = '44444444-4444-4444-8444-444444444444';
const RUNTIME_B = '55555555-5555-4555-8555-555555555555';

const apps: ReturnType<typeof Fastify>[] = [];

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

function appWithSwitchRole(switchRole: ChatService['switchRole']) {
  const service = { switchRole } as unknown as ChatService;
  const module = createChatModule({ service });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ChatModuleError) return sendChatError(reply, error);
    throw error;
  });
  registerChatRoutes(app, module);
  apps.push(app);
  return app;
}

function switchBody(operationId: string, expectedRevision: number, roleId: string) {
  return { operationId, expectedRevision, roleId };
}

describe('AGT-M1 chat switch-role HTTP surface', () => {
  it('exposes POST /api/chats/:chatId/switch-role alongside the legacy /role alias', async () => {
    const calls: Array<{ chatId: string; roleId: string; runtimeId: string }> = [];
    const app = appWithSwitchRole(async (chatId, request) => {
      const runtimeId = request.roleId === ROLE_B ? RUNTIME_B : RUNTIME_A;
      calls.push({ chatId, roleId: request.roleId, runtimeId });
      return {
        operationId: request.operationId,
        chatId,
        status: 'accepted',
        fromRoleId: ROLE_A,
        toRoleId: request.roleId,
        targetRoleRevision: 3,
        runtimeId,
        revision: request.expectedRevision + 1
      };
    });

    const newest = await app.inject({
      method: 'POST',
      url: `/api/chats/${CHAT_ID}/switch-role`,
      payload: switchBody(randomUUID(), 4, ROLE_B)
    });
    expect(newest.statusCode).toBe(200);
    expect(newest.json().data).toMatchObject({
      chatId: CHAT_ID,
      toRoleId: ROLE_B,
      runtimeId: RUNTIME_B,
      revision: 5
    });

    const legacy = await app.inject({
      method: 'POST',
      url: `/api/chats/${CHAT_ID}/role`,
      payload: switchBody(randomUUID(), 5, ROLE_A)
    });
    expect(legacy.statusCode).toBe(200);
    expect(calls.map((call) => call.roleId)).toEqual([ROLE_B, ROLE_A]);
  });

  it('keeps an active or queued chat rejected with 409 instead of switching', async () => {
    let calls = 0;
    const app = appWithSwitchRole(async () => {
      calls += 1;
      throw new ChatModuleError('chat_busy', 'The chat is not idle.', 'chat_busy');
    });
    const response = await app.inject({
      method: 'POST',
      url: `/api/chats/${CHAT_ID}/switch-role`,
      payload: switchBody(randomUUID(), 2, ROLE_B)
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'chat_busy', message: 'The chat is not idle.' });
    expect(calls).toBe(1);
  });
});
