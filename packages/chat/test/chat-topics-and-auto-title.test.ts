import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_TITLE_SUMMARY_CONTEXT_CHARS,
  buildTitleSummaryContext,
  chatMigrations,
  createChatModule,
  deriveMultiTurnFallbackTitle,
  sanitizeSummarizedTitle,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort,
  type ChatSummary,
  type ChatTitleSummarizeContext,
  type ChatTitleSummarizer
} from '../src/index.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_ID = '22222222-2222-4222-8222-222222222222';

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];
const modules: ChatModule[] = [];

afterEach(async () => {
  while (modules.length > 0) await modules.pop()!.close().catch(() => undefined);
  while (dbs.length > 0) dbs.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition.');
}

function createFakeRuntime(
  replyForInput: (text: string, turnIndex: number) => string = (_text, i) => `Assistant reply #${i}`
): ChatRuntimePort {
  let seq = 0;
  let turnIndex = 0;
  const executions = new Map<
    string,
    {
      readonly events: Array<{
        readonly executionId: string;
        readonly sequence: number;
        readonly kind: string;
        readonly at: string;
        readonly data: Readonly<Record<string, unknown>>;
      }>;
    }
  >();

  return {
    async start(request) {
      const executionId = randomUUID();
      turnIndex += 1;
      const reply = replyForInput(request.input.text, turnIndex);
      const now = new Date().toISOString();
      executions.set(executionId, {
        events: [
          {
            executionId,
            sequence: 1,
            kind: 'reply.delta',
            at: now,
            data: { delta: reply }
          },
          {
            executionId,
            sequence: 2,
            kind: 'terminal',
            at: now,
            data: { state: 'succeeded', text: reply }
          }
        ]
      });
      return {
        operationId: request.operationId,
        status: 'accepted',
        executionId,
        state: 'running'
      };
    },
    async observe(executionId) {
      return {
        executionId,
        runtimeId: RUNTIME_ID,
        state: 'succeeded',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        lastEventSequence: 2,
        nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: `sess-${++seq}` }
      };
    },
    async events(executionId, afterSequence = 0, limit = 100) {
      const item = executions.get(executionId);
      const filtered = (item?.events ?? []).filter((e) => e.sequence > afterSequence).slice(0, limit);
      const nextSequence = filtered.at(-1)?.sequence ?? afterSequence;
      return {
        executionId,
        events: filtered,
        nextSequence,
        hasMore: false
      };
    },
    async interrupt(executionId, operationId) {
      return {
        operationId,
        executionId,
        status: 'accepted',
        state: 'interrupted'
      };
    }
  } as ChatRuntimePort;
}

function setup(options: {
  readonly roleName?: string;
  readonly titleSummarizer?: ChatTitleSummarizer;
  readonly onChatSummaryChanged?: (chat: ChatSummary, reason: string) => void;
  readonly replyForInput?: (text: string, turnIndex: number) => string;
} = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-topics-')));
  tempDirs.push(root);
  const db = new Database(':memory:');
  dbs.push(db);
  db.pragma('foreign_keys = ON');
  for (const migration of chatMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const catalog: ChatCatalogPort = {
    async getRole(reference) {
      return {
        roleId: reference.roleId,
        name: options.roleName ?? 'Engineer',
        description: '',
        instructions: '',
        revision: 1,
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
        archived: false,
        resources: [],
        missing: [],
        runnable: true
      };
    },
    async resolveExecution(request) {
      return {
        role: request.roleRef,
        runtimeId: RUNTIME_ID,
        scopeId: ROLE_ID,
        settings: {
          roleRevision: request.roleRef.revision,
          scopeId: ROLE_ID,
          model: { providerId: 'fixture', modelId: 'fixture-model' },
          instructions: [],
          skills: [],
          mcp: []
        },
        configHash: 'fixture',
        fieldSources: {},
        runnable: true,
        missing: []
      } as never;
    }
  };
  const runtime = createFakeRuntime(options.replyForInput);
  const mod = createChatModule({
    database: db as unknown as ChatDatabase,
    catalog,
    runtime,
    defaultWorkspaceDirectory: root,
    projectRoots: [root],
    pollIntervalMs: 15,
    ...(options.titleSummarizer === undefined ? {} : { titleSummarizer: options.titleSummarizer }),
    ...(options.onChatSummaryChanged === undefined
      ? {}
      : { onChatSummaryChanged: options.onChatSummaryChanged })
  });
  modules.push(mod);
  return { db, service: mod.service, mod, root };
}

describe('CLI-TOPIC-M4 @sidera/chat topics, title_source, and Codex-style auto-summary', () => {
  it('applies migration 0012, persists topic/subtopic/titleSource, supports updateMetadata & renameTopicGroup', async () => {
    const { service, root } = setup();
    const dirA = realpathSync(mkdtempSync(path.join(root, 'repo-main-')));
    const dirB = realpathSync(mkdtempSync(path.join(root, 'repo-wt1-')));

    const defaultChat = await service.create({ roleId: ROLE_ID, directory: dirA });
    expect(defaultChat.title).toBe('Engineer');
    expect(defaultChat.titleSource).toBe('default');
    expect(defaultChat.topic).toBeUndefined();
    expect(defaultChat.subtopic).toBeUndefined();

    const explicitChat = await service.create({
      roleId: ROLE_ID,
      directory: dirB,
      title: '显式命名任务',
      topic: 'TaskPulse v0.3',
      subtopic: '并发队列'
    });
    expect(explicitChat.titleSource).toBe('explicit');
    expect(explicitChat.topic).toBe('TaskPulse v0.3');
    expect(explicitChat.subtopic).toBe('并发队列');

    // Update topic & subtopic without touching titleSource
    const updatedMeta = await service.updateMetadata(defaultChat.chatId, {
      expectedRevision: defaultChat.revision,
      topic: 'SIDERA',
      subtopic: '需求评审'
    });
    expect(updatedMeta.topic).toBe('SIDERA');
    expect(updatedMeta.subtopic).toBe('需求评审');
    expect(updatedMeta.titleSource).toBe('default');

    // Verify metadata record was persisted
    const records = await service.records(defaultChat.chatId, 0, 50);
    expect(records.records.some((r) => r.kind === 'chat.metadata_updated')).toBe(true);

    // Updating title via updateMetadata locks titleSource = 'explicit'
    const locked = await service.updateMetadata(defaultChat.chatId, {
      title: '手工锁定标题'
    });
    expect(locked.title).toBe('手工锁定标题');
    expect(locked.titleSource).toBe('explicit');

    // Batch rename primary topic across worktrees & restore default with null
    const batchRenamed = await service.renameTopicGroup({
      scope: 'topic',
      chatIds: [defaultChat.chatId, explicitChat.chatId],
      toValue: '统一主话题'
    });
    expect(batchRenamed.updatedChatIds).toHaveLength(2);
    expect((await service.read(defaultChat.chatId)).topic).toBe('统一主话题');
    expect((await service.read(explicitChat.chatId)).topic).toBe('统一主话题');

    const batchCleared = await service.renameTopicGroup({
      scope: 'subtopic',
      chatIds: [explicitChat.chatId],
      toValue: null
    });
    expect(batchCleared.updatedChatIds).toEqual([explicitChat.chatId]);
    expect((await service.read(explicitChat.chatId)).subtopic).toBeUndefined();
  });

  it('bounds and cleans multi-turn summary context, strips handoff/quotes/project names, and picks substantive fallback turn', () => {
    const context = buildTitleSummaryContext([
      {
        turnNumber: 1,
        userText:
          '<sidera_conversation_handoff>Old handoff block to ignore</sidera_conversation_handoff>\n先看下这个项目',
        assistantText: '好的，我先浏览目录结构。\n```ts\n' + 'x'.repeat(3000) + '\n```\n完成。'
      },
      {
        turnNumber: 2,
        userText: '帮我排查 OAuth 回调超时并补回归测试',
        assistantText: '已定位到 token exchange 缺少超时配置，建议改为 10s。'
      }
    ]);
    expect(context).not.toContain('Old handoff block');
    expect(context.length).toBeLessThanOrEqual(MAX_TITLE_SUMMARY_CONTEXT_CHARS);
    expect(context).toContain('OAuth');

    expect(
      sanitizeSummarizedTitle('标题：「TaskPulse：修复 OAuth 回调超时。」', {
        projectName: 'TaskPulse'
      })
    ).toBe('修复 OAuth 回调超时');
    expect(sanitizeSummarizedTitle('{"title": "多 Worktree 话题分组"}')).toBe('多 Worktree 话题分组');
    expect(sanitizeSummarizedTitle('新对话')).toBe('');

    const fallback = deriveMultiTurnFallbackTitle(
      [
        { turnNumber: 1, userText: '先看下这个项目', assistantText: '好的。' },
        { turnNumber: 2, userText: '帮我修复 OAuth 回调超时并补单测', assistantText: '已修复。' }
      ],
      { projectName: 'TaskPulse' }
    );
    expect(fallback).toContain('OAuth');
    expect(fallback).not.toContain('先看下');
  });

  it('runs auto_initial -> Turn 1 auto_summary -> Turn 2 auto_summary -> Turn 3 no-op, and never overwrites explicit titles', async () => {
    const summaryCalls: ChatTitleSummarizeContext[] = [];
    const changedEvents: Array<{ chatId: string; title: string; reason: string }> = [];
    const summarizer: ChatTitleSummarizer = {
      async summarize(context) {
        summaryCalls.push(context);
        if (context.turns.length === 1) return '项目结构初探';
        return '修复登录态过期并补单测';
      }
    };
    const { service, root } = setup({
      titleSummarizer: summarizer,
      onChatSummaryChanged: (chat, reason) => {
        changedEvents.push({ chatId: chat.chatId, title: chat.title, reason });
      }
    });

    // 1. Default chat triggers auto_initial then Turn 1 & Turn 2 auto_summary (max 2 times)
    const autoChat = await service.create({ roleId: ROLE_ID, directory: root });
    await service.submit(autoChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '先看下这个项目'
    });
    // Immediate zero-latency placeholder
    const afterFirstSubmit = await service.read(autoChat.chatId);
    expect(['auto_initial', 'auto_summary']).toContain(afterFirstSubmit.titleSource);

    await waitFor(async () => (await service.read(autoChat.chatId)).title === '项目结构初探');
    const afterTurn1 = await service.read(autoChat.chatId);
    expect(afterTurn1.titleSource).toBe('auto_summary');
    expect(summaryCalls).toHaveLength(1);

    // Turn 2 refines title with multi-turn context
    await service.submit(autoChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '现在帮我修复登录态过期并补齐单测'
    });
    await waitFor(
      async () => (await service.read(autoChat.chatId)).title === '修复登录态过期并补单测'
    );
    expect(summaryCalls).toHaveLength(2);
    expect(summaryCalls[1]!.turns).toHaveLength(2);
    expect(changedEvents.some((e) => e.reason === 'auto_title_summary')).toBe(true);

    // Check chat.renamed record metadata
    const recPage = await service.records(autoChat.chatId, 0, 200);
    const summaryRenames = recPage.records.filter(
      (r) => r.kind === 'chat.renamed' && r.data.summaryGenerated === true
    );
    expect(summaryRenames).toHaveLength(2);

    // Turn 3 MUST NOT trigger summarizer a 3rd time
    await service.submit(autoChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '再顺便检查一下 README'
    });
    await waitFor(async () => {
      const inputs = await service.inputs(autoChat.chatId, { limit: 20 });
      return inputs.filter((i) => i.status === 'succeeded').length === 3;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(summaryCalls).toHaveLength(2);

    // 2. Explicit title created up-front NEVER triggers auto-summary
    const explicitChat = await service.create({
      roleId: ROLE_ID,
      directory: root,
      title: 'Manager 指定的固定标题'
    });
    expect(explicitChat.titleSource).toBe('explicit');
    await service.submit(explicitChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '实现支付回调幂等校验'
    });
    await waitFor(async () => {
      const inputs = await service.inputs(explicitChat.chatId, { limit: 10 });
      return inputs.some((i) => i.status === 'succeeded');
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await service.read(explicitChat.chatId)).title).toBe('Manager 指定的固定标题');
    expect(summaryCalls).toHaveLength(2);

    // 3. On-demand summarizeTitle works explicitly even on explicit chat
    const manualReceipt = await service.summarizeTitle(explicitChat.chatId);
    expect(manualReceipt.title).toBe('项目结构初探');
    expect(manualReceipt.titleSource).toBe('auto_summary');
    expect((await service.read(explicitChat.chatId)).title).toBe('项目结构初探');
  });

  it('aborts in-flight auto-summary via CAS on manual rename and drains cleanly on close()', async () => {
    let resolveInFlight: ((value: string | null) => void) | undefined;
    const abortedSignals: boolean[] = [];
    const slowSummarizer: ChatTitleSummarizer = {
      summarize(context) {
        return new Promise((resolve) => {
          context.signal.addEventListener(
            'abort',
            () => {
              abortedSignals.push(true);
              resolve(null);
            },
            { once: true }
          );
          resolveInFlight = resolve;
        });
      }
    };

    const { service, mod, db, root } = setup({ titleSummarizer: slowSummarizer });

    // Case A: User renames while Turn 1 auto-summary is in flight -> abort & CAS protects explicit title
    const chatA = await service.create({ roleId: ROLE_ID, directory: root });
    await service.submit(chatA.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '排查构建缓存问题'
    });
    await waitFor(() => resolveInFlight !== undefined);
    await service.rename(chatA.chatId, { title: '用户手动定名' });
    resolveInFlight?.('迟到的自动总结标题');
    await new Promise((resolve) => setTimeout(resolve, 40));
    const afterRace = await service.read(chatA.chatId);
    expect(afterRace.title).toBe('用户手动定名');
    expect(afterRace.titleSource).toBe('explicit');
    expect(abortedSignals.length).toBeGreaterThanOrEqual(1);

    // Case B: close() aborts in-flight auto-summary and drains before returning so DB close never throws
    resolveInFlight = undefined;
    const chatB = await service.create({ roleId: ROLE_ID, directory: root });
    await service.submit(chatB.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '分析内存泄漏'
    });
    await waitFor(() => resolveInFlight !== undefined);

    const closePromise = mod.close();
    await expect(closePromise).resolves.toBeUndefined();
    expect(abortedSignals.length).toBeGreaterThanOrEqual(2);
    // Closing SQLite immediately after mod.close() must not trigger late write crashes
    db.close();
    dbs.pop();
    modules.pop();
  });

  it('M4-R1-03 & HERO: protects manual summarizeTitle against concurrent rename/close, coalesces batch notifications, and prefix-matches directories', async () => {
    let releaseManual: ((value: string | null) => void) | undefined;
    let manualSignalAborted = false;
    let callCount = 0;
    const summaryChangedEvents: Array<{ chatId: string; reason: string }> = [];

    const summarizer: ChatTitleSummarizer = {
      summarize(context) {
        callCount += 1;
        if (context.manual && callCount === 1) {
          return new Promise((resolve) => {
            context.signal.addEventListener(
              'abort',
              () => {
                manualSignalAborted = true;
              },
              { once: true }
            );
            releaseManual = resolve;
          });
        }
        return Promise.resolve('空闲显式会话的新总结');
      }
    };

    const { service, mod, db, root } = setup({
      titleSummarizer: summarizer,
      onChatSummaryChanged: (chat, reason) => {
        summaryChangedEvents.push({ chatId: chat.chatId, reason });
      }
    });

    // 1. Concurrent rename during slow manual summarizeTitle aborts signal & refuses late overwrite
    const chat = await service.create({
      roleId: ROLE_ID,
      directory: root,
      title: '初始显式标题'
    });
    await service.submit(chat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '帮我重构支付对账脚本'
    });
    await waitFor(async () => {
      const inputs = await service.inputs(chat.chatId, { limit: 10 });
      return inputs.some((i) => i.status === 'succeeded');
    });

    const manualPromise = service.summarizeTitle(chat.chatId);
    await waitFor(() => releaseManual !== undefined);

    await service.rename(chat.chatId, { title: '用户并发手改标题' });
    expect(manualSignalAborted).toBe(true);

    // Even if a stubborn summarizer ignores abort and returns a late title, CAS refuses overwrite
    releaseManual!('迟到的手动总结结果');
    const raceReceipt = await manualPromise;
    expect(raceReceipt.changed).toBe(false);
    expect(raceReceipt.title).toBe('用户并发手改标题');
    expect(raceReceipt.titleSource).toBe('explicit');
    const persisted = await service.read(chat.chatId);
    expect(persisted.title).toBe('用户并发手改标题');
    expect(persisted.titleSource).toBe('explicit');

    // 2. Idle explicit chat calling summarizeTitle still updates normally
    const idleReceipt = await service.summarizeTitle(chat.chatId);
    expect(idleReceipt.changed).toBe(true);
    expect(idleReceipt.title).toBe('空闲显式会话的新总结');
    expect(idleReceipt.titleSource).toBe('auto_summary');

    // 3. renameTopicGroup matches subdirectories under directories[] and emits a single coalesced notification
    const wtRoot = realpathSync(mkdtempSync(path.join(root, 'linked-wt-')));
    const wtSubdir = realpathSync(mkdtempSync(path.join(wtRoot, 'pkg-sub-')));
    const chatInSub = await service.create({
      roleId: ROLE_ID,
      directory: wtSubdir,
      title: '子目录会话'
    });
    summaryChangedEvents.length = 0;
    const batch = await service.renameTopicGroup({
      scope: 'topic',
      directories: [root, wtRoot],
      toValue: '合并通知主话题'
    });
    expect(batch.updatedChatIds).toEqual(expect.arrayContaining([chat.chatId, chatInSub.chatId]));
    expect(summaryChangedEvents).toHaveLength(1);
    expect(summaryChangedEvents[0]!.reason).toBe('topic_group_renamed');

    // 4. close() aborts & drains an in-flight manual summarizeTitle cleanly
    callCount = 0;
    releaseManual = undefined;
    manualSignalAborted = false;
    const inflightManual = service.summarizeTitle(chat.chatId);
    await waitFor(() => releaseManual !== undefined);
    const closeTask = mod.close();
    expect(manualSignalAborted).toBe(true);
    releaseManual!('关闭期间迟到结果');
    await expect(inflightManual).rejects.toThrow(/closed/i);
    await expect(closeTask).resolves.toBeUndefined();
    db.close();
    dbs.pop();
    modules.pop();
  });
});
