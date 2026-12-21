import { afterEach, describe, expect, it } from 'vitest';
import {
  createFakeRuntime,
  type FakeRuntime,
  type RuntimePort,
  type RuntimeSessionPort
} from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function makeServer(runtimePort: RuntimePort) {
  const dataDir = makeTempDir('sdr-l4-side-data-');
  const cwd = makeTempDir('sdr-l4-side-cwd-');
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort,
    actorHost: createFakeActorHost()
  });
  servers.push(server);
  return { server, dataDir, cwd, app: server.app };
}

async function createChat(
  app: SideraServerInstance['app'],
  cwd: string
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chats',
    payload: { runtimeId: 'claude', cwd }
  });
  expect(response.statusCode).toBe(200);
  return response.json().chat.id as string;
}

async function waitForChatDone(
  app: SideraServerInstance['app'],
  sessionId: string,
  expectedTurnCount: number
): Promise<Record<string, any>> {
  let body: Record<string, any> = {};
  await waitForCondition(async () => {
    const response = await app.inject({ method: 'GET', url: `/api/chats/${sessionId}` });
    if (response.statusCode !== 200) return false;
    body = response.json() as Record<string, any>;
    return body.running === false && body.state?.turnCount === expectedTurnCount;
  });
  return body;
}

describe('L4-V2-B chats /btw side-question and queue edit/steer', () => {
  it('answers /btw via ephemeral read-only fallback without polluting ledger or turnCount', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'main question', replyText: 'main answer' },
        {
          matchText: 'What changed?',
          replyText: 'side answer',
          usage: { inputTokens: 4, outputTokens: 2 }
        }
      ]
    });
    const { app, cwd } = await makeServer(fakeRuntime);
    const chatId = await createChat(app, cwd);

    const started = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'main question' }
    });
    expect(started.statusCode).toBe(202);
    const before = await waitForChatDone(app, chatId, 1);
    expect(before.ledger).toHaveLength(1);

    const sideRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/side-question`,
      payload: { question: 'What changed?', model: 'fake-side', timeoutMs: 5000 }
    });
    expect(sideRes.statusCode).toBe(200);
    const side = sideRes.json();
    expect(side).toMatchObject({
      ok: true,
      question: 'What changed?',
      answer: 'side answer',
      mechanism: 'ephemeral_readonly',
      runtimeId: 'claude'
    });
    expect(typeof side.answeredAt).toBe('string');
    expect(Number.isNaN(Date.parse(side.answeredAt))).toBe(false);
    expect(side.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });

    const afterRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}`
    });
    const after = afterRes.json();
    expect(after.state.turnCount).toBe(1);
    expect(after.ledger).toHaveLength(1);
    expect(after.ledger[0].userText).toBe('main question');
    expect(after.ledger[0].assistantText).toBe('main answer');

    const empty = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/side-question`,
      payload: { question: '   ' }
    });
    expect(empty.statusCode).toBe(400);
    const badTimeout = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/side-question`,
      payload: { question: 'ok?', timeoutMs: -1 }
    });
    expect(badTimeout.statusCode).toBe(400);
  });

  it('delegates to native fork side-question when the live runtime session supports it', async () => {
    const base = createFakeRuntime();
    const nativeCalls: Array<Record<string, unknown>> = [];
    const runtimePort: RuntimePort = {
      ...base,
      async openSession(options) {
        const session = await base.openSession(options);
        return {
          ...session,
          async askSideQuestion(input) {
            nativeCalls.push({ ...input });
            return {
              ok: true,
              answer: 'native side answer',
              usage: { inputTokens: 9, outputTokens: 1 },
              mechanism: 'native_fork' as const
            };
          }
        };
      }
    };
    const { app, cwd } = await makeServer(runtimePort);
    const chatId = await createChat(app, cwd);
    const sideRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/side-question`,
      payload: { question: 'Native fork question?', model: 'native-model' }
    });
    expect(sideRes.statusCode).toBe(200);
    expect(sideRes.json()).toMatchObject({
      ok: true,
      answer: 'native side answer',
      mechanism: 'native_fork',
      runtimeId: 'claude',
      usage: { inputTokens: 9, outputTokens: 1 }
    });
    expect(nativeCalls).toHaveLength(1);
    expect(nativeCalls[0]).toMatchObject({
      question: 'Native fork question?',
      model: 'native-model'
    });
    expect(base.getOpenedSessions().some((entry) => entry.options.ephemeral === true)).toBe(
      false
    );

    const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
    expect(detail.json().state.turnCount).toBe(0);
    expect(detail.json().ledger).toEqual([]);
  });

  it('supports editing queued text and steering a queued item immediately', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first turn', replyText: 'first reply', barrierId: 'q1' },
        { matchText: 'second turn', replyText: 'second reply' }
      ]
    });
    const { app, cwd } = await makeServer(fakeRuntime);
    const chatId = await createChat(app, cwd);

    const started = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'first turn' }
    });
    expect(started.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('q1', 4000);

    const queued = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'queued old' }
    });
    expect(queued.statusCode).toBe(202);
    const queueId = queued.json().queued.queueId as string;

    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}/queue/${queueId}`,
      payload: { text: 'edited queue text' }
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().updated).toBe(true);
    expect(edited.json().queueId).toBe(queueId);
    expect(edited.json().newQueueId).not.toBe(queueId);
    expect(edited.json().queuedInputs).toHaveLength(1);
    expect(edited.json().queuedInputs[0].text).toBe('edited queue text');
    const newQueueId = edited.json().newQueueId as string;

    const missingEdit = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}/queue/${queueId}`,
      payload: { text: 'already gone' }
    });
    expect(missingEdit.statusCode).toBe(404);
    expect(missingEdit.json().error).toBe('queue_item_not_found');

    const steered = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/queue/${newQueueId}/steer`,
      payload: {}
    });
    expect(steered.statusCode).toBe(200);
    expect(steered.json()).toMatchObject({
      mode: 'steered',
      steered: true,
      fallback: false,
      queueId: newQueueId,
      queuedInputs: []
    });
    expect(fakeRuntime.getSteeredTexts()).toContain('edited queue text');

    const missingSteer = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/queue/${newQueueId}/steer`,
      payload: {}
    });
    expect(missingSteer.statusCode).toBe(404);

    fakeRuntime.releaseBarrier('q1');
    const finalDetail = await waitForChatDone(app, chatId, 1);
    expect(finalDetail.queuedInputs).toEqual([]);
    expect(finalDetail.ledger[0].userText).toBe('first turn');
  });

  it('falls back to interrupt + immediate delivery when the runtime CLI lacks native steer', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'long turn', replyText: 'long reply', barrierId: 'q2' },
        { matchText: 'fallback immediate', replyText: 'fallback reply' }
      ]
    });
    const runtimePort: RuntimePort = {
      ...fakeRuntime,
      async openSession(options) {
        const session = await fakeRuntime.openSession(options);
        const clone = { ...session } as Record<string, unknown>;
        delete clone.steer;
        return clone as unknown as RuntimeSessionPort;
      }
    };
    const { app, cwd } = await makeServer(runtimePort);
    const chatId = await createChat(app, cwd);

    const started = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'long turn' }
    });
    expect(started.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('q2', 4000);

    const queued = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'fallback immediate' }
    });
    expect(queued.statusCode).toBe(202);
    const queueId = queued.json().queued.queueId as string;

    const steerRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/queue/${queueId}/steer`,
      payload: {}
    });
    expect(steerRes.statusCode).toBe(200);
    expect(steerRes.json()).toMatchObject({
      mode: 'interrupted_resend',
      steered: false,
      fallback: true,
      fallbackReason: 'interrupt_send',
      queueId
    });
    expect(steerRes.json().interruptOutcome.accepted).toBe(true);

    await waitForCondition(async () => {
      const prompts = fakeRuntime.getPrompts();
      return prompts.includes('fallback immediate');
    });
    let finalDetail: Record<string, any> = {};
    await waitForCondition(async () => {
      const response = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      finalDetail = response.json();
      return (
        finalDetail.running === false &&
        Array.isArray(finalDetail.ledger) &&
        finalDetail.ledger.some(
          (entry: { userText?: string }) => entry.userText === 'fallback immediate'
        )
      );
    });
    expect(finalDetail.queuedInputs).toEqual([]);
    expect(
      fakeRuntime
        .getPrompts()
        .some((prompt) => prompt.includes('fallback immediate'))
    ).toBe(true);
  });

  it('persists session permissionMode via a hidden shadow profile, enforces real L2 mount permissions, filters /api/roles and cleans up on delete', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'readonly check', replyText: 'readonly ok' },
        { matchText: 'write check', replyText: 'write ok' }
      ]
    });
    const { app, cwd, server } = await makeServer(fakeRuntime);
    const created = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { profileId: 'coder', runtimeId: 'claude', cwd }
    });
    expect(created.statusCode).toBe(200);
    const chatId = created.json().chat.id as string;
    expect(created.json().chat).toMatchObject({
      profileId: 'coder',
      baseProfileId: 'coder',
      permissionMode: null
    });

    const shadowId = `__chat_perm__${chatId}`;
    const readOnly = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      payload: { permissionMode: 'read-only' }
    });
    expect(readOnly.statusCode).toBe(200);
    expect(readOnly.json().chat).toMatchObject({
      profileId: 'coder',
      baseProfileId: 'coder',
      permissionMode: 'read-only'
    });
    expect(readOnly.json().state.profileId).toBe('coder');
    const persistedReadOnly = await server.composition.workspace.sessionStore.loadSessionState(
      chatId
    );
    expect(persistedReadOnly?.profileId).toBe(shadowId);
    const shadowProfile = server.composition.workspace.profiles.getProfile(shadowId);
    expect(shadowProfile).not.toBeNull();
    expect(shadowProfile).toMatchObject({
      id: shadowId,
      name: '全栈开发',
      permissions: { mode: 'read-only' }
    });
    const rolesWhileReadOnly = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(rolesWhileReadOnly.statusCode).toBe(200);
    expect(
      (rolesWhileReadOnly.json().roles as Array<{ id: string }>).some((role) =>
        role.id.startsWith('__chat_perm__')
      )
    ).toBe(false);

    const sendReadOnly = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'readonly check' }
    });
    expect(sendReadOnly.statusCode).toBe(202);
    await waitForChatDone(app, chatId, 1);
    const readOnlyOpen = fakeRuntime.getLastOpenedSession('claude');
    expect(readOnlyOpen?.options.permissions?.mode).toBe('read-only');

    const fullAccess = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      payload: { permissionMode: 'full-access' }
    });
    expect(fullAccess.statusCode).toBe(200);
    expect(fullAccess.json().chat).toMatchObject({
      profileId: 'coder',
      permissionMode: 'full-access'
    });
    const sendWrite = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'write check' }
    });
    expect(sendWrite.statusCode).toBe(202);
    await waitForChatDone(app, chatId, 2);
    const writeOpen = fakeRuntime.getLastOpenedSession('claude');
    expect(writeOpen?.options.permissions?.mode).toBe('full-access');

    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      payload: { permissionMode: null }
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().chat).toMatchObject({
      profileId: 'coder',
      baseProfileId: 'coder',
      permissionMode: null
    });
    expect(server.composition.workspace.profiles.getProfile(shadowId)).toBeNull();
    const persistedCleared = await server.composition.workspace.sessionStore.loadSessionState(
      chatId
    );
    expect(persistedCleared?.profileId).toBe('coder');

    const createdReadOnly = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        profileId: 'coder',
        runtimeId: 'claude',
        cwd,
        permissionMode: 'read-only'
      }
    });
    expect(createdReadOnly.statusCode).toBe(200);
    const secondChatId = createdReadOnly.json().chat.id as string;
    const secondShadowId = `__chat_perm__${secondChatId}`;
    expect(createdReadOnly.json().chat).toMatchObject({
      profileId: 'coder',
      baseProfileId: 'coder',
      permissionMode: 'read-only'
    });
    expect(server.composition.workspace.profiles.getProfile(secondShadowId)).not.toBeNull();
    const archiveSecond = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${secondChatId}`,
      payload: { archived: true }
    });
    expect(archiveSecond.statusCode).toBe(200);
    const deleteSecond = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${secondChatId}`
    });
    expect(deleteSecond.statusCode).toBe(200);
    expect(server.composition.workspace.profiles.getProfile(secondShadowId)).toBeNull();
    const rolesAfterDelete = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(
      (rolesAfterDelete.json().roles as Array<{ id: string }>).some((role) =>
        role.id.startsWith('__chat_perm__')
      )
    ).toBe(false);
  });

  it('resets default model/effort on switch-runtime without a runtime ledger switch, using base profile preferredModel and antigravity fallback', async () => {
    const fakeRuntime = createFakeRuntime();
    const { app, cwd } = await makeServer(fakeRuntime);
    const roleRes = await app.inject({
      method: 'POST',
      url: '/api/roles',
      payload: {
        id: 'reset-role',
        name: 'Reset Role',
        description: 'Reset defaults regression role',
        preferredModel: 'default-model',
        skillSlugs: [],
        mcpServerNames: [],
        permissions: { mode: 'full-access' }
      }
    });
    expect(roleRes.statusCode).toBe(200);

    const created = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        profileId: 'reset-role',
        runtimeId: 'claude',
        cwd,
        model: 'override-model',
        effort: 'high'
      }
    });
    expect(created.statusCode).toBe(200);
    const chatId = created.json().chat.id as string;
    expect(created.json().state).toMatchObject({
      model: 'override-model',
      effort: 'high'
    });

    const reset = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/switch-runtime`,
      payload: { runtimeId: 'claude', resetDefaults: true }
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().state).toMatchObject({
      runtimeId: 'claude',
      model: 'default-model',
      effort: null
    });
    const afterReset = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}`
    });
    expect(afterReset.json().state).toMatchObject({
      model: 'default-model',
      effort: null
    });
    expect(
      (afterReset.json().ledger as Array<{ kind: string }>).some(
        (entry) => entry.kind === 'runtime_switched'
      )
    ).toBe(false);

    const explicitSwitch = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/switch-runtime`,
      payload: { runtimeId: 'claude', model: 'other-model', effort: 'low' }
    });
    expect(explicitSwitch.statusCode).toBe(200);
    expect(explicitSwitch.json().state).toMatchObject({
      model: 'other-model',
      effort: 'low'
    });
    const implicitReset = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/switch-runtime`,
      payload: { runtimeId: 'claude' }
    });
    expect(implicitReset.statusCode).toBe(200);
    expect(implicitReset.json().state).toMatchObject({
      model: 'default-model',
      effort: null
    });

    fakeRuntime.pushTurn({ matchText: 'reset check', replyText: 'reset ok' });
    const send = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'reset check' }
    });
    expect(send.statusCode).toBe(202);
    await waitForChatDone(app, chatId, 1);
    const opened = fakeRuntime.getLastOpenedSession('claude');
    expect(opened?.options.model).toBe('default-model');
    expect(opened?.options.effort).toBeUndefined();

    const agCreate = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        profileId: 'assistant',
        runtimeId: 'antigravity',
        cwd,
        model: 'custom-ag-model',
        effort: 'high'
      }
    });
    expect(agCreate.statusCode).toBe(200);
    const agChatId = agCreate.json().chat.id as string;
    const agReset = await app.inject({
      method: 'POST',
      url: `/api/chats/${agChatId}/switch-runtime`,
      payload: { runtimeId: 'antigravity', resetDefaults: true }
    });
    expect(agReset.statusCode).toBe(200);
    expect(agReset.json().state).toMatchObject({
      runtimeId: 'antigravity',
      model: 'gemini-4-neon',
      effort: null
    });
  });
});
