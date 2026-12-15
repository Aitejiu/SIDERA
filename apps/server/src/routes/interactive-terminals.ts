import type { ServerResponse } from 'node:http';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  RuntimeModuleError,
  type InteractiveTerminalEvent,
  type RuntimeInteractiveTerminalService,
  type RuntimeModule
} from '@sidera/runtime';

import {
  REMOTE_AUTH_REQUIRED_ERROR,
  getRequestAccessContext,
  isRequestDeviceAuthorized,
  remoteOrLocalBoundaryError,
  trackRemoteDeviceStream
} from '../remote-access/index.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireService(runtime: RuntimeModule): RuntimeInteractiveTerminalService {
  if (!runtime.interactiveTerminals) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Interactive terminal service is not configured on this host.',
      'interactive_terminal_unavailable'
    );
  }
  return runtime.interactiveTerminals;
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Request body must be a JSON object.',
      'invalid_request'
    );
  }
  return body as Record<string, unknown>;
}

function assertAllowedKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowSet.has(key)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a valid UUID string.`,
      'invalid_request'
    );
  }
  return value;
}

function optionalUuid(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requireUuid(value, field);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-empty string.`,
      'invalid_request'
    );
  }
  return value;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a positive integer.`,
      'invalid_request'
    );
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  return value === undefined ? undefined : requirePositiveInt(value, field);
}

function optionalNonNegativeInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-negative integer.`,
      'invalid_request'
    );
  }
  return value;
}

function checkLocalRead(request: FastifyRequest, reply: FastifyReply): boolean {
  const boundary = remoteOrLocalBoundaryError(request);
  if (boundary !== null) {
    reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    return false;
  }
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
  return true;
}

function sendSseEvent(raw: ServerResponse, event: InteractiveTerminalEvent): void {
  raw.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function interactiveTerminalErrorStatus(error: RuntimeModuleError): number | undefined {
  switch (error.reasonCode) {
    case 'interactive_terminal_not_found':
      return 404;
    case 'invalid_terminal_size':
    case 'invalid_keys':
      return 400;
    case 'terminal_control_required':
      return 403;
    case 'terminal_control_held':
    case 'terminal_generation_mismatch':
    case 'terminal_lease_expired':
    case 'terminal_not_live':
    case 'protocol_adapter_no_pty':
    case 'interactive_terminal_backend_unavailable':
    case 'operation_in_progress':
    case 'terminal_operation_ambiguous':
      return 409;
    case 'interactive_terminal_unavailable':
    case 'herdr_core_unavailable':
      return 503;
    default:
      return undefined;
  }
}

export interface InteractiveTerminalStreamController {
  closeStreams(): void;
}

export function registerInteractiveTerminalRoutes(
  app: FastifyInstance,
  runtime: RuntimeModule
): InteractiveTerminalStreamController {
  const activeClosers = new Set<() => void>();
  let closing = false;

  const assertStreamsOpen = (reply?: FastifyReply): void => {
    if (closing) {
      reply?.header('connection', 'close');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive terminal service is closing.',
        'interactive_terminal_unavailable'
      );
    }
  };

  app.post('/api/interactive-terminals', async (request, reply) => {
    const service = requireService(runtime);
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['runtimeId', 'directory', 'cols', 'rows', 'operationId']);
    const cols = optionalPositiveInt(body.cols, 'cols');
    const rows = optionalPositiveInt(body.rows, 'rows');
    const operationId = optionalUuid(body.operationId, 'operationId');
    const created = await service.create({
      runtimeId: requireUuid(body.runtimeId, 'runtimeId'),
      directory: requireString(body.directory, 'directory'),
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
      ...(operationId === undefined ? {} : { operationId })
    });
    reply.code(201);
    return { data: created };
  });

  app.get(
    '/api/interactive-terminals',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!checkLocalRead(request, reply)) return;
      const service = requireService(runtime);
      return { data: await service.list() };
    }
  );

  app.get(
    '/api/interactive-terminals/:terminalId',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!checkLocalRead(request, reply)) return;
      const service = requireService(runtime);
      const terminalId = requireUuid(
        (request.params as { terminalId?: string }).terminalId,
        'terminalId'
      );
      return { data: await service.get(terminalId) };
    }
  );

  app.get(
    '/api/interactive-terminals/:terminalId/screen',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!checkLocalRead(request, reply)) return;
      if (Object.keys((request.query ?? {}) as Record<string, unknown>).length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Passive screen reads do not accept query overrides.',
          'invalid_request'
        );
      }
      const service = requireService(runtime);
      const terminalId = requireUuid(
        (request.params as { terminalId?: string }).terminalId,
        'terminalId'
      );
      return { data: await service.readScreen(terminalId) };
    }
  );

  app.get(
    '/api/interactive-terminals/:terminalId/events',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const boundary = remoteOrLocalBoundaryError(request);
      if (boundary !== null) {
        return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
      }
      assertStreamsOpen(reply);
      const service = requireService(runtime);
      const terminalId = requireUuid(
        (request.params as { terminalId?: string }).terminalId,
        'terminalId'
      );
      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'viewerId') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Unknown query parameter '${key}'.`,
            'invalid_request'
          );
        }
      }
      let viewerId: string | undefined;
      if (query.viewerId !== undefined) {
        viewerId = requireString(query.viewerId, 'viewerId').trim();
      }
      // Verify existence before hijacking so missing terminals return normal HTTP 404.
      await service.get(terminalId);
      assertStreamsOpen(reply);
      if (
        getRequestAccessContext(request)?.authMode === 'paired_device' &&
        !isRequestDeviceAuthorized(request)
      ) {
        return reply.code(401).send(REMOTE_AUTH_REQUIRED_ERROR);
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
      let untrackRemoteStream: () => void = () => undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let resolveDone: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const finish = (): void => {
        if (closed) return;
        closed = true;
        activeClosers.delete(finish);
        if (heartbeat !== undefined) clearInterval(heartbeat);
        unsubscribe();
        untrackRemoteStream();
        try {
          raw.end();
        } catch {
          // already ended
        }
        resolveDone();
      };

      activeClosers.add(finish);
      request.raw.on('close', finish);
      heartbeat = setInterval(() => {
        if (!closed) raw.write(': keep-alive\n\n');
      }, 15_000);
      heartbeat.unref?.();
      if (!closed) {
        untrackRemoteStream = trackRemoteDeviceStream(request, finish);
      }

      try {
        const unsub = await service.subscribe(terminalId, {
          ...(viewerId === undefined ? {} : { viewerId }),
          onEvent: (event) => {
            if (!closed) sendSseEvent(raw, event);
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

  app.post('/api/interactive-terminals/:terminalId/control/acquire', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['viewerId', 'generation', 'expectedLeaseVersion']);
    const expectedLeaseVersion = optionalNonNegativeInt(
      body.expectedLeaseVersion,
      'expectedLeaseVersion'
    );
    return {
      data: await service.acquireControl(terminalId, {
        viewerId: requireString(body.viewerId, 'viewerId'),
        generation: requirePositiveInt(body.generation, 'generation'),
        ...(expectedLeaseVersion === undefined ? {} : { expectedLeaseVersion })
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/control/release', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['viewerId', 'leaseId', 'generation']);
    return {
      data: await service.releaseControl(terminalId, {
        viewerId: requireString(body.viewerId, 'viewerId'),
        leaseId: requireUuid(body.leaseId, 'leaseId'),
        generation: requirePositiveInt(body.generation, 'generation')
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/input', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['generation', 'leaseId', 'viewerId', 'operationId', 'text']);
    if (typeof body.text !== 'string' || body.text.length === 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'text' must be a non-empty string.",
        'invalid_request'
      );
    }
    return {
      data: await service.sendInput(terminalId, {
        generation: requirePositiveInt(body.generation, 'generation'),
        leaseId: requireUuid(body.leaseId, 'leaseId'),
        viewerId: requireString(body.viewerId, 'viewerId'),
        operationId: requireUuid(body.operationId, 'operationId'),
        text: body.text
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/keys', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['generation', 'leaseId', 'viewerId', 'operationId', 'keys']);
    if (
      !Array.isArray(body.keys) ||
      body.keys.length === 0 ||
      body.keys.some((k) => typeof k !== 'string' || k.trim() === '')
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'keys' must be a non-empty array of key names.",
        'invalid_keys'
      );
    }
    return {
      data: await service.sendKeys(terminalId, {
        generation: requirePositiveInt(body.generation, 'generation'),
        leaseId: requireUuid(body.leaseId, 'leaseId'),
        viewerId: requireString(body.viewerId, 'viewerId'),
        operationId: requireUuid(body.operationId, 'operationId'),
        keys: body.keys as string[]
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/interrupt', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['generation', 'leaseId', 'viewerId', 'operationId', 'timeoutSeconds']);
    const timeoutSeconds = body.timeoutSeconds;
    if (
      timeoutSeconds !== undefined &&
      (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'timeoutSeconds' must be a positive number.",
        'invalid_request'
      );
    }
    return {
      data: await service.interrupt(terminalId, {
        generation: requirePositiveInt(body.generation, 'generation'),
        leaseId: requireUuid(body.leaseId, 'leaseId'),
        viewerId: requireString(body.viewerId, 'viewerId'),
        operationId: requireUuid(body.operationId, 'operationId'),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds })
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/resize', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['generation', 'leaseId', 'viewerId', 'operationId', 'cols', 'rows']);
    return {
      data: await service.resize(terminalId, {
        generation: requirePositiveInt(body.generation, 'generation'),
        leaseId: requireUuid(body.leaseId, 'leaseId'),
        viewerId: requireString(body.viewerId, 'viewerId'),
        operationId: requireUuid(body.operationId, 'operationId'),
        cols: requirePositiveInt(body.cols, 'cols'),
        rows: requirePositiveInt(body.rows, 'rows')
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/recreate', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, ['expectedGeneration', 'operationId', 'cols', 'rows']);
    const cols = optionalPositiveInt(body.cols, 'cols');
    const rows = optionalPositiveInt(body.rows, 'rows');
    return {
      data: await service.recreate(terminalId, {
        expectedGeneration: requirePositiveInt(body.expectedGeneration, 'expectedGeneration'),
        operationId: requireUuid(body.operationId, 'operationId'),
        ...(cols === undefined ? {} : { cols }),
        ...(rows === undefined ? {} : { rows })
      })
    };
  });

  app.post('/api/interactive-terminals/:terminalId/close', async (request) => {
    const service = requireService(runtime);
    const terminalId = requireUuid(
      (request.params as { terminalId?: string }).terminalId,
      'terminalId'
    );
    const body = bodyObject(request.body);
    assertAllowedKeys(body, []);
    return { data: await service.closeTerminal(terminalId) };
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
