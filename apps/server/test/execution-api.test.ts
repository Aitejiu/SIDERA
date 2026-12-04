import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { createWorkbenchModules } from '../src/composition.js';

const runtimeId = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const requestId = 'perm-api';
const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

class FakeGateway implements RuntimeExecutionGateway {
  readonly calls: string[] = [];
  lastStart: RuntimeExecutionRequest | undefined;
  lastReply: ApprovalReply | undefined;

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.calls.push('start');
    this.lastStart = request;
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'ses_api' }
    };
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    this.calls.push('getOperation');
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'ses_api' }
    };
  }

  async observe(id: Uuid): Promise<ExecutionSnapshot> {
    this.calls.push(`observe:${id}`);
    return this.snapshot();
  }

  async events(id: Uuid, afterSequence: number, limit?: number): Promise<ExecutionEventPage> {
    this.calls.push(`events:${id}:${afterSequence}:${limit ?? 'default'}`);
    return {
      events: [
        {
          contractVersion: WORKBENCH_CONTRACT_VERSION,
          executionId,
          sequence: afterSequence + 1,
          kind: 'status',
          occurredAt: '2026-11-13T00:00:00.000Z',
          data: { phase: 'running' }
        }
      ],
      nextSequence: afterSequence + 1,
      hasMore: false
    };
  }

  async interrupt(id: Uuid, operationIdValue: Uuid): Promise<StopReceipt> {
    this.calls.push(`interrupt:${id}:${operationIdValue}`);
    return { operationId: operationIdValue, status: 'accepted' };
  }

  async replyApproval(id: Uuid, reply: ApprovalReply): Promise<void> {
    this.calls.push(`reply:${id}:${reply.requestId}:${reply.decision}`);
    this.lastReply = reply;
  }

  async reconcile(id: Uuid): Promise<ExecutionSnapshot> {
    this.calls.push(`reconcile:${id}`);
    return this.snapshot();
  }

  async recoverExecution(
    id: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    this.calls.push(`recover:${id}:${request.operationId}:${request.intent}`);
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      executionId: id,
      status: 'resolved',
      snapshot: this.snapshot()
    };
  }

  async moveSession(reference: NativeSessionRef, directory: string): Promise<NativeSessionRef> {
    this.calls.push(`move:${reference.sessionId}:${directory}`);
    return reference;
  }

  async summarizeUsage(): Promise<never> {
    throw new Error('summarizeUsage not implemented in test double');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('summarizeKindUsage not implemented in test double');
  }

  snapshot(): ExecutionSnapshot {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId,
      state: 'running',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      nativeSessionRef: { runtimeId, sessionId: 'ses_api' },
      lastEventSequence: 1
    };
  }
}

async function app(gateway: FakeGateway): Promise<WorkbenchApp> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-execution-api-'));
  temporaryDirectories.push(directory);
  const workbench = await createWorkbenchApp({
    dataDir: directory,
    modules: createWorkbenchModules({ runtimeExecutionGateway: gateway })
  });
  openApps.push(workbench);
  return workbench;
}

function inject(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
) {
  const headers: Record<string, string> = { host: '127.0.0.1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

afterEach(async () => {
  for (const workbench of openApps.splice(0)) await workbench.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W04B thin execution API', () => {
  it('maps execution, operation, events, stop, approval, reconcile and move without owning state', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const operationId = '33333333-3333-4333-8333-333333333333';

    const started = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/executions`, {
      operationId,
      workspaceDirectory: '/tmp/workbench-api-project',
      input: { text: 'run the thin route' },
      settings: {
        roleRevision: 1,
        scopeId: '44444444-4444-4444-8444-444444444444',
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        instructions: ['route test'],
        skills: [],
        mcp: [],
        credentialIds: ['55555555-5555-4555-8555-555555555555']
      }
    });
    expect(started.statusCode).toBe(202);
    expect(started.json().data).toMatchObject({ status: 'accepted', executionId });
    expect(gateway.lastStart).toMatchObject({
      operationId,
      runtimeId,
      workspaceDirectory: '/tmp/workbench-api-project',
      input: { text: 'run the thin route' }
    });
    expect(gateway.lastStart?.settings.scopeId).toBe('44444444-4444-4444-8444-444444444444');

    expect((await inject(workbench, 'GET', `/api/operations/${operationId}`)).statusCode).toBe(200);
    expect((await inject(workbench, 'GET', `/api/executions/${executionId}`)).statusCode).toBe(200);

    const events = await inject(
      workbench,
      'GET',
      `/api/executions/${executionId}/events?afterSequence=4&limit=20`
    );
    expect(events.statusCode).toBe(200);
    expect(events.json().data.events[0].sequence).toBe(5);
    expect(gateway.calls).toContain(`events:${executionId}:4:20`);

    const stopOperation = '66666666-6666-4666-8666-666666666666';
    const stopped = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/interrupt`,
      { operationId: stopOperation }
    );
    expect(stopped.statusCode).toBe(202);
    expect(stopped.json().data.status).toBe('accepted');

    const replyOperation = '77777777-7777-4777-8777-777777777777';
    const replied = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/approvals/${requestId}/reply`,
      { operationId: replyOperation, decision: 'once', message: 'allowed once' }
    );
    expect(replied.statusCode).toBe(204);
    expect(gateway.lastReply).toMatchObject({
      operationId: replyOperation,
      requestId,
      decision: 'once',
      message: 'allowed once'
    });

    const reconciled = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/reconcile`,
      {}
    );
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json().data).toMatchObject({ executionId, state: 'running' });

    const recoverOperation = '88888888-8888-4888-8888-888888888888';
    const recovered = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/recover`,
      { operationId: recoverOperation, intent: 'cancel' }
    );
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().data).toMatchObject({
      status: 'resolved',
      executionId,
      operationId: recoverOperation
    });
    expect(gateway.calls).toContain(`recover:${executionId}:${recoverOperation}:cancel`);

    const moved = await inject(
      workbench,
      'POST',
      `/api/runtimes/${runtimeId}/sessions/ses_api/move`,
      { directory: '/tmp/workbench-api-moved' }
    );
    expect(moved.statusCode).toBe(200);
    expect(gateway.calls).toContain('move:ses_api:/tmp/workbench-api-moved');
  });

  it('rejects malformed bodies before the gateway is called', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const missingSettings = await inject(
      workbench,
      'POST',
      `/api/runtimes/${runtimeId}/executions`,
      {
        operationId: '33333333-3333-4333-8333-333333333333',
        workspaceDirectory: '/tmp/workbench-api-project',
        input: { text: 'x' }
      }
    );
    expect(missingSettings.statusCode).toBe(400);

    const unknown = await inject(
      workbench,
      'POST',
      `/api/runtimes/${runtimeId}/executions`,
      {
        operationId: '33333333-3333-4333-8333-333333333333',
        workspaceDirectory: '/tmp/workbench-api-project',
        input: { text: 'x' },
        settings: {
          roleRevision: 1,
          scopeId: '44444444-4444-4444-8444-444444444444',
          instructions: [],
          skills: [],
          mcp: []
        },
        surprise: true
      }
    );
    expect(unknown.statusCode).toBe(400);

    const badDecision = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/approvals/${requestId}/reply`,
      { operationId: '77777777-7777-4777-8777-777777777777', decision: 'sometimes' }
    );
    expect(badDecision.statusCode).toBe(400);
    const badIntent = await inject(
      workbench,
      'POST',
      `/api/executions/${executionId}/recover`,
      { operationId: '88888888-8888-4888-8888-888888888888', intent: 'resume' }
    );
    expect(badIntent.statusCode).toBe(400);
    expect(gateway.calls).toHaveLength(0);
  });
});
