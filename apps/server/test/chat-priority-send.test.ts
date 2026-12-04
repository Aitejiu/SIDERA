import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import { chatMigrations, createChatModule, type ChatDatabase, type ChatService } from '@workbench/chat';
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
import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fixture', modelId: 'fixture' } as const;
const TEMP: string[] = [];
const APPS: WorkbenchApp[] = [];
const DB_HANDLES: DatabaseHandle[] = [];
const SERVICES: ChatService[] = [];

type StartOutcome = 'accepted' | 'busy' | 'rejected' | 'unknown';

function temporaryDirectory(prefix = 'workbench-priority-'): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP.push(directory);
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
      name: 'Priority Reader',
      description: '',
      instructions: 'read content',
      revision: 1,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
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
        instructions: ['read content'],
        skills: [],
        mcp: []
      },
      configHash: 'priority-fixture',
      fieldSources: {},
      runnable: true,
      missing: []
    };
  }
} as unknown as CatalogService;

class PriorityGateway implements RuntimeExecutionGateway {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly interrupts: Array<{ executionId: string; operationId: string }> = [];
  readonly reconciles: string[] = [];
  readonly states = new Map<string, ExecutionState>();
  readonly nativeRefs = new Map<string, NativeSessionRef>();
  readonly eventLog = new Map<string, ExecutionEventPage['events']>();
  readonly lastSequences = new Map<string, number>();
  readonly operationReceipts = new Map<string, ExecutionStartReceipt>();
  readonly moveCalls: Array<{ reference: NativeSessionRef; directory: string; attemptId: string }> = [];
  readonly verifyCalls: RuntimeSessionMoveVerificationRequest[] = [];
  readonly verifyOverrides: RuntimeSessionMoveVerification[] = [];
  readonly sessions = new Map<string, string>();
  readonly startOutcomes: StartOutcome[] = [];
  interruptMode: 'accepted' | 'stopped' | 'failed' | 'unknown' = 'accepted';
  interruptReason: string | undefined;
  startGate: Promise<void> | undefined;
  interruptGate: Promise<void> | undefined;
  eventsGate: Promise<void> | undefined;
  moveGate: Promise<void> | undefined;
  matchGates: { entered: Promise<void>; release: () => void } | undefined;
  #startRelease: (() => void) | undefined;
  #interruptRelease: (() => void) | undefined;
  #eventsRelease: (() => void) | undefined;
  #moveRelease: (() => void) | undefined;
  #startEntered: (() => void) | undefined;
  #interruptEntered: (() => void) | undefined;
  #eventsEntered: (() => void) | undefined;
  #moveEntered: (() => void) | undefined;
  #next = 0;

  holdNextStart(): void {
    this.startGate = new Promise((resolve) => {
      this.#startRelease = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      this.#startEntered = resolve;
    });
    this.startEntered = entered;
  }

  startEntered: Promise<void> | undefined;

  releaseNextStart(): void {
    this.#startRelease?.();
    this.#startRelease = undefined;
    this.startGate = undefined;
  }

  holdNextInterrupt(): void {
    this.interruptGate = new Promise((resolve) => {
      this.#interruptRelease = resolve;
    });
    this.interruptEntered = new Promise<void>((resolve) => {
      this.#interruptEntered = resolve;
    });
  }

  interruptEntered: Promise<void> | undefined;

  releaseNextInterrupt(): void {
    this.#interruptRelease?.();
    this.#interruptRelease = undefined;
    this.interruptGate = undefined;
  }

  holdNextEvents(): void {
    this.eventsGate = new Promise((resolve) => {
      this.#eventsRelease = resolve;
    });
    this.eventsEntered = new Promise<void>((resolve) => {
      this.#eventsEntered = resolve;
    });
  }

  eventsEntered: Promise<void> | undefined;

  releaseEvents(): void {
    this.#eventsRelease?.();
    this.#eventsRelease = undefined;
    this.eventsGate = undefined;
  }

  holdNextMove(): void {
    this.moveGate = new Promise((resolve) => {
      this.#moveRelease = resolve;
    });
    this.moveEntered = new Promise<void>((resolve) => {
      this.#moveEntered = resolve;
    });
  }

  moveEntered: Promise<void> | undefined;

  releaseMove(): void {
    this.#moveRelease?.();
    this.#moveRelease = undefined;
    this.moveGate = undefined;
  }

  terminal(executionId: string, state: 'succeeded' | 'failed' | 'interrupted', sequence = 1): void {
    this.states.set(executionId, state);
    const event: ExecutionEventPage['events'][number] = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence,
      kind:
        state === 'interrupted'
          ? 'session.execution.interrupted'
          : state === 'failed'
            ? 'session.execution.failed'
            : 'session.execution.succeeded',
      occurredAt: '2026-11-22T00:00:00.000Z',
      data: {}
    };
    this.eventLog.set(executionId, [event]);
    this.lastSequences.set(executionId, sequence);
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    this.#startEntered?.();
    this.#startEntered = undefined;
    if (this.startGate !== undefined) {
      await this.startGate;
      this.startGate = undefined;
    }
    const outcome = this.startOutcomes.shift() ?? 'accepted';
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
    const nativeSessionRef =
      request.nativeSessionRef ?? { runtimeId: RUNTIME_ID, sessionId: `ses_priority_${this.#next}` };
    this.states.set(executionId, 'running');
    this.nativeRefs.set(executionId, nativeSessionRef);
    if (!this.sessions.has(nativeSessionRef.sessionId)) {
      this.sessions.set(nativeSessionRef.sessionId, request.workspaceDirectory);
    }
    const accepted: ExecutionStartReceipt = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef
    };
    this.operationReceipts.set(request.operationId, accepted);
    return accepted;
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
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
    const held = this.#heldObserve;
    if (held !== undefined && held.executionId === executionId && held.remaining > 0) {
      held.remaining -= 1;
      if (held.remaining === 0) held.enteredResolve();
      await new Promise<void>((resolve) => {
        held.releases.push(resolve);
      });
    }
    const state = this.states.get(executionId);
    if (state === undefined) throw new Error(`execution not found: ${executionId}`);
    if (
      this.holdSecondPostTerminalObserve &&
      (state === 'succeeded' || state === 'failed' || state === 'interrupted')
    ) {
      this.postTerminalObserveCount += 1;
      if (this.postTerminalObserveCount === 2) {
        this.#postTerminalObserveEntered?.();
        this.#postTerminalObserveEntered = undefined;
        await new Promise<void>((resolve) => {
          this.#postTerminalObserveRelease = resolve;
        });
      }
    }
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state,
      requestedModel: MODEL,
      nativeSessionRef:
        this.nativeRefs.get(executionId) ?? { runtimeId: RUNTIME_ID, sessionId: 'ses_priority_missing' },
      lastEventSequence: this.lastSequences.get(executionId) ?? 0,
      ...(state === 'failed' ? { reasonCode: 'fixture_failed' } : {})
    };
  }

  async events(
    executionId: Uuid,
    afterSequence: number,
    limit = 200
  ): Promise<ExecutionEventPage> {
    this.#eventsEntered?.();
    this.#eventsEntered = undefined;
    if (this.eventsGate !== undefined) {
      await this.eventsGate;
      this.eventsGate = undefined;
    }
    const all = this.eventLog.get(executionId) ?? [];
    const remaining = all.filter((event) => event.sequence > afterSequence);
    const page = remaining.slice(0, limit);
    return {
      events: page,
      nextSequence: page[page.length - 1]?.sequence ?? afterSequence,
      hasMore: remaining.length > page.length
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interrupts.push({ executionId, operationId });
    this.#interruptEntered?.();
    this.#interruptEntered = undefined;
    if (this.interruptGate !== undefined) {
      await this.interruptGate;
      this.interruptGate = undefined;
    }
    if (this.interruptMode === 'stopped') {
      this.states.set(executionId, 'interrupted');
    }
    return {
      operationId,
      status: this.interruptMode,
      ...(this.interruptMode === 'unknown'
        ? { reasonCode: this.interruptReason ?? 'fixture_unknown' }
        : this.interruptMode === 'failed'
          ? { reasonCode: this.interruptReason ?? 'fixture_failed' }
          : this.interruptReason === undefined
            ? {}
            : { reasonCode: this.interruptReason })
    };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    this.reconciles.push(executionId);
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
      reasonCode: 'fixture_recovery_unknown'
    };
  }

  async moveSession(reference: NativeSessionRef): Promise<NativeSessionRef> {
    return reference;
  }

  async moveSessionForAttempt(
    reference: NativeSessionRef,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    this.moveCalls.push({ reference, directory, attemptId });
    this.#moveEntered?.();
    this.#moveEntered = undefined;
    if (this.moveGate !== undefined) {
      await this.moveGate;
      this.moveGate = undefined;
    }
    const from = this.sessions.get(reference.sessionId) ?? '';
    if (this.moveBehavior === 'refused') {
      return { status: 'refused', reasonCode: 'fixture_move_refused' };
    }
    if (this.moveBehavior === 'unknown') {
      return { status: 'unresolved', reasonCode: 'fixture_move_unconfirmed' };
    }
    this.sessions.set(reference.sessionId, directory);
    return {
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory
    };
  }

  moveBehavior: 'confirmed' | 'refused' | 'unknown' = 'confirmed';
  holdSecondPostTerminalObserve = false;
  postTerminalObserveCount = 0;
  postTerminalObserveEntered: Promise<void> | undefined;
  #postTerminalObserveRelease: (() => void) | undefined;
  #postTerminalObserveEntered: (() => void) | undefined;
  #heldObserve:
    | {
        executionId: string;
        remaining: number;
        entered: Promise<void>;
        enteredResolve: () => void;
        releases: Array<() => void>;
      }
    | undefined;

  holdObserveCalls(executionId: string, count = 2): Promise<void> {
    let enteredResolve: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    this.#heldObserve = {
      executionId,
      remaining: count,
      entered,
      enteredResolve,
      releases: []
    };
    return entered;
  }

  releaseOneHeldObserve(): void {
    this.#heldObserve?.releases.shift()?.();
  }

  armSecondPostTerminalObserve(): void {
    this.holdSecondPostTerminalObserve = true;
    this.postTerminalObserveEntered = new Promise<void>((resolve) => {
      this.#postTerminalObserveEntered = resolve;
    });
  }

  releasePostTerminalObserve(): void {
    this.#postTerminalObserveRelease?.();
    this.#postTerminalObserveRelease = undefined;
  }

  async verifySessionMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    this.verifyCalls.push(request);
    const override = this.verifyOverrides.shift();
    if (override !== undefined) return override;
    const current = this.sessions.get(request.reference.sessionId);
    if (current === undefined) {
      return { status: 'rejected', reasonCode: 'fixture_session_not_found' };
    }
    if (current === request.targetDirectory) {
      return {
        status: 'confirmed',
        runtimeId: request.reference.runtimeId,
        sessionId: request.reference.sessionId,
        directory: current
      };
    }
    return { status: 'unresolved', reasonCode: 'fixture_move_unconfirmed' };
  }

  async summarizeUsage(): Promise<never> {
    throw new Error('summarizeUsage not implemented in test double');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('summarizeKindUsage not implemented in test double');
  }
}

async function app(
  gateway: PriorityGateway,
  options: { readonly directory?: string; readonly projectRoots?: readonly string[] } = {}
): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory(),
    catalogService: catalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 10,
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots })
  });
  APPS.push(workbench);
  return workbench;
}

function chatHandle(dataDir: string): DatabaseHandle {
  const handle = openDatabase({
    dataDir: path.join(dataDir, 'chat-db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  DB_HANDLES.push(handle);
  return handle;
}

function makeService(
  handle: DatabaseHandle,
  gateway: PriorityGateway,
  workspace: string,
  projectRoots?: readonly string[],
  options: {
    readonly database?: ChatDatabase;
    readonly catalogService?: CatalogService;
    readonly pollIntervalMs?: number;
  } = {}
): ChatService {
  const module = createChatModule({
    database: (options.database ?? handle.db) as unknown as ChatDatabase,
    catalog: options.catalogService ?? catalog,
    runtime: gateway,
    defaultWorkspaceDirectory: workspace,
    pollIntervalMs: options.pollIntervalMs ?? 10,
    ...(projectRoots === undefined ? {} : { projectRoots })
  });
  SERVICES.push(module.service);
  return module.service;
}

/**
 * Narrow fixture for the first-read miss / commit-by-other branch. The first
 * control lookup for the contested operation observes a real miss, then calls
 * the competing entry point before returning that stale observation. The
 * transaction is still owned by the store, so this exercises the real
 * operation_exists/raced branches rather than a synthetic store double.
 */
function gateFirstControlRead(
  db: ChatDatabase,
  operationId: string,
  onFirstMiss: () => void
): ChatDatabase {
  let armed = true;
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (sql !== 'SELECT * FROM chat_controls WHERE operation_id = ?') {
        return statement;
      }
      return {
        run: (...params: unknown[]) => statement.run(...params),
        all: (...params: unknown[]) => statement.all(...params),
        get: (...params: unknown[]) => {
          const row = statement.get(...params);
          if (armed && params[0] === operationId && row === undefined) {
            armed = false;
            onFirstMiss();
          }
          return row;
        }
      };
    },
    exec: (sql: string) => db.exec(sql),
    transaction: <T>(fn: () => T) => db.transaction(fn)
  };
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

async function createChat(
  workbench: WorkbenchApp,
  options: { readonly title?: string; readonly directory?: string } = {}
): Promise<{ chatId: string }> {
  const response = await inject(workbench, 'POST', '/api/chats', {
    roleId: ROLE_ID,
    title: options.title ?? 'Priority chat',
    ...(options.directory === undefined ? {} : { directory: options.directory })
  });
  expect(response.statusCode).toBe(201);
  return response.json().data;
}

async function submit(
  workbench: WorkbenchApp,
  chatId: string,
  text: string,
  extra: Record<string, unknown> = {}
): Promise<{ inputId: string; status: string }> {
  const id = inputId();
  const response = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
    inputId: id,
    kind: 'message',
    text,
    ...extra
  });
  expect(response.statusCode).toBe(202);
  return response.json().data;
}

async function submitDirectory(
  workbench: WorkbenchApp,
  chatId: string,
  text: string
): Promise<{ inputId: string; status: string }> {
  const id = inputId();
  const response = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
    inputId: id,
    kind: 'directory_command',
    text
  });
  expect(response.statusCode).toBe(202);
  return response.json().data;
}

async function uploadTextAttachment(
  workbench: WorkbenchApp,
  chatId: string,
  text: string
): Promise<{ attachmentId: string; filename: string }> {
  const clientUploadId = randomUUID();
  const response = await workbench.app.inject({
    method: 'POST',
    url: `/api/chats/${chatId}/attachments`,
    headers: {
      host: '127.0.0.1',
      'content-type': 'application/octet-stream',
      'x-client-upload-id': clientUploadId,
      'x-filename': 'priority-note.txt'
    },
    payload: Buffer.from(text, 'utf8')
  });
  expect(response.statusCode).toBe(201);
  return response.json().data;
}

async function control(
  workbench: WorkbenchApp,
  chatId: string,
  inputIdValue: string,
  opId: string,
  expectedCurrentInputId: string
) {
  return inject(
    workbench,
    'POST',
    `/api/chats/${chatId}/inputs/${inputIdValue}/interrupt-and-send`,
    { operationId: opId, expectedCurrentInputId }
  );
}

async function chatView(workbench: WorkbenchApp, chatId: string) {
  return (await inject(workbench, 'GET', `/api/chats/${chatId}`)).json().data as {
    chatId: string;
    queuePaused: boolean;
    currentInputId?: string;
    currentExecutionId?: string;
    directory?: string;
  };
}

async function inputView(workbench: WorkbenchApp, chatId: string, id: string) {
  return (await inject(workbench, 'GET', `/api/chats/${chatId}/inputs/${id}`)).json().data as {
    inputId: string;
    status: string;
    queueOrder: number;
    priority?: boolean;
  };
}

async function waitStarted(
  workbench: WorkbenchApp,
  chatId: string,
  gateway: PriorityGateway,
  count: number
): Promise<{ currentInputId: string; currentExecutionId: string }> {
  return waitFor(async () => {
    const chat = await chatView(workbench, chatId);
    return gateway.starts.length >= count &&
      chat.currentInputId !== undefined &&
      chat.currentExecutionId !== undefined
      ? {
          currentInputId: chat.currentInputId,
          currentExecutionId: chat.currentExecutionId
        }
      : undefined;
  });
}

function controlRowFromHandle(handle: DatabaseHandle, opId: string) {
  return handle.db
    .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
    .get(opId) as { status: string; receipt_json: string } | undefined;
}

function controlRow(workbench: WorkbenchApp, opId: string) {
  return workbench.database.db
    .prepare('SELECT status, receipt_json, target_input_id, target_execution_id FROM chat_controls WHERE operation_id = ?')
    .get(opId) as
    | {
        status: string;
        receipt_json: string;
        target_input_id?: string;
        target_execution_id?: string;
      }
    | undefined;
}

async function waitControlStatus(
  workbench: WorkbenchApp,
  opId: string,
  status: string
): Promise<void> {
  await waitFor(async () =>
    controlRow(workbench, opId)?.status === status ? true : undefined
  );
}

async function waitInputStatus(
  workbench: WorkbenchApp,
  chatId: string,
  targetInputId: string,
  status: string
): Promise<void> {
  await waitFor(async () =>
    (await inputView(workbench, chatId, targetInputId)).status === status ? true : undefined
  );
}

afterEach(async () => {
  for (const service of SERVICES.splice(0)) await service.close().catch(() => undefined);
  for (const app of APPS.splice(0)) await app.close().catch(() => undefined);
  for (const handle of DB_HANDLES.splice(0)) {
    try {
      handle.close();
    } catch {
      // already closed
    }
  }
  for (const directory of TEMP.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('W11-C1 interrupt and send', () => {
  it('interrupts the expected turn and promotes the pending message after the real tail', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A current');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B ordinary');
    const p = await submit(workbench, chat.chatId, 'P priority');
    const op = operationId();

    const result = await control(workbench, chat.chatId, p.inputId, op, first.currentInputId);
    expect(result.statusCode).toBe(202);
    const receipt = result.json().data;
    expect(receipt.stop).toMatchObject({ operationId: op, status: 'accepted' });
    expect(receipt.input.inputId).toBe(p.inputId);
    expect(receipt.priority).toBe('selected');
    expect(gateway.interrupts).toHaveLength(1);
    expect(gateway.interrupts[0]).toMatchObject({
      executionId: first.currentExecutionId,
      operationId: op
    });
    expect(gateway.starts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    const wrongPath = await control(
      workbench,
      chat.chatId,
      randomUUID(),
      op,
      first.currentInputId
    );
    expect(wrongPath.statusCode).toBe(409);
    expect(wrongPath.json().error).toBe('operation_conflict');
    const wrongStop = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: op
    });
    expect(wrongStop.statusCode).toBe(409);
    expect(wrongStop.json().error).toBe('operation_conflict');

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return gateway.starts.length === 2 && chatNow.currentInputId === p.inputId
        ? true
        : undefined;
    });

    expect(gateway.starts[1]?.input.text).toBe('P priority');
    expect((await inputView(workbench, chat.chatId, b.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(1);
    const stored = controlRow(workbench, op);
    expect(stored?.status).toBe('stopped');
    expect(JSON.parse(stored!.receipt_json)).toMatchObject({
      status: 'stopped',
      priority: 'consumed'
    });

    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('stopped');
    expect(replay.json().data.priority).toBe('consumed');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('rejects a late first request when another input owns the turn', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B');
    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === b.inputId ? true : undefined;
    });
    const p = await submit(workbench, chat.chatId, 'P');
    const op = operationId();

    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe('interrupt_target_changed');
    expect(controlRow(workbench, op)).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(0);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(false);
  });

  it('waits for a preceding directory command before promoting the message', async () => {
    const root = temporaryDirectory('workbench-priority-root-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A current');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const b = await submit(workbench, chat.chatId, 'B before priority');
    const p = await submit(workbench, chat.chatId, 'P behind directory');
    const op = operationId();
    gateway.holdNextMove();

    const result = await control(workbench, chat.chatId, p.inputId, op, first.currentInputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.priority).toBe('waiting_directory');
    expect(gateway.interrupts).toHaveLength(1);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await gateway.moveEntered!;
    expect(gateway.moveCalls).toHaveLength(1);
    expect(gateway.starts).toHaveLength(1);
    gateway.releaseMove();

    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P behind directory');
    expect(gateway.starts[1]?.workspaceDirectory).toBe(canonicalB);
    expect((await inputView(workbench, chat.chatId, cd.inputId)).status).toBe('succeeded');
    expect((await inputView(workbench, chat.chatId, b.inputId)).status).toBe('pending');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('accepts a directory command as the expected active input without interrupting it', async () => {
    const root = temporaryDirectory('workbench-priority-move-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A current');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after moving directory');
    gateway.holdNextMove();
    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await gateway.moveEntered!;
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === cd.inputId ? true : undefined;
    });
    expect(gateway.interrupts).toHaveLength(0);
    const op = operationId();

    const result = await control(workbench, chat.chatId, p.inputId, op, cd.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.priority).toBe('waiting_directory');
    expect(gateway.interrupts).toHaveLength(0);

    gateway.releaseMove();
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P after moving directory');
    expect(gateway.starts[1]?.workspaceDirectory).toBe(canonicalB);
    expect(gateway.interrupts).toHaveLength(0);
    expect(gateway.moveCalls).toHaveLength(1);
  });

  it('keeps priority paused while the preceding directory move is unresolved', async () => {
    const root = temporaryDirectory('workbench-priority-unknown-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A current');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P never guesses cwd');
    gateway.holdNextMove();
    gateway.moveBehavior = 'unknown';
    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await gateway.moveEntered!;
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === cd.inputId ? true : undefined;
    });
    const op = operationId();

    const result = await control(workbench, chat.chatId, p.inputId, op, cd.inputId);
    expect(result.statusCode).toBe(202);
    gateway.releaseMove();
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused ? true : undefined;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(0);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);
    expect((await chatView(workbench, chat.chatId)).directory).toBe(aDirectory);
    expect(controlRow(workbench, op)?.status).toBe('accepted');
  });

  it('binds a held start only after its own acceptance and never interrupts the next turn', async () => {
    const gateway = new PriorityGateway();
    gateway.holdNextStart();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A held start');
    await gateway.startEntered!;
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === a.inputId ? true : undefined;
    });
    const p = await submit(workbench, chat.chatId, 'P after held start');
    const op = operationId();

    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.stop.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(0);

    gateway.releaseNextStart();
    await waitFor(async () => (gateway.interrupts.length === 1 ? true : undefined));
    const executionId = (await chatView(workbench, chat.chatId)).currentExecutionId!;
    expect(gateway.interrupts[0]).toMatchObject({ executionId, operationId: op });
    gateway.terminal(executionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P after held start');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('releases a priority pause only for a held-start busy with zero Native acceptance', async () => {
    const gateway = new PriorityGateway();
    gateway.holdNextStart();
    gateway.startOutcomes.push('busy');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A busy held start');
    await gateway.startEntered!;
    const p = await submit(workbench, chat.chatId, 'P after busy');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    gateway.releaseNextStart();
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return gateway.starts.length === 2 && chatNow.currentInputId === p.inputId
        ? true
        : undefined;
    });
    expect(gateway.interrupts).toHaveLength(0);
    expect((await inputView(workbench, chat.chatId, a.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'consumed'
    });
  });

  it('cancels priority when the held target start is definitively rejected', async () => {
    const gateway = new PriorityGateway();
    gateway.holdNextStart();
    gateway.startOutcomes.push('rejected');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A rejected start');
    await gateway.startEntered!;
    const p = await submit(workbench, chat.chatId, 'P after rejected');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    gateway.releaseNextStart();
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.interrupts).toHaveLength(0);
    expect(gateway.starts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled'
    });
  });

  it('distinguishes a late natural completion from a real interruption', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A natural');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P after natural');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      status: 'stopped',
      reasonCode: 'execution_terminal',
      priority: 'cancelled'
    });

    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P after natural');
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json).priority).toBe('cancelled');
  });

  it('does not promote before the interrupted event tail is durable', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A tail');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P after tail');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    gateway.lastSequences.set(first.currentExecutionId, 2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gateway.starts).toHaveLength(1);
    expect(controlRow(workbench, op)?.status).toBe('accepted');
    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(1);

    gateway.eventLog.get(first.currentExecutionId)!.push({
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId: first.currentExecutionId,
      sequence: 2,
      kind: 'usage',
      occurredAt: '2026-11-22T00:00:00.001Z',
      data: {}
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P after tail');
    expect(controlRow(workbench, op)?.status).toBe('stopped');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('keeps an unknown interrupt paused without fabricating stopped or reissuing a new intent', async () => {
    const gateway = new PriorityGateway();
    gateway.interruptMode = 'unknown';
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A unknown stop');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P after unknown');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.stop.status).toBe('unknown');
    expect(gateway.interrupts).toHaveLength(1);
    expect(gateway.starts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);

    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('unknown');
    expect(replay.json().data.priority).toBe('selected');
    expect(gateway.interrupts).toHaveLength(1);
    expect(gateway.starts).toHaveLength(1);
  });

  it('lets explicit resume cancel priority without retargeting the issued stop', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A resume target');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P after resume');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    const resumed = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => {
      const receipt = JSON.parse(controlRow(workbench, op)!.receipt_json);
      return receipt.priority === 'cancelled' ? true : undefined;
    });
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P after resume');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(false);
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'manual_resume'
    });
  });

  it('does not let an older release undo a later independent stop', async () => {
    const root = temporaryDirectory('workbench-priority-later-stop-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A later stop');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P behind later stop');
    const oldOp = operationId();
    gateway.holdNextMove();
    const result = await control(workbench, chat.chatId, p.inputId, oldOp, a.inputId);
    expect(result.statusCode).toBe(202);
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await gateway.moveEntered!;
    expect(gateway.starts).toHaveLength(1);

    const laterOp = operationId();
    const later = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: laterOp
    });
    expect(later.statusCode).toBe(202);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, oldOp)!.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'later_stop'
    });

    gateway.releaseMove();
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, laterOp)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');

    const replay = await control(workbench, chat.chatId, p.inputId, oldOp, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.priority).toBe('cancelled');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    expect(gateway.starts).toHaveLength(1);
  });

  it('dispatches the captured W10 project and attachment snapshots without recapture', async () => {
    const root = temporaryDirectory('workbench-priority-refs-');
    const aDirectory = path.join(root, 'a');
    mkdirSync(aDirectory);
    const refFile = path.join(aDirectory, 'ref.txt');
    writeFileSync(refFile, 'reference-original\n', 'utf8');
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A refs');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const attachment = await uploadTextAttachment(
      workbench,
      chat.chatId,
      'attachment-original'
    );
    const p = await submit(workbench, chat.chatId, 'P with captured content', {
      projectRefs: [{ relativePath: 'ref.txt' }],
      attachmentIds: [attachment.attachmentId]
    });
    writeFileSync(refFile, 'reference-changed\n', 'utf8');
    rmSync(
      path.join(
        path.dirname(workbench.database.filePath),
        'chat-attachments',
        chat.chatId,
        attachment.attachmentId
      ),
      { force: true }
    );
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.input.projectRefs).toHaveLength(1);
    expect(result.json().data.input.attachments).toHaveLength(1);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const startedText = gateway.starts[1]?.input.text ?? '';
    expect(startedText).toContain('reference-original');
    expect(startedText).not.toContain('reference-changed');
    expect(startedText).toContain('attachment-original');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('rejects idle or independently paused chats without any mutation or Runtime call', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const pause = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: operationId()
    });
    expect(pause.statusCode).toBe(202);
    await waitFor(async () => ((await chatView(workbench, chat.chatId)).queuePaused ? true : undefined));
    const p = await submit(workbench, chat.chatId, 'P idle');
    const op = operationId();
    const result = await control(
      workbench,
      chat.chatId,
      p.inputId,
      op,
      '99999999-9999-4999-8999-999999999999'
    );
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe('chat_not_running');
    expect(controlRow(workbench, op)).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(0);
    expect(gateway.starts).toHaveLength(0);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
  });

  it('keeps list order and cursor history stable while selecting a later message', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A history');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B history');
    const p = await submit(workbench, chat.chatId, 'P history');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    const firstPage = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs?afterOrder=0&limit=2`)
    ).json().data as Array<{ inputId: string; queueOrder: number }>;
    const secondPage = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs?afterOrder=2&limit=2`)
    ).json().data as Array<{ inputId: string; queueOrder: number }>;
    expect([...firstPage, ...secondPage].map((input) => input.inputId)).toEqual([
      a.inputId,
      b.inputId,
      p.inputId
    ]);
    expect(p.inputId).not.toBe(firstPage[0]?.inputId);
    expect((await inputView(workbench, chat.chatId, p.inputId)).queueOrder).toBe(3);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    const records = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=100`)
    ).json().data as { records: Array<{ sequence: number; kind: string }>; nextSequence: number };
    expect(records.records.map((record) => record.sequence)).toEqual(
      records.records.map((_, index) => index + 1)
    );
    const afterLast = (
      await inject(
        workbench,
        'GET',
        `/api/chats/${chat.chatId}/records?after=${records.nextSequence}&limit=100`
      )
    ).json().data as { records: Array<{ sequence: number }> };
    expect(afterLast.records).toEqual([]);
    expect(records.records.some((record) => record.kind === 'queue.priority_ready')).toBe(true);
  });

  it('serializes two facades competing for the same priority operation', async () => {
    const dataDir = temporaryDirectory('workbench-priority-facades-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const a = makeService(handle, gateway, dataDir);
    const b = makeService(handle, gateway, dataDir);
    const chat = await a.create({ roleId: ROLE_ID, title: 'Facades' });
    const aInput = await a.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A facade'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await a.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P facade'
    });
    const expected = (await a.read(chat.chatId)).currentInputId!;
    expect(expected).toBe(aInput.inputId);
    const results = await Promise.allSettled([
      a.interruptAndSend(chat.chatId, p.inputId, {
        operationId: operationId(),
        expectedCurrentInputId: expected
      }),
      b.interruptAndSend(chat.chatId, p.inputId, {
        operationId: operationId(),
        expectedCurrentInputId: expected
      })
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    if (rejected?.status === 'rejected') {
      expect((rejected.reason as { reasonCode?: string }).reasonCode).toMatch(
        /stop_in_progress|priority_in_progress/
      );
    }
    expect(gateway.interrupts).toHaveLength(1);
    expect(
      (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('reopens the file-backed store after the interrupt ACK without a second intent', async () => {
    const dataDir = temporaryDirectory('workbench-priority-reopen-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const firstFacade = makeService(handle, gateway, dataDir);
    const chat = await firstFacade.create({ roleId: ROLE_ID, title: 'Reopen' });
    const a = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A reopen'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P reopen'
    });
    const expected = (await firstFacade.read(chat.chatId)).currentInputId!;
    const op = operationId();
    const receipt = await firstFacade.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: expected
    });
    expect(receipt.stop.status).toBe('accepted');
    expect(gateway.interrupts).toHaveLength(1);
    const executionId = (await firstFacade.read(chat.chatId)).currentExecutionId!;
    await firstFacade.close();
    handle.close();
    const reopenedHandle = chatHandle(dataDir);
    const reopened = makeService(reopenedHandle, gateway, dataDir);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gateway.interrupts).toHaveLength(1);
    gateway.terminal(executionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P reopen');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await reopened.read(chat.chatId)).queuePaused).toBe(false);
    expect((await reopened.readInput(chat.chatId, p.inputId)).inputId).toBe(p.inputId);
  });

  it('keeps a failed interrupt paused and never promotes the selected message', async () => {
    const gateway = new PriorityGateway();
    gateway.interruptMode = 'failed';
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A failed stop');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P after failed stop');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.stop.status).toBe('failed');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(1);
    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('failed');
    expect(replay.json().data.priority).toBe('cancelled');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('returns the original receipt when an exact replay arrives after the target changed', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A original');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B next');
    const p = await submit(workbench, chat.chatId, 'P pending');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === b.inputId ? true : undefined;
    });

    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('stopped');
    expect(replay.json().data.priority).toBe('cancelled');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).currentInputId).toBe(b.inputId);
  });

  it('cancels priority and keeps the old cwd when the directory move is refused', async () => {
    const root = temporaryDirectory('workbench-priority-refused-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A refused directory');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after refused directory');
    gateway.holdNextMove();
    gateway.moveBehavior = 'refused';
    gateway.terminal(first.currentExecutionId, 'succeeded', 1);
    await gateway.moveEntered!;
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === cd.inputId ? true : undefined;
    });
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, cd.inputId);
    expect(result.statusCode).toBe(202);

    gateway.releaseMove();
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(0);
    expect((await chatView(workbench, chat.chatId)).directory).toBe(aDirectory);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'directory_refused'
    });
  });

  it('cancels priority when the selected item is withdrawn and never releases the old pause', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A withdrawn target');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P withdrawn');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);
    const pView = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${p.inputId}`)
    ).json().data as { revision: number };
    const withdrawn = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${p.inputId}/withdraw`,
      { expectedRevision: pView.revision }
    );
    expect(withdrawn.statusCode).toBe(200);
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'input_withdrawn'
    });

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === undefined && chatNow.queuePaused ? true : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.priority).toBe('cancelled');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
  });

  it('does not let an earlier ordinary failure clear the priority-owned release', async () => {
    const root = temporaryDirectory('workbench-priority-ordinary-fail-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A priority owner');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const ordinary = await submit(workbench, chat.chatId, 'B fails first');
    await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after ordinary failure');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.currentInputId === ordinary.inputId ? true : undefined;
    });
    const ordinaryExecutionId = (await chatView(workbench, chat.chatId)).currentExecutionId!;
    gateway.terminal(ordinaryExecutionId, 'failed', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && chatNow.currentInputId === undefined ? true : undefined;
    });
    expect(gateway.starts).toHaveLength(2);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);
    expect((await inputView(workbench, chat.chatId, ordinary.inputId)).status).toBe('failed');
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('claims the selected message once when its own start is busy and then rejected', async () => {
    const gateway = new PriorityGateway();
    gateway.startOutcomes.push('accepted', 'busy', 'rejected');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A selected busy');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P selected busy');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused &&
        controlRow(workbench, op)?.status === 'stopped' &&
        (await inputView(workbench, chat.chatId, p.inputId)).status === 'rejected'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(3);
    expect(gateway.interrupts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled'
    });
  });

  it('does not override an independently paused queue even with an active execution', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A independently paused');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P paused');
    workbench.database.db
      .prepare('UPDATE chat_chats SET queue_paused = 1 WHERE chat_id = ?')
      .run(chat.chatId);
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, first.currentInputId);
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe('queue_paused');
    expect(controlRow(workbench, op)).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(0);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
  });

  it('keeps a later directory-command withdrawal pause after the original stop settles', async () => {
    const root = temporaryDirectory('workbench-priority-withdraw-pause-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A withdraw pause');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after withdrawn directory');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    const cdView = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${cd.inputId}`)
    ).json().data as { revision: number };
    const withdrawn = await inject(
      workbench,
      'POST',
      `/api/chats/${chat.chatId}/inputs/${cd.inputId}/withdraw`,
      { expectedRevision: cdView.revision }
    );
    expect(withdrawn.statusCode).toBe(200);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
  });

  it('keeps a later directory-command edit pause after the original stop settles', async () => {
    const root = temporaryDirectory('workbench-priority-edit-pause-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    const cDirectory = path.join(root, 'c');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    mkdirSync(cDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A edit pause');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after edited directory');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    const cdView = (
      await inject(workbench, 'GET', `/api/chats/${chat.chatId}/inputs/${cd.inputId}`)
    ).json().data as { revision: number };
    const edited = await inject(
      workbench,
      'PATCH',
      `/api/chats/${chat.chatId}/inputs/${cd.inputId}`,
      { expectedRevision: cdView.revision, text: `/cd ${cDirectory}` }
    );
    expect(edited.statusCode).toBe(200);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && controlRow(workbench, op)?.status === 'stopped'
        ? true
        : undefined;
    });
    expect(gateway.starts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
  });

  it('projects an active marker from the current directory barrier, not historical waiting', async () => {
    const root = temporaryDirectory('workbench-priority-projection-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    gateway.moveBehavior = 'refused';
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A projection');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P projection');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused && chatNow.currentInputId === undefined
        ? true
        : undefined;
    });
    expect(gateway.interrupts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);
    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.priority).toBe('selected');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
  });

  it('retains the selected message priority across its own zero-acceptance busy', async () => {
    const gateway = new PriorityGateway();
    gateway.startOutcomes.push('accepted', 'busy', 'accepted');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A busy witness');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B ordinary witness');
    const p = await submit(workbench, chat.chatId, 'P busy witness');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P busy witness');
    expect(gateway.starts[2]?.input.text).toBe('P busy witness');
    expect((await inputView(workbench, chat.chatId, b.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'consumed'
    });
  });

  it('ignores a stale terminal observation from another facade after the successor starts', async () => {
    const dataDir = temporaryDirectory('workbench-priority-stale-observer-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const firstFacade = makeService(handle, gateway, dataDir);
    const chat = await firstFacade.create({ roleId: ROLE_ID, title: 'Stale observer' });
    const a = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A stale observer'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const b = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'B stale witness'
    });
    const p = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P stale successor'
    });
    const expected = (await firstFacade.read(chat.chatId)).currentInputId!;
    const executionId = (await firstFacade.read(chat.chatId)).currentExecutionId!;
    expect(expected).toBe(a.inputId);
    const op = operationId();
    expect(
      (
        await firstFacade.interruptAndSend(chat.chatId, p.inputId, {
          operationId: op,
          expectedCurrentInputId: expected
        })
      ).stop.status
    ).toBe('accepted');
    const secondFacade = makeService(handle, gateway, dataDir);

    const entered = gateway.holdObserveCalls(executionId, 2);
    await entered;
    gateway.terminal(executionId, 'interrupted', 1);
    gateway.releaseOneHeldObserve();
    await waitFor(async () => {
      const current = await firstFacade.read(chat.chatId);
      return current.currentInputId === p.inputId && gateway.starts.length === 2
        ? true
        : undefined;
    });
    const successorExecutionId = (await firstFacade.read(chat.chatId)).currentExecutionId!;
    const pStopOp = operationId();
    gateway.holdNextInterrupt();
    const pStop = firstFacade.stop(chat.chatId, { operationId: pStopOp });
    await gateway.interruptEntered!;
    gateway.releaseOneHeldObserve();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const successorCalls = gateway.interrupts.filter(
      (call) => call.operationId === pStopOp
    );
    expect(successorCalls.length).toBeGreaterThanOrEqual(1);
    expect(successorCalls.every((call) => call.executionId === successorExecutionId)).toBe(true);
    gateway.releaseNextInterrupt();
    await pStop;
    const after = await firstFacade.read(chat.chatId);
    expect(after.currentInputId).toBe(p.inputId);
    expect(gateway.starts).toHaveLength(2);
    expect((await firstFacade.readInput(chat.chatId, b.inputId)).status).toBe('pending');
  });

  it('returns the captured receipt when close wins a held interrupt and the DB closes', async () => {
    const dataDir = temporaryDirectory('workbench-priority-close-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const service = makeService(handle, gateway, dataDir);
    const chat = await service.create({ roleId: ROLE_ID, title: 'Close held interrupt' });
    const a = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A close'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P close'
    });
    const expected = (await service.read(chat.chatId)).currentInputId!;
    expect(expected).toBe(a.inputId);
    gateway.holdNextInterrupt();
    const pending = service.interruptAndSend(chat.chatId, p.inputId, {
      operationId: operationId(),
      expectedCurrentInputId: expected
    });
    await gateway.interruptEntered!;
    await service.close();
    handle.close();
    const receipt = await pending;
    expect(receipt.stop.status).toBe('accepted');
    expect(receipt.input.inputId).toBe(p.inputId);
    gateway.releaseNextInterrupt();
  });

  it('checks operation identity on both entry points when one UUID races', async () => {
    const dataDir = temporaryDirectory('workbench-priority-uuid-race-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const firstFacade = makeService(handle, gateway, dataDir);
    const secondFacade = makeService(handle, gateway, dataDir);
    const chat = await firstFacade.create({ roleId: ROLE_ID, title: 'UUID race' });
    const a = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A uuid race'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P uuid race'
    });
    const expected = (await firstFacade.read(chat.chatId)).currentInputId!;
    const op = operationId();
    const results = await Promise.allSettled([
      firstFacade.interruptAndSend(chat.chatId, p.inputId, {
        operationId: op,
        expectedCurrentInputId: expected
      }),
      secondFacade.stop(chat.chatId, { operationId: op })
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE operation_id = ?')
          .get(op) as { count: number }
      ).count
    ).toBe(1);
    if (results[0].status === 'fulfilled') {
      const mismatch = await firstFacade.interruptAndSend(chat.chatId, p.inputId, {
        operationId: op,
        expectedCurrentInputId: randomUUID()
      }).catch((error: unknown) => error);
      expect((mismatch as { reasonCode?: string }).reasonCode).toBe('operation_conflict');
    }
  });

  it('reopens a real SQLite file while the interrupted tail is not drained', async () => {
    const dataDir = temporaryDirectory('workbench-priority-tail-reopen-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const firstFacade = makeService(handle, gateway, dataDir);
    const chat = await firstFacade.create({ roleId: ROLE_ID, title: 'Tail reopen' });
    const a = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A tail reopen'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P tail reopen'
    });
    const expected = (await firstFacade.read(chat.chatId)).currentInputId!;
    const executionId = (await firstFacade.read(chat.chatId)).currentExecutionId!;
    const op = operationId();
    expect(
      (
        await firstFacade.interruptAndSend(chat.chatId, p.inputId, {
          operationId: op,
          expectedCurrentInputId: expected
        })
      ).stop.status
    ).toBe('accepted');
    await firstFacade.close();
    handle.close();
    const reopenedHandle = chatHandle(dataDir);
    const reopened = makeService(reopenedHandle, gateway, dataDir);
    gateway.terminal(executionId, 'interrupted', 1);
    gateway.lastSequences.set(executionId, 2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(1);
    gateway.eventLog.get(executionId)!.push({
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: 2,
      kind: 'usage',
      occurredAt: '2026-11-22T00:00:00.002Z',
      data: {}
    });
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P tail reopen');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await reopened.read(chat.chatId)).queuePaused).toBe(false);
  });

  it('keeps the W11-A readback pause after a confirmed directory recovery', async () => {
    const root = temporaryDirectory('workbench-priority-readback-pause-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const gateway = new PriorityGateway();
    gateway.moveBehavior = 'unknown';
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A readback pause');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P after readback pause');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.queuePaused ? true : undefined;
    });
    await waitFor(async () =>
      (await inputView(workbench, chat.chatId, cd.inputId)).status === 'unknown'
        ? true
        : undefined
    );

    const reference = gateway.nativeRefs.get(first.currentExecutionId)!;
    gateway.verifyOverrides.push({
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory: realpathSync(bDirectory)
    });
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/reconcile`, {});
    await waitFor(async () => {
      const chatNow = await chatView(workbench, chat.chatId);
      return chatNow.directory === realpathSync(bDirectory) ? true : undefined;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = await chatView(workbench, chat.chatId);
    expect(after.queuePaused).toBe(true);
    expect(gateway.starts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('rejects a promoted directory command with no control or Runtime side effect', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A invalid promote');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const cd = await submitDirectory(workbench, chat.chatId, '/cd /tmp');
    const op = operationId();
    const result = await control(workbench, chat.chatId, cd.inputId, op, first.currentInputId);
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toBe('directory_command_not_prioritizable');
    expect(controlRow(workbench, op)).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(0);
    expect((await inputView(workbench, chat.chatId, cd.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(false);
  });

  it('applies 0007 over an old 0006 database without rewriting an old stop receipt', () => {
    const dataDir = temporaryDirectory('workbench-priority-old-db-');
    const oldHandle = openDatabase({
      dataDir: path.join(dataDir, 'old-chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations.slice(0, 6) }]
    });
    const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const receipt = JSON.stringify({
      operationId,
      chatId,
      status: 'accepted',
      reasonCode: 'stop_requested'
    });
    oldHandle.db
      .prepare(
        `INSERT INTO chat_chats
         (chat_id, role_id, title, status, queue_paused, settings_json, revision,
          created_at, updated_at)
         VALUES (?, ?, 'Old chat', 'active', 0, '{}', 1, ?, ?)`
      )
      .run(chatId, ROLE_ID, '2026-11-22T00:00:00.000Z', '2026-11-22T00:00:00.000Z');
    oldHandle.db
      .prepare(
        `INSERT INTO chat_controls
         (operation_id, chat_id, kind, request_hash, status, receipt_json, created_at, updated_at)
         VALUES (?, ?, 'stop', 'stop', 'accepted', ?, ?, ?)`
      )
      .run(
        operationId,
        chatId,
        receipt,
        '2026-11-22T00:00:00.000Z',
        '2026-11-22T00:00:00.000Z'
      );
    oldHandle.close();

    const upgraded = openDatabase({
      dataDir: path.join(dataDir, 'old-chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    DB_HANDLES.push(upgraded);
    const stored = upgraded.db
      .prepare('SELECT receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(operationId) as { receipt_json: string };
    expect(stored.receipt_json).toBe(receipt);
    const columns = upgraded.db
      .prepare('PRAGMA table_info(chat_inputs)')
      .all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === 'priority_operation_id')).toBe(true);
  });

  it('pauses an ambiguous selected-message start without restarting it from the marker', async () => {
    const gateway = new PriorityGateway();
    gateway.startOutcomes.push('accepted', 'unknown');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A selected unknown');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B after selected unknown');
    const p = await submit(workbench, chat.chatId, 'P selected unknown');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(202);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () =>
      (await inputView(workbench, chat.chatId, p.inputId)).status === 'unknown'
        ? true
        : undefined
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gateway.starts).toHaveLength(2);
    expect((await inputView(workbench, chat.chatId, b.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('settles a partial stopped/input-terminal window after reopening the SQLite file', async () => {
    const dataDir = temporaryDirectory('workbench-priority-partial-settle-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const firstFacade = makeService(handle, gateway, dataDir);
    const chat = await firstFacade.create({ roleId: ROLE_ID, title: 'Partial settle' });
    const a = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A partial settle'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await firstFacade.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P partial settle'
    });
    const expected = (await firstFacade.read(chat.chatId)).currentInputId!;
    const executionId = (await firstFacade.read(chat.chatId)).currentExecutionId!;
    const op = operationId();
    expect(
      (
        await firstFacade.interruptAndSend(chat.chatId, p.inputId, {
          operationId: op,
          expectedCurrentInputId: expected
        })
      ).stop.status
    ).toBe('accepted');
    await firstFacade.close();
    handle.close();

    const raw = openDatabase({
      dataDir: path.join(dataDir, 'chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    raw.db
      .prepare("UPDATE chat_inputs SET status = 'interrupted' WHERE input_id = ?")
      .run(a.inputId);
    raw.db
      .prepare("UPDATE chat_controls SET status = 'stopped' WHERE operation_id = ?")
      .run(op);
    raw.close();

    gateway.terminal(executionId, 'interrupted', 1);
    const reopenedHandle = chatHandle(dataDir);
    const reopened = makeService(reopenedHandle, gateway, dataDir);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P partial settle');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await reopened.read(chat.chatId)).queuePaused).toBe(false);
    expect(JSON.parse(controlRowFromHandle(reopenedHandle, op)!.receipt_json)).toMatchObject({
      priority: 'consumed'
    });
  });

  it('does not let a late unknown interrupt overwrite an already settled terminal', async () => {
    const gateway = new PriorityGateway();
    gateway.interruptMode = 'unknown';
    gateway.holdNextInterrupt();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A late ACK');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P late ACK');
    const op = operationId();
    const pending = control(workbench, chat.chatId, p.inputId, op, a.inputId);
    await gateway.interruptEntered!;
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(controlRow(workbench, op)?.status).toBe('stopped');
    gateway.releaseNextInterrupt();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(controlRow(workbench, op)?.status).toBe('stopped');
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.interrupts).toHaveLength(1);
    const replay = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.stop.status).toBe('stopped');
    expect(replay.json().data.priority).toBe('consumed');
  });

  it('preserves a runtime accepted ACK reason while waiting for terminal', async () => {
    const gateway = new PriorityGateway();
    gateway.interruptReason = 'interrupt_pending_dispatch';
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A ACK reason');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P ACK reason');
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.stop).toMatchObject({
      status: 'accepted',
      reasonCode: 'interrupt_pending_dispatch'
    });
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      status: 'accepted',
      reasonCode: 'interrupt_pending_dispatch'
    });
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
  });

  it('cancels the matching marker inside the database rejection transaction', async () => {
    const root = temporaryDirectory('workbench-priority-reject-txn-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const dataDir = temporaryDirectory('workbench-priority-reject-db-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    gateway.holdNextMove();
    const service = makeService(handle, gateway, dataDir, [root]);
    const chat = await service.create({
      roleId: ROLE_ID,
      title: 'Reject transaction',
      directory: aDirectory
    });
    const a = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A reject'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const cd = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'directory_command',
      text: `/cd ${bDirectory}`
    });
    const p = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P reject'
    });
    gateway.terminal((await service.read(chat.chatId)).currentExecutionId!, 'succeeded', 1);
    await gateway.moveEntered!;
    await waitFor(async () => {
      const current = await service.read(chat.chatId);
      return current.currentInputId === cd.inputId ? true : undefined;
    });
    const expected = (await service.read(chat.chatId)).currentInputId!;
    const op = operationId();
    expect(
      (
        await service.interruptAndSend(chat.chatId, p.inputId, {
          operationId: op,
          expectedCurrentInputId: expected
        })
      ).stop.status
    ).toBe('accepted');
    service.subscribeRecords(chat.chatId, (record) => {
      if (record.kind === 'input.rejected') {
        void service.close();
        handle.close();
      }
    });
    gateway.moveBehavior = 'refused';
    gateway.releaseMove();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const reopened = openDatabase({
      dataDir: path.join(dataDir, 'chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    DB_HANDLES.push(reopened);
    const pRow = reopened.db
      .prepare('SELECT priority_operation_id FROM chat_inputs WHERE input_id = ?')
      .get(p.inputId) as { priority_operation_id: string | null };
    const control = reopened.db
      .prepare('SELECT status, receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(op) as { status: string; receipt_json: string };
    expect(pRow.priority_operation_id).toBeNull();
    expect(control.status).toBe('stopped');
    expect(JSON.parse(control.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'directory_refused'
    });
  });

  it('settles the matching control in the pre-runtime rejection transaction', async () => {
    const dataDir = temporaryDirectory('workbench-priority-predispatch-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    let releaseResolve: () => void = () => undefined;
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const rejectingCatalog = {
      async getRole(reference: { roleId: string }) {
        return catalog.getRole(reference);
      },
      async resolveExecution() {
        await resolveGate;
        throw new Error('catalog_refused');
      }
    } as unknown as CatalogService;
    const service = makeService(handle, gateway, dataDir, undefined, {
      catalogService: rejectingCatalog
    });
    const chat = await service.create({ roleId: ROLE_ID, title: 'Pre-runtime refusal' });
    const a = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A pre-runtime refusal'
    });
    await waitFor(async () =>
      (await service.read(chat.chatId)).currentInputId === a.inputId ? true : undefined
    );
    expect(gateway.starts).toHaveLength(0);
    const p = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P pre-runtime refusal'
    });
    const op = operationId();
    const receipt = await service.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: a.inputId
    });
    expect(receipt.stop.status).toBe('accepted');
    expect(receipt.priority).toBe('selected');
    let closed = false;
    service.subscribeRecords(chat.chatId, (record) => {
      if (record.kind === 'input.rejected' && record.data.inputId === a.inputId) {
        closed = true;
        void service.close();
        handle.close();
      }
    });
    releaseResolve();
    await waitFor(async () => (closed ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.starts).toHaveLength(0);
    expect(gateway.interrupts).toHaveLength(0);

    const reopenedHandle = chatHandle(dataDir);
    const control = reopenedHandle.db
      .prepare(
        `SELECT status, receipt_json, target_input_id, target_execution_id
         FROM chat_controls WHERE operation_id = ?`
      )
      .get(op) as {
      status: string;
      receipt_json: string;
      target_input_id: string;
      target_execution_id: string | null;
    };
    expect(control.status).toBe('stopped');
    expect(control.target_input_id).toBe(a.inputId);
    expect(control.target_execution_id).toBeNull();
    expect(JSON.parse(control.receipt_json)).toMatchObject({
      status: 'stopped',
      reasonCode: 'target_not_started',
      priority: 'cancelled',
      priorityReason: 'start_rejected'
    });
    const marker = reopenedHandle.db
      .prepare(
        `SELECT priority_operation_id, status, operation_id
         FROM chat_inputs WHERE input_id = ?`
      )
      .get(p.inputId) as {
      priority_operation_id: string | null;
      status: string;
      operation_id: string | null;
    };
    expect(marker).toMatchObject({
      priority_operation_id: null,
      status: 'pending',
      operation_id: null
    });
    const rejected = reopenedHandle.db
      .prepare('SELECT status, operation_id FROM chat_inputs WHERE input_id = ?')
      .get(a.inputId) as { status: string; operation_id: string | null };
    expect(rejected).toMatchObject({ status: 'rejected', operation_id: null });
    const chatRow = reopenedHandle.db
      .prepare(
        `SELECT queue_paused, stop_operation_id, current_input_id, current_execution_id
         FROM chat_chats WHERE chat_id = ?`
      )
      .get(chat.chatId) as {
      queue_paused: number;
      stop_operation_id: string | null;
      current_input_id: string | null;
      current_execution_id: string | null;
    };
    expect(chatRow).toMatchObject({
      queue_paused: 1,
      stop_operation_id: null,
      current_input_id: null,
      current_execution_id: null
    });

    const reopened = makeService(reopenedHandle, gateway, dataDir);
    const replay = await reopened.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: a.inputId
    });
    expect(replay.stop.status).toBe('stopped');
    expect(replay.priority).toBe('cancelled');
    await reopened.reconcile(chat.chatId);
    expect(gateway.starts).toHaveLength(0);
    expect(gateway.interrupts).toHaveLength(0);
    expect(
      (
        reopenedHandle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('leaves priority state untouched when the W10 submit itself failed', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A W10 failure');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const snapshot = () => ({
      controls: (
        workbench.database.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count,
      markers: (
        workbench.database.db
          .prepare(
            'SELECT COUNT(*) AS count FROM chat_inputs WHERE chat_id = ? AND priority_operation_id IS NOT NULL'
          )
          .get(chat.chatId) as { count: number }
      ).count,
      inputs: (
        workbench.database.db
          .prepare('SELECT COUNT(*) AS count FROM chat_inputs WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count,
      chat: workbench.database.db
        .prepare(
          `SELECT queue_paused, stop_operation_id, current_input_id, current_execution_id, directory
           FROM chat_chats WHERE chat_id = ?`
        )
        .get(chat.chatId),
      starts: gateway.starts.length,
      interrupts: gateway.interrupts.length
    });
    const before = snapshot();
    const failedInputId = inputId();
    const failed = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/inputs`, {
      inputId: failedInputId,
      kind: 'message',
      text: 'W10 failed submit',
      attachmentIds: [randomUUID()]
    });
    expect(failed.statusCode).toBe(400);
    expect(failed.json().error).toBe('attachment_unavailable');
    expect(
      workbench.database.db
        .prepare('SELECT 1 AS present FROM chat_inputs WHERE input_id = ?')
        .get(failedInputId)
    ).toBeUndefined();
    const op = operationId();
    const routed = await control(
      workbench,
      chat.chatId,
      failedInputId,
      op,
      first.currentInputId
    );
    expect(routed.statusCode).toBe(404);
    expect(routed.json().error).toBe('input_not_found');
    expect(controlRow(workbench, op)).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it('waits for the matching terminal tail before starting the selected message', async () => {
    const gateway = new PriorityGateway();
    gateway.interruptMode = 'stopped';
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A stopped tail');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P stopped tail');

    gateway.holdNextEvents();
    await gateway.eventsEntered!;
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    const op = operationId();
    const result = await control(workbench, chat.chatId, p.inputId, op, a.inputId);
    expect(result.statusCode).toBe(202);
    expect(result.json().data.stop.status).toBe('accepted');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.interrupts).toHaveLength(1);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);

    gateway.releaseEvents();
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P stopped tail');
    expect(gateway.interrupts).toHaveLength(1);
    expect(controlRow(workbench, op)?.status).toBe('stopped');
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(false);
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
  });

  it('recovers an unknown selected start through the same admission', async () => {
    const gateway = new PriorityGateway();
    gateway.startOutcomes.push('accepted', 'unknown');
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A unknown selected');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P unknown selected');
    const op = operationId();
    expect((await control(workbench, chat.chatId, p.inputId, op, a.inputId)).statusCode).toBe(
      202
    );
    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () =>
      (await inputView(workbench, chat.chatId, p.inputId)).status === 'unknown'
        ? true
        : undefined
    );
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.interrupts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).queuePaused).toBe(true);
    const row = workbench.database.db
      .prepare('SELECT operation_id, execution_id FROM chat_inputs WHERE input_id = ?')
      .get(p.inputId) as { operation_id: string; execution_id: string | null };
    expect(row.operation_id).toBeDefined();
    expect(row.execution_id).toBeNull();
    const recoveredExecutionId = randomUUID();
    const nativeSessionRef = gateway.nativeRefs.get(first.currentExecutionId)!;
    gateway.states.set(recoveredExecutionId, 'running');
    gateway.nativeRefs.set(recoveredExecutionId, nativeSessionRef);
    gateway.operationReceipts.set(row.operation_id, {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: row.operation_id,
      status: 'accepted',
      executionId: recoveredExecutionId,
      nativeSessionRef
    });
    await workbench.modules.chat.service.reconcile(chat.chatId);
    await waitFor(async () => {
      const current = await chatView(workbench, chat.chatId);
      return current.currentExecutionId === recoveredExecutionId ? true : undefined;
    });
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('accepted');
    const recoveredRow = workbench.database.db
      .prepare('SELECT operation_id, execution_id, priority_operation_id FROM chat_inputs WHERE input_id = ?')
      .get(p.inputId) as {
      operation_id: string;
      execution_id: string;
      priority_operation_id: string | null;
    };
    expect(recoveredRow.operation_id).toBe(row.operation_id);
    expect(recoveredRow.execution_id).toBe(recoveredExecutionId);
    expect(recoveredRow.priority_operation_id).toBeNull();
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.interrupts).toHaveLength(1);
    expect(
      (
        workbench.database.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);

    gateway.terminal(recoveredExecutionId, 'succeeded', 1);
    await workbench.modules.chat.service.reconcile(chat.chatId);
    await waitFor(async () =>
      (await inputView(workbench, chat.chatId, p.inputId)).status === 'succeeded'
        ? true
        : undefined
    );
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.interrupts).toHaveLength(1);
  });

  it('runs an earlier ordinary witness, the directory attempt and the promoted message in order', async () => {
    const root = temporaryDirectory('workbench-priority-directory-chain-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A directory chain');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B directory chain witness');
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P directory chain priority');
    const op = operationId();
    const accepted = await control(
      workbench,
      chat.chatId,
      p.inputId,
      op,
      first.currentInputId
    );
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data.priority).toBe('waiting_directory');
    expect(gateway.interrupts).toHaveLength(1);
    expect((await chatView(workbench, chat.chatId)).directory).toBe(aDirectory);

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('B directory chain witness');
    expect(gateway.starts[1]?.workspaceDirectory).toBe(aDirectory);
    expect((await inputView(workbench, chat.chatId, p.inputId)).status).toBe('pending');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBe(true);

    const bExecutionId = (await chatView(workbench, chat.chatId)).currentExecutionId!;
    gateway.terminal(bExecutionId, 'succeeded', 1);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[2]?.input.text).toBe('P directory chain priority');
    expect(gateway.starts[2]?.workspaceDirectory).toBe(canonicalB);
    expect((await chatView(workbench, chat.chatId)).currentInputId).toBe(p.inputId);
    expect((await inputView(workbench, chat.chatId, cd.inputId)).status).toBe('succeeded');
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();
    expect(gateway.interrupts).toHaveLength(1);
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'consumed'
    });
    expect(a.inputId).toBe(first.currentInputId);
    expect(b.inputId).not.toBe(p.inputId);
  });

  it('restores ordinary FIFO after an explicit resume cancels the priority', async () => {
    const root = temporaryDirectory('workbench-priority-directory-resume-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const gateway = new PriorityGateway();
    const workbench = await app(gateway, { projectRoots: [root] });
    const chat = await createChat(workbench, { directory: aDirectory });
    const a = await submit(workbench, chat.chatId, 'A resumed directory chain');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const b = await submit(workbench, chat.chatId, 'B resumed witness');
    const cd = await submitDirectory(workbench, chat.chatId, `/cd ${bDirectory}`);
    const p = await submit(workbench, chat.chatId, 'P resumed ordinary');
    const op = operationId();
    expect(
      (await control(workbench, chat.chatId, p.inputId, op, first.currentInputId)).statusCode
    ).toBe(202);
    const resumed = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    expect(resumed.statusCode).toBe(200);
    await waitFor(async () => {
      const receipt = JSON.parse(controlRow(workbench, op)!.receipt_json);
      return receipt.priority === 'cancelled' ? true : undefined;
    });
    expect((await inputView(workbench, chat.chatId, p.inputId)).priority).toBeUndefined();

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('B resumed witness');
    expect(gateway.starts[1]?.workspaceDirectory).toBe(aDirectory);
    const bExecutionId = (await chatView(workbench, chat.chatId)).currentExecutionId!;
    gateway.terminal(bExecutionId, 'succeeded', 1);
    await waitFor(async () => (gateway.starts.length === 3 ? true : undefined));
    expect(gateway.starts[2]?.input.text).toBe('P resumed ordinary');
    expect(gateway.starts[2]?.workspaceDirectory).toBe(canonicalB);
    expect((await inputView(workbench, chat.chatId, cd.inputId)).status).toBe('succeeded');
    expect((await chatView(workbench, chat.chatId)).currentInputId).toBe(p.inputId);
    expect(JSON.parse(controlRow(workbench, op)!.receipt_json)).toMatchObject({
      priority: 'cancelled',
      priorityReason: 'manual_resume'
    });
    expect(gateway.interrupts).toHaveLength(1);
    expect(a.inputId).toBe(first.currentInputId);
    expect(b.inputId).not.toBe(p.inputId);
  });

  it('reopens after the control commit but before any gateway call', async () => {
    const dataDir = temporaryDirectory('workbench-priority-commit-before-gateway-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const service = makeService(handle, gateway, dataDir);
    const chat = await service.create({
      roleId: ROLE_ID,
      title: 'Commit before gateway'
    });
    const a = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A commit before gateway'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = (await service.read(chat.chatId)).currentExecutionId!;
    const p = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P commit before gateway'
    });
    const op = operationId();
    let closed = false;
    service.subscribeRecords(chat.chatId, (record) => {
      if (record.kind === 'input.priority' && record.data.operationId === op) {
        closed = true;
        void service.close();
        handle.close();
      }
    });
    const receipt = await service.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: a.inputId
    });
    expect(receipt.stop.status).toBe('accepted');
    expect(closed).toBe(true);
    expect(gateway.interrupts).toHaveLength(0);

    const reopenedHandle = chatHandle(dataDir);
    const reopened = makeService(reopenedHandle, gateway, dataDir);
    await waitFor(() => (gateway.interrupts.length === 1 ? true : undefined));
    expect(gateway.interrupts[0]).toMatchObject({ executionId, operationId: op });
    expect(controlRowFromHandle(reopenedHandle, op)?.status).toBe('accepted');
    expect(
      JSON.parse(controlRowFromHandle(reopenedHandle, op)!.receipt_json)
    ).toMatchObject({ priority: 'selected' });

    gateway.terminal(executionId, 'interrupted', 1);
    await reopened.reconcile(chat.chatId);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P commit before gateway');
    expect(controlRowFromHandle(reopenedHandle, op)?.status).toBe('stopped');
    expect(gateway.interrupts).toHaveLength(1);
    expect(
      (
        reopenedHandle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('replays the same operation id when the gateway saw it but the ack did not commit', async () => {
    const dataDir = temporaryDirectory('workbench-priority-ack-not-committed-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const service = makeService(handle, gateway, dataDir);
    const chat = await service.create({
      roleId: ROLE_ID,
      title: 'Ack not committed'
    });
    const a = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A ack not committed'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = (await service.read(chat.chatId)).currentExecutionId!;
    const p = await service.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P ack not committed'
    });
    const op = operationId();
    gateway.holdNextInterrupt();
    const pending = service.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: a.inputId
    });
    await gateway.interruptEntered!;
    expect(gateway.interrupts).toHaveLength(1);
    await service.close();
    handle.close();
    const closedReceipt = await pending;
    expect(closedReceipt.stop.status).toBe('accepted');

    const reopenedHandle = chatHandle(dataDir);
    const reopened = makeService(reopenedHandle, gateway, dataDir);
    await waitFor(() => (gateway.interrupts.length === 2 ? true : undefined));
    expect(gateway.interrupts.every((call) => call.operationId === op)).toBe(true);
    expect(gateway.interrupts.every((call) => call.executionId === executionId)).toBe(
      true
    );
    expect(
      (
        reopenedHandle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
    gateway.releaseNextInterrupt();
    await waitFor(async () =>
      (
        reopenedHandle.db
          .prepare('SELECT interrupt_sent FROM chat_controls WHERE operation_id = ?')
          .get(op) as { interrupt_sent: number }
      ).interrupt_sent === 1
        ? true
        : undefined
    );
    gateway.terminal(executionId, 'interrupted', 1);
    await reopened.reconcile(chat.chatId);
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P ack not committed');
    expect(controlRowFromHandle(reopenedHandle, op)?.status).toBe('stopped');
    expect(
      (
        reopenedHandle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('continues the interrupt entry after a first-read miss and a competing commit', async () => {
    const dataDir = temporaryDirectory('workbench-priority-race-priority-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const op = operationId();
    let competing: ReturnType<ChatService['interruptAndSend']> | undefined;
    const gated = gateFirstControlRead(
      handle.db as unknown as ChatDatabase,
      op,
      () => {
        competing = competitor.interruptAndSend(chat.chatId, p.inputId, {
          operationId: op,
          expectedCurrentInputId: expected
        });
      }
    );
    const local = makeService(handle, gateway, dataDir, undefined, { database: gated });
    const competitor = makeService(handle, gateway, dataDir);
    const chat = await local.create({ roleId: ROLE_ID, title: 'First-read priority race' });
    const a = await local.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A first-read priority race'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const p = await local.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P first-read priority race'
    });
    const expected = (await local.read(chat.chatId)).currentInputId!;
    const localReceipt = await local.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: expected
    });
    expect(competing).toBeDefined();
    const competitorReceipt = await competing!;
    expect(localReceipt.input.inputId).toBe(p.inputId);
    expect(competitorReceipt.input.inputId).toBe(p.inputId);

    const rows = handle.db
      .prepare(
        `SELECT operation_id, status, target_input_id, target_execution_id
         FROM chat_controls WHERE chat_id = ?`
      )
      .all(chat.chatId) as Array<{
      operation_id: string;
      status: string;
      target_input_id: string;
      target_execution_id: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operation_id: op,
      target_input_id: a.inputId,
      target_execution_id: (await local.read(chat.chatId)).currentExecutionId
    });
    expect(
      new Set(gateway.interrupts.map((call) => call.operationId))
    ).toEqual(new Set([op]));
    const wrongTarget = await local
      .interruptAndSend(chat.chatId, p.inputId, {
        operationId: op,
        expectedCurrentInputId: p.inputId
      })
      .catch((error: unknown) => error);
    expect(wrongTarget).toMatchObject({ reasonCode: 'operation_conflict' });
    const wrongInput = await local
      .interruptAndSend(chat.chatId, randomUUID(), {
        operationId: op,
        expectedCurrentInputId: expected
      })
      .catch((error: unknown) => error);
    expect(wrongInput).toMatchObject({ reasonCode: 'operation_conflict' });
    const replay = await local.interruptAndSend(chat.chatId, p.inputId, {
      operationId: op,
      expectedCurrentInputId: expected
    });
    expect(replay.input.inputId).toBe(p.inputId);
    expect(
      (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('continues the stop entry after a first-read miss and a competing commit', async () => {
    const dataDir = temporaryDirectory('workbench-priority-race-stop-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const op = operationId();
    let competing: ReturnType<ChatService['stop']> | undefined;
    const gated = gateFirstControlRead(
      handle.db as unknown as ChatDatabase,
      op,
      () => {
        competing = competitor.stop(chat.chatId, { operationId: op });
      }
    );
    const local = makeService(handle, gateway, dataDir, undefined, { database: gated });
    const competitor = makeService(handle, gateway, dataDir);
    const chat = await local.create({ roleId: ROLE_ID, title: 'First-read stop race' });
    const a = await local.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A first-read stop race'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const executionId = (await local.read(chat.chatId)).currentExecutionId!;
    const localReceipt = await local.stop(chat.chatId, { operationId: op });
    expect(competing).toBeDefined();
    const competitorReceipt = await competing!;
    expect(localReceipt).toMatchObject({ operationId: op, status: 'accepted' });
    expect(competitorReceipt).toMatchObject({ operationId: op, status: 'accepted' });

    const rows = handle.db
      .prepare(
        `SELECT operation_id, status, target_input_id, target_execution_id
         FROM chat_controls WHERE chat_id = ?`
      )
      .all(chat.chatId) as Array<{
      operation_id: string;
      status: string;
      target_input_id: string;
      target_execution_id: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operation_id: op,
      target_input_id: a.inputId,
      target_execution_id: executionId
    });
    expect(new Set(gateway.interrupts.map((call) => call.operationId))).toEqual(
      new Set([op])
    );
    const other = await local.create({ roleId: ROLE_ID, title: 'Other stop race' });
    const wrongChat = await local
      .stop(other.chatId, { operationId: op })
      .catch((error: unknown) => error);
    expect(wrongChat).toMatchObject({ reasonCode: 'operation_conflict' });
    const replay = await local.stop(chat.chatId, { operationId: op });
    expect(replay).toMatchObject({ operationId: op, status: 'accepted' });
    expect(
      (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM chat_controls WHERE chat_id = ?')
          .get(chat.chatId) as { count: number }
      ).count
    ).toBe(1);
  });

  it('ends the observation pass at handoff instead of advancing the successor stop', async () => {
    const root = temporaryDirectory('workbench-priority-handoff-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const dataDir = temporaryDirectory('workbench-priority-handoff-db-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const slow = makeService(handle, gateway, aDirectory, [root], {
      pollIntervalMs: 60_000
    });
    const chat = await slow.create({
      roleId: ROLE_ID,
      title: 'Observation handoff',
      directory: aDirectory
    });
    const a = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A observation handoff'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const aExecutionId = (await slow.read(chat.chatId)).currentExecutionId!;
    const cd = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'directory_command',
      text: `/cd ${bDirectory}`
    });
    const p = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P observation handoff'
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    const entered = gateway.holdObserveCalls(aExecutionId, 1);
    const slowReconcile = slow.reconcile(chat.chatId).catch(() => undefined);
    await entered;
    gateway.terminal(aExecutionId, 'succeeded', 1);
    gateway.holdNextMove();
    gateway.releaseOneHeldObserve();
    await gateway.moveEntered!;
    expect(gateway.moveCalls).toHaveLength(1);
    expect(gateway.starts).toHaveLength(1);
    const reference = gateway.nativeRefs.get(aExecutionId)!;
    gateway.verifyOverrides.push({
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory: canonicalB
    });
    // The second facade is driven explicitly only after the first move is in
    // flight, so the exact same move is observed and won by the reconciler.
    // Its poll interval is long enough that no ordinary tick can touch the
    // stop while this test measures the old continuation.
    const fast = makeService(handle, gateway, aDirectory, [root], {
      pollIntervalMs: 60_000
    });
    await fast.reconcile(chat.chatId);
    expect((await fast.read(chat.chatId)).directory).toBe(canonicalB);
    expect((await fast.read(chat.chatId)).queuePaused).toBe(true);
    await fast.resumeQueue(chat.chatId);
    await waitFor(async () => {
      const current = await fast.read(chat.chatId);
      return current.currentInputId === p.inputId && gateway.starts.length === 2
        ? true
        : undefined;
    });
    const pExecutionId = (await fast.read(chat.chatId)).currentExecutionId!;
    const pStopOp = operationId();
    gateway.holdNextInterrupt();
    const pStop = fast.stop(chat.chatId, { operationId: pStopOp });
    await gateway.interruptEntered!;
    const stopBefore = fast.records(chat.chatId, 0, 500);
    const recordsBefore = (await stopBefore).records.length;
    const controlBefore = controlRowFromHandle(handle, pStopOp)!;
    const inputBefore = handle.db
      .prepare(
        'SELECT status, operation_id, execution_id, priority_operation_id FROM chat_inputs WHERE input_id = ?'
      )
      .get(p.inputId);
    const interruptCountBefore = gateway.interrupts.filter(
      (call) => call.operationId === pStopOp
    ).length;
    expect(interruptCountBefore).toBe(1);
    expect(gateway.starts).toHaveLength(2);

    gateway.releaseMove();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      gateway.interrupts.filter((call) => call.operationId === pStopOp)
    ).toHaveLength(interruptCountBefore);
    expect(gateway.starts).toHaveLength(2);
    const controlAfter = controlRowFromHandle(handle, pStopOp)!;
    expect(controlAfter.status).toBe(controlBefore.status);
    expect(controlAfter.receipt_json).toBe(controlBefore.receipt_json);
    const afterContinuation = await fast.read(chat.chatId);
    expect(afterContinuation.currentInputId).toBe(p.inputId);
    expect(afterContinuation.currentExecutionId).toBe(pExecutionId);
    expect(
      handle.db
        .prepare(
          'SELECT status, operation_id, execution_id, priority_operation_id FROM chat_inputs WHERE input_id = ?'
        )
        .get(p.inputId)
    ).toEqual(inputBefore);
    expect((await fast.records(chat.chatId, 0, 500)).records).toHaveLength(recordsBefore);
    expect((await fast.readInput(chat.chatId, cd.inputId)).status).toBe('succeeded');

    gateway.releaseNextInterrupt();
    const stopReceipt = await pStop;
    await slowReconcile;
    expect(stopReceipt.status).toBe('accepted');
    expect(gateway.interrupts.filter((call) => call.operationId === pStopOp)).toHaveLength(1);
    gateway.terminal(pExecutionId, 'interrupted', 1);
    await fast.reconcile(chat.chatId);
    await waitFor(async () => {
      const control = controlRowFromHandle(handle, pStopOp);
      return control?.status === 'stopped' ? true : undefined;
    });
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.interrupts.filter((call) => call.operationId === pStopOp)).toHaveLength(1);
    expect((await fast.read(chat.chatId)).queuePaused).toBe(true);
  });

  it('does not query the database after a synchronous close on the directory continue path', async () => {
    const root = temporaryDirectory('workbench-priority-directory-close-');
    const aDirectory = path.join(root, 'a');
    const bDirectory = path.join(root, 'b');
    mkdirSync(aDirectory);
    mkdirSync(bDirectory);
    const canonicalB = realpathSync(bDirectory);
    const dataDir = temporaryDirectory('workbench-priority-directory-close-db-');
    const handle = chatHandle(dataDir);
    const gateway = new PriorityGateway();
    const slow = makeService(handle, gateway, aDirectory, [root]);
    const chat = await slow.create({
      roleId: ROLE_ID,
      title: 'Directory close',
      directory: aDirectory
    });
    const a = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'A directory close'
    });
    await waitFor(async () => (gateway.starts.length === 1 ? true : undefined));
    const aExecutionId = (await slow.read(chat.chatId)).currentExecutionId!;
    const cd = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'directory_command',
      text: `/cd ${bDirectory}`
    });
    const p = await slow.submit(chat.chatId, {
      inputId: inputId(),
      kind: 'message',
      text: 'P directory close'
    });
    gateway.holdNextMove();
    gateway.terminal(aExecutionId, 'succeeded', 1);
    await gateway.moveEntered!;
    const reference = gateway.nativeRefs.get(aExecutionId)!;
    gateway.verifyOverrides.push({
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory: canonicalB
    });

    let closed = false;
    let dbCallsAfterClose = 0;
    const db = handle.db as unknown as {
      prepare: (sql: string) => unknown;
      exec: (sql: string) => unknown;
      transaction: (fn: () => unknown) => unknown;
    };
    const originalPrepare = db.prepare.bind(handle.db);
    const originalExec = db.exec.bind(handle.db);
    const originalTransaction = db.transaction.bind(handle.db);
    db.prepare = (sql: string) => {
      if (closed) dbCallsAfterClose += 1;
      return originalPrepare(sql);
    };
    db.exec = (sql: string) => {
      if (closed) dbCallsAfterClose += 1;
      return originalExec(sql);
    };
    db.transaction = (fn: () => unknown) => {
      if (closed) dbCallsAfterClose += 1;
      return originalTransaction(fn);
    };

    const fast = makeService(handle, gateway, aDirectory, [root]);
    fast.subscribeRecords(chat.chatId, (record) => {
      if (record.kind === 'directory.reconciled') {
        void fast.resumeQueue(chat.chatId).catch(() => undefined);
      }
      if (record.kind === 'input.accepted' && record.data.inputId === p.inputId) {
        closed = true;
        void slow.close();
        void fast.close();
        handle.close();
      }
    });
    await waitFor(async () => (closed ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(dbCallsAfterClose).toBe(0);
    expect(gateway.starts).toHaveLength(2);
    expect(gateway.starts[1]?.input.text).toBe('P directory close');
    expect(gateway.starts[1]?.workspaceDirectory).toBe(canonicalB);

    const reopenedHandle = chatHandle(dataDir);
    const pRow = reopenedHandle.db
      .prepare('SELECT status FROM chat_inputs WHERE input_id = ?')
      .get(p.inputId) as { status: string };
    expect(pRow.status).toBe('accepted');
    const chatRow = reopenedHandle.db
      .prepare('SELECT directory, current_input_id FROM chat_chats WHERE chat_id = ?')
      .get(chat.chatId) as { directory: string; current_input_id: string };
    expect(chatRow.directory).toBe(canonicalB);
    expect(chatRow.current_input_id).toBe(p.inputId);
    expect(cd.inputId).not.toBe(p.inputId);
    gateway.releaseMove();
  });

  it('keeps an ordinary stop receipt compatible and rejects cross-operation replay', async () => {
    const gateway = new PriorityGateway();
    const workbench = await app(gateway);
    const chat = await createChat(workbench);
    const a = await submit(workbench, chat.chatId, 'A');
    const first = await waitStarted(workbench, chat.chatId, gateway, 1);
    const p = await submit(workbench, chat.chatId, 'P');

    const stopOp = operationId();
    const stopResponse = await inject(workbench, 'POST', `/api/chats/${chat.chatId}/stop`, {
      operationId: stopOp
    });
    expect(stopResponse.statusCode).toBe(202);
    expect(stopResponse.json().data).toMatchObject({ operationId: stopOp, status: 'accepted' });

    const cross = await control(workbench, chat.chatId, p.inputId, stopOp, first.currentInputId);
    expect(cross.statusCode).toBe(409);
    expect(cross.json().error).toBe('operation_conflict');

    const priorityOp = operationId();
    const priority = await control(workbench, chat.chatId, p.inputId, priorityOp, first.currentInputId);
    expect(priority.statusCode).toBe(409);
    expect(priority.json().error).toBe('stop_in_progress');

    gateway.terminal(first.currentExecutionId, 'interrupted', 1);
    await waitFor(async () => (controlRow(workbench, stopOp)?.status === 'stopped' ? true : undefined));
    await inject(workbench, 'POST', `/api/chats/${chat.chatId}/resume`, {});
    await waitFor(async () => (gateway.starts.length === 2 ? true : undefined));
    expect(gateway.starts[1]?.input.text).toBe('P');
    expect(a.inputId).toBe(first.currentInputId);
  });
});
