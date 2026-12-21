import type { FastifyReply } from 'fastify';
import { openSseStream, type SseStream } from './sse.js';

export type UiEventType =
  | 'chats.changed'
  | 'chat.metadata_updated'
  | 'catalog.changed'
  | 'chat.unread'
  | 'ui.open_chat'
  | 'task_space.updated'
  | 'runtimes.updates_changed'
  | 'runtimes.usage_updated';

export interface UiEventBus {
  publish(type: UiEventType, payload?: Record<string, unknown>): void;
  subscribe(reply: FastifyReply): SseStream;
  dispose(): void;
}

export function isUiClientRequest(request: {
  readonly headers: Record<string, unknown>;
}): boolean {
  for (const [key, rawValue] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() !== 'x-sidera-client') continue;
    const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof value === 'string' && value.trim().toLowerCase() === 'ui') {
      return true;
    }
  }
  return false;
}

export function wrapUiData<T>(
  data: T,
  extra?: Record<string, unknown>
): { readonly ok: true; readonly data: T } & Record<string, unknown> {
  return {
    ok: true,
    data,
    ...(extra ?? {})
  };
}

export function createUiEventBus(): UiEventBus {
  const clients = new Set<SseStream>();
  let seq = 0;

  const prune = (): void => {
    for (const client of [...clients]) {
      if (client.closed) clients.delete(client);
    }
  };

  return {
    publish(type: UiEventType, payload: Record<string, unknown> = {}): void {
      prune();
      seq += 1;
      const event = {
        type,
        timestamp: new Date().toISOString(),
        ...payload
      };
      for (const client of [...clients]) {
        if (client.closed) {
          clients.delete(client);
          continue;
        }
        client.send(event, { event: type, id: seq });
      }
    },

    subscribe(reply: FastifyReply): SseStream {
      const stream = openSseStream(reply);
      clients.add(stream);
      const cleanup = (): void => {
        clients.delete(stream);
      };
      reply.raw.once('close', cleanup);
      if (stream.closed) cleanup();
      return stream;
    },

    dispose(): void {
      for (const client of [...clients]) {
        try {
          client.close();
        } catch {
          // Best-effort SSE cleanup.
        }
      }
      clients.clear();
    }
  };
}
