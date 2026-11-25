import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatImageCapability,
  type ChatRuntimePort,
  type ChatService
} from '@workbench/chat';
import {
  WORKBENCH_CONTRACT_VERSION,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type RuntimeExecutionRequest,
  type Uuid
} from '@workbench/runtime';

import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ROLE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_RUNTIME_ID = '55555555-5555-4555-8555-555555555555';
const SCOPE_A = '33333333-3333-4333-8333-333333333333';
const SCOPE_B = '44444444-4444-4444-8444-444444444444';
const MODEL = { providerId: 'fixture', modelId: 'fixture-model' } as const;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4o8AAAAASUVORK5CYII=',
  'base64'
);

const TEMP: string[] = [];
const SERVICES: ChatService[] = [];
const DATABASES: DatabaseHandle[] = [];

interface RoleState {
  roleId: string;
  revision: number;
  archived: boolean;
  runnable: boolean;
  runtimeId?: string;
  scopeId: string;
  instructions: string;
  mcp?: readonly { name: string; transport: 'stdio' }[];
  missing?: readonly string[];
}

function temporaryDirectory(prefix = 'workbench-role-switch-'): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP.push(directory);
  return directory;
}

function hold() {
  let enterResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterResolve = resolve;
  });
  let releaseResolve!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  return {
    entered,
    enter: () => enterResolve(),
    release: () => releaseResolve(),
    wait: () => released
  };
}

function holdImage() {
  let enterResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterResolve = resolve;
  });
  let releaseResolve!: (value: ChatImageCapability) => void;
  const promise = new Promise<ChatImageCapability>((resolve) => {
    releaseResolve = resolve;
  });
  return {
    entered,
    enter: () => enterResolve(),
    release: (value: ChatImageCapability) => releaseResolve(value),
    promise
  };
}

class FakeCatalog {
  readonly roles = new Map<string, RoleState>();
  readonly getRoleCalls: string[] = [];
  readonly resolveCalls: Array<{ roleId: string; revision: number }> = [];
  resolveHold?: ReturnType<typeof hold>;
  resolveRunnable: boolean | undefined;
  rejectResolve = false;

  role(roleId: string): RoleState {
    const role = this.roles.get(roleId);
    if (!role) throw Object.assign(new Error('Role not found'), { reasonCode: 'role_not_found' });
    return role;
  }

  async getRole(reference: { roleId: string; revision?: number }) {
    this.getRoleCalls.push(reference.roleId);
    const role = this.role(reference.roleId);
    return {
      roleId: role.roleId,
      name: role.roleId,
      description: '',
      instructions: role.instructions,
      revision: role.revision,
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      archived: role.archived,
      resources: [],
      missing: role.runnable ? [] : ['model'],
      runnable: role.runnable
    };
  }

  async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
    this.resolveCalls.push(request.roleRef);
    if (this.resolveHold) {
      this.resolveHold.enter();
      await this.resolveHold.wait();
      if (this.rejectResolve) {
        throw Object.assign(new Error('catalog unavailable'), { reasonCode: 'catalog_unavailable' });
      }
    }
    const role = this.role(request.roleRef.roleId);
    return {
      role: request.roleRef,
      ...(role.runtimeId === undefined ? {} : { runtimeId: role.runtimeId }),
      scopeId: role.scopeId,
      settings: {
        roleRevision: request.roleRef.revision,
        scopeId: role.scopeId,
        model: MODEL,
        instructions: [role.instructions],
        skills: [],
        mcp: role.mcp ?? []
      },
      configHash: `fake-${request.roleRef.roleId}`,
      fieldSources: {},
      runnable: this.resolveRunnable ?? role.runnable,
      missing: role.missing ?? (role.runnable ? [] : ['model'])
    };
  }
}

class FakeRuntime {
  readonly starts: RuntimeExecutionRequest[] = [];
  outcomes: Array<'accepted' | 'busy' | 'unknown'> = [];
  startHold?: ReturnType<typeof hold>;
  #next = 0;

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    if (this.startHold) {
      this.startHold.enter();
      await this.startHold.wait();
    }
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
    const executionId = `90000000-0000-4000-8000-${String(this.#next).padStart(12, '0')}`;
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId: request.runtimeId, sessionId: `ses_role_${this.#next}` }
    };
  }

  async getOperation(): Promise<ExecutionStartReceipt> {
    throw Object.assign(new Error('operation unavailable'), { reasonCode: 'operation_unavailable' });
  }
  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state: 'succeeded',
      requestedModel: MODEL,
      lastEventSequence: 0
    };
  }
  async events(): Promise<ExecutionEventPage> {
    return { events: [], nextSequence: 0, hasMore: false };
  }
  async interrupt(): Promise<{ operationId: Uuid; status: 'accepted' }> {
    throw new Error('unexpected interrupt');
  }
  async replyApproval(): Promise<void> {}
  async reconcile(): Promise<ExecutionSnapshot> {
    throw new Error('unexpected reconcile');
  }
  async moveSessionForAttempt(): Promise<unknown> {
    throw new Error('unexpected moveSessionForAttempt');
  }
  async verifySessionMove(): Promise<unknown> {
    throw new Error('unexpected verifySessionMove');
  }
}

function openChatDb(dataDir: string, migrations = chatMigrations): DatabaseHandle {
  const db = openDatabase({ dataDir, migrations: [{ module: 'chat', migrations }] });
  DATABASES.push(db);
  return db;
}

function makeService(
  database: DatabaseHandle,
  catalog: FakeCatalog,
  runtime: FakeRuntime,
  workspace: string,
  root: string,
  imageHold?: ReturnType<typeof holdImage>
): ChatService {
  const attachmentsDirectory = path.join(workspace, '.attachments');
  mkdirSync(attachmentsDirectory, { recursive: true });
  const service = createChatModule({
    database: database.db as unknown as ChatDatabase,
    catalog: catalog as unknown as CatalogService,
    runtime: runtime as unknown as ChatRuntimePort,
    defaultWorkspaceDirectory: workspace,
    projectRoots: [root],
    attachmentsDirectory,
    pollIntervalMs: 60_000,
    imageCapability: async () => {
      if (imageHold === undefined) return 'supported';
      imageHold.enter();
      return imageHold.promise;
    }
  }).service;
  SERVICES.push(service);
  return service;
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly directory: string;
  readonly db: DatabaseHandle;
  readonly service: ChatService;
  readonly chatId: string;
  readonly catalog: FakeCatalog;
  readonly runtime: FakeRuntime;
  readonly imageHold?: ReturnType<typeof holdImage>;
}

async function fixture(options: { imageHold?: boolean } = {}): Promise<Fixture> {
  const root = temporaryDirectory();
  const workspace = path.join(root, 'workspace');
  const directory = path.join(root, 'project');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(directory, { recursive: true });
  const db = openChatDb(path.join(root, 'db'));
  const catalog = new FakeCatalog();
  catalog.roles.set(ROLE_A, {
    roleId: ROLE_A,
    revision: 3,
    archived: false,
    runnable: true,
    runtimeId: RUNTIME_ID,
    scopeId: SCOPE_A,
    instructions: 'ROLE_A_INSTRUCTIONS',
    mcp: [{ name: 'A_MCP', transport: 'stdio' }]
  });
  catalog.roles.set(ROLE_B, {
    roleId: ROLE_B,
    revision: 7,
    archived: false,
    runnable: true,
    runtimeId: RUNTIME_ID,
    scopeId: SCOPE_B,
    instructions: 'ROLE_B_INSTRUCTIONS',
    mcp: [{ name: 'B_MCP', transport: 'stdio' }]
  });
  const runtime = new FakeRuntime();
  const imageHold = options.imageHold === true ? holdImage() : undefined;
  const service = makeService(db, catalog, runtime, workspace, root, imageHold);
  const chat = await service.create({ roleId: ROLE_A, directory, title: 'switch fixture' });
  return {
    root,
    workspace,
    directory,
    db,
    service,
    chatId: chat.chatId,
    catalog,
    runtime,
    ...(imageHold === undefined ? {} : { imageHold })
  };
}

function openFacade(f: Fixture): ChatService {
  return makeService(f.db, f.catalog, f.runtime, f.workspace, f.root, f.imageHold);
}

function openFacadeWith(f: Fixture, catalog: FakeCatalog): ChatService {
  return makeService(f.db, catalog, f.runtime, f.workspace, f.root, f.imageHold);
}

async function waitFor(
  predicate: () => Promise<boolean | undefined> | boolean | undefined,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for fixture state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function errorOf(promise: Promise<unknown>): Promise<ChatModuleError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChatModuleError);
    return error as ChatModuleError;
  }
  throw new Error('expected a ChatModuleError rejection');
}

function count(db: DatabaseHandle, sql: string, ...params: unknown[]): number {
  const row = db.db.prepare(sql).get(...params) as { value?: number } | undefined;
  return Number(row?.value ?? 0);
}

function switchCount(db: DatabaseHandle, chatId: string): number {
  return count(
    db,
    "SELECT COUNT(*) AS value FROM chat_controls WHERE chat_id = ? AND kind = 'role_switch'",
    chatId
  );
}

function switchRecords(db: DatabaseHandle, chatId: string): number {
  return count(
    db,
    "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'chat.role_switched'",
    chatId
  );
}

function insertInput(
  db: DatabaseHandle,
  chatId: string,
  input: {
    readonly inputId: string;
    readonly kind?: 'message' | 'directory_command';
    readonly status?: string;
    readonly operationId?: string;
    readonly executionId?: string;
    readonly priorityOperationId?: string;
  }
): void {
  const now = '2026-11-25T00:00:00.000Z';
  const next = count(
    db,
    'SELECT COALESCE(MAX(queue_order), 0) + 1 AS value FROM chat_inputs WHERE chat_id = ?',
    chatId
  );
  db.db
    .prepare(
      `INSERT INTO chat_inputs
       (input_id, chat_id, kind, text, status, queue_order, revision, operation_id,
        execution_id, request_hash, priority_operation_id, created_at, updated_at)
       VALUES (?, ?, ?, 'fixture', ?, ?, 1, ?, ?, 'fixture', ?, ?, ?)`
    )
    .run(
      input.inputId,
      chatId,
      input.kind ?? 'message',
      input.status ?? 'pending',
      next,
      input.operationId ?? null,
      input.executionId ?? null,
      input.priorityOperationId ?? null,
      now,
      now
    );
}

function insertControl(
  db: DatabaseHandle,
  chatId: string,
  input: {
    readonly operationId: string;
    readonly kind: string;
    readonly status: string;
    readonly requestHash?: string;
  }
): void {
  const now = '2026-11-25T00:00:00.000Z';
  db.db
    .prepare(
      `INSERT INTO chat_controls
       (operation_id, chat_id, kind, request_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.operationId,
      chatId,
      input.kind,
      input.requestHash ?? 'fixture',
      input.status,
      now,
      now
    );
}

async function stagePng(service: ChatService, chatId: string, clientUploadId: string): Promise<string> {
  const view = await service.stageAttachment(chatId, {
    clientUploadId,
    filename: 'pixel.png',
    contentType: 'image/png',
    body: (async function* () {
      yield PNG;
    })()
  });
  return view.attachmentId;
}

afterEach(async () => {
  for (const service of SERVICES.splice(0)) await service.close();
  for (const db of DATABASES.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by an upgrade/restart test
    }
  }
  for (const directory of TEMP.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('S2-B1 role switch', () => {
  it('accepts a first-turn A to B switch with one record and zero Runtime calls', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const settings = await f.service.updateSettings(f.chatId, {
      expectedRevision: before.revision,
      model: MODEL,
      thinking: { variant: 'high' }
    });
    const revision = settings.revision;
    const receipt = await f.service.switchRole(f.chatId, {
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expectedRevision: revision,
      roleId: ROLE_B
    });
    expect(receipt).toMatchObject({
      status: 'accepted',
      chatId: f.chatId,
      fromRoleId: ROLE_A,
      toRoleId: ROLE_B,
      targetRoleRevision: 7,
      runtimeId: RUNTIME_ID,
      revision: revision + 1
    });
    expect(f.runtime.starts).toHaveLength(0);
    const chat = await f.service.read(f.chatId);
    expect(chat).toMatchObject({
      roleId: ROLE_B,
      title: 'switch fixture',
      directory: f.directory,
      queuePaused: false,
      settings: {},
      revision: revision + 1
    });
    expect(chat.nativeSessionRef).toBeUndefined();
    expect(switchCount(f.db, f.chatId)).toBe(1);
    expect(switchRecords(f.db, f.chatId)).toBe(1);
    const records = await f.service.records(f.chatId, 0, 500);
    const switched = records.records.filter((record) => record.kind === 'chat.role_switched');
    expect(switched).toHaveLength(1);
    expect(switched[0]!.data).toMatchObject({
      fromRoleId: ROLE_A,
      toRoleId: ROLE_B,
      fromRevision: revision,
      revision: revision + 1,
      targetRoleRevision: 7,
      runtimeId: RUNTIME_ID
    });
    expect(switched[0]!.data).not.toHaveProperty('previousSettings');
    expect(switched[0]!.data).not.toHaveProperty('previousNativeSessionRef');

    // The next explicit message alone dispatches B, with no old native reference.
    await f.service.submit(f.chatId, {
      inputId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      kind: 'message',
      text: 'first B turn'
    });
    await waitFor(() => f.runtime.starts.length === 1);
    const start = f.runtime.starts[0]!;
    expect(start.runtimeId).toBe(RUNTIME_ID);
    expect(start.nativeSessionRef).toBeUndefined();
    expect(start.settings).toMatchObject({
      roleRevision: 7,
      scopeId: SCOPE_B,
      instructions: ['ROLE_B_INSTRUCTIONS'],
      mcp: [{ name: 'B_MCP', transport: 'stdio' }]
    });
    expect(f.runtime.starts).toHaveLength(1);
    const input = await f.service.readInput(f.chatId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    expect(input.responsibleRole).toEqual({
      roleId: ROLE_B,
      roleRevision: 7,
      runtimeId: RUNTIME_ID
    });
  });

  it('resolves the target current revision on the next message instead of pinning the switch revision', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const receipt = await f.service.switchRole(f.chatId, {
      operationId: '48484848-4848-4848-8484-484848484848',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    expect(receipt.targetRoleRevision).toBe(7);
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, revision: 9, instructions: 'ROLE_B_REV9' });
    await f.service.submit(f.chatId, {
      inputId: '49494949-4949-4949-8949-494949494949',
      kind: 'message',
      text: 'revision drift'
    });
    await waitFor(() => f.runtime.starts.length === 1);
    expect(f.runtime.starts[0]!.settings).toMatchObject({
      roleRevision: 9,
      instructions: ['ROLE_B_REV9']
    });
    const input = await f.service.readInput(f.chatId, '49494949-4949-4949-8949-494949494949');
    expect(input.responsibleRole).toEqual({
      roleId: ROLE_B,
      roleRevision: 9,
      runtimeId: RUNTIME_ID
    });
  });

  it('rejects the first post-switch dispatch if the target installation changed', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, runtimeId: OTHER_RUNTIME_ID });
    await f.service.submit(f.chatId, {
      inputId: '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b',
      kind: 'message',
      text: 'runtime drift'
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b')).status === 'rejected');
    const input = await f.service.readInput(f.chatId, '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b');
    expect(input.reasonCode).toBe('role_runtime_changed');
    expect(input.responsibleRole).toBeUndefined();
    expect(f.runtime.starts).toHaveLength(0);
    expect((await f.service.read(f.chatId)).queuePaused).toBe(true);
  });

  it('replays the exact operation without re-reading roles and keeps the original receipt', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const request = {
      operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      expectedRevision: before.revision,
      roleId: ROLE_B
    };
    const accepted = await f.service.switchRole(f.chatId, request);
    const rolesRead = f.catalog.getRoleCalls.length;
    const resolves = f.catalog.resolveCalls.length;
    const replay = await f.service.switchRole(f.chatId, request);
    expect(replay).toEqual({ ...accepted, status: 'duplicate' });
    expect(f.catalog.getRoleCalls).toHaveLength(rolesRead);
    expect(f.catalog.resolveCalls).toHaveLength(resolves);
    expect(switchCount(f.db, f.chatId)).toBe(1);
    expect(switchRecords(f.db, f.chatId)).toBe(1);
    expect((await f.service.read(f.chatId)).revision).toBe(before.revision + 1);

    // A different expectedRevision is a different operation, not a replay.
    const conflict = await errorOf(
      f.service.switchRole(f.chatId, { ...request, expectedRevision: before.revision + 1 })
    );
    expect(conflict.code).toBe('operation_conflict');
  });

  it('allows a switch after /status and a session-less /cd while preserving both', async () => {
    const f = await fixture();
    const status = await f.service.runLocalCommand(f.chatId, {
      commandId: '11111111-1111-4111-8111-111111111111',
      text: '/status'
    });
    const target = path.join(f.root, 'moved');
    mkdirSync(target, { recursive: true });
    await f.service.submit(f.chatId, {
      inputId: '22222222-2222-4222-8222-222222222222',
      kind: 'directory_command',
      text: `/cd ${target}`
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '22222222-2222-4222-8222-222222222222')).status === 'succeeded');
    const before = await f.service.read(f.chatId);
    expect(before.directory).toBe(target);
    expect(f.runtime.starts).toHaveLength(0);
    const receipt = await f.service.switchRole(f.chatId, {
      operationId: '33333333-3333-4333-8333-333333333333',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    expect(receipt.status).toBe('accepted');
    const chat = await f.service.read(f.chatId);
    expect(chat.directory).toBe(target);
    expect(chat.queuePaused).toBe(false);
    const records = await f.service.records(f.chatId, 0, 500);
    expect(records.records.some((record) => record.kind === 'local_command')).toBe(true);
    expect(records.records.find((record) => record.kind === 'local_command')!.data).toEqual(
      status.record.data
    );
  });

  it('rejects the same role after checking a committed replay first', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const same = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '44444444-4444-4444-8444-444444444444',
        expectedRevision: before.revision,
        roleId: ROLE_A
      })
    );
    expect(same.code).toBe('same_role');
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);

    const accepted = await f.service.switchRole(f.chatId, {
      operationId: '55555555-5555-4555-8555-555555555555',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const replay = await f.service.switchRole(f.chatId, {
      operationId: '55555555-5555-4555-8555-555555555555',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    expect(replay).toEqual({ ...accepted, status: 'duplicate' });
  });

  it('refuses missing, archived and non-runnable target roles with zero writes', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    f.catalog.roles.delete(ROLE_B);
    const missing = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '66666666-6666-4666-8666-666666666666',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(missing.code).toBe('role_not_found');

    f.catalog.roles.set(ROLE_B, {
      roleId: ROLE_B,
      revision: 7,
      archived: true,
      runnable: true,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_B,
      instructions: 'ROLE_B_INSTRUCTIONS'
    });
    const archived = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '77777777-7777-4777-8777-777777777777',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(archived.code).toBe('role_not_runnable');
    expect(archived.reasonCode).toBe('role_archived');

    f.catalog.roles.set(ROLE_B, {
      roleId: ROLE_B,
      revision: 7,
      archived: false,
      runnable: false,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_B,
      instructions: 'ROLE_B_INSTRUCTIONS'
    });
    const notRunnable = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '88888888-8888-4888-8888-888888888888',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(notRunnable.code).toBe('role_not_runnable');
    expect(notRunnable.reasonCode).toBe('role_not_runnable');
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);
    expect((await f.service.read(f.chatId)).roleId).toBe(ROLE_A);
  });

  it('refuses an unconfirmed or different Runtime installation', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const original = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...original, runtimeId: undefined });
    const unconfirmed = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '99999999-9999-4999-8999-999999999999',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(unconfirmed.code).toBe('runtime_incompatible');

    f.catalog.roles.set(ROLE_B, { ...original, runtimeId: OTHER_RUNTIME_ID });
    const different = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(different.code).toBe('runtime_incompatible');
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);
  });

  it('refuses missing and archived chats and stale revisions', async () => {
    const f = await fixture();
    const missing = await errorOf(
      f.service.switchRole('12121212-1212-4212-8212-121212121212', {
        operationId: '13131313-1313-4313-8313-131313131313',
        expectedRevision: 1,
        roleId: ROLE_B
      })
    );
    expect(missing.code).toBe('chat_not_found');

    const before = await f.service.read(f.chatId);
    const stale = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '14141414-1414-4414-8414-141414141414',
        expectedRevision: before.revision + 1,
        roleId: ROLE_B
      })
    );
    expect(stale.code).toBe('revision_conflict');

    await f.service.archive(f.chatId, { expectedRevision: before.revision });
    const archived = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '15151515-1515-4515-8515-151515151515',
        expectedRevision: before.revision + 1,
        roleId: ROLE_B
      })
    );
    expect(archived.code).toBe('chat_archived');
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('refuses a paused queue before any control check', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const stopped = await f.service.stop(f.chatId, {
      operationId: '16161616-1616-4616-8616-161616161616'
    });
    expect(['accepted', 'stopped']).toContain(stopped.status);
    const stoppedChat = await f.service.read(f.chatId);
    const paused = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '17171717-1717-4717-8717-171717171717',
        expectedRevision: stoppedChat.revision,
        roleId: ROLE_B
      })
    );
    expect(paused.code).toBe('queue_paused');
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('refuses a held current input before the switch transaction', async () => {
    const f = await fixture();
    f.runtime.startHold = hold();
    await f.service.submit(f.chatId, {
      inputId: '18181818-1818-4818-8818-181818181818',
      kind: 'message',
      text: 'held'
    });
    await waitFor(() => f.runtime.starts.length === 1);
    const chat = await f.service.read(f.chatId);
    expect(chat.currentInputId).toBe('18181818-1818-4818-8818-181818181818');
    expect(chat.roleId).toBe(ROLE_A);
    const busy = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '19191919-1919-4919-8919-191919191919',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(busy.code).toBe('chat_busy');
    expect(busy.reasonCode).toBe('chat_busy');
    f.runtime.startHold!.release();
    await waitFor(async () => (await f.service.read(f.chatId)).currentExecutionId !== undefined);
  });

  it('refuses a pending queue, an unknown input and open controls', async () => {
    const f = await fixture();
    insertInput(f.db, f.chatId, { inputId: '20202020-2020-4020-8020-202020202020', status: 'pending' });
    let chat = await f.service.read(f.chatId);
    const queued = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '21212121-2121-4121-8121-212121212121',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(queued.code).toBe('chat_busy');
    expect(queued.reasonCode).toBe('queue_not_empty');
    f.db.db.prepare('DELETE FROM chat_inputs WHERE input_id = ?').run('20202020-2020-4020-8020-202020202020');

    insertInput(f.db, f.chatId, { inputId: '23232323-2323-4323-8323-232323232323', status: 'unknown' });
    chat = await f.service.read(f.chatId);
    const unknown = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '24242424-2424-4424-8424-242424242424',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(unknown.reasonCode).toBe('unknown_pending');
    f.db.db.prepare('DELETE FROM chat_inputs WHERE input_id = ?').run('23232323-2323-4323-8323-232323232323');

    insertControl(f.db, f.chatId, {
      operationId: '25252525-2525-4525-8525-252525252525',
      kind: 'approval',
      status: 'accepted'
    });
    chat = await f.service.read(f.chatId);
    const controlled = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '26262626-2626-4626-8626-262626262626',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(controlled.reasonCode).toBe('control_pending');
    f.db.db.prepare("DELETE FROM chat_controls WHERE operation_id = ?").run('25252525-2525-4525-8525-252525252525');

    insertInput(f.db, f.chatId, {
      inputId: '27272727-2727-4727-8727-272727272727',
      status: 'succeeded',
      priorityOperationId: '28282828-2828-4828-8828-282828282828'
    });
    chat = await f.service.read(f.chatId);
    const priority = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '29292929-2929-4929-8929-292929292929',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(priority.reasonCode).toBe('control_pending');
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('refuses a chat with a native reference or a possible earlier message dispatch', async () => {
    const f = await fixture();
    f.db.db
      .prepare('UPDATE chat_chats SET native_session_ref_json = ? WHERE chat_id = ?')
      .run(JSON.stringify({ runtimeId: RUNTIME_ID, sessionId: 'ses_persisted' }), f.chatId);
    let chat = await f.service.read(f.chatId);
    const native = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '2a2a2a2a-2a2a-4a2a-8a2a-2a2a2a2a2a2a',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(native.code).toBe('chat_busy');
    expect(native.reasonCode).toBe('role_switch_session_unverified');

    f.db.db
      .prepare('UPDATE chat_chats SET native_session_ref_json = NULL WHERE chat_id = ?')
      .run(f.chatId);
    insertInput(f.db, f.chatId, {
      inputId: '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b',
      status: 'rejected',
      operationId: '2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c',
      executionId: '2d2d2d2d-2d2d-4d2d-8d2d-2d2d2d2d2d2d'
    });
    chat = await f.service.read(f.chatId);
    const dispatched = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '2e2e2e2e-2e2e-4e2e-8e2e-2e2e2e2e2e2e',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(dispatched.reasonCode).toBe('role_switch_session_unverified');
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('refuses a switch while the same facade is preparing an image input', async () => {
    const f = await fixture({ imageHold: true });
    const attachmentId = await stagePng(
      f.service,
      f.chatId,
      '2f2f2f2f-2f2f-4f2f-8f2f-2f2f2f2f2f2f'
    );
    const pending = f.service.submit(f.chatId, {
      inputId: '30303030-3030-4030-8030-303030303030',
      kind: 'message',
      text: 'image pending',
      attachmentIds: [attachmentId]
    });
    await f.imageHold!.entered;
    const chat = await f.service.read(f.chatId);
    const inFlight = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '31313131-3131-4131-8131-313131313131',
        expectedRevision: chat.revision,
        roleId: ROLE_B
      })
    );
    expect(inFlight.code).toBe('chat_busy');
    expect(inFlight.reasonCode).toBe('input_in_flight');
    f.imageHold!.release('supported');
    await pending;
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('rejects a late submit from a second facade after A to B and after A to B to A', async () => {
    for (const rounds of [1, 2] as const) {
      const f = await fixture({ imageHold: true });
      const other = openFacade(f);
      const attachmentId = await stagePng(
        f.service,
        f.chatId,
        rounds === 1 ? '32323232-3232-4232-8232-323232323232' : '33333333-3333-4333-8333-333333333334'
      );
      const late = f.service.submit(f.chatId, {
        inputId: rounds === 1 ? '34343434-3434-4434-8434-343434343434' : '35353535-3535-4535-8535-353535353535',
        kind: 'message',
        text: 'late image',
        attachmentIds: [attachmentId]
      });
      await f.imageHold!.entered;
      const before = await other.read(f.chatId);
      const first = await other.switchRole(f.chatId, {
        operationId: rounds === 1 ? '36363636-3636-4636-8636-363636363636' : '37373737-3737-4737-8737-373737373737',
        expectedRevision: before.revision,
        roleId: ROLE_B
      });
      expect(first.status).toBe('accepted');
      if (rounds === 2) {
        const afterFirst = await other.read(f.chatId);
        const back = await other.switchRole(f.chatId, {
          operationId: '38383838-3838-4838-8838-383838383838',
          expectedRevision: afterFirst.revision,
          roleId: ROLE_A
        });
        expect(back.status).toBe('accepted');
      }
      f.imageHold!.release('supported');
      const rejected = await errorOf(late);
      expect(rejected.code).toBe('chat_busy');
      expect(rejected.reasonCode).toBe('role_switched');
      expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE input_id = ?', rounds === 1 ? '34343434-3434-4434-8434-343434343434' : '35353535-3535-4535-8535-353535353535')).toBe(0);
      expect(switchCount(f.db, f.chatId)).toBe(rounds);
      await other.close();
    }
  });

  it('returns the durable winner when a late PNG submit loses the image race', async () => {
    const f = await fixture({ imageHold: true });
    const other = makeService(f.db, f.catalog, f.runtime, f.workspace, f.root);
    const attachmentId = await stagePng(f.service, f.chatId, '60606060-6060-4060-8060-606060606060');
    const inputId = '61616161-6161-4161-8161-616161616161';
    const late = f.service
      .submit(f.chatId, {
        inputId,
        kind: 'message',
        text: 'late png winner',
        attachmentIds: [attachmentId]
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await f.imageHold!.entered;
    const before = await other.read(f.chatId);
    await other.switchRole(f.chatId, {
      operationId: '62626262-6262-4262-8262-626262626262',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const winner = await other.submit(f.chatId, {
      inputId,
      kind: 'message',
      text: 'late png winner',
      attachmentIds: [attachmentId]
    });
    expect(winner.status).toBe('accepted');
    f.imageHold!.release('supported');
    const lateResult = await late;
    expect(lateResult.ok).toBe(true);
    if (!lateResult.ok) throw lateResult.error;
    expect(lateResult.value.status).toBe('duplicate');
    expect(
      count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE chat_id = ? AND input_id = ?', f.chatId, inputId)
    ).toBe(1);
  });

  it('refuses a switch when the module closes during the Catalog await', async () => {
    const f = await fixture();
    f.catalog.resolveHold = hold();
    const before = await f.service.read(f.chatId);
    const pending = f.service.switchRole(f.chatId, {
      operationId: '39393939-3939-4939-8939-393939393939',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    await f.catalog.resolveHold.entered;
    await f.service.close();
    f.catalog.resolveHold.release();
    const closed = await errorOf(pending);
    expect(closed.code).toBe('chat_closed');
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);
    expect(f.catalog.getRoleCalls.length).toBeGreaterThan(0);
  });

  it('checks close before touching a released database during the Catalog await', async () => {
    const f = await fixture();
    f.catalog.resolveHold = hold();
    const before = await f.service.read(f.chatId);
    const pending = f.service.switchRole(f.chatId, {
      operationId: '67676767-6767-4767-8767-676767676767',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const pendingError = errorOf(pending);
    await f.catalog.resolveHold.entered;
    await f.service.close();
    f.db.close();
    f.catalog.resolveHold.release();
    const closed = await pendingError;
    expect(closed.code).toBe('chat_closed');
  });

  it('rolls back the chat, control and record on a transaction failure and replays the same id', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    f.db.db.exec(`
      CREATE TRIGGER fail_role_switch_record
      BEFORE INSERT ON chat_records
      WHEN NEW.kind = 'chat.role_switched'
      BEGIN
        SELECT RAISE(ABORT, 'forced role switch failure');
      END;
    `);
    const request = {
      operationId: '3a3a3a3a-3a3a-4a3a-8a3a-3a3a3a3a3a3a',
      expectedRevision: before.revision,
      roleId: ROLE_B
    };
    const failed = await errorOf(f.service.switchRole(f.chatId, request));
    expect(failed.code).toBe('chat_unavailable');
    expect(failed.reasonCode).toBe('role_switch_failed');
    expect((await f.service.read(f.chatId)).roleId).toBe(ROLE_A);
    expect((await f.service.read(f.chatId)).revision).toBe(before.revision);
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);
    f.db.db.exec('DROP TRIGGER fail_role_switch_record');
    const retried = await f.service.switchRole(f.chatId, request);
    expect(retried).toMatchObject({ status: 'accepted', revision: before.revision + 1 });
    expect(switchCount(f.db, f.chatId)).toBe(1);
    expect(switchRecords(f.db, f.chatId)).toBe(1);
  });

  it('conflicts on reused operation ids across kinds, chats and old hashes', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const commandId = '3b3b3b3b-3b3b-4b3b-8b3b-3b3b3b3b3b3b';
    await f.service.runLocalCommand(f.chatId, { commandId, text: '/status' });
    const otherKind = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: commandId,
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(otherKind.code).toBe('operation_conflict');

    const accepted = await f.service.switchRole(f.chatId, {
      operationId: '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    expect(accepted.status).toBe('accepted');
    const otherTarget = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c',
        expectedRevision: before.revision,
        roleId: ROLE_A
      })
    );
    expect(otherTarget.code).toBe('operation_conflict');

    const second = await f.service.create({ roleId: ROLE_A, directory: f.directory });
    const otherChat = await errorOf(
      f.service.switchRole(second.chatId, {
        operationId: '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c',
        expectedRevision: second.revision,
        roleId: ROLE_B
      })
    );
    expect(otherChat.code).toBe('operation_conflict');

    f.db.db
      .prepare(
        `INSERT INTO chat_controls
         (operation_id, chat_id, kind, request_hash, status, created_at, updated_at)
         VALUES (?, ?, 'role_switch', 'legacy-hash', 'accepted', ?, ?)`
      )
      .run('3d3d3d3d-3d3d-4d3d-8d3d-3d3d3d3d3d3d', f.chatId, 'now', 'now');
    const legacy = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '3d3d3d3d-3d3d-4d3d-8d3d-3d3d3d3d3d3d',
        expectedRevision: before.revision,
        roleId: ROLE_A
      })
    );
    expect(legacy.code).toBe('operation_conflict');
    expect(switchCount(f.db, f.chatId)).toBe(2);
  });

  it('serializes a same-id race to one accepted and one duplicate and a different-id race to one revision conflict', async () => {
    const same = await fixture();
    const before = await same.service.read(same.chatId);
    const request = {
      operationId: '3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e',
      expectedRevision: before.revision,
      roleId: ROLE_B
    };
    const sameResults = await Promise.all([
      same.service.switchRole(same.chatId, request),
      same.service.switchRole(same.chatId, request)
    ]);
    expect(sameResults.map((result) => result.status).sort()).toEqual(['accepted', 'duplicate']);
    expect(switchCount(same.db, same.chatId)).toBe(1);
    expect(switchRecords(same.db, same.chatId)).toBe(1);
    expect((await same.service.read(same.chatId)).revision).toBe(before.revision + 1);

    const different = await fixture();
    const differentBefore = await different.service.read(different.chatId);
    const results = await Promise.allSettled([
      different.service.switchRole(different.chatId, {
        operationId: '3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f',
        expectedRevision: differentBefore.revision,
        roleId: ROLE_B
      }),
      different.service.switchRole(different.chatId, {
        operationId: '40404040-4040-4040-8040-404040404040',
        expectedRevision: differentBefore.revision,
        roleId: ROLE_B
      })
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ChatModuleError);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe('revision_conflict');
    expect(switchCount(different.db, different.chatId)).toBe(1);
    expect(switchRecords(different.db, different.chatId)).toBe(1);
  });

  it('clears a pure busy candidate and leaves an unknown attribution unrebound', async () => {
    const busy = await fixture();
    busy.runtime.outcomes.push('busy');
    await busy.service.submit(busy.chatId, {
      inputId: '41414141-4141-4141-8141-414141414141',
      kind: 'message',
      text: 'busy'
    });
    await waitFor(async () => (await busy.service.readInput(busy.chatId, '41414141-4141-4141-8141-414141414141')).status === 'pending');
    const busyInput = await busy.service.readInput(busy.chatId, '41414141-4141-4141-8141-414141414141');
    expect(busyInput.responsibleRole).toBeUndefined();
    const busyColumns = busy.db.db
      .prepare('SELECT responsible_role_id, responsible_role_revision, responsible_runtime_id FROM chat_inputs WHERE input_id = ?')
      .get('41414141-4141-4141-8141-414141414141') as Record<string, unknown>;
    expect(busyColumns).toEqual({
      responsible_role_id: null,
      responsible_role_revision: null,
      responsible_runtime_id: null
    });

    const unknown = await fixture();
    unknown.runtime.outcomes.push('unknown');
    await unknown.service.submit(unknown.chatId, {
      inputId: '42424242-4242-4242-8242-424242424242',
      kind: 'message',
      text: 'unknown'
    });
    await waitFor(async () => (await unknown.service.readInput(unknown.chatId, '42424242-4242-4242-8242-424242424242')).status === 'unknown');
    const before = await unknown.service.readInput(unknown.chatId, '42424242-4242-4242-8242-424242424242');
    expect(before.responsibleRole).toEqual({ roleId: ROLE_A, roleRevision: 3, runtimeId: RUNTIME_ID });
    const role = unknown.catalog.roles.get(ROLE_A)!;
    unknown.catalog.roles.set(ROLE_A, { ...role, revision: 99, instructions: 'CHANGED_INSTRUCTIONS' });
    await unknown.service.reconcile(unknown.chatId).catch(() => undefined);
    const after = await unknown.service.readInput(unknown.chatId, '42424242-4242-4242-8242-424242424242');
    expect(after.responsibleRole).toEqual(before.responsibleRole);
  });

  it('does not silently dispatch after an unreadable stored role switch', async () => {
    const f = await fixture();
    insertControl(f.db, f.chatId, {
      operationId: '4c4c4c4c-4c4c-4c4c-8c4c-4c4c4c4c4c4c',
      kind: 'role_switch',
      status: 'accepted',
      requestHash: 'legacy-hash'
    });
    await f.service.submit(f.chatId, {
      inputId: '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d',
      kind: 'message',
      text: 'unreadable switch'
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d')).status === 'rejected');
    const input = await f.service.readInput(f.chatId, '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d');
    expect(input.reasonCode).toBe('role_runtime_changed');
    expect(input.responsibleRole).toBeUndefined();
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('rechecks a submit that starts during the Catalog wait and rejects the switch', async () => {
    const f = await fixture({ imageHold: true });
    const attachmentId = await stagePng(f.service, f.chatId, '50505050-5050-4050-8050-505050505050');
    const before = await f.service.read(f.chatId);
    f.catalog.resolveHold = hold();
    const switching = f.service.switchRole(f.chatId, {
      operationId: '51515151-5151-4151-8151-515151515151',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const switchingError = errorOf(switching);
    await f.catalog.resolveHold.entered;
    const submitting = f.service.submit(f.chatId, {
      inputId: '52525252-5252-4252-8252-525252525252',
      kind: 'message',
      text: 'started during switch',
      attachmentIds: [attachmentId]
    });
    // submit registers its preparing entry synchronously before its first
    // await; release the shared Catalog hold so the switch can recheck it.
    f.catalog.resolveHold.release();
    await f.imageHold!.entered;
    const rejected = await switchingError;
    expect(rejected.code).toBe('chat_busy');
    expect(rejected.reasonCode).toBe('input_in_flight');
    expect(switchCount(f.db, f.chatId)).toBe(0);
    expect(switchRecords(f.db, f.chatId)).toBe(0);
    f.imageHold!.release('supported');
    await submitting;
    expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE input_id = ?', '52525252-5252-4252-8252-525252525252')).toBe(1);
  });

  it('stops applying the first-turn installation gate after a session exists', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '53535353-5353-4353-8353-535353535353',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    await f.service.submit(f.chatId, {
      inputId: '54545454-5454-4454-8454-545454545454',
      kind: 'message',
      text: 'first B turn'
    });
    await waitFor(() => f.runtime.starts.length === 1);
    await waitFor(async () => (await f.service.read(f.chatId)).nativeSessionRef !== undefined);
    const first = await f.service.read(f.chatId);
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, runtimeId: OTHER_RUNTIME_ID });
    await f.service.submit(f.chatId, {
      inputId: '55555555-5555-4555-8555-555555555555',
      kind: 'message',
      text: 'second B turn'
    });
    await waitFor(() => f.runtime.starts.length === 2);
    expect(f.runtime.starts[1]!.nativeSessionRef).toEqual(first.nativeSessionRef);
    const second = await f.service.readInput(f.chatId, '55555555-5555-4555-8555-555555555555');
    expect(second.reasonCode).not.toBe('role_runtime_changed');
  });

  it('allows a switch after a pure busy input is withdrawn', async () => {
    const f = await fixture();
    f.runtime.outcomes.push('busy');
    await f.service.submit(f.chatId, {
      inputId: '56565656-5656-4656-8656-565656565656',
      kind: 'message',
      text: 'busy then withdrawn'
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '56565656-5656-4656-8656-565656565656')).status === 'pending');
    const pending = await f.service.readInput(f.chatId, '56565656-5656-4656-8656-565656565656');
    await f.service.withdraw(f.chatId, pending.inputId, { expectedRevision: pending.revision });
    const startsBeforeSwitch = f.runtime.starts.length;
    const chat = await f.service.read(f.chatId);
    const receipt = await f.service.switchRole(f.chatId, {
      operationId: '57575757-5757-4757-8757-575757575757',
      expectedRevision: chat.revision,
      roleId: ROLE_B
    });
    expect(receipt.status).toBe('accepted');
    expect(f.runtime.starts).toHaveLength(startsBeforeSwitch);
    const withdrawn = await f.service.readInput(f.chatId, pending.inputId);
    expect(withdrawn.status).toBe('withdrawn');
    expect((await f.service.read(f.chatId)).roleId).toBe(ROLE_B);
  });

  it('returns the committed winner when a same-id loser gets a Catalog failure', async () => {
    const f = await fixture();
    const secondCatalog = new FakeCatalog();
    for (const [roleId, role] of f.catalog.roles) secondCatalog.roles.set(roleId, role);
    const other = openFacadeWith(f, secondCatalog);
    const before = await f.service.read(f.chatId);
    const request = {
      operationId: '58585858-5858-4858-8858-585858585858',
      expectedRevision: before.revision,
      roleId: ROLE_B
    };
    f.catalog.resolveHold = hold();
    const losing = f.service.switchRole(f.chatId, request);
    await f.catalog.resolveHold.entered;
    const winning = await other.switchRole(f.chatId, request);
    expect(winning.status).toBe('accepted');
    f.catalog.rejectResolve = true;
    f.catalog.resolveHold.release();
    const loser = await losing;
    expect(loser.status).toBe('duplicate');
    expect(loser.revision).toBe(winning.revision);
    expect(switchCount(f.db, f.chatId)).toBe(1);
    expect(switchRecords(f.db, f.chatId)).toBe(1);
  });

  it('returns a persisted same-id input before the role-change guard on a late replay', async () => {
    const f = await fixture();
    f.db.db.prepare('UPDATE chat_chats SET queue_paused = 1 WHERE chat_id = ?').run(f.chatId);
    const inputId = '59595959-5959-4959-8959-595959595959';
    await f.service.submit(f.chatId, { inputId, kind: 'message', text: 'withdraw then replay' });
    const pending = await f.service.readInput(f.chatId, inputId);
    await f.service.withdraw(f.chatId, inputId, { expectedRevision: pending.revision });
    f.db.db.prepare('UPDATE chat_chats SET queue_paused = 0 WHERE chat_id = ?').run(f.chatId);
    const chat = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a',
      expectedRevision: chat.revision,
      roleId: ROLE_B
    });
    const replay = await f.service.submit(f.chatId, {
      inputId,
      kind: 'message',
      text: 'withdraw then replay'
    });
    expect(replay.status).toBe('duplicate');
    expect(switchCount(f.db, f.chatId)).toBe(1);
  });

  it('rejects a stored switch receipt that does not match its binding and drops extra fields', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const request = {
      operationId: '5b5b5b5b-5b5b-4b5b-8b5b-5b5b5b5b5b5b',
      expectedRevision: before.revision,
      roleId: ROLE_B
    };
    await f.service.switchRole(f.chatId, request);
    const row = f.db.db
      .prepare('SELECT receipt_json FROM chat_controls WHERE operation_id = ?')
      .get(request.operationId) as { receipt_json: string };
    const valid = JSON.parse(row.receipt_json) as Record<string, unknown>;
    f.db.db
      .prepare('UPDATE chat_controls SET receipt_json = ? WHERE operation_id = ?')
      .run(JSON.stringify({ ...valid, toRoleId: ROLE_A }), request.operationId);
    const mismatch = await errorOf(f.service.switchRole(f.chatId, request));
    expect(mismatch.code).toBe('operation_conflict');
    f.db.db
      .prepare('UPDATE chat_controls SET receipt_json = ? WHERE operation_id = ?')
      .run(JSON.stringify({ ...valid, leak: 'must not escape' }), request.operationId);
    const replay = await f.service.switchRole(f.chatId, request);
    expect(replay.status).toBe('duplicate');
    expect(replay).not.toHaveProperty('leak');
    expect(Object.keys(replay).sort()).toEqual([
      'chatId', 'fromRoleId', 'operationId', 'revision', 'runtimeId', 'status',
      'targetRoleRevision', 'toRoleId'
    ]);
  });

  it('classifies a missing or unverified installation before other not-runnable reasons', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const original = f.catalog.roles.get(ROLE_B)!;
    const request = (operationId: string) => ({
      operationId,
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    f.catalog.roles.set(ROLE_B, {
      ...original,
      runnable: false,
      missing: ['runtime-unverified'],
      runtimeId: undefined
    });
    const unverified = await errorOf(
      f.service.switchRole(f.chatId, request('5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c'))
    );
    expect(unverified.code).toBe('runtime_incompatible');
    f.catalog.roles.set(ROLE_B, {
      ...original,
      runnable: false,
      missing: ['runtime-not-registered']
    });
    const unregistered = await errorOf(
      f.service.switchRole(f.chatId, request('5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d'))
    );
    expect(unregistered.code).toBe('runtime_incompatible');
    f.catalog.roles.set(ROLE_B, { ...original, runnable: false, missing: ['model'] });
    const modelOnly = await errorOf(
      f.service.switchRole(f.chatId, request('5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e'))
    );
    expect(modelOnly.code).toBe('role_not_runnable');
    const source = f.catalog.roles.get(ROLE_A)!;
    f.catalog.roles.set(ROLE_A, { ...source, missing: ['runtime-unverified'] });
    f.catalog.roles.set(ROLE_B, original);
    const sourceMissing = await errorOf(
      f.service.switchRole(f.chatId, request('5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f5f'))
    );
    expect(sourceMissing.code).toBe('runtime_incompatible');
    expect(switchCount(f.db, f.chatId)).toBe(0);
  });

  it('rejects the first dispatch when the latest switch receipt is bound to another control row', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '63636363-6363-4363-8363-636363636363',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const row = f.db.db
      .prepare("SELECT receipt_json FROM chat_controls WHERE operation_id = ?")
      .get('63636363-6363-4363-8363-636363636363') as { receipt_json: string };
    const receipt = JSON.parse(row.receipt_json) as Record<string, unknown>;
    f.db.db
      .prepare('UPDATE chat_controls SET receipt_json = ? WHERE operation_id = ?')
      .run(
        JSON.stringify({
          ...receipt,
          operationId: '64646464-6464-4464-8464-646464646464',
          chatId: '65656565-6565-4565-8565-656565656565',
          runtimeId: OTHER_RUNTIME_ID
        }),
        '63636363-6363-4363-8363-636363636363'
      );
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, runtimeId: OTHER_RUNTIME_ID });
    await f.service.submit(f.chatId, {
      inputId: '66666666-6666-4666-8666-666666666666',
      kind: 'message',
      text: 'binding mismatch gate'
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '66666666-6666-4666-8666-666666666666')).status === 'rejected');
    const input = await f.service.readInput(f.chatId, '66666666-6666-4666-8666-666666666666');
    expect(input.reasonCode).toBe('role_runtime_changed');
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('classifies a different installation before a model failure on switch and first dispatch', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    const original = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, {
      ...original,
      runtimeId: OTHER_RUNTIME_ID,
      runnable: false,
      missing: ['model']
    });
    const switchMismatch = await errorOf(
      f.service.switchRole(f.chatId, {
        operationId: '68686868-6868-4868-8868-686868686868',
        expectedRevision: before.revision,
        roleId: ROLE_B
      })
    );
    expect(switchMismatch.code).toBe('runtime_incompatible');
    f.catalog.roles.set(ROLE_B, original);
    const chat = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '69696969-6969-4969-8969-696969696969',
      expectedRevision: chat.revision,
      roleId: ROLE_B
    });
    f.catalog.roles.set(ROLE_B, {
      ...original,
      runtimeId: OTHER_RUNTIME_ID,
      runnable: false,
      missing: ['model']
    });
    await f.service.submit(f.chatId, {
      inputId: '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a',
      kind: 'message',
      text: 'runtime and model drift'
    });
    await waitFor(async () => (await f.service.readInput(f.chatId, '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a')).status === 'rejected');
    const input = await f.service.readInput(f.chatId, '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a');
    expect(input.reasonCode).toBe('role_runtime_changed');
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('returns the durable winner for a held PNG with a nonempty override', async () => {
    const f = await fixture({ imageHold: true });
    const other = makeService(f.db, f.catalog, f.runtime, f.workspace, f.root);
    const attachmentId = await stagePng(f.service, f.chatId, '70707070-7070-4070-8070-707070707070');
    const initial = await f.service.read(f.chatId);
    await f.service.updateSettings(f.chatId, {
      expectedRevision: initial.revision,
      model: MODEL,
      thinking: { variant: 'high' }
    });
    const before = await f.service.read(f.chatId);
    const inputId = '71717171-7171-4171-8171-717171717171';
    const late = f.service
      .submit(f.chatId, {
        inputId,
        kind: 'message',
        text: 'override png winner',
        attachmentIds: [attachmentId]
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await f.imageHold!.entered;
    await other.switchRole(f.chatId, {
      operationId: '72727272-7272-4272-8272-727272727272',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const winner = await other.submit(f.chatId, {
      inputId,
      kind: 'message',
      text: 'override png winner',
      attachmentIds: [attachmentId]
    });
    expect(winner.status).toBe('accepted');
    f.imageHold!.release('supported');
    const lateResult = await late;
    expect(lateResult.ok).toBe(true);
    if (!lateResult.ok) throw lateResult.error;
    expect(lateResult.value.status).toBe('duplicate');
    expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE input_id = ?', inputId)).toBe(1);
    expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_input_attachments WHERE input_id = ?', inputId)).toBe(1);
    expect(count(f.db, "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'input.submitted'", f.chatId)).toBe(1);
    await waitFor(() => f.runtime.starts.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.runtime.starts).toHaveLength(1);
  });

  it('returns input_conflict for a dirty same-id winner during PNG preparation', async () => {
    const f = await fixture({ imageHold: true });
    const other = makeService(f.db, f.catalog, f.runtime, f.workspace, f.root);
    const attachmentId = await stagePng(f.service, f.chatId, '73737373-7373-4373-8373-737373737373');
    const initial = await f.service.read(f.chatId);
    await f.service.updateSettings(f.chatId, {
      expectedRevision: initial.revision,
      thinking: { variant: 'high' }
    });
    const before = await f.service.read(f.chatId);
    const inputId = '74747474-7474-4474-8474-747474747474';
    const late = f.service
      .submit(f.chatId, {
        inputId,
        kind: 'message',
        text: 'clean png body',
        attachmentIds: [attachmentId]
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await f.imageHold!.entered;
    await other.switchRole(f.chatId, {
      operationId: '75757575-7575-4575-8575-757575757575',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const winner = await other.submit(f.chatId, {
      inputId,
      kind: 'message',
      text: 'different png body'
    });
    expect(winner.status).toBe('accepted');
    f.imageHold!.release('supported');
    const lateResult = await late;
    expect(lateResult.ok).toBe(false);
    if (lateResult.ok) throw new Error('expected input_conflict');
    expect(lateResult.error).toBeInstanceOf(ChatModuleError);
    expect((lateResult.error as ChatModuleError).code).toBe('input_conflict');
    expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE input_id = ?', inputId)).toBe(1);
  });

  it('keeps the PNG preparation error when no durable winner exists', async () => {
    const f = await fixture({ imageHold: true });
    const other = makeService(f.db, f.catalog, f.runtime, f.workspace, f.root);
    const attachmentId = await stagePng(f.service, f.chatId, '76767676-7676-4676-8676-767676767676');
    const initial = await f.service.read(f.chatId);
    await f.service.updateSettings(f.chatId, {
      expectedRevision: initial.revision,
      model: MODEL
    });
    const before = await f.service.read(f.chatId);
    const inputId = '77777777-7777-4777-8777-777777777777';
    const late = f.service
      .submit(f.chatId, {
        inputId,
        kind: 'message',
        text: 'no winner png',
        attachmentIds: [attachmentId]
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await f.imageHold!.entered;
    await other.switchRole(f.chatId, {
      operationId: '78787878-7878-4878-8878-787878787878',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    f.imageHold!.release('supported');
    const lateResult = await late;
    expect(lateResult.ok).toBe(false);
    if (lateResult.ok) throw new Error('expected attachment_image_unsupported');
    expect((lateResult.error as ChatModuleError).reasonCode).toBe('attachment_image_unsupported');
    expect(count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE input_id = ?', inputId)).toBe(0);
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('returns chat_closed without a database read after close during PNG preparation', async () => {
    const f = await fixture({ imageHold: true });
    const attachmentId = await stagePng(f.service, f.chatId, '79797979-7979-4979-8979-797979797979');
    const inputId = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a';
    const late = f.service
      .submit(f.chatId, {
        inputId,
        kind: 'message',
        text: 'closed png',
        attachmentIds: [attachmentId]
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await f.imageHold!.entered;
    await f.service.close();
    f.db.close();
    f.imageHold!.release('supported');
    const lateResult = await late;
    expect(lateResult.ok).toBe(false);
    if (lateResult.ok) throw new Error('expected chat_closed');
    expect((lateResult.error as ChatModuleError).code).toBe('chat_closed');
  });

  it('keeps role_runtime_changed when its rejection record insert fails', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, runtimeId: OTHER_RUNTIME_ID });
    f.db.db.exec(`
      CREATE TRIGGER fail_role_runtime_record
      BEFORE INSERT ON chat_records
      WHEN NEW.kind = 'input.rejected' AND NEW.data_json LIKE '%role_runtime_changed%'
      BEGIN
        SELECT RAISE(ABORT, 'forced role runtime record failure');
      END;
    `);
    const inputId = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
    await f.service.submit(f.chatId, { inputId, kind: 'message', text: 'record failure' });
    await waitFor(async () => (await f.service.readInput(f.chatId, inputId)).status === 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const input = await f.service.readInput(f.chatId, inputId);
    expect(input.reasonCode).toBe('role_runtime_changed');
    const revision = f.db.db
      .prepare('SELECT revision FROM chat_inputs WHERE input_id = ?')
      .get(inputId) as { revision: number };
    expect(revision.revision).toBe(3);
    const chat = await f.service.read(f.chatId);
    expect(chat.queuePaused).toBe(true);
    expect(chat.currentInputId).toBeUndefined();
    expect(chat.currentExecutionId).toBeUndefined();
    expect(f.runtime.starts).toHaveLength(0);
    expect(count(f.db, "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'input.rejected' AND data_json LIKE '%role_runtime_changed%'", f.chatId)).toBe(0);
    expect(count(f.db, "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'input.rejected' AND data_json LIKE '%chat_not_runnable%'", f.chatId)).toBe(0);
    f.db.db.exec('DROP TRIGGER fail_role_runtime_record');
  });

  it('writes one role_runtime_changed rejection record on the normal path', async () => {
    const f = await fixture();
    const before = await f.service.read(f.chatId);
    await f.service.switchRole(f.chatId, {
      operationId: '7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d',
      expectedRevision: before.revision,
      roleId: ROLE_B
    });
    const role = f.catalog.roles.get(ROLE_B)!;
    f.catalog.roles.set(ROLE_B, { ...role, runtimeId: OTHER_RUNTIME_ID });
    const inputId = '7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e';
    await f.service.submit(f.chatId, { inputId, kind: 'message', text: 'record control' });
    await waitFor(async () => (await f.service.readInput(f.chatId, inputId)).status === 'rejected');
    const input = await f.service.readInput(f.chatId, inputId);
    expect(input.reasonCode).toBe('role_runtime_changed');
    const revision = f.db.db
      .prepare('SELECT revision FROM chat_inputs WHERE input_id = ?')
      .get(inputId) as { revision: number };
    expect(revision.revision).toBe(3);
    expect(count(f.db, "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'input.rejected' AND data_json LIKE '%role_runtime_changed%'", f.chatId)).toBe(1);
    expect(count(f.db, "SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ? AND kind = 'input.rejected' AND data_json LIKE '%chat_not_runnable%'", f.chatId)).toBe(0);
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('returns chat_archived for a durable same-id winner after the chat is archived', async () => {
    const f = await fixture();
    const heldCatalog = new FakeCatalog();
    for (const [roleId, role] of f.catalog.roles) heldCatalog.roles.set(roleId, role);
    heldCatalog.resolveHold = hold();
    heldCatalog.resolveRunnable = false;
    const first = makeService(f.db, heldCatalog, f.runtime, f.workspace, f.root);
    const second = makeService(f.db, f.catalog, f.runtime, f.workspace, f.root);
    const chat = await first.create({ roleId: ROLE_A, directory: f.directory, title: 'archive closure' });
    const attachmentId = await stagePng(first, chat.chatId, '80808080-8080-4080-8080-808080808080');
    const body = {
      inputId: '81818181-8181-4181-8181-818181818181',
      kind: 'message' as const,
      text: 'same archive request',
      attachmentIds: [attachmentId]
    };
    const late = first.submit(chat.chatId, body).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
    await heldCatalog.resolveHold.entered;
    const beforeSwitch = await second.read(chat.chatId);
    await second.switchRole(chat.chatId, {
      operationId: '82828282-8282-4282-8282-828282828282',
      expectedRevision: beforeSwitch.revision,
      roleId: ROLE_B
    });
    await second.stop(chat.chatId, { operationId: '83838383-8383-4383-8383-838383838383' });
    const winner = await second.submit(chat.chatId, body);
    expect(winner.status).toBe('accepted');
    const archived = await second.archive(chat.chatId, {
      expectedRevision: (await second.read(chat.chatId)).revision
    });
    expect(archived.status).toBe('archived');
    const counts = () => ({
      inputs: count(f.db, 'SELECT COUNT(*) AS value FROM chat_inputs WHERE chat_id = ?', chat.chatId),
      records: count(f.db, 'SELECT COUNT(*) AS value FROM chat_records WHERE chat_id = ?', chat.chatId)
    });
    const before = counts();
    heldCatalog.resolveHold.release();
    const lateResult = await late;
    const lateCode = lateResult.ok
      ? lateResult.value.status
      : lateResult.error instanceof ChatModuleError
        ? lateResult.error.code
        : 'unexpected';
    expect(lateCode).toBe('chat_archived');
    const replay = await second.submit(chat.chatId, body).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
    expect(replay.ok).toBe(false);
    if (replay.ok) throw new Error('expected archived replay refusal');
    expect((replay.error as ChatModuleError).code).toBe('chat_archived');
    expect(counts()).toEqual(before);
    expect(before.inputs).toBe(1);
    expect(f.runtime.starts).toHaveLength(0);
  });

  it('keeps pre-0008 rows without attribution and preserves old receipts after upgrade', async () => {
    const root = temporaryDirectory();
    const oldMigrations = chatMigrations.slice(0, 7);
    const firstDb = openChatDb(path.join(root, 'upgrade'), oldMigrations);
    const catalog = new FakeCatalog();
    catalog.roles.set(ROLE_A, {
      roleId: ROLE_A,
      revision: 3,
      archived: false,
      runnable: true,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_A,
      instructions: 'ROLE_A_INSTRUCTIONS'
    });
    catalog.roles.set(ROLE_B, {
      roleId: ROLE_B,
      revision: 7,
      archived: false,
      runnable: true,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_B,
      instructions: 'ROLE_B_INSTRUCTIONS'
    });
    const runtime = new FakeRuntime();
    const oldService = makeService(firstDb, catalog, runtime, root, root);
    const chat = await oldService.create({ roleId: ROLE_A, directory: root, title: 'upgrade' });
    const commandId = '43434343-4343-4343-8343-434343434343';
    const oldReceipt = await oldService.runLocalCommand(chat.chatId, { commandId, text: '/status' });
    insertInput(firstDb, chat.chatId, {
      inputId: '44444444-4444-4444-8444-444444444444',
      status: 'succeeded',
      executionId: '45454545-4545-4545-8545-454545454545'
    });
    await oldService.close();
    firstDb.close();
    DATABASES.splice(DATABASES.indexOf(firstDb), 1);

    const upgradedDb = openChatDb(path.join(root, 'upgrade'));
    const upgraded = makeService(upgradedDb, catalog, runtime, root, root);
    const columns = upgradedDb.db
      .prepare('PRAGMA table_info(chat_inputs)')
      .all()
      .map((row) => (row as { name: string }).name);
    expect(columns).toEqual(
      expect.arrayContaining([
        'responsible_role_id',
        'responsible_role_revision',
        'responsible_runtime_id'
      ])
    );
    const row = upgradedDb.db
      .prepare('SELECT responsible_role_id, responsible_role_revision, responsible_runtime_id FROM chat_inputs WHERE input_id = ?')
      .get('44444444-4444-4444-8444-444444444444') as Record<string, unknown>;
    expect(row).toEqual({
      responsible_role_id: null,
      responsible_role_revision: null,
      responsible_runtime_id: null
    });
    const oldInput = await upgraded.readInput(chat.chatId, '44444444-4444-4444-8444-444444444444');
    expect(oldInput.responsibleRole).toBeUndefined();
    const replay = await upgraded.runLocalCommand(chat.chatId, { commandId, text: '/status' });
    expect(replay.status).toBe('duplicate');
    expect(replay.record).toEqual(oldReceipt.record);
  });
});
