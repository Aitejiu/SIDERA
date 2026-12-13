import type { ServerResponse } from 'node:http';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { isLoopbackPeer, localRequestBoundaryError } from '../config.js';
import {
  WORKSPACE_TERMINAL_MAX_COLS,
  WORKSPACE_TERMINAL_MAX_ROWS,
  WORKSPACE_TERMINAL_MAX_TITLE_LENGTH,
  WORKSPACE_TERMINAL_MIN_COLS,
  WORKSPACE_TERMINAL_MIN_ROWS,
  WorkspaceTerminalError,
  type WorkspaceTerminalManager,
  type WorkspaceTerminalStreamEvent
} from '../workspace-terminal/index.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface WorkspaceTerminalStreamController {
  closeStreams(): void;
}

function hasNonEmptyHeader(value: string | string[] | undefined): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.some((entry) => entry.trim() !== '');
  return false;
}

function assertTerminalOwnerRequest(request: FastifyRequest, reply: FastifyReply): boolean {
  const boundary = localRequestBoundaryError({
    hostname: request.hostname,
    origin: request.headers.origin,
    remoteAddress: request.raw.socket.remoteAddress
  });
  if (boundary !== null) {
    reply.code(403).send({ error: boundary.code, message: boundary.message });
    return false;
  }
  if (!isLoopbackPeer(request.ip)) {
    reply.code(403).send({
      error: 'forbidden_peer',
      message: 'Requests are limited to a loopback client address.'
    });
    return false;
  }
  if (
    hasNonEmptyHeader(request.headers['x-sidera-cli-token']) ||
    hasNonEmptyHeader(request.headers.authorization)
  ) {
    reply.code(403).send({
      error: 'terminal_owner_only',
      message: 'Workspace terminals are restricted to the local human owner.'
    });
    return false;
  }
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
  return true;
}

function requireUuidParam(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new WorkspaceTerminalError(400, 'invalid_request', `'${field}' must be a valid UUID.`);
  }
  return value;
}

function requireJsonObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new WorkspaceTerminalError(400, 'invalid_request', 'Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowSet.has(key)) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        `Request contains unknown field '${key}'.`
      );
    }
  }
}

function assertAllowedQueryKeys(
  query: Record<string, unknown>,
  allowed: readonly string[]
): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(query)) {
    if (!allowSet.has(key)) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        `Query contains unknown parameter '${key}'.`
      );
    }
  }
}

function parseOptionalBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new WorkspaceTerminalError(
      400,
      'invalid_terminal_size',
      `'${field}' must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

function parseRequiredBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number
): number {
  const parsed = parseOptionalBoundedInt(value, field, min, max);
  if (parsed === undefined) {
    throw new WorkspaceTerminalError(
      400,
      'invalid_terminal_size',
      `'${field}' is required and must be an integer between ${min} and ${max}.`
    );
  }
  return parsed;
}

function sendSseEvent(raw: ServerResponse, event: WorkspaceTerminalStreamEvent): void {
  raw.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function registerWorkspaceTerminalRoutes(
  app: FastifyInstance,
  manager: WorkspaceTerminalManager
): WorkspaceTerminalStreamController {
  const activeClosers = new Set<() => void>();
  let closing = false;

  app.get(
    '/api/chats/:chatId/terminals',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertTerminalOwnerRequest(request, reply)) return;
      assertAllowedQueryKeys((request.query ?? {}) as Record<string, unknown>, []);
      const chatId = requireUuidParam(
        (request.params as { chatId?: unknown }).chatId,
        'chatId'
      );
      return { data: { items: manager.listForChat(chatId) } };
    }
  );

  app.post('/api/chats/:chatId/terminals', async (request, reply) => {
    if (!assertTerminalOwnerRequest(request, reply)) return;
    if (closing) {
      return reply.code(503).send({
        error: 'terminal_service_closing',
        message: 'Workspace terminal service is shutting down.'
      });
    }
    const chatId = requireUuidParam(
      (request.params as { chatId?: unknown }).chatId,
      'chatId'
    );
    const body = requireJsonObject(request.body ?? {});
    assertAllowedKeys(body, ['cols', 'rows', 'title']);

    const cols = parseOptionalBoundedInt(
      body.cols,
      'cols',
      WORKSPACE_TERMINAL_MIN_COLS,
      WORKSPACE_TERMINAL_MAX_COLS
    );
    const rows = parseOptionalBoundedInt(
      body.rows,
      'rows',
      WORKSPACE_TERMINAL_MIN_ROWS,
      WORKSPACE_TERMINAL_MAX_ROWS
    );
    let title: string | undefined;
    if (body.title !== undefined) {
      if (
        typeof body.title !== 'string' ||
        body.title.trim().length > WORKSPACE_TERMINAL_MAX_TITLE_LENGTH
      ) {
        throw new WorkspaceTerminalError(
          400,
          'invalid_request',
          `'title' must be a string of at most ${WORKSPACE_TERMINAL_MAX_TITLE_LENGTH} characters.`
        );
      }
      title = body.title;
    }

    const created = await manager.create({
      chatId,
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
      ...(title === undefined ? {} : { title })
    });
    reply.code(201);
    return { data: created };
  });

  app.get(
    '/api/workspace-terminals/:terminalId/events',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertTerminalOwnerRequest(request, reply)) return;
      if (closing) {
        reply.header('connection', 'close');
        return reply.code(503).send({
          error: 'terminal_service_closing',
          message: 'Workspace terminal service is shutting down.'
        });
      }

      const terminalId = requireUuidParam(
        (request.params as { terminalId?: unknown }).terminalId,
        'terminalId'
      );
      const query = (request.query ?? {}) as Record<string, unknown>;
      assertAllowedQueryKeys(query, ['afterSeq']);

      let afterSeq = 0;
      if (query.afterSeq !== undefined) {
        if (typeof query.afterSeq !== 'string' || !/^\d+$/.test(query.afterSeq)) {
          throw new WorkspaceTerminalError(
            400,
            'invalid_request',
            "'afterSeq' must be a non-negative integer."
          );
        }
        afterSeq = Number(query.afterSeq);
        if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
          throw new WorkspaceTerminalError(
            400,
            'invalid_request',
            "'afterSeq' must be a non-negative integer."
          );
        }
      }
      // Honor standard SSE Last-Event-ID header on EventSource auto-reconnect.
      const lastEventIdHeader = request.headers['last-event-id'];
      const rawLastEventId =
        typeof lastEventIdHeader === 'string' ? lastEventIdHeader.trim() : undefined;
      if (rawLastEventId !== undefined && /^\d+$/.test(rawLastEventId)) {
        const parsedLastId = Number(rawLastEventId);
        if (Number.isSafeInteger(parsedLastId) && parsedLastId > afterSeq) {
          afterSeq = parsedLastId;
        }
      }

      // Verify terminal exists before hijacking so 404 returns a normal JSON error.
      manager.get(terminalId);

      if (closing) {
        reply.header('connection', 'close');
        return reply.code(503).send({
          error: 'terminal_service_closing',
          message: 'Workspace terminal service is shutting down.'
        });
      }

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

      const finish = (): void => {
        if (closed) return;
        closed = true;
        activeClosers.delete(finish);
        if (heartbeat !== undefined) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        unsubscribe();
        try {
          if (!raw.writableEnded) {
            raw.end();
          }
        } catch {
          // Already ended.
        }
        resolveDone();
      };

      activeClosers.add(finish);
      request.raw.on('close', finish);
      request.raw.on('aborted', finish);

      heartbeat = setInterval(() => {
        if (closed || raw.writableEnded) {
          finish();
          return;
        }
        raw.write(': keepalive\n\n');
      }, 15_000);
      heartbeat.unref?.();

      try {
        const unsub = manager.subscribe(terminalId, afterSeq, {
          onEvent: (event) => {
            if (!closed && !raw.writableEnded) {
              sendSseEvent(raw, event);
            }
          },
          onClose: finish
        });
        if (closed) {
          unsub();
        } else {
          unsubscribe = unsub;
        }
      } catch {
        finish();
      }

      await done;
    }
  );

  app.post('/api/workspace-terminals/:terminalId/input', async (request, reply) => {
    if (!assertTerminalOwnerRequest(request, reply)) return;
    const terminalId = requireUuidParam(
      (request.params as { terminalId?: unknown }).terminalId,
      'terminalId'
    );
    const body = requireJsonObject(request.body);
    assertAllowedKeys(body, ['data', 'repairBracketedPaste']);
    if (typeof body.data !== 'string') {
      throw new WorkspaceTerminalError(400, 'invalid_request', "'data' must be a string.");
    }
    if (
      body.repairBracketedPaste !== undefined &&
      typeof body.repairBracketedPaste !== 'boolean'
    ) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        "'repairBracketedPaste' must be a boolean."
      );
    }
    if (body.data.length === 0 && body.repairBracketedPaste !== true) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        "'data' must be a non-empty string."
      );
    }

    manager.writeInput(terminalId, body.data, {
      ...(body.repairBracketedPaste === undefined
        ? {}
        : { repairBracketedPaste: body.repairBracketedPaste })
    });
    return { data: { accepted: true } };
  });

  app.post('/api/workspace-terminals/:terminalId/resize', async (request, reply) => {
    if (!assertTerminalOwnerRequest(request, reply)) return;
    const terminalId = requireUuidParam(
      (request.params as { terminalId?: unknown }).terminalId,
      'terminalId'
    );
    const body = requireJsonObject(request.body);
    assertAllowedKeys(body, ['cols', 'rows']);
    const cols = parseRequiredBoundedInt(
      body.cols,
      'cols',
      WORKSPACE_TERMINAL_MIN_COLS,
      WORKSPACE_TERMINAL_MAX_COLS
    );
    const rows = parseRequiredBoundedInt(
      body.rows,
      'rows',
      WORKSPACE_TERMINAL_MIN_ROWS,
      WORKSPACE_TERMINAL_MAX_ROWS
    );
    return { data: manager.resize(terminalId, cols, rows) };
  });

  app.delete('/api/workspace-terminals/:terminalId', async (request, reply) => {
    if (!assertTerminalOwnerRequest(request, reply)) return;
    const terminalId = requireUuidParam(
      (request.params as { terminalId?: unknown }).terminalId,
      'terminalId'
    );
    return { data: await manager.closeTerminal(terminalId) };
  });

  return {
    closeStreams(): void {
      closing = true;
      for (const close of [...activeClosers]) {
        close();
      }
    }
  };
}
