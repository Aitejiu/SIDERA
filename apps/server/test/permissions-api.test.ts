import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  type RuntimeModule,
  type RuntimePermissionRule,
  type RuntimeSessionPermissionPolicy,
  type RuntimeSessionPermissionReceipt,
  type RuntimeSessionPermissionUpdate
} from '@workbench/runtime';

import { registerRuntimeRoutes, runtimeErrorStatus } from '../src/routes/runtimes.js';
import { ForegroundTerminalLoginHost } from '../src/login-host.js';

const runtimeId = '11111111-1111-4111-8111-111111111111';
const sessionId = 'ses_permissions_api';
const rules: readonly RuntimePermissionRule[] = [
  { action: 'read', resource: 'approval-nonce.txt', effect: 'ask' },
  { action: 'read', resource: 'other.txt', effect: 'deny' }
];

function policy(value: readonly RuntimePermissionRule[] | null): RuntimeSessionPermissionPolicy {
  return {
    contractVersion: WORKBENCH_CONTRACT_VERSION,
    nativeSessionRef: { runtimeId, sessionId },
    rules: value,
    revision: `perm_sha256:${value === null ? 'null' : value.length}`,
    observedAt: '2026-11-13T00:00:00.000Z'
  };
}

function fakeModule(): {
  readonly module: RuntimeModule;
  readonly updates: RuntimeSessionPermissionUpdate[];
} {
  const updates: RuntimeSessionPermissionUpdate[] = [];
  const module = {
    installations: {
      list: async () => [],
      register: async () => {
        throw new Error('not used');
      },
      describe: async () => {
        throw new Error('not used');
      }
    },
    nativeSessions: {
      getPermissions: async () => policy(rules),
      updatePermissions: async (_reference: unknown, request: RuntimeSessionPermissionUpdate) => {
        updates.push(request);
        const receipt: RuntimeSessionPermissionReceipt = {
          contractVersion: WORKBENCH_CONTRACT_VERSION,
          operationId: request.operationId,
          nativeSessionRef: { runtimeId, sessionId },
          status: 'applied',
          policy: policy(request.rules)
        };
        return receipt;
      }
    }
  } as unknown as RuntimeModule;
  return { module, updates };
}

async function app(module: RuntimeModule) {
  const instance = Fastify();
  instance.setErrorHandler((error, _request, reply) => {
    if (error instanceof RuntimeModuleError) {
      reply.code(runtimeErrorStatus(error));
      return { error: error.reasonCode, message: error.message };
    }
    reply.code(500);
    return { error: 'internal_error' };
  });
  registerRuntimeRoutes(instance, module, new ForegroundTerminalLoginHost({ interactive: false }));
  await instance.ready();
  return instance;
}

function headers(): Record<string, string> {
  return { host: '127.0.0.1', 'content-type': 'application/json' };
}

describe('W04B thin owned-Session permission API', () => {
  it('reads and writes the exact ordered permission body through the thin route', async () => {
    const { module, updates } = fakeModule();
    const instance = await app(module);
    try {
      const get = await instance.inject({
        method: 'GET',
        url: `/api/runtimes/${runtimeId}/sessions/${sessionId}/permissions`,
        headers: { host: '127.0.0.1' }
      });
      expect(get.statusCode).toBe(200);
      expect(get.json().data.rules).toEqual(rules);
      expect(get.json().data.nativeSessionRef).toEqual({ runtimeId, sessionId });

      const operationId = '22222222-2222-4222-8222-222222222222';
      const put = await instance.inject({
        method: 'PUT',
        url: `/api/runtimes/${runtimeId}/sessions/${sessionId}/permissions`,
        headers: headers(),
        payload: JSON.stringify({
          operationId,
          expectedRevision: 'perm_sha256:null',
          rules
        })
      });
      expect(put.statusCode).toBe(200);
      expect(put.json().data).toMatchObject({ status: 'applied', policy: { rules } });
      expect(updates).toEqual([
        { operationId, expectedRevision: 'perm_sha256:null', rules }
      ]);
    } finally {
      await instance.close();
    }
  });

  it('rejects unknown fields, a missing rules key and invalid rule shapes', async () => {
    const { module, updates } = fakeModule();
    const instance = await app(module);
    try {
      const url = `/api/runtimes/${runtimeId}/sessions/${sessionId}/permissions`;
      const unknownField = await instance.inject({
        method: 'PUT',
        url,
        headers: headers(),
        payload: JSON.stringify({
          operationId: '22222222-2222-4222-8222-222222222222',
          expectedRevision: 'perm_sha256:null',
          rules: null,
          extra: true
        })
      });
      expect(unknownField.statusCode).toBe(400);
      expect(unknownField.json().error).toBe('invalid_request');

      const missingRules = await instance.inject({
        method: 'PUT',
        url,
        headers: headers(),
        payload: JSON.stringify({
          operationId: '22222222-2222-4222-8222-222222222222',
          expectedRevision: 'perm_sha256:null'
        })
      });
      expect(missingRules.statusCode).toBe(400);
      expect(missingRules.json().error).toBe('invalid_request');

      const missingRevision = await instance.inject({
        method: 'PUT',
        url,
        headers: headers(),
        payload: JSON.stringify({
          operationId: '22222222-2222-4222-8222-222222222222',
          rules: null
        })
      });
      expect(missingRevision.statusCode).toBe(400);
      expect(updates).toHaveLength(0);
    } finally {
      await instance.close();
    }
  });
});
