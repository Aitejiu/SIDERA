import type { FastifyInstance } from 'fastify';

import type { LoginHostLauncher } from '../login-host.js';

import {
  RuntimeModuleError,
  type RuntimeModule,
  type RuntimeNativeStatus,
  type RuntimePermissionRule
} from '@workbench/runtime';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RuntimeModuleError('runtime_unavailable', 'Request body must be a JSON object.', 'invalid_request');
  }
  return body as Record<string, unknown>;
}

function loginEligible(status: RuntimeNativeStatus): boolean {
  if (status.login === undefined) return false;
  const auth = status.auth?.status;
  if (auth === 'absent' || auth === 'invalid') return true;
  // A supported adapter with no local store yet omits provider-scoped auth
  // when no provider was requested. That is an initialization state, not an
  // unknown account; unknown/unreadable stores still never launch.
  return (
    status.nativeStore?.status === 'missing' &&
    (auth === undefined || auth === 'unknown')
  );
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

export function registerRuntimeRoutes(
  app: FastifyInstance,
  runtime: RuntimeModule,
  loginHost: LoginHostLauncher
): void {
  app.get('/api/runtimes', async () => ({
    data: await runtime.installations.list()
  }));

  // Companion read-only discovery route. It accepts no caller-supplied search
  // path or executable, does not probe versions, and never registers anything.
  app.get('/api/runtime-discovery', async () => ({
    data: await runtime.discovery.discover()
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

  app.get('/api/runtimes/:runtimeId/auth-status', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError('runtime_unavailable', 'A runtime id is required.', 'invalid_request');
    }
    const rawProvider = (request.query as { providerId?: unknown } | undefined)?.providerId;
    if (rawProvider !== undefined && typeof rawProvider !== 'string') {
      throw new RuntimeModuleError('runtime_unavailable', "'providerId' must be a string.", 'invalid_request');
    }
    const status = await runtime.nativeStatus.inspect({
      runtimeId,
      ...(typeof rawProvider === 'string' && rawProvider.trim() !== ''
        ? { providerId: rawProvider.trim() }
        : {})
    });
    const providerId = typeof rawProvider === 'string' && rawProvider.trim() !== ''
      ? rawProvider.trim()
      : undefined;
    let planAvailable = false;
    let planReason: string | undefined;
    if (loginEligible(status)) {
      if (runtime.nativeStatus.planLogin === undefined) {
        planReason = 'native_login_plan_unavailable';
      } else {
        try {
          await runtime.nativeStatus.planLogin({ runtimeId, ...(providerId === undefined ? {} : { providerId }) });
          planAvailable = true;
        } catch (error) {
          planReason = error instanceof RuntimeModuleError
            ? error.reasonCode ?? 'native_login_plan_unavailable'
            : 'native_login_plan_unavailable';
        }
      }
    }
    return {
      data: {
        ...status,
        ...(status.login === undefined
          ? {}
          : {
              loginAction: {
                available: loginHost.available && planAvailable,
                label: loginHost.label,
                ...(planReason === undefined
                  ? loginHost.available
                    ? {}
                    : { reasonCode: 'interactive_host_unavailable' }
                  : { reasonCode: planReason })
              }
            })
      }
    };
  });

  app.post('/api/runtimes/:runtimeId/login', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError('runtime_unavailable', 'A runtime id is required.', 'invalid_request');
    }
    const body = bodyObject(request.body ?? {});
    for (const key of Object.keys(body)) {
      if (key !== 'providerId') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (body.providerId !== undefined && typeof body.providerId !== 'string') {
      throw new RuntimeModuleError('runtime_unavailable', "'providerId' must be a string.", 'invalid_request');
    }
    const providerId = typeof body.providerId === 'string' && body.providerId.trim() !== ''
      ? body.providerId.trim()
      : undefined;
    const status = await runtime.nativeStatus.inspect({
      runtimeId,
      ...(providerId === undefined ? {} : { providerId })
    });
    if (status.auth?.status === 'present') {
      return {
        data: {
          status: 'not_needed',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_account_present'
        }
      };
    }
    if (!loginEligible(status)) {
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: status.auth?.reasonCode ?? 'native_account_unconfirmed'
        }
      };
    }
    if (status.login === undefined || runtime.nativeStatus.planLogin === undefined) {
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_login_unsupported'
        }
      };
    }
    // Authorize and resolve the exact launch plan before consulting host TTY
    // availability. A host policy that denies native.login is a 403 even when
    // this process has no foreground terminal; an authorized no-TTY host is
    // an unavailable handoff with the same scoped copy command.
    let plan;
    try {
      plan = await runtime.nativeStatus.planLogin({
        runtimeId,
        ...(providerId === undefined ? {} : { providerId })
      });
    } catch (error) {
      if (error instanceof RuntimeModuleError && error.reasonCode === 'native_login_forbidden') throw error;
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_login_plan_unavailable'
        }
      };
    }
    if (
      plan.runtimeId !== runtimeId ||
      plan.executablePath !== status.executablePath ||
      (providerId !== undefined && plan.providerId !== providerId)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native login plan does not match the selected installation.',
        'native_login_plan_mismatch'
      );
    }
    if (!loginHost.available) {
      return {
        data: {
          status: 'unavailable',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'interactive_host_unavailable',
          display: plan.display,
          ...(plan.hint === undefined ? {} : { hint: plan.hint })
        }
      };
    }
    const opened = await loginHost.open(plan);
    return {
      data: {
        ...opened,
        runtimeId,
        ...(providerId === undefined ? {} : { providerId }),
        display: plan.display,
        ...(plan.hint === undefined ? {} : { hint: plan.hint })
      }
    };
  });

  app.get('/api/runtimes/:runtimeId', async (request) => ({
    data: await runtime.installations.describe((request.params as { runtimeId: string }).runtimeId)
  }));

  app.post('/api/runtimes/:runtimeId/model-inspection', async (request) => {
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (
        key !== 'workspaceDirectory' &&
        key !== 'scopeId' &&
        key !== 'providerId' &&
        key !== 'credentialId' &&
        key !== 'modelId' &&
        key !== 'variant'
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime id is required.',
        'invalid_request'
      );
    }
    if (typeof body.workspaceDirectory !== 'string' || typeof body.scopeId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'workspaceDirectory' and 'scopeId' are required.",
        'invalid_request'
      );
    }
    for (const key of ['providerId', 'credentialId', 'modelId', 'variant'] as const) {
      if (body[key] !== undefined && typeof body[key] !== 'string') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `'${key}' must be a string.`,
          'invalid_request'
        );
      }
    }
    return {
      data: await runtime.models.inspect({
        runtimeId,
        workspaceDirectory: body.workspaceDirectory,
        scopeId: body.scopeId,
        ...(body.providerId === undefined ? {} : { providerId: body.providerId as string }),
        ...(body.credentialId === undefined ? {} : { credentialId: body.credentialId as string }),
        ...(body.modelId === undefined ? {} : { modelId: body.modelId as string }),
        ...(body.variant === undefined ? {} : { variant: body.variant as string })
      })
    };
  });

  app.get('/api/preparations/:preparationId/resources', async (request) => {
    const preparationId = (request.params as { preparationId?: string }).preparationId;
    if (typeof preparationId !== 'string' || preparationId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A preparation id is required.',
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.getPreparationResources(preparationId)
    };
  });

  app.get('/api/runtimes/:runtimeId/sessions/:sessionId/permissions', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    const sessionId = (request.params as { sessionId?: string }).sessionId;
    if (typeof runtimeId !== 'string' || typeof sessionId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime and Session id are required.',
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.getPermissions({ runtimeId, sessionId })
    };
  });

  app.put('/api/runtimes/:runtimeId/sessions/:sessionId/permissions', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    const sessionId = (request.params as { sessionId?: string }).sessionId;
    if (typeof runtimeId !== 'string' || typeof sessionId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime and Session id are required.',
        'invalid_request'
      );
    }
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (key !== 'operationId' && key !== 'expectedRevision' && key !== 'rules') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (!('rules' in body)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'rules' is required; use null to restore Session inheritance.",
        'invalid_request'
      );
    }
    if (typeof body.operationId !== 'string' || body.operationId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'operationId' must be a non-empty string.",
        'invalid_request'
      );
    }
    if (typeof body.expectedRevision !== 'string' || body.expectedRevision === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'expectedRevision' must be a non-empty string.",
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.updatePermissions(
        { runtimeId, sessionId },
        {
          operationId: body.operationId,
          expectedRevision: body.expectedRevision,
          rules: body.rules as readonly RuntimePermissionRule[] | null
        }
      )
    };
  });
}

export function runtimeErrorStatus(error: RuntimeModuleError): number {
  switch (error.reasonCode) {
    case 'runtime_not_registered':
    case 'runtime_not_found':
    case 'execution_not_found':
    case 'operation_not_found':
    case 'session_not_found':
    case 'preparation_not_found':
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
    case 'invalid_permissions':
    case 'invalid_intent':
      return 400;
    case 'native_login_forbidden':
      return 403;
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
