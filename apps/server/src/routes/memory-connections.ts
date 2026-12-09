import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { ManagedMemoryDraft } from '@sidera/catalog';

import { isLoopbackPeer, localRequestBoundaryError } from '../config.js';
import { MemoryConnectionError } from '../memory/errors.js';
import type { MemoryConnectionService } from '../memory/connections.js';

function assertLocalBoundary(request: FastifyRequest, reply: FastifyReply): boolean {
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
  reply.header('cache-control', 'no-store');
  return true;
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MemoryConnectionError('memory_connection_invalid', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}
function checkKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new MemoryConnectionError('memory_connection_invalid', `Request contains unknown field '${key}'.`);
    }
  }
}
function textField(
  value: unknown,
  field: string,
  maxLength: number
): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new MemoryConnectionError(
      'memory_connection_invalid',
      `'${field}' must be a non-empty string of at most ${maxLength} characters.`
    );
  }
  return value.trim();
}

function rawTextField(
  value: unknown,
  field: string,
  maxLength: number
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new MemoryConnectionError(
      'memory_connection_invalid',
      `'${field}' must be a non-empty string of at most ${maxLength} characters.`
    );
  }
  return value;
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new MemoryConnectionError('memory_connection_invalid', "'expectedRevision' must be a positive integer.");
  }
  return value;
}
function includeArchived(query: unknown): boolean | undefined {
  if (typeof query !== 'object' || query === null) return undefined;
  const raw = (query as Record<string, unknown>).includeArchived;
  if (raw === undefined) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new MemoryConnectionError('memory_connection_invalid', "'includeArchived' must be true or false.");
}
function requireService(service: MemoryConnectionService | undefined): MemoryConnectionService {
  if (service === undefined) {
    throw new MemoryConnectionError('memory_host_unavailable', 'Managed memory is unavailable on this host.');
  }
  return service;
}

export function registerMemoryConnectionRoutes(
  app: FastifyInstance,
  service: MemoryConnectionService | undefined
): void {
  app.get('/api/memory-connections', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    return {
      data: await requireService(service).list({
        includeArchived: includeArchived(request.query)
      })
    };
  });

  app.post('/api/memory-connections', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    const body = bodyObject(request.body);
    checkKeys(body, ['name', 'description', 'ownership']);
    const data = await requireService(service).create(body as unknown as ManagedMemoryDraft);
    reply.code(201);
    return { data };
  });

  app.get('/api/memory-connections/:resourceId', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    return {
      data: await requireService(service).get(
        (request.params as { resourceId?: string }).resourceId ?? ''
      )
    };
  });

  app.get('/api/memory-connections/:resourceId/items', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    return {
      data: await requireService(service).items(
        (request.params as { resourceId?: string }).resourceId ?? ''
      )
    };
  });

  app.post('/api/memory-connections/:resourceId/items', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    const body = bodyObject(request.body);
    checkKeys(body, ['entityName', 'entityType', 'observation']);
    const entityName = textField(body.entityName, 'entityName', 200);
    const observation = textField(body.observation, 'observation', 4_000);
    const entityType =
      body.entityType === undefined
        ? undefined
        : textField(body.entityType, 'entityType', 100);
    return {
      data: await requireService(service).addItem(
        (request.params as { resourceId?: string }).resourceId ?? '',
        {
          entityName,
          ...(entityType === undefined ? {} : { entityType }),
          observation
        }
      )
    };
  });

  app.post('/api/memory-connections/:resourceId/items/delete', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    const body = bodyObject(request.body);
    checkKeys(body, ['entityName', 'observation']);
    const entityName = rawTextField(body.entityName, 'entityName', 65_536);
    const observation =
      body.observation === undefined
        ? undefined
        : rawTextField(body.observation, 'observation', 65_536);
    return {
      data: await requireService(service).deleteItem(
        (request.params as { resourceId?: string }).resourceId ?? '',
        {
          entityName,
          ...(observation === undefined ? {} : { observation })
        }
      )
    };
  });

  app.post('/api/memory-connections/:resourceId/archive', async (request, reply) => {
    if (!assertLocalBoundary(request, reply)) return;
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedRevision']);
    return {
      data: await requireService(service).archive(
        (request.params as { resourceId?: string }).resourceId ?? '',
        revision(body.expectedRevision)
      )
    };
  });
}
