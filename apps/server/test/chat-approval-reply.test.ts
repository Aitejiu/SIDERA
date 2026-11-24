import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatService
} from '@workbench/chat';
import {
  LocalOwnerRuntimeAuthorizer,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type ExecutionState,
  type NativeSessionMoveResult,
  type NativeSessionRef,
  type RuntimeExecutionGateway,
  type RuntimeDatabase,
  type RuntimeExecutionRequest,
  type RuntimeSecretReader,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID as NATIVE_SCOPE_ID,
  SECRET
} from '../../../packages/runtime/test/native-fixtures.js';
import { createExecutionNativeServer } from '../../../packages/runtime/test/execution-fixtures.js';
import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fixture', modelId: 'fixture' } as const;
const REQUEST_ID = 'perm_chat_1';
const SECOND_REQUEST_ID = 'perm_chat_2';
const temporaryDirectories: string[] = [];
const handles: DatabaseHandle[] = [];
const services: ChatService[] = [];
const apps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-chat-approval-'));
  temporaryDirectories.push(directory);
  return directory;
}

function inputId(): string {
  return randomUUID();
}
function operationId(): string {
  return randomUUID();
}

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Approval fixture',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: [],
      runnable: true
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
        model: MODEL,
        instructions: [],
        skills: [],
        mcp: []
      },
      configHash: 'approval-fixture',
      fieldSources: {},
      runnable: true,
      missing: []
    };
  }
} as unknown as CatalogService;

class ApprovalGateway implements RuntimeExecutionGateway {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly replies: Array<{ executionId: string; reply: ApprovalReply }> = [];
  readonly states = new Map<string, ExecutionState>();
  readonly refs = new Map<string, NativeSessionRef>();
  readonly eventPages = new Map<string, Array<ExecutionEventPage['events'][number]>>();
  readonly receipts = new Map<string, ExecutionStartReceipt>();
  replyMode:
    | 'ok'
    | 'unknown'
    | 'not_found'
    | 'conflict'
    | 'terminal'
    | 'error'
    | 'reject_undefined'
    | 'silent' = 'ok';
  replyReason: string | undefined;
  replyGate: Promise<void> | undefined;
  replyEntered: Promise<void> | undefined;
  #releaseReply: (() => void) | undefined;
  #enteredReply: (() => void) | undefined;
  #next = 0;

  holdNextReply(): void {
    this.replyGate = new Promise((resolve) => {
      this.#releaseReply = resolve;
    });
    this.replyEntered = new Promise((resolve) => {
      this.#enteredReply = resolve;
    });
  }

  releaseReply(): void {
    this.#releaseReply?.();
    this.#releaseReply = undefined;
    this.replyGate = undefined;
  }

  emitApproval(
    executionId: string,
    requestId: string,
    status: 'pending' | 'replied' | 'rejected',
    decision?: string
  ): void {
    const list = this.eventPages.get(executionId) ?? [];
    list.push({
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: list.length + 1,
      kind: 'approval',
      occurredAt: '2026-11-24T00:00:00.000Z',
      data: {
        requestId,
        action: 'write',
        resources: ['notes.txt'],
        status,
        ...(decision === undefined ? {} : { decision })
      }
    });
    this.eventPages.set(executionId, list);
    this.states.set(executionId, status === 'pending' ? 'waiting' : 'running');
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    this.#next += 1;
    const executionId = `00000000-0000-4000-8000-${String(this.#next).padStart(12, '0')}`;
    const nativeSessionRef = {
      runtimeId: RUNTIME_ID,
      sessionId: `ses_approval_${this.#next}`
    };
    const receipt: ExecutionStartReceipt = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef
    };
    this.receipts.set(request.operationId, receipt);
    this.refs.set(executionId, nativeSessionRef);
    this.states.set(executionId, 'running');
    this.eventPages.set(executionId, []);
    return receipt;
  }

  async getOperation(operation: Uuid): Promise<ExecutionStartReceipt> {
    return (
      this.receipts.get(operation) ?? {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: operation,
        status: 'unknown',
        reasonCode: 'not_found'
      }
    );
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state: this.states.get(executionId) ?? 'unknown',
      requestedModel: MODEL,
      nativeSessionRef:
        this.refs.get(executionId) ?? {
          runtimeId: RUNTIME_ID,
          sessionId: 'ses_approval_missing'
        },
      lastEventSequence: this.eventPages.get(executionId)?.length ?? 0
    };
  }

  async events(executionId: Uuid, afterSequence: number, limit = 200): Promise<ExecutionEventPage> {
    const all = (this.eventPages.get(executionId) ?? []).filter(
      (event) => event.sequence > afterSequence
    );
    const page = all.slice(0, limit);
    return {
      events: page,
      nextSequence: page[page.length - 1]?.sequence ?? afterSequence,
      hasMore: page.length < all.length
    };
  }

  async interrupt(): Promise<StopReceipt> {
    throw new Error('not used');
  }

  async replyApproval(executionId: Uuid, reply: ApprovalReply): Promise<void> {
    this.replies.push({ executionId, reply });
    this.#enteredReply?.();
    this.#enteredReply = undefined;
    if (this.replyGate !== undefined) await this.replyGate;
    if (this.replyMode === 'silent') return;
    if (this.replyMode === 'reject_undefined') throw undefined;
    if (this.replyMode === 'unknown') {
      throw Object.assign(new Error('lost'), {
        reasonCode: this.replyReason ?? 'approval_reply_unknown'
      });
    }
    if (this.replyMode === 'not_found') {
      throw Object.assign(new Error('missing'), { reasonCode: 'approval_not_found' });
    }
    if (this.replyMode === 'conflict') {
      throw Object.assign(new Error('conflict'), { reasonCode: 'approval_reply_conflict' });
    }
    if (this.replyMode === 'terminal') {
      throw Object.assign(new Error('terminal'), { reasonCode: 'execution_terminal' });
    }
    if (this.replyMode === 'error') {
      throw Object.assign(new Error('error'), {
        reasonCode: this.replyReason ?? 'approval_reply_unknown'
      });
    }
    this.emitApproval(executionId, reply.requestId, 'replied', reply.decision);
  }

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
      reasonCode: 'not_used'
    };
  }

  async moveSession(
    reference: NativeSessionRef,
    directory: string
  ): Promise<NativeSessionMoveResult> {
    return { ...reference, directory };
  }

  async moveSessionForAttempt(
    reference: NativeSessionRef,
    directory: string
  ): Promise<RuntimeSessionMoveSubmission> {
    return {
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory
    };
  }

  async verifySessionMove(
    _request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    return { status: 'unresolved', reasonCode: 'not_used' };
  }
}

function openChatHandle(dataDir = temporaryDirectory()): DatabaseHandle {
  const handle = openDatabase({
    dataDir: path.join(dataDir, 'chat-db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  handles.push(handle);
  return handle;
}

function makeService(handle: DatabaseHandle, gateway: ApprovalGateway): ChatService {
  const module = createChatModule({
    database: handle.db as unknown as ChatDatabase,
    catalog,
    runtime: gateway,
    defaultWorkspaceDirectory: temporaryDirectory(),
    pollIntervalMs: 10
  });
  services.push(module.service);
  return module.service;
}

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(gateway = new ApprovalGateway()) {
  const dataDir = temporaryDirectory();
  const handle = openChatHandle(dataDir);
  const service = makeService(handle, gateway);
  const chat = await service.create({ roleId: ROLE_ID, title: 'Approval chat' });
  await service.submit(chat.chatId, {
    inputId: inputId(),
    kind: 'message',
    text: 'approval target'
  });
  const started = await waitFor(async () => {
    const current = await service.read(chat.chatId);
    return current.currentExecutionId === undefined ? undefined : current;
  });
  gateway.emitApproval(started.currentExecutionId!, REQUEST_ID, 'pending');
  await waitFor(async () => {
    const page = await service.records(chat.chatId, 0, 100);
    return page.records.some(
      (record) =>
        record.kind === 'approval' &&
        record.data.requestId === REQUEST_ID &&
        record.data.status === 'pending'
    )
      ? true
      : undefined;
  });
  return {
    dataDir,
    handle,
    service,
    gateway,
    chat,
    inputId: started.currentInputId!,
    executionId: started.currentExecutionId!
  };
}

function replyRequest(executionId: string, expectedCurrentInputId: string) {
  return {
    operationId: operationId(),
    executionId,
    expectedCurrentInputId,
    decision: 'once' as const
  };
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

async function httpSetup() {
  const gateway = new ApprovalGateway();
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory(),
    catalogService: catalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 10
  });
  apps.push(workbench);
  const created = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    title: 'Approval HTTP chat'
  });
  expect(created.statusCode).toBe(201);
  const chat = created.json().data as { chatId: string };
  const targetInputId = inputId();
  const submitted = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
    inputId: targetInputId,
    kind: 'message',
    text: 'approval target'
  });
  expect(submitted.statusCode).toBe(202);
  const started = await waitFor(async () => {
    const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}`);
    const current = response.json().data as {
      currentInputId?: string;
      currentExecutionId?: string;
    };
    return current.currentExecutionId === undefined ? undefined : current;
  });
  gateway.emitApproval(started.currentExecutionId!, REQUEST_ID, 'pending');
  await waitFor(async () => {
    const response = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records`);
    const records = response.json().data.records as Array<{
      kind: string;
      data: Record<string, unknown>;
    }>;
    return records.some(
      (record) =>
        record.kind === 'approval' &&
        record.data.requestId === REQUEST_ID &&
        record.data.status === 'pending'
    )
      ? true
      : undefined;
  });
  return {
    gateway,
    workbench,
    chatId: chat.chatId,
    inputId: started.currentInputId!,
    executionId: started.currentExecutionId!
  };
}

const NATIVE_MODEL = {
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  variant: 'max'
} as const;

async function nativeRuntimeSetup() {
  const dataDir = temporaryDirectory();
  const runtimeDb = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) runtimeDb.exec(statement);
  }
  const spawner = new FakeSpawner();
  let next = 0;
  const server = createExecutionNativeServer(dataDir, spawner, {
    onPrompt(context) {
      const permission = {
        id: 'perm_native_1',
        sessionID: context.session.id,
        action: 'file.write',
        resources: ['notes.txt']
      };
      context.addPermission(permission);
      context.emit({ type: 'permission.asked', data: permission });
    }
  });
  const runtime = createRuntimeModule({
    database: runtimeDb as unknown as RuntimeDatabase,
    dataRoot: path.join(dataDir, 'runtime'),
    probeVersion: async () => 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 7, value: SECRET };
      }
    } satisfies RuntimeSecretReader,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl: server.fetchImpl,
    metadataPollIntervalMs: 1,
    moveConfirmIntervalMs: 1,
    idFactory: () => `00000000-0000-4000-b000-${String(++next).padStart(12, '0')}`
  });
  const installation = await runtime.installations.register({
    executablePath: '/tmp/opencode-w11-d1-approval'
  });
  const nativeCatalog = {
    async getRole(reference: { roleId: string }) {
      return {
        roleId: reference.roleId,
        name: 'Native approval fixture',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-11-24T00:00:00.000Z',
        updatedAt: '2026-11-24T00:00:00.000Z',
        archived: false,
        resources: [],
        missing: [],
        runnable: true
      };
    },
    async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
      return {
        role: request.roleRef,
        runtimeId: installation.runtimeId,
        scopeId: SCOPE_ID,
        settings: {
          roleRevision: request.roleRef.revision,
          scopeId: NATIVE_SCOPE_ID,
          model: NATIVE_MODEL,
          instructions: [],
          skills: [],
          mcp: [],
          credentialIds: [CREDENTIAL_ID]
        },
        configHash: 'native-approval-fixture',
        fieldSources: {},
        runnable: true,
        missing: []
      };
    }
  } as unknown as CatalogService;
  const handle = openChatHandle(dataDir);
  const service = createChatModule({
    database: handle.db as unknown as ChatDatabase,
    catalog: nativeCatalog,
    runtime: runtime.executions,
    defaultWorkspaceDirectory: dataDir,
    pollIntervalMs: 10
  }).service;
  services.push(service);
  const chat = await service.create({ roleId: ROLE_ID, title: 'Native approval chat' });
  const targetInputId = inputId();
  await service.submit(chat.chatId, {
    inputId: targetInputId,
    kind: 'message',
    text: 'native approval target'
  });
  const started = await waitFor(async () => {
    const current = await service.read(chat.chatId);
    return current.currentExecutionId === undefined ? undefined : current;
  });
  await waitFor(async () => {
    const page = await service.records(chat.chatId, 0, 100);
    return page.records.some(
      (record) =>
        record.kind === 'approval' &&
        record.data.requestId === 'perm_native_1' &&
        record.data.status === 'pending'
    )
      ? true
      : undefined;
  });
  return {
    runtime,
    runtimeDb,
    server,
    handle,
    service,
    chat,
    inputId: started.currentInputId!,
    executionId: started.currentExecutionId!
  };
}

function approvalBody(
  executionId: string,
  expectedCurrentInputId: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    operationId: operationId(),
    executionId,
    expectedCurrentInputId,
    decision: 'once',
    ...overrides
  };
}

function approvalControlCount(workbench: WorkbenchApp): number {
  const control = workbench.database.db
    .prepare(`SELECT COUNT(*) AS total FROM chat_controls WHERE kind = 'approval'`)
    .get() as { total: number };
  return control.total;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const service of services.splice(0)) await service.close().catch(() => undefined);
  for (const handle of handles.splice(0)) {
    try {
      handle.close();
    } catch {
      // already closed
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W11-D1 Chat-scoped approval replies', () => {
  it('admits once/reject once and replays the same operation read-only', async () => {
    const fixture = await setup();
    const once = replyRequest(fixture.executionId, fixture.inputId);
    const first = await fixture.service.replyApproval(
      fixture.chat.chatId,
      REQUEST_ID,
      once
    );
    expect(first).toMatchObject({
      status: 'accepted',
      chatId: fixture.chat.chatId,
      inputId: fixture.inputId,
      executionId: fixture.executionId,
      requestId: REQUEST_ID,
      decision: 'once'
    });
    expect(first.reasonCode).toBeUndefined();
    expect(fixture.gateway.replies).toHaveLength(1);
    await waitFor(async () =>
      (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === REQUEST_ID &&
          record.data.status === 'replied'
      )
        ? true
        : undefined
    );
    const replay = await fixture.service.replyApproval(
      fixture.chat.chatId,
      REQUEST_ID,
      once
    );
    expect(replay.status).toBe('accepted');
    expect(fixture.gateway.replies).toHaveLength(1);
    const beforeRead = fixture.gateway.replies.length;
    await fixture.service.records(fixture.chat.chatId, 0, 100);
    await fixture.service.read(fixture.chat.chatId);
    expect(fixture.gateway.replies).toHaveLength(beforeRead);

    fixture.gateway.emitApproval(fixture.executionId, SECOND_REQUEST_ID, 'pending');
    await waitFor(async () =>
      (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === SECOND_REQUEST_ID &&
          record.data.status === 'pending'
      )
        ? true
        : undefined
    );
    const reject = await fixture.service.replyApproval(fixture.chat.chatId, SECOND_REQUEST_ID, {
      ...replyRequest(fixture.executionId, fixture.inputId),
      decision: 'reject'
    });
    expect(reject.status).toBe('accepted');
    expect(fixture.gateway.replies).toHaveLength(2);
    expect(fixture.gateway.replies[1]!.reply).toMatchObject({
      requestId: SECOND_REQUEST_ID,
      decision: 'reject'
    });
    await waitFor(async () =>
      (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === SECOND_REQUEST_ID &&
          record.data.status === 'replied' &&
          record.data.decision === 'reject'
      )
        ? true
        : undefined
    );
  });

  it('rejects a different tuple and a stop-operation collision without a second Runtime call', async () => {
    const fixture = await setup();
    const once = replyRequest(fixture.executionId, fixture.inputId);
    await fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, once);
    const conflicts = [
      fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...once,
        decision: 'reject'
      }),
      fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...once,
        operationId: operationId()
      })
    ];
    for (const conflict of conflicts) {
      await expect(conflict).rejects.toMatchObject({
        reasonCode: 'approval_reply_conflict'
      });
    }
    expect(fixture.gateway.replies).toHaveLength(1);

    const stopOperationId = operationId();
    await fixture.service.stop(fixture.chat.chatId, { operationId: stopOperationId });
    await expect(
      fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...once,
        operationId: stopOperationId
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_reply_conflict' });
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('rejects wrong chat, stale target, absent pending evidence and always before Runtime', async () => {
    const fixture = await setup();
    const other = await fixture.service.create({ roleId: ROLE_ID, title: 'Other chat' });
    await expect(
      fixture.service.replyApproval(
        other.chatId,
        REQUEST_ID,
        replyRequest(fixture.executionId, fixture.inputId)
      )
    ).rejects.toMatchObject({ reasonCode: 'approval_not_current' });
    await expect(
      fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...replyRequest(fixture.executionId, fixture.inputId),
        expectedCurrentInputId: inputId()
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_not_current' });

    fixture.gateway.emitApproval(fixture.executionId, 'perm_other', 'pending');
    await waitFor(async () =>
      (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
        (record) => record.data.requestId === 'perm_other'
      )
        ? true
        : undefined
    );
    await expect(
      fixture.service.replyApproval(
        fixture.chat.chatId,
        'perm_absent',
        replyRequest(fixture.executionId, fixture.inputId)
      )
    ).rejects.toMatchObject({ reasonCode: 'approval_not_found' });
    await expect(
      fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...replyRequest(fixture.executionId, fixture.inputId),
        decision: 'always' as never
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_always_unavailable' });
    expect(fixture.gateway.replies).toHaveLength(0);
    const controls = fixture.handle.db
      .prepare(`SELECT COUNT(*) AS total FROM chat_controls WHERE kind = 'approval'`)
      .get() as { total: number };
    expect(controls.total).toBe(0);
  });

  it('serializes two facades for one operation and rejects a different operation for the same request', async () => {
    const fixture = await setup();
    const second = makeService(fixture.handle, fixture.gateway);
    fixture.gateway.holdNextReply();
    const request = replyRequest(fixture.executionId, fixture.inputId);
    const first = fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request);
    await fixture.gateway.replyEntered!;
    const replay = second.replyApproval(fixture.chat.chatId, REQUEST_ID, request);
    const competing = second.replyApproval(fixture.chat.chatId, REQUEST_ID, {
      ...request,
      operationId: operationId()
    });
    await expect(competing).rejects.toMatchObject({
      reasonCode: 'approval_reply_conflict'
    });
    fixture.gateway.releaseReply();
    expect((await first).status).toBe('accepted');
    expect((await replay).status).toBe('unknown');
    expect(fixture.gateway.replies).toHaveLength(1);
    expect(
      (await second.replyApproval(fixture.chat.chatId, REQUEST_ID, request)).status
    ).toBe('accepted');
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('settles the captured reservation when a caller mutates its request object', async () => {
    const fixture = await setup();
    fixture.gateway.emitApproval(fixture.executionId, SECOND_REQUEST_ID, 'pending');
    await waitFor(async () =>
      (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === SECOND_REQUEST_ID &&
          record.data.status === 'pending'
      )
        ? true
        : undefined
    );
    fixture.gateway.holdNextReply();
    const firstRequest = replyRequest(fixture.executionId, fixture.inputId);
    const firstOperation = firstRequest.operationId;
    const secondRequest = replyRequest(fixture.executionId, fixture.inputId);
    const secondOperation = secondRequest.operationId;
    const first = fixture.service.replyApproval(
      fixture.chat.chatId,
      REQUEST_ID,
      firstRequest
    );
    await fixture.gateway.replyEntered!;
    const second = fixture.service.replyApproval(
      fixture.chat.chatId,
      SECOND_REQUEST_ID,
      secondRequest
    );
    await waitFor(async () => (fixture.gateway.replies.length === 2 ? true : undefined));
    (firstRequest as { operationId: string }).operationId = secondOperation;
    fixture.gateway.releaseReply();
    const [firstReceipt, secondReceipt] = await Promise.all([first, second]);
    expect(firstReceipt).toMatchObject({
      operationId: firstOperation,
      requestId: REQUEST_ID,
      status: 'accepted'
    });
    expect(secondReceipt).toMatchObject({
      operationId: secondOperation,
      requestId: SECOND_REQUEST_ID,
      status: 'accepted'
    });
    const rows = fixture.handle.db
      .prepare(
        `SELECT operation_id, status FROM chat_controls
         WHERE operation_id IN (?, ?)`
      )
      .all(firstOperation, secondOperation) as Array<{
      operation_id: string;
      status: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'accepted')).toBe(true);
    expect(fixture.gateway.replies).toHaveLength(2);
  });

  it('refuses a persisted terminal current state inside the admission transaction', async () => {
    const fixture = await setup();
    fixture.handle.db
      .prepare('UPDATE chat_chats SET current_execution_state = ? WHERE chat_id = ?')
      .run('succeeded', fixture.chat.chatId);
    await expect(
      fixture.service.replyApproval(
        fixture.chat.chatId,
        REQUEST_ID,
        replyRequest(fixture.executionId, fixture.inputId)
      )
    ).rejects.toMatchObject({ reasonCode: 'execution_terminal' });
    expect(fixture.gateway.replies).toHaveLength(0);
    const controls = fixture.handle.db
      .prepare(`SELECT COUNT(*) AS total FROM chat_controls WHERE kind = 'approval'`)
      .get() as { total: number };
    expect(controls.total).toBe(0);
  });

  it('lets the transaction own nonexistent-chat and reused-operation precedence', async () => {
    const fixture = await setup();
    const nonexistentChat = randomUUID();
    const fresh = replyRequest(fixture.executionId, fixture.inputId);
    await expect(
      fixture.service.replyApproval(nonexistentChat, REQUEST_ID, fresh)
    ).rejects.toMatchObject({ reasonCode: 'approval_not_current' });
    expect(fixture.gateway.replies).toHaveLength(0);

    const admitted = replyRequest(fixture.executionId, fixture.inputId);
    await fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, admitted);
    expect(fixture.gateway.replies).toHaveLength(1);
    await expect(
      fixture.service.replyApproval(nonexistentChat, REQUEST_ID, admitted)
    ).rejects.toMatchObject({ reasonCode: 'approval_reply_conflict' });
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('keeps same-request reservation conflicts ahead of persisted terminal state', async () => {
    const fixture = await setup();
    const original = replyRequest(fixture.executionId, fixture.inputId);
    await fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, original);
    expect(fixture.gateway.replies).toHaveLength(1);
    fixture.handle.db
      .prepare('UPDATE chat_chats SET current_execution_state = ? WHERE chat_id = ?')
      .run('succeeded', fixture.chat.chatId);
    const replayPromise = fixture.service.replyApproval(
      fixture.chat.chatId,
      REQUEST_ID,
      original
    );
    const conflictPromise = fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
      ...original,
      operationId: operationId()
    });
    await expect(replayPromise).resolves.toMatchObject({ status: 'accepted' });
    await expect(conflictPromise).rejects.toMatchObject({
      reasonCode: 'approval_reply_conflict'
    });
    expect(fixture.gateway.replies).toHaveLength(1);
    const controls = fixture.handle.db
      .prepare(`SELECT COUNT(*) AS total FROM chat_controls WHERE kind = 'approval'`)
      .get() as { total: number };
    expect(controls.total).toBe(1);
  });

  it('keeps unknown reserved across close/reopen and never touches a successor', async () => {
    const fixture = await setup();
    fixture.gateway.holdNextReply();
    const request = replyRequest(fixture.executionId, fixture.inputId);
    const pending = fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request);
    await fixture.gateway.replyEntered!;
    await fixture.service.close();
    fixture.handle.close();
    fixture.gateway.releaseReply();
    await expect(pending).resolves.toMatchObject({ status: 'unknown' });

    const reopenedHandle = openChatHandle(fixture.dataDir);
    const reopened = makeService(reopenedHandle, fixture.gateway);
    const replay = await reopened.replyApproval(fixture.chat.chatId, REQUEST_ID, request);
    expect(replay.status).toBe('unknown');
    await expect(
      reopened.replyApproval(fixture.chat.chatId, REQUEST_ID, {
        ...request,
        operationId: operationId()
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_reply_conflict' });
    expect(fixture.gateway.replies).toHaveLength(1);

    fixture.gateway.states.set(fixture.executionId, 'succeeded');
    await waitFor(async () => {
      const chat = await reopened.read(fixture.chat.chatId);
      return chat.currentExecutionId === undefined ? true : undefined;
    });
    await reopened.submit(fixture.chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'successor'
    });
    const successor = await waitFor(async () => {
      const chat = await reopened.read(fixture.chat.chatId);
      return chat.currentExecutionId === undefined ? undefined : chat;
    });
    expect(successor.currentExecutionId).not.toBe(fixture.executionId);
    const afterSuccessor = await reopened.replyApproval(
      fixture.chat.chatId,
      REQUEST_ID,
      request
    );
    expect(afterSuccessor.status).toBe('unknown');
    expect(fixture.gateway.replies).toHaveLength(1);
    const chat = await reopened.read(fixture.chat.chatId);
    expect(chat.currentExecutionId).toBe(successor.currentExecutionId);
    expect(chat.currentInputId).toBe(successor.currentInputId);

    const row = reopenedHandle.db
      .prepare(
        `SELECT status, target_input_id, target_execution_id
         FROM chat_controls WHERE operation_id = ?`
      )
      .get(request.operationId) as {
      status: string;
      target_input_id: string;
      target_execution_id: string;
    };
    expect(row).toMatchObject({
      status: 'unknown',
      target_input_id: fixture.inputId,
      target_execution_id: fixture.executionId
    });
  });

  it('distinguishes known refusals from ambiguous errors', async () => {
    const cases: Array<{
      mode: 'not_found' | 'conflict' | 'terminal' | 'error' | 'unknown';
      reason?: string;
      expected: 'approval_not_found' | 'approval_reply_conflict' | 'execution_terminal' | string;
      status: 'rejected' | 'unknown';
    }> = [
      { mode: 'not_found', expected: 'approval_not_found', status: 'rejected' },
      { mode: 'conflict', expected: 'approval_reply_conflict', status: 'rejected' },
      { mode: 'terminal', expected: 'execution_terminal', status: 'rejected' },
      {
        mode: 'error',
        reason: 'local_owner_required',
        expected: 'local_owner_required',
        status: 'rejected'
      },
      {
        mode: 'error',
        reason: 'approval_state_unavailable',
        expected: 'approval_state_unavailable',
        status: 'unknown'
      },
      { mode: 'unknown', expected: 'approval_reply_unknown', status: 'unknown' }
    ];
    for (const testCase of cases) {
      const fixture = await setup();
      fixture.gateway.replyMode = testCase.mode;
      fixture.gateway.replyReason = testCase.reason;
      const request = replyRequest(fixture.executionId, fixture.inputId);
      if (testCase.status === 'rejected') {
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request)
        ).rejects.toMatchObject({ reasonCode: testCase.expected });
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request)
        ).rejects.toMatchObject({ reasonCode: testCase.expected });
        const row = fixture.handle.db
          .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
          .get(request.operationId) as { status: string };
        expect(row.status).toBe('rejected');
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
            ...request,
            operationId: operationId()
          })
        ).rejects.toMatchObject({ reasonCode: testCase.expected });
      } else {
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request)
        ).resolves.toMatchObject({ status: 'unknown', reasonCode: testCase.expected });
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, request)
        ).resolves.toMatchObject({ status: 'unknown', reasonCode: testCase.expected });
        await expect(
          fixture.service.replyApproval(fixture.chat.chatId, REQUEST_ID, {
            ...request,
            operationId: operationId()
          })
        ).rejects.toMatchObject({ reasonCode: 'approval_reply_conflict' });
      }
      expect(fixture.gateway.replies).toHaveLength(1);
    }
  });

  it('persists unknown for a reasonless rejected gateway call', async () => {
    const fixture = await httpSetup();
    fixture.gateway.replyMode = 'reject_undefined';
    const body = approvalBody(fixture.executionId, fixture.inputId);
    const response = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      body
    );
    expect(response.statusCode).toBe(202);
    expect(response.json().data).toMatchObject({
      operationId: body.operationId,
      status: 'unknown',
      reasonCode: 'approval_reply_unknown'
    });
    const row = fixture.workbench.database.db
      .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(body.operationId) as { status: string; receipt_json: string };
    expect(row.status).toBe('unknown');
    expect(JSON.parse(row.receipt_json)).toMatchObject({
      status: 'unknown',
      reasonCode: 'approval_reply_unknown'
    });
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      body
    );
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.status).toBe('unknown');
    expect(replay.json().data.reasonCode).toBe('approval_reply_unknown');
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('sanitizes unknown gateway reasons across receipt, SQLite and replay', async () => {
    const fixture = await httpSetup();
    const marker = 'RAW_UPSTREAM_MARKER_9f41c2';
    fixture.gateway.replyMode = 'error';
    fixture.gateway.replyReason = marker;
    const body = approvalBody(fixture.executionId, fixture.inputId);
    const response = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      body
    );
    expect(response.statusCode).toBe(202);
    expect(response.json().data).toMatchObject({
      status: 'unknown',
      reasonCode: 'approval_reply_unknown'
    });
    expect(JSON.stringify(response.json())).not.toContain(marker);
    const row = fixture.workbench.database.db
      .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(body.operationId) as { status: string; receipt_json: string };
    expect(row.status).toBe('unknown');
    expect(row.receipt_json).not.toContain(marker);
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      body
    );
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.reasonCode).toBe('approval_reply_unknown');
    expect(JSON.stringify(replay.json())).not.toContain(marker);
    const records = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
    expect(JSON.stringify(records.json())).not.toContain(marker);
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('returns accepted without fabricating a replied record for a silent gateway call', async () => {
    const fixture = await httpSetup();
    fixture.gateway.replyMode = 'silent';
    const body = approvalBody(fixture.executionId, fixture.inputId);
    const response = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      body
    );
    expect(response.statusCode).toBe(202);
    expect(response.json().data).toMatchObject({ status: 'accepted' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const records = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
    const approvalRecords = (records.json().data.records as Array<{
      kind: string;
      data: Record<string, unknown>;
    }>).filter(
      (record) => record.kind === 'approval' && record.data.requestId === REQUEST_ID
    );
    expect(approvalRecords.some((record) => record.data.status === 'replied')).toBe(false);
    expect(approvalRecords.at(-1)?.data.status).toBe('pending');
    const chat = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}`);
    expect(chat.json().data.queuePaused).toBe(false);
    expect(chat.json().data.currentExecutionId).toBe(fixture.executionId);
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('serves the exact HTTP contract, stable errors and authoritative readback', async () => {
    const fixture = await httpSetup();
    const once = approvalBody(fixture.executionId, fixture.inputId);
    const accepted = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      once
    );
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data).toMatchObject({
      operationId: once.operationId,
      chatId: fixture.chatId,
      inputId: fixture.inputId,
      executionId: fixture.executionId,
      requestId: REQUEST_ID,
      decision: 'once',
      status: 'accepted'
    });
    expect(fixture.gateway.replies).toHaveLength(1);
    await waitFor(async () => {
      const response = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
      const records = response.json().data.records as Array<{
        kind: string;
        data: Record<string, unknown>;
      }>;
      return records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === REQUEST_ID &&
          record.data.status === 'replied'
      )
        ? true
        : undefined;
    });

    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      once
    );
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.status).toBe('accepted');
    expect(fixture.gateway.replies).toHaveLength(1);
    const execution = await inject(
      fixture.workbench,
      'GET',
      `/api/executions/${fixture.executionId}`
    );
    expect(execution.statusCode).toBe(200);
    expect(execution.json().data.state).toBe('running');
    expect(fixture.gateway.replies).toHaveLength(1);

    fixture.gateway.emitApproval(fixture.executionId, SECOND_REQUEST_ID, 'pending');
    await waitFor(async () => {
      const response = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
      const records = response.json().data.records as Array<{
        kind: string;
        data: Record<string, unknown>;
      }>;
      return records.some(
        (record) =>
          record.kind === 'approval' &&
          record.data.requestId === SECOND_REQUEST_ID &&
          record.data.status === 'pending'
      )
        ? true
        : undefined;
    });
    const rejectBody = approvalBody(fixture.executionId, fixture.inputId, {
      decision: 'reject'
    });
    const rejected = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${SECOND_REQUEST_ID}/reply`,
      rejectBody
    );
    expect(rejected.statusCode).toBe(202);
    expect(rejected.json().data).toMatchObject({
      requestId: SECOND_REQUEST_ID,
      decision: 'reject',
      status: 'accepted'
    });
    expect(fixture.gateway.replies).toHaveLength(2);
    const rejectReplay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${SECOND_REQUEST_ID}/reply`,
      rejectBody
    );
    expect(rejectReplay.statusCode).toBe(202);
    expect(rejectReplay.json().data.status).toBe('accepted');
    expect(fixture.gateway.replies).toHaveLength(2);

    const extra = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      { ...approvalBody(fixture.executionId, fixture.inputId), message: 'no' }
    );
    expect(extra.statusCode).toBe(400);
    expect(extra.json().error).toBe('invalid_request');

    const always = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId, { decision: 'always' })
    );
    expect(always.statusCode).toBe(409);
    expect(always.json().error).toBe('approval_always_unavailable');
    expect(fixture.gateway.replies).toHaveLength(2);
    expect(approvalControlCount(fixture.workbench)).toBe(2);

    const other = await inject(fixture.workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Wrong chat'
    });
    const wrongChat = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${other.json().data.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId)
    );
    expect(wrongChat.statusCode).toBe(409);
    expect(wrongChat.json().error).toBe('approval_not_current');
    expect(fixture.gateway.replies).toHaveLength(2);
    expect(approvalControlCount(fixture.workbench)).toBe(2);

    const missing = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/perm_absent/reply`,
      approvalBody(fixture.executionId, fixture.inputId)
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('approval_not_found');
    expect(fixture.gateway.replies).toHaveLength(2);
    expect(approvalControlCount(fixture.workbench)).toBe(2);

    const fresh = await inject(fixture.workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'No approval fact'
    });
    const freshInput = inputId();
    await inject(fixture.workbench, 'POST', `/api/chats/${fresh.json().data.chatId}/inputs`, {
      inputId: freshInput,
      kind: 'message',
      text: 'no pending approval'
    });
    const freshCurrent = await waitFor(async () => {
      const response = await inject(
        fixture.workbench,
        'GET',
        `/api/chats/${fresh.json().data.chatId}`
      );
      const current = response.json().data as {
        currentInputId?: string;
        currentExecutionId?: string;
      };
      return current.currentExecutionId === undefined ? undefined : current;
    });
    const unsupported = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fresh.json().data.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(freshCurrent.currentExecutionId!, freshCurrent.currentInputId!)
    );
    expect(unsupported.statusCode).toBe(404);
    expect(unsupported.json().error).toBe('approval_not_found');
    expect(fixture.gateway.replies).toHaveLength(2);
  });

  it('requires the latest persisted pending event for the exact request over HTTP', async () => {
    const fixture = await httpSetup();
    fixture.gateway.emitApproval(fixture.executionId, 'perm_other', 'pending');
    await waitFor(async () => {
      const response = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
      const records = response.json().data.records as Array<{
        kind: string;
        data: Record<string, unknown>;
      }>;
      return records.some((record) => record.data.requestId === 'perm_other') ? true : undefined;
    });
    const absent = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/perm_absent/reply`,
      approvalBody(fixture.executionId, fixture.inputId)
    );
    expect(absent.statusCode).toBe(404);
    expect(absent.json().error).toBe('approval_not_found');

    fixture.gateway.emitApproval(fixture.executionId, REQUEST_ID, 'replied', 'once');
    await waitFor(async () => {
      const response = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}/records`);
      const records = response.json().data.records as Array<{
        kind: string;
        data: Record<string, unknown>;
      }>;
      return records.some(
        (record) =>
          record.data.requestId === REQUEST_ID && record.data.status === 'replied'
      )
        ? true
        : undefined;
    });
    const replied = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId)
    );
    expect(replied.statusCode).toBe(404);
    expect(replied.json().error).toBe('approval_not_found');
    expect(fixture.gateway.replies).toHaveLength(0);
  });

  it('maps terminal refusal and archived fresh admission to stable errors', async () => {
    const fixture = await httpSetup();
    fixture.gateway.replyMode = 'terminal';
    const operation = operationId();
    const terminal = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId, { operationId: operation })
    );
    expect(terminal.statusCode).toBe(409);
    expect(terminal.json().error).toBe('execution_terminal');
    const replay = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId, { operationId: operation })
    );
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error).toBe('execution_terminal');
    expect(fixture.gateway.replies).toHaveLength(1);

    fixture.gateway.states.set(fixture.executionId, 'succeeded');
    const summary = await waitFor(async () => {
      const response = await inject(fixture.workbench, 'GET', `/api/chats/${fixture.chatId}`);
      const current = response.json().data as {
        revision: number;
        currentInputId?: string;
      };
      return current.currentInputId === undefined ? current : undefined;
    });
    const archived = await inject(fixture.workbench, 'POST', `/api/chats/${fixture.chatId}/archive`, {
      expectedRevision: summary.revision
    });
    expect(archived.statusCode).toBe(200);
    const replayAfterArchive = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId, { operationId: operation })
    );
    expect(replayAfterArchive.statusCode).toBe(409);
    expect(replayAfterArchive.json().error).toBe('execution_terminal');
    const freshAfterArchive = await inject(
      fixture.workbench,
      'POST',
      `/api/chats/${fixture.chatId}/approvals/${REQUEST_ID}/reply`,
      approvalBody(fixture.executionId, fixture.inputId)
    );
    expect(freshAfterArchive.statusCode).toBe(409);
    expect(freshAfterArchive.json().error).toBe('chat_archived');
    expect(fixture.gateway.replies).toHaveLength(1);
  });

  it('proves one pinned native permission reply through the real Runtime path', async () => {
    const fixture = await nativeRuntimeSetup();
    try {
      const request = replyRequest(fixture.executionId, fixture.inputId);
      const first = await fixture.service.replyApproval(
        fixture.chat.chatId,
        'perm_native_1',
        request
      );
      expect(first.status).toBe('accepted');
      expect(fixture.server.replies).toHaveLength(1);
      expect(fixture.server.replies[0]).toMatchObject({
        requestId: 'perm_native_1',
        body: { decision: 'once' }
      });
      await waitFor(async () =>
        (await fixture.service.records(fixture.chat.chatId, 0, 100)).records.some(
          (record) =>
            record.kind === 'approval' &&
            record.data.requestId === 'perm_native_1' &&
            record.data.status === 'replied'
        )
          ? true
          : undefined
      );

      const replay = await fixture.service.replyApproval(
        fixture.chat.chatId,
        'perm_native_1',
        request
      );
      expect(replay.status).toBe('accepted');
      expect(fixture.server.replies).toHaveLength(1);

      // Chat-side stale pending evidence: Runtime has no matching live native
      // permission, so its own guard must refuse without a second native reply.
      const nextSequence = (
        fixture.handle.db
          .prepare(
            'SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM chat_records WHERE chat_id = ?'
          )
          .get(fixture.chat.chatId) as { next: number }
      ).next;
      fixture.handle.db
        .prepare(
          `INSERT INTO chat_records
           (chat_id, sequence, kind, data_json, execution_id, created_at)
           VALUES (?, ?, 'approval', ?, ?, ?)`
        )
        .run(
          fixture.chat.chatId,
          nextSequence,
          JSON.stringify({
            requestId: 'perm_chat_stale',
            action: 'file.write',
            resources: ['other.txt'],
            status: 'pending'
          }),
          fixture.executionId,
          new Date().toISOString()
        );
      await expect(
        fixture.service.replyApproval(
          fixture.chat.chatId,
          'perm_chat_stale',
          replyRequest(fixture.executionId, fixture.inputId)
        )
      ).rejects.toMatchObject({ reasonCode: 'approval_not_found' });
      expect(fixture.server.replies).toHaveLength(1);
      await expect(
        fixture.service.replyApproval(fixture.chat.chatId, 'perm_native_1', request)
      ).resolves.toMatchObject({ status: 'accepted', requestId: 'perm_native_1' });
      expect(fixture.server.replies).toHaveLength(1);
    } finally {
      await fixture.service.close().catch(() => undefined);
      try {
        fixture.handle.close();
      } catch {
        // already closed
      }
      await fixture.runtime.close();
      fixture.runtimeDb.close();
    }
  });
});
