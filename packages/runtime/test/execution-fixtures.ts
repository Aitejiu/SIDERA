import type { NativeEvent } from '../src/adapters/opencode/protocol.js';
import {
  createFakeNativeServer,
  type FakeNativeHooks,
  type FakeNativeServer,
  type FakeSpawner
} from './native-fixtures.js';

export interface PromptContext {
  readonly session: Record<string, any>;
  readonly body: { readonly id?: string; readonly text: string };
  readonly emit: (event: Omit<NativeEvent, 'created'> & { created?: number }) => void;
  readonly addMessage: (message: Record<string, any>) => void;
  readonly addPermission: (permission: Record<string, any>) => void;
  readonly assistantMessage: (overrides?: Record<string, any>) => Record<string, any>;
  readonly complete: (outcome?: 'succeeded' | 'failed' | 'interrupted') => void;
}

export interface ExecutionFakeHooks {
  readonly onPrompt?: (context: PromptContext) => void;
  readonly onPermissionReply?: (context: {
    readonly session: Record<string, any>;
    readonly requestId: string;
    readonly body: Record<string, any>;
    readonly emit: (event: Omit<NativeEvent, 'created'> & { created?: number }) => void;
    readonly complete: (outcome?: 'succeeded' | 'failed' | 'interrupted') => void;
  }) => void;
  readonly onInterrupt?: (context: {
    readonly session: Record<string, any>;
    readonly emit: (event: Omit<NativeEvent, 'created'> & { created?: number }) => void;
  }) => boolean | undefined;
  /** Return a Response to override prompt dispatch, or 'throw' for a lost response. */
  readonly beforePrompt?: (
    session: Record<string, any>,
    body: { readonly id?: string; readonly text: string }
  ) => Response | Promise<Response> | 'throw' | undefined;
}

interface Subscriber {
  readonly enqueue: (chunk: string) => void;
  readonly close: () => void;
}

export interface ExecutionFake {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly prompts: Array<{ readonly sessionID: string; readonly body: Record<string, any> }>;
  readonly replies: Array<{ readonly sessionID: string; readonly requestId: string; readonly body: Record<string, any> }>;
  readonly messages: Map<string, Record<string, any>[]>;
  readonly permissions: Map<string, Record<string, any>[]>;
  readonly eventCount: number;
  readonly openSubscribers: number;
  seedMessage(sessionID: string, message: Record<string, any>): void;
  seedPermission(sessionID: string, permission: Record<string, any>): void;
  emit(sessionID: string, event: Omit<NativeEvent, 'created'> & { created?: number }): void;
  closeSubscribers(): void;
}

/**
 * Execution-specific fake on top of the W04A native fixture. It models the
 * persisted inbox, message list, pending permissions, SSE fan-out and the
 * session route/metadata mutation endpoints. No model is called.
 */
export function createExecutionFake(
  base: FakeNativeServer,
  _spawner: FakeSpawner,
  hooks: ExecutionFakeHooks = {}
): ExecutionFake {
  const subscribers = new Set<Subscriber>();
  const messages = new Map<string, Record<string, any>[]>();
  const permissions = new Map<string, Record<string, any>[]>();
  const prompts: Array<{ sessionID: string; body: Record<string, any> }> = [];
  const replies: Array<{ sessionID: string; requestId: string; body: Record<string, any> }> = [];
  let emitted = 0;

  const delegate = base.fetchImpl.bind(base);
  const list = (map: Map<string, Record<string, any>[]>, sessionID: string): Record<string, any>[] => {
    const existing = map.get(sessionID);
    if (existing) return existing;
    const created: Record<string, any>[] = [];
    map.set(sessionID, created);
    return created;
  };

  const emit = (
    sessionID: string,
    event: Omit<NativeEvent, 'created'> & { created?: number }
  ): void => {
    emitted += 1;
    const payload = JSON.stringify({
      ...event,
      created: event.created ?? Date.now(),
      data: { ...(event.data ?? {}), sessionID }
    });
    for (const subscriber of subscribers) {
      subscriber.enqueue(`data: ${payload}\n\n`);
    }
  };

  const sessionFor = (id: string): Record<string, any> | undefined => base.sessions.get(id);

  const assistantMessage = (
    session: Record<string, any>,
    overrides: Record<string, any> = {}
  ): Record<string, any> => ({
    id: `msg_assistant_${Math.random().toString(36).slice(2, 10)}`,
    type: 'assistant',
    time: { created: Date.now(), completed: Date.now() },
    agent: session.agent,
    model: session.model ?? { providerID: 'unknown', id: 'unknown' },
    content: [{ type: 'text', text: 'fixture reply' }],
    finish: 'stop',
    ...overrides
  });

  const complete = (
    sessionID: string,
    outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded'
  ): void => {
    emit(sessionID, {
      type: `session.execution.${outcome}`,
      data: outcome === 'failed' ? { error: { message: 'fixture failure' } } : {}
    });
    emit(sessionID, { type: 'session.idle', data: {} });
  };

  const handleEventStream = (_url: URL): Response => {
    let active: Subscriber | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        const subscriber: Subscriber = {
          enqueue(chunk) {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              closed = true;
              subscribers.delete(subscriber);
            }
          },
          close() {
            if (closed) return;
            closed = true;
            subscribers.delete(subscriber);
            try {
              controller.close();
            } catch {
              // already cancelled
            }
          }
        };
        active = subscriber;
        subscribers.add(subscriber);
      },
      cancel() {
        if (active !== undefined) {
          active.close();
          active = undefined;
        }
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
  };

  const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const isSessionPath = parts[0] === 'api' && parts[1] === 'session' && parts[2] !== undefined;
    const sessionID = isSessionPath ? decodeURIComponent(parts[2]!) : '';
    const session = sessionID === '' ? undefined : sessionFor(sessionID);

    if (method === 'GET' && url.pathname === '/api/event') {
      return handleEventStream(url);
    }

    if (isSessionPath && parts[3] === 'prompt' && method === 'POST') {
      if (!session) return notFound();
      const body = JSON.parse(String(init.body ?? '{}')) as { id?: string; text: string };
      const inputId = body.id ?? `msg_user_${Math.random().toString(36).slice(2, 10)}`;
      const now = Date.now();
      const userMessage = {
        id: inputId,
        sessionID,
        time: { created: now },
        type: 'user',
        payload: { text: body.text },
        delivery: 'queue'
      };
      prompts.push({ sessionID, body: { id: inputId, text: body.text } });
      const override = await hooks.beforePrompt?.(session, body);
      if (override === 'throw') {
        list(messages, sessionID).push(userMessage);
        return Promise.reject(new TypeError('fixture lost prompt response'));
      }
      if (override !== undefined) return override;
      list(messages, sessionID).push(userMessage);
      const context: PromptContext = {
        session,
        body,
        emit: (event) => emit(sessionID, event),
        addMessage: (message) => list(messages, sessionID).push(message),
        addPermission: (permission) => list(permissions, sessionID).push(permission),
        assistantMessage: (overrides = {}) => assistantMessage(session, overrides),
        complete: (outcome = 'succeeded') => complete(sessionID, outcome)
      };
      if (hooks.onPrompt) {
        hooks.onPrompt(context);
      } else {
        const message = context.assistantMessage();
        context.addMessage(message);
        context.emit({
          type: 'session.execution.started',
          data: {}
        });
        context.emit({
          type: 'session.text.started',
          data: { assistantMessageID: message.id, ordinal: 0 }
        });
        context.emit({
          type: 'session.text.delta',
          data: { assistantMessageID: message.id, ordinal: 0, delta: 'hello ' }
        });
        context.emit({
          type: 'session.text.delta',
          data: { assistantMessageID: message.id, ordinal: 0, delta: 'world' }
        });
        context.emit({
          type: 'session.text.ended',
          data: { assistantMessageID: message.id, ordinal: 0, text: 'hello world' }
        });
        context.complete('succeeded');
      }
      return Response.json({
        data: {
          ...userMessage,
          payload: { text: body.text }
        }
      });
    }

    if (isSessionPath && parts[3] === 'message' && method === 'GET') {
      if (!session) return notFound();
      const all = list(messages, sessionID);
      if (parts[4] === undefined) {
        const order = url.searchParams.get('order') ?? 'asc';
        const sorted = [...all].sort((left, right) => {
          const delta = (left.time?.created ?? 0) - (right.time?.created ?? 0);
          return order === 'desc' ? -delta : delta;
        });
        return Response.json({ data: sorted });
      }
      const message = all.find((item) => item.id === decodeURIComponent(parts[4]!));
      return message ? Response.json({ data: message }) : notFound();
    }

    if (isSessionPath && parts[3] === 'permission' && method === 'GET') {
      if (!session) return notFound();
      const all = list(permissions, sessionID);
      if (parts[4] === undefined) return Response.json({ data: all });
      const permission = all.find((item) => item.id === decodeURIComponent(parts[4]!));
      return permission ? Response.json({ data: permission }) : notFound();
    }

    if (
      isSessionPath &&
      parts[3] === 'permission' &&
      parts[4] !== undefined &&
      parts[5] === 'reply' &&
      method === 'POST'
    ) {
      if (!session) return notFound();
      const requestId = decodeURIComponent(parts[4]!);
      const all = list(permissions, sessionID);
      const index = all.findIndex((item) => item.id === requestId);
      if (index < 0) return notFound();
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, any>;
      replies.push({ sessionID, requestId, body });
      all.splice(index, 1);
      emit(sessionID, {
        type: 'permission.replied',
        data: { id: requestId, decision: body.decision }
      });
      hooks.onPermissionReply?.({
        session,
        requestId,
        body,
        emit: (event) => emit(sessionID, event),
        complete: (outcome = 'succeeded') => complete(sessionID, outcome)
      });
      return new Response(null, { status: 204 });
    }

    if (isSessionPath && parts[3] === 'interrupt' && method === 'POST') {
      if (!session) return notFound();
      const interrupted = hooks.onInterrupt
        ? (hooks.onInterrupt({
            session,
            emit: (event) => emit(sessionID, event)
          }) ?? true)
        : (() => {
            emit(sessionID, { type: 'session.execution.interrupted', data: { reason: 'user' } });
            emit(sessionID, { type: 'session.idle', data: {} });
            return true;
          })();
      return Response.json({ interrupted });
    }

    if (isSessionPath && (parts[3] === 'model' || parts[3] === 'agent') && method === 'POST') {
      if (!session) return notFound();
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, any>;
      if (parts[3] === 'model') session.model = body.model;
      else session.agent = body.agent;
      session.time = { ...(session.time ?? {}), updated: Date.now() };
      return new Response(null, { status: 204 });
    }

    if (isSessionPath && parts.length === 3 && method === 'PATCH') {
      if (!session) return notFound();
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, any>;
      if ('metadata' in body) session.metadata = body.metadata;
      if ('title' in body) session.title = body.title;
      session.time = { ...(session.time ?? {}), updated: Date.now() };
      return new Response(null, { status: 204 });
    }

    return delegate(input, init);
  };

  return {
    fetchImpl,
    prompts,
    replies,
    messages,
    permissions,
    get eventCount() {
      return emitted;
    },
    get openSubscribers() {
      return subscribers.size;
    },
    seedMessage(sessionID, message) {
      list(messages, sessionID).push(message);
    },
    seedPermission(sessionID, permission) {
      list(permissions, sessionID).push(permission);
    },
    emit,
    closeSubscribers() {
      for (const subscriber of [...subscribers]) subscriber.close();
    }
  };
}

function notFound(): Response {
  return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
}

export function createExecutionNativeServer(
  root: string,
  spawner: FakeSpawner,
  hooks: FakeNativeHooks & ExecutionFakeHooks = {}
): FakeNativeServer & ExecutionFake {
  const base = createFakeNativeServer(root, spawner, hooks);
  const fake = createExecutionFake(base, spawner, hooks);
  return Object.assign(Object.create(base) as FakeNativeServer & ExecutionFake, fake);
}
