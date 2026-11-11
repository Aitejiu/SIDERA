import { describe, expect, it } from 'vitest';

import { OpenCodeHttpClient, type FetchLike } from '../src/adapters/opencode/client.js';
import { SafeProbeClient } from '../src/adapters/opencode/safe-client.js';
import {
  W02_PROBE_MODEL,
  createProbeOwnershipManifest
} from '../src/adapters/opencode/probe-policy.js';
import { createProbeRequestPolicy } from '../src/adapters/opencode/probe-policy.js';

const BASE = 'http://127.0.0.1:4664';
const ALPHA = '/tmp/workbench-f1-alpha';
const BETA = '/tmp/workbench-f1-beta';

interface FakeState {
  readonly requests: string[];
  readonly urls: string[];
  session: Record<string, unknown> | undefined;
  messages: unknown[];
  modelReady: boolean;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function modelList(ready: boolean): unknown {
  return {
    data: ready
      ? [
          {
            providerID: 'opencode-go',
            id: 'deepseek-v4.1-flash',
            variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }],
            status: 'active',
            enabled: true
          }
        ]
      : []
  };
}

function fakeServer(
  tamper?: (session: Record<string, unknown>) => Record<string, unknown>
): { state: FakeState; fetchImpl: FetchLike } {
  const state: FakeState = {
    requests: [],
    urls: [],
    session: undefined,
    messages: [],
    modelReady: true
  };
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    state.requests.push(`${method} ${url.pathname}`);
    state.urls.push(url.href);

    if (method === 'GET' && url.pathname === '/api/model') return json(modelList(state.modelReady));
    if (method === 'POST' && url.pathname === '/api/session') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      state.session = {
        id: 'ses_owned',
        projectID: 'project',
        title: body.title,
        model: body.model,
        metadata: body.metadata,
        location: { directory: (body.location as { directory: string }).directory },
        time: { created: 1, updated: 1 }
      };
      return json({ data: state.session });
    }
    if (method === 'GET' && url.pathname === '/api/session/ses_owned') {
      const session = tamper ? tamper(state.session as Record<string, unknown>) : state.session;
      return json({ data: session });
    }
    if (method === 'GET' && url.pathname === '/api/session/ses_owned/message') {
      return json({ data: state.messages, cursor: {} });
    }
    if (method === 'POST' && url.pathname === '/api/session/ses_owned/move') {
      const body = JSON.parse(String(init.body)) as { directory: string };
      state.session = {
        ...(state.session as Record<string, unknown>),
        location: { directory: body.directory },
        time: { created: 1, updated: 2 }
      };
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.pathname === '/api/session/ses_owned/model') {
      const body = JSON.parse(String(init.body)) as { model: unknown };
      state.session = { ...(state.session as Record<string, unknown>), model: body.model };
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.pathname === '/api/session/ses_owned/agent') {
      const body = JSON.parse(String(init.body)) as { agent: string };
      state.session = { ...(state.session as Record<string, unknown>), agent: body.agent };
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.pathname === '/api/session/ses_owned/interrupt') {
      return json({ interrupted: false });
    }
    return json({ _tag: 'NotFound', message: 'not found' }, 404);
  };
  return { state, fetchImpl };
}

function manifest(): ReturnType<typeof createProbeOwnershipManifest> {
  return createProbeOwnershipManifest({
    probeRunId: 'run-1',
    allowedDirectories: [ALPHA, BETA],
    allowedAgents: ['probe-alpha']
  });
}

function safeClient(fetchImpl: FetchLike, model = W02_PROBE_MODEL): SafeProbeClient {
  return new SafeProbeClient({
    baseUrl: BASE,
    password: 'test-password',
    manifest: manifest(),
    model,
    fetchImpl
  });
}

describe('SafeProbeClient', () => {
  it('creates a new owned session with the explicit model and ownership metadata', async () => {
    const { state, fetchImpl } = fakeServer();
    const client = safeClient(fetchImpl);
    const created = await client.createOwnedSession({ directory: ALPHA });

    expect(created.id).toBe('ses_owned');
    expect(created.model).toEqual(W02_PROBE_MODEL);
    expect(created.metadata).toMatchObject({ probeRunId: 'run-1', owner: 'workbench-w02-f1' });
    expect(client.manifest.sessions).toEqual(['ses_owned']);
    expect(state.requests).toEqual([
      'GET /api/model',
      'POST /api/session',
      'GET /api/session/ses_owned'
    ]);
    expect(new URL(state.urls[0]!).searchParams.get('location[directory]')).toBe(ALPHA);
    expect(state.session?.model).toEqual(W02_PROBE_MODEL);
  });

  it('does not mark a session verified when GET read-back contradicts identity', async () => {
    const { fetchImpl } = fakeServer((session) => ({ ...session, title: 'outside-title' }));
    const client = safeClient(fetchImpl);
    await expect(client.createOwnedSession({ directory: ALPHA })).rejects.toMatchObject({
      code: 'probe_title_mismatch'
    });
    expect(client.manifest.sessions).toEqual([]);
    expect(client.manifest.sessionRecords).toEqual([
      expect.objectContaining({ sessionId: 'ses_owned', status: 'unverified' })
    ]);
    expect(client.manifest.sessionRecords[0]?.title.startsWith('w02-f1-run-1')).toBe(true);
  });

  it('refuses missing/wrong model references before creating a session', () => {
    const missing = fakeServer();
    expect(
      () =>
        new SafeProbeClient({
          baseUrl: BASE,
          password: 'test-password',
          manifest: manifest(),
          model: undefined,
          fetchImpl: missing.fetchImpl
        })
    ).toThrow(/explicit/);
    expect(missing.state.requests).toEqual([]);

    const wrong = fakeServer();
    expect(() =>
      safeClient(wrong.fetchImpl, { providerID: 'opencode', id: 'big-pickle' })
    ).toThrow(/explicit/);
    expect(wrong.state.requests).toEqual([]);
  });

  it('does not create when the Go catalog is not ready', async () => {
    const { state, fetchImpl } = fakeServer();
    state.modelReady = false;
    const client = safeClient(fetchImpl);

    await expect(client.createOwnedSession({ directory: ALPHA })).rejects.toMatchObject({
      code: 'probe_model_not_ready'
    });
    expect(state.requests).toEqual(['GET /api/model']);
    expect(client.manifest.sessions).toEqual([]);
  });

  it('treats malformed model metadata as not ready without creating', async () => {
    const requests: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      return json({
        data: [
          {
            providerID: 'opencode-go',
            id: 'deepseek-v4.1-flash',
            variants: []
          }
        ]
      });
    };
    const client = safeClient(fetchImpl);
    await expect(client.createOwnedSession({ directory: ALPHA })).rejects.toMatchObject({
      code: 'probe_model_not_ready'
    });
    expect(requests).toEqual(['/api/model']);
    expect(client.manifest.sessions).toEqual([]);
  });

  it('refuses non-owned and non-idle sessions before mutating them', async () => {
    const { state, fetchImpl } = fakeServer();
    const client = safeClient(fetchImpl);

    await expect(client.getOwnedSession('ses_other')).rejects.toMatchObject({
      code: 'probe_session_not_owned'
    });
    expect(state.requests).toEqual([]);

    await client.createOwnedSession({ directory: ALPHA });
    state.session = {
      ...(state.session as Record<string, unknown>),
      time: { created: 1, updated: 2, busy: 10, idle: 5 }
    };
    state.requests.length = 0;
    await expect(client.moveOwnedEmptySession('ses_owned', BETA)).rejects.toMatchObject({
      code: 'probe_session_not_idle'
    });
    expect(state.requests.some((request) => request.endsWith('/move'))).toBe(false);

    state.requests.length = 0;
    await expect(client.switchOwnedModel('ses_owned')).rejects.toMatchObject({
      code: 'probe_session_not_idle'
    });
    await expect(client.switchOwnedAgent('ses_owned', 'probe-alpha')).rejects.toMatchObject({
      code: 'probe_session_not_idle'
    });
    expect(state.requests.some((request) => request.endsWith('/model'))).toBe(false);
    expect(state.requests.some((request) => request.endsWith('/agent'))).toBe(false);

    state.session = {
      ...(state.session as Record<string, unknown>),
      time: { created: 1, updated: 1 }
    };
    state.messages = [{ id: 'msg_1', type: 'user' }];
    state.requests.length = 0;
    await expect(client.moveOwnedEmptySession('ses_owned', BETA)).rejects.toMatchObject({
      code: 'probe_session_not_empty'
    });
    expect(state.requests.some((request) => request.endsWith('/move'))).toBe(false);

    state.requests.length = 0;
    await expect(client.switchOwnedModel('ses_owned')).rejects.toMatchObject({
      code: 'probe_session_not_empty'
    });
    await expect(client.switchOwnedAgent('ses_owned', 'probe-alpha')).rejects.toMatchObject({
      code: 'probe_session_not_empty'
    });
    await expect(client.interruptOwnedIdleSession('ses_owned')).rejects.toMatchObject({
      code: 'probe_session_not_empty'
    });
    expect(state.requests.some((request) => request.endsWith('/model'))).toBe(false);
    expect(state.requests.some((request) => request.endsWith('/agent'))).toBe(false);
    expect(state.requests.some((request) => request.endsWith('/interrupt'))).toBe(false);

    state.session = {
      ...(state.session as Record<string, unknown>),
      time: { created: 1, updated: 2, busy: 10, idle: 5 }
    };
    state.messages = [];
    state.requests.length = 0;
    await expect(client.interruptOwnedIdleSession('ses_owned')).rejects.toMatchObject({
      code: 'probe_session_not_idle'
    });
    expect(state.requests.some((request) => request.endsWith('/interrupt'))).toBe(false);
  });

  it('switches only the explicit model and allowed agent, reading state back', async () => {
    const { state, fetchImpl } = fakeServer();
    const client = safeClient(fetchImpl);
    await client.createOwnedSession({ directory: ALPHA });

    const withModel = await client.switchOwnedModel('ses_owned');
    expect(withModel.model).toEqual(W02_PROBE_MODEL);
    await expect(client.switchOwnedAgent('ses_owned', 'probe-beta')).rejects.toMatchObject({
      code: 'probe_agent_not_allowed'
    });
    const withAgent = await client.switchOwnedAgent('ses_owned', 'probe-alpha');
    expect(withAgent.agent).toBe('probe-alpha');
    const interrupted = await client.interruptOwnedIdleSession('ses_owned');
    expect(interrupted).toEqual({ interrupted: false });
    expect(state.requests).toEqual(
      expect.arrayContaining([
        'POST /api/session/ses_owned/model',
        'POST /api/session/ses_owned/agent',
        'POST /api/session/ses_owned/interrupt'
      ])
    );
  });

  it('blocks disallowed paths before calling fetch through the underlying client', async () => {
    const { state, fetchImpl } = fakeServer();
    const client = new OpenCodeHttpClient({
      baseUrl: BASE,
      password: 'test-password',
      fetchImpl,
      requestPolicy: createProbeRequestPolicy(BASE)
    });

    await expect(client.interrupt('ses_owned')).resolves.toBeDefined();
    expect(state.requests).toEqual(['POST /api/session/ses_owned/interrupt']);

    state.requests.length = 0;
    await expect(
      client.subscribeEvents({ types: ['session.moved'] })[Symbol.asyncIterator]().next()
    ).rejects.toMatchObject({ code: 'probe_operation_not_allowed' });
    expect(state.requests).toEqual([]);
  });
});
