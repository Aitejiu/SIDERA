import type { FastifyInstance, FastifyRequest } from 'fastify';

import { CliHttpError } from '../cli/auth.js';
import type { UiEventBus } from '../cli/ui-events.js';
import {
  remoteOrLocalBoundaryError,
  trackRemoteDeviceStream
} from '../remote-access/index.js';

export function assertLoopbackRequest(request: FastifyRequest): void {
  const boundary = remoteOrLocalBoundaryError(request, { requireHostHeader: true });
  if (boundary !== null) {
    throw new CliHttpError(boundary.statusCode, boundary.code, boundary.message);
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
    let untrackRemoteStream: () => void = () => undefined;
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
      untrackRemoteStream();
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
    if (!closed) {
      untrackRemoteStream = trackRemoteDeviceStream(request, cleanup);
    }
    await done;
  });
}
