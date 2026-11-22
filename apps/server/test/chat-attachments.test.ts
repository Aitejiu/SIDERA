import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  chatMigrations,
  createChatModule,
  MAX_ATTACHMENT_BYTES,
  type ChatDatabase,
  type ChatRuntimePort,
  type ChatService
} from '@workbench/chat';
import { WORKBENCH_CONTRACT_VERSION, type RuntimeExecutionRequest } from '@workbench/runtime';

import { createWorkbenchApp } from '../src/app.js';
import { openDatabase, type DatabaseHandle } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fixture', modelId: 'fixture' };
let effectiveCatalogModel = MODEL;
type CatalogRole = Awaited<ReturnType<CatalogService['getRole']>>;
type CatalogAssignment = Awaited<ReturnType<CatalogService['resolveExecution']>>;
let getRoleHook:
  | ((base: CatalogRole, call: number) => Promise<CatalogRole> | CatalogRole)
  | undefined;
let resolveExecutionHook:
  | ((
      base: CatalogAssignment,
      call: number
    ) => Promise<CatalogAssignment> | CatalogAssignment)
  | undefined;
let getRoleCalls = 0;
let resolveExecutionCalls = 0;
const TEMP: string[] = [];

const attachmentReadGate = vi.hoisted(() => {
  const state: {
    armed: boolean;
    tracking: boolean;
    opens: number;
    reached: (() => void) | undefined;
    release: (() => void) | undefined;
  } = {
    armed: false,
    tracking: false,
    opens: 0,
    reached: undefined,
    release: undefined
  };
  return {
    arm() {
      state.armed = true;
      state.tracking = true;
      state.opens = 0;
      return new Promise<void>((resolve) => {
        state.reached = resolve;
      });
    },
    async beforeOpen() {
      if (state.tracking) state.opens += 1;
      if (!state.armed) return;
      state.armed = false;
      state.reached?.();
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    release() {
      state.release?.();
    },
    finish() {
      state.tracking = false;
      return state.opens;
    }
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await attachmentReadGate.beforeOpen();
      return actual.open(...args);
    }
  };
});

class FakeRuntime implements ChatRuntimePort {
  readonly starts: RuntimeExecutionRequest[] = [];
  async start(request: RuntimeExecutionRequest) {
    this.starts.push(request);
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'rejected' as const,
      reasonCode: 'fixture_rejected'
    };
  }
  async getOperation(operationId: string) {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'unknown' as const,
      reasonCode: 'fixture_unknown'
    };
  }
  async observe(): Promise<never> {
    throw new Error('fixture has no execution');
  }
  async events(_executionId: string, afterSequence: number) {
    return { events: [], nextSequence: afterSequence, hasMore: false };
  }
  async interrupt(_executionId: string, operationId: string) {
    return { operationId, status: 'accepted' as const };
  }
  async reconcile(): Promise<never> {
    throw new Error('fixture has no execution');
  }
}

const catalog = {
  async getRole(reference: { roleId: string }) {
    const base = {
      roleId: reference.roleId,
      name: 'Attachment Reader',
      description: '',
      instructions: 'read content',
      revision: 1,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: [],
      runnable: true
    } as CatalogRole;
    getRoleCalls += 1;
    return getRoleHook === undefined
      ? base
      : await getRoleHook(base, getRoleCalls);
  },
  async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
    const base = {
      role: request.roleRef,
      runtimeId: RUNTIME_ID,
      scopeId: SCOPE_ID,
      settings: {
        roleRevision: request.roleRef.revision,
        scopeId: SCOPE_ID,
        model: effectiveCatalogModel,
        instructions: ['read content'],
        skills: [],
        mcp: []
      },
      configHash: 'attachment-fixture',
      fieldSources: {},
      runnable: true,
      missing: []
    } as CatalogAssignment;
    resolveExecutionCalls += 1;
    return resolveExecutionHook === undefined
      ? base
      : await resolveExecutionHook(base, resolveExecutionCalls);
  }
} as unknown as CatalogService;

interface Fixture {
  readonly root: string;
  readonly attachments: string;
  readonly database: DatabaseHandle;
  readonly runtime: FakeRuntime;
  readonly service: ChatService;
  readonly chatId: string;
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-attachments-'));
  TEMP.push(directory);
  return directory;
}

async function fixture(
  options: {
    readonly imageCapability?: () => Promise<'supported' | 'unsupported' | 'unknown'>;
    readonly getRole?: (
      base: CatalogRole,
      call: number
    ) => Promise<CatalogRole> | CatalogRole;
    readonly resolveExecution?: (
      base: CatalogAssignment,
      call: number
    ) => Promise<CatalogAssignment> | CatalogAssignment;
  } = {}
): Promise<Fixture> {
  effectiveCatalogModel = MODEL;
  getRoleHook = options.getRole;
  resolveExecutionHook = options.resolveExecution;
  getRoleCalls = 0;
  resolveExecutionCalls = 0;
  const root = temporaryDirectory();
  const workspace = path.join(root, 'workspace');
  const attachments = path.join(root, 'attachments');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(attachments, { recursive: true });
  const database = openDatabase({
    dataDir: path.join(root, 'db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const runtime = new FakeRuntime();
  const service = createChatModule({
    database: database.db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: workspace,
    attachmentsDirectory: attachments,
    ...(options.imageCapability === undefined
      ? {}
      : { imageCapability: options.imageCapability }),
    pollIntervalMs: 20
  }).service;
  const chat = await service.create({ roleId: ROLE_ID, directory: workspace });
  return { root, attachments, database, runtime, service, chatId: chat.chatId };
}

async function close(run: Fixture): Promise<void> {
  await run.service.close();
  run.database.close();
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function upload(clientUploadId: string, filename: string, content: Buffer | string) {
  return {
    clientUploadId,
    filename,
    contentType: filename.endsWith('.md')
      ? 'text/markdown; charset=utf-8'
      : 'text/plain; charset=utf-8',
    body: Readable.from([Buffer.isBuffer(content) ? content : Buffer.from(content)])
  };
}

afterEach(() => {
  while (TEMP.length > 0) rmSync(TEMP.pop()!, { recursive: true, force: true });
});

describe('W10 A2a staged attachment content', () => {
  it('streams, hashes, publishes and resolves an upload by original identity', async () => {
    const run = await fixture();
    try {
      const receipt = await run.service.stageAttachment(
        run.chatId,
        upload('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'note.txt', 'actual text\n')
      );
      expect(receipt).toMatchObject({
        chatId: run.chatId,
        filename: 'note.txt',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 12,
        sha256: createHash('sha256').update('actual text\n').digest('hex')
      });
      expect(
        readFileSync(path.join(run.attachments, run.chatId, receipt.attachmentId), 'utf8')
      ).toBe('actual text\n');
      await expect(
        run.service.readAttachment(run.chatId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      ).resolves.toEqual(receipt);

      const duplicate = await run.service.stageAttachment(
        run.chatId,
        upload('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'note.txt', 'actual text\n')
      );
      expect(duplicate.attachmentId).toBe(receipt.attachmentId);
      await expect(
        run.service.stageAttachment(
          run.chatId,
          upload('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'note.txt', 'different bytes')
        )
      ).rejects.toMatchObject({ reasonCode: 'attachment_conflict' });

      const concurrentId = 'abababab-abab-4bab-8bab-abababababab';
      const [left, right] = await Promise.all([
        run.service.stageAttachment(
          run.chatId,
          upload(concurrentId, 'same.txt', 'SAME BYTES\n')
        ),
        run.service.stageAttachment(
          run.chatId,
          upload(concurrentId, 'same.txt', 'SAME BYTES\n')
        )
      ]);
      expect(left.attachmentId).toBe(right.attachmentId);
    } finally {
      await close(run);
    }
  });

  it('reports an in-flight upload without reading a nonexistent receipt', async () => {
    const run = await fixture();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      async function* body() {
        yield Buffer.from('first chunk');
        await gate;
        yield Buffer.from('second chunk');
      }
      const staging = run.service.stageAttachment(run.chatId, {
        clientUploadId: 'acacacac-acac-4cac-8cac-acacacacacac',
        filename: 'slow.txt',
        contentType: 'text/plain; charset=utf-8',
        body: body()
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(
        run.service.readAttachment(run.chatId, 'acacacac-acac-4cac-8cac-acacacacacac')
      ).rejects.toMatchObject({ reasonCode: 'attachment_in_flight' });
      release!();
      await expect(staging).resolves.toMatchObject({ filename: 'slow.txt' });
    } finally {
      release?.();
      await close(run);
    }
  });

  it('reports attachment-only admission as in flight and clears it after success', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('b4b4b4b4-b4b4-44b4-84b4-b4b4b4b4b4b4', 'inflight.txt', 'IN FLIGHT\n')
      );
      const submission = run.service.submit(run.chatId, {
        inputId: 'b5b5b5b5-b5b5-45b5-85b5-b5b5b5b5b5b5',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await expect(
        run.service.readInput(run.chatId, 'b5b5b5b5-b5b5-45b5-85b5-b5b5b5b5b5b5')
      ).rejects.toMatchObject({ reasonCode: 'input_in_flight' });
      await expect(submission).resolves.toMatchObject({ status: 'accepted' });
      await run.service.readInput(run.chatId, 'b5b5b5b5-b5b5-45b5-85b5-b5b5b5b5b5b5');
    } finally {
      await close(run);
    }
  });

  it('passes validated PNG bytes to Runtime with empty text and no placeholder', async () => {
    const run = await fixture({ imageCapability: async () => 'supported' });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('synthetic-image-bytes')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'adadadad-adad-4dad-8dad-adadadadadad',
        filename: 'pixel.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      await run.service.submit(run.chatId, {
        inputId: 'aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await waitFor(() => run.runtime.starts.length === 1);
      const sent = run.runtime.starts[0]!;
      expect(sent.input.text).toBe('');
      expect(sent.input.images).toHaveLength(1);
      expect(Buffer.from(sent.input.images![0]!.data)).toEqual(png);
    } finally {
      await close(run);
    }
  });

  it('rechecks the chat selection after an awaited capability and rejects a stale supported result', async () => {
    let enterCapability: (() => void) | undefined;
    let finishCapability: ((value: 'supported') => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enterCapability = resolve;
    });
    const capability = new Promise<'supported'>((resolve) => {
      finishCapability = resolve;
    });
    const run = await fixture({
      imageCapability: async () => {
        enterCapability?.();
        return await capability;
      }
    });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('stale-race')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'b8b8b8b8-b8b8-48b8-88b8-b8b8b8b8b8b8',
        filename: 'race.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      const submission = run.service.submit(run.chatId, {
        inputId: 'b9b9b9b9-b9b9-49b9-89b9-b9b9b9b9b9b9',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await entered;
      const chat = await run.service.read(run.chatId);
      await run.service.updateSettings(run.chatId, {
        expectedRevision: chat.revision,
        model: { providerId: 'fixture', modelId: 'text-only' }
      });
      finishCapability!('supported');
      await expect(submission).rejects.toMatchObject({
        reasonCode: 'attachment_image_unsupported'
      });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('rejects an inherited role/config model change while capability is held', async () => {
    let enterCapability: (() => void) | undefined;
    let finishCapability: ((value: 'supported') => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enterCapability = resolve;
    });
    const capability = new Promise<'supported'>((resolve) => {
      finishCapability = resolve;
    });
    const run = await fixture({
      imageCapability: async () => {
        enterCapability?.();
        return await capability;
      }
    });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('inherited-race')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'babababa-baba-4aba-8aba-babababababa',
        filename: 'inherited.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      const submission = run.service.submit(run.chatId, {
        inputId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await entered;
      effectiveCatalogModel = { providerId: 'fixture', modelId: 'text-only' };
      finishCapability!('supported');
      await expect(submission).rejects.toMatchObject({
        reasonCode: 'attachment_image_unsupported'
      });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      effectiveCatalogModel = MODEL;
      await close(run);
    }
  });

  it('rejects an inherited model change during a pending image edit without changing the input', async () => {
    let calls = 0;
    let enterCapability: (() => void) | undefined;
    let finishCapability: ((value: 'supported') => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enterCapability = resolve;
    });
    const capability = new Promise<'supported'>((resolve) => {
      finishCapability = resolve;
    });
    const run = await fixture({
      imageCapability: async () => {
        calls += 1;
        if (calls === 1) return 'supported';
        enterCapability?.();
        return await capability;
      }
    });
    try {
      await run.service.submit(run.chatId, {
        inputId: 'bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc',
        kind: 'message',
        text: 'pause'
      });
      await waitFor(async () => {
        const view = await run.service.readInput(
          run.chatId,
          'bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc'
        );
        return view.status === 'rejected';
      });
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('edit-race')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'bdbdbdbd-bdbd-4dbd-8dbd-bdbdbdbdbdbd',
        filename: 'edit-race.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      await run.service.submit(run.chatId, {
        inputId: 'bebebebe-bebe-4ebe-8ebe-bebebebebebe',
        kind: 'message',
        text: 'pending image',
        attachmentIds: [attachment.attachmentId]
      });
      const pending = await run.service.readInput(
        run.chatId,
        'bebebebe-bebe-4ebe-8ebe-bebebebebebe'
      );
      const editing = run.service.editPending(run.chatId, pending.inputId, {
        expectedRevision: pending.revision,
        text: 'edited image text'
      });
      await entered;
      effectiveCatalogModel = { providerId: 'fixture', modelId: 'text-only' };
      finishCapability!('supported');
      await expect(editing).rejects.toMatchObject({
        reasonCode: 'attachment_image_unsupported'
      });
      const unchanged = await run.service.readInput(run.chatId, pending.inputId);
      expect(unchanged.text).toBe('pending image');
      expect(unchanged.attachments).toEqual([attachment]);
    } finally {
      effectiveCatalogModel = MODEL;
      await close(run);
    }
  });

  it('rejects a settings change during the final re-resolve before a submit insert', async () => {
    let enterResolve: (() => void) | undefined;
    let finishResolve: ((value: CatalogAssignment) => void) | undefined;
    let heldAssignment: CatalogAssignment | undefined;
    let resolveCalls = 0;
    const entered = new Promise<void>((resolve) => {
      enterResolve = resolve;
    });
    const run = await fixture({
      imageCapability: async () => 'supported',
      resolveExecution: async (base) => {
        resolveCalls += 1;
        if (resolveCalls !== 2) return base;
        heldAssignment = base;
        enterResolve?.();
        return await new Promise<CatalogAssignment>((resolve) => {
          finishResolve = resolve;
        });
      }
    });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('final-resolve-submit')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'c0c0c0c0-c0c0-40c0-80c0-c0c0c0c0c0c0',
        filename: 'final-submit.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      const submission = run.service.submit(run.chatId, {
        inputId: 'c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await entered;
      const chat = await run.service.read(run.chatId);
      await run.service.updateSettings(run.chatId, {
        expectedRevision: chat.revision,
        model: { providerId: 'fixture', modelId: 'text-only' }
      });
      finishResolve!(heldAssignment!);
      await expect(submission).rejects.toMatchObject({
        reasonCode: 'attachment_image_unsupported'
      });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('rejects a settings change during the final re-resolve before an edit write', async () => {
    let enterResolve: (() => void) | undefined;
    let finishResolve: ((value: CatalogAssignment) => void) | undefined;
    let heldAssignment: CatalogAssignment | undefined;
    let editing = false;
    let editResolveCalls = 0;
    const entered = new Promise<void>((resolve) => {
      enterResolve = resolve;
    });
    const run = await fixture({
      imageCapability: async () => 'supported',
      resolveExecution: async (base) => {
        if (!editing) return base;
        editResolveCalls += 1;
        if (editResolveCalls !== 2) return base;
        heldAssignment = base;
        enterResolve?.();
        return await new Promise<CatalogAssignment>((resolve) => {
          finishResolve = resolve;
        });
      }
    });
    try {
      await run.service.submit(run.chatId, {
        inputId: 'c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2',
        kind: 'message',
        text: 'stop the first turn'
      });
      await waitFor(async () => {
        const view = await run.service.readInput(
          run.chatId,
          'c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2'
        );
        return view.status === 'rejected';
      });
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('final-resolve-edit')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'c3c3c3c3-c3c3-43c3-83c3-c3c3c3c3c3c3',
        filename: 'final-edit.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      await run.service.submit(run.chatId, {
        inputId: 'c4c4c4c4-c4c4-44c4-84c4-c4c4c4c4c4c4',
        kind: 'message',
        text: 'pending image',
        attachmentIds: [attachment.attachmentId]
      });
      const pending = await run.service.readInput(
        run.chatId,
        'c4c4c4c4-c4c4-44c4-84c4-c4c4c4c4c4c4'
      );
      editing = true;
      const editingPromise = run.service.editPending(run.chatId, pending.inputId, {
        expectedRevision: pending.revision,
        text: 'edited image text'
      });
      await entered;
      const chat = await run.service.read(run.chatId);
      await run.service.updateSettings(run.chatId, {
        expectedRevision: chat.revision,
        model: { providerId: 'fixture', modelId: 'text-only' }
      });
      finishResolve!(heldAssignment!);
      await expect(editingPromise).rejects.toMatchObject({
        reasonCode: 'attachment_image_unsupported'
      });
      const unchanged = await run.service.readInput(run.chatId, pending.inputId);
      expect(unchanged.text).toBe('pending image');
      expect(unchanged.attachments).toEqual([attachment]);
    } finally {
      await close(run);
    }
  });

  it('stops after the first held attachment read when the chat is archived', async () => {
    const run = await fixture();
    try {
      const first = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'c5c5c5c5-c5c5-45c5-85c5-c5c5c5c5c5c5',
        filename: 'first.txt',
        contentType: 'text/plain; charset=utf-8',
        body: Readable.from([Buffer.from('first attachment')])
      });
      const second = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'c6c6c6c6-c6c6-46c6-86c6-c6c6c6c6c6c6',
        filename: 'second.txt',
        contentType: 'text/plain; charset=utf-8',
        body: Readable.from([Buffer.from('second attachment')])
      });
      const reached = attachmentReadGate.arm();
      const submission = run.service.submit(run.chatId, {
        inputId: 'c7c7c7c7-c7c7-47c7-87c7-c7c7c7c7c7c7',
        kind: 'message',
        text: 'two reads',
        attachmentIds: [first.attachmentId, second.attachmentId]
      });
      await reached;
      const chat = await run.service.read(run.chatId);
      await run.service.archive(run.chatId, { expectedRevision: chat.revision });
      attachmentReadGate.release();
      await expect(submission).rejects.toMatchObject({ reasonCode: 'chat_archived' });
      expect(attachmentReadGate.finish()).toBe(1);
      expect(await run.service.inputs(run.chatId, { limit: 10 })).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      attachmentReadGate.finish();
      await close(run);
    }
  });

  it('stops before an image capability call when the chat is archived during Catalog', async () => {
    let enterCatalog: (() => void) | undefined;
    let finishCatalog: ((value: CatalogRole) => void) | undefined;
    let heldRole: CatalogRole | undefined;
    const entered = new Promise<void>((resolve) => {
      enterCatalog = resolve;
    });
    const imageCapability = vi.fn(async () => 'supported' as const);
    const run = await fixture({
      imageCapability,
      getRole: async (base, call) => {
        if (call !== 2) return base;
        heldRole = base;
        enterCatalog?.();
        return await new Promise<CatalogRole>((resolve) => {
          finishCatalog = resolve;
        });
      }
    });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('catalog-archive')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'c8c8c8c8-c8c8-48c8-88c8-c8c8c8c8c8c8',
        filename: 'catalog.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      const submission = run.service.submit(run.chatId, {
        inputId: 'c9c9c9c9-c9c9-49c9-89c9-c9c9c9c9c9c9',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await entered;
      const chat = await run.service.read(run.chatId);
      await run.service.archive(run.chatId, { expectedRevision: chat.revision });
      finishCatalog!(heldRole!);
      await expect(submission).rejects.toMatchObject({ reasonCode: 'chat_archived' });
      expect(imageCapability).not.toHaveBeenCalled();
      expect(run.runtime.starts).toHaveLength(0);
      expect(await run.service.inputs(run.chatId, { limit: 10 })).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('rejects a PNG before input creation when the selected capability is unsupported', async () => {
    const run = await fixture({ imageCapability: async () => 'unsupported' });
    try {
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from('unsupported-image')
      ]);
      const attachment = await run.service.stageAttachment(run.chatId, {
        clientUploadId: 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2',
        filename: 'text-only.png',
        contentType: 'image/png',
        body: Readable.from([png])
      });
      await expect(
        run.service.submit(run.chatId, {
          inputId: 'b3b3b3b3-b3b3-43b3-83b3-b3b3b3b3b3b3',
          kind: 'message',
          text: '',
          attachmentIds: [attachment.attachmentId]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_image_unsupported' });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('binds the actual full text into the Runtime prompt and metadata only into the view', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'body.md', '# real body\ncontent\n')
      );
      const receipt = await run.service.submit(run.chatId, {
        inputId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(() => run.runtime.starts.length === 1);
      const prompt = run.runtime.starts[0]!.input.text;
      expect(prompt).toContain('# real body\ncontent\n');
      expect(prompt).toContain('filename="body.md"');
      expect(prompt).toContain('snapshot="submit-time"');
      expect(prompt).not.toContain(run.attachments);
      const view = await run.service.readInput(
        run.chatId,
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      );
      expect(view.text).toBe('');
      expect(view.attachments).toEqual([attachment]);
      expect(JSON.stringify(view)).not.toContain('real body');
    } finally {
      await close(run);
    }
  });

  it('rejects a FIFO replacement without blocking the attachment reader', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6', 'fifo.txt', 'FIFO\n')
      );
      const file = path.join(run.attachments, run.chatId, attachment.attachmentId);
      unlinkSync(file);
      execFileSync('mkfifo', [file]);
      const rejection = await Promise.race([
        run.service
          .submit(run.chatId, {
            inputId: 'b7b7b7b7-b7b7-47b7-87b7-b7b7b7b7b7b7',
            kind: 'message',
            text: '',
            attachmentIds: [attachment.attachmentId]
          })
          .then(
            () => 'accepted',
            (error: unknown) => error
          ),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000))
      ]);
      expect(rejection).toMatchObject({ reasonCode: 'attachment_unavailable' });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('rejects a same-size corrupted file instead of trusting only its length', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('afafafaf-afaf-4faf-8faf-afafafafafaf', 'corrupt.txt', 'AAAA\n')
      );
      const file = path.join(run.attachments, run.chatId, attachment.attachmentId);
      writeFileSync(file, 'BBBB\n');
      expect(statSync(file).size).toBe(attachment.sizeBytes);
      await expect(
        run.service.submit(run.chatId, {
          inputId: 'b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0',
          kind: 'message',
          text: '',
          attachmentIds: [attachment.attachmentId]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_unavailable' });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
      expect(run.runtime.starts).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('replays without re-reading the file and rejects unsupported/binary/oversized content', async () => {
    const run = await fixture();
    try {
      const text = await run.service.stageAttachment(
        run.chatId,
        upload('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'replay.txt', 'REPLAY\n')
      );
      const request = {
        inputId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        kind: 'message' as const,
        text: 'read',
        attachmentIds: [text.attachmentId]
      };
      await run.service.submit(run.chatId, request);
      await waitFor(() => run.runtime.starts.length === 1);
      unlinkSync(path.join(run.attachments, run.chatId, text.attachmentId));
      await expect(run.service.submit(run.chatId, request)).resolves.toMatchObject({
        status: 'duplicate'
      });
      expect(run.runtime.starts).toHaveLength(1);

      const png = await run.service.stageAttachment(
        run.chatId,
        {
          ...upload('ffffffff-ffff-4fff-8fff-ffffffffffff', 'fake.png', Buffer.from('not png')),
          contentType: 'image/png'
        }
      );
      await expect(
        run.service.submit(run.chatId, {
          inputId: '12121212-1212-4212-8212-121212121212',
          kind: 'message',
          text: '',
          attachmentIds: [png.attachmentId]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_unsupported' });

      const binary = await run.service.stageAttachment(
        run.chatId,
        upload('13131313-1313-4313-8313-131313131313', 'binary.txt', Buffer.from([0x41, 0x00]))
      );
      await expect(
        run.service.submit(run.chatId, {
          inputId: '14141414-1414-4414-8414-141414141414',
          kind: 'message',
          text: '',
          attachmentIds: [binary.attachmentId]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_unsupported' });

      const large = await run.service.stageAttachment(
        run.chatId,
        upload(
          '15151515-1515-4515-8515-151515151515',
          'large.txt',
          'x'.repeat(257 * 1024)
        )
      );
      await expect(
        run.service.submit(run.chatId, {
          inputId: '16161616-1616-4616-8616-161616161616',
          kind: 'message',
          text: '',
          attachmentIds: [large.attachmentId]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_total_too_large' });
    } finally {
      await close(run);
    }
  });

  it('enforces per-input count and unique attachment ids before reading bytes', async () => {
    const run = await fixture();
    try {
      await expect(
        run.service.submit(run.chatId, {
          inputId: '17171717-1717-4717-8717-171717171717',
          kind: 'message',
          text: '',
          attachmentIds: Array.from(
            { length: 11 },
            (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
          )
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_too_many' });
      await expect(
        run.service.submit(run.chatId, {
          inputId: '18181818-1818-4818-8818-181818181818',
          kind: 'message',
          text: '',
          attachmentIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000001'
          ]
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_invalid' });
      expect(await run.service.inputs(run.chatId)).toHaveLength(0);
    } finally {
      await close(run);
    }
  });

  it('preserves attachments on text-only edit and removes them only with []', async () => {
    const run = await fixture();
    try {
      await run.service.submit(run.chatId, {
        inputId: '19191919-1919-4919-8919-191919191919',
        kind: 'message',
        text: 'pause'
      });
      await waitFor(async () => {
        const view = await run.service.readInput(
          run.chatId,
          '19191919-1919-4919-8919-191919191919'
        );
        return view.status === 'rejected';
      });
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('20202020-2020-4020-8020-202020202020', 'edit.txt', 'EDIT\n')
      );
      await run.service.submit(run.chatId, {
        inputId: '21212121-2121-4121-8121-212121212121',
        kind: 'message',
        text: 'with attachment',
        attachmentIds: [attachment.attachmentId]
      });
      const pending = await run.service.readInput(
        run.chatId,
        '21212121-2121-4121-8121-212121212121'
      );
      const kept = await run.service.editPending(run.chatId, pending.inputId, {
        expectedRevision: pending.revision,
        text: 'text only edit'
      });
      expect(kept.attachments).toEqual([attachment]);
      const removed = await run.service.editPending(run.chatId, pending.inputId, {
        expectedRevision: kept.revision,
        text: 'text only edit',
        attachmentIds: []
      });
      expect(removed.attachments).toBeUndefined();
    } finally {
      await close(run);
    }
  });

  it('retries with the immutable snapshot after the source file is removed', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('22222222-2222-4222-8222-222222222222', 'retry.txt', 'RETRY\n')
      );
      await run.service.submit(run.chatId, {
        inputId: '23232323-2323-4323-8323-232323232323',
        kind: 'message',
        text: '',
        attachmentIds: [attachment.attachmentId]
      });
      await waitFor(async () => {
        const view = await run.service.readInput(
          run.chatId,
          '23232323-2323-4323-8323-232323232323'
        );
        return view.status === 'rejected';
      });
      const first = run.runtime.starts[0]!.input.text;
      unlinkSync(path.join(run.attachments, run.chatId, attachment.attachmentId));
      await run.service.retry(run.chatId, '23232323-2323-4323-8323-232323232323', {
        inputId: '24242424-2424-4424-8424-242424242424'
      });
      await run.service.resumeQueue(run.chatId);
      await waitFor(() => run.runtime.starts.length === 2);
      expect(run.runtime.starts[1]!.input.text).toBe(first);
      expect(first).toContain('RETRY\n');
    } finally {
      await close(run);
    }
  });

  it('rechecks archive after a paused receive and removes only its temp file', async () => {
    const run = await fixture();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      async function* body() {
        yield Buffer.from('first');
        await gate;
        yield Buffer.from('second');
      }
      const staging = run.service.stageAttachment(run.chatId, {
        clientUploadId: 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1',
        filename: 'archive-during.txt',
        contentType: 'text/plain; charset=utf-8',
        body: body()
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const current = await run.service.read(run.chatId);
      await run.service.archive(run.chatId, { expectedRevision: current.revision });
      release!();
      await expect(staging).rejects.toMatchObject({ reasonCode: 'chat_archived' });
      const tempDirectory = path.join(run.attachments, 'tmp');
      expect(existsSync(tempDirectory) ? readdirSync(tempDirectory) : []).toEqual([]);
      const chatDirectory = path.join(run.attachments, run.chatId);
      expect(existsSync(chatDirectory) ? readdirSync(chatDirectory) : []).toEqual([]);
      await expect(
        run.service.readAttachment(run.chatId, 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1')
      ).rejects.toMatchObject({ reasonCode: 'attachment_not_found' });
    } finally {
      release?.();
      await close(run);
    }
  });

  it('rejects an upload after archive and never exposes another chat attachment', async () => {
    const run = await fixture();
    try {
      const attachment = await run.service.stageAttachment(
        run.chatId,
        upload('25252525-2525-4525-8525-252525252525', 'private.txt', 'PRIVATE\n')
      );
      const other = await run.service.create({
        roleId: ROLE_ID,
        directory: path.join(run.root, 'workspace')
      });
      await expect(
        run.service.readAttachment(other.chatId, '25252525-2525-4525-8525-252525252525')
      ).rejects.toMatchObject({ reasonCode: 'attachment_not_found' });
      expect(attachment.chatId).toBe(run.chatId);
      const current = await run.service.read(run.chatId);
      await run.service.archive(run.chatId, { expectedRevision: current.revision });
      await expect(
        run.service.stageAttachment(
          run.chatId,
          upload('26262626-2626-4626-8626-262626262626', 'late.txt', 'LATE\n')
        )
      ).rejects.toMatchObject({ reasonCode: 'chat_archived' });
    } finally {
      await close(run);
    }
  });

  it('accepts the raw octet upload through the public local guard and binds it by HTTP', async () => {
    const root = temporaryDirectory();
    const starts: RuntimeExecutionRequest[] = [];
    const gateway = {
      async start(request: RuntimeExecutionRequest) {
        starts.push(request);
        return {
          contractVersion: WORKBENCH_CONTRACT_VERSION,
          operationId: request.operationId,
          status: 'rejected' as const,
          reasonCode: 'fixture_rejected'
        };
      }
    };
    const app = await createWorkbenchApp({
      dataDir: path.join(root, 'data'),
      catalogService: catalog,
      runtimeExecutionGateway: gateway as never,
      chatPollIntervalMs: 20
    });
    try {
      const created = await app.app.inject({
        method: 'POST',
        url: '/api/chats',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: { roleId: ROLE_ID, title: 'HTTP attachment' }
      });
      expect(created.statusCode).toBe(201);
      const chatId = created.json().data.chatId as string;
      const clientUploadId = '28282828-2828-4828-8828-282828282828';
      const uploaded = await app.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/attachments`,
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/octet-stream',
          'x-client-upload-id': clientUploadId,
          'x-filename': encodeURIComponent('http note.txt')
        },
        payload: Buffer.from('HTTP ACTUAL CONTENT\n')
      });
      expect(uploaded.statusCode).toBe(201);
      const attachment = uploaded.json().data as {
        attachmentId: string;
        sha256: string;
        sizeBytes: number;
      };
      expect(attachment.sizeBytes).toBe(Buffer.byteLength('HTTP ACTUAL CONTENT\n'));

      const read = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/attachments?clientUploadId=${clientUploadId}`,
        headers: { host: '127.0.0.1' }
      });
      expect(read.statusCode).toBe(200);
      expect(read.json().data.attachmentId).toBe(attachment.attachmentId);

      const submitted = await app.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/inputs`,
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: {
          inputId: '29292929-2929-4929-8929-292929292929',
          kind: 'message',
          text: 'read the file',
          attachmentIds: [attachment.attachmentId]
        }
      });
      expect(submitted.statusCode).toBe(202);
      await waitFor(() => starts.length === 1);
      expect(starts[0]!.input.text).toContain('HTTP ACTUAL CONTENT\n');
      expect(starts[0]!.input.text).toContain('filename="http note.txt"');

      const binaryMessage = await app.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/inputs`,
        headers: { host: '127.0.0.1', 'content-type': 'application/octet-stream' },
        payload: Buffer.from('not json')
      });
      expect(binaryMessage.statusCode).toBe(415);
    } finally {
      await app.close();
    }
  });

  it('does not create a publishable attachment beyond the 100 MiB hard limit', async () => {
    const run = await fixture();
    try {
      const body = Readable.from([Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41)]);
      await expect(
        run.service.stageAttachment(run.chatId, {
          clientUploadId: '27272727-2727-4727-8727-272727272727',
          filename: 'huge.txt',
          contentType: 'text/plain; charset=utf-8',
          body
        })
      ).rejects.toMatchObject({ reasonCode: 'attachment_too_large' });
      const tempDirectory = path.join(run.attachments, 'tmp');
      expect(existsSync(tempDirectory) ? readdirSync(tempDirectory) : []).toEqual([]);
    } finally {
      await close(run);
    }
  });
});
