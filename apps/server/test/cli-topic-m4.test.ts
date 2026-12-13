import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatTitleSummarizer } from '@sidera/chat';
import type { OarRuntimeAdapter, RuntimeModule } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { runSideraCli } from '../src/cli/runner.js';
import { createRuntimeChatTitleSummarizer } from '../src/title-summarizer.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-topic-m4-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# Topic M4 Repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function currentGitBranch(dir: string): string {
  return execFileSync('git', ['branch', '--show-current'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition.');
}

interface CapturedOarOpen {
  readonly cwd: string;
  readonly codexSandboxMode?: string;
  readonly permissionMode?: string;
  readonly resume?: unknown;
  readonly prompt: string;
}

function createFakeOarAdapter(options: {
  readonly replyForPrompt?: (prompt: string, cwd: string) => string;
} = {}): {
  readonly adapter: OarRuntimeAdapter;
  readonly opens: CapturedOarOpen[];
} {
  const opens: CapturedOarOpen[] = [];
  let sessionSeq = 0;

  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (_kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: '0.175.0'
    }),
    sessionCapabilities: async () => ({
      mcpTransports: ['stdio', 'http'],
      steer: true,
      images: true,
      permissionModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit']
    }),
    refusedSessionOptions: async () => ({}),
    credentialsOf: async () => undefined,
    authStatus: async () => ({ kind: 'logged_in', source: 'synthetic' }),
    providers: async () => [{ id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model', providerId: 'codex' }]
    }) as never,
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOpts, openContext) => {
      const sessionId = sessionOpts.resume ?? `oar-sess-${++sessionSeq}`;
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        const full = {
          seq,
          timestamp: Date.now(),
          sessionId,
          agentPath: [],
          ...event
        };
        for (const listener of listeners) listener(full);
      };
      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: 'default-model' }),
        effort: () => ({ value: undefined }),
        usage: () => ({ value: {} }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(text: string, promptOpts?: { inputId?: string }) {
          const inputId = promptOpts?.inputId ?? randomUUID();
          opens.push({
            cwd: sessionOpts.cwd,
            ...(openContext?.codexSandboxMode === undefined
              ? {}
              : { codexSandboxMode: openContext.codexSandboxMode }),
            ...(sessionOpts.permissionMode === undefined
              ? {}
              : { permissionMode: sessionOpts.permissionMode }),
            ...(sessionOpts.resume === undefined ? {} : { resume: sessionOpts.resume }),
            prompt: text
          });
          const reply = options.replyForPrompt?.(text, sessionOpts.cwd) ?? '已处理完成';
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            emit({ kind: 'text_delta', text: reply });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
          });
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          // no-op
        },
        async close() {
          // no-op
        }
      } as never;
    }
  };

  return { adapter, opens };
}

async function seedRole(workbench: SideraApp, dataDir: string, name = 'Manager') {
  const fakeBin = path.join(dataDir, 'bin', 'codex');
  mkdirSync(path.dirname(fakeBin), { recursive: true });
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const installed = await workbench.modules.runtime.installations.register({
    kind: 'codex',
    executablePath: fakeBin
  });
  const config = await workbench.modules.catalog.service.createRuntimeConfig({
    name: `${name} Config`,
    description: 'test',
    runtimeId: installed.runtimeId,
    authSource: 'native_current',
    credentialIds: [],
    model: { providerId: 'codex', modelId: 'default-model' }
  });
  const role = await workbench.modules.catalog.service.createRole({
    name,
    description: 'test role',
    instructions: 'Follow instructions.',
    runtimeConfigId: config.runtimeConfigId,
    permissionMode: 'full-access'
  });
  return { runtimeId: installed.runtimeId, roleId: role.roleId };
}

async function runCliJson(argv: readonly string[], env?: NodeJS.ProcessEnv) {
  let out = '';
  let err = '';
  const code = await runSideraCli(argv, {
    ...(env === undefined ? {} : { env }),
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    }
  });
  return {
    code,
    out,
    err,
    json: out.trim() !== '' ? (JSON.parse(out) as Record<string, unknown>) : undefined,
    errJson: err.trim() !== '' ? (JSON.parse(err) as Record<string, unknown>) : undefined
  };
}

describe('CLI-TOPIC-M4 HTTP routes, CLI topic/subtopic/summarize commands, and runtime title summarizer', () => {
  it('supports three-tier HTTP & CLI topic/subtopic/title operations across worktrees without ever mutating Git branches', async () => {
    const dataDir = temporaryDirectory('sidera-m4-data-');
    const workspaceRoot = temporaryDirectory('sidera-m4-ws-');
    const repoDir = initGitRepo(path.join(workspaceRoot, 'taskpulse'));
    const otherRepoDir = initGitRepo(path.join(workspaceRoot, 'unrelated-repo'));
    const fake = createFakeOarAdapter();

    const customSummarizer: ChatTitleSummarizer = {
      async summarize(ctx) {
        return ctx.turns.length >= 2 ? '多轮认证重构总结' : '单轮测试总结';
      }
    };

    const workbench = await createSideraApp({
      dataDir,
      projectRoots: [workspaceRoot],
      runtimeOarAdapter: fake.adapter,
      chatTitleSummarizer: customSummarizer,
      chatPollIntervalMs: 15
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const { roleId } = await seedRole(workbench, dataDir, 'Coordinator');

    // Capture SSE UI events
    const publishedReasons: string[] = [];
    const unsubscribeUi = workbench.uiEvents.subscribe((event) => {
      if (event.type === 'chats.changed' && typeof event.reason === 'string') {
        publishedReasons.push(event.reason);
      }
    });

    try {
      // 1. CLI chat create with --topic & --subtopic
      const createRes = await runCliJson([
        'chat',
        'create',
        '--role',
        roleId,
        '--directory',
        repoDir,
        '--topic',
        'TaskPulse v0.3',
        '--subtopic',
        '需求评审',
        '--title',
        '架构对齐会话',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(createRes.code, createRes.err).toBe(0);
      const chatA = createRes.json!.data as Record<string, unknown>;
      expect(chatA.topic).toBe('TaskPulse v0.3');
      expect(chatA.subtopic).toBe('需求评审');
      expect(chatA.titleSource).toBe('explicit');

      // 2. Same worktree second custom subtopic via HTTP POST /api/chats
      const httpCreate = await workbench.app.inject({
        method: 'POST',
        url: '/api/chats',
        payload: {
          roleId,
          directory: repoDir,
          title: '草稿占位',
          titleSource: 'auto_initial',
          topic: 'TaskPulse v0.3',
          subtopic: '回归测试'
        }
      });
      expect(httpCreate.statusCode).toBe(201);
      const chatB = httpCreate.json().data as Record<string, unknown>;
      expect(chatB.titleSource).toBe('auto_initial');
      expect(chatB.subtopic).toBe('回归测试');

      // 3. CLI worktree spawn with --topic & --subtopic (no --title -> auto_initial, NOT locked!)
      const spawnRes = await runCliJson([
        'worktree',
        'spawn',
        '--name',
        'auth-lane',
        '--branch',
        'feat/auth-lane',
        '--role',
        roleId,
        '--repo',
        repoDir,
        '--topic',
        'TaskPulse v0.3',
        '--subtopic',
        '认证改造',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(spawnRes.code, spawnRes.err).toBe(0);
      const spawnData = spawnRes.json!.data as {
        chat: Record<string, unknown>;
        worktree: { path: string; branch: string };
      };
      expect(spawnData.chat.topic).toBe('TaskPulse v0.3');
      expect(spawnData.chat.subtopic).toBe('认证改造');
      expect(spawnData.chat.titleSource).toBe('auto_initial');
      const wtPath = spawnData.worktree.path;

      // 4. CLI dispatch start with --topic & --subtopic (explicit title lock + Worker Preamble)
      const dispatchRes = await runCliJson([
        'dispatch',
        'start',
        '--parent',
        String(chatA.chatId),
        '--title',
        'Worker 报表导出',
        '--topic',
        'TaskPulse v0.3',
        '--subtopic',
        '报表子任务',
        '--worktree',
        wtPath,
        '--spec',
        '实现 Markdown 导出',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(dispatchRes.code, dispatchRes.err).toBe(0);
      const dispatchData = dispatchRes.json!.data as Record<string, unknown>;
      const workerChat = await workbench.modules.chat.service.read(String(dispatchData.workerChatId));
      expect(workerChat.topic).toBe('TaskPulse v0.3');
      expect(workerChat.subtopic).toBe('报表子任务');
      expect(workerChat.titleSource).toBe('explicit');

      // 5. CLI chat topic rename --project <repoDir> renames across ALL worktrees of the repo!
      const renameTopicRes = await runCliJson([
        'chat',
        'topic',
        'rename',
        '--project',
        repoDir,
        '--to',
        'TaskPulse v0.4 多端编排',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(renameTopicRes.code, renameTopicRes.err).toBe(0);
      const topicReceipt = renameTopicRes.json!.data as { updatedChatIds: string[] };
      expect(topicReceipt.updatedChatIds).toHaveLength(4);
      expect((await workbench.modules.chat.service.read(String(chatA.chatId))).topic).toBe(
        'TaskPulse v0.4 多端编排'
      );
      expect((await workbench.modules.chat.service.read(String(spawnData.chat.chatId))).topic).toBe(
        'TaskPulse v0.4 多端编排'
      );

      // 6. CLI chat subtopic rename --branch feat/auth-lane updates display subtopic ONLY, NEVER mutates Git!
      const renameSubRes = await runCliJson([
        'chat',
        'subtopic',
        'rename',
        '--project',
        repoDir,
        '--branch',
        'feat/auth-lane',
        '--to',
        '登录与权限链路',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(renameSubRes.code, renameSubRes.err).toBe(0);
      expect((await workbench.modules.chat.service.read(String(spawnData.chat.chatId))).subtopic).toBe(
        '登录与权限链路'
      );
      expect(currentGitBranch(repoDir)).toBe('main');
      expect(currentGitBranch(wtPath)).toBe('feat/auth-lane');

      // 7. Single-chat CLI set & clear
      const setTopicRes = await runCliJson([
        'chat',
        'topic',
        'set',
        '独立主话题',
        '--chat',
        String(chatB.chatId),
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(setTopicRes.code, setTopicRes.err).toBe(0);
      expect((await workbench.modules.chat.service.read(String(chatB.chatId))).topic).toBe('独立主话题');

      const clearSubRes = await runCliJson([
        'chat',
        'subtopic',
        'set',
        '--clear',
        '--chat',
        String(chatB.chatId),
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(clearSubRes.code, clearSubRes.err).toBe(0);
      expect((await workbench.modules.chat.service.read(String(chatB.chatId))).subtopic).toBeUndefined();

      // 8. HTTP PATCH /api/chats/:chatId & POST /api/chats/:chatId/summarize-title
      const patchRes = await workbench.app.inject({
        method: 'PATCH',
        url: `/api/chats/${String(chatB.chatId)}`,
        payload: { topic: null, subtopic: '热修复泳道' }
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().data.topic).toBeUndefined();
      expect(patchRes.json().data.subtopic).toBe('热修复泳道');

      // Submit a turn on chatB and trigger CLI summarize-title
      await workbench.modules.chat.service.submit(String(chatB.chatId), {
        inputId: randomUUID(),
        kind: 'message',
        text: '排查 JWT 刷新失败'
      });
      await waitFor(async () => {
        const inputs = await workbench.modules.chat.service.inputs(String(chatB.chatId), { limit: 10 });
        return inputs.some((i) => i.status === 'succeeded');
      });

      const summarizeRes = await runCliJson([
        'chat',
        'summarize-title',
        '--chat',
        String(chatB.chatId),
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(summarizeRes.code, summarizeRes.err).toBe(0);
      expect((summarizeRes.json!.data as Record<string, unknown>).title).toBe('单轮测试总结');
      expect(publishedReasons).toContain('topic_group_renamed');
      expect(publishedReasons).toContain('subtopic_group_renamed');
      expect(publishedReasons).toContain('title_summarized');

      // 9. Security boundaries: agent_session scope & plan mode readonly
      const unrelatedChat = await workbench.modules.chat.service.create({
        roleId,
        directory: otherRepoDir,
        title: '无关目录会话'
      });
      const agentToken = workbench.cliAuth.mintAgentSessionToken({
        chatId: String(chatA.chatId),
        roleId,
        workspaceDirectory: repoDir
      });
      const baseAgentEnv: NodeJS.ProcessEnv = {
        ...process.env,
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: workbench.cliAuth.baseUrl,
        SIDERA_CALLER_TOKEN: agentToken,
        SIDERA_CHAT_ID: String(chatA.chatId),
        SIDERA_ROLE_ID: roleId
      };

      // Agent can update its own topic & its direct child worker's subtopic
      const selfOk = await runCliJson(
        ['chat', 'subtopic', 'set', '主会话评审', '--json'],
        baseAgentEnv
      );
      expect(selfOk.code, selfOk.err).toBe(0);
      const childOk = await runCliJson(
        ['chat', 'subtopic', 'set', '子任务阶段二', '--chat', workerChat.chatId, '--json'],
        baseAgentEnv
      );
      expect(childOk.code, childOk.err).toBe(0);

      // Agent CANNOT mutate unrelated chat or unrelated project directory
      const crossChatDenied = await runCliJson(
        ['chat', 'topic', 'set', '越权修改', '--chat', unrelatedChat.chatId, '--json'],
        baseAgentEnv
      );
      expect(crossChatDenied.code).toBe(1);
      expect((crossChatDenied.errJson?.error as Record<string, unknown>)?.code).toBe(
        'cli_caller_scope_denied'
      );

      const crossProjectDenied = await runCliJson(
        ['chat', 'topic', 'rename', '--project', otherRepoDir, '--to', '越权批量', '--json'],
        baseAgentEnv
      );
      expect(crossProjectDenied.code).toBe(1);
      expect((crossProjectDenied.errJson?.error as Record<string, unknown>)?.code).toBe(
        'cli_caller_scope_denied'
      );

      // Agent in plan mode is denied mutating topic/subtopic/summarize commands
      const planChat = await workbench.modules.chat.service.create({
        roleId,
        directory: repoDir,
        permissionMode: 'plan'
      });
      const planToken = workbench.cliAuth.mintAgentSessionToken({
        chatId: planChat.chatId,
        roleId,
        workspaceDirectory: repoDir
      });
      const planDenied = await runCliJson(
        ['chat', 'topic', 'set', '计划模式写入', '--json'],
        {
          ...process.env,
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_URL: workbench.cliAuth.baseUrl,
          SIDERA_CALLER_TOKEN: planToken,
          SIDERA_CHAT_ID: planChat.chatId,
          SIDERA_ROLE_ID: roleId
        }
      );
      expect(planDenied.code).toBe(1);
      expect((planDenied.errJson?.error as Record<string, unknown>)?.code).toBe(
        'cli_plan_mode_readonly'
      );

      // 10. Built-in skills guides include the new topic/subtopic/summarize documentation
      const cliGuide = await runCliJson(['skills', 'get', 'sidera-cli', '--json']);
      expect(cliGuide.code).toBe(0);
      expect(String((cliGuide.json!.data as Record<string, unknown>).content)).toContain(
        'chat topic rename'
      );
      expect(String((cliGuide.json!.data as Record<string, unknown>).content)).toContain(
        'chat summarize-title'
      );
      const orchGuide = await runCliJson(['skills', 'get', 'orchestration', '--json']);
      expect(orchGuide.code).toBe(0);
      expect(String((orchGuide.json!.data as Record<string, unknown>).content)).toContain(
        'Primary Topic'
      );
    } finally {
      unsubscribeUi();
    }
  });

  it('runs createRuntimeChatTitleSummarizer in an isolated empty temp cwd with plan mode & zero tools, cleans up temp dir, and falls back smoothly when busy', async () => {
    const startCalls: Array<Record<string, unknown>> = [];
    let capturedTempDir: string | undefined;

    const catalog = {
      getRole: vi.fn(async () => ({
        roleId: '11111111-1111-4111-8111-111111111111',
        name: 'Coder',
        revision: 3
      })),
      resolveExecution: vi.fn(async () => ({
        runnable: true,
        runtimeId: '22222222-2222-4222-8222-222222222222',
        role: { roleId: '11111111-1111-4111-8111-111111111111', revision: 3 },
        settings: {
          model: { providerId: 'codex', modelId: 'gpt-5' },
          authSource: 'native_current',
          credentialIds: []
        }
      }))
    };

    // 1. Normal succeeded run: verifies isolated empty cwd + plan mode + zero tools/MCP + no nativeSessionRef + cleanup
    const runtimeOk = {
      availability: { execution: 'available' },
      executions: {
        start: vi.fn(async (req: Record<string, unknown>) => {
          startCalls.push(req);
          capturedTempDir = String(req.workspaceDirectory);
          expect(existsSync(capturedTempDir)).toBe(true);
          return {
            operationId: String(req.operationId),
            status: 'accepted',
            executionId: 'exec-summary-1',
            state: 'running'
          };
        }),
        observe: vi.fn(async () => ({
          executionId: 'exec-summary-1',
          runtimeId: '22222222-2222-4222-8222-222222222222',
          state: 'succeeded',
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          lastEventSequence: 2
        })),
        events: vi.fn(async (_id: string, after: number) => ({
          executionId: 'exec-summary-1',
          events:
            after === 0
              ? [
                  {
                    executionId: 'exec-summary-1',
                    sequence: 1,
                    kind: 'reply.delta',
                    at: new Date().toISOString(),
                    data: { delta: '「SIDERA：修复 Worktree 并发清理锁」' }
                  }
                ]
              : [],
          nextSequence: 1,
          hasMore: false
        })),
        interrupt: vi.fn(async () => ({
          operationId: randomUUID(),
          executionId: 'exec-summary-1',
          status: 'accepted',
          state: 'interrupted'
        }))
      }
    } as unknown as Pick<RuntimeModule, 'availability' | 'executions'>;

    const summarizer = createRuntimeChatTitleSummarizer({
      catalog: catalog as never,
      runtime: runtimeOk,
      timeoutMs: 3000,
      pollIntervalMs: 20
    });

    const result = await summarizer.summarize({
      chatId: randomUUID(),
      roleId: '11111111-1111-4111-8111-111111111111',
      currentTitle: '新对话',
      titleSource: 'auto_initial',
      directory: '/repos/SIDERA',
      projectName: 'SIDERA',
      turns: [
        { turnNumber: 1, userText: '先看下这个项目', assistantText: '好的，已完成浏览。' },
        { turnNumber: 2, userText: '修复 Worktree 并发清理锁竞态', assistantText: '已定位锁顺序问题。' }
      ],
      manual: false,
      signal: new AbortController().signal
    });

    expect(result).toBe('修复 Worktree 并发清理锁');
    expect(startCalls).toHaveLength(1);
    const startReq = startCalls[0]!;
    expect(startReq.workspaceDirectory).not.toBe('/repos/SIDERA');
    expect(startReq.nativeSessionRef).toBeUndefined();
    const settings = startReq.settings as Record<string, unknown>;
    expect(settings.permissionMode).toBe('plan');
    expect(settings.scopeId).toBe('11111111-1111-4111-8111-111111111111');
    expect(settings.skills).toEqual([]);
    expect(settings.mcp).toEqual([]);
    // Temp directory MUST be cleaned up in finally
    expect(capturedTempDir).toBeDefined();
    expect(existsSync(capturedTempDir!)).toBe(false);
    await summarizer.close();

    // 2. Busy / rejected installation falls back cleanly to multi-turn heuristic without throwing
    const runtimeBusy = {
      availability: { execution: 'available' },
      executions: {
        start: vi.fn(async (req: Record<string, unknown>) => {
          capturedTempDir = String(req.workspaceDirectory);
          return {
            operationId: String(req.operationId),
            status: 'busy',
            reasonCode: 'installation_busy'
          };
        }),
        observe: vi.fn(),
        events: vi.fn(),
        interrupt: vi.fn()
      }
    } as unknown as Pick<RuntimeModule, 'availability' | 'executions'>;

    const busySummarizer = createRuntimeChatTitleSummarizer({
      catalog: catalog as never,
      runtime: runtimeBusy,
      timeoutMs: 1000
    });
    const fallbackTitle = await busySummarizer.summarize({
      chatId: randomUUID(),
      roleId: '11111111-1111-4111-8111-111111111111',
      currentTitle: '先看下这个项目',
      titleSource: 'auto_initial',
      projectName: 'SIDERA',
      turns: [
        { turnNumber: 1, userText: '先看下这个项目', assistantText: '好的。' },
        { turnNumber: 2, userText: '帮我排查 SSE 断流重连超时', assistantText: '分析完毕。' }
      ],
      manual: false,
      signal: new AbortController().signal
    });
    expect(fallbackTitle).toContain('SSE');
    expect(existsSync(capturedTempDir!)).toBe(false);
    await busySummarizer.close();
  });

  it('wires runtime titleSummarizer end-to-end in createSideraApp without touching original chat nativeSessionRef', async () => {
    const dataDir = temporaryDirectory('sidera-m4-e2e-data-');
    const workspaceRoot = temporaryDirectory('sidera-m4-e2e-ws-');
    const repoDir = initGitRepo(path.join(workspaceRoot, 'sidera-demo'));
    const fake = createFakeOarAdapter({
      replyForPrompt: (prompt) =>
        prompt.includes('<transcript>')
          ? '排查数据库锁等待问题'
          : '我已经检查了 SQLite WAL 配置，建议开启 busy_timeout。'
    });

    const workbench = await createSideraApp({
      dataDir,
      projectRoots: [workspaceRoot],
      runtimeOarAdapter: fake.adapter,
      chatTitleSummarizer: 'runtime',
      chatPollIntervalMs: 15
    });
    openApps.push(workbench);
    const { roleId } = await seedRole(workbench, dataDir, 'Debugger');

    const chat = await workbench.modules.chat.service.create({
      roleId,
      directory: repoDir
    });
    await workbench.modules.chat.service.submit(chat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '帮我排查数据库锁等待超时'
    });

    await waitFor(
      async () => (await workbench.modules.chat.service.read(chat.chatId)).title === '排查数据库锁等待问题'
    );
    const updated = await workbench.modules.chat.service.read(chat.chatId);
    expect(updated.titleSource).toBe('auto_summary');
    expect(updated.nativeSessionRef?.sessionId).toBe('oar-sess-1');

    // Verify summarizer ran in a distinct isolated temp directory in read-only plan mode without resume
    const summaryOpen = fake.opens.find((o) => o.prompt.includes('<transcript>'));
    expect(summaryOpen).toBeDefined();
    expect(summaryOpen!.codexSandboxMode).toBe('read-only');
    expect(summaryOpen!.resume).toBeUndefined();
    expect(summaryOpen!.cwd).not.toBe(repoDir);
    expect(existsSync(summaryOpen!.cwd)).toBe(false);
  });

  it('M4-R1-01 / QA-01: POST /api/chats/topics/rename with chatIds + projectDirectory updates external sibling Linked Worktrees and subdirectories atomically', async () => {
    const dataDir = temporaryDirectory('sidera-m4-r2-data-');
    const workspaceRoot = temporaryDirectory('sidera-m4-r2-ws-');
    const repoDir = initGitRepo(path.join(workspaceRoot, 'alpha-repo'));
    const siblingWtDir = path.join(workspaceRoot, 'alpha-repo-wt-billing');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/billing-export', siblingWtDir, 'main'], {
      cwd: repoDir
    });
    const realSiblingWt = realpathSync(siblingWtDir);
    const wtSubdir = path.join(realSiblingWt, 'packages', 'billing');
    mkdirSync(wtSubdir, { recursive: true });
    const unrelatedRepoDir = initGitRepo(path.join(workspaceRoot, 'other-repo'));

    const fake = createFakeOarAdapter();
    const workbench = await createSideraApp({
      dataDir,
      projectRoots: [workspaceRoot],
      runtimeOarAdapter: fake.adapter,
      chatPollIntervalMs: 15
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const { roleId } = await seedRole(workbench, dataDir, 'Lead');

    const chatMain = await workbench.modules.chat.service.create({
      roleId,
      directory: repoDir,
      title: '主仓总控',
      topic: 'Alpha 平台 Q4',
      subtopic: '总控'
    });
    const chatWt = await workbench.modules.chat.service.create({
      roleId,
      directory: realSiblingWt,
      title: '账单导出实现',
      topic: 'Alpha 平台 Q4',
      subtopic: '账单导出'
    });
    const chatWtSub = await workbench.modules.chat.service.create({
      roleId,
      directory: wtSubdir,
      title: '账单子目录测试',
      topic: 'Alpha 平台 Q4',
      subtopic: '账单导出'
    });
    const chatUnrelated = await workbench.modules.chat.service.create({
      roleId,
      directory: unrelatedRepoDir,
      title: '其他仓会话',
      topic: 'Other'
    });

    const uiEventsCaptured: string[] = [];
    const unsubscribe = workbench.uiEvents.subscribe((event) => {
      if (event.type === 'chats.changed' && typeof event.reason === 'string') {
        uiEventsCaptured.push(event.reason);
      }
    });

    try {
      // 1. GUI payload: subtopic rename on external sibling Linked Worktree + subdir with projectDirectory = repoRoot
      const subRenameRes = await workbench.app.inject({
        method: 'POST',
        url: '/api/chats/topics/rename',
        payload: {
          scope: 'subtopic',
          chatIds: [chatWt.chatId, chatWtSub.chatId],
          toValue: '账单导出 v2',
          projectDirectory: repoDir
        }
      });
      expect(subRenameRes.statusCode).toBe(200);
      expect(subRenameRes.json().data.updatedChatIds).toEqual(
        expect.arrayContaining([chatWt.chatId, chatWtSub.chatId])
      );
      expect((await workbench.modules.chat.service.read(chatWt.chatId)).subtopic).toBe('账单导出 v2');
      expect((await workbench.modules.chat.service.read(chatWtSub.chatId)).subtopic).toBe(
        '账单导出 v2'
      );
      expect(currentGitBranch(realSiblingWt)).toBe('feat/billing-export');

      // 2. GUI payload: primary topic rename across main + sibling Linked Worktree + subdir (and ignores unrelated repo chat)
      uiEventsCaptured.length = 0;
      const topicRenameRes = await workbench.app.inject({
        method: 'POST',
        url: '/api/chats/topics/rename',
        payload: {
          scope: 'topic',
          chatIds: [chatMain.chatId, chatWt.chatId, chatWtSub.chatId, chatUnrelated.chatId],
          toValue: 'Alpha 平台 Q4（终版）',
          projectDirectory: repoDir
        }
      });
      expect(topicRenameRes.statusCode).toBe(200);
      expect(topicRenameRes.json().data.updatedChatIds).toHaveLength(3);
      expect(topicRenameRes.json().data.updatedChatIds).toEqual(
        expect.arrayContaining([chatMain.chatId, chatWt.chatId, chatWtSub.chatId])
      );
      expect(topicRenameRes.json().data.updatedChatIds).not.toContain(chatUnrelated.chatId);
      expect((await workbench.modules.chat.service.read(chatUnrelated.chatId)).topic).toBe('Other');
      // HERO: single coalesced UI event for the entire 3-chat batch
      expect(uiEventsCaptured).toEqual(['topic_group_renamed']);

      // 3. GUI payload: reset Linked Worktree subtopic back to default (null)
      const subResetRes = await workbench.app.inject({
        method: 'POST',
        url: '/api/chats/topics/rename',
        payload: {
          scope: 'subtopic',
          chatIds: [chatWt.chatId, chatWtSub.chatId],
          toValue: null,
          projectDirectory: repoDir
        }
      });
      expect(subResetRes.statusCode).toBe(200);
      expect(subResetRes.json().data.updatedChatIds).toEqual(
        expect.arrayContaining([chatWt.chatId, chatWtSub.chatId])
      );
      expect((await workbench.modules.chat.service.read(chatWt.chatId)).subtopic).toBeUndefined();
      expect((await workbench.modules.chat.service.read(chatWtSub.chatId)).subtopic).toBeUndefined();

      // 4. CLI topic rename --project <repoDir> also matches subdirectory chats under Linked Worktree
      const cliSubdirRename = await runCliJson([
        'chat',
        'topic',
        'rename',
        '--project',
        repoDir,
        '--to',
        'Alpha CLI 全仓统一',
        '--data-dir',
        dataDir,
        '--json'
      ]);
      expect(cliSubdirRename.code, cliSubdirRename.err).toBe(0);
      expect((cliSubdirRename.json!.data as { updatedChatIds: string[] }).updatedChatIds).toEqual(
        expect.arrayContaining([chatMain.chatId, chatWt.chatId, chatWtSub.chatId])
      );
      expect((await workbench.modules.chat.service.read(chatWtSub.chatId)).topic).toBe(
        'Alpha CLI 全仓统一'
      );
    } finally {
      unsubscribe();
    }
  });
});
