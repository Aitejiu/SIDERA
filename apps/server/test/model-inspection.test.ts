import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RuntimeModuleError,
  type RuntimeModelInspection,
  type RuntimeModule
} from '@workbench/runtime';
import { registerRuntimeRoutes, runtimeErrorStatus } from '../src/routes/runtimes.js';
import { ForegroundTerminalLoginHost } from '../src/login-host.js';

const apps: ReturnType<typeof Fastify>[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

function appWithInspection(inspect: RuntimeModule['models']['inspect']) {
  const app = Fastify();
  const runtime = {
    models: { inspect }
  } as unknown as RuntimeModule;
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RuntimeModuleError) {
      reply.code(runtimeErrorStatus(error));
      return { error: error.reasonCode ?? 'runtime_error', message: error.message };
    }
    reply.code(500);
    return { error: 'internal_error', message: 'failed' };
  });
  registerRuntimeRoutes(app, runtime, new ForegroundTerminalLoginHost({ interactive: false }));
  apps.push(app);
  return app;
}

const snapshot: RuntimeModelInspection = {
  contractVersion: 'workbench.v1',
  runtimeId: '11111111-1111-4111-8111-111111111111',
  checkedAt: '2026-11-18T00:00:00.000Z',
  status: 'observed',
  providers: [
    { providerId: 'opencode-go', canonicalProviderId: 'opencode-go', name: 'Go', activation: 'enabled' }
  ],
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      name: 'DeepSeek',
      variants: ['max'],
      enabled: true,
      nativeStatus: 'active'
    }
  ],
  selection: {
    requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    status: 'matched'
  }
};

describe('W07 A1 model inspection route', () => {
  it('maps the explicit POST body to the Runtime interface and returns the public DTO', async () => {
    const inspect = vi.fn(async () => snapshot);
    const app = appWithInspection(inspect);
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const response = await app.inject({
      method: 'POST',
      url: `/api/runtimes/${runtimeId}/model-inspection`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        workspaceDirectory: '/tmp/workspace',
        scopeId: '22222222-2222-4222-8222-222222222222',
        providerId: 'opencode-go',
        credentialId: '33333333-3333-4333-8333-333333333333',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual(snapshot);
    expect(inspect).toHaveBeenCalledWith({
      runtimeId,
      workspaceDirectory: '/tmp/workspace',
      scopeId: '22222222-2222-4222-8222-222222222222',
      providerId: 'opencode-go',
      credentialId: '33333333-3333-4333-8333-333333333333',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    });
  });

  it('rejects unknown fields and missing required context without calling the Runtime', async () => {
    const inspect = vi.fn(async () => snapshot);
    const app = appWithInspection(inspect);
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const unknown = await app.inject({
      method: 'POST',
      url: `/api/runtimes/${runtimeId}/model-inspection`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        workspaceDirectory: '/tmp/workspace',
        scopeId: '22222222-2222-4222-8222-222222222222',
        surprise: true
      }
    });
    expect(unknown.statusCode).toBe(400);
    expect(inspect).not.toHaveBeenCalled();

    const missing = await app.inject({
      method: 'POST',
      url: `/api/runtimes/${runtimeId}/model-inspection`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { scopeId: '22222222-2222-4222-8222-222222222222' }
    });
    expect(missing.statusCode).toBe(400);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('maps Runtime errors to safe HTTP errors', async () => {
    const inspect = vi.fn(async () => {
      throw new RuntimeModuleError('runtime_unavailable', 'metadata unavailable', 'model_metadata_unavailable');
    });
    const app = appWithInspection(inspect);
    const response = await app.inject({
      method: 'POST',
      url: '/api/runtimes/11111111-1111-4111-8111-111111111111/model-inspection',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        workspaceDirectory: '/tmp/workspace',
        scopeId: '22222222-2222-4222-8222-222222222222'
      }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: 'model_metadata_unavailable',
      message: 'metadata unavailable'
    });
  });
});
