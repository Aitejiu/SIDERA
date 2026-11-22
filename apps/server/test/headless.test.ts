import { describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  createCatalogModule,
  type CatalogService,
  type ResolvedExecutionAssignment,
  type RoleSummary
} from '@workbench/catalog';
import {
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  type ApprovalReply,
  type ExecutionEvent,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type RuntimeNativeSession,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

const roleId = '11111111-1111-4111-8111-111111111111';
const runtimeId = '22222222-2222-4222-8222-222222222222';
const executionId = '33333333-3333-4333-8333-333333333333';

class FakeCatalog implements CatalogService {
  readonly settings: ResolvedExecutionAssignment = {
    role: { roleId, revision: 3 },
    runtimeConfig: { runtimeConfigId: '55555555-5555-4555-8555-555555555555', revision: 1 },
    scopeId: roleId,
    settings: {
      roleRevision: 3,
      scopeId: roleId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      instructions: ['headless test role'],
      skills: [],
      mcp: []
    },
    configHash: 'sha256:test',
    fieldSources: { model: 'role' },
    runnable: true,
    missing: []
  };

  #notUsed(): never {
    throw new CatalogModuleError('invalid_request', 'not used');
  }

  async listRoles(): Promise<readonly RoleSummary[]> {
    return [];
  }

  async getRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async createRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async updateRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async archiveRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async listRuntimeConfigs(): Promise<never> {
    return this.#notUsed();
  }

  async getRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async createRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async updateRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async archiveRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async listResources(): Promise<never> {
    return this.#notUsed();
  }

  async getResource(): Promise<never> {
    return this.#notUsed();
  }

  async createResource(): Promise<never> {
    return this.#notUsed();
  }

  async updateResource(): Promise<never> {
    return this.#notUsed();
  }

  async archiveResource(): Promise<never> {
    return this.#notUsed();
  }

  async resolveExecution(): Promise<ResolvedExecutionAssignment> {
    return this.settings;
  }

  async listCredentials(): Promise<never> {
    return this.#notUsed();
  }

  async getCredential(): Promise<never> {
    return this.#notUsed();
  }

  async createCredential(): Promise<never> {
    return this.#notUsed();
  }

  async setCredentialSecret(): Promise<never> {
    return this.#notUsed();
  }

  async revokeCredential(): Promise<never> {
    return this.#notUsed();
  }
}

class FakeGateway implements RuntimeExecutionGateway {
  lastRequest: RuntimeExecutionRequest | undefined;

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.lastRequest = request;
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' }
    };
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' }
    };
  }

  async observe(): Promise<ExecutionSnapshot> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId,
      state: 'running',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' },
      lastEventSequence: 2
    };
  }

  async events(): Promise<ExecutionEventPage> {
    return { events: [], nextSequence: 2, hasMore: false };
  }

  async interrupt(_executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    return { operationId, status: 'stopped' };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(): Promise<ExecutionSnapshot> {
    return this.observe();
  }

  async moveSession(reference: NativeSessionRef): Promise<NativeSessionRef> {
    return reference;
  }

  async getSession(_reference: NativeSessionRef): Promise<RuntimeNativeSession> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Session readback is not implemented in this fake.',
      'not_implemented_in_fake'
    );
  }
}

describe('headless composition', () => {
  it('runs catalog -> runtime without chat, web or browser identity', async () => {
    const catalog = createCatalogModule({ service: new FakeCatalog() });
    const gateway = new FakeGateway();
    const runtime = createRuntimeModule({ executionGateway: gateway });

    expect(catalog.availability).toBe('available');
    expect(runtime.availability.execution).toBe('available');

    const assignment = await catalog.service.resolveExecution({ roleRef: { roleId, revision: 3 } });
    const receipt = await runtime.executions.start({
      operationId: '44444444-4444-4444-8444-444444444444',
      runtimeId,
      workspaceDirectory: '/tmp/workbench-headless-project',
      input: { text: 'hello' },
      settings: assignment.settings
    });

    expect(receipt.status).toBe('accepted');
    expect(receipt.executionId).toBe(executionId);
    expect(gateway.lastRequest?.settings.roleRevision).toBe(3);
    expect(gateway.lastRequest?.settings.model?.variant).toBe('max');
  });

  it('reports unavailable capabilities instead of inventing success', async () => {
    const catalog = createCatalogModule();
    const runtime = createRuntimeModule();

    expect(runtime.registry.list()).toEqual([]);
    expect(() => runtime.registry.describe(runtimeId)).toThrow(RuntimeModuleError);

    await expect(catalog.service.listRoles()).rejects.toMatchObject({
      code: 'catalog_unavailable',
      reasonCode: 'not_implemented'
    });
    await expect(
      runtime.executions.start({
        operationId: '44444444-4444-4444-8444-444444444444',
        runtimeId,
        workspaceDirectory: '/tmp/workbench-headless-project',
        input: { text: 'hello' },
        settings: {
          roleRevision: 1,
          model: { providerId: 'p', modelId: 'm' },
          instructions: [],
          skills: [],
          mcp: []
        }
      })
    ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'not_implemented' });
  });

  it('keeps public execution events serializable and versioned', () => {
    const event: ExecutionEvent = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: 1,
      kind: 'status',
      occurredAt: '2026-11-11T00:00:00.000Z',
      operationId: '44444444-4444-4444-8444-444444444444',
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' },
      data: { state: 'running', truncated: false }
    };

    expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    expect(event.contractVersion).toBe('workbench.v1');
  });
});
