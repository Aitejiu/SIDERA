import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  ExecutionStartReceipt,
  RuntimeExecutionRequest
} from '@workbench/runtime';
import {
  chatMigrations,
  computeHandoffByteBudget,
  createChatModule,
  extractCompletedChatTurns,
  formatConversationHandoffPrompt,
  selectHandoffTurns,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort
} from '../src/index.js';

const ROLE_A = '11111111-1111-4111-8111-111111111111';
const ROLE_B = '22222222-2222-4222-8222-222222222222';
const RUNTIME_A = '33333333-3333-4333-8333-333333333333';
const RUNTIME_B = '44444444-4444-4444-8444-444444444444';
const SESSION_A = 'native-session-a';
const SESSION_B = 'native-session-b';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function waitFor<T>(read: () => Promise<T> | T, pred: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FixtureOptions {
  readonly replies?: (request: RuntimeExecutionRequest) => string;
  readonly startOverride?: (
    request: RuntimeExecutionRequest,
    callIndex: number
  ) => ExecutionStartReceipt | undefined;
}

async function fixture(options: FixtureOptions = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-agt-m1-chat-'));
  tempDirs.push(root);
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const db = new Database(':memory:');
  dbs.push(db);
  for (const migration of chatMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }

  let roleARuntime = RUNTIME_A;
  let roleAArchived = false;

  const catalog: ChatCatalogPort = {
    async getRole(ref) {
      const isA = ref.roleId === ROLE_A;
      return {
        roleId: ref.roleId,
        name: isA ? 'Role A' : 'Role B',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        archived: isA ? roleAArchived : false,
        resources: [],
        missing: []
      } as Awaited<ReturnType<ChatCatalogPort['getRole']>>;
    },
    async resolveExecution(request) {
      const isA = request.roleRef.roleId === ROLE_A;
      const runtimeId = isA ? roleARuntime : RUNTIME_B;
      const overrides = request.overrides ?? {};
      return {
        role: { roleId: request.roleRef.roleId, revision: 1 },
        runtimeId,
        scopeId: request.roleRef.roleId,
        settings: {
          roleRevision: 1,
          scopeId: request.roleRef.roleId,
          authSource: 'native_current',
          model: overrides.model ?? {
            providerId: isA ? 'openai' : 'anthropic',
            modelId: isA ? 'gpt-5.2' : 'claude-sonnet-4-6'
          },
          ...(overrides.thinking === undefined ? {} : { thinking: overrides.thinking }),
          instructions: [],
          skills: [],
          mcp: []
        },
        configHash: 'cfg',
        fieldSources: { model: overrides.model === undefined ? 'role' : 'chat' },
        runnable: true,
        missing: []
      };
    }
  };

  const calls: RuntimeExecutionRequest[] = [];
  const receipts = new Map<string, ExecutionStartReceipt>();
  const executionInfo = new Map<
    string,
    { readonly runtimeId: string; readonly sessionId: string; readonly reply: string }
  >();

  const runtime: ChatRuntimePort = {
    async start(request) {
      calls.push(request);
      const override = options.startOverride?.(request, calls.length - 1);
      if (override !== undefined) {
        receipts.set(request.operationId, override);
        return override;
      }
      const executionId = randomUUID();
      const sessionId = request.runtimeId === RUNTIME_B ? SESSION_B : SESSION_A;
      const reply = options.replies?.(request) ?? `reply:${request.input.text.slice(0, 32)}`;
      executionInfo.set(executionId, { runtimeId: request.runtimeId, sessionId, reply });
      const receipt: ExecutionStartReceipt = {
        contractVersion: 'workbench.v1',
        operationId: request.operationId,
        status: 'accepted',
        executionId,
        nativeSessionRef: { runtimeId: request.runtimeId, sessionId }
      };
      receipts.set(request.operationId, receipt);
      return receipt;
    },
    async getOperation(operationId) {
      const receipt = receipts.get(operationId);
      if (receipt !== undefined) return receipt;
      return {
        contractVersion: 'workbench.v1',
        operationId,
        status: 'rejected',
        reasonCode: 'operation_not_found'
      };
    },
    async observe(executionId) {
      const info = executionInfo.get(executionId);
      const runtimeId = info?.runtimeId ?? RUNTIME_A;
      return {
        contractVersion: 'workbench.v1',
        executionId,
        runtimeId,
        state: 'succeeded' as const,
        requestedModel: { providerId: 'openai', modelId: 'gpt-5.2' },
        ...(info === undefined
          ? {}
          : {
              nativeSessionRef: {
                runtimeId: info.runtimeId,
                sessionId: info.sessionId
              }
            }),
        lastEventSequence: info === undefined ? 0 : 1,
        reasonCode: 'completed'
      };
    },
    async events(executionId, afterSequence) {
      const info = executionInfo.get(executionId);
      if (info === undefined || afterSequence >= 1) {
        return { events: [], nextSequence: afterSequence, hasMore: false };
      }
      return {
        events: [
          {
            contractVersion: 'workbench.v1' as const,
            executionId,
            sequence: 1,
            kind: 'reply.delta',
            occurredAt: '2026-12-05T00:00:01.000Z',
            data: { delta: info.reply }
          }
        ],
        nextSequence: 1,
        hasMore: false
      };
    },
    async interrupt() {
      throw new Error('unexpected interrupt');
    },
    async replyApproval() {
      throw new Error('unexpected approval');
    },
    async reconcile(executionId) {
      return this.observe(executionId);
    },
    async moveSessionForAttempt() {
      return { status: 'refused', reasonCode: 'unexpected_move' };
    },
    async verifySessionMove() {
      return { status: 'rejected', reasonCode: 'unexpected_verify' };
    },
    async compactSession() {
      throw new Error('unexpected compact');
    }
  };

  const module = createChatModule({
    database: db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: workspace,
    pollIntervalMs: 10
  });
  modules.push(module);
  const chat = await module.service.create({ roleId: ROLE_A, title: 'AGT-M1' });

  const send = async (text: string) => {
    const inputId = randomUUID();
    const receipt = await module.service.submit(chat.chatId, {
      inputId,
      kind: 'message',
      text
    });
    expect(receipt.status).toBe('accepted');
    const input = await waitFor(
      async () => (await module.service.inputs(chat.chatId)).find((item) => item.inputId === inputId),
      (item) => item !== undefined && ['succeeded', 'rejected', 'unknown'].includes(item.status)
    );
    return { inputId, input };
  };

  const dbChat = () =>
    db.prepare('SELECT * FROM chat_chats WHERE chat_id = ?').get(chat.chatId) as Record<
      string,
      unknown
    >;

  return {
    db,
    service: module.service,
    chat,
    calls,
    send,
    dbChat,
    setRoleARuntime(runtimeId: string) {
      roleARuntime = runtimeId;
    },
    archiveRoleA() {
      roleAArchived = true;
    }
  };
}

describe('AGT-M1 handoff budget pure functions', () => {
  it('reserves current input, images and text attachments before the 32 KiB cap', () => {
    expect(
      computeHandoffByteBudget({
        currentInputBytes: 1_000,
        imageCount: 1,
        textAttachmentBytes: 500,
        modelWindowBytes: 128_000
      })
    ).toBe(32_000);
    expect(
      computeHandoffByteBudget({
        currentInputBytes: 60_000,
        imageCount: 0,
        textAttachmentBytes: 0,
        modelWindowBytes: 128_000
      })
    ).toBe(32_000);
    expect(
      computeHandoffByteBudget({
        currentInputBytes: 120_000,
        imageCount: 1,
        textAttachmentBytes: 500,
        modelWindowBytes: 128_000
      })
    ).toBe(0);
    expect(
      computeHandoffByteBudget({
        currentInputBytes: 10_000,
        imageCount: 0,
        textAttachmentBytes: 0,
        modelWindowBytes: 40_000
      })
    ).toBe(14_000);
  });

  it('extracts clean completed turns and ignores tool output', () => {
    const turns = extractCompletedChatTurns(
      [
        {
          inputId: 'input-1',
          queueOrder: 1,
          kind: 'message',
          status: 'succeeded',
          text: 'open the task',
          executionId: 'exec-1',
          createdAt: '2026-12-05T00:00:00.000Z'
        },
        {
          inputId: 'input-2',
          queueOrder: 2,
          kind: 'message',
          status: 'succeeded',
          text: 'second task',
          executionId: 'exec-2',
          createdAt: '2026-12-05T00:01:00.000Z'
        }
      ],
      [
        {
          executionId: 'exec-1',
          kind: 'reply.delta',
          data: { delta: 'first answer' }
        },
        {
          executionId: 'exec-1',
          kind: 'tool.update',
          data: { output: 'HUGE TOOL STDOUT' }
        },
        {
          executionId: 'exec-1',
          kind: 'terminal',
          data: {
            turnChangesSummary: {
              fileCount: 2,
              files: [{ file: 'a.ts' }, { file: 'b.ts' }]
            }
          }
        },
        { executionId: 'exec-2', kind: 'reply.delta', data: { delta: 'second answer' } }
      ],
      { currentInputId: 'input-3' }
    );
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      turnNumber: 1,
      userText: 'open the task',
      assistantText: 'first answer',
      fileChangesSummary: 'Changed files: a.ts, b.ts'
    });
    expect(turns[1]).toMatchObject({ turnNumber: 2, assistantText: 'second answer' });
    expect(JSON.stringify(turns)).not.toContain('HUGE TOOL STDOUT');
  });

  it('anchors the first and newest turns, fills middle turns and counts omissions', () => {
    const turns = Array.from({ length: 30 }, (_, index) => ({
      turnNumber: index + 1,
      inputId: `input-${index + 1}`,
      userText: `user ${index + 1} ${'x'.repeat(200)}`,
      assistantText: `assistant ${index + 1} ${'y'.repeat(200)}`,
      createdAt: '2026-12-05T00:00:00.000Z'
    }));
    const selection = selectHandoffTurns(turns, 4_000);
    expect(selection.selectedTurns[0]?.turnNumber).toBe(1);
    expect(selection.selectedTurns.at(-1)?.turnNumber).toBe(30);
    expect(selection.omittedTurnCount).toBeGreaterThan(0);
    expect(selection.selectedTurns.map((turn) => turn.turnNumber)).toEqual(
      [...selection.selectedTurns.map((turn) => turn.turnNumber)].sort((a, b) => a - b)
    );
    const prompt = formatConversationHandoffPrompt(
      {
        selectedTurns: selection.selectedTurns,
        omittedTurnCount: selection.omittedTurnCount,
        hasHistoryMcpTool: true
      },
      'CURRENT USER INPUT'
    );
    expect(prompt.startsWith('<workbench_conversation_handoff>')).toBe(true);
    expect(prompt).toContain('call MCP tool `read_earlier_chat_turns`');
    expect(prompt).toContain('Do NOT announce session resets');
    expect(prompt.endsWith('CURRENT USER INPUT')).toBe(true);
  });
});

describe('AGT-M1 cross-runtime handoff, retry ledger and self-heal', () => {
  it('hands off once when the role runtime changes, then resumes the new native session without reinjection', async () => {
    const f = await fixture({
      replies: (request) =>
        request.input.text.includes('first question') ? 'first answer' : 'later answer'
    });
    await f.send('first question');
    f.setRoleARuntime(RUNTIME_B);

    await f.send('second question');
    const handoffCall = f.calls[1]!;
    expect(handoffCall.runtimeId).toBe(RUNTIME_B);
    expect(handoffCall.nativeSessionRef).toBeUndefined();
    expect(handoffCall.input.text).toContain('<workbench_conversation_handoff>');
    expect(handoffCall.input.text).toContain('first question');
    expect(handoffCall.input.text).toContain('first answer');
    expect(handoffCall.input.text.endsWith('second question')).toBe(true);
    expect(f.dbChat().pending_handoff_json).toBeNull();
    expect(JSON.parse(String(f.dbChat().native_session_ref_json))).toEqual({
      runtimeId: RUNTIME_B,
      sessionId: SESSION_B
    });
    const records = await f.service.records(f.chat.chatId);
    const handoffRecord = records.records.find((record) => record.kind === 'chat.runtime_handoff');
    expect(handoffRecord?.data).toMatchObject({
      reason: 'runtime_switched',
      fromRuntimeId: RUNTIME_A,
      toRuntimeId: RUNTIME_B
    });

    await f.send('third question');
    const resumeCall = f.calls[2]!;
    expect(resumeCall.runtimeId).toBe(RUNTIME_B);
    expect(resumeCall.nativeSessionRef).toEqual({
      runtimeId: RUNTIME_B,
      sessionId: SESSION_B
    });
    expect(resumeCall.input.text).toBe('third question');
    expect(resumeCall.handoffHistory).toBeUndefined();
    expect(f.calls).toHaveLength(3);
  });

  it('keeps the pending ledger across a rejected handoff and re-injects history on the next accepted start', async () => {
    const f = await fixture({
      startOverride: (request, callIndex) =>
        callIndex === 1 && request.runtimeId === RUNTIME_B
          ? {
              contractVersion: 'workbench.v1',
              operationId: request.operationId,
              status: 'rejected',
              reasonCode: 'runtime_not_logged_in'
            }
          : undefined
    });
    await f.send('first question');
    f.setRoleARuntime(RUNTIME_B);
    const rejected = await f.send('second question');
    expect(rejected.input.status).toBe('rejected');
    expect(f.calls).toHaveLength(2);
    expect(f.dbChat().native_session_ref_json).toBeNull();
    const pending = JSON.parse(String(f.dbChat().pending_handoff_json)) as {
      handoffId: string;
      reason: string;
      coveredThroughInputId: string;
    };
    expect(pending.reason).toBe('runtime_switched');
    const replay = await f.service.submit(f.chat.chatId, {
      inputId: rejected.inputId,
      kind: 'message',
      text: 'second question'
    });
    expect(replay.status).toBe('duplicate');
    expect(f.calls).toHaveLength(2);

    await f.service.resumeQueue(f.chat.chatId);
    const third = await f.send('third question');
    expect(third.input.status).toBe('succeeded');
    const retryCall = f.calls[2]!;
    expect(retryCall.input.text).toContain('<workbench_conversation_handoff>');
    expect(retryCall.input.text).toContain('first question');
    expect(retryCall.input.text).not.toContain('second question');
    expect(retryCall.input.text.endsWith('third question')).toBe(true);
    expect(f.dbChat().pending_handoff_json).toBeNull();
  });

  it.each([
    'session_resume_not_found',
    'session_unavailable',
    'oar_resume_cwd_unsupported',
    'exact_native_session_missing'
  ])('self-heals a same-runtime %s rejection within the same turn', async (reasonCode) => {
    const f = await fixture({
      startOverride: (request, callIndex) =>
        callIndex === 1 && request.nativeSessionRef !== undefined
          ? {
              contractVersion: 'workbench.v1',
              operationId: request.operationId,
              status: 'rejected',
              reasonCode,
              executionId: randomUUID(),
              nativeSessionRef: request.nativeSessionRef
            }
          : undefined
    });
    await f.send('first question');
    const second = await f.send('second question');
    expect(second.input.status).toBe('succeeded');
    expect(f.calls).toHaveLength(3);
    const firstAttempt = f.calls[1]!;
    const retry = f.calls[2]!;
    expect(firstAttempt.nativeSessionRef).toBeDefined();
    expect(retry.nativeSessionRef).toBeUndefined();
    expect(retry.operationId).not.toBe(firstAttempt.operationId);
    expect(retry.operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(retry.input.text).toContain('<workbench_conversation_handoff>');
    expect(retry.input.text).toContain('first question');
    expect(retry.input.text.endsWith('second question')).toBe(true);
    expect(f.dbChat().pending_handoff_json).toBeNull();
    const records = await f.service.records(f.chat.chatId);
    expect(
      records.records.find((record) => record.kind === 'chat.runtime_handoff')?.data
    ).toMatchObject({ reason: 'session_lost', originalReasonCode: reasonCode });
  });

  it('switches role after a first turn, clears incompatible overrides and hands history to the new runtime', async () => {
    const f = await fixture({
      replies: (request) =>
        request.input.text.includes('first question') ? 'first answer' : 'new role answer'
    });
    await f.send('first question');
    const settingsUpdated = await f.service.updateSettings(f.chat.chatId, {
      expectedRevision: (await f.service.read(f.chat.chatId)).revision,
      model: { providerId: 'openai', modelId: 'gpt-5.2' },
      thinking: { variant: 'high' }
    });
    const switched = await f.service.switchRole(f.chat.chatId, {
      operationId: randomUUID(),
      expectedRevision: settingsUpdated.revision,
      roleId: ROLE_B
    });
    expect(switched.runtimeId).toBe(RUNTIME_B);
    const afterSwitch = await f.service.read(f.chat.chatId);
    expect(afterSwitch.roleId).toBe(ROLE_B);
    expect(afterSwitch.nativeSessionRef).toBeUndefined();
    expect(afterSwitch.settings).toEqual({});
    expect(f.dbChat().pending_handoff_json).not.toBeNull();

    await f.send('after switch');
    const handoffCall = f.calls[1]!;
    expect(handoffCall.runtimeId).toBe(RUNTIME_B);
    expect(handoffCall.input.text).toContain('<workbench_conversation_handoff>');
    expect(handoffCall.input.text).toContain('first answer');
    expect(handoffCall.input.text.endsWith('after switch')).toBe(true);
    expect((await f.service.read(f.chat.chatId)).nativeSessionRef).toEqual({
      runtimeId: RUNTIME_B,
      sessionId: SESSION_B
    });
  });

  it('never truncates the current input and omits middle turns under budget', async () => {
    const f = await fixture({
      replies: (request) => `assistant:${request.input.text.slice(0, 24)}`
    });
    const firstText = 'opening background: '.padEnd(120, 'a');
    await f.send(firstText);
    for (let index = 2; index <= 24; index += 1) {
      await f.send(`middle question ${index}: ${'m'.repeat(2200)}`);
    }
    f.setRoleARuntime(RUNTIME_B);
    const huge = `CURRENT-INPUT-${'z'.repeat(90_000)}`;
    const sent = await f.send(huge);
    expect(sent.input.status).toBe('succeeded');
    const call = f.calls.at(-1)!;
    expect(call.input.text.endsWith(huge)).toBe(true);
    expect(call.input.text).toContain('opening background');
    expect(call.input.text).toContain('<workbench_conversation_handoff>');
    expect(call.handoffHistory?.length).toBeGreaterThan(0);
    const prompt = call.input.text;
    expect(prompt.length).toBeLessThanOrEqual(100_000);
  });
});
