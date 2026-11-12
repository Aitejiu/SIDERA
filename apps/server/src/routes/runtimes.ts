import type { FastifyInstance } from 'fastify';

import { RuntimeModuleError, type RuntimeModule } from '@workbench/runtime';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RuntimeModuleError('runtime_unavailable', 'Request body must be a JSON object.', 'invalid_request');
  }
  return body as Record<string, unknown>;
}

function assertKeys(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (key !== 'executablePath' && key !== 'kind') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
}

export function registerRuntimeRoutes(app: FastifyInstance, runtime: RuntimeModule): void {
  app.get('/api/runtimes', async () => ({
    data: await runtime.installations.list()
  }));

  app.post('/api/runtimes', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body);
    if (typeof body.executablePath !== 'string' || body.executablePath.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'executablePath' must be an absolute path.",
        'invalid_executable_path'
      );
    }
    const installation = await runtime.installations.register({
      executablePath: body.executablePath,
      ...(body.kind === undefined ? {} : { kind: String(body.kind) })
    });
    reply.code(201);
    return { data: installation };
  });

  app.get('/api/runtimes/:runtimeId', async (request) => ({
    data: await runtime.installations.describe((request.params as { runtimeId: string }).runtimeId)
  }));
}

export function runtimeErrorStatus(error: RuntimeModuleError): number {
  switch (error.reasonCode) {
    case 'runtime_not_registered':
    case 'runtime_not_found':
    case 'execution_not_found':
    case 'operation_not_found':
    case 'session_not_found':
    case 'approval_not_found':
      return 404;
    case 'invalid_executable_path':
    case 'invalid_request':
    case 'invalid_runtime_id':
    case 'invalid_input':
    case 'invalid_sequence':
    case 'missing_scope':
    case 'missing_model':
    case 'workspace_not_absolute':
    case 'workspace_unavailable':
    case 'session_scope_mismatch':
    case 'session_directory_mismatch':
      return 400;
    case 'operation_conflict':
    case 'approval_reply_conflict':
    case 'session_busy':
    case 'runtime_capacity':
    case 'interrupt_pending':
    case 'execution_terminal':
    case 'session_route_mismatch':
      return 409;
    default:
      return 503;
  }
}
