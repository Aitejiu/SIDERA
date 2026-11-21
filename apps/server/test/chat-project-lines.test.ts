import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  ChatModuleError,
  chatMigrations,
  createChatModule,
  type ChatDatabase,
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

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_ID = '33333333-3333-4333-8333-333333333333';
const MODEL = { providerId: 'fake', modelId: 'fake-model' };
const temporaryDirectories: string[] = [];

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly workspace: string;
  readonly chatDirectory: string;
  readonly database: DatabaseHandle;
  readonly runtime: FakeRuntime;
  readonly service: ChatService;
  readonly chatId: string;
}

class FakeRuntime implements ChatRuntimePort {
  readonly starts: RuntimeExecutionRequest[] = [];
  readonly gates: Array<() => void> = [];
  holdNext = false;

  holdNextStart(): void {
    this.holdNext = true;
  }

  releaseNextStart(): void {
    this.gates.shift()?.();
    this.holdNext = false;
  }

  releaseAll(): void {
    while (this.gates.length > 0) this.gates.shift()?.();
    this.holdNext = false;
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.starts.push(request);
    if (this.holdNext) {
      this.holdNext = false;
      await new Promise<void>((resolve) => this.gates.push(resolve));
    }
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'rejected',
      reasonCode: 'test_rejected'
    };
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'unknown',
      reasonCode: 'test_unknown'
    };
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    throw new Error(`No execution ${executionId}`);
  }

  async events(_executionId: Uuid, afterSequence: number): Promise<ExecutionEventPage> {
    return { events: [], nextSequence: afterSequence, hasMore: false };
  }

  async interrupt(_executionId: Uuid, operationId: Uuid) {
    return { operationId, status: 'accepted' as const };
  }

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.observe(executionId);
  }
}

const fakeCatalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Project Reader',
      description: '',
      instructions: 'read selected lines',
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
        instructions: ['read selected lines'],
        skills: [],
        mcp: []
      },
      configHash: 'test-config',
      fieldSources: {},
      runnable: true,
      missing: []
    };
  }
} as unknown as CatalogService;

function makeFixture(
  options: {
    readonly directory?: string | undefined;
    readonly roots?: readonly string[];
  } = {}
): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-project-lines-'));
  temporaryDirectories.push(root);
  const project = path.join(root, 'project');
  const workspace = path.join(root, 'workspace');
  const chatDirectory = path.join(project, 'chat');
  mkdirSync(path.join(project, 'chat', 'src'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const database = openDatabase({
    dataDir: path.join(root, 'db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const runtime = new FakeRuntime();
  const service = createChatModule({
    database: database.db as unknown as ChatDatabase,
    catalog: fakeCatalog,
    runtime,
    defaultWorkspaceDirectory: workspace,
    ...(options.roots === undefined ? { projectRoots: [project] } : { projectRoots: options.roots }),
    pollIntervalMs: 20,
    now: () => '2026-11-22T00:00:00.000Z'
  }).service;
  return {
    root,
    project,
    workspace,
    chatDirectory,
    database,
    runtime,
    service,
    chatId: ''
  };
}

async function readyFixture(
  options: {
    readonly directory?: string | undefined;
    readonly roots?: readonly string[];
  } = {}
): Promise<Fixture> {
  const fixture = makeFixture(options);
  const directory =
    options.directory === undefined ? fixture.chatDirectory : options.directory;
  const chat = await fixture.service.create({
    roleId: ROLE_ID,
    ...(directory === undefined ? {} : { directory })
  });
  return { ...fixture, chatId: chat.chatId };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function close(fixture: Fixture): Promise<void> {
  fixture.runtime.releaseAll();
  await fixture.service.close();
  fixture.database.close();
}

describe('W10 A1 project text references', () => {
  it('delivers only the selected lines from the authorized chat directory', async () => {
    const fixture = await readyFixture();
    writeFileSync(
      path.join(fixture.chatDirectory, 'src', 'app.ts'),
      'first line\nSECOND MARKER\nTHIRD MARKER\nfourth line\n'
    );
    try {
      const receipt = await fixture.service.submit(fixture.chatId, {
        inputId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: 'message',
        text: '看看这两行',
        projectRefs: [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 3 }]
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(() => fixture.runtime.starts.length === 1);

      const sent = fixture.runtime.starts[0]!.input.text;
      expect(sent).toContain('看看这两行');
      expect(sent).toContain('src/app.ts');
      expect(sent).toContain('lines="2-3"');
      expect(sent).toContain('SECOND MARKER\nTHIRD MARKER\n');
      expect(sent).not.toContain('first line');
      expect(sent).not.toContain('fourth line');
      expect(fixture.runtime.starts[0]!.workspaceDirectory).toBe(fixture.chatDirectory);

      const view = await fixture.service.readInput(
        fixture.chatId,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      );
      expect(view.text).toBe('看看这两行');
      expect(view.projectRefs).toEqual([
        {
          relativePath: 'src/app.ts',
          lineStart: 2,
          lineEnd: 3,
          bytes: Buffer.byteLength('SECOND MARKER\nTHIRD MARKER\n'),
          sha256: createHash('sha256')
            .update('SECOND MARKER\nTHIRD MARKER\n')
            .digest('hex')
        }
      ]);
      expect(await fixture.service.projectContext(fixture.chatId)).toEqual({
        authorized: true
      });
    } finally {
      await close(fixture);
    }
  });

  it('returns the original receipt without re-reading after the file is removed', async () => {
    const fixture = await readyFixture();
    const file = path.join(fixture.chatDirectory, 'src', 'app.ts');
    writeFileSync(file, 'one\ntwo\nthree\n');
    try {
      const request = {
        inputId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kind: 'message' as const,
        text: 'replay',
        projectRefs: [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 2 }]
      };
      const first = await fixture.service.submit(fixture.chatId, request);
      expect(first.status).toBe('accepted');
      await waitFor(() => fixture.runtime.starts.length === 1);
      const sent = fixture.runtime.starts[0]!.input.text;

      rmSync(file);
      const duplicate = await fixture.service.submit(fixture.chatId, request);
      expect(duplicate.status).toBe('duplicate');
      expect(duplicate.input?.projectRefs?.[0]).toMatchObject({
        relativePath: 'src/app.ts',
        lineStart: 2,
        lineEnd: 2
      });
      expect(fixture.runtime.starts).toHaveLength(1);

      await expect(
        fixture.service.submit(fixture.chatId, {
          ...request,
          projectRefs: [{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 1 }]
        })
      ).rejects.toMatchObject({ reasonCode: 'input_conflict' });
      expect(fixture.runtime.starts).toHaveLength(1);
      expect(sent).toContain('two\n');
    } finally {
      await close(fixture);
    }
  });

  it('does not collapse an explicit empty reference list into the legacy text identity', async () => {
    const fixture = await readyFixture();
    try {
      await fixture.service.submit(fixture.chatId, {
        inputId: '26262626-2626-4626-8626-262626262626',
        kind: 'message',
        text: 'same text'
      });
      await waitFor(() => fixture.runtime.starts.length === 1);
      await expect(
        fixture.service.submit(fixture.chatId, {
          inputId: '26262626-2626-4626-8626-262626262626',
          kind: 'message',
          text: 'same text',
          projectRefs: []
        })
      ).rejects.toMatchObject({ reasonCode: 'input_conflict' });
      expect(fixture.runtime.starts).toHaveLength(1);
    } finally {
      await close(fixture);
    }
  });

  it('reads the same relative path in another chat directory independently', async () => {
    const fixture = await readyFixture();
    const chatA = path.join(fixture.project, 'a');
    const chatB = path.join(fixture.project, 'b');
    mkdirSync(chatA, { recursive: true });
    mkdirSync(chatB, { recursive: true });
    writeFileSync(path.join(chatA, 'same.txt'), 'A ONLY\n');
    writeFileSync(path.join(chatB, 'same.txt'), 'B ONLY\n');
    const a = await fixture.service.create({ roleId: ROLE_ID, directory: chatA });
    const b = await fixture.service.create({ roleId: ROLE_ID, directory: chatB });
    try {
      await fixture.service.submit(a.chatId, {
        inputId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        kind: 'message',
        text: 'A',
        projectRefs: [{ relativePath: 'same.txt' }]
      });
      await fixture.service.submit(b.chatId, {
        inputId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        kind: 'message',
        text: 'B',
        projectRefs: [{ relativePath: 'same.txt' }]
      });
      await waitFor(() => fixture.runtime.starts.length === 2);
      const sent = fixture.runtime.starts.map((start) => start.input.text);
      expect(sent.some((text) => text.includes('A ONLY') && !text.includes('B ONLY'))).toBe(true);
      expect(sent.some((text) => text.includes('B ONLY') && !text.includes('A ONLY'))).toBe(true);
      expect((await fixture.service.inputs(a.chatId)).map((input) => input.text)).toEqual(['A']);
      expect((await fixture.service.inputs(b.chatId)).map((input) => input.text)).toEqual(['B']);
    } finally {
      await close(fixture);
    }
  });

  it('does not turn a replaced authorized root into a new read permission', async () => {
    const fixture = await readyFixture();
    const outside = path.join(fixture.root, 'outside-root');
    mkdirSync(path.join(outside, 'chat'), { recursive: true });
    writeFileSync(path.join(outside, 'chat', 'sample.txt'), 'OUTSIDE\n');
    try {
      rmSync(fixture.project, { recursive: true, force: true });
      symlinkSync(outside, fixture.project, 'dir');
      expect(await fixture.service.projectContext(fixture.chatId)).toEqual({
        authorized: false,
        reasonCode: 'project_not_authorized'
      });
      await expect(
        fixture.service.submit(fixture.chatId, {
          inputId: '32323232-3232-4232-8232-323232323232',
          kind: 'message',
          text: 'no drift',
          projectRefs: [{ relativePath: 'sample.txt' }]
        })
      ).rejects.toMatchObject({ reasonCode: 'project_not_authorized' });
      expect(await fixture.service.inputs(fixture.chatId)).toHaveLength(0);
      expect(fixture.runtime.starts).toHaveLength(0);
    } finally {
      await close(fixture);
    }
  });

  it('rejects a submit whose files finish reading after the module closes', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'close-gate.txt'), 'CLOSED\n');
    try {
      const submission = fixture.service.submit(fixture.chatId, {
        inputId: '33333333-3333-4333-8333-333333333333',
        kind: 'message',
        text: 'closed during read',
        projectRefs: [{ relativePath: 'close-gate.txt' }]
      });
      await fixture.service.close();
      await expect(submission).rejects.toMatchObject({
        code: 'chat_closed',
        reasonCode: 'chat_closed'
      });
      const count = fixture.database.db
        .prepare('SELECT COUNT(*) AS n FROM chat_inputs WHERE chat_id = ?')
        .get(fixture.chatId) as { n: number };
      expect(count.n).toBe(0);
      expect(fixture.runtime.starts).toHaveLength(0);
    } finally {
      await close(fixture);
    }
  });

  it('rejects a pending edit whose files finish reading after the module closes', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'first.txt'), 'FIRST\n');
    writeFileSync(path.join(fixture.chatDirectory, 'edit-close.txt'), 'EDIT\n');
    try {
      await fixture.service.submit(fixture.chatId, {
        inputId: '34343434-3434-4434-8434-343434343434',
        kind: 'message',
        text: 'pause'
      });
      await waitFor(async () => {
        const view = await fixture.service.readInput(
          fixture.chatId,
          '34343434-3434-4434-8434-343434343434'
        );
        return view.status === 'rejected';
      });
      await fixture.service.submit(fixture.chatId, {
        inputId: '35353535-3535-4535-8535-353535353535',
        kind: 'message',
        text: 'pending',
        projectRefs: [{ relativePath: 'first.txt' }]
      });
      const pending = await fixture.service.readInput(
        fixture.chatId,
        '35353535-3535-4535-8535-353535353535'
      );
      const editing = fixture.service.editPending(fixture.chatId, pending.inputId, {
        expectedRevision: pending.revision,
        text: 'closed edit',
        projectRefs: [{ relativePath: 'edit-close.txt' }]
      });
      await fixture.service.close();
      await expect(editing).rejects.toMatchObject({
        code: 'chat_closed',
        reasonCode: 'chat_closed'
      });
      const row = fixture.database.db
        .prepare('SELECT text, revision FROM chat_inputs WHERE input_id = ?')
        .get(pending.inputId) as { text: string; revision: number };
      expect(row).toEqual({ text: 'pending', revision: pending.revision });
    } finally {
      await close(fixture);
    }
  });

  it('rejects unauthorized chats before reading any project file', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'workbench-outside-'));
    temporaryDirectories.push(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
    const fixture = await readyFixture({ directory: outside });
    try {
      expect(await fixture.service.projectContext(fixture.chatId)).toEqual({
        authorized: false,
        reasonCode: 'project_not_authorized'
      });
      await expect(
        fixture.service.submit(fixture.chatId, {
          inputId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          kind: 'message',
          text: 'no',
          projectRefs: [{ relativePath: 'secret.txt' }]
        })
      ).rejects.toMatchObject({ reasonCode: 'project_not_authorized' });
      expect(await fixture.service.inputs(fixture.chatId)).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fixture.runtime.starts).toHaveLength(0);
    } finally {
      await close(fixture);
    }
  });

  it('rejects out-of-root links, directories, binary files, and invalid ranges without dispatch', async () => {
    const fixture = await readyFixture();
    const outside = path.join(fixture.root, 'outside.txt');
    writeFileSync(outside, 'OUTSIDE');
    symlinkSync(outside, path.join(fixture.chatDirectory, 'link.txt'));
    mkdirSync(path.join(fixture.chatDirectory, 'folder'));
    execFileSync('mkfifo', [path.join(fixture.chatDirectory, 'pipe')]);
    writeFileSync(path.join(fixture.chatDirectory, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(path.join(fixture.chatDirectory, 'lines.txt'), 'one\ntwo\n');
    try {
      const base = {
        kind: 'message' as const,
        text: 'bad'
      };
      const cases = [
        { relativePath: 'link.txt' },
        { relativePath: 'folder' },
        { relativePath: 'pipe' },
        { relativePath: 'binary.bin' },
        { relativePath: 'lines.txt', lineStart: 3, lineEnd: 3 },
        { relativePath: '../outside.txt' }
      ];
      for (const [index, projectRef] of cases.entries()) {
        const rejection = await Promise.race([
          fixture.service
            .submit(fixture.chatId, {
              ...base,
              inputId: `ffffffff-ffff-4fff-8fff-fffffffffff${index}`,
              projectRefs: [projectRef]
            })
            .then(
              () => 'accepted',
              (error: unknown) => error
            ),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000))
        ]);
        expect(rejection).toBeInstanceOf(ChatModuleError);
      }
      expect(await fixture.service.inputs(fixture.chatId)).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fixture.runtime.starts).toHaveLength(0);
    } finally {
      await close(fixture);
    }
  });

  it('preserves empty, whole-file, CRLF, and non-ASCII selections byte for byte', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'empty.txt'), '');
    writeFileSync(path.join(fixture.chatDirectory, 'crlf.txt'), 'a\r\nb\r\n');
    writeFileSync(path.join(fixture.chatDirectory, 'utf8.txt'), '第一行\n第二行\n');
    try {
      await fixture.service.submit(fixture.chatId, {
        inputId: '99999999-9999-4999-8999-999999999999',
        kind: 'message',
        text: 'boundaries',
        projectRefs: [
          { relativePath: 'empty.txt' },
          { relativePath: 'crlf.txt', lineStart: 1, lineEnd: 2 },
          { relativePath: 'utf8.txt', lineStart: 2, lineEnd: 2 }
        ]
      });
      await waitFor(() => fixture.runtime.starts.length === 1);
      const view = await fixture.service.readInput(
        fixture.chatId,
        '99999999-9999-4999-8999-999999999999'
      );
      expect(view.projectRefs).toEqual([
        {
          relativePath: 'empty.txt',
          bytes: 0,
          sha256: createHash('sha256').update('').digest('hex')
        },
        {
          relativePath: 'crlf.txt',
          lineStart: 1,
          lineEnd: 2,
          bytes: 6,
          sha256: createHash('sha256').update('a\r\nb\r\n').digest('hex')
        },
        {
          relativePath: 'utf8.txt',
          lineStart: 2,
          lineEnd: 2,
          bytes: Buffer.byteLength('第二行\n'),
          sha256: createHash('sha256').update('第二行\n').digest('hex')
        }
      ]);
      const sent = fixture.runtime.starts[0]!.input.text;
      expect(sent).toContain('a\r\nb\r\n');
      expect(sent).toContain('第二行\n');
      expect(sent).toContain('path="empty.txt"');
    } finally {
      await close(fixture);
    }
  });

  it('rejects prompt and selection budgets without creating an input', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'huge-lines.txt'), 'x'.repeat(100_001));
    writeFileSync(path.join(fixture.chatDirectory, 'under-source.txt'), 'y'.repeat(200_000));
    writeFileSync(path.join(fixture.chatDirectory, 'over-source.txt'), 'z'.repeat(2 * 1024 * 1024 + 1));
    writeFileSync(path.join(fixture.chatDirectory, 'total-a.txt'), 'a'.repeat(200_000));
    writeFileSync(path.join(fixture.chatDirectory, 'total-b.txt'), 'b'.repeat(70_000));
    try {
      const submit = (inputId: string, text: string, projectRefs: readonly unknown[]) =>
        fixture.service.submit(fixture.chatId, {
          inputId,
          kind: 'message',
          text,
          projectRefs: projectRefs as never
        });

      await expect(
        submit('12121212-1212-4212-8212-121212121212', 'tiny', [
          { relativePath: 'huge-lines.txt' }
        ])
      ).rejects.toMatchObject({ reasonCode: 'prompt_too_large' });
      await expect(
        submit('13131313-1313-4313-8313-131313131313', 't'.repeat(1_500), [
          { relativePath: 'under-source.txt' }
        ])
      ).rejects.toMatchObject({ reasonCode: 'prompt_too_large' });
      await expect(
        submit('14141414-1414-4414-8414-141414141414', 'tiny', [
          { relativePath: 'over-source.txt' }
        ])
      ).rejects.toMatchObject({ reasonCode: 'project_ref_too_large' });
      await expect(
        submit('15151515-1515-4515-8515-151515151515', 'tiny', [
          { relativePath: 'total-a.txt' },
          { relativePath: 'total-b.txt' }
        ])
      ).rejects.toMatchObject({ reasonCode: 'project_ref_total_too_large' });
      await expect(
        submit(
          '16161616-1616-4616-8616-161616161616',
          'tiny',
          Array.from({ length: 21 }, (_, index) => ({
            relativePath: `file-${index}.txt`
          }))
        )
      ).rejects.toMatchObject({ reasonCode: 'project_ref_invalid' });

      expect(await fixture.service.inputs(fixture.chatId)).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fixture.runtime.starts).toHaveLength(0);
    } finally {
      await close(fixture);
    }
  });

  it('applies pending edits and preserves or explicitly removes the snapshot', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'selected.txt'), 'one\ntwo\n');
    try {
      fixture.runtime.holdNextStart();
      await fixture.service.submit(fixture.chatId, {
        inputId: '17171717-1717-4717-8717-171717171717',
        kind: 'message',
        text: 'first'
      });
      await waitFor(() => fixture.runtime.starts.length === 1);

      await fixture.service.submit(fixture.chatId, {
        inputId: '18181818-1818-4818-8818-181818181818',
        kind: 'message',
        text: 'before',
        projectRefs: [{ relativePath: 'selected.txt', lineStart: 2, lineEnd: 2 }]
      });
      const pending = await fixture.service.readInput(
        fixture.chatId,
        '18181818-1818-4818-8818-181818181818'
      );
      const kept = await fixture.service.editPending(
        fixture.chatId,
        pending.inputId,
        { expectedRevision: pending.revision, text: 'after text only' }
      );
      expect(kept.text).toBe('after text only');
      expect(kept.projectRefs).toEqual(pending.projectRefs);

      fixture.runtime.releaseNextStart();
      await waitFor(async () => {
        const first = await fixture.service.readInput(
          fixture.chatId,
          '17171717-1717-4717-8717-171717171717'
        );
        return first.status === 'rejected';
      });
      await fixture.service.resumeQueue(fixture.chatId);
      await waitFor(() => fixture.runtime.starts.length === 2);
      const second = fixture.runtime.starts[1]!.input.text;
      expect(second).toContain('after text only');
      expect(second).toContain('two\n');
      expect(second).not.toContain('one\n');

      await fixture.service.submit(fixture.chatId, {
        inputId: '25252525-2525-4525-8525-252525252525',
        kind: 'message',
        text: 'withdraw me',
        projectRefs: [{ relativePath: 'selected.txt', lineStart: 1, lineEnd: 1 }]
      });
      const withdrawn = await fixture.service.readInput(
        fixture.chatId,
        '25252525-2525-4525-8525-252525252525'
      );
      expect(withdrawn.projectRefs).toHaveLength(1);
      const removed = await fixture.service.withdraw(fixture.chatId, withdrawn.inputId, {
        expectedRevision: withdrawn.revision
      });
      expect(removed.status).toBe('withdrawn');
      expect(removed.projectRefs).toHaveLength(1);
      await waitFor(() => fixture.runtime.starts.length === 2);
      expect(fixture.runtime.starts.map((start) => start.input.text).join('\n')).not.toContain(
        'withdraw me'
      );
    } finally {
      await close(fixture);
    }
  });

  it('removes references only when an edit explicitly sends an empty array', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'selected.txt'), 'ONE\n');
    try {
      fixture.runtime.holdNextStart();
      await fixture.service.submit(fixture.chatId, {
        inputId: '19191919-1919-4919-8919-191919191919',
        kind: 'message',
        text: 'blocker'
      });
      await waitFor(() => fixture.runtime.starts.length === 1);
      await fixture.service.submit(fixture.chatId, {
        inputId: '20202020-2020-4020-8020-202020202020',
        kind: 'message',
        text: 'with refs',
        projectRefs: [{ relativePath: 'selected.txt' }]
      });
      const pending = await fixture.service.readInput(
        fixture.chatId,
        '20202020-2020-4020-8020-202020202020'
      );
      const removed = await fixture.service.editPending(
        fixture.chatId,
        pending.inputId,
        { expectedRevision: pending.revision, text: 'plain again', projectRefs: [] }
      );
      expect(removed.projectRefs).toBeUndefined();
      expect(removed.text).toBe('plain again');

      fixture.runtime.releaseNextStart();
      await waitFor(async () => {
        const first = await fixture.service.readInput(
          fixture.chatId,
          '19191919-1919-4919-8919-191919191919'
        );
        return first.status === 'rejected';
      });
      await fixture.service.resumeQueue(fixture.chatId);
      await waitFor(() => fixture.runtime.starts.length === 2);
      const second = fixture.runtime.starts[1]!.input.text;
      expect(second).toBe('plain again');
    } finally {
      await close(fixture);
    }
  });

  it('signals an in-flight original instead of a durable 404 while its files are read', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'gate.txt'), 'GATED\n');
    const inputId = '28282828-2828-4828-8828-282828282828';
    const request = {
      inputId,
      kind: 'message' as const,
      text: 'in flight',
      projectRefs: [{ relativePath: 'gate.txt', lineStart: 1, lineEnd: 1 }]
    };
    try {
      // submit registers the in-flight acceptance before its first awaited
      // filesystem call, so these calls observe the same event-loop turn.
      const submission = fixture.service.submit(fixture.chatId, request);
      await expect(
        fixture.service.readInput(fixture.chatId, inputId)
      ).rejects.toMatchObject({ code: 'input_conflict', reasonCode: 'input_in_flight' });
      await expect(
        fixture.service.submit(fixture.chatId, request)
      ).rejects.toMatchObject({ reasonCode: 'input_in_flight' });
      expect(fixture.runtime.starts).toHaveLength(0);

      await expect(submission).resolves.toMatchObject({ status: 'accepted' });
      await waitFor(() => fixture.runtime.starts.length === 1);
      const view = await fixture.service.readInput(fixture.chatId, inputId);
      expect(view.projectRefs).toHaveLength(1);
      expect(fixture.runtime.starts).toHaveLength(1);
    } finally {
      await close(fixture);
    }
  });

  it('rejects a submit that was reading while its chat became archived', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'archive-gate.txt'), 'ARCHIVE GATED\n');
    const chat = await fixture.service.read(fixture.chatId);
    try {
      const submission = fixture.service.submit(fixture.chatId, {
        inputId: '29292929-2929-4929-8929-292929292929',
        kind: 'message',
        text: 'archived during read',
        projectRefs: [{ relativePath: 'archive-gate.txt' }]
      });
      // The archive write occurs before the pending filesystem read resumes.
      await fixture.service.archive(fixture.chatId, {
        expectedRevision: chat.revision
      });
      await expect(submission).rejects.toMatchObject({
        code: 'chat_archived',
        reasonCode: 'chat_archived'
      });
      expect(await fixture.service.inputs(fixture.chatId)).toHaveLength(0);
      expect(fixture.runtime.starts).toHaveLength(0);
      await expect(
        fixture.service.readInput(fixture.chatId, '29292929-2929-4929-8929-292929292929')
      ).rejects.toMatchObject({ reasonCode: 'input_not_found' });
    } finally {
      await close(fixture);
    }
  });

  it('does not edit a pending input after its chat is archived during the read', async () => {
    const fixture = await readyFixture();
    writeFileSync(path.join(fixture.chatDirectory, 'first.txt'), 'FIRST\n');
    writeFileSync(path.join(fixture.chatDirectory, 'edit-gate.txt'), 'EDIT GATED\n');
    try {
      await fixture.service.submit(fixture.chatId, {
        inputId: '30303030-3030-4030-8030-303030303030',
        kind: 'message',
        text: 'pause queue'
      });
      await waitFor(async () => {
        const view = await fixture.service.readInput(
          fixture.chatId,
          '30303030-3030-4030-8030-303030303030'
        );
        return view.status === 'rejected';
      });
      await fixture.service.submit(fixture.chatId, {
        inputId: '31313131-3131-4131-8131-313131313131',
        kind: 'message',
        text: 'pending edit',
        projectRefs: [{ relativePath: 'first.txt' }]
      });
      const pending = await fixture.service.readInput(
        fixture.chatId,
        '31313131-3131-4131-8131-313131313131'
      );
      const chat = await fixture.service.read(fixture.chatId);
      const editing = fixture.service.editPending(fixture.chatId, pending.inputId, {
        expectedRevision: pending.revision,
        text: 'changed after archive',
        projectRefs: [{ relativePath: 'edit-gate.txt' }]
      });
      await fixture.service.archive(fixture.chatId, { expectedRevision: chat.revision });
      await expect(editing).rejects.toMatchObject({
        code: 'chat_archived',
        reasonCode: 'chat_archived'
      });
      const unchanged = await fixture.service.readInput(fixture.chatId, pending.inputId);
      expect(unchanged.text).toBe('pending edit');
      expect(unchanged.projectRefs).toEqual(pending.projectRefs);
      expect(unchanged.revision).toBe(pending.revision);
    } finally {
      await close(fixture);
    }
  });

  it('retries with the accepted snapshot and never re-reads the changed file', async () => {
    const fixture = await readyFixture();
    const file = path.join(fixture.chatDirectory, 'retry.txt');
    writeFileSync(file, 'ORIGINAL\n');
    try {
      await fixture.service.submit(fixture.chatId, {
        inputId: '23232323-2323-4323-8323-232323232323',
        kind: 'message',
        text: 'retry me',
        projectRefs: [{ relativePath: 'retry.txt' }]
      });
      await waitFor(async () => {
        const view = await fixture.service.readInput(
          fixture.chatId,
          '23232323-2323-4323-8323-232323232323'
        );
        return view.status === 'rejected';
      });
      const originalText = fixture.runtime.starts[0]!.input.text;
      writeFileSync(file, 'REWRITTEN\n');
      const retried = await fixture.service.retry(
        fixture.chatId,
        '23232323-2323-4323-8323-232323232323',
        { inputId: '24242424-2424-4424-8424-242424242424' }
      );
      expect(retried.status).toBe('accepted');
      expect(retried.input?.projectRefs?.[0]).toMatchObject({
        relativePath: 'retry.txt',
        bytes: Buffer.byteLength('ORIGINAL\n')
      });
      await fixture.service.resumeQueue(fixture.chatId);
      await waitFor(() => fixture.runtime.starts.length === 2);
      expect(fixture.runtime.starts[1]!.input.text).toBe(originalText);
      expect(fixture.runtime.starts[1]!.input.text).toContain('ORIGINAL');
      expect(fixture.runtime.starts[1]!.input.text).not.toContain('REWRITTEN');
    } finally {
      await close(fixture);
    }
  });
});
