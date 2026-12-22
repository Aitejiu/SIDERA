import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime, type FakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  openSseClient,
  waitForCondition
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const sseClients: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const client of sseClients.splice(0).reverse()) {
    try {
      client.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function makeServer(fakeRuntime: FakeRuntime) {
  const dataDir = makeTempDir('sdr-l4-chats-data-');
  const cwd = makeTempDir('sdr-l4-chats-cwd-');
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: fakeRuntime,
    actorHost: createFakeActorHost()
  });
  servers.push(server);
  return { server, dataDir, cwd, app: server.app };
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

function parseAskUserServer(config: {
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}): { readonly url: string; readonly token: string } {
  expect(config.url).toBeTruthy();
  const auth = config.headers?.Authorization;
  expect(auth).toMatch(/^Bearer [0-9a-f]+$/);
  return { url: config.url!, token: auth!.slice('Bearer '.length) };
}

async function mcpAskUser(
  url: string,
  token: string,
  questions: readonly Record<string, unknown>[]
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_user', arguments: { questions } }
    })
  });
  const json = (await response.json()) as Record<string, any>;
  return {
    status: response.status,
    text: json?.result?.content?.[0]?.text ?? '',
    isError: json?.result?.isError === true
  };
}

describe('L4-A chats module', () => {
  it('streams SSE events, enqueues/withdraws/drains running-turn messages, and auto-derives a title', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first message', replyText: 'first reply', barrierId: 'turn-1' },
        { matchText: 'queued keep', replyText: 'queued reply' }
      ]
    });
    const { server, cwd, app } = await makeServer(fakeRuntime);
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd }
    });
    expect(createRes.statusCode).toBe(200);
    const created = createRes.json();
    const sessionId = created.chat.id as string;
    expect(created.chat).toMatchObject({
      id: sessionId,
      sessionId,
      runtimeId: 'claude',
      running: false,
      status: 'idle'
    });

    const listRes = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().chats).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sessionId })])
    );

    const sse = await openSseClient(`${listenInfo.url}/api/chats/${sessionId}/events`);
    sseClients.push(sse);

    const started = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'first message please' }
    });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({
      mode: 'started',
      sessionId,
      inputId: expect.any(String)
    });

    await fakeRuntime.waitForBarrier('turn-1', 5000);
    await sse.waitFor((event) => event.kind === 'turn_started');

    const queuedDrop = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'queued drop me' }
    });
    expect(queuedDrop.statusCode).toBe(202);
    expect(queuedDrop.json().mode).toBe('queued');
    const queueIdDrop = queuedDrop.json().queued.queueId as string;

    const duringTurn = await app.inject({ method: 'GET', url: `/api/chats/${sessionId}` });
    expect(duringTurn.statusCode).toBe(200);
    expect(duringTurn.json().running).toBe(true);
    expect(duringTurn.json().queuedInputs).toHaveLength(1);
    expect(duringTurn.json().chat.title).toContain('first message please');

    const withdraw = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${sessionId}/queue/${queueIdDrop}`
    });
    expect(withdraw.statusCode).toBe(200);
    expect(withdraw.json().withdrawn).toBe(true);

    const queuedKeep = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'queued keep this' }
    });
    expect(queuedKeep.statusCode).toBe(202);
    expect(queuedKeep.json().mode).toBe('queued');

    fakeRuntime.releaseBarrier('turn-1');
    const settled = await sse.waitFor((event) => event.kind === 'turn_settled');
    expect(settled.event.result.turnNumber).toBe(1);
    await sse.waitFor((event) => event.kind === 'chat_status' && event.running === false);

    const finalDetail = await waitForChatDone(app, sessionId, 2);
    expect(finalDetail.running).toBe(false);
    expect(finalDetail.queuedInputs).toEqual([]);
    expect(finalDetail.ledger).toHaveLength(2);
    expect(finalDetail.ledger.map((entry: { userText?: string }) => entry.userText)).toEqual([
      'first message please',
      'queued keep this'
    ]);
    const sessionStatePath = path.join(
      server.composition.dataDir,
      'agent',
      'sessions',
      sessionId,
      'state.json'
    );
    expect(fs.existsSync(sessionStatePath)).toBe(true);
    expect(fs.statSync(sessionStatePath).mode & 0o777).toBe(0o600);
    expect(
      fs.existsSync(path.join(server.composition.dataDir, 'l4', 'chat-index.json'))
    ).toBe(false);

    // A late SSE subscriber replays buffered session/chat events deterministically.
    const replayClient = await openSseClient(
      `${listenInfo.url}/api/chats/${sessionId}/events?afterSeq=0`
    );
    sseClients.push(replayClient);
    const replayed = await replayClient.waitFor((event) => event.kind === 'turn_settled');
    expect(replayed.event.seq).toBeGreaterThan(0);
    expect(replayed.event.sessionId).toBe(sessionId);
  });

  it('switches runtimes claude -> codex -> claude without resetting session, turnCount, or ledger, and defaults antigravity model', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'hello claude', replyText: 'claude reply' },
        { matchText: 'hello codex', replyText: 'codex reply' },
        { matchText: 'hello again claude', replyText: 'claude again' }
      ]
    });
    const { app, cwd } = await makeServer(fakeRuntime);

    const agCreate = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'antigravity', cwd }
    });
    expect(agCreate.statusCode).toBe(200);
    expect(agCreate.json().state.runtimeId).toBe('antigravity');
    expect(agCreate.json().state.model).toBe('gemini-4-neon');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', title: 'Handoff chat', cwd }
    });
    expect(createRes.statusCode).toBe(200);
    const sessionId = createRes.json().chat.id as string;

    const sendFirst = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'hello claude' }
    });
    expect(sendFirst.statusCode).toBe(202);
    const afterFirst = await waitForChatDone(app, sessionId, 1);
    expect(afterFirst.state.sessionId).toBe(sessionId);
    expect(afterFirst.ledger).toHaveLength(1);

    const toCodex = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/switch-runtime`,
      payload: { runtimeId: 'codex' }
    });
    expect(toCodex.statusCode).toBe(200);
    expect(toCodex.json().state).toMatchObject({
      sessionId,
      runtimeId: 'codex',
      turnCount: 1
    });
    expect(toCodex.json().handoffStrategy).toBe('native_inject_or_delta');
    expect(toCodex.json().handoffNotice).toMatchObject({
      fromRuntimeId: 'claude',
      toRuntimeId: 'codex',
      handoffStrategy: 'native_inject_or_delta'
    });

    const afterSwitch = await app.inject({ method: 'GET', url: `/api/chats/${sessionId}` });
    const ledgerAfterSwitch = afterSwitch.json().ledger as Array<Record<string, any>>;
    expect(ledgerAfterSwitch).toHaveLength(2);
    expect(ledgerAfterSwitch.map((entry) => entry.kind)).toEqual([
      'turn_completed',
      'runtime_switched'
    ]);

    const sendSecond = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'hello codex' }
    });
    expect(sendSecond.statusCode).toBe(202);
    const afterSecond = await waitForChatDone(app, sessionId, 2);
    expect(afterSecond.state.sessionId).toBe(sessionId);
    expect(afterSecond.state.turnCount).toBe(2);

    const backToClaude = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/switch-runtime`,
      payload: { runtimeId: 'claude' }
    });
    expect(backToClaude.statusCode).toBe(200);
    expect(backToClaude.json().state).toMatchObject({
      sessionId,
      runtimeId: 'claude',
      turnCount: 2
    });
    expect(backToClaude.json().handoffStrategy).toBe('budgeted_envelope');

    const sendThird = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'hello again claude' }
    });
    expect(sendThird.statusCode).toBe(202);
    const afterThird = await waitForChatDone(app, sessionId, 3);
    expect(afterThird.state.sessionId).toBe(sessionId);
    expect(afterThird.state.turnCount).toBe(3);
    const ledger = afterThird.ledger as Array<Record<string, any>>;
    expect(ledger.map((entry) => entry.kind)).toEqual([
      'turn_completed',
      'runtime_switched',
      'turn_completed',
      'runtime_switched',
      'turn_completed'
    ]);
    expect(ledger[0].assistantText).toBe('claude reply');
    expect(ledger[2].assistantText).toBe('codex reply');
    expect(ledger[4].assistantText).toBe('claude again');

    const compact = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/compact`,
      payload: { customPrompt: 'Summarize the handoff' }
    });
    expect(compact.statusCode).toBe(200);
    expect(compact.json().accepted).toBe(true);

    const search = await app.inject({
      method: 'GET',
      url: `/api/chats/${sessionId}/ledger/search?q=codex%20reply`
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().hits.length).toBeGreaterThanOrEqual(1);

    const switchAntigravity = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/switch-runtime`,
      payload: { runtimeId: 'antigravity', model: '' }
    });
    expect(switchAntigravity.statusCode).toBe(200);
    expect(switchAntigravity.json().state.model).toBe('gemini-4-neon');
  });

  it('streams ask_user requests over SSE and resumes the turn when answered', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'need input', replyText: 'after answer', barrierId: 'ask-turn' }]
    });
    const { server, app, cwd } = await makeServer(fakeRuntime);
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd }
    });
    const sessionId = createRes.json().chat.id as string;

    const sse = await openSseClient(`${listenInfo.url}/api/chats/${sessionId}/events`);
    sseClients.push(sse);

    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'need input now' }
    });
    expect(sendRes.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('ask-turn', 5000);

    const opened = fakeRuntime.getLastOpenedSession('claude');
    expect(opened).toBeDefined();
    const askConfig = opened!.options.mcp?.servers.find(
      (serverConfig) => serverConfig.name === 'sidera_ask_user'
    );
    expect(askConfig).toBeDefined();
    const askServer = parseAskUserServer(askConfig as never);

    const toolCallPromise = mcpAskUser(askServer.url, askServer.token, [
      { id: 'q1', question: 'Pick an option?', options: ['Option A', 'Option B'] }
    ]);
    const requestEvent = await sse.waitFor((event) => event.kind === 'ask_user_requested');
    const requestId = requestEvent.event.requestId as string;
    expect(requestId).toBeTruthy();
    expect(requestEvent.event.sessionId).toBe(sessionId);
    expect(requestEvent.event.questions).toEqual([
      { id: 'q1', question: 'Pick an option?', options: ['Option A', 'Option B'] }
    ]);

    const detail = await app.inject({ method: 'GET', url: `/api/chats/${sessionId}` });
    expect(detail.json().pendingAskUser).toMatchObject({ requestId, sessionId });

    const answerRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/ask-user/${requestId}`,
      payload: { answers: { q1: 'Option A' } }
    });
    expect(answerRes.statusCode).toBe(200);
    expect(answerRes.json()).toMatchObject({ ok: true, requestId, sessionId });

    const toolResult = await toolCallPromise;
    expect(toolResult.status).toBe(200);
    expect(toolResult.isError).toBe(false);
    expect(toolResult.text).toContain('Option A');

    await sse.waitFor((event) => event.kind === 'ask_user_resolved' && event.requestId === requestId);
    fakeRuntime.releaseBarrier('ask-turn');

    const settled = await sse.waitFor((event) => event.kind === 'turn_settled');
    expect(settled.event.result.assistantText).toBe('after answer');

    const finalDetail = await waitForChatDone(app, sessionId, 1);
    expect(finalDetail.pendingAskUser).toBeNull();
    expect(finalDetail.ledger).toHaveLength(1);
    expect(finalDetail.ledger[0].assistantText).toBe('after answer');
  });
});
