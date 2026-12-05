import type { FastifyInstance } from 'fastify';

import {
  RuntimeModuleError,
  isExecutionPermissionMode,
  type ResolvedExecutionSettings,
  type RuntimeExecutionRequest,
  type RuntimeModule
} from '@workbench/runtime';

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

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requireString(value, field);
}

function assertCreateKeys(body: Record<string, unknown>): void {
  const allowed = new Set([
    'operationId',
    'runtimeId',
    'workspaceDirectory',
    'input',
    'settings',
    'nativeSessionRef'
  ]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
}

function settingsFrom(value: unknown): ResolvedExecutionSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'settings' must be a resolved execution settings object.",
      'invalid_request'
    );
  }
  const settings = value as Record<string, unknown>;
  if (typeof settings.roleRevision !== 'number' || !Number.isInteger(settings.roleRevision)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'settings.roleRevision' must be an integer.",
      'invalid_request'
    );
  }
  if (!Array.isArray(settings.instructions) || !Array.isArray(settings.skills) || !Array.isArray(settings.mcp)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'settings' must include instructions, skills and mcp arrays.",
      'invalid_request'
    );
  }
  if (
    settings.permissionProfile !== undefined &&
    settings.permissionProfile !== 'standard' &&
    settings.permissionProfile !== 'builder_readonly'
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'settings.permissionProfile' must be 'standard' or 'builder_readonly'.",
      'invalid_request'
    );
  }
  if (
    settings.permissionMode !== undefined &&
    !isExecutionPermissionMode(settings.permissionMode)
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'settings.permissionMode' must be one of 'full-access', 'auto', 'accept-edits', 'plan', or 'inherit'.",
      'invalid_request'
    );
  }
  if (settings.model !== undefined) {
    if (typeof settings.model !== 'object' || settings.model === null) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'settings.model' must be an explicit model selection.",
        'invalid_request'
      );
    }
    const model = settings.model as Record<string, unknown>;
    requireString(model.providerId, 'settings.model.providerId');
    requireString(model.modelId, 'settings.model.modelId');
  }
  return settings as unknown as ResolvedExecutionSettings;
}

function nativeSessionRefFrom(
  value: unknown,
  runtimeId: string
): { readonly runtimeId: string; readonly sessionId: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'nativeSessionRef' must be an object.",
      'invalid_request'
    );
  }
  const ref = value as Record<string, unknown>;
  const refRuntimeId = requireString(ref.runtimeId, 'nativeSessionRef.runtimeId');
  if (refRuntimeId !== runtimeId) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'nativeSessionRef.runtimeId' must match the route runtime.",
      'invalid_request'
    );
  }
  return {
    runtimeId: refRuntimeId,
    sessionId: requireString(ref.sessionId, 'nativeSessionRef.sessionId')
  };
}

function integerQuery(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be an integer.`,
      'invalid_request'
    );
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-negative integer.`,
      'invalid_request'
    );
  }
  return parsed;
}

export function registerExecutionRoutes(app: FastifyInstance, runtime: RuntimeModule): void {
  app.post('/api/runtimes/:runtimeId/executions', async (request, reply) => {
    const runtimeId = requireString(
      (request.params as { runtimeId?: string }).runtimeId,
      'runtimeId'
    );
    const body = bodyObject(request.body);
    assertCreateKeys(body);
    const bodyRuntimeId = optionalString(body.runtimeId, 'runtimeId');
    if (bodyRuntimeId !== undefined && bodyRuntimeId !== runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' does not match the route runtime.",
        'invalid_request'
      );
    }
    if (typeof body.input !== 'object' || body.input === null || Array.isArray(body.input)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'input' must be an object with text.",
        'invalid_request'
      );
    }
    const input = body.input as Record<string, unknown>;
    const nativeSessionRef = nativeSessionRefFrom(body.nativeSessionRef, runtimeId);
    const executionRequest: RuntimeExecutionRequest = {
      operationId: requireString(body.operationId, 'operationId'),
      runtimeId,
      workspaceDirectory: requireString(body.workspaceDirectory, 'workspaceDirectory'),
      input: { text: requireString(input.text, 'input.text') },
      settings: settingsFrom(body.settings),
      ...(nativeSessionRef === undefined ? {} : { nativeSessionRef })
    };
    const receipt = await runtime.executions.start(executionRequest);
    reply.code(202);
    return { data: receipt };
  });

  app.get('/api/operations/:operationId', async (request) => ({
    data: await runtime.executions.getOperation(
      requireString((request.params as { operationId?: string }).operationId, 'operationId')
    )
  }));

  app.get('/api/executions/:executionId', async (request) => ({
    data: await runtime.executions.observe(
      requireString((request.params as { executionId?: string }).executionId, 'executionId')
    )
  }));

  app.get('/api/executions/:executionId/events', async (request) => {
    const executionId = requireString(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const query = request.query as Record<string, unknown>;
    const afterSequence = integerQuery(query.afterSequence, 'afterSequence') ?? 0;
    const limit = integerQuery(query.limit, 'limit');
    return {
      data: await runtime.executions.events(executionId, afterSequence, limit)
    };
  });

  app.post('/api/executions/:executionId/interrupt', async (request, reply) => {
    const executionId = requireString(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const body = bodyObject(request.body);
    const stop = await runtime.executions.interrupt(
      executionId,
      requireString(body.operationId, 'operationId')
    );
    reply.code(202);
    return { data: stop };
  });

  app.post('/api/executions/:executionId/approvals/:requestId/reply', async (request, reply) => {
    const executionId = requireString(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const requestId = requireString(
      (request.params as { requestId?: string }).requestId,
      'requestId'
    );
    const body = bodyObject(request.body);
    const decision = requireString(body.decision, 'decision');
    if (decision !== 'once' && decision !== 'always' && decision !== 'reject') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'decision' must be once, always or reject.",
        'invalid_request'
      );
    }
    await runtime.executions.replyApproval(executionId, {
      operationId: requireString(body.operationId, 'operationId'),
      requestId,
      decision,
      ...(body.message === undefined ? {} : { message: requireString(body.message, 'message') })
    });
    reply.code(204);
  });

  app.post('/api/executions/:executionId/recover', async (request) => {
    const executionId = requireString(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (key !== 'operationId' && key !== 'intent') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (body.intent !== 'cancel') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "Only the 'cancel' recovery intent is supported.",
        'invalid_intent'
      );
    }
    return {
      data: await runtime.executions.recoverExecution(executionId, {
        operationId: requireString(body.operationId, 'operationId'),
        intent: 'cancel'
      })
    };
  });

  app.post('/api/executions/:executionId/reconcile', async (request) => ({
    data: await runtime.executions.reconcile(
      requireString((request.params as { executionId?: string }).executionId, 'executionId')
    )
  }));

  app.post('/api/runtimes/:runtimeId/sessions/:sessionId/move', async (request) => {
    const runtimeId = requireString(
      (request.params as { runtimeId?: string }).runtimeId,
      'runtimeId'
    );
    const sessionId = requireString(
      (request.params as { sessionId?: string }).sessionId,
      'sessionId'
    );
    const body = bodyObject(request.body);
    return {
      data: await runtime.executions.moveSession(
        { runtimeId, sessionId },
        requireString(body.directory, 'directory')
      )
    };
  });
}
