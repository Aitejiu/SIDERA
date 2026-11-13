import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type ExecutionState,
  type NativeSessionRef,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = {
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  variant: 'max'
} as const;
const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];
let catalogRevision = 1;
let catalogRunnable = true;

class FakeGateway implements RuntimeExecutionGateway {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly interrupts: Array<{ executionId: string; operationId: string }> = [];
  readonly reconciles: string[] = [];
  readonly outcomes: Array<'accepted' | 'busy' | 'unknown' | 'lostAccepted'> = [];
  readonly states = new Map<string, ExecutionState>();
  readonly waitingStates = new Map<string, ExecutionState>();
  readonly nativeRefs = new Map<string, NativeSessionRef>();
  readonly operationReceipts = new Map<string, ExecutionStartReceipt>();
  readonly getOperationCalls: string[] = [];
  readonly eventLog = new Map<string, ExecutionEventPage['events']>();
  holdStart: Promise<void> | undefined;
  releaseStart: (() => void) | undefined;
  holdInterrupts = false;
  releaseInterruptGate: (() => void) | undefined;
  interruptGate: Promise<void> | undefined;
  readonly lastSequenceOverride = new Map<string, number>();
  #next = 0;

  holdNextStart(): void {
    this.holdStart = new Promise<void>((resolve) => {
      this.releaseStart = resolve;
    });
  }

  releaseNextStart(): void {
    this.releaseStart?.();
    this.releaseStart = undefined;
    this.holdStart = undefined;
  }

  holdNextInterrupt(): void {
    this.holdInterrupts = true;
    this.interruptGate = new Promise<void>((resolve) => {
      this.releaseInterruptGate = resolve;
    });
  }

  releaseNextInterrupt(): void {
    this.releaseInterruptGate?.();
    this.releaseInterruptGate = undefined;
    this.holdInterrupts = false;
    this.interruptGate = undefined;
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    if (this.holdStart) await this.holdStart;
    const outcome = this.outcomes.shift() ?? 'accepted';
    if (outcome === 'busy') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'busy',
        reasonCode: 'runtime_busy'
      };
    }
    if (outcome === 'unknown') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'unknown',
        reasonCode: 'start_unknown'
      };
    }
    this.#next += 1;
    const executionId = `00000000-0000-4000-8000-${String(this.#next).padStart(12, '0')}`;
    this.states.set(executionId, 'running');
    this.waitingStates.set(executionId, 'running');
    const nativeSessionRef = { runtimeId: RUNTIME_ID, sessionId: `ses_chat_${this.#next}` };
    this.nativeRefs.set(executionId, nativeSessionRef);
    const accepted: ExecutionStartReceipt = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef
    };
    this.operationReceipts.set(request.operationId, accepted);
    if (outcome === 'lostAccepted') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'unknown',
        reasonCode: 'start_response_lost'
      };
    }
    return accepted;
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    this.getOperationCalls.push(operationId);
    return (
      this.operationReceipts.get(operationId) ?? {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId,
        status: 'unknown',
        reasonCode: 'not_implemented_in_fake'
      }
    );
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    const state = this.states.get(executionId);
    if (!state) throw new Error('execution not found');
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state,
      requestedModel: MODEL,
      nativeSessionRef:
        this.nativeRefs.get(executionId) ?? {
          runtimeId: RUNTIME_ID,
          sessionId: `ses_chat_${this.#next}`
        },
      lastEventSequence:
        this.lastSequenceOverride.get(executionId) ?? this.eventLog.get(executionId)?.length ?? 0,
      ...(state === 'failed' ? { reasonCode: 'fake_failed' } : {})
    };
  }

  async events(executionId: Uuid, afterSequence: number): Promise<ExecutionEventPage> {
    const all = this.eventLog.get(executionId) ?? [];
    const events = all.filter((event) => event.sequence > afterSequence);
    return {
      events,
      nextSequence: events[events.length - 1]?.sequence ?? afterSequence,
      hasMore: false
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interrupts.push({ executionId, operationId });
    if (this.holdInterrupts && this.interruptGate) await this.interruptGate;
    this.states.set(executionId, 'interrupted');
    return { operationId, status: 'accepted' };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    this.reconciles.push(executionId);
    return this.observe(executionId);
  }

  async recoverExecution(
    executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      executionId,
      status: 'unknown',
      reasonCode: 'not_implemented_in_fake'
    };
  }

  async moveSession(reference: NativeSessionRef): Promise<NativeSessionRef> {
    return reference;
  }
}

const fakeCatalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Developer',
      description: 'engineering role',
      instructions: 'do the work',
      revision: catalogRevision,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: catalogRunnable ? [] : ['model'],
      runnable: catalogRunnable
    };
  },
  async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
    return {
      role: request.roleRef,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      settings: {
        roleRevision: request.roleRef.revision,
        scopeId: SCOPE_ID,
        model: (request as { overrides?: { model?: typeof MODEL } }).overrides?.model ?? MODEL,
        ...((request as { overrides?: { thinking?: { variant: string } } }).overrides?.thinking ===
        undefined
          ? {}
          : {
              thinking: (request as { overrides?: { thinking?: { variant: string } } })
                .overrides!.thinking
            }),
        instructions: ['do the work'],
        skills: [],
        mcp: []
      },
      configHash: 'fake-config',
      fieldSources: {},
      runnable: catalogRunnable,
      missing: catalogRunnable ? [] : ['model']
    };
  }
} as unknown as CatalogService;

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-chat-api-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function app(gateway: FakeGateway): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory(),
    catalogService: fakeCatalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 10
  });
  openApps.push(workbench);
  return workbench;
}

function inject(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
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

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  catalogRevision = 1;
  catalogRunnable = true;
  for (const workbench of openApps.splice(0)) await workbench.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W05 chat HTTP API', () => {
  it('creates, lists, submits, edits pending, dispatches in order and archives', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const created = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Engineering chat'
    });
    expect(created.statusCode).toBe(201);
    const chat = created.json().data;
    expect(gateway.starts).toHaveLength(0);

    const list = await inject(workbench, 'GET', '/api/chats');
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);

    const firstId = '44444444-4444-4444-8444-444444444444';
    const secondId = '55555555-5555-4555-8555-555555555555';
    const first = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: firstId,
      kind: 'message',
      text: 'first'
    });
    expect(first.statusCode).toBe(202);
    expect(first.json().data.status).toBe('accepted');
    const second = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: secondId,
      kind: 'message',
      text: 'second'
    });
    expect(second.statusCode).toBe(202);
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    expect(gateway.starts[0]!.input.text).toBe('first');

    const duplicate = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: firstId,
      kind: 'message',
      text: 'first'
    });
    expect(duplicate.json().data.status).toBe('duplicate');
    const conflict = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: firstId,
      kind: 'message',
      text: 'changed'
    });
    expect(conflict.statusCode).toBe(409);

    const edited = await inject(
      workbench,
      'PATCH',
      `/api/chats/${chat.chatId}/inputs/${secondId}`,
      { expectedRevision: 1, text: 'second edited' }
    );
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data.text).toBe('second edited');

    const withdrawnId = '14141414-1414-4141-8141-141414141414';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: withdrawnId,
      kind: 'message',
      text: 'withdraw me'
    });
    const withdrawn = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${withdrawnId}/withdraw`,
      { expectedRevision: 1 }
    );
    expect(withdrawn.statusCode).toBe(200);
    expect(withdrawn.json().data.status).toBe('withdrawn');

    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.input.text).toBe('second edited');
    gateway.states.set('00000000-0000-4000-8000-000000000002', 'succeeded');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });

    const records = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`);
    expect(records.statusCode).toBe(200);
    const kinds = records.json().data.records.map((record: { kind: string }) => record.kind);
    expect(kinds).toContain('input.submitted');
    expect(kinds).toContain('input.accepted');
    expect(kinds).toContain('input.finished');

    const current = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    const archived = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/archive`, {
      expectedRevision: current.json().data.revision
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data.status).toBe('archived');
  });

  it('holds a start through stop and only interrupts the resulting execution', async () => {
    const gateway = new FakeGateway();
    gateway.holdNextStart();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Held start' })
    ).json().data;
    const inputId = '66666666-6666-4666-8666-666666666666';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'held'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '77777777-7777-4777-8777-777777777777'
    });
    expect(stop.statusCode).toBe(202);
    expect(stop.json().data.status).toBe('accepted');
    gateway.releaseNextStart();
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    expect(gateway.interrupts[0]!.executionId).toBe('00000000-0000-4000-8000-000000000001');
    const repeated = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '77777777-7777-4777-8777-777777777777'
    });
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json().data.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(1);

    const paused = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(paused.json().data.queuePaused).toBe(true);
    const archive = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/archive`, {
      expectedRevision: paused.json().data.revision
    });
    expect(archive.statusCode).toBe(409);
    const secondId = '88888888-8888-4888-8888-888888888888';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: secondId,
      kind: 'message',
      text: 'queued later'
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.starts).toHaveLength(1);

    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'interrupted');
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.input.text).toBe('queued later');
  });

  it('keeps approval waiting on the current input and dispatches only after terminal', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Waiting chat' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      kind: 'message',
      text: 'wait for approval'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'waiting');
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      kind: 'message',
      text: 'must wait'
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.starts).toHaveLength(1);
    const input = await inject(
      workbench,
      'GET',
      `/api/chats/${chat.chatId}/inputs/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`
    );
    expect(input.json().data.status).toBe('waiting');
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.input.text).toBe('must wait');
  });

  it('resolves the current role revision when the queued input actually starts', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Revision chat' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '12121212-1212-4121-8121-121212121212',
      kind: 'message',
      text: 'first revision'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    expect(gateway.starts[0]!.settings.roleRevision).toBe(1);
    catalogRevision = 2;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '13131313-1313-4131-8131-131313131313',
      kind: 'message',
      text: 'second revision'
    });
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.settings.roleRevision).toBe(2);
  });

  it('retries busy with a new operation but pauses on unknown', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('busy', 'accepted', 'unknown');
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Busy chat' })
    ).json().data;
    const firstId = '99999999-9999-4999-8999-999999999999';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: firstId,
      kind: 'message',
      text: 'busy then accepted'
    });
    await waitFor(async () => (gateway.starts.length >= 2 ? true : undefined));
    expect(gateway.starts[0]!.operationId).not.toBe(gateway.starts[1]!.operationId);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });

    const unknownId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: unknownId,
      kind: 'message',
      text: 'unknown start'
    });
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    const state = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(state.json().data.queuePaused).toBe(true);
    const input = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${unknownId}`);
    expect(input.json().data.status).toBe('unknown');
    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${unknownId}/retry`,
      { inputId: 'abababab-abab-4bab-8bab-abababababab' }
    );
    expect(retry.statusCode).toBe(409);
  });

  it('runs different chats in parallel with separate execution refs', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const first = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Parallel one' })
    ).json().data;
    const second = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Parallel two' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${first.chatId}/inputs`, {
      inputId: '15151515-1515-4151-8151-151515151515',
      kind: 'message',
      text: 'one'
    });
    await inject(workbench, 'POST', `/api/chats/${second.chatId}/inputs`, {
      inputId: '16161616-1616-4161-8161-161616161616',
      kind: 'message',
      text: 'two'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const one = await inject(workbench, 'GET', `/api/chats/${first.chatId}`);
    const two = await inject(workbench, 'GET', `/api/chats/${second.chatId}`);
    expect(one.json().data.currentExecutionId).not.toBe(two.json().data.currentExecutionId);
    expect(one.json().data.nativeSessionRef.sessionId).not.toBe(
      two.json().data.nativeSessionRef.sessionId
    );
  });

  it('persists chats across restart without starting Runtime', async () => {
    const dataDir = temporaryDirectory();
    const firstGateway = new FakeGateway();
    const first = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: firstGateway,
      chatPollIntervalMs: 10
    });
    const created = await first.app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ roleId: ROLE_ID, title: 'Persistent chat' })
    });
    const chat = created.json().data;
    await first.close();
    expect(firstGateway.starts).toHaveLength(0);

    const secondGateway = new FakeGateway();
    const second = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    const read = await second.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().data.title).toBe('Persistent chat');
    expect(secondGateway.starts).toHaveLength(0);
  });

  it('recovers a lost start receipt through the original operation without restarting', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('lostAccepted');
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Lost receipt' })
    ).json().data;
    const inputId = '17171717-1717-4171-8171-171717171717';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'lost start'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    await waitFor(async () => {
      const input = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`);
      return input.json().data.status === 'unknown' ? true : undefined;
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/reconcile`, {});
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentExecutionId !== undefined ? true : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const records = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`);
    expect(records.json().data.records.some((record: { kind: string }) => record.kind === 'input.recovered')).toBe(true);
  });

  it('resumes active observation after a service restart', async () => {
    const dataDir = temporaryDirectory();
    const firstGateway = new FakeGateway();
    const first = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: firstGateway,
      chatPollIntervalMs: 10
    });
    const chat = (
      await first.app.inject({
        method: 'POST',
        url: '/api/chats',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ roleId: ROLE_ID, title: 'Restart observation' })
      })
    ).json().data;
    await first.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        inputId: '18181818-1818-4181-8181-181818181818',
        kind: 'message',
        text: 'continue after restart'
      })
    });
    await waitFor(async () => (firstGateway.starts.length === 1 ? true : undefined));
    await first.close();

    const secondGateway = new FakeGateway();
    secondGateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    secondGateway.nativeRefs.set('00000000-0000-4000-8000-000000000001', {
      runtimeId: RUNTIME_ID,
      sessionId: 'ses_chat_1'
    });
    const second = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await second.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    expect(secondGateway.starts).toHaveLength(0);
  });

  it('treats a pre-dispatch configuration failure as explicit and retryable after repair', async () => {
    catalogRunnable = false;
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Not runnable' })
    ).json().data;
    const inputId = '19191919-1919-4191-8191-191919191919';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'configure me'
    });
    await waitFor(async () => {
      const input = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`);
      return input.json().data.status === 'rejected' ? true : undefined;
    });
    expect(gateway.starts).toHaveLength(0);
    const blocked = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(blocked.json().data.queuePaused).toBe(true);
    expect(blocked.json().data.currentInputId).toBeUndefined();
    expect(blocked.json().data.currentExecutionState).toBeUndefined();

    catalogRunnable = true;
    const retryId = '20202020-2020-4202-8202-202020202020';
    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${inputId}/retry`,
      { inputId: retryId }
    );
    expect(retry.statusCode).toBe(202);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    expect(gateway.starts[0]!.input.text).toBe('configure me');
  });

  it('pauses after failed execution and does not auto-start the next input', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Failed terminal' })
    ).json().data;
    const firstId = '21212121-2121-4121-8121-212121212121';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: firstId,
      kind: 'message',
      text: 'will fail'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'failed');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    expect((await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data.queuePaused).toBe(true);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '22222222-2222-4222-8222-222222222222',
      kind: 'message',
      text: 'must not auto-run'
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.starts).toHaveLength(1);
    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${firstId}/retry`,
      { inputId: '23232323-2323-4232-8232-232323232323' }
    );
    expect(retry.statusCode).toBe(202);
  });

  it('serializes concurrent duplicate stop requests and converges the stop receipt', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Concurrent stop' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '24242424-2424-4242-8242-242424242424',
      kind: 'message',
      text: 'stop me'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const operationId = '25252525-2525-4252-8252-252525252525';
    const [left, right] = await Promise.all([
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, { operationId }),
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, { operationId })
    ]);
    expect(left.statusCode).toBe(202);
    expect(right.statusCode).toBe(202);
    expect(gateway.interrupts).toHaveLength(1);
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '26262626-2626-4262-8262-262626262626',
      kind: 'message',
      text: 'second execution'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const nextStop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '27272727-2727-4272-8272-272727272727'
    });
    expect(nextStop.statusCode).toBe(202);
    expect(gateway.interrupts).toHaveLength(2);
  });

  it('preserves an explicit resume while the stop terminal is still pending', async () => {
    const gateway = new FakeGateway();
    gateway.holdNextInterrupt();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Resume during stop' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '34343434-3434-4343-8343-343434343434',
      kind: 'message',
      text: 'stop then resume'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stop = inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '35353535-3535-4353-8353-353535353535'
    });
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    gateway.releaseNextInterrupt();
    await stop;
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const after = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(after.json().data.queuePaused).toBe(false);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '36363636-3636-4363-8363-363636363636',
      kind: 'message',
      text: 'after explicit resume'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.input.text).toBe('after explicit resume');
  });

  it('does not release a terminal claim until the tail event sequence is drained', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Drain tail' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '37373737-3737-4373-8373-373737373737',
      kind: 'message',
      text: 'tail wait'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = '00000000-0000-4000-8000-000000000001';
    gateway.eventLog.set(executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { assistantMessageID: 'msg_tail_wait', ordinal: 0, delta: 'one' }
      }
    ]);
    gateway.lastSequenceOverride.set(executionId, 2);
    gateway.states.set(executionId, 'succeeded');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      (await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data.currentInputId
    ).toBe('37373737-3737-4373-8373-373737373737');
    gateway.eventLog.get(executionId)!.push({
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: 2,
      kind: 'usage',
      occurredAt: '2026-11-13T00:00:00.001Z',
      data: { tokens: { input: 1, output: 1 } }
    });
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const records = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`);
    expect(
      records
        .json()
        .data.records.filter((record: { executionId?: string }) => record.executionId === executionId)
        .map((record: { runtimeSequence: number }) => record.runtimeSequence)
    ).toEqual([1, 2]);
  });

  it('resumes an unknown start claim on a new service instance', async () => {
    const dataDir = temporaryDirectory();
    const firstGateway = new FakeGateway();
    firstGateway.outcomes.push('unknown');
    const first = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: firstGateway,
      chatPollIntervalMs: 10
    });
    const chat = (
      await first.app.inject({
        method: 'POST',
        url: '/api/chats',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ roleId: ROLE_ID, title: 'Startup recovery' })
      })
    ).json().data;
    const inputId = '38383838-3838-4383-8383-383838383838';
    await first.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ inputId, kind: 'message', text: 'unknown startup' })
    });
    const unknownInput = await waitFor(async () => {
      const response = await first.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/inputs/${inputId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.status === 'unknown' ? response.json().data : undefined;
    });
    await first.close();

    const secondGateway = new FakeGateway();
    const executionId = '00000000-0000-4000-8000-000000000001';
    secondGateway.states.set(executionId, 'running');
    secondGateway.nativeRefs.set(executionId, { runtimeId: RUNTIME_ID, sessionId: 'ses_recovered' });
    secondGateway.operationReceipts.set(unknownInput.operationId, {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: unknownInput.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_recovered' }
    });
    const second = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await second.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionId === executionId ? true : undefined;
    });
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.getOperationCalls).toContain(unknownInput.operationId);
  });

  it('keeps concurrent submit identity single and rejects directory retry', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Concurrent submit' })
    ).json().data;
    const inputId = '39393939-3939-4393-8393-393939393939';
    const [left, right] = await Promise.all([
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId,
        kind: 'message',
        text: 'same input'
      }),
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId,
        kind: 'message',
        text: 'same input'
      })
    ]);
    expect([left.statusCode, right.statusCode]).toEqual([202, 202]);
    const statuses = [left.json().data.status, right.json().data.status].sort();
    expect(statuses).toEqual(['accepted', 'duplicate']);
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    expect(gateway.starts).toHaveLength(1);
    const parallel = await Promise.all([
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId: '46464646-4646-4464-8464-464646464646',
        kind: 'message',
        text: 'parallel one'
      }),
      inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId: '47474747-4747-4474-8474-474747474747',
        kind: 'message',
        text: 'parallel two'
      })
    ]);
    expect(parallel.every((response) => response.statusCode === 202)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(gateway.starts).toHaveLength(1);

    const directory = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '40404040-4040-4404-8404-404040404040',
      kind: 'directory_command',
      text: '/cd /tmp'
    });
    expect(directory.json().data.reasonCode).toBe('feature_unavailable');
    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/40404040-4040-4404-8404-404040404040/retry`,
      { inputId: '41414141-4141-4414-8414-414141414141' }
    );
    expect(retry.statusCode).toBe(501);
  });

  it('does not let a late accepted interrupt overwrite a stopped control', async () => {
    const gateway = new FakeGateway();
    gateway.holdNextInterrupt();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Late stop ack' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '42424242-4242-4424-8424-424242424242',
      kind: 'message',
      text: 'late ack'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stop = inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '43434343-4343-4434-8434-434343434343'
    });
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    const duplicate = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '43434343-4343-4434-8434-434343434343'
    });
    expect(duplicate.statusCode).toBe(202);
    expect(gateway.interrupts).toHaveLength(1);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'interrupted');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    gateway.releaseNextInterrupt();
    const result = await stop;
    expect(result.json().data.status).toBe('stopped');
    const control = workbench.database.db
      .prepare('SELECT status, target_execution_id FROM chat_controls WHERE operation_id = ?')
      .get('43434343-4343-4434-8434-434343434343') as
      | { status: string; target_execution_id: string }
      | undefined;
    expect(control).toMatchObject({
      status: 'stopped',
      target_execution_id: '00000000-0000-4000-8000-000000000001'
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '44444444-4444-4444-8444-444444444444',
      kind: 'message',
      text: 'next after late ack'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const nextStop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '45454545-4545-4454-8454-454545454545'
    });
    expect(nextStop.statusCode).toBe(202);
    expect(gateway.interrupts.length).toBeGreaterThanOrEqual(2);
  });

  it('projects runtime event tails and deduplicates them on repeated reconcile', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Event tail' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '28282828-2828-4282-8282-282828282828',
      kind: 'message',
      text: 'tail events'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = '00000000-0000-4000-8000-000000000001';
    gateway.eventLog.set(executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { assistantMessageID: 'msg_tail', ordinal: 0, delta: 'tail' }
      },
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: 2,
        kind: 'usage',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { tokens: { input: 1, output: 1 } }
      }
    ]);
    gateway.states.set(executionId, 'succeeded');
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const before = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`);
    const runtimeRecords = before
      .json()
      .data.records.filter((record: { executionId?: string }) => record.executionId === executionId);
    expect(runtimeRecords.map((record: { runtimeSequence: number }) => record.runtimeSequence)).toEqual([
      1,
      2
    ]);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/reconcile`, {});
    const after = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`);
    expect(after.json().data.records).toHaveLength(before.json().data.records.length);
  });

  it('streams persisted records and releases the observer on disconnect', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'SSE chat' })
    ).json().data;
    const address = await workbench.app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/chats/${chat.chatId}/events`, {
      signal: controller.signal
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (predicate: (value: string) => boolean): Promise<void> => {
      while (!predicate(text)) {
        const step = await reader.read();
        if (step.done) return;
        text += decoder.decode(step.value, { stream: true });
      }
    };
    await readUntil((value) => value.includes('chat.created'));
    const inputId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'stream me'
    });
    await readUntil((value) => value.includes('input.submitted'));
    expect(text).toContain('id:');
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const resumedController = new AbortController();
    const resumed = await fetch(`${address}/api/chats/${chat.chatId}/events`, {
      headers: { 'last-event-id': '1' },
      signal: resumedController.signal
    });
    const resumedReader = resumed.body!.getReader();
    let resumedText = '';
    while (!resumedText.includes('input.submitted')) {
      const step = await resumedReader.read();
      if (step.done) break;
      resumedText += decoder.decode(step.value, { stream: true });
    }
    expect(resumedText).toContain('id: 2');
    expect(resumedText).not.toContain('chat.created');
    resumedController.abort();
    await resumedReader.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('passes current chat overrides to Runtime without changing a running snapshot', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Settings chat' })
    ).json().data;
    const override = {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.2-pro',
      variant: 'max'
    };
    const updated = await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
      expectedRevision: 1,
      model: override
    });
    expect(updated.statusCode).toBe(200);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '29292929-2929-4292-8292-292929292929',
      kind: 'message',
      text: 'use override'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    expect(gateway.starts[0]!.settings.model).toEqual(override);

    const next = {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      variant: 'max'
    };
    await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
      expectedRevision: updated.json().data.revision,
      model: next
    });
    expect(gateway.starts[0]!.settings.model).toEqual(override);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'succeeded');
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '30303030-3030-4303-8303-303030303030',
      kind: 'message',
      text: 'use next override'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.settings.model).toEqual(next);
  });

  it('keeps archived chats read-only and maps missing inputs and unknown fields', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Read only' })
    ).json().data;
    const missing = '31313131-3131-4131-8131-313131313131';
    expect(
      (
        await inject(
          workbench,
          'PATCH',
          `/api/chats/${chat.chatId}/inputs/${missing}`,
          { expectedRevision: 1, text: 'x' }
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await inject(
          workbench,
          'POST',
          `/api/chats/${chat.chatId}/inputs/${missing}/withdraw`,
          { expectedRevision: 1 }
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, { extra: true })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await inject(workbench, 'POST', `/api/chats/${chat.chatId}/reconcile`, { extra: true })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
          expectedRevision: 1,
          model: { ...MODEL, extra: true }
        })
      ).statusCode
    ).toBe(400);

    const archived = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/archive`, {
      expectedRevision: 1
    });
    expect(archived.statusCode).toBe(200);
    expect(
      (
        await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
          inputId: '32323232-3232-4232-8232-323232323232',
          kind: 'message',
          text: 'blocked'
        })
      ).statusCode
    ).toBe(409);
    expect(
      (await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {})).statusCode
    ).toBe(409);
    expect(
      (
        await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
          expectedRevision: archived.json().data.revision,
          model: null
        })
      ).statusCode
    ).toBe(409);
  });

  it('does not block close on a held start and prevents late writes', async () => {
    const gateway = new FakeGateway();
    gateway.holdNextStart();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Close held start' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '33333333-3333-4333-8333-333333333333',
      kind: 'message',
      text: 'held at close'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const started = Date.now();
    await workbench.close();
    expect(Date.now() - started).toBeLessThan(1000);
    gateway.releaseNextStart();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  it('maps invalid fields, directory commands and revision conflicts', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Validation' })
    ).json().data;
    const invalid = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      kind: 'message',
      text: 'x',
      extra: true
    });
    expect(invalid.statusCode).toBe(400);

    const directory = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      kind: 'directory_command',
      text: '/cd /tmp'
    });
    expect(directory.statusCode).toBe(202);
    expect(directory.json().data.status).toBe('rejected');
    expect(directory.json().data.reasonCode).toBe('feature_unavailable');
    expect(gateway.starts).toHaveLength(0);

    const settings = await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
      expectedRevision: 1,
      model: MODEL
    });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().data.settings.model).toEqual(MODEL);
    const follow = await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
      expectedRevision: settings.json().data.revision,
      model: null
    });
    expect(follow.statusCode).toBe(200);
    expect(follow.json().data.settings.model).toBeUndefined();
    const conflict = await inject(workbench, 'PUT', `/api/chats/${chat.chatId}/settings`, {
      expectedRevision: 1,
      model: null
    });
    expect(conflict.statusCode).toBe(409);
  });
});
