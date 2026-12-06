import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import { chatMigrations, createChatModule, type ChatDatabase } from '@workbench/chat';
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
import { createWorkbenchModules, type WorkbenchModules } from '../src/composition.js';
import { openDatabase } from '../src/storage/database.js';
import { acquireServiceLock } from '../src/storage/lock.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_RUNTIME_ID = '55555555-5555-4555-8555-555555555555';
const ROLE_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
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
let catalogArchived = false;
let catalogMissingRoleId: string | undefined;
let catalogTargetRuntimeId: string | undefined;
let catalogGate: Promise<void> | undefined;
let catalogGateEntered: (() => void) | undefined;

function holdCatalogResolution(): { entered: Promise<void>; release: () => void } {
  let enteredResolve: () => void = () => undefined;
  let gateResolve: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  catalogGate = new Promise<void>((resolve) => {
    gateResolve = resolve;
  });
  catalogGateEntered = () => {
    enteredResolve();
  };
  return {
    entered,
    release: () => {
      catalogGate = undefined;
      gateResolve();
    }
  };
}

class FakeGateway implements RuntimeExecutionGateway {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly interrupts: Array<{ executionId: string; operationId: string }> = [];
  readonly reconciles: string[] = [];
  readonly reconcileExistingCalls: string[] = [];
  readonly reconcileExistingStates = new Map<string, ExecutionState>();
  reconcileExistingError: Error | undefined;
  reconcileExistingGate: Promise<void> | undefined;
  releaseReconcileExistingGate: (() => void) | undefined;
  failEventsAfterInterruptCount = 0;
  eventsFailuresObserved = 0;
  holdNextEventsRead = false;
  holdNextEventsReadAfterFailure = false;
  eventsFailureGate: Promise<void> | undefined;
  releaseEventsFailureGate: (() => void) | undefined;
  readonly outcomes: Array<'accepted' | 'busy' | 'unknown' | 'lostAccepted' | 'rejected'> = [];
  readonly states = new Map<string, ExecutionState>();
  readonly waitingStates = new Map<string, ExecutionState>();
  readonly nativeRefs = new Map<string, NativeSessionRef>();
  readonly operationReceipts = new Map<string, ExecutionStartReceipt>();
  readonly getOperationCalls: string[] = [];
  readonly observeCalls: string[] = [];
  readonly eventLog = new Map<string, ExecutionEventPage['events']>();
  readonly #startGates: Promise<void>[] = [];
  readonly #startGateReleases: Array<() => void> = [];
  holdGetOperation = false;
  getOperationGate: Promise<void> | undefined;
  releaseGetOperationGate: (() => void) | undefined;
  holdInterrupts = false;
  interruptReturnsStopped = false;
  releaseInterruptGate: (() => void) | undefined;
  interruptGate: Promise<void> | undefined;
  reconcileGate: Promise<void> | undefined;
  releaseReconcileGate: (() => void) | undefined;
  readonly lastSequenceOverride = new Map<string, number>();
  readonly holdEventsAtCalls = new Set<number>();
  pageLimit: number | undefined;
  eventsCalls = 0;
  eventsFailuresRemaining = 0;
  releaseEventsGate: (() => void) | undefined;
  #next = 0;

  holdNextStart(): void {
    let release: () => void = () => undefined;
    this.#startGates.push(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    this.#startGateReleases.push(release);
  }

  releaseNextStart(): void {
    this.#startGateReleases.shift()?.();
  }

  holdNextGetOperation(): void {
    this.holdGetOperation = true;
    this.getOperationGate = new Promise<void>((resolve) => {
      this.releaseGetOperationGate = resolve;
    });
  }

  releaseNextGetOperation(): void {
    this.releaseGetOperationGate?.();
    this.releaseGetOperationGate = undefined;
    this.holdGetOperation = false;
    this.getOperationGate = undefined;
  }

  holdNextReconcileExisting(): void {
    this.reconcileExistingGate = new Promise<void>((resolve) => {
      this.releaseReconcileExistingGate = resolve;
    });
  }

  releaseNextReconcileExisting(): void {
    this.releaseReconcileExistingGate?.();
    this.releaseReconcileExistingGate = undefined;
    this.reconcileExistingGate = undefined;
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

  holdNextReconcile(): void {
    this.reconcileGate = new Promise<void>((resolve) => {
      this.releaseReconcileGate = resolve;
    });
  }

  releaseNextReconcile(): void {
    this.releaseReconcileGate?.();
    this.releaseReconcileGate = undefined;
    this.reconcileGate = undefined;
  }

  releaseEvents(): void {
    this.releaseEventsGate?.();
    this.releaseEventsGate = undefined;
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    const gate = this.#startGates.shift();
    if (gate) await gate;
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
    if (outcome === 'rejected') {
      return {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'rejected',
        reasonCode: 'runtime_rejected'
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
    if (this.holdGetOperation && this.getOperationGate) await this.getOperationGate;
    return (
      this.operationReceipts.get(operationId) ?? {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId,
        status: 'unknown',
        reasonCode: 'not_implemented_in_fake'
      }
    );
  }

  #snapshot(
    executionId: Uuid,
    state: ExecutionState,
    reasonCode?: string
  ): ExecutionSnapshot {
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
      ...(reasonCode === undefined ? {} : { reasonCode }),
      ...(state === 'failed' ? { reasonCode: 'fake_failed' } : {})
    };
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    this.observeCalls.push(executionId);
    const state = this.states.get(executionId);
    if (!state) throw new Error('execution not found');
    return this.#snapshot(executionId, state);
  }

  async reconcileExisting(executionId: Uuid): Promise<ExecutionSnapshot> {
    this.reconcileExistingCalls.push(executionId);
    if (this.reconcileExistingGate !== undefined) {
      await this.reconcileExistingGate;
    }
    if (this.reconcileExistingError !== undefined) throw this.reconcileExistingError;
    const state =
      this.reconcileExistingStates.get(executionId) ?? this.states.get(executionId);
    if (!state) throw new Error('execution not found');
    return this.#snapshot(executionId, state);
  }

  async events(executionId: Uuid, afterSequence: number, limit = 200): Promise<ExecutionEventPage> {
    this.eventsCalls += 1;
    if (this.holdNextEventsRead) {
      this.holdNextEventsRead = false;
      this.eventsFailureGate = new Promise<void>((resolve) => {
        this.releaseEventsFailureGate = resolve;
      });
      await this.eventsFailureGate;
    }
    if (this.eventsFailuresRemaining > 0) {
      this.eventsFailuresRemaining -= 1;
      this.eventsFailuresObserved += 1;
      if (this.holdNextEventsReadAfterFailure) this.holdNextEventsRead = true;
      throw new Error('event read failed');
    }
    if (this.holdEventsAtCalls.has(this.eventsCalls)) {
      this.holdEventsAtCalls.delete(this.eventsCalls);
      await new Promise<void>((resolve) => {
        this.releaseEventsGate = resolve;
      });
    }
    const all = this.eventLog.get(executionId) ?? [];
    const remaining = all.filter((event) => event.sequence > afterSequence);
    const pageSize = Math.min(limit, this.pageLimit ?? limit);
    const events = remaining.slice(0, pageSize);
    return {
      events,
      nextSequence: events[events.length - 1]?.sequence ?? afterSequence,
      hasMore: remaining.length > events.length
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interrupts.push({ executionId, operationId });
    if (this.holdInterrupts && this.interruptGate) await this.interruptGate;
    this.states.set(executionId, 'interrupted');
    if (this.interruptReturnsStopped && this.failEventsAfterInterruptCount > 0) {
      this.eventsFailuresRemaining += this.failEventsAfterInterruptCount;
      this.failEventsAfterInterruptCount = 0;
      this.holdNextEventsReadAfterFailure = true;
    }
    return { operationId, status: this.interruptReturnsStopped ? 'stopped' : 'accepted' };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    this.reconciles.push(executionId);
    if (this.reconcileGate !== undefined) await this.reconcileGate;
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

  async summarizeUsage(): Promise<never> {
    throw new Error('summarizeUsage not implemented in test double');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('summarizeKindUsage not implemented in test double');
  }
}

const fakeCatalog = {
  async getRole(reference: { roleId: string }) {
    if (catalogMissingRoleId === reference.roleId) {
      throw Object.assign(new Error('Role not found'), { reasonCode: 'role_not_found' });
    }
    return {
      roleId: reference.roleId,
      name: 'Developer',
      description: 'engineering role',
      instructions: 'do the work',
      revision: catalogRevision,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
      archived: catalogArchived,
      resources: [],
      missing: catalogRunnable ? [] : ['model'],
      runnable: catalogRunnable
    };
  },
  async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
    if (catalogGate !== undefined) {
      catalogGateEntered?.();
      await catalogGate;
    }
    return {
      role: request.roleRef,
      runtimeId:
        request.roleRef.roleId === ROLE_ID
          ? RUNTIME_ID
          : (catalogTargetRuntimeId ?? RUNTIME_ID),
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

async function appWithRuntimeClose(
  gateway: FakeGateway,
  onRuntimeClose: () => void
): Promise<{ workbench: WorkbenchApp; chatHandle: ReturnType<typeof openDatabase>; dataDir: string }> {
  const dataDir = temporaryDirectory();
  const chatHandle = openDatabase({
    dataDir: path.join(dataDir, 'chat-db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const base = createWorkbenchModules({
    runtimeExecutionGateway: gateway,
    catalogService: fakeCatalog,
    chatDatabase: chatHandle.db as unknown as ChatDatabase,
    chatDefaultWorkspaceDirectory: path.join(dataDir, 'chat-workspace'),
    chatPollIntervalMs: 60_000
  });
  const modules: WorkbenchModules = {
    ...base,
    runtime: {
      ...base.runtime,
      close: async () => {
        onRuntimeClose();
        await base.runtime.close();
      }
    }
  };
  const workbench = await createWorkbenchApp({ dataDir, modules });
  openApps.push(workbench);
  return { workbench, chatHandle, dataDir };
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

async function closeIntoPersistedExecution(
  gateway: FakeGateway,
  state: ExecutionState,
  inputId: string
): Promise<{
  readonly dataDir: string;
  readonly chat: { readonly chatId: string; readonly revision: number };
  readonly executionId: string;
  readonly nativeSessionRef: NativeSessionRef;
}> {
  const dataDir = temporaryDirectory();
  const first = await createWorkbenchApp({
    dataDir,
    catalogService: fakeCatalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 10
  });
  const chat = (
    await inject(first, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: `Persisted ${state}`
    })
  ).json().data;
  await inject(first, 'POST', `/api/chats/${chat.chatId}/inputs`, {
    inputId,
    kind: 'message',
    text: `persisted ${state}`
  });
  const executionId = await waitFor(async () => {
    const response = await inject(first, 'GET', `/api/chats/${chat.chatId}`);
    const current = response.json().data;
    return current.currentExecutionId !== undefined &&
      current.nativeSessionRef !== undefined
      ? current.currentExecutionId as string
      : undefined;
  });
  if (state !== 'running') {
    gateway.states.set(executionId, state);
    await waitFor(async () => {
      const response = await inject(first, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentExecutionState === state ? true : undefined;
    });
  }
  const summary = (await inject(first, 'GET', `/api/chats/${chat.chatId}`)).json().data;
  await first.close();
  // The fake Runtime does not implement a hard process exit. Let the closed
  // facade quiesce, then persist the exact state a previous process could
  // leave behind, without touching ids, history or the operation.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const reopened = openDatabase({
    dataDir,
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  try {
    reopened.db
      .prepare(
        `UPDATE chat_chats
         SET current_execution_state = ?, queue_paused = 0, updated_at = ?
         WHERE chat_id = ? AND current_input_id = ? AND current_execution_id = ?`
      )
      .run(state, new Date().toISOString(), chat.chatId, inputId, executionId);
    reopened.db
      .prepare(
        `UPDATE chat_inputs
         SET status = ?, reason_code = NULL, updated_at = ?
         WHERE input_id = ? AND chat_id = ? AND execution_id = ?`
      )
      .run(state, new Date().toISOString(), inputId, chat.chatId, executionId);
  } finally {
    reopened.close();
  }
  return {
    dataDir,
    chat: { chatId: chat.chatId, revision: chat.revision },
    executionId,
    nativeSessionRef: summary.nativeSessionRef as NativeSessionRef
  };
}

function readControl(
  workbench: WorkbenchApp,
  operationId: string
):
  | {
      status: string;
      receipt_json: string;
      target_input_id?: string;
      target_execution_id?: string;
    }
  | undefined {
  return workbench.database.db
    .prepare(
      `SELECT status, receipt_json, target_input_id, target_execution_id
       FROM chat_controls WHERE operation_id = ?`
    )
    .get(operationId) as
    | {
        status: string;
        receipt_json: string;
        target_input_id?: string;
        target_execution_id?: string;
      }
    | undefined;
}

async function runStaleAdmissionCase(status: 'busy' | 'rejected'): Promise<void> {
  const dataDir = temporaryDirectory();
  const chatHandle = openDatabase({
    dataDir: path.join(dataDir, 'stale-chat-db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const gateway = new FakeGateway();
  gateway.outcomes.push('busy');
  gateway.holdNextStart();
  gateway.holdNextStart();
  gateway.holdNextGetOperation();
  let clock = Date.parse('2026-11-13T00:00:00.000Z');
  const makeFacade = () =>
    createChatModule({
      database: chatHandle.db as unknown as ChatDatabase,
      catalog: fakeCatalog,
      runtime: gateway,
      defaultWorkspaceDirectory: dataDir,
      pollIntervalMs: 60_000,
      now: () => new Date(clock).toISOString()
    });
  const a = makeFacade();
  const b = makeFacade();
  let aReconcile: Promise<unknown> | undefined;
  let bReconcile: Promise<unknown> | undefined;
  try {
    const chat = await a.service.create({ roleId: ROLE_ID, title: `Stale ${status}` });
    const inputId =
      status === 'busy'
        ? '86868686-8686-4686-8686-868686868686'
        : '89898989-8989-4989-8989-898989898989';
    const stopOperationId =
      status === 'busy'
        ? '87878787-8787-4787-8787-878787878787'
        : '8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a';
    await a.service.submit(chat.chatId, {
      inputId,
      kind: 'message',
      text: `stale ${status} admission`
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const firstOperation = gateway.starts[0]!.operationId;

    bReconcile = b.service.reconcile(chat.chatId);
    await waitFor(async () => (gateway.getOperationCalls.length === 1 ? true : undefined));
    expect(gateway.getOperationCalls[0]).toBe(firstOperation);

    gateway.releaseNextStart();
    await waitFor(async () => {
      const summary = await a.service.read(chat.chatId);
      return summary.currentInputId === undefined ? true : undefined;
    });
    const pending = await a.service.readInput(chat.chatId, inputId);
    expect(pending.status).toBe('pending');
    clock += 200_000;
    aReconcile = a.service.reconcile(chat.chatId);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const secondOperation = gateway.starts[1]!.operationId;
    expect(secondOperation).not.toBe(firstOperation);

    const stop = await a.service.stop(chat.chatId, { operationId: stopOperationId });
    expect(stop.status).toBe('accepted');
    const controlBefore = chatHandle.db
      .prepare('SELECT status, target_input_id, target_execution_id FROM chat_controls WHERE operation_id = ?')
      .get(stopOperationId) as {
      status: string;
      target_input_id: string;
      target_execution_id: string | null;
    };
    expect(controlBefore).toMatchObject({
      status: 'accepted',
      target_input_id: inputId,
      target_execution_id: null
    });
    const recordsBefore = await a.service.records(chat.chatId, 0, 500);

    gateway.operationReceipts.set(firstOperation, {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: firstOperation,
      status,
      reasonCode: `runtime_${status}`
    });
    gateway.releaseNextGetOperation();
    await bReconcile;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const summary = await a.service.read(chat.chatId);
    expect(summary.currentInputId).toBe(inputId);
    expect(summary.currentExecutionId).toBeUndefined();
    expect(summary.queuePaused).toBe(true);
    const input = await a.service.readInput(chat.chatId, inputId);
    expect(input.status).toBe('preparing');
    expect(input.operationId).toBe(secondOperation);
    const control = chatHandle.db
      .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(stopOperationId) as { status: string; receipt_json: string };
    expect(control.status).toBe('accepted');
    expect(JSON.parse(control.receipt_json).status).toBe('accepted');
    const recordsAfter = await a.service.records(chat.chatId, 0, 500);
    expect(recordsAfter.records).toHaveLength(recordsBefore.records.length);

    gateway.releaseNextStart();
    await aReconcile;
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    expect(gateway.interrupts[0]).toMatchObject({
      executionId: '00000000-0000-4000-8000-000000000001',
      operationId: stopOperationId
    });
  } finally {
    gateway.releaseNextStart();
    gateway.releaseNextStart();
    gateway.releaseNextGetOperation();
    await aReconcile?.catch(() => undefined);
    await bReconcile?.catch(() => undefined);
    await a.close();
    await b.close();
    chatHandle.close();
  }
}

afterEach(async () => {
  catalogRevision = 1;
  catalogRunnable = true;
  catalogGate = undefined;
  catalogGateEntered = undefined;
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

  it.each(['running', 'waiting'] as const)(
    'reconciles a persisted %s turn once at startup and pauses when the old process is gone',
    async (state) => {
      const inputId =
        state === 'running'
          ? '60606060-6060-4060-8060-606060606060'
          : '61616161-6161-4161-8161-616161616161';
      const firstGateway = new FakeGateway();
      const persisted = await closeIntoPersistedExecution(firstGateway, state, inputId);
      const secondGateway = new FakeGateway();
      secondGateway.states.set(persisted.executionId, state);
      secondGateway.reconcileExistingStates.set(persisted.executionId, 'unknown');
      const second = await createWorkbenchApp({
        dataDir: persisted.dataDir,
        catalogService: fakeCatalog,
        runtimeExecutionGateway: secondGateway,
        chatPollIntervalMs: 10
      });
      openApps.push(second);
      await waitFor(async () => {
        const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
        return response.json().data.currentExecutionState === 'unknown' &&
          response.json().data.queuePaused === true
          ? true
          : undefined;
      });
      const summary = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
      const input = (
        await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/inputs/${inputId}`)
      ).json().data;
      expect(secondGateway.starts).toHaveLength(0);
      expect(secondGateway.reconciles).toHaveLength(0);
      expect(secondGateway.reconcileExistingCalls).toEqual([persisted.executionId]);
      expect(secondGateway.observeCalls).toHaveLength(0);
      expect(summary.currentInputId).toBe(inputId);
      expect(summary.currentExecutionId).toBe(persisted.executionId);
      expect(summary.nativeSessionRef).toEqual(persisted.nativeSessionRef);
      expect(input.status).toBe('unknown');
      const queuedInputId =
        state === 'running'
          ? '69696969-6969-4969-8969-696969696969'
          : '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a';
      const queued = await inject(
        second,
        'POST',
        `/api/chats/${persisted.chat.chatId}/inputs`,
        { inputId: queuedInputId, kind: 'message', text: 'queued after startup unknown' }
      );
      expect(queued.statusCode).toBe(202);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const after = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
      const queuedState = (
        await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/inputs/${queuedInputId}`)
      ).json().data;
      expect(after.currentExecutionState).toBe('unknown');
      expect(after.currentInputId).toBe(inputId);
      expect(after.currentExecutionId).toBe(persisted.executionId);
      expect(after.queuePaused).toBe(true);
      expect(queuedState.status).toBe('pending');
      expect(secondGateway.starts).toHaveLength(0);
      expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
    }
  );

  it('drains the terminal tail returned by startup reconcile before finalizing', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '62626262-6262-4262-8262-626262626262'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'succeeded');
    secondGateway.eventLog.set(persisted.executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.000Z',
        data: { assistantMessageID: 'msg_startup_tail', ordinal: 0, delta: 'tail one' }
      },
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 2,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.001Z',
        data: { assistantMessageID: 'msg_startup_tail', ordinal: 1, delta: ' tail two' }
      }
    ]);
    secondGateway.lastSequenceOverride.set(persisted.executionId, 2);
    secondGateway.holdEventsAtCalls.add(1);
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () =>
      secondGateway.releaseEventsGate !== undefined ? true : undefined
    );
    const pending = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(pending.currentInputId).toBe('62626262-6262-4262-8262-626262626262');
    expect(secondGateway.reconcileExistingCalls).toEqual([persisted.executionId]);
    secondGateway.releaseEvents();
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const input = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/62626262-6262-4262-8262-626262626262`
      )
    ).json().data;
    const records = (
      await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/records?after=0&limit=100`)
    ).json().data.records;
    expect(input.status).toBe('succeeded');
    expect(
      records
        .filter((record: { executionId?: string }) => record.executionId === persisted.executionId)
        .map((record: { runtimeSequence?: number }) => record.runtimeSequence)
    ).toEqual([1, 2]);
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
  });

  it('checks a persisted running turn only once and continues observation when it is still running', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '63636363-6363-4363-8363-636363636363'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'running');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => (secondGateway.reconcileExistingCalls.length === 1 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
    expect(secondGateway.starts).toHaveLength(0);
    const stillRunning = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(stillRunning.currentExecutionState).toBe('running');
    expect(stillRunning.queuePaused).toBe(false);
    secondGateway.states.set(persisted.executionId, 'succeeded');
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
    expect(secondGateway.starts).toHaveLength(0);
  });

  it('ignores a late startup reconcile response after Chat close', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '66666666-6666-4666-8666-666666666666'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.holdNextReconcileExisting();
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    await waitFor(async () => (secondGateway.reconcileExistingCalls.length === 1 ? true : undefined));
    const closing = second.close();
    secondGateway.releaseNextReconcileExisting();
    await closing;
    const reopened = openDatabase({
      dataDir: persisted.dataDir,
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    try {
      const input = reopened.db
        .prepare('SELECT status, execution_id FROM chat_inputs WHERE input_id = ?')
        .get('66666666-6666-4666-8666-666666666666') as { status: string; execution_id: string };
      const chat = reopened.db
        .prepare('SELECT current_execution_state, queue_paused FROM chat_chats WHERE chat_id = ?')
        .get(persisted.chat.chatId) as { current_execution_state: string; queue_paused: number };
      expect(input).toMatchObject({
        status: 'running',
        execution_id: persisted.executionId
      });
      expect(chat).toMatchObject({ current_execution_state: 'running', queue_paused: 0 });
    } finally {
      reopened.close();
    }
  });

  it('does not startup-reconcile a fresh execution', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', {
        roleId: ROLE_ID,
        title: 'Fresh execution'
      })
    ).json().data;
    const inputId = '67676767-6767-4767-8767-676767676767';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'fresh run'
    });
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentExecutionState === 'running' ? true : undefined;
    });
    expect(gateway.reconcileExistingCalls).toHaveLength(0);
    expect(gateway.starts).toHaveLength(1);
  });

  it('does not startup-reconcile an execution already persisted terminal', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '68686868-6868-4868-8868-686868686868'
    );
    const terminal = openDatabase({
      dataDir: persisted.dataDir,
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    try {
      terminal.db
        .prepare(
          `UPDATE chat_chats SET current_execution_state = 'succeeded', queue_paused = 0
           WHERE chat_id = ?`
        )
        .run(persisted.chat.chatId);
      terminal.db
        .prepare(
          `UPDATE chat_inputs SET status = 'succeeded', reason_code = NULL
           WHERE input_id = ?`
        )
        .run('68686868-6868-4868-8868-686868686868');
    } finally {
      terminal.close();
    }
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'succeeded');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    expect(secondGateway.reconcileExistingCalls).toHaveLength(0);
    expect(secondGateway.starts).toHaveLength(0);
  });

  it('retries a failed event read without turning a running turn into startup unknown', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', {
        roleId: ROLE_ID,
        title: 'Event retry'
      })
    ).json().data;
    const inputId = '6c6c6c6c-6c6c-4c6c-8c6c-6c6c6c6c6c6c';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'retry the event tail'
    });
    const executionId = await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      const current = response.json().data;
      return current.currentExecutionId !== undefined &&
        current.currentExecutionState === 'running'
        ? current.currentExecutionId as string
        : undefined;
    });
    gateway.eventsFailuresRemaining = 1;
    await waitFor(async () => {
      const records = (
        await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`)
      ).json().data.records;
      return records.some(
        (record: { kind: string; data?: { reasonCode?: string } }) =>
          record.kind === 'runtime.unknown' &&
          record.data?.reasonCode === 'runtime_observation_failed'
      )
        ? true
        : undefined;
    });
    const paused = (await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data;
    expect(paused.currentExecutionState).toBe('running');
    expect(paused.queuePaused).toBe(true);
    gateway.states.set(executionId, 'succeeded');
    gateway.eventLog.set(executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.000Z',
        data: { assistantMessageID: 'msg_retry_tail', ordinal: 0, delta: 'retried' }
      }
    ]);
    gateway.lastSequenceOverride.set(executionId, 1);
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const input = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`)
    ).json().data;
    expect(input.status).toBe('succeeded');
    expect(gateway.reconcileExistingCalls).toHaveLength(0);
  });

  it('pauses on startup reconcile failure without observing the old running snapshot again', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '64646464-6464-4464-8464-646464646464'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingError = new Error('reconcile transport failed');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.queuePaused === true
        ? true
        : undefined;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const summary = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(summary.currentExecutionState).toBe('unknown');
    expect(summary.queuePaused).toBe(true);
    expect(secondGateway.reconcileExistingCalls).toEqual([persisted.executionId]);
    expect(secondGateway.observeCalls).toHaveLength(0);
    expect(secondGateway.starts).toHaveLength(0);
    expect(summary.currentInputId).toBe('64646464-6464-4464-8464-646464646464');
    expect(summary.currentExecutionId).toBe(persisted.executionId);
    expect(summary.nativeSessionRef).toEqual(persisted.nativeSessionRef);
    const queued = await inject(
      second,
      'POST',
      `/api/chats/${persisted.chat.chatId}/inputs`,
      {
        inputId: '6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b',
        kind: 'message',
        text: 'queued after startup error'
      }
    );
    expect(queued.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const after = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(after.currentExecutionState).toBe('unknown');
    expect(after.currentInputId).toBe('64646464-6464-4464-8464-646464646464');
    expect(after.currentExecutionId).toBe(persisted.executionId);
    expect(after.queuePaused).toBe(true);
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
  });

  it('keeps the legacy observation path when the gateway has no reconcileExisting capability', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '65656565-6565-4565-8565-656565656565'
    );
    const secondGateway = new FakeGateway();
    Object.defineProperty(secondGateway, 'reconcileExisting', { value: undefined });
    secondGateway.states.set(persisted.executionId, 'running');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => (secondGateway.observeCalls.length > 0 ? true : undefined));
    const summary = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(summary.currentExecutionState).toBe('running');
    expect(summary.queuePaused).toBe(false);
    expect(secondGateway.starts).toHaveLength(0);
  });

  it('drains an explicit stop tail through the startup unknown pin', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'unknown');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.currentInputId === '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f'
        ? true
        : undefined;
    });
    secondGateway.interruptReturnsStopped = true;
    secondGateway.eventLog.set(persisted.executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.000Z',
        data: { assistantMessageID: 'msg_stop_tail', ordinal: 0, delta: 'stop tail' }
      }
    ]);
    secondGateway.lastSequenceOverride.set(persisted.executionId, 1);
    const stopOperationId = '73737373-7373-4373-8373-737373737373';
    const stop = await inject(second, 'POST', `/api/chats/${persisted.chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.statusCode).toBe(202);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const input = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f`
      )
    ).json().data;
    expect(input.status).toBe('interrupted');
    expect(readControl(second, stopOperationId)).toMatchObject({ status: 'stopped' });
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
  });

  it('retries a failed post-stop event read and drains the exact stopped tail', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '74747474-7474-4474-8474-747474747474'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.nativeRefs.set(persisted.executionId, persisted.nativeSessionRef);
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'unknown');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.currentInputId === '74747474-7474-4474-8474-747474747474'
        ? true
        : undefined;
    });
    const successorId = '75757575-7575-4575-8575-757575757575';
    const queued = await inject(second, 'POST', `/api/chats/${persisted.chat.chatId}/inputs`, {
      inputId: successorId,
      kind: 'message',
      text: 'successor waits for the stopped tail'
    });
    expect(queued.statusCode).toBe(202);
    secondGateway.interruptReturnsStopped = true;
    secondGateway.failEventsAfterInterruptCount = 2;
    secondGateway.eventLog.set(persisted.executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.000Z',
        data: { assistantMessageID: 'msg_post_stop', ordinal: 0, delta: 'stopped ' }
      },
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 2,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.001Z',
        data: { assistantMessageID: 'msg_post_stop', ordinal: 1, delta: 'tail' }
      }
    ]);
    secondGateway.lastSequenceOverride.set(persisted.executionId, 2);
    try {
    const stopOperationId = '76767676-7676-4676-8676-767676767676';
    const stop = await inject(second, 'POST', `/api/chats/${persisted.chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.statusCode).toBe(202);
    await waitFor(async () =>
      secondGateway.eventsFailureGate !== undefined ? true : undefined
    );
    const failed = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    const failedInput = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/74747474-7474-4474-8474-747474747474`
      )
    ).json().data;
    expect(failed.currentInputId).toBe('74747474-7474-4474-8474-747474747474');
    expect(failed.currentExecutionId).toBe(persisted.executionId);
    expect(failed.queuePaused).toBe(true);
    expect(readControl(second, stopOperationId)).toMatchObject({ status: 'accepted' });
    expect(secondGateway.interrupts).toHaveLength(1);
    expect(secondGateway.starts).toHaveLength(0);
    const recordsBeforeRetry = (
      await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/records?after=0&limit=100`)
    ).json().data.records;
    expect(
      recordsBeforeRetry.filter(
        (record: { executionId?: string }) => record.executionId === persisted.executionId
      )
    ).toHaveLength(0);
    const diagnosticCount = (records: readonly { kind: string; data?: { executionId?: string; reasonCode?: string } }[]) =>
      records.filter(
        (record) =>
          record.kind === 'runtime.unknown' &&
          record.data?.executionId === persisted.executionId &&
          record.data?.reasonCode === 'runtime_observation_failed'
      ).length;
    expect(diagnosticCount(recordsBeforeRetry)).toBe(1);
    secondGateway.releaseEventsFailureGate?.();
    secondGateway.eventsFailureGate = undefined;
    secondGateway.releaseEventsFailureGate = undefined;
    await waitFor(async () =>
      secondGateway.eventsFailuresObserved >= 2 &&
      secondGateway.eventsFailureGate !== undefined
        ? true
        : undefined
    );
    const failedAgain = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    const failedAgainInput = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/74747474-7474-4474-8474-747474747474`
      )
    ).json().data;
    const recordsAfterSecondFailure = (
      await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/records?after=0&limit=100`)
    ).json().data.records;
    expect(failedAgain.revision).toBe(failed.revision);
    expect(failedAgainInput.revision).toBe(failedInput.revision);
    expect(failedAgain.currentInputId).toBe(failed.currentInputId);
    expect(failedAgain.currentExecutionId).toBe(failed.currentExecutionId);
    expect(failedAgain.queuePaused).toBe(failed.queuePaused);
    expect(readControl(second, stopOperationId)).toMatchObject({ status: 'accepted' });
    expect(diagnosticCount(recordsAfterSecondFailure)).toBe(1);
    secondGateway.releaseEventsFailureGate?.();
    secondGateway.eventsFailureGate = undefined;
    secondGateway.releaseEventsFailureGate = undefined;
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const summary = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    const input = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/74747474-7474-4474-8474-747474747474`
      )
    ).json().data;
    const successor = (
      await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/inputs/${successorId}`)
    ).json().data;
    const records = (
      await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/records?after=0&limit=100`)
    ).json().data.records;
    expect(input.status).toBe('interrupted');
    expect(summary.currentInputId).toBeUndefined();
    expect(summary.currentExecutionId).toBeUndefined();
    expect(summary.nativeSessionRef).toEqual(persisted.nativeSessionRef);
    expect(summary.queuePaused).toBe(true);
    expect(successor.status).toBe('pending');
    expect(readControl(second, stopOperationId)).toMatchObject({ status: 'stopped' });
    expect(secondGateway.interrupts).toHaveLength(1);
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
    expect(
      records
        .filter((record: { executionId?: string }) => record.executionId === persisted.executionId)
        .map((record: { runtimeSequence?: number }) => record.runtimeSequence)
    ).toEqual([1, 2]);
    } finally {
      secondGateway.releaseEventsFailureGate?.();
      secondGateway.eventsFailureGate = undefined;
      secondGateway.releaseEventsFailureGate = undefined;
    }
  });

  it('pins startup unknown when the first event read fails after reconcile', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '6d6d6d6d-6d6d-4d6d-8d6d-6d6d6d6d6d6d'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'unknown');
    secondGateway.eventsFailuresRemaining = 1;
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.queuePaused === true
        ? true
        : undefined;
    });
    const queued = await inject(
      second,
      'POST',
      `/api/chats/${persisted.chat.chatId}/inputs`,
      {
        inputId: '6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e',
        kind: 'message',
        text: 'queued after event failure'
      }
    );
    expect(queued.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const after = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(after.currentExecutionState).toBe('unknown');
    expect(after.currentInputId).toBe('6d6d6d6d-6d6d-4d6d-8d6d-6d6d6d6d6d6d');
    expect(after.currentExecutionId).toBe(persisted.executionId);
    expect(after.queuePaused).toBe(true);
    expect(
      (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}/inputs/6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e`))
        .json().data.status
    ).toBe('pending');
    expect(secondGateway.starts).toHaveLength(0);
    expect(secondGateway.reconcileExistingCalls).toHaveLength(1);
  });

  it('keeps startup unknown pinned while explicit reconcile is pending', async () => {
    const firstGateway = new FakeGateway();
    const persisted = await closeIntoPersistedExecution(
      firstGateway,
      'running',
      '71717171-7171-4171-8171-717171717171'
    );
    const secondGateway = new FakeGateway();
    secondGateway.states.set(persisted.executionId, 'running');
    secondGateway.reconcileExistingStates.set(persisted.executionId, 'unknown');
    const second = await createWorkbenchApp({
      dataDir: persisted.dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentExecutionState === 'unknown' ? true : undefined;
    });
    secondGateway.holdNextReconcile();
    const reconciling = inject(second, 'POST', `/api/chats/${persisted.chat.chatId}/reconcile`, {});
    await waitFor(async () => (secondGateway.reconciles.length === 1 ? true : undefined));
    const queued = await inject(
      second,
      'POST',
      `/api/chats/${persisted.chat.chatId}/inputs`,
      {
        inputId: '72727272-7272-4272-8272-727272727272',
        kind: 'message',
        text: 'queued while reconcile pending'
      }
    );
    expect(queued.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const pending = (await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`)).json().data;
    expect(pending.currentExecutionState).toBe('unknown');
    expect(pending.currentInputId).toBe('71717171-7171-4171-8171-717171717171');
    expect(pending.currentExecutionId).toBe(persisted.executionId);
    expect(pending.queuePaused).toBe(true);
    expect(secondGateway.starts).toHaveLength(0);
    secondGateway.states.set(persisted.executionId, 'succeeded');
    secondGateway.eventLog.set(persisted.executionId, [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: persisted.executionId,
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-27T00:00:00.000Z',
        data: { assistantMessageID: 'msg_explicit_tail', ordinal: 0, delta: 'explicit tail' }
      }
    ]);
    secondGateway.lastSequenceOverride.set(persisted.executionId, 1);
    secondGateway.releaseNextReconcile();
    await reconciling;
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${persisted.chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const input = (
      await inject(
        second,
        'GET',
        `/api/chats/${persisted.chat.chatId}/inputs/71717171-7171-4171-8171-717171717171`
      )
    ).json().data;
    expect(input.status).toBe('succeeded');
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
      text: '/cd'
    });
    expect(directory.statusCode).toBe(400);
    expect(directory.json().error).toBe('directory_command_missing_path');
    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/40404040-4040-4404-8404-404040404040/retry`,
      { inputId: '41414141-4141-4414-8414-414141414141' }
    );
    expect(retry.statusCode).toBe(404);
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

  it('checks a persisted unknown execution once on restart', async () => {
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
        payload: JSON.stringify({ roleId: ROLE_ID, title: 'Known unknown recovery' })
      })
    ).json().data;
    const inputId = '50505050-5050-4050-8050-505050505050';
    await first.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ inputId, kind: 'message', text: 'known unknown' })
    });
    const executionId = '00000000-0000-4000-8000-000000000001';
    await waitFor(async () => {
      const response = await first.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionId === executionId ? true : undefined;
    });
    firstGateway.states.set(executionId, 'unknown');
    await waitFor(async () => {
      const response = await first.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.queuePaused === true
        ? true
        : undefined;
    });
    await first.close();

    const secondGateway = new FakeGateway();
    secondGateway.states.set(executionId, 'succeeded');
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
    expect(secondGateway.observeCalls).toContain(executionId);
    const input = await second.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/inputs/${inputId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(input.json().data.status).toBe('succeeded');

    const stillDataDir = temporaryDirectory();
    const thirdGateway = new FakeGateway();
    const third = await createWorkbenchApp({
      dataDir: stillDataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: thirdGateway,
      chatPollIntervalMs: 10
    });
    const stillChat = (
      await third.app.inject({
        method: 'POST',
        url: '/api/chats',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ roleId: ROLE_ID, title: 'Bounded unknown' })
      })
    ).json().data;
    const stillInputId = '51515151-5151-4151-8151-515151515151';
    await third.app.inject({
      method: 'POST',
      url: `/api/chats/${stillChat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ inputId: stillInputId, kind: 'message', text: 'bounded unknown' })
    });
    await waitFor(async () => {
      const response = await third.app.inject({
        method: 'GET',
        url: `/api/chats/${stillChat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionId === executionId ? true : undefined;
    });
    thirdGateway.states.set(executionId, 'unknown');
    await waitFor(async () => {
      const response = await third.app.inject({
        method: 'GET',
        url: `/api/chats/${stillChat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.queuePaused === true
        ? true
        : undefined;
    });
    await third.close();

    const stillUnknownGateway = new FakeGateway();
    stillUnknownGateway.states.set(executionId, 'unknown');
    const stillUnknown = await createWorkbenchApp({
      dataDir: stillDataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: stillUnknownGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(stillUnknown);
    await waitFor(async () => (stillUnknownGateway.observeCalls.length === 1 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(stillUnknownGateway.observeCalls).toHaveLength(1);
    expect(stillUnknownGateway.starts).toHaveLength(0);
    const bounded = await stillUnknown.app.inject({
      method: 'GET',
      url: `/api/chats/${stillChat.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(bounded.json().data.queuePaused).toBe(true);
    expect(bounded.json().data.currentExecutionId).toBe(executionId);
    expect(bounded.json().data.currentInputId).toBe(stillInputId);
  });

  it('continues a held-start stop on the late execution after resume', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Held stop resume' })
    ).json().data;
    const inputId = '52525252-5252-4252-8252-525252525252';
    gateway.holdNextStart();
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'held start'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stopOperationId = '53535353-5353-4353-8353-535353535353';
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    gateway.releaseNextStart();
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    expect(gateway.interrupts[0]).toMatchObject({
      executionId: '00000000-0000-4000-8000-000000000001',
      operationId: stopOperationId
    });
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const nextInputId = '54545454-5454-4454-8454-545454545454';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: nextInputId,
      kind: 'message',
      text: 'after held resume'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.input.text).toBe('after held resume');
  });

  it('keeps a held stop paused without resume and targets no later input', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Held stop only' })
    ).json().data;
    gateway.holdNextStart();
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '55555555-5555-4555-8555-555555555555',
      kind: 'message',
      text: 'held without resume'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '56565656-5656-4656-8656-565656565656'
    });
    expect(stop.json().data.status).toBe('accepted');
    gateway.releaseNextStart();
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '57575757-5757-4757-8757-575757575757',
      kind: 'message',
      text: 'must stay queued'
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gateway.starts).toHaveLength(1);
    const summary = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(summary.json().data.queuePaused).toBe(true);
    expect(summary.json().data.currentInputId).toBeUndefined();
  });

  it('converges a stop whose target was rejected before Runtime.start', async () => {
    catalogRunnable = false;
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Pre-start stop' })
    ).json().data;
    const inputId = '71717171-7171-4171-8171-717171717171';
    const gate = holdCatalogResolution();
    try {
      await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId,
        kind: 'message',
        text: 'never starts'
      });
      await gate.entered;
      const preparing = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      expect(preparing.json().data.currentInputId).toBe(inputId);
      const stopOperationId = '72727272-7272-4272-8272-727272727272';
      const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
        operationId: stopOperationId
      });
      expect(stop.json().data.status).toBe('accepted');
      gate.release();
      await waitFor(async () => {
        const control = workbench.database.db
          .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
          .get(stopOperationId) as { status: string } | undefined;
        return control?.status === 'stopped' ? true : undefined;
      });
      expect(gateway.starts).toHaveLength(0);
      const control = workbench.database.db
        .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
        .get(stopOperationId) as { status: string; receipt_json: string };
      expect(control.status).toBe('stopped');
      expect(JSON.parse(control.receipt_json)).toMatchObject({
        operationId: stopOperationId,
        status: 'stopped',
        reasonCode: 'target_not_started'
      });
      const failedInput = await inject(
        workbench,
        'GET',
        `/api/chats/${chat.chatId}/inputs/${inputId}`
      );
      expect(failedInput.json().data.status).toBe('rejected');
      expect(failedInput.json().data.operationId).toBeUndefined();
      const paused = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      expect(paused.json().data.queuePaused).toBe(true);
      expect(paused.json().data.currentInputId).toBeUndefined();
      const revision = paused.json().data.revision;
      const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
        operationId: stopOperationId
      });
      expect(replay.statusCode).toBe(202);
      expect(replay.json().data).toMatchObject({
        status: 'stopped',
        reasonCode: 'target_not_started'
      });
      const afterReplay = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      expect(afterReplay.json().data.revision).toBe(revision);
      expect(afterReplay.json().data.queuePaused).toBe(true);
      expect(gateway.interrupts).toHaveLength(0);

      await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
      catalogRunnable = true;
      await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
        inputId: '73737373-7373-4373-8373-737373737373',
        kind: 'message',
        text: 'start after old stop'
      });
      await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
      expect(gateway.interrupts).toHaveLength(0);
      const newStop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
        operationId: '74747474-7474-4474-8474-747474747474'
      });
      expect(newStop.statusCode).toBe(202);
      expect(newStop.json().data.status).toBe('accepted');
      await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
      expect(gateway.interrupts[0]).toMatchObject({
        executionId: '00000000-0000-4000-8000-000000000001'
      });
    } finally {
      gate.release();
      catalogRunnable = true;
    }
  });

  it('keeps a stop unresolved when the target operation may have been accepted', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('unknown');
    gateway.holdNextStart();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Unresolved stop' })
    ).json().data;
    const inputId = '75757575-7575-4575-8575-757575757575';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'unknown start'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stopOperationId = '76767676-7676-4676-8676-767676767676';
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    gateway.releaseNextStart();
    await waitFor(async () => {
      const input = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`);
      return input.json().data.status === 'unknown' ? true : undefined;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const control = await workbench.database.db
      .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(stopOperationId) as { status: string; receipt_json: string };
    expect(control.status).toBe('accepted');
    expect(JSON.parse(control.receipt_json).status).toBe('accepted');
    const summary = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(summary.json().data.currentInputId).toBe(inputId);
    expect(gateway.interrupts).toHaveLength(0);
    const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(0);
  });

  it('converges a rejected held start and keeps its real Runtime operation', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('rejected');
    gateway.holdNextStart();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Rejected held stop' })
    ).json().data;
    const inputId = '78787878-7878-4878-8878-787878787878';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'held then rejected'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const operationId = gateway.starts[0]!.operationId;
    const stopOperationId = '79797979-7979-4979-8979-797979797979';
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    gateway.releaseNextStart();
    await waitFor(async () => (readControl(workbench, stopOperationId)?.status === 'stopped' ? true : undefined));
    const control = readControl(workbench, stopOperationId)!;
    expect(JSON.parse(control.receipt_json)).toMatchObject({
      status: 'stopped',
      reasonCode: 'target_not_started'
    });
    expect(control.target_input_id).toBe(inputId);
    expect(control.target_execution_id).toBeNull();
    expect(gateway.interrupts).toHaveLength(0);
    const input = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`);
    expect(input.json().data.status).toBe('rejected');
    expect(input.json().data.operationId).toBe(operationId);
    const paused = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(paused.json().data.queuePaused).toBe(true);
    expect(paused.json().data.currentInputId).toBeUndefined();
    const revision = paused.json().data.revision;
    const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(replay.json().data).toMatchObject({
      status: 'stopped',
      reasonCode: 'target_not_started'
    });
    const afterReplay = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(afterReplay.json().data.revision).toBe(revision);
    expect(afterReplay.json().data.queuePaused).toBe(true);

    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a',
      kind: 'message',
      text: 'after rejected target'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.interrupts).toHaveLength(0);
    const newStop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b'
    });
    expect(newStop.statusCode).toBe(202);
    expect(newStop.json().data.status).toBe('accepted');
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
  });

  it('converges a busy held start and clears the old resume permission', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('busy');
    gateway.holdNextStart();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      catalogService: fakeCatalog,
      runtimeExecutionGateway: gateway,
      chatPollIntervalMs: 50
    });
    openApps.push(workbench);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Busy held stop' })
    ).json().data;
    const inputId = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'held then busy'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const operationId = gateway.starts[0]!.operationId;
    const stopOperationId = '7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d';
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    gateway.releaseNextStart();
    await waitFor(async () => (readControl(workbench, stopOperationId)?.status === 'stopped' ? true : undefined));
    expect(JSON.parse(readControl(workbench, stopOperationId)!.receipt_json)).toMatchObject({
      status: 'stopped',
      reasonCode: 'target_not_started'
    });
    const pending = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${inputId}`);
    expect(pending.json().data.status).toBe('pending');
    expect(pending.json().data.operationId).toBe(operationId);
    expect(gateway.interrupts).toHaveLength(0);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]!.operationId).not.toBe(operationId);
    expect(gateway.interrupts).toHaveLength(0);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'interrupted');
    await waitFor(async () => {
      const summary = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return summary.json().data.queuePaused === true ? true : undefined;
    });
  });

  it('converges a busy held start before a later resume', async () => {
    const gateway = new FakeGateway();
    gateway.outcomes.push('busy');
    gateway.holdNextStart();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      catalogService: fakeCatalog,
      runtimeExecutionGateway: gateway,
      chatPollIntervalMs: 50
    });
    openApps.push(workbench);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Busy then resume' })
    ).json().data;
    const inputId = '7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'held then busy later resume'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stopOperationId = '7f7f7f7f-7f7f-4f7f-8f7f-7f7f7f7f7f7f';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    gateway.releaseNextStart();
    await waitFor(async () => (readControl(workbench, stopOperationId)?.status === 'stopped' ? true : undefined));
    expect(gateway.interrupts).toHaveLength(0);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.interrupts).toHaveLength(0);
    gateway.states.set('00000000-0000-4000-8000-000000000001', 'interrupted');
    await waitFor(async () => {
      const summary = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return summary.json().data.queuePaused === true ? true : undefined;
    });
  });

  it('applies getOperation busy and rejected facts to the original stop', async () => {
    for (const status of ['rejected', 'busy'] as const) {
      const dataDir = temporaryDirectory();
      const firstGateway = new FakeGateway();
      firstGateway.holdNextStart();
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
          payload: JSON.stringify({ roleId: ROLE_ID, title: `Recover ${status}` })
        })
      ).json().data;
      const inputId =
        status === 'rejected'
          ? '80808080-8080-4080-8080-808080808080'
          : '81818181-8181-4181-8181-818181818181';
      await first.app.inject({
        method: 'POST',
        url: `/api/chats/${chat.chatId}/inputs`,
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ inputId, kind: 'message', text: `recover ${status}` })
      });
      await waitFor(async () => (firstGateway.starts.length === 1 ? true : undefined));
      const operationId = firstGateway.starts[0]!.operationId;
      const stopOperationId =
        status === 'rejected'
          ? '82828282-8282-4282-8282-828282828282'
          : '83838383-8383-4383-8383-838383838383';
      await first.app.inject({
        method: 'POST',
        url: `/api/chats/${chat.chatId}/stop`,
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ operationId: stopOperationId })
      });
      await first.close();

      const secondGateway = new FakeGateway();
      secondGateway.operationReceipts.set(operationId, {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId,
        status,
        reasonCode: `runtime_${status}`
      });
      const second = await createWorkbenchApp({
        dataDir,
        catalogService: fakeCatalog,
        runtimeExecutionGateway: secondGateway,
        chatPollIntervalMs: 10
      });
      openApps.push(second);
      await waitFor(async () =>
        readControl(second, stopOperationId)?.status === 'stopped' ? true : undefined
      );
      expect(JSON.parse(readControl(second, stopOperationId)!.receipt_json)).toMatchObject({
        status: 'stopped',
        reasonCode: 'target_not_started'
      });
      expect(secondGateway.starts).toHaveLength(0);
      expect(secondGateway.getOperationCalls).toEqual([operationId]);
      const input = await second.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/inputs/${inputId}`,
        headers: { host: '127.0.0.1' }
      });
      expect(input.json().data.status).toBe(status === 'rejected' ? 'rejected' : 'pending');
      expect(input.json().data.operationId).toBe(operationId);
      const summary = await second.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      expect(summary.json().data.currentInputId).toBeUndefined();
      expect(summary.json().data.queuePaused).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(secondGateway.starts).toHaveLength(0);
      firstGateway.releaseNextStart();
    }
  });

  it('waits for the Chat tail before completing a stopped interrupt', async () => {
    const gateway = new FakeGateway();
    gateway.interruptReturnsStopped = true;
    gateway.holdEventsAtCalls.add(1);
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Stopped tail gate' })
    ).json().data;
    const inputId = '84848484-8484-4484-8484-848484848484';
    const executionId = '00000000-0000-4000-8000-000000000001';
    gateway.eventLog.set(
      executionId,
      Array.from({ length: 3 }, (_, index) => ({
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: index + 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { assistantMessageID: 'msg_stopped_tail', ordinal: index, delta: 'x' }
      }))
    );
    gateway.lastSequenceOverride.set(executionId, 3);
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'stopped before tail'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    await waitFor(async () => (gateway.eventsCalls === 1 ? true : undefined));
    const stopOperationId = '85858585-8585-4585-8585-858585858585';
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    expect(readControl(workbench, stopOperationId)?.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(1);
    const paused = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(paused.json().data.currentInputId).toBe(inputId);
    expect(paused.json().data.queuePaused).toBe(true);
    const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(replay.json().data.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(1);
    expect(readControl(workbench, stopOperationId)?.status).toBe('accepted');
    gateway.releaseEvents();
    await waitFor(async () =>
      readControl(workbench, stopOperationId)?.status === 'stopped' ? true : undefined
    );
    await waitFor(async () => {
      const summary = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return summary.json().data.currentInputId === undefined ? true : undefined;
    });
    expect(gateway.interrupts).toHaveLength(1);
    expect(JSON.parse(readControl(workbench, stopOperationId)!.receipt_json)).toMatchObject({
      status: 'stopped',
      reasonCode: 'execution_terminal'
    });
    const records = workbench.database.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(runtime_sequence) AS min, MAX(runtime_sequence) AS max,
                COUNT(DISTINCT runtime_sequence) AS distinctCount
         FROM chat_records WHERE execution_id = ?`
      )
      .get(executionId) as {
      count: number;
      min: number;
      max: number;
      distinctCount: number;
    };
    expect(records).toEqual({ count: 3, min: 1, max: 3, distinctCount: 3 });
  });

  it('rejects a stale busy result from another facade for an older admission', async () => {
    await runStaleAdmissionCase('busy');
  });

  it('rejects a stale rejected result from another facade for an older admission', async () => {
    await runStaleAdmissionCase('rejected');
  });

  it('continues a paused tail drain across pagination budgets', async () => {
    const gateway = new FakeGateway();
    gateway.pageLimit = 2;
    gateway.holdEventsAtCalls.add(1);
    gateway.holdEventsAtCalls.add(101);
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Paused tail' })
    ).json().data;
    const inputId = '58585858-5858-4858-8858-585858585858';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'paused paged tail'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    await waitFor(async () => (gateway.eventsCalls === 1 ? true : undefined));
    const stop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '59595959-5959-4959-8959-595959595959'
    });
    expect(stop.json().data.status).toBe('accepted');
    const executionId = '00000000-0000-4000-8000-000000000001';
    gateway.eventLog.set(
      executionId,
      Array.from({ length: 201 }, (_, index) => ({
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: index + 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { assistantMessageID: 'msg_paged', ordinal: index, delta: 'x' }
      }))
    );
    gateway.lastSequenceOverride.set(executionId, 201);
    gateway.releaseEvents();
    await waitFor(async () => (gateway.eventsCalls === 101 ? true : undefined));
    const mid = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    expect(mid.json().data.currentInputId).toBe(inputId);
    const midRecords = workbench.database.db
      .prepare('SELECT COUNT(*) AS count, MAX(runtime_sequence) AS max FROM chat_records WHERE execution_id = ?')
      .get(executionId) as { count: number; max: number };
    expect(midRecords).toEqual({ count: 200, max: 200 });
    gateway.releaseEvents();
    await waitFor(async () => {
      const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    const drained = workbench.database.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(runtime_sequence) AS min, MAX(runtime_sequence) AS max,
                COUNT(DISTINCT runtime_sequence) AS distinctCount
         FROM chat_records WHERE execution_id = ?`
      )
      .get(executionId) as {
      count: number;
      min: number;
      max: number;
      distinctCount: number;
    };
    expect(drained).toEqual({ count: 201, min: 1, max: 201, distinctCount: 201 });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '60606060-6060-4060-8060-606060606060',
      kind: 'message',
      text: 'still paused'
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gateway.starts).toHaveLength(1);
  });

  it('does not reapply a stopped stop when it is replayed after resume', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Stopped replay' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '61616161-6161-4161-8161-616161616161',
      kind: 'message',
      text: 'first run'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const stopOperationId = '62626262-6262-4262-8262-626262626262';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    await waitFor(async () => {
      const control = workbench.database.db
        .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
        .get(stopOperationId) as { status: string } | undefined;
      return control?.status === 'stopped' ? true : undefined;
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    const secondInputId = '63636363-6363-4363-8363-636363636363';
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: secondInputId,
      kind: 'message',
      text: 'second run'
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const before = (await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data;
    const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.status).toBe('stopped');
    const after = (await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data;
    expect(after.revision).toBe(before.revision);
    expect(after.queuePaused).toBe(false);
    expect(after.currentInputId).toBe(secondInputId);
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('releases stop waiters on close and performs no DB calls after close', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Close while stopping' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '64646464-6464-4464-8464-646464646464',
      kind: 'message',
      text: 'pending interrupt'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));

    const db = workbench.database.db;
    let dbClosed = false;
    let afterClose = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (dbClosed) afterClose += 1;
      const statement = prepare(sql);
      return new Proxy(statement, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (
            typeof value === 'function' &&
            (property === 'run' || property === 'get' || property === 'all')
          ) {
            return (...args: unknown[]) => {
              if (dbClosed) afterClose += 1;
              return Reflect.apply(value, target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }) as typeof db.prepare;
    const exec = db.exec.bind(db);
    db.exec = ((sql: string) => {
      if (dbClosed) afterClose += 1;
      return exec(sql);
    }) as typeof db.exec;
    const transaction = db.transaction.bind(db);
    db.transaction = ((fn: () => unknown) => {
      if (dbClosed) afterClose += 1;
      const wrapped = transaction(fn);
      return () => {
        if (dbClosed) afterClose += 1;
        return wrapped();
      };
    }) as typeof db.transaction;
    let stopSettled = false;
    let stopSettledAtDbClose: boolean | undefined;
    let interruptPendingAtDbClose: boolean | undefined;
    const closeDatabase = workbench.database.close.bind(workbench.database);
    workbench.database.close = () => {
      dbClosed = true;
      stopSettledAtDbClose = stopSettled;
      interruptPendingAtDbClose = gateway.interruptGate !== undefined;
      closeDatabase();
    };

    gateway.holdNextInterrupt();
    const stopPromise = inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: '65656565-6565-4565-8565-656565656565'
    }).then((response) => {
      stopSettled = true;
      return response;
    });
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    const closePromise = workbench.close();
    const stopResponse = await stopPromise;
    expect(stopResponse.statusCode).toBe(202);
    await closePromise;
    expect(dbClosed).toBe(true);
    expect(stopSettledAtDbClose).toBe(true);
    expect(interruptPendingAtDbClose).toBe(true);
    gateway.releaseNextInterrupt();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(afterClose).toBe(0);
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('releases a reconcile HTTP wait held in advance and closes DB last', async () => {
    const gateway = new FakeGateway();
    let runtimeClosed = false;
    let eventsHeldAtRuntimeClose = false;
    let releasedAtRuntimeClose = false;
    const onRuntimeClose = () => {
      runtimeClosed = true;
      eventsHeldAtRuntimeClose = gateway.releaseEventsGate !== undefined;
      gateway.releaseEvents();
      releasedAtRuntimeClose = true;
    };
    const { workbench, chatHandle, dataDir } = await appWithRuntimeClose(gateway, onRuntimeClose);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Reconcile close' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '77777777-7777-4777-8777-777777777777',
      kind: 'message',
      text: 'reconcile while held'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const normal = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/reconcile`, {});
    expect(normal.statusCode).toBe(200);
    const address = await workbench.app.listen({ port: 0, host: '127.0.0.1' });

    const targetCall = gateway.eventsCalls + 1;
    gateway.holdEventsAtCalls.add(targetCall);
    let reconcileSettled = false;
    const reconcilePromise = fetch(`${address}/api/chats/${chat.chatId}/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }).then((response) => {
      reconcileSettled = true;
      return response;
    });
    await waitFor(async () => (gateway.eventsCalls === targetCall ? true : undefined));
    expect(reconcileSettled).toBe(false);
    expect(gateway.reconciles).toHaveLength(2);

    const db = chatHandle.db;
    let dbCalls = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      dbCalls += 1;
      const statement = prepare(sql);
      return new Proxy(statement, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (
            typeof value === 'function' &&
            (property === 'run' || property === 'get' || property === 'all')
          ) {
            return (...args: unknown[]) => {
              dbCalls += 1;
              return Reflect.apply(value, target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }) as typeof db.prepare;
    const exec = db.exec.bind(db);
    db.exec = ((sql: string) => {
      dbCalls += 1;
      return exec(sql);
    }) as typeof db.exec;
    const transaction = db.transaction.bind(db);
    db.transaction = ((fn: () => unknown) => {
      dbCalls += 1;
      const wrapped = transaction(fn);
      return () => {
        dbCalls += 1;
        return wrapped();
      };
    }) as typeof db.transaction;
    let hostDbClosed = false;
    const hostClose = workbench.database.close.bind(workbench.database);
    workbench.database.close = () => {
      hostDbClosed = true;
      hostClose();
    };

    const callsAtClose = dbCalls;
    const closePromise = workbench.close();
    const response = await reconcilePromise;
    expect(response.status).toBe(503);
    await closePromise;
    expect(runtimeClosed).toBe(true);
    expect(eventsHeldAtRuntimeClose).toBe(true);
    expect(releasedAtRuntimeClose).toBe(true);
    expect(hostDbClosed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(dbCalls).toBe(callsAtClose);
    const lock = acquireServiceLock(dataDir);
    lock.release();
    chatHandle.close();
    expect(dbCalls).toBe(callsAtClose);
  });

  it('performs no DB calls when an unknown notification closes the module', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Close in listener' })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '66666666-6666-4666-8666-666666666666',
      kind: 'message',
      text: 'unknown then close'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = '00000000-0000-4000-8000-000000000001';
    const db = workbench.database.db;
    let dbCalls = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      dbCalls += 1;
      const statement = prepare(sql);
      return new Proxy(statement, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (
            typeof value === 'function' &&
            (property === 'run' || property === 'get' || property === 'all')
          ) {
            return (...args: unknown[]) => {
              dbCalls += 1;
              return Reflect.apply(value, target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }) as typeof db.prepare;
    let callsAtClose: number | undefined;
    let closeStarted: Promise<void> | undefined;
    workbench.modules.chat.service.subscribeRecords(chat.chatId, (record) => {
      if (record.kind === 'queue.paused' && closeStarted === undefined) {
        callsAtClose = dbCalls;
        closeStarted = workbench.close();
      }
    });
    gateway.states.set(executionId, 'unknown');
    await waitFor(async () => (closeStarted !== undefined ? true : undefined));
    await closeStarted!;
    expect(callsAtClose).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(dbCalls).toBe(callsAtClose);
  });

  it('reschedules a bounded unknown target after a real stopped receipt', async () => {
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
        payload: JSON.stringify({ roleId: ROLE_ID, title: 'Bounded unknown stop' })
      })
    ).json().data;
    const inputId = '8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b';
    await first.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ inputId, kind: 'message', text: 'bounded unknown stop' })
    });
    const executionId = '00000000-0000-4000-8000-000000000001';
    await waitFor(async () => {
      const response = await first.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionId === executionId ? true : undefined;
    });
    firstGateway.states.set(executionId, 'unknown');
    await waitFor(async () => {
      const response = await first.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}`,
        headers: { host: '127.0.0.1' }
      });
      return response.json().data.currentExecutionState === 'unknown' &&
        response.json().data.queuePaused === true
        ? true
        : undefined;
    });
    await first.close();

    const secondGateway = new FakeGateway();
    secondGateway.states.set(executionId, 'unknown');
    secondGateway.interruptReturnsStopped = true;
    const second = await createWorkbenchApp({
      dataDir,
      catalogService: fakeCatalog,
      runtimeExecutionGateway: secondGateway,
      chatPollIntervalMs: 10
    });
    openApps.push(second);
    await waitFor(async () => (secondGateway.observeCalls.length === 1 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(secondGateway.observeCalls).toHaveLength(1);

    secondGateway.eventLog.set(
      executionId,
      Array.from({ length: 2 }, (_, index) => ({
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        sequence: index + 1,
        kind: 'reply.delta',
        occurredAt: '2026-11-13T00:00:00.000Z',
        data: { assistantMessageID: 'msg_bounded_stop', ordinal: index, delta: 'x' }
      }))
    );
    secondGateway.lastSequenceOverride.set(executionId, 2);
    const targetEventsCall = secondGateway.eventsCalls + 1;
    secondGateway.holdEventsAtCalls.add(targetEventsCall);
    const stopOperationId = '8c8c8c8c-8c8c-4c8c-8c8c-8c8c8c8c8c8c';
    const stop = await inject(second, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(stop.json().data.status).toBe('accepted');
    await waitFor(async () => (secondGateway.eventsCalls === targetEventsCall ? true : undefined));
    expect(readControl(second, stopOperationId)?.status).toBe('accepted');
    const paused = await inject(second, 'GET', `/api/chats/${chat.chatId}`);
    expect(paused.json().data.currentInputId).toBe(inputId);
    expect(paused.json().data.queuePaused).toBe(true);
    const replay = await inject(second, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOperationId
    });
    expect(replay.json().data.status).toBe('accepted');
    expect(secondGateway.interrupts).toHaveLength(1);
    secondGateway.releaseEvents();
    await waitFor(async () =>
      readControl(second, stopOperationId)?.status === 'stopped' ? true : undefined
    );
    await waitFor(async () => {
      const response = await inject(second, 'GET', `/api/chats/${chat.chatId}`);
      return response.json().data.currentInputId === undefined ? true : undefined;
    });
    expect(secondGateway.interrupts).toHaveLength(1);
    expect(secondGateway.observeCalls).toHaveLength(2);
    const records = second.database.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(runtime_sequence) AS min, MAX(runtime_sequence) AS max,
                COUNT(DISTINCT runtime_sequence) AS distinctCount
         FROM chat_records WHERE execution_id = ?`
      )
      .get(executionId) as {
      count: number;
      min: number;
      max: number;
      distinctCount: number;
    };
    expect(records).toEqual({ count: 2, min: 1, max: 2, distinctCount: 2 });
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

  it('buffers a live record that arrives before the history page is emitted', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'SSE n+1' })
    ).json().data;
    const address = await workbench.app.listen({ port: 0, host: '127.0.0.1' });
    gateway.holdNextStart();
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: '67676767-6767-4767-8767-676767676767',
      kind: 'message',
      text: 'n+1 ordering'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));

    const service = workbench.modules.chat.service;
    const originalRecords = service.records.bind(service);
    let historyReadResolve: () => void = () => undefined;
    const historyRead = new Promise<void>((resolve) => {
      historyReadResolve = resolve;
    });
    let releaseResolve: () => void = () => undefined;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let first = true;
    service.records = async (chatId, afterSequence, limit) => {
      if (first) {
        first = false;
        const page = await originalRecords(chatId, afterSequence, limit);
        historyReadResolve();
        await release;
        return page;
      }
      return originalRecords(chatId, afterSequence, limit);
    };

    const controller = new AbortController();
    const responsePromise = fetch(`${address}/api/chats/${chat.chatId}/events`, {
      signal: controller.signal
    });
    await historyRead;
    const renamed = await inject(workbench, 'PATCH', `/api/chats/${chat.chatId}`, {
      expectedRevision: 1,
      title: 'Renamed during replay'
    });
    expect(renamed.statusCode).toBe(200);
    releaseResolve();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('chat.renamed')) {
      const step = await reader.read();
      if (step.done) break;
      text += decoder.decode(step.value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    const emitted = text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { sequence: number; kind: string });
    expect(emitted.map((record) => record.sequence)).toEqual([1, 2, 3]);
    expect(emitted.map((record) => record.kind)).toEqual([
      'chat.created',
      'input.submitted',
      'chat.renamed'
    ]);
    expect(new Set(emitted.map((record) => record.sequence)).size).toBe(3);
    gateway.releaseNextStart();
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
      text: '/cd'
    });
    expect(directory.statusCode).toBe(400);
    expect(directory.json().error).toBe('directory_command_missing_path');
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

  it('switches the responsible role before the first dispatch', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Role switch' })
    ).json().data;
    const switched = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
      operationId: 'abababab-abab-4bab-8bab-abababababab',
      expectedRevision: chat.revision,
      roleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().data).toMatchObject({
      status: 'accepted',
      fromRoleId: ROLE_ID,
      toRoleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      revision: chat.revision + 1
    });
    expect(gateway.starts).toHaveLength(0);
    const replay = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
      operationId: 'abababab-abab-4bab-8bab-abababababab',
      expectedRevision: chat.revision,
      roleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.status).toBe('duplicate');
  });

  it('maps role switch validation and target conflicts', async () => {
    const gateway = new FakeGateway();
    const workbench = await app(gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Switch errors' })
    ).json().data as { chatId: string; revision: number };

    const unknownField = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
      operationId: 'acacacac-acac-4cac-8cac-acacacacacac',
      expectedRevision: chat.revision,
      roleId: ROLE_B_ID,
      extra: true
    });
    expect(unknownField.statusCode).toBe(400);

    const same = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
      operationId: 'adadadad-adad-4dad-8dad-adadadadadad',
      expectedRevision: chat.revision,
      roleId: ROLE_ID
    });
    expect(same.statusCode).toBe(409);
    expect(same.json().error).toBe('same_role');

    const stale = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
      operationId: 'aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae',
      expectedRevision: chat.revision + 1,
      roleId: ROLE_B_ID
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('revision_conflict');

    const missingChat = await inject(
      workbench,
      'POST',
      '/api/chats/afafafaf-afaf-4faf-8faf-afafafafafaf/role',
      {
        operationId: 'b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0',
        expectedRevision: 1,
        roleId: ROLE_B_ID
      }
    );
    expect(missingChat.statusCode).toBe(404);
    expect(missingChat.json().error).toBe('chat_not_found');

    try {
      catalogMissingRoleId = ROLE_B_ID;
      const missingRole = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
        operationId: 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1',
        expectedRevision: chat.revision,
        roleId: ROLE_B_ID
      });
      expect(missingRole.statusCode).toBe(404);
      expect(missingRole.json().error).toBe('role_not_found');
    } finally {
      catalogMissingRoleId = undefined;
    }

    try {
      catalogArchived = true;
      const archivedTarget = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
        operationId: 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2',
        expectedRevision: chat.revision,
        roleId: ROLE_B_ID
      });
      expect(archivedTarget.statusCode).toBe(409);
      expect(archivedTarget.json().error).toBe('role_archived');
    } finally {
      catalogArchived = false;
    }

    try {
      catalogRunnable = false;
      const notRunnable = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
        operationId: 'b3b3b3b3-b3b3-43b3-83b3-b3b3b3b3b3b3',
        expectedRevision: chat.revision,
        roleId: ROLE_B_ID
      });
      expect(notRunnable.statusCode).toBe(409);
      expect(notRunnable.json().error).toBe('role_not_runnable');
    } finally {
      catalogRunnable = true;
    }

    try {
      catalogTargetRuntimeId = OTHER_RUNTIME_ID;
      const otherRuntime = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/role`, {
        operationId: 'b4b4b4b4-b4b4-44b4-84b4-b4b4b4b4b4b4',
        expectedRevision: chat.revision,
        roleId: ROLE_B_ID
      });
      expect(otherRuntime.statusCode).toBe(200);
      expect(otherRuntime.json().data).toMatchObject({
        toRoleId: ROLE_B_ID,
        runtimeId: OTHER_RUNTIME_ID
      });
    } finally {
      catalogTargetRuntimeId = undefined;
    }

    const archived = (
      await inject(workbench, 'POST', '/api/chats', { roleId: ROLE_ID, title: 'Switch archived' })
    ).json().data as { chatId: string; revision: number };
    const archivedChat = (
      await inject(workbench, 'POST', `/api/chats/${archived.chatId}/archive`, {
        expectedRevision: archived.revision
      })
    ).json().data as { revision: number };
    const archivedSwitch = await inject(
      workbench,
      'POST',
      `/api/chats/${archived.chatId}/role`,
      {
        operationId: 'b5b5b5b5-b5b5-45b5-85b5-b5b5b5b5b5b5',
        expectedRevision: archivedChat.revision,
        roleId: ROLE_B_ID
      }
    );
    expect(archivedSwitch.statusCode).toBe(409);
    expect(archivedSwitch.json().error).toBe('chat_archived');
    expect(gateway.starts).toHaveLength(0);
  });
});
