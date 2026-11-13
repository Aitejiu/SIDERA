import type { NativeEvent } from '../src/adapters/opencode/protocol.js';
import {
  createFakeNativeServer,
  type FakeNativeHooks,
  type FakeNativeServer,
  type FakeSpawner
} from './native-fixtures.js';

export interface PromptContext {
  readonly session: Record<string, any>;
  readonly body: { readonly id?: string; readonly text: string; readonly delivery?: string };
  readonly emit: (event: Omit<NativeEvent, 'created'> & { created?: number }) => void;
  readonly started: () => void;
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
  /** Called after the Native admission returns the original resumed user. */
  readonly onRecoveryWake?: (context: {
    readonly session: Record<string, any>;
    readonly body: { readonly id: string; readonly text: string };
    readonly emit: (event: Omit<NativeEvent, 'created'> & { created?: number }) => void;
    readonly started: () => void;
    readonly complete: (outcome?: 'succeeded' | 'failed' | 'interrupted') => void;
  }) => void;
  /** Lose the HTTP response after an idempotent recovery admission. */
  readonly recoveryPromptResponse?: 'throw' | 'hang';
  /** Hold the interrupt HTTP response after its terminal was observed. */
  readonly interruptResponse?: 'hang';
  /** Override a Session PATCH, or 'throw' for a lost transport response. */
  readonly beforeSessionPatch?: (
    session: Record<string, any>,
    body: Record<string, any>
  ) => Response | 'throw' | undefined;
  /** Return a Response to override prompt dispatch, or 'throw' for a lost response. */
  readonly beforePrompt?: (
    session: Record<string, any>,
    body: { readonly id?: string; readonly text: string; readonly delivery?: string }
  ) => Response | Promise<Response> | 'throw' | undefined;
  /** Simulate an Inbox response that does not echo the requested input/session. */
  readonly promptResponseId?: (inputId: string) => string;
  /** Keep headers open but do not emit server.connected. */
  readonly suppressConnected?: boolean;
}

interface Subscriber {
  readonly enqueue: (chunk: string) => void;
  readonly close: () => void;
  readonly error: (reason?: unknown) => void;
}

export interface ExecutionFake {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly prompts: Array<{ readonly sessionID: string; readonly body: Record<string, any> }>;
  readonly promptRejections: string[];
  readonly replies: Array<{ readonly sessionID: string; readonly requestId: string; readonly body: Record<string, any> }>;
  readonly messages: Map<string, Record<string, any>[]>;
  readonly permissions: Map<string, Record<string, any>[]>;
  readonly inbox: Map<string, Record<string, any>[]>;
  readonly sessionPatches: Array<{ readonly sessionID: string; readonly body: Record<string, any> }>;
  readonly eventCount: number;
  readonly events: ReadonlyArray<{ readonly type: string; readonly created: number }>;
  readonly openSubscribers: number;
  readonly hangingRecoveryPrompts: number;
  readonly hangingInterrupts: number;
  releaseInterruptResponses(): void;
  seedMessage(sessionID: string, message: Record<string, any>): void;
  seedPermission(sessionID: string, permission: Record<string, any>): void;
  seedInbox(sessionID: string, item: Record<string, any>): void;
  emit(sessionID: string, event: Omit<NativeEvent, 'created'> & { created?: number }): void;
  emitRaw(event: Record<string, unknown>): void;
  closeSubscribers(): void;
  errorSubscribers(reason?: unknown): void;
}

const MESSAGE_ID = /^msg_[0-9A-Za-z]{26}$/;

/**
 * Execution-specific fake on top of the W04A native fixture. It validates the
 * installed message schema/queue delivery, models paginated messages, pending
 * permissions, durable execution events and SSE server.connected. No model is
 * called.
 */
export function createExecutionFake(
  base: FakeNativeServer,
  _spawner: FakeSpawner,
  hooks: ExecutionFakeHooks = {}
): ExecutionFake {
  const subscribers = new Set<Subscriber>();
  const messages = new Map<string, Record<string, any>[]>();
  const permissions = new Map<string, Record<string, any>[]>();
  const inbox = new Map<string, Record<string, any>[]>();
  const sessionPatches: Array<{ sessionID: string; body: Record<string, any> }> = [];
  const prompts: Array<{ sessionID: string; body: Record<string, any> }> = [];
  const promptRejections: string[] = [];
  const replies: Array<{ sessionID: string; requestId: string; body: Record<string, any> }> = [];
  const durableSeq = new Map<string, number>();
  const lastMessageId = new Map<string, string>();
  const emittedEvents: Array<{ type: string; created: number }> = [];
  let hangingRecoveryPrompts = 0;
  let hangingInterrupts = 0;
  let releaseInterruptsResolve: () => void = () => undefined;
  const interruptRelease = new Promise<void>((resolve) => {
    releaseInterruptsResolve = resolve;
  });
  let emitted = 0;

  const delegate = base.fetchImpl.bind(base);
  const list = (map: Map<string, Record<string, any>[]>, sessionID: string): Record<string, any>[] => {
    const existing = map.get(sessionID);
    if (existing) return existing;
    const created: Record<string, any>[] = [];
    map.set(sessionID, created);
    return created;
  };

  const nextSeq = (sessionID: string): number => {
    const next = (durableSeq.get(sessionID) ?? 0) + 1;
    durableSeq.set(sessionID, next);
    return next;
  };

  const durable = (sessionID: string) => ({
    aggregateID: `session:${sessionID}`,
    seq: nextSeq(sessionID),
    version: 1
  });

  const emit = (
    sessionID: string,
    event: Omit<NativeEvent, 'created'> & { created?: number }
  ): void => {
    emitted += 1;
    const created = event.created ?? Date.now();
    emittedEvents.push({ type: event.type, created });
    const session = base.sessions.get(sessionID);
    // v2.2.7 projects the durable session state in the event transaction,
    // before notifying subscribers. There is no required independent idle frame.
    if (session && event.type === 'session.execution.started') {
      session.time = {
        ...(session.time ?? { created }),
        updated: created,
        busy: created
      };
    } else if (session && event.type.startsWith('session.execution.')) {
      const outcome =
        event.type === 'session.execution.succeeded'
          ? 'succeeded'
          : event.type === 'session.execution.failed'
            ? 'failed'
            : event.type === 'session.execution.interrupted'
              ? 'interrupted'
              : undefined;
      const reason = (event.data as Record<string, unknown> | undefined)?.reason;
      if (outcome && !(outcome === 'interrupted' && reason === 'shutdown')) {
        const previousIdle = session.time?.idle ?? 0;
        session.time = {
          ...(session.time ?? { created }),
          updated: created,
          idle: Math.max(created, previousIdle + 1)
        };
        session.outcome = outcome;
      }
    }
    const payload = JSON.stringify({
      ...event,
      created,
      data: { ...(event.data ?? {}), sessionID }
    });
    for (const subscriber of subscribers) {
      subscriber.enqueue(`data: ${payload}\n\n`);
    }
  };

  const emitStarted = (sessionID: string): void => {
    emit(sessionID, {
      type: 'session.execution.started',
      data: {},
      durable: durable(sessionID)
    });
  };

  const emitTerminal = (
    sessionID: string,
    outcome: 'succeeded' | 'failed' | 'interrupted'
  ): void => {
    emit(sessionID, {
      type: `session.execution.${outcome}`,
      data:
        outcome === 'failed'
          ? { error: { message: 'fixture failure' } }
          : outcome === 'interrupted'
            ? { reason: 'user' }
            : {},
      durable: durable(sessionID)
    });
  };

  const complete = (
    sessionID: string,
    outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded',
    emitStart = true
  ): void => {
    if (emitStart) emitStarted(sessionID);
    emitTerminal(sessionID, outcome);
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

  const handleEventStream = (): Response => {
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
          },
          error(reason) {
            if (closed) return;
            closed = true;
            subscribers.delete(subscriber);
            try {
              controller.error(reason ?? new Error('fixture SSE failure'));
            } catch {
              // already cancelled
            }
          }
        };
        active = subscriber;
        subscribers.add(subscriber);
        if (hooks.suppressConnected !== true) {
          subscriber.enqueue(
            `data: ${JSON.stringify({
              id: 'evt_connected',
              type: 'server.connected',
              created: Date.now(),
              data: {}
            })}\n\n`
          );
        }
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
      return handleEventStream();
    }

    if (isSessionPath && parts[3] === 'prompt' && method === 'POST') {
      if (!session) return notFound();
      const body = JSON.parse(String(init.body ?? '{}')) as {
        id?: string;
        text?: string;
        delivery?: string;
      };
      if (typeof body.id !== 'string' || !MESSAGE_ID.test(body.id)) {
        promptRejections.push(`invalid_message_id:${String(body.id)}`);
        return invalidRequest('message id must be msg_ + 26 native characters');
      }
      const existingUser = list(messages, sessionID).find(
        (message) => message.id === body.id && message.type === 'user'
      );
      if (existingUser !== undefined && body.resume === true) {
        prompts.push({ sessionID, body: { ...body } });
        let startedEmitted = false;
        hooks.onRecoveryWake?.({
          session,
          body: { id: body.id, text: body.text ?? '' },
          emit: (event) => emit(sessionID, event),
          started: () => {
            if (startedEmitted) return;
            startedEmitted = true;
            emitStarted(sessionID);
          },
          complete: (outcome = 'interrupted') => {
            const emitStart = !startedEmitted;
            startedEmitted = true;
            complete(sessionID, outcome, emitStart);
          }
        });
        if (hooks.recoveryPromptResponse === 'throw') {
          return Promise.reject(new TypeError('fixture lost recovery admission response'));
        }
        if (hooks.recoveryPromptResponse === 'hang') {
          hangingRecoveryPrompts += 1;
          await new Promise<never>((_resolve, reject) => {
            const abort = (): void => {
              hangingRecoveryPrompts -= 1;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            };
            if (init.signal?.aborted) {
              abort();
              return;
            }
            init.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return Response.json({ data: existingUser });
      }
      if (lastMessageId.has(sessionID) && body.id <= lastMessageId.get(sessionID)!) {
        promptRejections.push(`non_ascending:${body.id}`);
        return invalidRequest('message id must be ascending');
      }
      if (body.delivery !== 'queue') {
        promptRejections.push(`delivery:${String(body.delivery)}`);
        return invalidRequest("delivery must be 'queue'");
      }
      if (typeof body.text !== 'string' || body.text.trim() === '') {
        promptRejections.push('text');
        return invalidRequest('text is required');
      }
      lastMessageId.set(sessionID, body.id);
      const now = Date.now();
      const userMessage = {
        id: body.id,
        sessionID,
        time: { created: now },
        type: 'user',
        payload: { text: body.text },
        delivery: 'queue'
      };
      prompts.push({ sessionID, body: { ...body } });
      list(messages, sessionID).push(userMessage);
      session.time = { created: session.time?.created ?? now, updated: now, busy: now };
      const override = await hooks.beforePrompt?.(session, body);
      if (override === 'throw') {
        return Promise.reject(new TypeError('fixture lost prompt response'));
      }
      if (override !== undefined) return override;
      let startedEmitted = false;
      const context: PromptContext = {
        session,
        body: { ...body, id: body.id, text: body.text },
        emit: (event) => emit(sessionID, event),
        started: () => {
          if (startedEmitted) return;
          startedEmitted = true;
          emitStarted(sessionID);
        },
        addMessage: (message) => list(messages, sessionID).push(message),
        addPermission: (permission) => list(permissions, sessionID).push(permission),
        assistantMessage: (overrides = {}) => assistantMessage(session, overrides),
        complete: (outcome = 'succeeded') => {
          const emitStart = !startedEmitted;
          startedEmitted = true;
          complete(sessionID, outcome, emitStart);
        }
      };
      if (hooks.onPrompt) {
        hooks.onPrompt(context);
      } else {
        const message = context.assistantMessage();
        context.addMessage(message);
        context.started();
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
      const responseId = hooks.promptResponseId?.(body.id) ?? body.id;
      return Response.json({
        data: { ...userMessage, id: responseId, payload: { text: body.text } }
      });
    }

    if (isSessionPath && parts[3] === 'message' && method === 'GET') {
      if (!session) return notFound();
      const all = list(messages, sessionID);
      if (parts[4] === undefined) {
        const order = url.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
        const limitRaw = Number(url.searchParams.get('limit') ?? '100');
        const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 100;
        const cursor = url.searchParams.get('cursor') ?? '';
        const [offsetPart, cursorOrder] = cursor.startsWith('offset:')
          ? cursor.slice(7).split(':')
          : ['0', undefined];
        const effectiveOrder = cursorOrder === 'desc' || cursorOrder === 'asc'
          ? cursorOrder
          : order;
        const offset = Number(offsetPart);
        // Native pagination follows stored message seq, not time.created.
        // The fake's list order is its insertion/storage order.
        const sorted = effectiveOrder === 'desc' ? [...all].reverse() : [...all];
        const start = Number.isInteger(offset) && offset >= 0 ? offset : 0;
        const page = sorted.slice(start, start + limit);
        const next =
          start + page.length < sorted.length
            ? `offset:${start + page.length}:${effectiveOrder}`
            : null;
        const previous =
          start > 0 ? `offset:${Math.max(0, start - limit)}:${effectiveOrder}` : null;
        return Response.json({ data: page, cursor: { previous, next } });
      }
      const message = all.find((item) => item.id === decodeURIComponent(parts[4]!));
      return message ? Response.json({ data: message }) : notFound();
    }

    if (isSessionPath && parts[3] === 'inbox' && method === 'GET') {
      if (!session) return notFound();
      return Response.json({ data: list(inbox, sessionID) });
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
        data: { requestID: requestId, reply: body.decision }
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
            emitStarted(sessionID);
            emitTerminal(sessionID, 'interrupted');
            return true;
          })();
      if (hooks.interruptResponse === 'hang') {
        hangingInterrupts += 1;
        await interruptRelease;
        hangingInterrupts -= 1;
      }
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
      sessionPatches.push({ sessionID, body });
      const hooked = hooks.beforeSessionPatch?.(session, body);
      if (hooked === 'throw') throw new TypeError('fixture lost session patch response');
      if (hooked !== undefined) return hooked;
      if ('metadata' in body) session.metadata = body.metadata;
      if ('title' in body) session.title = body.title;
      if ('permissions' in body) session.permissions = body.permissions;
      session.time = { ...(session.time ?? {}), updated: Date.now() };
      return new Response(null, { status: 204 });
    }

    return delegate(input, init);
  };

  return {
    fetchImpl,
    prompts,
    promptRejections,
    replies,
    messages,
    permissions,
    inbox,
    sessionPatches,
    get eventCount() {
      return emitted;
    },
    get events() {
      return emittedEvents;
    },
    get openSubscribers() {
      return subscribers.size;
    },
    get hangingRecoveryPrompts() {
      return hangingRecoveryPrompts;
    },
    get hangingInterrupts() {
      return hangingInterrupts;
    },
    releaseInterruptResponses() {
      releaseInterruptsResolve();
    },
    seedMessage(sessionID, message) {
      list(messages, sessionID).push(message);
    },
    seedPermission(sessionID, permission) {
      list(permissions, sessionID).push(permission);
    },
    seedInbox(sessionID, item) {
      list(inbox, sessionID).push(item);
    },
    emit,
    emitRaw(event) {
      emitted += 1;
      const payload = JSON.stringify({ created: Date.now(), ...event });
      for (const subscriber of subscribers) subscriber.enqueue(`data: ${payload}\n\n`);
    },
    closeSubscribers() {
      for (const subscriber of [...subscribers]) subscriber.close();
    },
    errorSubscribers(reason) {
      for (const subscriber of [...subscribers]) subscriber.error(reason);
    }
  };
}

function notFound(): Response {
  return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
}

function invalidRequest(message: string): Response {
  return Response.json({ _tag: 'InvalidRequest', message }, { status: 400 });
}

export function createExecutionNativeServer(
  root: string,
  spawner: FakeSpawner,
  hooks: FakeNativeHooks & ExecutionFakeHooks = {}
): FakeNativeServer & ExecutionFake {
  const base = createFakeNativeServer(root, spawner, hooks);
  const fake = createExecutionFake(base, spawner, hooks);
  return Object.defineProperties(
    Object.create(base) as FakeNativeServer & ExecutionFake,
    Object.getOwnPropertyDescriptors(fake)
  );
}
