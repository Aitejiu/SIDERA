import type { FastifyReply } from 'fastify';

export interface SseStream {
  readonly closed: boolean;
  send(event: unknown): void;
  heartbeat(): void;
  close(): void;
}

export interface OpenSseOptions {
  readonly keepAliveMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export function openSseStream(reply: FastifyReply, options: OpenSseOptions = {}): SseStream {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...(options.headers ?? {})
  });
  if (typeof raw.flushHeaders === 'function') raw.flushHeaders();

  let closed = false;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const timer = setInterval(() => {
    if (closed) return;
    try {
      raw.write(': heartbeat\n\n');
    } catch {
      // The close handler cleans up broken connections.
    }
  }, keepAliveMs);
  timer.unref?.();

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try {
      if (!raw.writableEnded) raw.end();
    } catch {
      // Ignore end errors on already closed sockets.
    }
  };

  raw.on('close', close);
  raw.on('error', close);

  return {
    get closed(): boolean {
      return closed;
    },
    send(event: unknown): void {
      if (closed || raw.writableEnded) return;
      try {
        raw.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        close();
      }
    },
    heartbeat(): void {
      if (closed || raw.writableEnded) return;
      try {
        raw.write(': heartbeat\n\n');
      } catch {
        close();
      }
    },
    close
  };
}
