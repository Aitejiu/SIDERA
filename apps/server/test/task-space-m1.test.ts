import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { runSideraCli } from '../src/cli/runner.js';
import type { UiEvent } from '../src/cli/ui-events.js';
import {
  applyTaskSpaceMigrations,
  redactSharedConversationSecrets,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceError,
  TaskSpaceStore,
  type ProjectIdentity,
  type TaskConversationTurn,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskSpaceCaller
} from '../src/task-space/index.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-task-space-m1-'): string {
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
  writeFileSync(path.join(repoDir, 'README.md'), '# Task Space Test Repo\n', 'utf8');
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function createScriptedOarAdapter(
  replyForInput: (input: string) => string = (input) => `Ack: ${input}`
): OarRuntimeAdapter {
  return {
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
    providers: async () => [
      { id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }
    ] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model' }]
    }),
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOptions) => {
      const sessionId = sessionOptions.resume ?? randomUUID();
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
        for (const l of listeners) l(full);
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
        async prompt(input: string, promptOpts?: { inputId?: string }) {
          const inputId = promptOpts?.inputId ?? randomUUID();
          const reply = replyForInput(input);
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            emit({ kind: 'text_delta', text: reply });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
          });
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          return { kind: 'aborted' as const };
        },
        async setModel() {},
        async setEffort() {},
        async compact() {
          return { kind: 'compacted' as const };
        },
        async close() {}
      } as never;
    }
  };
}

async function runCliCapture(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
  } = {}
): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly json?: Record<string, unknown>;
}> {
  let stdout = '';
  let stderr = '';
  const code = await runSideraCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd })
  });
  let json: Record<string, unknown> | undefined;
  const raw = (code === 0 ? stdout : stderr).trim();
  if (raw.startsWith('{')) {
    try {
      json = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // Non-JSON output
    }
  }
  return { code, stdout, stderr, ...(json === undefined ? {} : { json }) };
}

async function waitForChatIdle(app: SideraApp, chatId: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const summary = await app.modules.chat.service.read(chatId);
    const inputs = await app.modules.chat.service.inputs(chatId, { limit: 200 });
    const busy =
      summary.currentInputId !== undefined ||
      summary.currentExecutionId !== undefined ||
      inputs.some((i) => i.status === 'pending' || i.status === 'running' || i.status === 'preparing');
    if (!busy) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for chat ${chatId} to settle.`);
}

async function setupServerWithRoles(options: {
  readonly projectRoots?: readonly string[];
  readonly strictProjectRoots?: boolean;
  readonly replyForInput?: (input: string) => string;
} = {}): Promise<{
  readonly sidera: SideraApp;
  readonly dataDir: string;
  readonly baseUrl: string;
  readonly managerRoleId: string;
  readonly coderRoleId: string;
  readonly reviewerRoleId: string;
}> {
  const dataDir = temporaryDirectory('sidera-ts-data-');
  const fakeBinDir = temporaryDirectory('sidera-ts-bin-');
  const fakeCodexBin = path.join(fakeBinDir, 'codex');
  writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const sidera = await createSideraApp({
    dataDir,
    runtimeOarAdapter: createScriptedOarAdapter(options.replyForInput),
    chatTitleSummarizer: null,
    dispatchQuietWindowMs: 20,
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots }),
    ...(options.strictProjectRoots === undefined
      ? {}
      : { strictProjectRoots: options.strictProjectRoots })
  });
  openApps.push(sidera);

  const address = await sidera.app.listen({ host: '127.0.0.1', port: 0 });
  const runtimeInst = await sidera.modules.runtime.installations.register({
    kind: 'codex',
    executablePath: fakeCodexBin
  });
  const runtimeConfig = await sidera.modules.catalog.service.createRuntimeConfig({
    name: 'Codex Default',
    runtimeId: runtimeInst.runtimeId,
    authSource: 'native_current',
    model: { providerId: 'codex', modelId: 'default-model' }
  });
  const managerRole = await sidera.modules.catalog.service.createRole({
    name: 'Manager',
    description: 'Project task manager',
    instructions: 'Coordinate project tasks.',
    runtimeConfigId: runtimeConfig.runtimeConfigId
  });
  const coderRole = await sidera.modules.catalog.service.createRole({
    name: 'Coder',
    description: 'Feature implementer',
    instructions: 'Implement changes.',
    runtimeConfigId: runtimeConfig.runtimeConfigId
  });
  const reviewerRole = await sidera.modules.catalog.service.createRole({
    name: 'Reviewer',
    description: 'Read-only code reviewer',
    instructions: 'Review changes read-only.',
    runtimeConfigId: runtimeConfig.runtimeConfigId,
    permissionMode: 'plan'
  });

  return {
    sidera,
    dataDir,
    baseUrl: address,
    managerRoleId: managerRole.roleId,
    coderRoleId: coderRole.roleId,
    reviewerRoleId: reviewerRole.roleId
  };
}

describe('TASK-SPACE-M1 low-coupling deep-module boundary check', () => {
  it('keeps core task-space files free of direct @sidera/*, DispatchCoordinator, or WorktreeManager imports', () => {
    const coreFiles = [
      'contracts.ts',
      'migrations.ts',
      'redact.ts',
      'retriever.ts',
      'store.ts',
      'coordinator.ts'
    ];
    const forbidden = [
      '@sidera/chat',
      '@sidera/catalog',
      '@sidera/runtime',
      'DispatchCoordinator',
      'WorktreeManager',
      'dispatch-coordinator',
      'worktree-manager'
    ];
    for (const file of coreFiles) {
      const text = readFileSync(path.resolve('apps/server/src/task-space', file), 'utf8');
      for (const token of forbidden) {
        expect(text, `${file} must not reference ${token}`).not.toContain(token);
      }
    }
  });
});

describe('TASK-SPACE-M1 redaction & FTS5 hybrid retriever', () => {
  it('redacts all 9 secret classes before persistence', () => {
    const raw = [
      'Authorization: Bearer sk-live-1234567890abcdefghijklmnop',
      'x-sidera-cli-token: sidera-v1.eyJ2IjoxfQ.abcdef1234567890XYZ',
      '{"localCliToken":"tok_secret_99887766","api_key":"AIzaSyD-12345678901234567890","password":"myDbPassword99"}',
      'HTTPS_PROXY=http://alice:supersecret@127.0.0.1:7897',
      'SIDERA_CALLER_TOKEN= sdr_caller_abcdef1234567890',
      'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuv',
      'AWS_KEY=AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
      'Normal code identifier: tax_rate_bps = 825'
    ].join('\n');

    const clean = redactSharedConversationSecrets(raw);

    expect(clean).not.toContain('sk-live-1234567890');
    expect(clean).not.toContain('sidera-v1.eyJ2IjoxfQ');
    expect(clean).not.toContain('tok_secret_99887766');
    expect(clean).not.toContain('AIzaSyD-12345678901234567890');
    expect(clean).not.toContain('myDbPassword99');
    expect(clean).not.toContain('supersecret');
    expect(clean).not.toContain('sdr_caller_abcdef1234567890');
    expect(clean).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwx');
    expect(clean).not.toContain('ghp_1234567890abcdefghijklmnopqrstuv');
    expect(clean).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(clean).not.toContain('MIIEpAIBAAKCAQEA1234567890');
    expect(clean).toContain('[REDACTED]');
    expect(clean).toContain('tax_rate_bps = 825');
    // R2-03: strictly idempotent on repeated redaction (no trailing extra `]`)
    expect(clean).toContain('Authorization: Bearer [REDACTED]');
    expect(clean).not.toContain('Authorization: Bearer [REDACTED]]');
    expect(clean).toContain('x-sidera-cli-token: [REDACTED]');
    expect(clean).not.toContain('x-sidera-cli-token: [REDACTED]]');
    expect(redactSharedConversationSecrets(clean)).toBe(clean);
  });

  it('indexes completed turns with FTS5 BM25 (>=3 chars), 2-char CJK fallback, LIKE wildcard escaping, special punctuation safety, and window expansion', () => {
    const db = new Database(':memory:');
    try {
      expect(SERVER_TASK_SPACE_MIGRATIONS.map((m) => m.id)).toEqual([
        '0002-task-space',
        '0003-task-space-collaboration',
        '0004-task-space-demands'
      ]);
      applyTaskSpaceMigrations(db);
      const retriever = new TaskConversationRetriever(db);

      retriever.indexTurns('shr_test01', [
        {
          turnIndex: 1,
          userText: '我们先看目录结构',
          assistantText: '目录包含 packages 与 apps，基础包保持无头可组合。',
          timestamp: '2026-12-13T10:00:00.000Z'
        },
        {
          turnIndex: 2,
          userText: '账单导出 CSV 要不要含税率？',
          assistantText:
            '确定保留 tax_rate_bps 字段并默认按不含税与含税双列导出；Token 绝不落盘 Bearer sk-live-secret1234567890abcd',
          timestamp: '2026-12-13T10:05:00.000Z'
        },
        {
          turnIndex: 3,
          userText: '遇到超时怎么报错？',
          assistantText: '统一返回 worktree_chat_stop_timeout 409 (error="timeout") *retry* -flag',
          timestamp: '2026-12-13T10:10:00.000Z'
        }
      ]);

      const codeHits = retriever.searchTurns('shr_test01', 'tax_rate_bps', 5);
      expect(codeHits).toHaveLength(1);
      expect(codeHits[0]?.turnIndex).toBe(2);
      expect(codeHits[0]?.matchedVia).toBe('fts5');
      expect(codeHits[0]?.assistantText).not.toContain('sk-live-secret1234567890abcd');
      expect(codeHits[0]?.assistantText).toContain('[REDACTED]');

      const shortCjkHits = retriever.searchTurns('shr_test01', '税率', 5);
      expect(shortCjkHits).toHaveLength(1);
      expect(shortCjkHits[0]?.turnIndex).toBe(2);
      expect(shortCjkHits[0]?.matchedVia).toBe('like_fallback');

      // Escaped LIKE wildcards must not act as SQL wildcards
      const percentHits = retriever.searchTurns('shr_test01', '%', 5);
      expect(percentHits).toHaveLength(0);

      // Special punctuation that would throw `fts5: syntax error` if unescaped must never crash
      const specialHits = retriever.searchTurns('shr_test01', 'error="timeout" *retry* (409) -flag', 5);
      expect(specialHits.length).toBeGreaterThanOrEqual(1);
      expect(specialHits[0]?.turnIndex).toBe(3);

      const punctuationOnly = retriever.searchTurns('shr_test01', '"()*:-', 5);
      expect(Array.isArray(punctuationOnly)).toBe(true);

      const windowTurns = retriever.readTurnWindow('shr_test01', 2, 1);
      expect(windowTurns.map((t) => t.turnIndex)).toEqual([1, 2, 3]);
    } finally {
      db.close();
    }
  });
});

describe('TASK-SPACE-M1 TaskSpaceCoordinator white-box (in-memory fake bridge)', () => {
  interface FakeHarness {
    readonly db: Database.Database;
    readonly coordinator: TaskSpaceCoordinator;
    readonly pulses: Map<string, TaskExecutionPulse>;
    readonly chats: Map<
      string,
      {
        readonly title: string;
        readonly directory: string | null;
        readonly parentChatId?: string | null;
        readonly roleId?: string;
        readonly turns: readonly TaskConversationTurn[];
      }
    >;
    readonly roles: Map<string, { readonly roleId: string; readonly name: string; readonly archived: boolean }>;
    readonly deliveredPrompts: {
      readonly chatId: string;
      readonly prompt: string;
      readonly inputId: string;
      readonly directory?: string;
    }[];
    readonly repliedQuestions: { readonly dispatchId: string; readonly questionId?: string; readonly answer: string }[];
    pulseBatchCalls: number;
    failNextDelivery: boolean;
    onDeliver?: (input: { readonly prompt: string; readonly directory?: string }) => void;
  }

  function createFakeHarness(): FakeHarness {
    const db = new Database(':memory:');
    applyTaskSpaceMigrations(db);
    const retriever = new TaskConversationRetriever(db);
    const store = new TaskSpaceStore(db, retriever);
    const pulses = new Map<string, TaskExecutionPulse>();
    const chats = new Map<
      string,
      {
        readonly title: string;
        readonly directory: string | null;
        readonly parentChatId?: string | null;
        readonly roleId?: string;
        readonly turns: readonly TaskConversationTurn[];
      }
    >();
    const roles = new Map<string, { readonly roleId: string; readonly name: string; readonly archived: boolean }>([
      ['role-manager', { roleId: 'role-manager', name: 'Manager', archived: false }],
      ['role-coder', { roleId: 'role-coder', name: 'Coder', archived: false }],
      ['role-archived', { roleId: 'role-archived', name: 'Retired', archived: true }]
    ]);
    const deliveredPrompts: {
      readonly chatId: string;
      readonly prompt: string;
      readonly inputId: string;
      readonly directory?: string;
    }[] = [];
    const repliedQuestions: { readonly dispatchId: string; readonly questionId?: string; readonly answer: string }[] = [];

    const harness: FakeHarness = {
      db,
      coordinator: null as unknown as TaskSpaceCoordinator,
      pulses,
      chats,
      roles,
      deliveredPrompts,
      repliedQuestions,
      pulseBatchCalls: 0,
      failNextDelivery: false
    };

    const bridge: TaskExecutionBridge = {
      async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
        if (directory.includes('symlink')) {
          throw new TaskSpaceError(403, 'workspace_symlink_refused', 'Symlink refused.');
        }
        if (directory === '/repo' || directory === '/repo/packages/api') {
          return { projectKey: '/repo', displayName: 'repo', branch: 'main', isWorktree: false };
        }
        if (directory === '/repo-wt-billing') {
          return {
            projectKey: '/repo',
            displayName: 'repo',
            branch: 'feat/billing',
            isWorktree: true
          };
        }
        return {
          projectKey: directory,
          displayName: path.basename(directory) || directory,
          branch: null,
          isWorktree: false
        };
      },
      async readExecutionPulses(links) {
        harness.pulseBatchCalls += 1;
        const out = new Map<string, TaskExecutionPulse>();
        for (const link of links) {
          if (link.chatId && pulses.has(link.chatId)) {
            out.set(link.chatId, pulses.get(link.chatId)!);
          } else if (link.dispatchId && pulses.has(link.dispatchId)) {
            out.set(link.dispatchId, pulses.get(link.dispatchId)!);
          }
        }
        return out;
      },
      async readCompletedTurns(chatId) {
        return chats.get(chatId) ?? null;
      },
      async summarizeConversationDraft({ title, turns }) {
        return `Summary(${title}): ${turns.length} turns`;
      },
      async deliverHandoffPrompt(input) {
        harness.onDeliver?.({
          prompt: input.prompt,
          ...(input.createIfMissing?.directory === undefined
            ? {}
            : { directory: input.createIfMissing.directory })
        });
        if (harness.failNextDelivery) {
          harness.failNextDelivery = false;
          throw new TaskSpaceError(503, 'delivery_failed', 'Simulated delivery failure.');
        }
        const chatId = input.targetChatId ?? `chat_${deliveredPrompts.length + 1}`;
        const inputId = `inp_${deliveredPrompts.length + 1}`;
        deliveredPrompts.push({
          chatId,
          prompt: input.prompt,
          inputId,
          ...(input.createIfMissing?.directory === undefined
            ? {}
            : { directory: input.createIfMissing.directory })
        });
        if (!chats.has(chatId)) {
          chats.set(chatId, {
            title: input.createIfMissing?.title ?? 'Delivered Chat',
            directory: input.createIfMissing?.directory ?? null,
            ...(input.createIfMissing?.roleId === undefined
              ? {}
              : { roleId: input.createIfMissing.roleId }),
            turns: []
          });
        }
        return { chatId, inputId };
      },
      async replyPendingQuestion(input) {
        repliedQuestions.push({
          dispatchId: input.dispatchId,
          ...(input.questionId === undefined ? {} : { questionId: input.questionId }),
          answer: input.answer
        });
      },
      async resolveRole(roleRef) {
        if (roles.has(roleRef)) return roles.get(roleRef)!;
        for (const r of roles.values()) {
          if (r.name.toLowerCase() === roleRef.toLowerCase()) return r;
        }
        return null;
      }
    };

    const coordinator = new TaskSpaceCoordinator({ store, retriever, bridge });
    (harness as { coordinator: TaskSpaceCoordinator }).coordinator = coordinator;
    return harness;
  }

  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('normalizes linked worktrees to the same projectKey, stays silent when empty, and enforces expectedRevision CAS', async () => {
    const h = createFakeHarness();
    try {
      // Reading an empty board must not create a persisted task_spaces row or noisy summary
      const emptyBoard = await h.coordinator.getProjectBoard('/repo', owner);
      expect(emptyBoard.space.revision).toBe(0);
      expect(emptyBoard.stats.total).toBe(0);
      expect(await h.coordinator.listProjectSummaries(owner)).toHaveLength(0);

      // Creating a task via a linked worktree lands in the same main repo projectKey
      const created = await h.coordinator.createTask(
        {
          project: '/repo-wt-billing',
          title: 'Add billing CSV export',
          category: 'feature',
          worktreePath: '/repo-wt-billing'
        },
        owner
      );
      expect(created.projectKey).toBe('/repo');
      expect(created.branch).toBe('feat/billing');
      expect(created.revision).toBe(1);

      const boardFromMain = await h.coordinator.getProjectBoard('/repo', owner);
      expect(boardFromMain.tasks.map((t) => t.taskId)).toEqual([created.taskId]);

      const summaries = await h.coordinator.listProjectSummaries(owner);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({ projectKey: '/repo', total: 1, backlog: 1 });

      // Stale expectedRevision throws 409 revision_conflict
      await h.coordinator.updateTask(
        created.taskId,
        { progressSummary: 'v2', expectedRevision: 1 },
        owner
      );
      await expect(
        h.coordinator.updateTask(created.taskId, { progressSummary: 'stale', expectedRevision: 1 }, owner)
      ).rejects.toMatchObject({ statusCode: 409, code: 'revision_conflict' });

      // Stale board revision throws 409 revision_conflict
      await h.coordinator.updateProjectBoard(
        { project: '/repo', blackboardMarkdown: 'Rule 1', expectedRevision: 1 },
        owner
      );
      await expect(
        h.coordinator.updateProjectBoard(
          { project: '/repo', blackboardMarkdown: 'Stale', expectedRevision: 1 },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'revision_conflict' });
    } finally {
      h.db.close();
    }
  });

  it('synthesizes live needs_me pulses in one O(1) batch, degrades orphaned/archived chats gracefully, and recovers after human_reply', async () => {
    const h = createFakeHarness();
    try {
      const tQuestion = await h.coordinator.createTask(
        {
          project: '/repo',
          title: 'Task waiting answer',
          status: 'in_progress',
          activeChatId: 'chat-q',
          activeDispatchId: 'dsp-q'
        },
        owner
      );
      const tError = await h.coordinator.createTask(
        {
          project: '/repo',
          title: 'Task paused error',
          status: 'in_progress',
          activeChatId: 'chat-err'
        },
        owner
      );
      const tOrphan = await h.coordinator.createTask(
        {
          project: '/repo',
          title: 'Task detached chat',
          status: 'in_progress',
          activeChatId: 'chat-deleted'
        },
        owner
      );

      h.pulses.set('chat-q', {
        chatId: 'chat-q',
        exists: true,
        archived: false,
        title: 'Worker Q',
        runState: 'waiting_answer',
        todoSummary: { completed: 1, total: 3, activeText: 'Wait for spec' },
        pendingQuestion: {
          dispatchId: 'dsp-q',
          questionId: 'q_1234',
          prompt: 'Keep CSV header on empty export?'
        }
      });
      h.pulses.set('chat-err', {
        chatId: 'chat-err',
        exists: true,
        archived: false,
        title: 'Worker Err',
        runState: 'paused_error'
      });
      h.pulses.set('chat-deleted', {
        chatId: 'chat-deleted',
        exists: false,
        archived: false,
        title: '',
        runState: 'idle'
      });

      const beforeCalls = h.pulseBatchCalls;
      const board = await h.coordinator.getProjectBoard('/repo', owner);
      // Exactly 1 batch call for all 3 linked tasks!
      expect(h.pulseBatchCalls - beforeCalls).toBe(1);
      expect(board.stats).toEqual({ total: 3, backlog: 0, inProgress: 1, needsMe: 2, done: 0 });

      const vQ = board.tasks.find((t) => t.taskId === tQuestion.taskId)!;
      expect(vQ.status).toBe('in_progress');
      expect(vQ.effectiveStatus).toBe('needs_me');
      expect(vQ.effectiveNeedsMeReason).toBe('question');
      expect(vQ.pulse?.pendingQuestion?.prompt).toBe('Keep CSV header on empty export?');

      const vErr = board.tasks.find((t) => t.taskId === tError.taskId)!;
      expect(vErr.effectiveStatus).toBe('needs_me');
      expect(vErr.effectiveNeedsMeReason).toBe('blocked');

      const vOrphan = board.tasks.find((t) => t.taskId === tOrphan.taskId)!;
      expect(vOrphan.sessionDetached).toBe(true);
      expect(vOrphan.pulse?.sessionDetached).toBe(true);
      expect(vOrphan.effectiveStatus).toBe('in_progress');

      // Filtering listTasks by effectiveStatus === 'needs_me' returns both dynamically upgraded cards
      const needsMeList = await h.coordinator.listTasks('/repo', { status: 'needs_me' }, owner);
      expect(needsMeList.tasks.map((t) => t.taskId).sort()).toEqual(
        [tQuestion.taskId, tError.taskId].sort()
      );

      // Human inline reply calls replyPendingQuestion and lets pulse transition cleanly back to in_progress
      const replyRes = await h.coordinator.handoffTask(
        tQuestion.taskId,
        { kind: 'human_reply', note: 'Yes, keep CSV headers.' },
        owner
      );
      expect(h.repliedQuestions).toEqual([
        { dispatchId: 'dsp-q', questionId: 'q_1234', answer: 'Yes, keep CSV headers.' }
      ]);
      expect(replyRes.handoff.kind).toBe('human_reply');

      h.pulses.set('chat-q', {
        chatId: 'chat-q',
        exists: true,
        archived: false,
        title: 'Worker Q',
        runState: 'running'
      });
      const afterBoard = await h.coordinator.getProjectBoard('/repo', owner);
      const vQAfter = afterBoard.tasks.find((t) => t.taskId === tQuestion.taskId)!;
      expect(vQAfter.effectiveStatus).toBe('in_progress');
      expect(vQAfter.effectiveNeedsMeReason).toBeNull();
    } finally {
      h.db.close();
    }
  });

  it('validates roles and commits role_relay handoff atomically after delivery (zero dirty state on delivery failure)', async () => {
    const h = createFakeHarness();
    try {
      await h.coordinator.updateProjectBoard(
        { project: '/repo', blackboardMarkdown: 'Always emit UTF-8 CSV with tax_rate_bps.' },
        owner
      );
      h.chats.set('chat-source', {
        title: 'Design Discussion',
        directory: '/repo',
        roleId: 'role-manager',
        turns: [
          {
            turnIndex: 1,
            userText: '账单税率字段怎么定？',
            assistantText: '用 tax_rate_bps 整数基点表示，密钥 Bearer sk-live-secret999999999999999 不落盘',
            timestamp: '2026-12-13T10:00:00.000Z'
          }
        ]
      });
      const task = await h.coordinator.createTask(
        {
          project: '/repo',
          title: 'Implement billing export',
          goalSummary: 'Export CSV with tax_rate_bps',
          activeChatId: 'chat-source'
        },
        owner
      );

      // Unknown or archived role fails BEFORE any prompt delivery
      await expect(
        h.coordinator.handoffTask(task.taskId, { kind: 'role_relay', toRoleId: 'NonExistent' }, owner)
      ).rejects.toMatchObject({ statusCode: 404, code: 'role_not_found' });
      await expect(
        h.coordinator.handoffTask(task.taskId, { kind: 'role_relay', toRoleId: 'Retired' }, owner)
      ).rejects.toMatchObject({ statusCode: 409, code: 'role_archived' });
      expect(h.deliveredPrompts).toHaveLength(0);

      // Delivery failure leaves task status, revision, handoffs, and shares untouched
      h.failNextDelivery = true;
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          { kind: 'role_relay', toRoleId: 'Coder', note: 'Start coding', shareSourceChat: true },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 503, code: 'delivery_failed' });
      const detailAfterFail = await h.coordinator.getTaskDetail(task.taskId, owner);
      expect(detailAfterFail.task.status).toBe('backlog');
      expect(detailAfterFail.task.revision).toBe(1);
      expect(detailAfterFail.handoffs).toHaveLength(0);
      expect(detailAfterFail.shares).toHaveLength(0);

      // Successful handoff creates searchable snapshot, delivers capsule, and commits atomically
      const relayed = await h.coordinator.handoffTask(
        task.taskId,
        { kind: 'role_relay', toRoleId: 'Coder', note: 'Start coding', shareSourceChat: true },
        owner
      );
      expect(relayed.task.status).toBe('in_progress');
      expect(relayed.task.ownerRoleId).toBe('role-coder');
      expect(relayed.task.activeChatId).toBe(relayed.deliveredChatId);
      expect(relayed.share?.searchable).toBe(true);
      expect(h.deliveredPrompts[0]?.prompt).toContain(relayed.share!.shareId);
      expect(h.deliveredPrompts[0]?.prompt).toContain('sidera task search-shared');
      expect(h.deliveredPrompts[0]?.prompt).toContain('tax_rate_bps');
      expect(h.deliveredPrompts[0]?.prompt).not.toContain('sk-live-secret999999999999999');
    } finally {
      h.db.close();
    }
  });

  it('enforces plan_mode_readonly, project scope fence, and null !== null daily-chat ShareGrant isolation', async () => {
    const h = createFakeHarness();
    try {
      h.chats.set('daily-chat-a', {
        title: 'Private Daily A',
        directory: null,
        turns: [
          {
            turnIndex: 1,
            userText: '私人日程计划',
            assistantText: '周三下午 3 点牙医预约',
            timestamp: '2026-12-13T09:00:00.000Z'
          }
        ]
      });
      h.chats.set('daily-chat-b', { title: 'Private Daily B', directory: null, turns: [] });
      h.chats.set('daily-chat-c', { title: 'Private Daily C', directory: null, turns: [] });

      const planAgent: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'plan-chat',
        roleId: 'role-reviewer',
        permissionMode: 'plan',
        projectKey: '/repo',
        workspaceDirectory: '/repo'
      };
      const otherProjectAgent: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'other-proj-chat',
        roleId: 'role-coder',
        permissionMode: 'full-access',
        projectKey: '/other-repo',
        workspaceDirectory: '/other-repo'
      };
      const dailyAgentB: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-chat-b',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      const dailyAgentC: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-chat-c',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };

      const task = await h.coordinator.createTask({ project: '/repo', title: 'Scoped task' }, owner);

      // plan mode rejects all writes with 403 plan_mode_readonly
      await expect(
        h.coordinator.createTask({ project: '/repo', title: 'Blocked' }, planAgent)
      ).rejects.toMatchObject({ statusCode: 403, code: 'plan_mode_readonly' });
      await expect(
        h.coordinator.updateTask(task.taskId, { progressSummary: 'nope' }, planAgent)
      ).rejects.toMatchObject({ statusCode: 403, code: 'plan_mode_readonly' });
      await expect(
        h.coordinator.updateProjectBoard({ project: '/repo', appendBlackboardMarkdown: 'x' }, planAgent)
      ).rejects.toMatchObject({ statusCode: 403, code: 'plan_mode_readonly' });

      // plan mode reads within its own project are allowed
      const planBoard = await h.coordinator.getProjectBoard('/repo', planAgent);
      expect(planBoard.tasks).toHaveLength(1);

      // cross-project reads/writes rejected with 403 task_project_forbidden
      await expect(h.coordinator.getProjectBoard('/repo', otherProjectAgent)).rejects.toMatchObject({
        statusCode: 403,
        code: 'task_project_forbidden'
      });
      await expect(h.coordinator.getTaskDetail(task.taskId, otherProjectAgent)).rejects.toMatchObject({
        statusCode: 403,
        code: 'task_project_forbidden'
      });

      // Share Private Daily A directly to Private Daily B (projectKey === null)
      const privateShare = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'daily-chat-a',
          mode: 'summary_and_index',
          targetKind: 'chat',
          targetChatId: 'daily-chat-b',
          searchable: true
        },
        owner
      );
      expect(privateShare.share.projectKey).toBeNull();

      // Daily B (explicit targetChatId) CAN search and read
      const hitB = await h.coordinator.searchSharedConversation(
        privateShare.share.shareId,
        '牙医',
        5,
        dailyAgentB
      );
      expect(hitB.totalHits).toBe(1);

      // Daily C (projectKey === null, NOT target/source) MUST be rejected (`null !== null`)!
      await expect(
        h.coordinator.searchSharedConversation(privateShare.share.shareId, '牙医', 5, dailyAgentC)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });
      await expect(
        h.coordinator.readSharedConversationTurns(privateShare.share.shareId, 1, 1, dailyAgentC)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });

      // Agent session in /repo cannot deliver a share or handoff into an unrelated daily private chat
      h.chats.set('repo-agent-chat', { title: 'Repo Agent', directory: '/repo', turns: [] });
      const repoAgent: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'repo-agent-chat',
        roleId: 'role-coder',
        permissionMode: 'full-access',
        projectKey: '/repo',
        workspaceDirectory: '/repo'
      };
      await expect(
        h.coordinator.createConversationShare(
          {
            sourceChatId: 'repo-agent-chat',
            mode: 'summary_and_index',
            targetKind: 'chat',
            targetChatId: 'daily-chat-c',
            summaryMarkdown: 'Attempt leak'
          },
          repoAgent
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          { kind: 'role_relay', toRoleId: 'Coder', toChatId: 'daily-chat-c' },
          repoAgent
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'task_project_forbidden' });

      // Failed one-step createTask with assignRoleId rolls back freshly created task cleanly
      const beforeCount = (await h.coordinator.getProjectBoard('/repo', owner)).tasks.length;
      h.failNextDelivery = true;
      await expect(
        h.coordinator.createTask(
          { project: '/repo', title: 'Rollback me', assignRoleId: 'Coder' },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 503, code: 'delivery_failed' });
      expect((await h.coordinator.getProjectBoard('/repo', owner)).tasks.length).toBe(beforeCount);

      // Revoking share immediately denies even Daily B
      await h.coordinator.revokeConversationShare(privateShare.share.shareId, owner);
      await expect(
        h.coordinator.searchSharedConversation(privateShare.share.shareId, '牙医', 5, dailyAgentB)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });
    } finally {
      h.db.close();
    }
  });

  it('R2-01 & R2-02: enforces worktree/needsMeReason validation in rework & human_takeover and agent_session scope + pre-persist ordering in createTargetChat', async () => {
    const h = createFakeHarness();
    try {
      const task = await h.coordinator.createTask(
        { project: '/repo', title: 'R2 hardened handoff task' },
        owner
      );

      // R2-01: review_verdict (rework) rejects cross-project and symlink worktreePath before delivery
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          {
            kind: 'review_verdict',
            verdict: 'rework',
            toRoleId: 'Coder',
            worktreePath: '/other-repo',
            note: 'Cross-project escape attempt'
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'task_project_forbidden' });
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          {
            kind: 'review_verdict',
            verdict: 'rework',
            toRoleId: 'Coder',
            worktreePath: '/repo/symlink-escape',
            note: 'Symlink escape attempt'
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'workspace_symlink_refused' });
      expect(h.deliveredPrompts).toHaveLength(0);

      // Valid same-repo linked worktree on rework syncs BOTH task_handoffs and task_items.{worktreePath, branch}
      const reworked = await h.coordinator.handoffTask(
        task.taskId,
        {
          kind: 'review_verdict',
          verdict: 'rework',
          toRoleId: 'Coder',
          worktreePath: '/repo-wt-billing',
          note: 'Fix edge case on billing worktree'
        },
        owner
      );
      expect(reworked.task.worktreePath).toBe('/repo-wt-billing');
      expect(reworked.task.branch).toBe('feat/billing');
      expect(reworked.handoff.worktreePath).toBe('/repo-wt-billing');
      expect(reworked.handoff.branch).toBe('feat/billing');
      expect(h.deliveredPrompts[0]?.directory).toBe('/repo-wt-billing');

      // R2-01: human_takeover rejects invalid needsMeReason (400), cross-project (403), and symlink (403)
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          {
            kind: 'human_takeover',
            needsMeReason: 'bogus_reason' as never
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          {
            kind: 'human_takeover',
            worktreePath: '/other-repo'
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'task_project_forbidden' });
      await expect(
        h.coordinator.handoffTask(
          task.taskId,
          {
            kind: 'human_takeover',
            worktreePath: '/repo/symlink-bad'
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'workspace_symlink_refused' });

      // Valid human_takeover updates task_items.{worktreePath, branch, needsMeReason}
      const takenOver = await h.coordinator.handoffTask(
        task.taskId,
        {
          kind: 'human_takeover',
          worktreePath: '/repo',
          needsMeReason: 'review',
          note: 'Taking over on main repo'
        },
        owner
      );
      expect(takenOver.task.worktreePath).toBe('/repo');
      expect(takenOver.task.branch).toBe('main');
      expect(takenOver.task.needsMeReason).toBe('review');
      expect(takenOver.handoff.worktreePath).toBe('/repo');
      expect(takenOver.handoff.branch).toBe('main');

      // R2-02: createTargetChat scope fence & pre-persist/backfill/rollback ordering
      h.chats.set('daily-agent-src', {
        title: 'Daily Source',
        directory: null,
        turns: [
          {
            turnIndex: 1,
            userText: '日常私聊问题',
            assistantText: '日常私聊回答',
            timestamp: '2026-12-13T10:00:00.000Z'
          }
        ]
      });
      h.chats.set('repo-agent-src', {
        title: 'Repo Source',
        directory: '/repo-wt-billing',
        turns: [
          {
            turnIndex: 1,
            userText: '税率常量怎么设？',
            assistantText: '使用 tax_rate_bps = 10000',
            timestamp: '2026-12-13T10:00:00.000Z'
          }
        ]
      });

      const dailyAgent: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-agent-src',
        roleId: 'role-coder',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      const repoAgent: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'repo-agent-src',
        roleId: 'role-coder',
        permissionMode: 'full-access',
        projectKey: '/repo',
        workspaceDirectory: '/repo-wt-billing'
      };

      // No-directory agent_session omitting directory is rejected (403 task_project_forbidden)
      await expect(
        h.coordinator.createConversationShare(
          {
            sourceChatId: 'daily-agent-src',
            mode: 'summary_and_index',
            targetKind: 'chat',
            createTargetChat: { roleId: 'Coder' }
          },
          dailyAgent
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'task_project_forbidden' });

      // Project agent_session omitting directory auto-binds to caller's project & pre-persists share BEFORE delivery
      let shareCountDuringDelivery = 0;
      let indexedCountDuringDelivery = 0;
      let capturedDeliveredDir: string | undefined;
      h.onDeliver = (deliverInput) => {
        capturedDeliveredDir = deliverInput.directory;
        const match = /shr_[0-9a-f]{16}/.exec(deliverInput.prompt);
        if (match) {
          const shareRow = h.db
            .prepare('SELECT COUNT(*) AS cnt FROM task_shares WHERE share_id = ?')
            .get(match[0]) as { readonly cnt: number };
          const ftsRow = h.db
            .prepare('SELECT COUNT(*) AS cnt FROM task_shared_turns WHERE share_id = ?')
            .get(match[0]) as { readonly cnt: number };
          shareCountDuringDelivery = shareRow.cnt;
          indexedCountDuringDelivery = ftsRow.cnt;
        }
      };

      const projectShareRes = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'repo-agent-src',
          mode: 'summary_and_index',
          targetKind: 'chat',
          createTargetChat: { roleId: 'Coder' },
          searchable: true
        },
        repoAgent
      );
      expect(shareCountDuringDelivery).toBe(1);
      expect(indexedCountDuringDelivery).toBe(1);
      expect(capturedDeliveredDir).toBe('/repo-wt-billing');
      expect(projectShareRes.share.projectKey).toBe('/repo');
      expect(projectShareRes.share.targetChatId).toBe(projectShareRes.deliveredChatId);

      // Delivery failure during createTargetChat cleanly rolls back pre-persisted share + FTS rows
      const shareCountBeforeFail = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM task_shares').get() as { readonly cnt: number }
      ).cnt;
      const turnCountBeforeFail = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM task_shared_turns').get() as {
          readonly cnt: number;
        }
      ).cnt;
      h.onDeliver = undefined;
      h.failNextDelivery = true;
      await expect(
        h.coordinator.createConversationShare(
          {
            sourceChatId: 'repo-agent-src',
            mode: 'summary_and_index',
            targetKind: 'chat',
            createTargetChat: { roleId: 'Coder' },
            searchable: true
          },
          repoAgent
        )
      ).rejects.toMatchObject({ statusCode: 503, code: 'delivery_failed' });
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM task_shares').get() as { readonly cnt: number })
          .cnt
      ).toBe(shareCountBeforeFail);
      expect(
        (
          h.db.prepare('SELECT COUNT(*) AS cnt FROM task_shared_turns').get() as {
            readonly cnt: number;
          }
        ).cnt
      ).toBe(turnCountBeforeFail);

      // local_owner omitting directory in createTargetChat remains allowed for daily private target chat
      const ownerDailyShare = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'daily-agent-src',
          mode: 'summary_and_index',
          targetKind: 'chat',
          createTargetChat: { roleId: 'Coder' },
          searchable: true
        },
        owner
      );
      expect(ownerDailyShare.share.projectKey).toBeNull();
      expect(ownerDailyShare.share.targetChatId).toBe(ownerDailyShare.deliveredChatId);
      const targetDailyCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: ownerDailyShare.deliveredChatId!,
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      const targetHit = await h.coordinator.searchSharedConversation(
        ownerDailyShare.share.shareId,
        '私聊',
        5,
        targetDailyCaller
      );
      expect(targetHit.totalHits).toBe(1);
    } finally {
      h.db.close();
    }
  });
});

describe('TASK-SPACE-M1 full-app HTTP, SSE, Git Linked Worktree & `sidera task` CLI integration', () => {
  it('enforces daily-chat zero-intrusion, real Git worktree normalization, strictProjectRoots 403, agent-context visibility, and end-to-end Manager -> Coder handoff + FTS5 search', async () => {
    const workspaceRoot = temporaryDirectory('sidera-ts-root-');
    const mainRepo = initGitRepo(path.join(workspaceRoot, 'billing-repo'));
    const linkedWorktree = path.join(workspaceRoot, 'billing-repo-wt-csv');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/csv-export', linkedWorktree], {
      cwd: mainRepo
    });
    const canonicalWorktree = realpathSync(linkedWorktree);
    const subDir = path.join(mainRepo, 'src');
    mkdirSync(subDir, { recursive: true });

    const outsideDir = temporaryDirectory('sidera-ts-outside-');
    const symlinkInside = path.join(workspaceRoot, 'evil-link');
    symlinkSync(outsideDir, symlinkInside);

    const { sidera, dataDir, baseUrl, managerRoleId, coderRoleId, reviewerRoleId } =
      await setupServerWithRoles({
        projectRoots: [workspaceRoot],
        strictProjectRoots: true,
        replyForInput: (input) => {
          if (input.includes('税率')) {
            return '确定保留 tax_rate_bps 字段并按含税/不含税双列导出；切勿输出 Bearer sk-live-9876543210abcdefghij';
          }
          return `Completed: ${input.slice(0, 60)}`;
        }
      });

    const uiEvents: UiEvent[] = [];
    const unsubscribeUi = sidera.uiEvents.subscribe((ev) => uiEvents.push(ev));

    try {
      // 1. Daily-chat zero-intrusion: creating and messaging ordinary chats creates 0 task_items and 0 task_spaces
      const dailyChat = await sidera.modules.chat.service.create({
        roleId: managerRoleId,
        title: 'Casual Daily Chat'
      });
      await sidera.modules.chat.service.submit(dailyChat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: '今天天气不错，随便聊聊。'
      });
      await waitForChatIdle(sidera, dailyChat.chatId);

      const managerChat = await sidera.modules.chat.service.create({
        roleId: managerRoleId,
        directory: mainRepo,
        title: 'Project Manager Session'
      });
      await sidera.modules.chat.service.submit(managerChat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: '先看项目结构，不用建任务。'
      });
      await waitForChatIdle(sidera, managerChat.chatId);
      await sidera.modules.chat.service.submit(managerChat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: '账单导出 CSV 要不要含税率？'
      });
      await waitForChatIdle(sidera, managerChat.chatId);

      const taskCountRow = sidera.database.db
        .prepare('SELECT COUNT(*) AS cnt FROM task_items')
        .get() as { readonly cnt: number };
      const spaceCountRow = sidera.database.db
        .prepare('SELECT COUNT(*) AS cnt FROM task_spaces')
        .get() as { readonly cnt: number };
      expect(taskCountRow.cnt).toBe(0);
      expect(spaceCountRow.cnt).toBe(0);

      const summariesRes = await sidera.app.inject({
        method: 'GET',
        url: '/api/task-space/summaries',
        headers: { host: '127.0.0.1' }
      });
      expect(summariesRes.statusCode).toBe(200);
      expect(summariesRes.json().data).toEqual([]);

      // 2. HTTP security guards: invalid token rejects 401 (no silent local_owner fallback); cross-site origin rejects 403
      const badTokenRes = await sidera.app.inject({
        method: 'GET',
        url: '/api/task-space/summaries',
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': 'invalid-token' }
      });
      expect(badTokenRes.statusCode).toBe(401);

      const badOriginRes = await sidera.app.inject({
        method: 'GET',
        url: '/api/task-space/summaries',
        headers: { host: '127.0.0.1', origin: 'https://evil.example' }
      });
      expect(badOriginRes.statusCode).toBe(403);

      // 3. strictProjectRoots & symlink boundaries
      const outsideRes = await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(outsideDir)}`,
        headers: { host: '127.0.0.1' }
      });
      expect(outsideRes.statusCode).toBe(403);
      expect(outsideRes.json().error.code).toBe('project_not_authorized');

      const symlinkRes = await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(symlinkInside)}`,
        headers: { host: '127.0.0.1' }
      });
      expect(symlinkRes.statusCode).toBe(403);
      expect(symlinkRes.json().error.code).toBe('workspace_symlink_refused');

      // 4. `sidera agent-context --json` exposes all 10 `task *` commands with accurate plan-mode gating
      const managerToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: managerChat.chatId,
        roleId: managerRoleId,
        workspaceDirectory: mainRepo,
        orchestrationDepth: 0
      });
      const managerEnv: NodeJS.ProcessEnv = {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: baseUrl,
        SIDERA_CALLER_TOKEN: managerToken,
        SIDERA_CHAT_ID: managerChat.chatId
      };

      const planChat = await sidera.modules.chat.service.create({
        roleId: reviewerRoleId,
        directory: mainRepo,
        title: 'Plan Reviewer Session'
      });
      const planToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: planChat.chatId,
        roleId: reviewerRoleId,
        workspaceDirectory: mainRepo,
        orchestrationDepth: 0
      });
      const planEnv: NodeJS.ProcessEnv = {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: baseUrl,
        SIDERA_CALLER_TOKEN: planToken,
        SIDERA_CHAT_ID: planChat.chatId
      };

      const expectedTaskCommands = [
        'task board',
        'task conventions',
        'task list',
        'task get',
        'task create',
        'task update',
        'task blackboard',
        'task handoff',
        'task share-chat',
        'task search-shared',
        'task read-shared'
      ];
      const mutatingTaskCommands = new Set([
        'task create',
        'task update',
        'task blackboard',
        'task handoff',
        'task share-chat'
      ]);

      const ctxNormal = await runCliCapture(['agent-context', '--json'], { env: managerEnv });
      expect(ctxNormal.code).toBe(0);
      const normalCmds = (
        (ctxNormal.json!.data as Record<string, unknown>).commands as Record<string, unknown>[]
      ).filter((c) => String(c.command).startsWith('task '));
      expect(normalCmds.map((c) => c.command).sort()).toEqual([...expectedTaskCommands].sort());
      for (const cmd of normalCmds) {
        expect(cmd.allowed).toBe(true);
      }

      const ctxPlan = await runCliCapture(['agent-context', '--json'], { env: planEnv });
      expect(ctxPlan.code).toBe(0);
      const planCmds = (
        (ctxPlan.json!.data as Record<string, unknown>).commands as Record<string, unknown>[]
      ).filter((c) => String(c.command).startsWith('task '));
      for (const cmd of planCmds) {
        const name = String(cmd.command);
        expect(cmd.allowed).toBe(!mutatingTaskCommands.has(name));
      }

      // 5. Manager CLI creates task with idempotency, updates blackboard & progress, and checks linked worktree normalization
      const createOpId = randomUUID();
      const createdCli = await runCliCapture(
        [
          'task',
          'create',
          '--title',
          'CSV Billing Export',
          '--category',
          'feature',
          '--goal',
          'Export CSV with tax_rate_bps',
          '--worktree',
          canonicalWorktree,
          '--chat',
          'current',
          '--retry-operation',
          createOpId,
          '--json'
        ],
        { env: managerEnv }
      );
      expect(createdCli.code).toBe(0);
      const createdTask = createdCli.json!.data as Record<string, unknown>;
      const taskId = String(createdTask.taskId);
      expect(createdTask.projectKey).toBe(mainRepo);
      expect(createdTask.branch).toBe('feat/csv-export');
      expect(createdTask.activeChatId).toBe(managerChat.chatId);

      // Exact replay with same --retry-operation returns identical taskId
      const replayCli = await runCliCapture(
        [
          'task',
          'create',
          '--title',
          'CSV Billing Export',
          '--category',
          'feature',
          '--goal',
          'Export CSV with tax_rate_bps',
          '--worktree',
          canonicalWorktree,
          '--chat',
          'current',
          '--retry-operation',
          createOpId,
          '--json'
        ],
        { env: managerEnv }
      );
      expect(replayCli.code).toBe(0);
      expect((replayCli.json!.data as Record<string, unknown>).taskId).toBe(taskId);

      // Reusing same --retry-operation with different payload returns 409 operation_conflict
      const conflictOpCli = await runCliCapture(
        [
          'task',
          'create',
          '--title',
          'Different Title',
          '--retry-operation',
          createOpId,
          '--json'
        ],
        { env: managerEnv }
      );
      expect(conflictOpCli.code).toBe(1);
      expect((conflictOpCli.json!.error as Record<string, unknown>).code).toBe('operation_conflict');

      // Query board from subdirectory & linked worktree -> exact same projectKey & task!
      const boardFromWorktree = await runCliCapture(
        ['task', 'board', '--project', canonicalWorktree, '--json'],
        { env: managerEnv }
      );
      expect(boardFromWorktree.code).toBe(0);
      expect(boardFromWorktree.json!.data).toMatchObject({
        isWorktree: true,
        currentBranch: 'feat/csv-export',
        space: { projectKey: mainRepo }
      });

      const boardFromSubdir = await runCliCapture(
        ['task', 'board', '--project', subDir, '--json'],
        { env: managerEnv }
      );
      expect(boardFromSubdir.code).toBe(0);
      expect(boardFromSubdir.json!.data).toMatchObject({
        isWorktree: false,
        space: { projectKey: mainRepo }
      });

      // Blackboard append & task update via CLI
      const bbRes = await runCliCapture(
        ['task', 'blackboard', '--append', 'CSV exports MUST include tax_rate_bps column.', '--json'],
        { env: managerEnv }
      );
      expect(bbRes.code).toBe(0);
      expect((bbRes.json!.data as Record<string, unknown>).blackboardMarkdown).toContain(
        'tax_rate_bps'
      );

      const updRes = await runCliCapture(
        [
          'task',
          'update',
          taskId,
          '--status',
          'in_progress',
          '--progress',
          'Spec agreed in design chat',
          '--expected-revision',
          '1',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(updRes.code).toBe(0);
      expect((updRes.json!.data as Record<string, unknown>).revision).toBe(2);

      // Plan-mode caller rejected on mutating CLI commands with 403 plan_mode_readonly
      const planBlockedCreate = await runCliCapture(
        ['task', 'create', '--title', 'Denied in plan', '--json'],
        { env: planEnv }
      );
      expect(planBlockedCreate.code).toBe(1);
      expect((planBlockedCreate.json!.error as Record<string, unknown>).code).toBe(
        'plan_mode_readonly'
      );

      const planBlockedBb = await runCliCapture(
        ['task', 'blackboard', '--append', 'Denied', '--json'],
        { env: planEnv }
      );
      expect(planBlockedBb.code).toBe(1);
      expect((planBlockedBb.json!.error as Record<string, unknown>).code).toBe('plan_mode_readonly');

      // 6. Manager hands off to Coder with --share-current-chat; Coder searches & reads Manager's turns via CLI!
      const handoffOpId = randomUUID();
      const handoffCli = await runCliCapture(
        [
          'task',
          'handoff',
          taskId,
          '--to-role',
          'Coder',
          '--note',
          'Implement CSV export with tax_rate_bps',
          '--share-current-chat',
          '--worktree',
          canonicalWorktree,
          '--retry-operation',
          handoffOpId,
          '--json'
        ],
        { env: managerEnv }
      );
      expect(handoffCli.code).toBe(0);
      const handoffData = handoffCli.json!.data as Record<string, unknown>;
      const deliveredChatId = String(handoffData.deliveredChatId);
      const shareObj = handoffData.share as Record<string, unknown>;
      const shareId = String(shareObj.shareId);
      expect(shareId).toMatch(/^shr_[0-9a-f]{16}$/);
      expect(shareObj.searchable).toBe(true);
      await waitForChatIdle(sidera, deliveredChatId);

      // Verify Coder's chat received the handoff capsule with search instructions
      const coderInputs = await sidera.modules.chat.service.inputs(deliveredChatId, { limit: 10 });
      expect(coderInputs[0]?.text).toContain(`sidera task search-shared ${shareId}`);
      expect(coderInputs[0]?.text).toContain('CSV exports MUST include tax_rate_bps column.');

      // Mint Coder's agent_session token and run search-shared & read-shared!
      const coderToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: deliveredChatId,
        roleId: coderRoleId,
        workspaceDirectory: canonicalWorktree,
        orchestrationDepth: 0
      });
      const coderEnv: NodeJS.ProcessEnv = {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: baseUrl,
        SIDERA_CALLER_TOKEN: coderToken,
        SIDERA_CHAT_ID: deliveredChatId
      };

      const searchCodeCli = await runCliCapture(
        ['task', 'search-shared', shareId, 'tax_rate_bps', '--limit', '5', '--json'],
        { env: coderEnv }
      );
      expect(searchCodeCli.code).toBe(0);
      const codeSearchData = searchCodeCli.json!.data as Record<string, unknown>;
      expect(codeSearchData.totalHits).toBe(1);
      const hit0 = (codeSearchData.hits as Record<string, unknown>[])[0]!;
      expect(hit0.turnIndex).toBe(2);
      expect(String(hit0.assistantText)).not.toContain('sk-live-9876543210abcdefghij');
      expect(String(hit0.assistantText)).toContain('[REDACTED]');

      const searchCjkCli = await runCliCapture(
        ['task', 'search-shared', shareId, '税率', '--json'],
        { env: coderEnv }
      );
      expect(searchCjkCli.code).toBe(0);
      expect((searchCjkCli.json!.data as Record<string, unknown>).totalHits).toBe(1);

      const readTurnsCli = await runCliCapture(
        ['task', 'read-shared', shareId, '--turn', '2', '--window', '1', '--json'],
        { env: coderEnv }
      );
      expect(readTurnsCli.code).toBe(0);
      const readTurns = (readTurnsCli.json!.data as Record<string, unknown>)
        .turns as Record<string, unknown>[];
      expect(readTurns.map((t) => t.turnIndex)).toEqual([1, 2]);

      // Verify human-readable CLI output (without --json) across read commands
      const humanBoard = await runCliCapture(['task', 'board'], { env: coderEnv });
      expect(humanBoard.code).toBe(0);
      expect(humanBoard.stdout).toContain('CSV Billing Export');
      const humanList = await runCliCapture(['task', 'list', '--status', 'in_progress'], {
        env: coderEnv
      });
      expect(humanList.code).toBe(0);
      expect(humanList.stdout).toContain(taskId);
      const humanGet = await runCliCapture(['task', 'get', taskId], { env: coderEnv });
      expect(humanGet.code).toBe(0);
      expect(humanGet.stdout).toContain('Handoffs: 1');
      const humanBb = await runCliCapture(['task', 'blackboard'], { env: planEnv });
      expect(humanBb.code).toBe(0);
      expect(humanBb.stdout).toContain('tax_rate_bps');
      const humanSearch = await runCliCapture(['task', 'search-shared', shareId, '税率'], {
        env: coderEnv
      });
      expect(humanSearch.code).toBe(0);
      expect(humanSearch.stdout).toContain('Turn #2');
      const humanRead = await runCliCapture(['task', 'read-shared', shareId, '--turn', '2'], {
        env: coderEnv
      });
      expect(humanRead.code).toBe(0);
      expect(humanRead.stdout).toContain('--- Turn #2 ---');

      // 7. Dual-mode share-chat: daily chat converts into a project backlog task & private chat share enforces strict isolation
      const dailyOtherChat = await sidera.modules.chat.service.create({
        roleId: coderRoleId,
        title: 'Unrelated Daily Chat'
      });
      const dailyTargetChat = await sidera.modules.chat.service.create({
        roleId: coderRoleId,
        title: 'Private Share Target Chat'
      });

      // Local owner previews daily chat and shares turn 1 privately to dailyTargetChat
      const previewRes = await sidera.app.inject({
        method: 'POST',
        url: '/api/task-space/shares/preview',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ chatId: dailyChat.chatId, generateSummary: true })
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.json().data.turnCount).toBe(1);
      expect(previewRes.json().data.summaryDraft).toContain('Casual Daily Chat');

      const ownerEnv: NodeJS.ProcessEnv = {
        SIDERA_DATA_DIR: dataDir,
        SIDERA_URL: baseUrl
      };
      const privateShareCli = await runCliCapture(
        [
          'task',
          'share-chat',
          '--from-chat',
          dailyChat.chatId,
          '--turns',
          '1',
          '--searchable',
          '--to-chat',
          dailyTargetChat.chatId,
          '--json'
        ],
        { env: ownerEnv, cwd: mainRepo }
      );
      expect(privateShareCli.code).toBe(0);
      const privateShareId = String(
        ((privateShareCli.json!.data as Record<string, unknown>).share as Record<string, unknown>)
          .shareId
      );
      await waitForChatIdle(sidera, dailyTargetChat.chatId);

      // Unrelated daily chat (directory === null) MUST be rejected with 403 share_access_denied!
      const unrelatedDailyToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: dailyOtherChat.chatId,
        roleId: coderRoleId,
        orchestrationDepth: 0
      });
      const blockedSearchCli = await runCliCapture(
        ['task', 'search-shared', privateShareId, '天气', '--json'],
        {
          env: {
            SIDERA_AGENT_MANAGED: '1',
            SIDERA_URL: baseUrl,
            SIDERA_CALLER_TOKEN: unrelatedDailyToken,
            SIDERA_CHAT_ID: dailyOtherChat.chatId
          }
        }
      );
      expect(blockedSearchCli.code).toBe(1);
      expect((blockedSearchCli.json!.error as Record<string, unknown>).code).toBe(
        'share_access_denied'
      );

      // Daily chat converted to a new project backlog task card via --create-task
      const convertCli = await runCliCapture(
        [
          'task',
          'share-chat',
          '--from-chat',
          dailyChat.chatId,
          '--summary',
          'Converted inspiration into tracked task',
          '--create-task',
          'Follow up daily idea',
          '--project',
          mainRepo,
          '--json'
        ],
        { env: ownerEnv, cwd: mainRepo }
      );
      expect(convertCli.code).toBe(0);
      expect(
        ((convertCli.json!.data as Record<string, unknown>).task as Record<string, unknown>).status
      ).toBe('backlog');

      // 8. Verify UiEventBus published `task_space.updated` events on mutations
      const taskSpaceEvents = uiEvents.filter((ev) => ev.type === 'task_space.updated');
      expect(taskSpaceEvents.length).toBeGreaterThanOrEqual(5);
      expect(taskSpaceEvents.some((ev) => ev.projectKey === mainRepo && ev.taskId === taskId)).toBe(
        true
      );
    } finally {
      unsubscribeUi();
    }
  });

  it('projects real DispatchCoordinator waiting_answer pulse as effectiveStatus=needs_me and resumes via human_reply handoff', async () => {
    const workspaceRoot = temporaryDirectory('sidera-ts-dispatch-root-');
    const mainRepo = initGitRepo(path.join(workspaceRoot, 'dispatch-repo'));
    const { sidera, baseUrl, managerRoleId, coderRoleId } = await setupServerWithRoles({
      projectRoots: [workspaceRoot],
      strictProjectRoots: true
    });

    const parentChat = await sidera.modules.chat.service.create({
      roleId: managerRoleId,
      directory: mainRepo,
      title: 'Parent Coordinator'
    });
    const workerChat = await sidera.modules.chat.service.create({
      roleId: coderRoleId,
      directory: mainRepo,
      parentChatId: parentChat.chatId,
      title: 'Supervised Worker'
    });

    const parentToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: parentChat.chatId,
      roleId: managerRoleId,
      workspaceDirectory: mainRepo,
      orchestrationDepth: 0
    });

    // Launch a real supervised dispatch via /api/cli/dispatches
    const startDispatchRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/dispatches',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': parentToken
      },
      payload: JSON.stringify({
        title: 'Worker Subtask',
        spec: 'Do work and ask question.',
        worktree: mainRepo,
        role: coderRoleId
      })
    });
    expect(startDispatchRes.statusCode).toBe(201);
    const dispatchRecord = startDispatchRes.json().data as Record<string, unknown>;
    const dispatchId = String(dispatchRecord.dispatchId);
    const dispatchWorkerChatId = String(dispatchRecord.workerChatId);
    await waitForChatIdle(sidera, dispatchWorkerChatId);

    // Link a task card to this dispatch and workerChatId
    const createRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/tasks',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        project: mainRepo,
        title: 'Supervised Feature Card',
        status: 'in_progress',
        activeChatId: dispatchWorkerChatId,
        activeDispatchId: dispatchId
      })
    });
    expect(createRes.statusCode).toBe(201);
    const taskId = String(createRes.json().data.taskId);

    // Worker calls `sidera dispatch ask` -> Task Space automatically elevates effectiveStatus to needs_me!
    const workerToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: dispatchWorkerChatId,
      roleId: coderRoleId,
      parentChatId: parentChat.chatId,
      workspaceDirectory: mainRepo,
      dispatchId,
      orchestrationDepth: 1
    });
    const askCli = await runCliCapture(
      ['dispatch', 'ask', '--question', 'Should empty export keep headers?', '--json'],
      {
        env: {
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_URL: baseUrl,
          SIDERA_CALLER_TOKEN: workerToken,
          SIDERA_CHAT_ID: dispatchWorkerChatId,
          SIDERA_DISPATCH_ID: dispatchId
        }
      }
    );
    expect(askCli.code).toBe(0);

    const boardWhileAsking = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(mainRepo)}`,
      headers: { host: '127.0.0.1' }
    });
    expect(boardWhileAsking.statusCode).toBe(200);
    const boardJson = boardWhileAsking.json().data as Record<string, unknown>;
    expect(boardJson.stats).toMatchObject({ total: 1, needsMe: 1, inProgress: 0 });
    const card = (boardJson.tasks as Record<string, unknown>[])[0]!;
    expect(card.status).toBe('in_progress');
    expect(card.effectiveStatus).toBe('needs_me');
    expect(card.effectiveNeedsMeReason).toBe('question');
    expect(
      ((card.pulse as Record<string, unknown>).pendingQuestion as Record<string, unknown>).prompt
    ).toBe('Should empty export keep headers?');

    // Local human answers inline via POST /api/task-space/tasks/:taskId/handoff (kind: human_reply)
    const replyRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${taskId}/handoff`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        kind: 'human_reply',
        note: 'Keep headers and emit 0 data rows.'
      })
    });
    expect(replyRes.statusCode).toBe(200);
    expect(replyRes.json().data.task.effectiveStatus).toBe('in_progress');
    expect(replyRes.json().data.handoff.kind).toBe('human_reply');
    await waitForChatIdle(sidera, dispatchWorkerChatId);
    expect(workerChat.chatId).toBeTruthy();
  });

  it('R2 HTTP integration: enforces rework/human_takeover symlink & cross-project worktree checks and createTargetChat agent_session scoping', async () => {
    const workspaceRoot = temporaryDirectory('sidera-ts-r2-root-');
    const repoA = initGitRepo(path.join(workspaceRoot, 'repo-a'));
    const repoB = initGitRepo(path.join(workspaceRoot, 'repo-b'));
    const wtA = path.join(workspaceRoot, 'repo-a-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/r2-wt', wtA], { cwd: repoA });
    const canonicalWtA = realpathSync(wtA);
    const symlinkInRoot = path.join(workspaceRoot, 'sym-to-b');
    symlinkSync(repoB, symlinkInRoot);

    const { sidera, managerRoleId, coderRoleId } = await setupServerWithRoles({
      projectRoots: [workspaceRoot],
      strictProjectRoots: true
    });

    const projectChatA = await sidera.modules.chat.service.create({
      roleId: managerRoleId,
      directory: repoA,
      title: 'Project A Chat'
    });
    await sidera.modules.chat.service.submit(projectChatA.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '确认 tax_rate_bps 方案'
    });
    await waitForChatIdle(sidera, projectChatA.chatId);

    const dailyChat = await sidera.modules.chat.service.create({
      roleId: managerRoleId,
      title: 'Daily No-Dir Chat'
    });
    await sidera.modules.chat.service.submit(dailyChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '日常想法'
    });
    await waitForChatIdle(sidera, dailyChat.chatId);

    const projectTokenA = sidera.cliAuth.mintAgentSessionToken({
      chatId: projectChatA.chatId,
      roleId: managerRoleId,
      workspaceDirectory: repoA,
      orchestrationDepth: 0
    });
    const dailyToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: dailyChat.chatId,
      roleId: managerRoleId,
      orchestrationDepth: 0
    });

    const createdTaskRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/tasks',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ project: repoA, title: 'R2 HTTP Task' })
    });
    expect(createdTaskRes.statusCode).toBe(201);
    const taskId = String(createdTaskRes.json().data.taskId);

    // review_verdict (rework) rejects cross-project repoB and symlink path
    const reworkCross = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${taskId}/handoff`,
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': projectTokenA
      },
      payload: JSON.stringify({
        kind: 'review_verdict',
        verdict: 'rework',
        toRoleId: coderRoleId,
        worktreePath: repoB,
        note: 'Attempt escape to repoB'
      })
    });
    expect(reworkCross.statusCode).toBe(403);
    expect(reworkCross.json().error.code).toBe('task_project_forbidden');

    const reworkSymlink = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${taskId}/handoff`,
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': projectTokenA
      },
      payload: JSON.stringify({
        kind: 'review_verdict',
        verdict: 'rework',
        toRoleId: coderRoleId,
        worktreePath: symlinkInRoot,
        note: 'Attempt symlink'
      })
    });
    expect(reworkSymlink.statusCode).toBe(403);
    expect(reworkSymlink.json().error.code).toBe('workspace_symlink_refused');

    // human_takeover rejects invalid needsMeReason with 400 and accepts valid same-repo worktree
    const badReasonRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${taskId}/handoff`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ kind: 'human_takeover', needsMeReason: 'invalid_enum' })
    });
    expect(badReasonRes.statusCode).toBe(400);
    expect(badReasonRes.json().error.code).toBe('invalid_request');

    const goodTakeover = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${taskId}/handoff`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        kind: 'human_takeover',
        worktreePath: canonicalWtA,
        needsMeReason: 'review'
      })
    });
    expect(goodTakeover.statusCode).toBe(200);
    expect(goodTakeover.json().data.task.worktreePath).toBe(canonicalWtA);
    expect(goodTakeover.json().data.task.branch).toBe('feat/r2-wt');

    // No-directory daily agent_session cannot use createTargetChat omitting directory -> 403
    const dailyCreateTarget = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': dailyToken
      },
      payload: JSON.stringify({
        sourceChatId: dailyChat.chatId,
        mode: 'summary_and_index',
        targetKind: 'chat',
        createTargetChat: { roleId: coderRoleId }
      })
    });
    expect(dailyCreateTarget.statusCode).toBe(403);
    expect(dailyCreateTarget.json().error.code).toBe('task_project_forbidden');

    // Project agent_session omitting directory auto-binds created target chat to repoA and backfills targetChatId
    const projectCreateTarget = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': projectTokenA
      },
      payload: JSON.stringify({
        sourceChatId: projectChatA.chatId,
        mode: 'summary_and_index',
        targetKind: 'chat',
        createTargetChat: { roleId: coderRoleId },
        searchable: true
      })
    });
    expect(projectCreateTarget.statusCode).toBe(201);
    const shareData = projectCreateTarget.json().data as Record<string, unknown>;
    const deliveredChatId = String(shareData.deliveredChatId);
    const shareRec = shareData.share as Record<string, unknown>;
    expect(shareRec.projectKey).toBe(repoA);
    expect(shareRec.targetChatId).toBe(deliveredChatId);
    const createdTargetChat = await sidera.modules.chat.service.read(deliveredChatId);
    expect(createdTargetChat.directory).toBe(repoA);
    await waitForChatIdle(sidera, deliveredChatId);
  });
});
