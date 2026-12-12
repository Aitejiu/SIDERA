import type { FastifyInstance, FastifyRequest } from 'fastify';

import { CliHttpError } from '../cli/auth.js';
import type { UiEventBus } from '../cli/ui-events.js';

const LOOPBACK_REMOTE = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function assertLoopbackRequest(request: FastifyRequest): void {
  const remote = request.socket?.remoteAddress;
  if (typeof remote === 'string' && remote !== '' && !LOOPBACK_REMOTE.has(remote)) {
    throw new CliHttpError(
      403,
      'cli_loopback_required',
      'Loopback peer address is required.'
    );
  }
  const host = request.headers.host;
  if (typeof host === 'string' && host.trim() !== '' && !LOOPBACK_HOST.test(host.trim())) {
    throw new CliHttpError(403, 'cli_loopback_required', 'Loopback Host header is required.');
  }
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin.trim() !== '') {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new CliHttpError(403, 'cli_loopback_required', 'Invalid Origin header.');
    }
    const h = parsed.hostname.toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
      throw new CliHttpError(403, 'cli_loopback_required', 'Non-loopback Origin is forbidden.');
    }
  }
}

export function registerUiEventRoutes(app: FastifyInstance, uiEvents: UiEventBus): void {
  app.get('/api/ui-events', async (request, reply) => {
    assertLoopbackRequest(request);
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      pragma: 'no-cache',
      connection: 'keep-alive'
    });

    let closed = false;
    let unsubscribe: () => void = () => undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      unsubscribe();
      if (!raw.writableEnded) {
        raw.end();
      }
      resolveDone();
    };

    raw.write('retry: 3000\n\n: connected\n\n');
    unsubscribe = uiEvents.subscribe((event) => {
      if (closed || raw.writableEnded) return;
      raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }, cleanup);

    heartbeat = setInterval(() => {
      if (closed || raw.writableEnded) {
        cleanup();
        return;
      }
      raw.write(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on('close', cleanup);
    request.raw.on('aborted', cleanup);
    await done;
  });
}
