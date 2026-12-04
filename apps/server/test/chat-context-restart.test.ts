import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { openDatabase } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const ROLE_B_ID = '11111111-1111-4111-8111-111111111112';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_RUNTIME_ID = '55555555-5555-4555-8555-555555555555';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = {
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  variant: 'max'
} as const;
const OLD_SESSION_ID = 'ses_old_context';
const NEW_SESSION_ID = 'ses_new_context';
const FIRST_EXECUTION_ID = '00000000-0000-4000-8000-000000000101';
const MISSING_EXECUTION_ID = '00000000-0000-4000-8000-000000000102';
const NEW_EXECUTION_ID = '00000000-0000-4000-8000-000000000103';
const LATER_EXECUTION_ID = '00000000-0000-4000-8000-000000000104';
const FIRST_INPUT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const REJECTED_INPUT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const NEW_INPUT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const RESTART_OPERATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SECOND_RESTART_OPERATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const STOP_OPERATION_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const STOP_SECOND_OPERATION_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const APPROVAL_OPERATION_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

let catalogRuntimeId: string | undefined = RUNTIME_ID;
let catalogRunnable = true;
let catalogArchived = false;
let catalogRuntimeMissing = false;
let catalogRevision = 1;
let catalogResolveCalls = 0;
let catalogInFinalHelper = false;
let catalogHoldFinalHelperResolve = false;
let catalogFinalHelperResolveHeld = false;
let catalogFinalHelperResolveCount = 0;
let catalogResolveGate: Promise<void> | undefined;
let releaseCatalogResolveGate: (() => void) | undefined;
let catalogResolveEntered: (() => void) | undefined;

function holdCatalogFinalHelperResolve(): void {
  catalogResolveCalls = 0;
  catalogInFinalHelper = false;
  catalogHoldFinalHelperResolve = true;
  catalogFinalHelperResolveHeld = false;
  catalogFinalHelperResolveCount = 0;
  catalogResolveGate = new Promise<void>((resolve) => {
    releaseCatalogResolveGate = resolve;
  });
  catalogResolveEntered = undefined;
}

function releaseCatalogResolve(): void {
  releaseCatalogResolveGate?.();
  releaseCatalogResolveGate = undefined;
  catalogResolveGate = undefined;
}

function waitForCatalogResolveEntered(): Promise<void> {
  return new Promise<void>((resolve) => {
    catalogResolveEntered = resolve;
  });
}

const temporaryDirectories: string[] = [];
const openApps = new Set<WorkbenchApp>();

class ScriptedGateway implements RuntimeExecutionGateway {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly interrupts: Array<{ executionId: string; operationId: string }> = [];
  readonly getOperationCalls: string[] = [];
  readonly operationReceipts = new Map<string, ExecutionStartReceipt>();
  readonly states = new Map<string, ExecutionState>();
  readonly nativeRefs = new Map<string, NativeSessionRef>();
  readonly eventPages = new Map<string, ExecutionEventPage['events']>();
  readonly script: Array<
    | { readonly kind: 'accepted'; readonly executionId: string; readonly sessionId: string }
    | { readonly kind: 'busy' }
    | {
        readonly kind: 'rejectedMissing';
        readonly executionId: string;
        readonly reference: NativeSessionRef;
      }
  > = [];
  getOperationGate: Promise<void> | undefined;
  releaseGetOperationGate: (() => void) | undefined;
  throwGetOperation: Error | undefined;
  startGate: Promise<void> | undefined;
  releaseStartGate: (() => void) | undefined;

  holdNextGetOperation(): void {
    this.getOperationGate = new Promise<void>((resolve) => {
      this.releaseGetOperationGate = resolve;
    });
  }

  releaseNextGetOperation(): void {
    this.releaseGetOperationGate?.();
    this.releaseGetOperationGate = undefined;
    this.getOperationGate = undefined;
  }

  emitApproval(
    executionId: string,
    requestId: string,
    status: 'pending' | 'replied' | 'rejected'
  ): void {
    const events = this.eventPages.get(executionId) ?? [];
    events.push({
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: events.length + 1,
      kind: 'approval',
      occurredAt: '2026-11-28T00:00:00.000Z',
      data: {
        requestId,
        action: 'write',
        resources: ['notes.txt'],
        status
      }
    });
    this.eventPages.set(executionId, events);
    this.states.set(executionId, status === 'pending' ? 'waiting' : 'running');
  }

  holdNextStart(): void {
    this.startGate = new Promise<void>((resolve) => {
      this.releaseStartGate = resolve;
    });
  }

  releaseNextStart(): void {
    this.releaseStartGate?.();
    this.releaseStartGate = undefined;
    this.startGate = undefined;
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    if (this.startGate !== undefined) {
      const gate = this.startGate;
      this.startGate = undefined;
      await gate;
    }
    const next = this.script.shift();
    if (next === undefined) throw new Error('unscripted Runtime start');
    if (next.kind === 'busy') {
      const receipt: ExecutionStartReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'busy',
        reasonCode: 'runtime_busy'
      };
      this.operationReceipts.set(request.operationId, receipt);
      return receipt;
    }
    if (next.kind === 'rejectedMissing') {
      const receipt: ExecutionStartReceipt = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'rejected',
        executionId: next.executionId,
        reasonCode: 'session_resume_not_found',
        nativeSessionRef: next.reference
      };
      this.operationReceipts.set(request.operationId, receipt);
      return receipt;
    }
    const reference = { runtimeId: RUNTIME_ID, sessionId: next.sessionId };
    this.states.set(next.executionId, 'running');
    this.nativeRefs.set(next.executionId, reference);
    this.eventPages.set(next.executionId, []);
    const receipt: ExecutionStartReceipt = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId: next.executionId,
      nativeSessionRef: reference
    };
    this.operationReceipts.set(request.operationId, receipt);
    return receipt;
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    this.getOperationCalls.push(operationId);
    catalogInFinalHelper = true;
    catalogFinalHelperResolveCount = 0;
    if (this.throwGetOperation !== undefined) throw this.throwGetOperation;
    if (this.getOperationGate !== undefined) await this.getOperationGate;
    return (
      this.operationReceipts.get(operationId) ?? {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId,
        status: 'unknown',
        reasonCode: 'operation_not_found'
      }
    );
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    const state = this.states.get(executionId) ?? 'running';
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state,
      requestedModel: MODEL,
      nativeSessionRef:
        this.nativeRefs.get(executionId) ?? {
          runtimeId: RUNTIME_ID,
          sessionId: OLD_SESSION_ID
        },
      lastEventSequence: this.eventPages.get(executionId)?.length ?? 0
    };
  }

  async events(
    executionId: Uuid,
    afterSequence: number
  ): Promise<ExecutionEventPage> {
    const events = (this.eventPages.get(executionId) ?? []).filter(
      (event) => event.sequence > afterSequence
    );
    return {
      events,
      nextSequence: events[events.length - 1]?.sequence ?? afterSequence,
      hasMore: false
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interrupts.push({ executionId, operationId });
    return { operationId, status: 'accepted' };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.observe(executionId);
  }

  async recoverExecution(
    _executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      executionId: _executionId,
      status: 'unknown',
      reasonCode: 'not_implemented_in_fake'
    };
  }

  async moveSession(
    reference: NativeSessionRef,
    directory: string
  ): Promise<{ runtimeId: Uuid; sessionId: string; directory: string }> {
    return { ...reference, directory };
  }

  async moveSessionForAttempt(
    _reference: NativeSessionRef,
    _directory: string,
    _attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    return { status: 'refused', reasonCode: 'not_used' };
  }

  async verifySessionMove(
    _request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    return { status: 'rejected', reasonCode: 'not_used' };
  }

  async summarizeUsage(): Promise<never> {
    throw new Error('summarizeUsage not implemented in test double');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('summarizeKindUsage not implemented in test double');
  }
}

function catalogMissing(): string[] {
  if (catalogRuntimeMissing) return ['runtime'];
  return catalogRunnable ? [] : ['model'];
}

const fakeCatalog = {
  async getRole(reference: { roleId: string }) {
    const missing = catalogMissing();
    return {
      roleId: reference.roleId,
      name: 'Developer',
      description: 'engineering role',
      instructions: 'do the work',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      archived: catalogArchived,
      resources: [],
      missing,
      runnable: missing.length === 0,
      revision: catalogRevision
    };
  },
  async resolveExecution(request: {
    roleRef: { roleId: string; revision: number };
    requireCurrentRoleRevision?: true;
  }) {
    const historicalRuntimeId = catalogRuntimeMissing ? undefined : catalogRuntimeId;
    const historicalMissing = catalogMissing();
    catalogResolveCalls += 1;
    if (catalogInFinalHelper) {
      catalogFinalHelperResolveCount += 1;
      if (
        catalogHoldFinalHelperResolve &&
        catalogFinalHelperResolveCount === 2 &&
        !catalogFinalHelperResolveHeld
      ) {
        catalogFinalHelperResolveHeld = true;
        catalogResolveEntered?.();
        await catalogResolveGate;
      }
    }
    if (request.requireCurrentRoleRevision === true) {
      if (catalogRevision !== request.roleRef.revision) {
        throw Object.assign(new Error('role revision changed'), {
          reasonCode: 'revision_conflict'
        });
      }
      if (catalogArchived) {
        throw Object.assign(new Error('role archived'), { reasonCode: 'role_archived' });
      }
      const currentRuntimeId = catalogRuntimeMissing ? undefined : catalogRuntimeId;
      const currentMissing = catalogMissing();
      return {
        role: { roleId: request.roleRef.roleId, revision: request.roleRef.revision },
        ...(currentRuntimeId === undefined ? {} : { runtimeId: currentRuntimeId }),
        scopeId: SCOPE_ID,
        settings: {
          roleRevision: request.roleRef.revision,
          scopeId: SCOPE_ID,
          model: MODEL,
          instructions: ['do the work'],
          skills: [],
          mcp: []
        },
        configHash: 'fake-config',
        fieldSources: {},
        runnable: currentMissing.length === 0,
        missing: currentMissing
      };
    }
    return {
      role: request.roleRef,
      ...(historicalRuntimeId === undefined ? {} : { runtimeId: historicalRuntimeId }),
      scopeId: SCOPE_ID,
      settings: {
        roleRevision: request.roleRef.revision,
        scopeId: SCOPE_ID,
        model: MODEL,
        instructions: ['do the work'],
        skills: [],
        mcp: []
      },
      configHash: 'fake-config',
      fieldSources: {},
      runnable: historicalMissing.length === 0,
      missing: historicalMissing
    };
  }
} as unknown as CatalogService;

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-context-restart-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function app(
  dataDir: string,
  gateway: ScriptedGateway,
  pollIntervalMs = 10
): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir,
    catalogService: fakeCatalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: pollIntervalMs
  });
  openApps.add(workbench);
  return workbench;
}

async function closeApp(workbench: WorkbenchApp): Promise<void> {
  openApps.delete(workbench);
  await workbench.close();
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

interface RejectedFixture {
  readonly workbench: WorkbenchApp;
  readonly gateway: ScriptedGateway;
  readonly dataDir: string;
  readonly workspace: string;
  readonly chatId: string;
  readonly oldRef: NativeSessionRef;
  readonly firstInputId: string;
  readonly firstExecutionId: string;
  readonly rejectedInputId: string;
  readonly rejectedOperationId: string;
  readonly rejectedExecutionId: string;
  readonly chatRevision: number;
}

async function prepareRejectedChat(
  withApprovalHistory = false,
  pollIntervalMs = 10
): Promise<RejectedFixture> {
  const dataDir = temporaryDirectory();
  const workspace = path.join(dataDir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const gateway = new ScriptedGateway();
  gateway.script.push(
    { kind: 'accepted', executionId: FIRST_EXECUTION_ID, sessionId: OLD_SESSION_ID },
    {
      kind: 'rejectedMissing',
      executionId: MISSING_EXECUTION_ID,
      reference: { runtimeId: RUNTIME_ID, sessionId: OLD_SESSION_ID }
    }
  );
  const workbench = await app(dataDir, gateway, pollIntervalMs);
  const created = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    title: 'Context restart',
    directory: workspace
  });
  expect(created.statusCode).toBe(201);
  const chatId = created.json().data.chatId as string;

  const first = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
    inputId: FIRST_INPUT_ID,
    kind: 'message',
    text: 'old native history'
  });
  expect(first.statusCode).toBe(202);
  await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
  await waitFor(async () => {
    const response = await inject(workbench, 'GET', `/api/chats/${chatId}`);
    const current = response.json().data;
    return current.currentExecutionId === FIRST_EXECUTION_ID &&
      current.nativeSessionRef !== undefined
      ? true
      : undefined;
  });
  if (withApprovalHistory) {
    const requestId = 'approval-history';
    gateway.emitApproval(FIRST_EXECUTION_ID, requestId, 'pending');
    await waitFor(async () => {
      const page = (
        await inject(workbench, 'GET', `/api/chats/${chatId}/records?after=0&limit=100`)
      ).json().data;
      return page.records.some(
        (record: { kind: string; data: { requestId?: string; status?: string } }) =>
          record.kind === 'approval' &&
          record.data.requestId === requestId &&
          record.data.status === 'pending'
      )
        ? true
        : undefined;
    });
    const replied = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/approvals/${requestId}/reply`,
      {
        operationId: APPROVAL_OPERATION_ID,
        executionId: FIRST_EXECUTION_ID,
        expectedCurrentInputId: FIRST_INPUT_ID,
        decision: 'once'
      }
    );
    expect(replied.statusCode).toBe(202);
    gateway.emitApproval(FIRST_EXECUTION_ID, requestId, 'replied');
  }
  gateway.states.set(FIRST_EXECUTION_ID, 'succeeded');
  await waitFor(async () => {
    const response = await inject(workbench, 'GET', `/api/chats/${chatId}`);
    const current = response.json().data;
    return current.currentInputId === undefined &&
      current.currentExecutionId === undefined &&
      current.nativeSessionRef !== undefined
      ? true
      : undefined;
  });
  const beforeReject = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
  const oldRef = beforeReject.nativeSessionRef as NativeSessionRef;

  const rejected = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
    inputId: REJECTED_INPUT_ID,
    kind: 'message',
    text: 'resume the missing session'
  });
  expect(rejected.statusCode).toBe(202);
  await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
  await waitFor(async () => {
    const response = await inject(
      workbench,
      'GET',
      `/api/chats/${chatId}/inputs/${REJECTED_INPUT_ID}`
    );
    return response.json().data.status === 'rejected' ? true : undefined;
  });
  const rejectedView = (
    await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${REJECTED_INPUT_ID}`)
  ).json().data;
  expect(rejectedView.reasonCode).toBe('session_resume_not_found');
  expect(rejectedView.executionId).toBe(MISSING_EXECUTION_ID);
  const current = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
  expect(current.queuePaused).toBe(true);
  expect(current.nativeSessionRef).toEqual(oldRef);
  expect(current.currentInputId).toBeUndefined();
  expect(current.currentExecutionId).toBeUndefined();
  expect(current.currentExecutionState).toBeUndefined();

  return {
    workbench,
    gateway,
    dataDir,
    workspace,
    chatId,
    oldRef,
    firstInputId: FIRST_INPUT_ID,
    firstExecutionId: FIRST_EXECUTION_ID,
    rejectedInputId: REJECTED_INPUT_ID,
    rejectedOperationId: gateway.starts[1]!.operationId,
    rejectedExecutionId: MISSING_EXECUTION_ID,
    chatRevision: current.revision as number
  };
}

function restartBody(
  fixture: RejectedFixture,
  overrides: Readonly<Record<string, unknown>> = {}
): Record<string, unknown> {
  return {
    operationId: RESTART_OPERATION_ID,
    expectedRevision: fixture.chatRevision,
    expectedNativeSessionRef: fixture.oldRef,
    expectedDirectory: fixture.workspace,
    unavailableInputId: fixture.rejectedInputId,
    ...overrides
  };
}

function chatRow(workbench: WorkbenchApp, chatId: string): Record<string, unknown> {
  return workbench.database.db
    .prepare('SELECT * FROM chat_chats WHERE chat_id = ?')
    .get(chatId) as Record<string, unknown>;
}

function controlRows(workbench: WorkbenchApp, chatId: string, kind: string): Array<Record<string, unknown>> {
  return workbench.database.db
    .prepare('SELECT * FROM chat_controls WHERE chat_id = ? AND kind = ?')
    .all(chatId, kind) as Array<Record<string, unknown>>;
}

function boundaryRows(workbench: WorkbenchApp, chatId: string): Array<Record<string, unknown>> {
  return workbench.database.db
    .prepare(
      `SELECT * FROM chat_records
       WHERE chat_id = ? AND kind = 'chat.context_boundary'
       ORDER BY sequence ASC`
    )
    .all(chatId) as Array<Record<string, unknown>>;
}

function assertNoBoundary(workbench: WorkbenchApp, fixture: RejectedFixture, revision: number): void {
  expect(controlRows(workbench, fixture.chatId, 'context_restart')).toHaveLength(0);
  expect(boundaryRows(workbench, fixture.chatId)).toHaveLength(0);
  const row = chatRow(workbench, fixture.chatId);
  expect(row.native_session_ref_json).toBe(JSON.stringify(fixture.oldRef));
  expect(Number(row.queue_paused)).toBe(1);
  expect(Number(row.revision)).toBe(revision);
}

afterEach(async () => {
  catalogRuntimeId = RUNTIME_ID;
  catalogRunnable = true;
  catalogArchived = false;
  catalogRuntimeMissing = false;
  catalogRevision = 1;
  catalogResolveCalls = 0;
  catalogInFinalHelper = false;
  catalogHoldFinalHelperResolve = false;
  catalogFinalHelperResolveHeld = false;
  catalogFinalHelperResolveCount = 0;
  catalogResolveGate = undefined;
  releaseCatalogResolveGate = undefined;
  catalogResolveEntered = undefined;
  for (const workbench of openApps) {
    await workbench.close();
  }
  openApps.clear();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W13-C2 Chat explicit context restart', () => {
  it('commits one boundary, replays it without Runtime, and creates one new session only after explicit resume', async () => {
    const fixture = await prepareRejectedChat(true);
    const { workbench, gateway, chatId } = fixture;
    const historicalApprovals = controlRows(workbench, chatId, 'approval');
    expect(historicalApprovals).toHaveLength(1);
    expect(historicalApprovals[0]).toMatchObject({
      operation_id: APPROVAL_OPERATION_ID,
      status: 'accepted'
    });
    const request = restartBody(fixture);

    const restarted = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      request
    );
    expect(restarted.statusCode).toBe(200);
    const receipt = restarted.json().data;
    expect(receipt).toMatchObject({
      operationId: RESTART_OPERATION_ID,
      chatId,
      status: 'accepted',
      revision: fixture.chatRevision + 1,
      fromNativeSessionRef: fixture.oldRef,
      unavailableInputId: REJECTED_INPUT_ID,
      unavailableExecutionId: MISSING_EXECUTION_ID,
      roleId: ROLE_ID,
      runtimeId: RUNTIME_ID,
      directory: fixture.workspace,
      reasonCode: 'session_resume_not_found',
      queuePaused: true,
      next: 'explicit_input_and_resume'
    });
    expect(receipt.boundarySequence).toBeGreaterThan(0);
    expect(gateway.getOperationCalls).toEqual([fixture.rejectedOperationId]);
    expect(gateway.starts).toHaveLength(2);

    const row = chatRow(workbench, chatId);
    expect(row.native_session_ref_json).toBeNull();
    expect(Number(row.queue_paused)).toBe(1);
    expect(Number(row.revision)).toBe(fixture.chatRevision + 1);
    expect(row.role_id).toBe(ROLE_ID);
    expect(row.directory).toBe(fixture.workspace);
    expect(row.settings_json).toBe('{}');
    const controls = controlRows(workbench, chatId, 'context_restart');
    expect(controls).toHaveLength(1);
    expect(controls[0]).toMatchObject({
      operation_id: RESTART_OPERATION_ID,
      status: 'accepted',
      target_input_id: REJECTED_INPUT_ID,
      target_execution_id: MISSING_EXECUTION_ID
    });
    const stored = JSON.parse(String(controls[0]!.receipt_json));
    expect(stored).toMatchObject({
      status: 'accepted',
      fromNativeSessionRef: fixture.oldRef,
      boundarySequence: receipt.boundarySequence
    });
    const boundaries = boundaryRows(workbench, chatId);
    expect(boundaries).toHaveLength(1);
    expect(JSON.parse(String(boundaries[0]!.data_json))).toMatchObject({
      operationId: RESTART_OPERATION_ID,
      fromNativeSessionRef: fixture.oldRef,
      unavailableInputId: REJECTED_INPUT_ID,
      unavailableExecutionId: MISSING_EXECUTION_ID,
      reasonCode: 'session_resume_not_found',
      roleId: ROLE_ID,
      runtimeId: RUNTIME_ID,
      directory: fixture.workspace,
      revision: fixture.chatRevision + 1,
      queuePaused: true,
      queueResumed: false,
      next: 'explicit_input_and_resume'
    });
    const firstInput = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${FIRST_INPUT_ID}`)
    ).json().data;
    expect(firstInput.status).toBe('succeeded');
    expect(firstInput.executionId).toBe(FIRST_EXECUTION_ID);
    const rejectedInput = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${REJECTED_INPUT_ID}`)
    ).json().data;
    expect(rejectedInput.status).toBe('rejected');
    expect(rejectedInput.reasonCode).toBe('session_resume_not_found');
    expect(rejectedInput.executionId).toBe(MISSING_EXECUTION_ID);

    const duplicate = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      request
    );
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().data).toMatchObject({
      status: 'duplicate',
      boundarySequence: receipt.boundarySequence,
      revision: receipt.revision
    });
    expect(gateway.getOperationCalls).toHaveLength(1);
    expect(gateway.starts).toHaveLength(2);
    expect(controlRows(workbench, chatId, 'context_restart')).toHaveLength(1);
    expect(boundaryRows(workbench, chatId)).toHaveLength(1);

    const early = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toBe('context_restart_awaiting_input');
    expect(Number(chatRow(workbench, chatId).queue_paused)).toBe(1);
    expect(gateway.starts).toHaveLength(2);

    const submitted = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: NEW_INPUT_ID,
      kind: 'message',
      text: 'brand new explicit context'
    });
    expect(submitted.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gateway.starts).toHaveLength(2);
    expect(Number(chatRow(workbench, chatId).queue_paused)).toBe(1);

    gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const resumed = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[2]!.input.text).toBe('brand new explicit context');
    expect(gateway.starts[2]!.nativeSessionRef).toBeUndefined();
    expect(gateway.starts[2]!.workspaceDirectory).toBe(fixture.workspace);
    const afterStart = await waitFor(async () => {
      const current = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
      return current.nativeSessionRef?.sessionId === NEW_SESSION_ID ? current : undefined;
    });
    expect(afterStart.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: NEW_SESSION_ID
    });
    expect(afterStart.nativeSessionRef).not.toEqual(fixture.oldRef);

    gateway.states.set(NEW_EXECUTION_ID, 'succeeded');
    await waitFor(async () => {
      const current = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
      return current.currentExecutionId === undefined ? true : undefined;
    });

    const other = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Other chat',
      directory: fixture.workspace
    });
    expect(other.statusCode).toBe(201);
    const otherChatId = other.json().data.chatId as string;
    const crossed = await inject(
      workbench,
      'POST',
      `/api/chats/${otherChatId}/context-restart`,
      request
    );
    expect(crossed.statusCode).toBe(409);
    expect(crossed.json().error).toBe('operation_conflict');
    expect(crossed.json().data).toBeUndefined();

    const firstGatewayCalls = gateway.getOperationCalls.length;
    await closeApp(workbench);
    const reopenedGateway = new ScriptedGateway();
    const reopened = await app(fixture.dataDir, reopenedGateway);
    openApps.add(reopened);
    const replayAfterReopen = await inject(
      reopened,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      request
    );
    expect(replayAfterReopen.statusCode).toBe(200);
    expect(replayAfterReopen.json().data).toMatchObject({
      status: 'duplicate',
      boundarySequence: receipt.boundarySequence,
      revision: receipt.revision,
      fromNativeSessionRef: fixture.oldRef
    });
    expect(reopenedGateway.getOperationCalls).toHaveLength(0);
    expect(reopenedGateway.starts).toHaveLength(0);
    expect(boundaryRows(reopened, chatId)).toHaveLength(1);
    expect(firstGatewayCalls).toBe(1);
  });

  it('keeps the binding and history on stale, unproven and mismatched evidence', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;
    const baselineRevision = Number(chatRow(workbench, chatId).revision);

    const cases: Array<{ readonly body: Record<string, unknown>; readonly error: string }> = [
      {
        body: restartBody(fixture, {
          expectedNativeSessionRef: {
            runtimeId: RUNTIME_ID,
            sessionId: 'ses_some_other_session'
          }
        }),
        error: 'context_evidence_stale'
      },
      {
        body: restartBody(fixture, {
          expectedDirectory: path.join(fixture.dataDir, 'other-workspace')
        }),
        error: 'context_evidence_stale'
      },
      {
        body: restartBody(fixture, { unavailableInputId: FIRST_INPUT_ID }),
        error: 'context_evidence_stale'
      },
      {
        body: restartBody(fixture, {
          unavailableInputId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf'
        }),
        error: 'context_evidence_stale'
      },
      {
        body: restartBody(fixture, { expectedRevision: fixture.chatRevision + 1 }),
        error: 'revision_conflict'
      }
    ];
    for (const entry of cases) {
      const response = await inject(
        workbench,
        'POST',
        `/api/chats/${chatId}/context-restart`,
        entry.body
      );
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe(entry.error);
      assertNoBoundary(workbench, fixture, baselineRevision);
    }

    const originalReceipt = gateway.operationReceipts.get(fixture.rejectedOperationId)!;
    const unknownReceipt = {
      ...originalReceipt,
      status: 'unknown' as const,
      reasonCode: 'session_reconcile_not_found'
    };
    gateway.operationReceipts.set(fixture.rejectedOperationId, unknownReceipt);
    let response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_unavailable_unproven');

    gateway.operationReceipts.set(fixture.rejectedOperationId, {
      ...originalReceipt,
      reasonCode: 'session_reconcile_failed'
    });
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_unavailable_unproven');

    gateway.operationReceipts.set(fixture.rejectedOperationId, {
      ...originalReceipt,
      executionId: '00000000-0000-4000-8000-000000000199'
    });
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_evidence_stale');

    gateway.operationReceipts.set(fixture.rejectedOperationId, {
      ...originalReceipt,
      nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'ses_other_receipt' }
    });
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_evidence_stale');

    gateway.operationReceipts.set(fixture.rejectedOperationId, originalReceipt);
    gateway.throwGetOperation = Object.assign(new Error('Session not found'), {
      status: 404,
      reasonCode: 'session_reconcile_not_found'
    });
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_unavailable_unproven');
    gateway.throwGetOperation = undefined;

    catalogRuntimeId = OTHER_RUNTIME_ID;
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('runtime_incompatible');
    catalogRuntimeId = RUNTIME_ID;

    const otherDirectory = path.join(fixture.dataDir, 'changed-directory');
    mkdirSync(otherDirectory, { recursive: true });
    workbench.database.db
      .prepare('UPDATE chat_chats SET directory = ? WHERE chat_id = ?')
      .run(otherDirectory, chatId);
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_evidence_stale');
    workbench.database.db
      .prepare('UPDATE chat_chats SET directory = ? WHERE chat_id = ?')
      .run(fixture.workspace, chatId);

    workbench.database.db
      .prepare('UPDATE chat_chats SET role_id = ? WHERE chat_id = ?')
      .run(ROLE_B_ID, chatId);
    response = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_evidence_stale');
    workbench.database.db
      .prepare('UPDATE chat_chats SET role_id = ? WHERE chat_id = ?')
      .run(ROLE_ID, chatId);

    assertNoBoundary(workbench, fixture, baselineRevision);
    expect(gateway.starts).toHaveLength(2);
  });

  it('treats a completed idle stop as historical and keeps unresolved stops blocking', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;

    const idleStop = await inject(workbench, 'POST', `/api/chats/${chatId}/stop`, {
      operationId: STOP_OPERATION_ID
    });
    expect(idleStop.statusCode).toBe(202);
    await waitFor(async () => {
      const row = chatRow(workbench, chatId);
      const control = controlRows(workbench, chatId, 'stop').find(
        (entry) => entry.operation_id === STOP_OPERATION_ID
      );
      return row.stop_operation_id === null && control?.status === 'stopped'
        ? true
        : undefined;
    });
    const stoppedRevision = Number(chatRow(workbench, chatId).revision);
    const restarted = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture, { expectedRevision: stoppedRevision })
    );
    expect(restarted.statusCode).toBe(200);
    expect(restarted.json().data.status).toBe('accepted');
    const stopControl = controlRows(workbench, chatId, 'stop').find(
      (entry) => entry.operation_id === STOP_OPERATION_ID
    );
    expect(stopControl?.status).toBe('stopped');
    expect(JSON.parse(String(stopControl?.receipt_json))).toMatchObject({
      operationId: STOP_OPERATION_ID,
      status: 'stopped',
      reasonCode: 'queue_paused'
    });

    const secondStop = await inject(workbench, 'POST', `/api/chats/${chatId}/stop`, {
      operationId: STOP_SECOND_OPERATION_ID
    });
    expect(secondStop.statusCode).toBe(202);
    await waitFor(async () => {
      const row = chatRow(workbench, chatId);
      const control = controlRows(workbench, chatId, 'stop').find(
        (entry) => entry.operation_id === STOP_SECOND_OPERATION_ID
      );
      return row.stop_operation_id === null && control?.status === 'stopped'
        ? true
        : undefined;
    });
    const inputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId,
      kind: 'message',
      text: 'after an idle stop on an unbound boundary'
    });
    gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const resumed = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[2]!.input.text).toBe(
      'after an idle stop on an unbound boundary'
    );
  });

  it('preserves automatic busy retry but pauses when the authorized head is withdrawn', async () => {
    const retryFixture = await prepareRejectedChat();
    const retryBoundary = await inject(
      retryFixture.workbench,
      'POST',
      `/api/chats/${retryFixture.chatId}/context-restart`,
      restartBody(retryFixture)
    );
    expect(retryBoundary.statusCode).toBe(200);
    const retryInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad';
    await inject(retryFixture.workbench, 'POST', `/api/chats/${retryFixture.chatId}/inputs`, {
      inputId: retryInputId,
      kind: 'message',
      text: 'busy then same input'
    });
    retryFixture.gateway.script.push({ kind: 'busy' });
    retryFixture.gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const retryResume = await inject(
      retryFixture.workbench,
      'POST',
      `/api/chats/${retryFixture.chatId}/resume`,
      {}
    );
    expect(retryResume.statusCode).toBe(200);
    await waitFor(async () => (retryFixture.gateway.starts.length === 4 ? true : undefined));
    expect(retryFixture.gateway.starts[2]!.input.text).toBe('busy then same input');
    expect(retryFixture.gateway.starts[3]!.input.text).toBe('busy then same input');
    expect(retryFixture.gateway.starts[2]!.operationId).not.toBe(
      retryFixture.gateway.starts[3]!.operationId
    );
    expect(retryFixture.gateway.starts[2]!.nativeSessionRef).toBeUndefined();
    expect(retryFixture.gateway.starts[3]!.nativeSessionRef).toBeUndefined();

    const withdrawFixture = await prepareRejectedChat(false, 1000);
    const withdrawBoundary = await inject(
      withdrawFixture.workbench,
      'POST',
      `/api/chats/${withdrawFixture.chatId}/context-restart`,
      restartBody(withdrawFixture)
    );
    expect(withdrawBoundary.statusCode).toBe(200);
    const authorizedInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaae';
    await inject(withdrawFixture.workbench, 'POST', `/api/chats/${withdrawFixture.chatId}/inputs`, {
      inputId: authorizedInputId,
      kind: 'message',
      text: 'authorized head'
    });
    withdrawFixture.gateway.script.push({ kind: 'busy' });
    const withdrawResume = await inject(
      withdrawFixture.workbench,
      'POST',
      `/api/chats/${withdrawFixture.chatId}/resume`,
      {}
    );
    expect(withdrawResume.statusCode).toBe(200);
    await waitFor(async () => (withdrawFixture.gateway.starts.length === 3 ? true : undefined));
    const authorizedInput = (
      await inject(
        withdrawFixture.workbench,
        'GET',
        `/api/chats/${withdrawFixture.chatId}/inputs/${authorizedInputId}`
      )
    ).json().data;
    expect(authorizedInput.status).toBe('pending');
    const withdrawn = await inject(
      withdrawFixture.workbench,
      'POST',
      `/api/chats/${withdrawFixture.chatId}/inputs/${authorizedInputId}/withdraw`,
      { expectedRevision: authorizedInput.revision }
    );
    expect(withdrawn.statusCode).toBe(200);
    expect(Number(chatRow(withdrawFixture.workbench, withdrawFixture.chatId).queue_paused)).toBe(1);

    const replacementInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf';
    await inject(withdrawFixture.workbench, 'POST', `/api/chats/${withdrawFixture.chatId}/inputs`, {
      inputId: replacementInputId,
      kind: 'message',
      text: 'replacement must not auto-start'
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(withdrawFixture.gateway.starts).toHaveLength(3);
    withdrawFixture.gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const replacementResume = await inject(
      withdrawFixture.workbench,
      'POST',
      `/api/chats/${withdrawFixture.chatId}/resume`,
      {}
    );
    expect(replacementResume.statusCode).toBe(200);
    await waitFor(async () => (withdrawFixture.gateway.starts.length === 4 ? true : undefined));
    expect(withdrawFixture.gateway.starts[3]!.input.text).toBe(
      'replacement must not auto-start'
    );
    expect(withdrawFixture.gateway.starts[3]!.nativeSessionRef).toBeUndefined();
  });

  it('reconfirms Catalog after the Runtime read and before the boundary commit', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;
    gateway.holdNextGetOperation();
    const pending = inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    await waitFor(async () => (gateway.getOperationCalls.length === 1 ? true : undefined));
    catalogRuntimeId = OTHER_RUNTIME_ID;
    gateway.releaseNextGetOperation();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('runtime_incompatible');
    assertNoBoundary(workbench, fixture, fixture.chatRevision);
    expect(gateway.starts).toHaveLength(2);

    catalogRuntimeId = RUNTIME_ID;
    const retried = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe('accepted');
  });

  it('does not commit after Chat close while the final Catalog validation resumes', async () => {
    const fixture = await prepareRejectedChat();
    holdCatalogFinalHelperResolve();
    const entered = waitForCatalogResolveEntered();
    const pending = fixture.workbench.modules.chat.service.restartContext(
      fixture.chatId,
      {
        operationId: RESTART_OPERATION_ID,
        expectedRevision: fixture.chatRevision,
        expectedNativeSessionRef: fixture.oldRef,
        expectedDirectory: fixture.workspace,
        unavailableInputId: fixture.rejectedInputId
      }
    );
    await entered;
    releaseCatalogResolve();
    await fixture.workbench.modules.chat.close();
    await expect(pending).rejects.toMatchObject({ code: 'chat_closed' });
    assertNoBoundary(fixture.workbench, fixture, fixture.chatRevision);
    await closeApp(fixture.workbench);
  });

  it('does not pause an owned turn when a later pending message is withdrawn', async () => {
    const fixture = await prepareRejectedChat();
    const boundary = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(boundary.statusCode).toBe(200);
    const ownedInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    await inject(fixture.workbench, 'POST', `/api/chats/${fixture.chatId}/inputs`, {
      inputId: ownedInputId,
      kind: 'message',
      text: 'owned turn'
    });
    fixture.gateway.holdNextStart();
    fixture.gateway.script.push({ kind: 'busy' });
    fixture.gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const resumed = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/resume`,
      {}
    );
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => {
      const input = (
        await inject(
          fixture.workbench,
          'GET',
          `/api/chats/${fixture.chatId}/inputs/${ownedInputId}`
        )
      ).json().data;
      return input.status === 'preparing' ? true : undefined;
    });
    const laterInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac';
    await inject(fixture.workbench, 'POST', `/api/chats/${fixture.chatId}/inputs`, {
      inputId: laterInputId,
      kind: 'message',
      text: 'later queued message'
    });
    const laterView = (
      await inject(
        fixture.workbench,
        'GET',
        `/api/chats/${fixture.chatId}/inputs/${laterInputId}`
      )
    ).json().data;
    const withdrawn = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/inputs/${laterInputId}/withdraw`,
      { expectedRevision: laterView.revision }
    );
    expect(withdrawn.statusCode).toBe(200);
    const ownedRow = chatRow(fixture.workbench, fixture.chatId);
    expect(Number(ownedRow.queue_paused)).toBe(0);
    expect(ownedRow.current_input_id).toBe(ownedInputId);

    fixture.gateway.releaseNextStart();
    await waitFor(async () => (fixture.gateway.starts.length === 4 ? true : undefined));
    expect(fixture.gateway.starts[2]!.input.text).toBe('owned turn');
    expect(fixture.gateway.starts[3]!.input.text).toBe('owned turn');
  });

  it('rejects a role revision change during the final Catalog validation', async () => {
    const fixture = await prepareRejectedChat();
    holdCatalogFinalHelperResolve();
    const entered = waitForCatalogResolveEntered();
    const pending = inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    await entered;
    catalogRevision = 2;
    releaseCatalogResolve();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('context_evidence_stale');
    assertNoBoundary(fixture.workbench, fixture, fixture.chatRevision);

    catalogRevision = 1;
    const retried = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe('accepted');
  });

  it('rejects a same-revision role archive during the final Catalog resolve', async () => {
    const fixture = await prepareRejectedChat();
    holdCatalogFinalHelperResolve();
    const entered = waitForCatalogResolveEntered();
    const pending = inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    await entered;
    catalogArchived = true;
    releaseCatalogResolve();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('role_archived');
    assertNoBoundary(fixture.workbench, fixture, fixture.chatRevision);

    catalogArchived = false;
    const retried = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe('accepted');
    const resolveCalls = catalogResolveCalls;
    const runtimeReads = fixture.gateway.getOperationCalls.length;
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.status).toBe('duplicate');
    expect(catalogResolveCalls).toBe(resolveCalls);
    expect(fixture.gateway.getOperationCalls).toHaveLength(runtimeReads);
  });

  it('rejects a runtime-config loss during the final Catalog resolve', async () => {
    const fixture = await prepareRejectedChat();
    holdCatalogFinalHelperResolve();
    const entered = waitForCatalogResolveEntered();
    const pending = inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    await entered;
    catalogRuntimeMissing = true;
    catalogRuntimeId = undefined;
    releaseCatalogResolve();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('runtime_incompatible');
    assertNoBoundary(fixture.workbench, fixture, fixture.chatRevision);

    catalogRuntimeMissing = false;
    catalogRuntimeId = RUNTIME_ID;
    const retried = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe('accepted');
    const resolveCalls = catalogResolveCalls;
    const runtimeReads = fixture.gateway.getOperationCalls.length;
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.status).toBe('duplicate');
    expect(catalogResolveCalls).toBe(resolveCalls);
    expect(fixture.gateway.getOperationCalls).toHaveLength(runtimeReads);
  });

  it('rejects a switch to another runnable installation during the final Catalog resolve', async () => {
    const fixture = await prepareRejectedChat();
    holdCatalogFinalHelperResolve();
    const entered = waitForCatalogResolveEntered();
    const pending = inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    await entered;
    catalogRuntimeId = OTHER_RUNTIME_ID;
    catalogRuntimeMissing = false;
    catalogRunnable = true;
    releaseCatalogResolve();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('runtime_incompatible');
    assertNoBoundary(fixture.workbench, fixture, fixture.chatRevision);

    catalogRuntimeId = RUNTIME_ID;
    const retried = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe('accepted');
    const resolveCalls = catalogResolveCalls;
    const runtimeReads = fixture.gateway.getOperationCalls.length;
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.status).toBe('duplicate');
    expect(catalogResolveCalls).toBe(resolveCalls);
    expect(fixture.gateway.getOperationCalls).toHaveLength(runtimeReads);
  });

  it('clears a plain stop owner when terminal settlement finalizes the stop', async () => {
    const dataDir = temporaryDirectory();
    const workspace = path.join(dataDir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const gateway = new ScriptedGateway();
    gateway.script.push({
      kind: 'accepted',
      executionId: FIRST_EXECUTION_ID,
      sessionId: OLD_SESSION_ID
    });
    const workbench = await app(dataDir, gateway);
    const chat = (
      await inject(workbench, 'POST', '/api/chats', {
        roleId: ROLE_ID,
        title: 'Terminal stop owner',
        directory: workspace
      })
    ).json().data;
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad',
      kind: 'message',
      text: 'running turn'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    await waitFor(async () => {
      const current = (await inject(workbench, 'GET', `/api/chats/${chat.chatId}`)).json().data;
      return current.currentExecutionId === FIRST_EXECUTION_ID ? true : undefined;
    });
    const stopped = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: STOP_OPERATION_ID
    });
    expect(stopped.statusCode).toBe(202);
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    gateway.states.set(FIRST_EXECUTION_ID, 'succeeded');
    await waitFor(async () => {
      const row = chatRow(workbench, chat.chatId);
      const control = controlRows(workbench, chat.chatId, 'stop').find(
        (entry) => entry.operation_id === STOP_OPERATION_ID
      );
      return row.stop_operation_id === null && control?.status === 'stopped'
        ? true
        : undefined;
    });
    const control = controlRows(workbench, chat.chatId, 'stop').find(
      (entry) => entry.operation_id === STOP_OPERATION_ID
    );
    expect(JSON.parse(String(control?.receipt_json))).toMatchObject({
      operationId: STOP_OPERATION_ID,
      status: 'stopped',
      reasonCode: 'execution_terminal'
    });
  });

  it('rejects pending work, an active stop turn and archived chats without side effects', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;

    const pendingInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
    const pending = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: pendingInputId,
      kind: 'message',
      text: 'pending after boundary'
    });
    expect(pending.statusCode).toBe(202);
    const pendingView = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${pendingInputId}`)
    ).json().data;
    expect(pendingView.status).toBe('pending');
    const pendingChat = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
    const queueResponse = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture, {
        expectedRevision: pendingChat.revision,
        unavailableInputId: pendingInputId
      })
    );
    expect(queueResponse.statusCode).toBe(409);
    expect(queueResponse.json().error).toBe('queue_not_empty');
    expect(gateway.starts).toHaveLength(2);

    const withdrawn = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/inputs/${pendingInputId}/withdraw`,
      { expectedRevision: pendingView.revision }
    );
    expect(withdrawn.statusCode).toBe(200);
    const afterWithdraw = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
    expect(afterWithdraw.revision).toBeGreaterThanOrEqual(pendingChat.revision);

    const archived = await inject(workbench, 'POST', `/api/chats/${chatId}/archive`, {
      expectedRevision: afterWithdraw.revision
    });
    expect(archived.statusCode).toBe(200);
    const archivedResponse = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture, { expectedRevision: afterWithdraw.revision + 1 })
    );
    expect(archivedResponse.statusCode).toBe(409);
    expect(archivedResponse.json().error).toBe('chat_archived');
    expect(gateway.starts).toHaveLength(2);

    const activeDir = temporaryDirectory();
    const activeGateway = new ScriptedGateway();
    activeGateway.script.push({
      kind: 'accepted',
      executionId: '00000000-0000-4000-8000-000000000201',
      sessionId: 'ses_active'
    });
    const activeApp = await app(activeDir, activeGateway);
    const activeChat = (
      await inject(activeApp, 'POST', '/api/chats', {
        roleId: ROLE_ID,
        title: 'Active',
        directory: activeDir
      })
    ).json().data;
    await inject(activeApp, 'POST', `/api/chats/${activeChat.chatId}/inputs`, {
      inputId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
      kind: 'message',
      text: 'active turn'
    });
    await waitFor(async () =>
      activeGateway.starts.length === 1 ? true : undefined
    );
    const beforeStop = (
      await inject(activeApp, 'GET', `/api/chats/${activeChat.chatId}`)
    ).json().data;
    const stop = await inject(
      activeApp,
      'POST',
      `/api/chats/${activeChat.chatId}/stop`,
      { operationId: STOP_OPERATION_ID }
    );
    expect(stop.statusCode).toBe(202);
    const paused = (
      await inject(activeApp, 'GET', `/api/chats/${activeChat.chatId}`)
    ).json().data;
    expect(paused.queuePaused).toBe(true);
    const activeResponse = await inject(
      activeApp,
      'POST',
      `/api/chats/${activeChat.chatId}/context-restart`,
      {
        operationId: SECOND_RESTART_OPERATION_ID,
        expectedRevision: paused.revision,
        expectedNativeSessionRef: beforeStop.nativeSessionRef,
        expectedDirectory: activeDir,
        unavailableInputId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5'
      }
    );
    expect(activeResponse.statusCode).toBe(409);
    expect(activeResponse.json().error).toBe('context_busy');
    expect(controlRows(activeApp, activeChat.chatId, 'context_restart')).toHaveLength(0);
    expect(boundaryRows(activeApp, activeChat.chatId)).toHaveLength(0);
  });

  it('rejects a reused operation id from another chat without exposing its receipt', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;
    const accepted = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(accepted.statusCode).toBe(200);
    const other = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Other receipt',
      directory: fixture.workspace
    });
    const otherChatId = other.json().data.chatId as string;
    const conflict = await inject(
      workbench,
      'POST',
      `/api/chats/${otherChatId}/context-restart`,
      restartBody(fixture)
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('operation_conflict');
    expect(conflict.json().data).toBeUndefined();

    const otherDirectory = path.join(fixture.dataDir, 'different-payload');
    mkdirSync(otherDirectory, { recursive: true });
    const sameOperation = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture, { expectedDirectory: otherDirectory })
    );
    expect(sameOperation.statusCode).toBe(409);
    expect(sameOperation.json().error).toBe('operation_conflict');
    expect(controlRows(workbench, chatId, 'context_restart')).toHaveLength(1);
    expect(boundaryRows(workbench, chatId)).toHaveLength(1);
    expect(gateway.starts).toHaveLength(2);
  });

  it('rejects a concurrent revision change and a close during the Runtime read', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;

    gateway.holdNextGetOperation();
    const request = restartBody(fixture);
    const pending = inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      request
    );
    await waitFor(async () => (gateway.getOperationCalls.length === 1 ? true : undefined));

    const second = openDatabase({
      dataDir: fixture.dataDir,
      migrations: []
    });
    try {
      second.db
        .prepare('UPDATE chat_chats SET revision = revision + 1, updated_at = ? WHERE chat_id = ?')
        .run(new Date().toISOString(), chatId);
    } finally {
      second.close();
    }
    gateway.releaseNextGetOperation();
    const raced = await pending;
    expect(raced.statusCode).toBe(409);
    expect(raced.json().error).toBe('revision_conflict');
    const racedRow = chatRow(workbench, chatId);
    expect(racedRow.native_session_ref_json).toBe(JSON.stringify(fixture.oldRef));
    expect(Number(racedRow.queue_paused)).toBe(1);
    expect(controlRows(workbench, chatId, 'context_restart')).toHaveLength(0);
    expect(boundaryRows(workbench, chatId)).toHaveLength(0);

    const retry = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture, { expectedRevision: fixture.chatRevision + 1 })
    );
    expect(retry.statusCode).toBe(200);
    expect(retry.json().data.revision).toBe(fixture.chatRevision + 2);

    const closeFixture = await prepareRejectedChat();
    closeFixture.gateway.holdNextGetOperation();
    const closePromise = closeFixture.workbench.modules.chat.service.restartContext(
      closeFixture.chatId,
      {
        operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        expectedRevision: closeFixture.chatRevision,
        expectedNativeSessionRef: closeFixture.oldRef,
        expectedDirectory: closeFixture.workspace,
        unavailableInputId: closeFixture.rejectedInputId
      }
    );
    await waitFor(async () =>
      closeFixture.gateway.getOperationCalls.length === 1 ? true : undefined
    );
    await closeFixture.workbench.modules.chat.close();
    closeFixture.gateway.releaseNextGetOperation();
    await expect(closePromise).rejects.toMatchObject({ code: 'chat_closed' });
    expect(controlRows(closeFixture.workbench, closeFixture.chatId, 'context_restart')).toHaveLength(0);
    expect(boundaryRows(closeFixture.workbench, closeFixture.chatId)).toHaveLength(0);
    const closeRow = chatRow(closeFixture.workbench, closeFixture.chatId);
    expect(closeRow.native_session_ref_json).toBe(JSON.stringify(closeFixture.oldRef));
    expect(Number(closeRow.revision)).toBe(closeFixture.chatRevision);
    await closeApp(closeFixture.workbench);
  });

  it('rolls back the boundary and the confirmed execution binding when a write fails', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;
    const revision = Number(chatRow(workbench, chatId).revision);
    workbench.database.db
      .prepare('UPDATE chat_inputs SET execution_id = NULL WHERE input_id = ?')
      .run(REJECTED_INPUT_ID);
    workbench.database.db.prepare(
      `CREATE TRIGGER fail_context_boundary
       BEFORE INSERT ON chat_records
       WHEN NEW.kind = 'chat.context_boundary'
       BEGIN
         SELECT RAISE(ABORT, 'context boundary write failed');
       END`
    ).run();

    const failed = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error).toBe('context_restart_failed');
    expect(controlRows(workbench, chatId, 'context_restart')).toHaveLength(0);
    expect(boundaryRows(workbench, chatId)).toHaveLength(0);
    const failedRow = chatRow(workbench, chatId);
    expect(failedRow.native_session_ref_json).toBe(JSON.stringify(fixture.oldRef));
    expect(Number(failedRow.queue_paused)).toBe(1);
    expect(Number(failedRow.revision)).toBe(revision);
    const nullBinding = workbench.database.db
      .prepare('SELECT execution_id FROM chat_inputs WHERE input_id = ?')
      .get(REJECTED_INPUT_ID) as { execution_id: string | null };
    expect(nullBinding.execution_id).toBeNull();

    workbench.database.db.prepare('DROP TRIGGER fail_context_boundary').run();
    const retried = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(retried.statusCode).toBe(200);
    const filled = workbench.database.db
      .prepare('SELECT execution_id, status, reason_code FROM chat_inputs WHERE input_id = ?')
      .get(REJECTED_INPUT_ID) as {
      execution_id: string;
      status: string;
      reason_code: string;
    };
    expect(filled).toEqual({
      execution_id: MISSING_EXECUTION_ID,
      status: 'rejected',
      reason_code: 'session_resume_not_found'
    });
    expect(gateway.starts).toHaveLength(2);
  });

  it('requires a pending message, protects the old directory, and guards the first new binding', async () => {
    const fixture = await prepareRejectedChat();
    const { workbench, gateway, chatId } = fixture;
    const accepted = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/context-restart`,
      restartBody(fixture)
    );
    expect(accepted.statusCode).toBe(200);

    const emptyResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(emptyResume.statusCode).toBe(409);
    expect(emptyResume.json().error).toBe('context_restart_awaiting_input');

    const newDirectory = path.join(fixture.dataDir, 'new-directory');
    mkdirSync(newDirectory, { recursive: true });
    const directoryInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: directoryInputId,
      kind: 'directory_command',
      text: `/cd ${newDirectory}`
    });
    const directoryResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(directoryResume.statusCode).toBe(409);
    expect(directoryResume.json().error).toBe('context_restart_awaiting_input');
    expect(gateway.starts).toHaveLength(2);
    const directoryView = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${directoryInputId}`)
    ).json().data;
    const withdrawn = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/inputs/${directoryInputId}/withdraw`,
      { expectedRevision: directoryView.revision }
    );
    expect(withdrawn.statusCode).toBe(200);

    const messageInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: messageInputId,
      kind: 'message',
      text: 'after directory attempt'
    });
    catalogRuntimeId = OTHER_RUNTIME_ID;
    const wrongRuntimeResume = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(wrongRuntimeResume.statusCode).toBe(200);
    await waitFor(async () => {
      const response = await inject(
        workbench,
        'GET',
        `/api/chats/${chatId}/inputs/${messageInputId}`
      );
      return response.json().data.status === 'rejected' ? true : undefined;
    });
    const wrongRuntimeInput = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${messageInputId}`)
    ).json().data;
    expect(wrongRuntimeInput.reasonCode).toBe('runtime_incompatible');
    expect(gateway.starts).toHaveLength(2);
    const pausedRow = chatRow(workbench, chatId);
    expect(Number(pausedRow.queue_paused)).toBe(1);
    expect(pausedRow.native_session_ref_json).toBeNull();

    catalogRuntimeId = RUNTIME_ID;
    workbench.database.db
      .prepare('UPDATE chat_chats SET directory = ? WHERE chat_id = ?')
      .run(newDirectory, chatId);
    const directoryMessageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: directoryMessageId,
      kind: 'message',
      text: 'after boundary directory change'
    });
    const directoryChangedResume = await inject(
      workbench,
      'POST',
      `/api/chats/${chatId}/resume`,
      {}
    );
    expect(directoryChangedResume.statusCode).toBe(200);
    await waitFor(async () => {
      const response = await inject(
        workbench,
        'GET',
        `/api/chats/${chatId}/inputs/${directoryMessageId}`
      );
      return response.json().data.status === 'rejected' ? true : undefined;
    });
    const directoryChangedInput = (
      await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${directoryMessageId}`)
    ).json().data;
    expect(directoryChangedInput.reasonCode).toBe('context_evidence_stale');
    expect(gateway.starts).toHaveLength(2);
    expect(Number(chatRow(workbench, chatId).queue_paused)).toBe(1);
    workbench.database.db
      .prepare('UPDATE chat_chats SET directory = ? WHERE chat_id = ?')
      .run(fixture.workspace, chatId);

    gateway.script.push({
      kind: 'accepted',
      executionId: NEW_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const explicitInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: explicitInputId,
      kind: 'message',
      text: 'new context after guard'
    });
    const resumed = await inject(workbench, 'POST', `/api/chats/${chatId}/resume`, {});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[2]!.nativeSessionRef).toBeUndefined();
    expect(gateway.starts[2]!.input.text).toBe('new context after guard');
    const bound = await waitFor(async () => {
      const current = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
      return current.nativeSessionRef?.sessionId === NEW_SESSION_ID ? current : undefined;
    });
    expect(bound.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: NEW_SESSION_ID
    });

    gateway.states.set(NEW_EXECUTION_ID, 'succeeded');
    await waitFor(async () => {
      const current = (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data;
      return current.currentExecutionId === undefined ? true : undefined;
    });
    gateway.script.push({
      kind: 'accepted',
      executionId: LATER_EXECUTION_ID,
      sessionId: NEW_SESSION_ID
    });
    const laterInputId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
    await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
      inputId: laterInputId,
      kind: 'message',
      text: 'normal later message'
    });
    await waitFor(async () => (gateway.starts.length === 4 ? true : undefined));
    expect(gateway.starts[3]!.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_ID,
      sessionId: NEW_SESSION_ID
    });
  });
});
