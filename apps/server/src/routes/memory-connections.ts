import type { FastifyInstance } from 'fastify';

import type { ManagedMemoryDraft } from '@workbench/catalog';

import { MemoryConnectionError } from '../memory/errors.js';
import type { MemoryConnectionService } from '../memory/connections.js';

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
  app.get('/api/memory-connections', async (request) => ({
    data: await requireService(service).list({ includeArchived: includeArchived(request.query) })
  }));

  app.post('/api/memory-connections', async (request, reply) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['name', 'description', 'ownership']);
    const data = await requireService(service).create(body as unknown as ManagedMemoryDraft);
    reply.code(201);
    return { data };
  });

  app.get('/api/memory-connections/:resourceId', async (request) => ({
    data: await requireService(service).get((request.params as { resourceId?: string }).resourceId ?? '')
  }));

  app.post('/api/memory-connections/:resourceId/archive', async (request) => {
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
