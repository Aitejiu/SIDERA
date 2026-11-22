import { createHash, randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatInputView,
  type ChatRuntimePort,
  type ChatService
} from '@workbench/chat';
import {
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RuntimeExecutionRequest,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import { createWorkbenchApp } from '../src/app.js';
import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fixture', modelId: 'fixture' };
const TEMP: string[] = [];
const CLOSERS: Array<() => Promise<void> | void> = [];

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Directory Reader',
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
      configHash: 'directory-fixture',
      fieldSources: {},
      runnable: true,
      missing: []
    };
  }
} as unknown as CatalogService;

class DirectoryRuntime implements ChatRuntimePort {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly moveCalls: Array<{
    reference: NativeSessionRef;
    directory: string;
    attemptId: string;
  }> = [];
  readonly verifyCalls: RuntimeSessionMoveVerificationRequest[] = [];
  readonly sessions = new Map<string, string>();
  readonly executionIds: string[] = [];
  stalledExecutionId: string | undefined;
  interruptCalls = 0;
  interruptStatus: 'accepted' | 'stopped' = 'accepted';
  interruptEntered: Promise<void> | undefined;
  interruptGate: Promise<void> | undefined;
  readonly pendingMoves = new Map<string, { from: string; target: string; attemptId: string }>();
  readonly moveReceipts = new Map<string, { from: string; target: string; attemptId: string }>();
  readonly verifyOverrides: RuntimeSessionMoveVerification[] = [];
  moveBehavior:
    | 'success'
    | 'reject'
    | 'busy'
    | 'unsupported'
    | 'unknown-lost'
    | 'unknown-no-apply' = 'success';
  moveEntered: Promise<void> | undefined;
  moveGate: Promise<void> | undefined;
  verifyEntered: Promise<void> | undefined;
  verifyGate: Promise<void> | undefined;
  startEntered: Promise<void> | undefined;
  startGate: Promise<void> | undefined;
  #releaseMove: (() => void) | undefined;
  #releaseStart: (() => void) | undefined;
  #releaseVerify: (() => void) | undefined;
  #releaseInterrupt: (() => void) | undefined;
  #enterInterrupt: (() => void) | undefined;
  #enterMove: (() => void) | undefined;
  #enterStart: (() => void) | undefined;
  #enterVerify: (() => void) | undefined;
  #sessionSeq = 0;
  #executionSeq = 0;

  holdNextMove(): void {
    this.moveGate = new Promise((resolve) => {
      this.#releaseMove = resolve;
    });
    this.moveEntered = new Promise((resolve) => {
      this.#enterMove = resolve;
    });
  }

  releaseMove(): void {
    this.#releaseMove?.();
    this.#releaseMove = undefined;
  }

  holdNextVerify(): void {
    this.verifyGate = new Promise((resolve) => {
      this.#releaseVerify = resolve;
    });
    this.verifyEntered = new Promise((resolve) => {
      this.#enterVerify = resolve;
    });
  }

  releaseVerify(): void {
    this.#releaseVerify?.();
    this.#releaseVerify = undefined;
  }

  holdNextInterrupt(): void {
    this.interruptGate = new Promise((resolve) => {
      this.#releaseInterrupt = resolve;
    });
    this.interruptEntered = new Promise((resolve) => {
      this.#enterInterrupt = resolve;
    });
  }

  releaseInterrupt(): void {
    this.#releaseInterrupt?.();
    this.#releaseInterrupt = undefined;
  }

  holdNextStart(): void {
    this.startGate = new Promise((resolve) => {
      this.#releaseStart = resolve;
    });
    this.startEntered = new Promise((resolve) => {
      this.#enterStart = resolve;
    });
  }

  releaseStart(): void {
    this.#releaseStart?.();
    this.#releaseStart = undefined;
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    this.#enterStart?.();
    this.#enterStart = undefined;
    if (this.startGate !== undefined) {
      await this.startGate;
      this.startGate = undefined;
    }
    this.#executionSeq += 1;
    const executionId = `00000000-0000-4000-8000-${String(this.#executionSeq).padStart(12, '0')}`;
    this.executionIds.push(executionId);
    const ref =
      request.nativeSessionRef ??
      {
        runtimeId: RUNTIME_ID,
        sessionId: `ses_directory_${String(++this.#sessionSeq)}`
      };
    if (!this.sessions.has(ref.sessionId)) {
      this.sessions.set(ref.sessionId, request.workspaceDirectory);
    }
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: ref
    };
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    throw new RuntimeModuleError(
      'runtime_not_found',
      `No operation ${operationId}.`,
      'operation_not_found'
    );
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state: this.stalledExecutionId === executionId ? 'running' : 'succeeded',
      requestedModel: MODEL,
      lastEventSequence: 0
    };
  }

  async events(
    _executionId: Uuid,
    afterSequence: number
  ): Promise<ExecutionEventPage> {
    return { events: [], nextSequence: afterSequence, hasMore: false };
  }

  async interrupt(_executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interruptCalls += 1;
    this.#enterInterrupt?.();
    this.#enterInterrupt = undefined;
    if (this.interruptGate !== undefined) {
      await this.interruptGate;
      this.interruptGate = undefined;
    }
    return { operationId, status: this.interruptStatus };
  }

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    return await this.observe(executionId);
  }

  async moveSessionForAttempt(
    reference: NativeSessionRef,
    directory: string,
    attemptId: string
  ): Promise<import('@workbench/runtime').RuntimeSessionMoveSubmission> {
    this.moveCalls.push({ reference, directory, attemptId });
    this.#enterMove?.();
    this.#enterMove = undefined;
    if (this.moveGate !== undefined) {
      await this.moveGate;
      this.moveGate = undefined;
    }
    if (this.moveBehavior === 'reject') {
      return { status: 'refused', reasonCode: 'session_move_rejected' };
    }
    if (this.moveBehavior === 'busy') {
      return { status: 'refused', reasonCode: 'session_busy' };
    }
    if (this.moveBehavior === 'unsupported') {
      return { status: 'refused', reasonCode: 'codex_session_move_unsupported' };
    }
    const from = this.sessions.get(reference.sessionId) ?? '';
    if (this.moveBehavior === 'unknown-lost') {
      this.sessions.set(reference.sessionId, directory);
      this.pendingMoves.set(reference.sessionId, { from, target: directory, attemptId });
      return { status: 'unresolved', reasonCode: 'session_move_unconfirmed' };
    }
    if (this.moveBehavior === 'unknown-no-apply') {
      this.pendingMoves.set(reference.sessionId, { from, target: directory, attemptId });
      return { status: 'unresolved', reasonCode: 'session_move_unconfirmed' };
    }
    this.sessions.set(reference.sessionId, directory);
    this.moveReceipts.set(reference.sessionId, {
      from,
      target: directory,
      attemptId
    });
    return {
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory
    };
  }

  async verifySessionMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    this.verifyCalls.push(request);
    this.#enterVerify?.();
    this.#enterVerify = undefined;
    if (this.verifyGate !== undefined) {
      await this.verifyGate;
      this.verifyGate = undefined;
    }
    const override = this.verifyOverrides.shift();
    if (override !== undefined) return override;
    const current = this.sessions.get(request.reference.sessionId);
    if (current === undefined) {
      return { status: 'rejected', reasonCode: 'session_not_found' };
    }
    const pending = this.pendingMoves.get(request.reference.sessionId);
    if (pending !== undefined) {
      if (
        pending.attemptId !== request.attemptId ||
        pending.target !== request.targetDirectory ||
        pending.from !== request.fromDirectory
      ) {
        return { status: 'unresolved', reasonCode: 'session_move_attempt_mismatch' };
      }
      if (current !== request.targetDirectory) {
        return { status: 'unresolved', reasonCode: 'session_move_unconfirmed' };
      }
      this.pendingMoves.delete(request.reference.sessionId);
      this.moveReceipts.set(request.reference.sessionId, {
        from: request.fromDirectory,
        target: request.targetDirectory,
        attemptId: request.attemptId
      });
      return {
        status: 'confirmed',
        runtimeId: request.reference.runtimeId,
        sessionId: request.reference.sessionId,
        directory: current
      };
    }
    const receipt = this.moveReceipts.get(request.reference.sessionId);
    if (
      receipt !== undefined &&
      receipt.attemptId === request.attemptId &&
      receipt.from === request.fromDirectory &&
      receipt.target === request.targetDirectory &&
      current === request.targetDirectory
    ) {
      return {
        status: 'confirmed',
        runtimeId: request.reference.runtimeId,
        sessionId: request.reference.sessionId,
        directory: current
      };
    }
    return { status: 'unresolved', reasonCode: 'session_move_not_pending' };
  }

}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly a: string;
  readonly b: string;
  readonly db: DatabaseHandle;
  readonly runtime: DirectoryRuntime;
  readonly service: ChatService;
  readonly chatId: string;
}

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'workbench-directory-')));
  TEMP.push(directory);
  return directory;
}

function makeService(
  db: DatabaseHandle,
  runtime: DirectoryRuntime,
  workspace: string,
  projectRoots: readonly string[],
  pollIntervalMs = 10
): ChatService {
  return createChatModule({
    database: db.db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: workspace,
    projectRoots,
    attachmentsDirectory: path.join(path.dirname(workspace), 'attachments'),
    pollIntervalMs
  }).service;
}

async function fixture(): Promise<Fixture> {
  const root = temporaryDirectory();
  const workspace = path.join(root, 'workspace');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  for (const directory of [
    workspace,
    a,
    b,
    path.join(b, 'nested'),
    path.join(root, 'with space'),
    path.join(a, '$HOME'),
    path.join(b, '$HOME'),
    path.join(root, 'attachments')
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(path.join(a, 'note.txt'), 'first project content\n');
  const db = openDatabase({
    dataDir: path.join(root, 'db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const runtime = new DirectoryRuntime();
  const service = makeService(db, runtime, workspace, [root]);
  const chat = await service.create({ roleId: ROLE_ID, directory: a });
  CLOSERS.push(async () => {
    await service.close();
    db.close();
  });
  return { root, workspace, a, b, db, runtime, service, chatId: chat.chatId };
}

function inputId(): string {
  return randomUUID();
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitStatus(
  service: ChatService,
  chatId: string,
  id: string,
  status: ChatInputView['status']
): Promise<ChatInputView> {
  let view: ChatInputView | undefined;
  await waitFor(async () => {
    view = await service.readInput(chatId, id);
    return view.status === status;
  });
  return view!;
}

async function slowFacadeResumeCase(unresolved: boolean): Promise<void> {
  const run = await fixture();
  const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
  await run.service.submit(run.chatId, first);
  await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
  run.runtime.moveBehavior = 'unknown-lost';
  const command = directoryCommand('/cd ../b');
  const tail = { inputId: inputId(), kind: 'message' as const, text: 'tail after slow resume' };
  await run.service.submit(run.chatId, command);
  await run.service.submit(run.chatId, tail);
  await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
  await run.service.close();

  const original = run.runtime.verifySessionMove.bind(run.runtime);
  const releases: Array<() => void> = [];
  let verifyCalls = 0;
  run.runtime.verifySessionMove = async (request) => {
    verifyCalls += 1;
    await new Promise<void>((resolve) => releases.push(resolve));
    return await original(request);
  };
  const fast = makeService(run.db, run.runtime, run.workspace, [run.root], 10);
  CLOSERS.push(async () => fast.close());
  await waitFor(() => verifyCalls === 1);
  const slow = makeService(run.db, run.runtime, run.workspace, [run.root], 10);
  CLOSERS.push(async () => slow.close());
  await waitFor(() => verifyCalls === 2);
  releases[0]!();
  await waitStatus(fast, run.chatId, command.inputId, 'succeeded');
  await fast.close();
  await slow.resumeQueue(run.chatId);
  const resumed = await slow.read(run.chatId);
  expect(resumed.directory).toBe(run.b);
  expect(resumed.queuePaused).toBe(false);
  expect((await slow.readInput(run.chatId, tail.inputId)).status).toBe('pending');
  if (unresolved) {
    run.runtime.verifyOverrides.push({
      status: 'unresolved',
      reasonCode: 'session_move_unconfirmed'
    });
  }
  releases[1]!();
  await waitStatus(slow, run.chatId, tail.inputId, 'succeeded');
  expect(run.runtime.starts).toHaveLength(2);
  expect(run.runtime.verifyCalls).toHaveLength(2);
  expect(run.runtime.moveCalls).toHaveLength(1);
  expect((await slow.readInput(run.chatId, command.inputId)).status).toBe('succeeded');
}

function directoryCommand(text: string, projectRefs?: unknown, attachmentIds?: unknown) {
  return {
    inputId: inputId(),
    kind: 'directory_command' as const,
    text,
    ...(projectRefs === undefined ? {} : { projectRefs: projectRefs as never }),
    ...(attachmentIds === undefined ? {} : { attachmentIds: attachmentIds as never })
  };
}

afterEach(async () => {
  for (const close of CLOSERS.splice(0).reverse()) await close();
  for (const directory of TEMP.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('W11 A ordered /cd controls', () => {
  it('changes the initial directory without any Runtime call when no Session exists', async () => {
    const run = await fixture();
    const command = directoryCommand('/cd ../b');
    const receipt = await run.service.submit(run.chatId, command);
    expect(receipt.status).toBe('accepted');
    const settled = await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    expect(settled.reasonCode).toBeUndefined();
    expect((await run.service.read(run.chatId)).directory).toBe(run.b);
    expect(run.runtime.starts).toHaveLength(0);
    expect(run.runtime.moveCalls).toHaveLength(0);
    expect(run.runtime.verifyCalls).toHaveLength(0);
  });

  it('switches a no-Session chat to an authorized absolute target after its old cwd is renamed', async () => {
    const run = await fixture();
    renameSync(run.a, `${run.a}-old`);
    const command = directoryCommand(`/cd ${run.b}`);
    await run.service.submit(run.chatId, command);
    await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    expect((await run.service.read(run.chatId)).directory).toBe(run.b);
    expect(run.runtime.starts).toHaveLength(0);
    expect(run.runtime.moveCalls).toHaveLength(0);
    expect(run.runtime.verifyCalls).toHaveLength(0);
  });

  it('runs message A, /cd B, then message B in one owned Session with only B in the new cwd', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'first turn' };
    const command = directoryCommand('/cd ../b');
    const second = { inputId: inputId(), kind: 'message' as const, text: 'second turn' };
    await run.service.submit(run.chatId, first);
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, second);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    await waitStatus(run.service, run.chatId, second.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[0]?.workspaceDirectory).toBe(run.a);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.b);
    expect(run.runtime.starts[0]?.nativeSessionRef).toBeUndefined();
    expect(run.runtime.starts[1]?.nativeSessionRef).toEqual(
      expect.objectContaining({ runtimeId: RUNTIME_ID, sessionId: 'ses_directory_1' })
    );
    expect(run.runtime.moveCalls).toHaveLength(1);
    expect(run.runtime.moveCalls[0]?.attemptId).toBe(
      (await run.service.readInput(run.chatId, command.inputId)).operationId
    );
    expect(run.runtime.verifyCalls).toHaveLength(0);
    expect((await run.service.read(run.chatId)).directory).toBe(run.b);
  });

  it('composes two relative directory commands at the queue head', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'first turn' };
    const firstCommand = directoryCommand('/cd ../b');
    const secondCommand = directoryCommand('/cd nested');
    const second = { inputId: inputId(), kind: 'message' as const, text: 'second turn' };
    await run.service.submit(run.chatId, first);
    await run.service.submit(run.chatId, firstCommand);
    await run.service.submit(run.chatId, secondCommand);
    await run.service.submit(run.chatId, second);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    await waitStatus(run.service, run.chatId, firstCommand.inputId, 'succeeded');
    await waitStatus(run.service, run.chatId, secondCommand.inputId, 'succeeded');
    await waitStatus(run.service, run.chatId, second.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(path.join(run.b, 'nested'));
    expect(run.runtime.moveCalls).toHaveLength(2);
    expect((await run.service.read(run.chatId)).directory).toBe(path.join(run.b, 'nested'));
  });

  it('supports quoted paths with spaces, absolute paths, ~ and literal $HOME', async () => {
    const run = await fixture();
    const quoted = directoryCommand('/cd "../with space"');
    await run.service.submit(run.chatId, quoted);
    await waitStatus(run.service, run.chatId, quoted.inputId, 'succeeded');
    expect((await run.service.read(run.chatId)).directory).toBe(
      path.join(run.root, 'with space')
    );

    const absolute = directoryCommand(`/cd ${run.b}`);
    await run.service.submit(run.chatId, absolute);
    await waitStatus(run.service, run.chatId, absolute.inputId, 'succeeded');
    expect((await run.service.read(run.chatId)).directory).toBe(run.b);

    const literal = directoryCommand("/cd '$HOME'");
    await run.service.submit(run.chatId, literal);
    await waitStatus(run.service, run.chatId, literal.inputId, 'succeeded');
    expect((await run.service.read(run.chatId)).directory).toBe(path.join(run.b, '$HOME'));

    vi.stubEnv('HOME', run.root);
    try {
      await run.service.submit(run.chatId, directoryCommand(`/cd ${run.a}`));
      const home = directoryCommand('/cd ~/b');
      await run.service.submit(run.chatId, home);
      await waitStatus(run.service, run.chatId, home.inputId, 'succeeded');
      expect((await run.service.read(run.chatId)).directory).toBe(run.b);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(run.runtime.starts).toHaveLength(0);
  });

  it('rejects malformed, bare, attachment or reference commands before any cwd change', async () => {
    const run = await fixture();
    const cases: Array<{ text: string; reason: string; extra?: Record<string, unknown> }> = [
      { text: '/cd', reason: 'directory_command_missing_path' },
      { text: '/cdx ../b', reason: 'directory_command_invalid' },
      { text: '/cd ../b trailing', reason: 'directory_command_invalid' },
      { text: '/cd "unterminated', reason: 'directory_command_invalid' },
      {
        text: '/cd ../b',
        reason: 'project_ref_invalid',
        extra: { projectRefs: [{ relativePath: 'note.txt' }] }
      },
      {
        text: '/cd ../b',
        reason: 'project_ref_invalid',
        extra: { attachmentIds: [randomUUID()] }
      }
    ];
    for (const entry of cases) {
      await expect(
        run.service.submit(run.chatId, {
          inputId: inputId(),
          kind: 'directory_command',
          text: entry.text,
          ...(entry.extra ?? {})
        } as never)
      ).rejects.toMatchObject({ reasonCode: entry.reason });
    }
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect(await run.service.inputs(run.chatId)).toHaveLength(0);
    expect(run.runtime.starts).toHaveLength(0);
  });

  it('keeps ordinary messages containing /cd as model messages', async () => {
    const run = await fixture();
    const message = { inputId: inputId(), kind: 'message' as const, text: '/cd ../b' };
    await run.service.submit(run.chatId, message);
    await waitStatus(run.service, run.chatId, message.inputId, 'succeeded');
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.starts[0]?.input.text).toBe('/cd ../b');
    expect(run.runtime.moveCalls).toHaveLength(0);
  });

  it('rejects an unauthorized target, pauses later inputs and keeps the old cwd', async () => {
    const run = await fixture();
    const command = directoryCommand('/cd /tmp');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after unauthorized' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).reasonCode).toBe(
      'directory_not_authorized'
    );
    const chat = await run.service.read(run.chatId);
    expect(chat.directory).toBe(run.a);
    expect(chat.queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(0);
    await run.service.resumeQueue(run.chatId);
    await waitStatus(run.service, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.starts[0]?.workspaceDirectory).toBe(run.a);
  });

  it('treats a busy Session move as definitive and keeps the old cwd', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'busy';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'must wait for busy' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).reasonCode).toBe(
      'session_busy'
    );
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('treats an unsupported move adapter as definitive without recovery reads', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unsupported';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'must wait' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).reasonCode).toBe(
      'codex_session_move_unsupported'
    );
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.verifyCalls).toHaveLength(0);
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('keeps the old cwd and blocks following input after a definitive move rejection', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'reject';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'must wait' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).reasonCode).toBe(
      'session_move_rejected'
    );
    const chat = await run.service.read(run.chatId);
    expect(chat.directory).toBe(run.a);
    expect(chat.queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.moveCalls).toHaveLength(1);
    await run.service.resumeQueue(run.chatId);
    await waitStatus(run.service, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.a);
  });

  it('refuses to treat a missing previously associated Session as a new chat', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.db.db
      .prepare('UPDATE chat_chats SET native_session_ref_json = NULL WHERE chat_id = ?')
      .run(run.chatId);
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'must wait' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).reasonCode).toBe(
      'directory_session_missing'
    );
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.moveCalls).toHaveLength(0);
  });

  it('settles a stop targeting an in-flight move and keeps the following input paused', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.holdNextMove();
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after stop' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await run.runtime.moveEntered!;
    const stopId = randomUUID();
    await run.service.stop(run.chatId, { operationId: stopId });
    run.runtime.releaseMove();
    await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    const stop = await run.service.stop(run.chatId, { operationId: stopId });
    expect(stop.status).toBe('stopped');
    expect(stop.reasonCode).toBe('target_not_started');
    const chat = await run.service.read(run.chatId);
    expect(chat.directory).toBe(run.b);
    expect(chat.queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.moveCalls).toHaveLength(1);
    await run.service.resumeQueue(run.chatId);
    await waitStatus(run.service, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.b);
  });

  it('reconciles a lost move ACK by readback after reopen and never posts a second move', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-lost';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after unknown' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect(run.runtime.moveCalls).toHaveLength(1);
    await run.service.close();

    const reopened = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => reopened.close());
    await reopened.reconcile(run.chatId);
    await waitStatus(reopened, run.chatId, command.inputId, 'succeeded');
    expect((await reopened.read(run.chatId)).directory).toBe(run.b);
    expect((await reopened.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.moveCalls).toHaveLength(1);
    expect(run.runtime.verifyCalls.length).toBeGreaterThan(0);
    await reopened.resumeQueue(run.chatId);
    await waitStatus(reopened, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.b);
  });

  it('keeps the following input paused when close interrupts an in-flight move', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.holdNextMove();
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after close' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await run.runtime.moveEntered!;
    const snapshot = run.db.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                (SELECT status FROM chat_inputs WHERE input_id = ?) AS tail_status`
      )
      .get(run.chatId, next.inputId);
    await run.service.close();
    run.runtime.releaseMove();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      run.db.db
        .prepare(
          `SELECT c.directory, c.current_input_id, c.queue_paused,
                  i.status AS input_status
           FROM chat_chats c JOIN chat_inputs i ON i.input_id = c.current_input_id
           WHERE c.chat_id = ?`
        )
        .get(run.chatId)
    ).toMatchObject({
      directory: run.a,
      current_input_id: command.inputId,
      input_status: 'preparing',
      queue_paused: 0
    });
    expect(
      run.db.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                  (SELECT status FROM chat_inputs WHERE input_id = ?) AS tail_status`
        )
        .get(run.chatId, next.inputId)
    ).toEqual(snapshot);

    const reopened = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => reopened.close());
    await reopened.reconcile(run.chatId);
    await waitStatus(reopened, run.chatId, command.inputId, 'succeeded');
    const chat = await reopened.read(run.chatId);
    expect(chat.directory).toBe(run.b);
    expect(chat.queuePaused).toBe(true);
    expect((await reopened.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.moveCalls).toHaveLength(1);
    await reopened.resumeQueue(run.chatId);
    await waitStatus(reopened, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.b);
  });

  it('ignores a recovery verification that returns after Chat close', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-lost';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after close/reopen' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    const snapshot = run.db.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                (SELECT status FROM chat_inputs WHERE input_id = ?) AS tail_status`
      )
      .get(run.chatId, next.inputId);
    await run.service.close();

    const reopened = makeService(run.db, run.runtime, run.workspace, [run.root]);
    run.runtime.holdNextVerify();
    const reconciling = reopened.reconcile(run.chatId).catch(() => undefined);
    await run.runtime.verifyEntered!;
    await reopened.close();
    run.runtime.releaseVerify();
    await reconciling;
    expect(
      run.db.db
        .prepare(
          `SELECT c.directory, c.current_input_id, c.queue_paused,
                  i.status AS input_status
           FROM chat_chats c JOIN chat_inputs i ON i.input_id = c.current_input_id
           WHERE c.chat_id = ?`
        )
        .get(run.chatId)
    ).toMatchObject({
      directory: run.a,
      current_input_id: command.inputId,
      input_status: 'unknown',
      queue_paused: 1
    });
    expect(
      run.db.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                  (SELECT status FROM chat_inputs WHERE input_id = ?) AS tail_status`
        )
        .get(run.chatId, next.inputId)
    ).toEqual(snapshot);

    const third = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => third.close());
    await third.reconcile(run.chatId);
    await waitStatus(third, run.chatId, command.inputId, 'succeeded');
    const chat = await third.read(run.chatId);
    expect(chat.directory).toBe(run.b);
    expect(chat.queuePaused).toBe(true);
    expect((await third.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('does not let a slower stale verification change a settled and resumed chat', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-lost';
    const command = directoryCommand('/cd ../b');
    const tail = { inputId: inputId(), kind: 'message' as const, text: 'tail after resume' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, tail);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    await run.service.close();

    const original = run.runtime.verifySessionMove.bind(run.runtime);
    const releases: Array<() => void> = [];
    let verifyCalls = 0;
    run.runtime.verifySessionMove = async (request) => {
      verifyCalls += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return await original(request);
    };
    const fast = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => fast.close());
    await waitFor(() => verifyCalls === 1);
    const slow = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => slow.close());
    await waitFor(() => verifyCalls === 2);
    releases[0]!();
    await waitStatus(fast, run.chatId, command.inputId, 'succeeded');
    await fast.resumeQueue(run.chatId);
    await waitStatus(fast, run.chatId, tail.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    const resumed = await fast.read(run.chatId);
    expect(resumed.directory).toBe(run.b);
    expect(resumed.queuePaused).toBe(false);
    const revision = resumed.revision;
    const recordsBefore = (await slow.records(run.chatId, 0, 200)).records.length;
    releases[1]!();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = await slow.read(run.chatId);
    expect(after.directory).toBe(run.b);
    expect(after.queuePaused).toBe(false);
    expect(after.revision).toBe(revision);
    expect((await slow.records(run.chatId, 0, 200)).records.length).toBe(recordsBefore);
    expect((await slow.readInput(run.chatId, command.inputId)).status).toBe('succeeded');
    expect((await slow.readInput(run.chatId, tail.inputId)).status).toBe('succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('does not dispatch or write a stale unresolved verification after fast settle and resume', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-lost';
    const command = directoryCommand('/cd ../b');
    const tail = { inputId: inputId(), kind: 'message' as const, text: 'tail after resume' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, tail);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    await run.service.close();

    const original = run.runtime.verifySessionMove.bind(run.runtime);
    const releases: Array<() => void> = [];
    let verifyCalls = 0;
    run.runtime.verifySessionMove = async (request) => {
      verifyCalls += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return await original(request);
    };
    const fast = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => fast.close());
    await waitFor(() => verifyCalls === 1);
    const slow = makeService(run.db, run.runtime, run.workspace, [run.root]);
    CLOSERS.push(async () => slow.close());
    await waitFor(() => verifyCalls === 2);
    releases[0]!();
    await waitStatus(fast, run.chatId, command.inputId, 'succeeded');
    await fast.resumeQueue(run.chatId);
    await waitStatus(fast, run.chatId, tail.inputId, 'succeeded');
    const resumed = await fast.read(run.chatId);
    const revision = resumed.revision;
    const recordsBefore = (await slow.records(run.chatId, 0, 200)).records.length;
    run.runtime.verifyOverrides.push({
      status: 'unresolved',
      reasonCode: 'session_move_unconfirmed'
    });
    releases[1]!();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = await slow.read(run.chatId);
    expect(after.revision).toBe(revision);
    expect(after.queuePaused).toBe(false);
    expect(after.directory).toBe(run.b);
    expect((await slow.records(run.chatId, 0, 200)).records.length).toBe(recordsBefore);
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('ends a stale advance before accepted stop processing and completes the real stop once', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-lost';
    const command = directoryCommand('/cd ../b');
    const tail = { inputId: inputId(), kind: 'message' as const, text: 'stop target' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, tail);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    await run.service.close();

    const original = run.runtime.verifySessionMove.bind(run.runtime);
    const releases: Array<() => void> = [];
    let verifyCalls = 0;
    run.runtime.verifySessionMove = async (request) => {
      verifyCalls += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return await original(request);
    };
    const fast = makeService(run.db, run.runtime, run.workspace, [run.root], 10);
    CLOSERS.push(async () => fast.close());
    await waitFor(() => verifyCalls === 1);
    const slow = makeService(run.db, run.runtime, run.workspace, [run.root], 60_000);
    CLOSERS.push(async () => slow.close());
    void slow.reconcile(run.chatId).catch(() => undefined);
    await waitFor(() => verifyCalls === 2);
    releases[0]!();
    await waitStatus(fast, run.chatId, command.inputId, 'succeeded');
    run.runtime.stalledExecutionId = '00000000-0000-4000-8000-000000000002';
    run.runtime.holdNextInterrupt();
    run.runtime.interruptStatus = 'stopped';
    await fast.resumeQueue(run.chatId);
    await waitFor(() => run.runtime.starts.length === 2);
    await waitFor(async () => (await fast.read(run.chatId)).currentExecutionId !== undefined);
    const stopOperation = randomUUID();
    const stopping = fast.stop(run.chatId, { operationId: stopOperation });
    await run.runtime.interruptEntered!;
    const beforeStale = run.db.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                (SELECT status FROM chat_controls WHERE operation_id = ?) AS control_status`
      )
      .get(run.chatId, stopOperation);
    releases[1]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(run.runtime.interruptCalls).toBe(1);
    expect(
      run.db.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM chat_records WHERE chat_id = ?) AS records,
                  (SELECT status FROM chat_controls WHERE operation_id = ?) AS control_status`
        )
        .get(run.chatId, stopOperation)
    ).toEqual(beforeStale);
    run.runtime.stalledExecutionId = undefined;
    run.runtime.releaseInterrupt();
    await stopping;
    await waitFor(
      () =>
        (
          run.db.db
            .prepare('SELECT status FROM chat_controls WHERE operation_id = ?')
            .get(stopOperation) as { status: string }
        ).status === 'stopped'
    );
    const stopped = await fast.stop(run.chatId, { operationId: stopOperation });
    expect(stopped.status).toBe('stopped');
    expect(run.runtime.interruptCalls).toBe(1);
    expect(run.runtime.starts).toHaveLength(2);
  });

  it('resumes on the busy slow facade and starts the tail once after confirmed stale read', async () => {
    await slowFacadeResumeCase(false);
  });

  it('resumes on the busy slow facade and starts the tail once after unresolved stale read', async () => {
    await slowFacadeResumeCase(true);
  });

  it('keeps an unconfirmed move blocked when readback still reports the old cwd', async () => {
    const run = await fixture();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'create session' };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    run.runtime.moveBehavior = 'unknown-no-apply';
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'must stay blocked' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    await waitStatus(run.service, run.chatId, command.inputId, 'unknown');
    await run.service.reconcile(run.chatId);
    expect((await run.service.readInput(run.chatId, command.inputId)).status).toBe('unknown');
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.moveCalls).toHaveLength(1);
  });

  it('rolls back directory edit/withdraw across real SQLite close/reopen boundaries', async () => {
    const run = await fixture();
    CLOSERS.pop();
    run.runtime.holdNextStart();
    const head = { inputId: inputId(), kind: 'message' as const, text: 'hold the queue' };
    await run.service.submit(run.chatId, head);
    await run.runtime.startEntered!;
    const command = directoryCommand('/cd ../b');
    const tail = { inputId: inputId(), kind: 'message' as const, text: 'tail must wait' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, tail);
    const pending = await run.service.readInput(run.chatId, command.inputId);
    let currentDb = run.db;
    let currentService: ChatService = run.service;
    const row = () =>
      currentDb.db
        .prepare(
          `SELECT i.text, i.status, i.revision, c.queue_paused, c.revision AS chat_revision
           FROM chat_inputs i JOIN chat_chats c ON c.chat_id = i.chat_id
           WHERE i.input_id = ?`
        )
        .get(command.inputId);
    const tailStatus = () =>
      (currentDb.db
        .prepare('SELECT status FROM chat_inputs WHERE input_id = ?')
        .get(tail.inputId) as { status: string }).status;
    const before = row();
    const trigger = () =>
      currentDb.db.exec(
        `CREATE TRIGGER inject_directory_pause
         BEFORE UPDATE OF queue_paused ON chat_chats
         WHEN NEW.chat_id = '${run.chatId}' AND NEW.queue_paused = 1 AND OLD.queue_paused = 0
         BEGIN SELECT RAISE(ABORT, 'injected pause'); END;`
      );
    trigger();
    await expect(
      currentService.editPending(run.chatId, command.inputId, {
        expectedRevision: pending.revision,
        text: '/cd "../with space"'
      })
    ).rejects.toThrow(/injected pause/);
    currentDb.db.exec('DROP TRIGGER inject_directory_pause');
    expect(row()).toEqual(before);
    expect(tailStatus()).toBe('pending');

    await currentService.close();
    run.runtime.releaseStart();
    await new Promise((resolve) => setTimeout(resolve, 20));
    currentDb.close();
    const dbFile = path.join(run.root, 'db', 'workbench.sqlite3');
    const independent = new Database(dbFile, { readonly: true });
    expect(
      independent
        .prepare(
          `SELECT i.text, i.status, i.revision, c.queue_paused, c.revision AS chat_revision
           FROM chat_inputs i JOIN chat_chats c ON c.chat_id = i.chat_id
           WHERE i.input_id = ?`
        )
        .get(command.inputId)
    ).toEqual(before);
    expect(
      independent
        .prepare('SELECT status FROM chat_inputs WHERE input_id = ?')
        .get(tail.inputId)
    ).toEqual({ status: 'pending' });
    independent.close();

    currentDb = openDatabase({
      dataDir: path.join(run.root, 'db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    currentService = makeService(
      currentDb,
      run.runtime,
      run.workspace,
      [run.root],
      60_000
    );
    trigger();
    await expect(
      currentService.withdraw(run.chatId, command.inputId, {
        expectedRevision: pending.revision
      })
    ).rejects.toThrow(/injected pause/);
    currentDb.db.exec('DROP TRIGGER inject_directory_pause');
    expect(row()).toEqual(before);
    expect(tailStatus()).toBe('pending');
    await expect(
      currentService.editPending(run.chatId, command.inputId, {
        expectedRevision: pending.revision + 99,
        text: '/cd ../b'
      })
    ).rejects.toMatchObject({ reasonCode: 'revision_conflict' });
    expect(row()).toEqual(before);
    expect(run.runtime.starts).toHaveLength(1);
    await currentService.close();
    currentDb.close();
    const independentAgain = new Database(dbFile, { readonly: true });
    expect(
      independentAgain
        .prepare(
          `SELECT i.text, i.status, i.revision, c.queue_paused, c.revision AS chat_revision
           FROM chat_inputs i JOIN chat_chats c ON c.chat_id = i.chat_id
           WHERE i.input_id = ?`
        )
        .get(command.inputId)
    ).toEqual(before);
    expect(
      independentAgain
        .prepare('SELECT status FROM chat_inputs WHERE input_id = ?')
        .get(tail.inputId)
    ).toEqual({ status: 'pending' });
    independentAgain.close();
  });

  it('pauses later inputs after editing or withdrawing a pending directory command', async () => {
    const run = await fixture();
    run.runtime.holdNextStart();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'hold the head' };
    await run.service.submit(run.chatId, first);
    await run.runtime.startEntered!;
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after withdraw' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    const pending = await run.service.readInput(run.chatId, command.inputId);
    await run.service.editPending(run.chatId, command.inputId, {
      expectedRevision: pending.revision,
      text: '/cd ../b'
    });
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect(
      run.db.db
        .prepare(
          `SELECT i.text, c.queue_paused FROM chat_inputs i
           JOIN chat_chats c ON c.chat_id = i.chat_id WHERE i.input_id = ?`
        )
        .get(command.inputId)
    ).toEqual({ text: '/cd ../b', queue_paused: 1 });
    await run.service.withdraw(run.chatId, command.inputId, {
      expectedRevision: (await run.service.readInput(run.chatId, command.inputId)).revision
    });
    expect((await run.service.read(run.chatId)).queuePaused).toBe(true);
    expect(
      run.db.db
        .prepare(
          `SELECT i.status, c.queue_paused FROM chat_inputs i
           JOIN chat_chats c ON c.chat_id = i.chat_id WHERE i.input_id = ?`
        )
        .get(command.inputId)
    ).toEqual({ status: 'withdrawn', queue_paused: 1 });
    run.runtime.releaseStart();
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
    expect(run.runtime.starts).toHaveLength(1);
    await run.service.resumeQueue(run.chatId);
    await waitStatus(run.service, run.chatId, next.inputId, 'succeeded');
    expect(run.runtime.starts).toHaveLength(2);
    expect(run.runtime.starts[1]?.workspaceDirectory).toBe(run.a);
    expect(run.runtime.moveCalls).toHaveLength(0);
  });

  it('does not dispatch a pending directory command after archive', async () => {
    const run = await fixture();
    run.runtime.holdNextStart();
    const first = { inputId: inputId(), kind: 'message' as const, text: 'hold the head' };
    await run.service.submit(run.chatId, first);
    await run.runtime.startEntered!;
    const command = directoryCommand('/cd ../b');
    const next = { inputId: inputId(), kind: 'message' as const, text: 'after archive' };
    await run.service.submit(run.chatId, command);
    await run.service.submit(run.chatId, next);
    const pending = await run.service.readInput(run.chatId, command.inputId);
    await run.service.editPending(run.chatId, command.inputId, {
      expectedRevision: pending.revision,
      text: '/cd ../b'
    });
    run.runtime.releaseStart();
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    const chat = await run.service.read(run.chatId);
    await run.service.archive(run.chatId, { expectedRevision: chat.revision });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(run.runtime.starts).toHaveLength(1);
    expect(run.runtime.moveCalls).toHaveLength(0);
    expect((await run.service.readInput(run.chatId, command.inputId)).status).toBe('pending');
    expect((await run.service.readInput(run.chatId, next.inputId)).status).toBe('pending');
  });

  it('replays a baseline bare /cd receipt before enforcing the new grammar', async () => {
    const run = await fixture();
    const legacyId = inputId();
    const now = '2026-11-22T00:00:00.000Z';
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ kind: 'directory_command', text: '/cd' }))
      .digest('hex');
    run.db.db
      .prepare(
        `INSERT INTO chat_inputs
         (input_id, chat_id, kind, text, status, queue_order, revision,
          operation_id, execution_id, attempt_of_input_id, request_hash,
          reason_code, created_at, updated_at)
         VALUES (?, ?, 'directory_command', '/cd', 'rejected', 1, 1,
                 NULL, NULL, NULL, ?, 'feature_unavailable', ?, ?)`
      )
      .run(legacyId, run.chatId, requestHash, now, now);
    const replay = await run.service.submit(run.chatId, {
      inputId: legacyId,
      kind: 'directory_command',
      text: '/cd'
    });
    expect(replay.status).toBe('duplicate');
    expect(replay.input?.status).toBe('rejected');
    expect(replay.input?.reasonCode).toBe('feature_unavailable');
    await expect(
      run.service.submit(run.chatId, {
        inputId: legacyId,
        kind: 'directory_command',
        text: '/cd ../b'
      })
    ).rejects.toMatchObject({ reasonCode: 'input_conflict' });
    await expect(
      run.service.submit(run.chatId, {
        inputId: inputId(),
        kind: 'directory_command',
        text: '/cdx ../b'
      })
    ).rejects.toMatchObject({ reasonCode: 'directory_command_invalid' });
    expect(await run.service.inputs(run.chatId)).toHaveLength(1);
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect(run.runtime.starts).toHaveLength(0);
    expect(run.runtime.verifyCalls).toHaveLength(0);
  });

  it('replays the same command id without a second move and rejects a conflicting replay', async () => {
    const run = await fixture();
    const command = directoryCommand('/cd ../b');
    await run.service.submit(run.chatId, command);
    await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    const duplicate = await run.service.submit(run.chatId, command);
    expect(duplicate.status).toBe('duplicate');
    await expect(
      run.service.submit(run.chatId, { ...command, text: '/cd ../a' })
    ).rejects.toMatchObject({ reasonCode: 'input_conflict' });
    expect((await run.service.read(run.chatId)).directory).toBe(run.b);
    expect(run.runtime.starts).toHaveLength(0);
    expect(run.runtime.moveCalls).toHaveLength(0);
  });

  it('submits a directory command through the public Chat HTTP route', async () => {
    const dataDir = temporaryDirectory();
    const workspace = path.join(dataDir, 'chat-workspace');
    const a = path.join(workspace, 'a');
    const b = path.join(workspace, 'b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const runtime = new DirectoryRuntime();
    const workbench = await createWorkbenchApp({
      dataDir,
      catalogService: catalog,
      runtimeExecutionGateway: runtime,
      chatPollIntervalMs: 10
    });
    CLOSERS.push(async () => workbench.close());
    const inject = (
      method: 'GET' | 'POST',
      url: string,
      payload?: unknown
    ) =>
      workbench.app.inject({
        method,
        url,
        headers: {
          host: '127.0.0.1',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
      });
    const created = await inject('POST', '/api/chats', {
      roleId: ROLE_ID,
      directory: a
    });
    expect(created.statusCode).toBe(201);
    const chatId = created.json().data.chatId as string;
    const submitted = await inject('POST', `/api/chats/${chatId}/inputs`, {
      inputId: inputId(),
      kind: 'directory_command',
      text: '/cd ../b'
    });
    expect(submitted.statusCode).toBe(202);
    await waitFor(async () => {
      const read = await inject('GET', `/api/chats/${chatId}`);
      return read.json().data.directory === b;
    });
    expect(runtime.starts).toHaveLength(0);
    expect(runtime.moveCalls).toHaveLength(0);
  });

  it('creates an explicit associated retry for a definitively failed directory command', async () => {
    const run = await fixture();
    const command = directoryCommand('/cd /tmp');
    await run.service.submit(run.chatId, command);
    await waitStatus(run.service, run.chatId, command.inputId, 'rejected');
    const retryId = inputId();
    const retried = await run.service.retry(run.chatId, command.inputId, {
      inputId: retryId
    });
    expect(retried.status).toBe('accepted');
    expect((await run.service.readInput(run.chatId, retryId)).attemptOfInputId).toBe(
      command.inputId
    );
    await run.service.resumeQueue(run.chatId);
    await waitStatus(run.service, run.chatId, retryId, 'rejected');
    expect((await run.service.readInput(run.chatId, command.inputId)).status).toBe('rejected');
    expect((await run.service.read(run.chatId)).directory).toBe(run.a);
    expect(run.runtime.starts).toHaveLength(0);
  });

  it('preserves prior project and attachment snapshots across a directory change', async () => {
    const run = await fixture();
    const attachment = await run.service.stageAttachment(run.chatId, {
      clientUploadId: '4f4f4f4f-4f4f-44f4-84f4-4f4f4f4f4f4f',
      filename: 'old.txt',
      contentType: 'text/plain; charset=utf-8',
      body: Readable.from([Buffer.from('attachment snapshot')])
    });
    const first = {
      inputId: inputId(),
      kind: 'message' as const,
      text: 'keep old snapshot',
      projectRefs: [{ relativePath: 'note.txt' }],
      attachmentIds: [attachment.attachmentId]
    };
    await run.service.submit(run.chatId, first);
    await waitStatus(run.service, run.chatId, first.inputId, 'succeeded');
    const before = await run.service.readInput(run.chatId, first.inputId);
    const command = directoryCommand('/cd ../b');
    await run.service.submit(run.chatId, command);
    await waitStatus(run.service, run.chatId, command.inputId, 'succeeded');
    const after = await run.service.readInput(run.chatId, first.inputId);
    expect(after.projectRefs).toEqual(before.projectRefs);
    expect(after.attachments).toEqual(before.attachments);
    expect(after.projectRefs?.[0]?.relativePath).toBe('note.txt');
    expect(run.runtime.starts[0]?.input.text).toContain('first project content');
    expect(run.runtime.starts[0]?.input.text).toContain('attachment snapshot');
  });
});
