import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { buildTitleSummaryContext, deriveAutoChatTitle } from '@sidera/chat';
import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { runSideraCli } from '../src/cli/runner.js';
import {
  applyTaskSpaceMigrations,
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

function temporaryDirectory(prefix = 'sidera-share-block-m1-'): string {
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
  writeFileSync(path.join(repoDir, 'README.md'), '# Share Block Test Repo\n', 'utf8');
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function createScriptedOarAdapter(
  replyForInput: (input: string) => string = (input) => `Ack: ${input.slice(0, 60)}`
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

async function setupServer(projectRoots: readonly string[]) {
  const dataDir = temporaryDirectory('sidera-sb-data-');
  const fakeBinDir = temporaryDirectory('sidera-sb-bin-');
  const fakeCodexBin = path.join(fakeBinDir, 'codex');
  writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const sidera = await createSideraApp({
    dataDir,
    runtimeOarAdapter: createScriptedOarAdapter((input) => {
      if (input.includes('账单税率')) {
        return '确定使用 tax_rate_bps 整数基点，禁止硬编码 Bearer sk-live-secret1234567890abcd';
      }
      return `Done: ${input.slice(0, 48)}`;
    }),
    chatTitleSummarizer: null,
    projectRoots,
    strictProjectRoots: true
  });
  openApps.push(sidera);

  const baseUrl = await sidera.app.listen({ host: '127.0.0.1', port: 0 });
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
    description: 'Project coordinator',
    instructions: 'Coordinate work.',
    runtimeConfigId: runtimeConfig.runtimeConfigId
  });
  const coderRole = await sidera.modules.catalog.service.createRole({
    name: 'Coder',
    description: 'Implementer',
    instructions: 'Implement features.',
    runtimeConfigId: runtimeConfig.runtimeConfigId
  });

  return {
    sidera,
    dataDir,
    baseUrl,
    managerRoleId: managerRole.roleId,
    coderRoleId: coderRole.roleId
  };
}

describe('SHARE-CONTEXT-M1 TaskSpaceCoordinator structured share envelope, stage_draft, note & getConversationShare', () => {
  function createUnitHarness() {
    const db = new Database(':memory:');
    applyTaskSpaceMigrations(db);
    const retriever = new TaskConversationRetriever(db);
    const store = new TaskSpaceStore(db, retriever);
    const chats = new Map<
      string,
      {
        readonly title: string;
        readonly directory: string | null;
        readonly parentChatId?: string | null;
        readonly roleId?: string;
        readonly archived?: boolean;
        readonly turns: readonly TaskConversationTurn[];
      }
    >();
    const deliveredPrompts: { readonly chatId: string; readonly prompt: string; readonly inputId: string }[] =
      [];
    const emptyCreatedChats: { readonly chatId: string; readonly roleId: string; readonly directory?: string; readonly title: string }[] =
      [];

    const bridge: TaskExecutionBridge = {
      async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
        return {
          projectKey: directory,
          displayName: path.basename(directory) || directory,
          branch: 'main',
          isWorktree: false
        };
      },
      async readExecutionPulses(): Promise<ReadonlyMap<string, TaskExecutionPulse>> {
        return new Map();
      },
      async readCompletedTurns(chatId) {
        return chats.get(chatId) ?? null;
      },
      async summarizeConversationDraft({ title, turns }) {
        return `### ${title}\n共 ${turns.length} 轮，已确认方案。`;
      },
      async createEmptyTargetChat(input) {
        const chatId = `empty_chat_${emptyCreatedChats.length + 1}`;
        emptyCreatedChats.push({
          chatId,
          roleId: input.roleId,
          ...(input.directory === undefined ? {} : { directory: input.directory }),
          title: input.title
        });
        chats.set(chatId, {
          title: input.title,
          directory: input.directory ?? null,
          roleId: input.roleId,
          turns: []
        });
        return { chatId };
      },
      async deliverHandoffPrompt(input) {
        const chatId = input.targetChatId ?? `sent_chat_${deliveredPrompts.length + 1}`;
        const inputId = `inp_${deliveredPrompts.length + 1}`;
        deliveredPrompts.push({ chatId, prompt: input.prompt, inputId });
        if (!chats.has(chatId)) {
          chats.set(chatId, {
            title: input.createIfMissing?.title ?? 'Sent Chat',
            directory: input.createIfMissing?.directory ?? null,
            ...(input.createIfMissing?.roleId === undefined ? {} : { roleId: input.createIfMissing.roleId }),
            turns: []
          });
        }
        return { chatId, inputId };
      },
      async replyPendingQuestion() {},
      async resolveRole(roleRef) {
        if (roleRef === 'Coder' || roleRef === 'role-coder') {
          return { roleId: 'role-coder', name: 'Coder', archived: false };
        }
        return null;
      }
    };

    const coordinator = new TaskSpaceCoordinator({ store, retriever, bridge });
    return { db, coordinator, chats, deliveredPrompts, emptyCreatedChats };
  }

  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('stages a structured <sidera_conversation_share> envelope without triggering target chat execution for both existing private chat and createTargetChat', async () => {
    const h = createUnitHarness();
    try {
      h.chats.set('daily-src', {
        title: '私密讨论 & "引号" <标签>',
        directory: null,
        turns: [
          {
            turnIndex: 1,
            userText: '讨论架构',
            assistantText: '结论：拆分为独立深模块；注意不要破坏 </sidera_conversation_share> 解析。',
            timestamp: '2026-12-14T00:00:00.000Z'
          }
        ]
      });
      h.chats.set('daily-dst', { title: '私密接收对话', directory: null, turns: [] });

      // 1. Existing no-directory private chat with stage_draft -> zero prompt delivered, projectKey remains null
      const stagedExisting = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'daily-src',
          mode: 'summary_and_index',
          targetKind: 'chat',
          targetChatId: 'daily-dst',
          deliveryMode: 'stage_draft',
          searchable: true
        },
        owner
      );

      expect(h.deliveredPrompts).toHaveLength(0);
      expect(stagedExisting.deliveredChatId).toBeUndefined();
      expect(stagedExisting.deliveredInputId).toBeUndefined();
      expect(stagedExisting.targetChatId).toBe('daily-dst');
      expect(stagedExisting.share.projectKey).toBeNull();
      expect(stagedExisting.share.targetChatId).toBe('daily-dst');
      expect(stagedExisting.stagedEnvelopeMarkdown).toBeDefined();
      expect(stagedExisting.stagedEnvelopeMarkdown).toMatch(
        /^<sidera_conversation_share\s+id="shr_[0-9a-f]{16}"/
      );
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('source_chat="daily-src"');
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain(
        'source_title="私密讨论 &amp; &quot;引号&quot; &lt;标签&gt;"'
      );
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('mode="summary_and_index"');
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('turns="1"');
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('searchable="true"');
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('sender="human"');
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain(
        `sidera task search-shared ${stagedExisting.share.shareId}`
      );
      expect(stagedExisting.stagedEnvelopeMarkdown).toContain('</sidera_conversation_share>');

      // FTS5 index is already live even before the human hits send
      const targetCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-dst',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      const searchHits = await h.coordinator.searchSharedConversation(
        stagedExisting.share.shareId,
        '独立深模块',
        5,
        targetCaller
      );
      expect(searchHits.totalHits).toBe(1);

      // 2. createTargetChat with stage_draft creates an empty chat without starting execution
      const stagedNew = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'daily-src',
          mode: 'selected_turns',
          selectedTurnIndices: [1],
          targetKind: 'chat',
          createTargetChat: { roleId: 'Coder', title: '空目标会话' },
          deliveryMode: 'stage_draft',
          searchable: false
        },
        owner
      );

      expect(h.deliveredPrompts).toHaveLength(0);
      expect(h.emptyCreatedChats).toHaveLength(1);
      expect(stagedNew.targetChatId).toBe('empty_chat_1');
      expect(stagedNew.share.targetChatId).toBe('empty_chat_1');
      expect(stagedNew.share.projectKey).toBeNull();
      expect(stagedNew.stagedEnvelopeMarkdown).toContain('mode="selected_turns"');
      expect(stagedNew.stagedEnvelopeMarkdown).toContain('searchable="false"');
      // Inner literal closing tag must be escaped so envelope stays strictly balanced
      const closeMatches = stagedNew.stagedEnvelopeMarkdown!.match(/<\/sidera_conversation_share>/g) ?? [];
      expect(closeMatches).toHaveLength(1);
      expect(stagedNew.stagedEnvelopeMarkdown).toContain('&lt;/sidera_conversation_share&gt;');
    } finally {
      h.db.close();
    }
  });

  it('delivers structured envelope + trailing note on send_now and enforces GET share privacy + revocation fence', async () => {
    const h = createUnitHarness();
    try {
      h.chats.set('repo-src', {
        title: '需求讨论',
        directory: '/repo-a',
        turns: [
          {
            turnIndex: 1,
            userText: '确认接口字段',
            assistantText: '增加 deliveryMode 与 note。',
            timestamp: '2026-12-14T00:00:00.000Z'
          }
        ]
      });
      h.chats.set('repo-dst', { title: '实现对话', directory: '/repo-a', turns: [] });
      h.chats.set('daily-private-src', {
        title: '私聊 A',
        directory: null,
        turns: [
          {
            turnIndex: 1,
            userText: '私人问题',
            assistantText: '私人回答',
            timestamp: '2026-12-14T00:00:00.000Z'
          }
        ]
      });
      h.chats.set('daily-private-dst', { title: '私聊 B', directory: null, turns: [] });

      const managerCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'repo-src',
        roleId: 'role-manager',
        actorLabel: 'Manager',
        permissionMode: 'full-access',
        projectKey: '/repo-a',
        workspaceDirectory: '/repo-a'
      };

      const sent = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'repo-src',
          mode: 'summary_and_index',
          targetKind: 'chat',
          targetChatId: 'repo-dst',
          deliveryMode: 'send_now',
          note: '请按此规范直接落地实现并补齐单测。'
        },
        managerCaller
      );

      expect(h.deliveredPrompts).toHaveLength(1);
      const deliveredPrompt = h.deliveredPrompts[0]!.prompt;
      expect(deliveredPrompt).toContain('sender="agent"');
      expect(deliveredPrompt).toMatch(
        /<\/sidera_conversation_share>\n\n请按此规范直接落地实现并补齐单测。$/
      );

      // Authorized same-project agent can read GET share
      const repoDstCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'repo-dst',
        permissionMode: 'plan',
        projectKey: '/repo-a',
        workspaceDirectory: '/repo-a'
      };
      const detail = await h.coordinator.getConversationShare(sent.share.shareId, repoDstCaller);
      expect(detail.shareId).toBe(sent.share.shareId);
      expect(detail.sourceChatId).toBe('repo-src');

      // Cross-project agent is rejected with 403 share_access_denied
      const otherRepoCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'other-chat',
        permissionMode: 'full-access',
        projectKey: '/repo-b',
        workspaceDirectory: '/repo-b'
      };
      await expect(
        h.coordinator.getConversationShare(sent.share.shareId, otherRepoCaller)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });

      // Private no-directory share (projectKey === null) enforces strict null !== null fence
      const privateShare = await h.coordinator.createConversationShare(
        {
          sourceChatId: 'daily-private-src',
          mode: 'selected_turns',
          selectedTurnIndices: [1],
          targetKind: 'chat',
          targetChatId: 'daily-private-dst',
          deliveryMode: 'stage_draft',
          searchable: false
        },
        owner
      );

      // Target chat can read even when searchable=false
      const privDstCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-private-dst',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      const privDetail = await h.coordinator.getConversationShare(
        privateShare.share.shareId,
        privDstCaller
      );
      expect(privDetail.selectedTurns).toHaveLength(1);

      // Unrelated private chat (projectKey: null) MUST be rejected with 403 share_access_denied
      const privOtherCaller: TaskSpaceCaller = {
        mode: 'agent_session',
        chatId: 'daily-private-other',
        permissionMode: 'full-access',
        projectKey: null,
        workspaceDirectory: null
      };
      await expect(
        h.coordinator.getConversationShare(privateShare.share.shareId, privOtherCaller)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });

      // Revoked share returns 410 share_revoked to authorized caller & owner, and still 403 to unauthorized caller
      await h.coordinator.revokeConversationShare(privateShare.share.shareId, owner);
      await expect(
        h.coordinator.getConversationShare(privateShare.share.shareId, privOtherCaller)
      ).rejects.toMatchObject({ statusCode: 403, code: 'share_access_denied' });
      await expect(
        h.coordinator.getConversationShare(privateShare.share.shareId, privDstCaller)
      ).rejects.toMatchObject({ statusCode: 410, code: 'share_revoked' });
      await expect(
        h.coordinator.getConversationShare(privateShare.share.shareId, owner)
      ).rejects.toMatchObject({ statusCode: 410, code: 'share_revoked' });
    } finally {
      h.db.close();
    }
  });
});

describe('SHARE-CONTEXT-M1 HTTP routes & CLI `task share-chat` / `task share` integration', () => {
  it('supports HTTP stage_draft, GET /shares/:shareId fence, and CLI --note / --to-role / task share alias', async () => {
    const rootDir = temporaryDirectory('sidera-sb-root-');
    const repoA = initGitRepo(path.join(rootDir, 'repo-a'));
    const repoB = initGitRepo(path.join(rootDir, 'repo-b'));
    const wtA = path.join(rootDir, 'repo-a-wt-share');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/share-wt', wtA], { cwd: repoA });
    const canonicalWtA = realpathSync(wtA);

    const { sidera, dataDir, baseUrl, managerRoleId, coderRoleId } = await setupServer([rootDir]);

    const sourceChat = await sidera.modules.chat.service.create({
      roleId: managerRoleId,
      directory: repoA,
      title: '架构评审对话'
    });
    await sidera.modules.chat.service.submit(sourceChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: '账单税率怎么设计？'
    });
    await waitForChatIdle(sidera, sourceChat.chatId);

    const targetChat = await sidera.modules.chat.service.create({
      roleId: coderRoleId,
      directory: repoA,
      title: '前端实现对话'
    });

    const otherRepoChat = await sidera.modules.chat.service.create({
      roleId: coderRoleId,
      directory: repoB,
      title: '其他项目对话'
    });

    // 1. HTTP POST /api/task-space/shares with deliveryMode: 'stage_draft' does NOT create any input on targetChat
    const stageRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        sourceChatId: sourceChat.chatId,
        mode: 'summary_and_index',
        targetKind: 'chat',
        targetChatId: targetChat.chatId,
        deliveryMode: 'stage_draft',
        searchable: true
      })
    });
    expect(stageRes.statusCode).toBe(201);
    const stagedData = stageRes.json().data as Record<string, unknown>;
    const stagedShare = stagedData.share as Record<string, unknown>;
    const stagedShareId = String(stagedShare.shareId);
    expect(stagedData.targetChatId).toBe(targetChat.chatId);
    expect(stagedData.deliveredInputId).toBeUndefined();
    expect(String(stagedData.stagedEnvelopeMarkdown)).toContain(`<sidera_conversation_share id="${stagedShareId}"`);
    const targetInputsAfterStage = await sidera.modules.chat.service.inputs(targetChat.chatId, { limit: 10 });
    expect(targetInputsAfterStage).toHaveLength(0);

    // 2. HTTP GET /api/task-space/shares/:shareId allows owner & same-project agent, blocks cross-project agent
    const ownerGet = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${stagedShareId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(ownerGet.statusCode).toBe(200);
    expect(ownerGet.json().data.shareId).toBe(stagedShareId);
    expect(ownerGet.json().data.summaryMarkdown).not.toContain('sk-live-secret1234567890abcd');

    const otherRepoToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: otherRepoChat.chatId,
      roleId: coderRoleId,
      workspaceDirectory: repoB,
      orchestrationDepth: 0
    });
    const crossRepoGet = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${stagedShareId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': otherRepoToken }
    });
    expect(crossRepoGet.statusCode).toBe(403);
    expect(crossRepoGet.json().error.code).toBe('share_access_denied');

    // 3. CLI `sidera task share-chat <sourceChatId> --to-chat <targetChatId> --note "..."`
    const managerToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: sourceChat.chatId,
      roleId: managerRoleId,
      workspaceDirectory: repoA,
      orchestrationDepth: 0
    });
    const managerEnv: NodeJS.ProcessEnv = {
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: baseUrl,
      SIDERA_CALLER_TOKEN: managerToken,
      SIDERA_CHAT_ID: sourceChat.chatId
    };

    const cliToChat = await runCliCapture(
      [
        'task',
        'share-chat',
        sourceChat.chatId,
        '--to-chat',
        targetChat.chatId,
        '--note',
        '请直接按上述税率结论编码实现',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(cliToChat.code).toBe(0);
    await waitForChatIdle(sidera, targetChat.chatId);
    const targetInputsAfterCli = await sidera.modules.chat.service.inputs(targetChat.chatId, { limit: 10 });
    expect(targetInputsAfterCli).toHaveLength(1);
    expect(targetInputsAfterCli[0]!.text).toContain('<sidera_conversation_share ');
    expect(targetInputsAfterCli[0]!.text).toContain('sender="agent"');
    expect(targetInputsAfterCli[0]!.text).toMatch(
      /<\/sidera_conversation_share>\n\n请直接按上述税率结论编码实现$/
    );

    // 4. CLI alias `sidera task share --to-role Coder --worktree <wt> --chat-title "..." --note "..."`
    const ownerEnv: NodeJS.ProcessEnv = {
      SIDERA_DATA_DIR: dataDir,
      SIDERA_URL: baseUrl
    };
    const cliToRole = await runCliCapture(
      [
        'task',
        'share',
        sourceChat.chatId,
        '--to-role',
        'Coder',
        '--worktree',
        canonicalWtA,
        '--chat-title',
        '税率落地子会话',
        '--note',
        '请在该 worktree 落地实现',
        '--json'
      ],
      { env: ownerEnv, cwd: repoA }
    );
    expect(cliToRole.code).toBe(0);
    const toRoleData = cliToRole.json!.data as Record<string, unknown>;
    const newChatId = String(toRoleData.deliveredChatId);
    await waitForChatIdle(sidera, newChatId);

    const newChatSummary = await sidera.modules.chat.service.read(newChatId);
    expect(newChatSummary.title).toBe('税率落地子会话');
    expect(newChatSummary.directory).toBe(canonicalWtA);
    const newChatInputs = await sidera.modules.chat.service.inputs(newChatId, { limit: 10 });
    expect(newChatInputs).toHaveLength(1);
    expect(newChatInputs[0]!.text).toContain('<sidera_conversation_share ');
    expect(newChatInputs[0]!.text).toContain('sender="human"');
    expect(newChatInputs[0]!.text).toMatch(/<\/sidera_conversation_share>\n\n请在该 worktree 落地实现$/);

    // 5. Edge-case validation: stage_draft rejected for non-chat targets (400), createTargetChat + stage_draft creates 0 inputs, unknown query on GET share returns 400, revoked share returns 410 over HTTP
    const badStageBlackboard = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        sourceChatId: sourceChat.chatId,
        mode: 'summary_and_index',
        targetKind: 'blackboard',
        project: repoA,
        deliveryMode: 'stage_draft'
      })
    });
    expect(badStageBlackboard.statusCode).toBe(400);

    const stageNewChatRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        sourceChatId: sourceChat.chatId,
        mode: 'summary_and_index',
        targetKind: 'chat',
        createTargetChat: { roleId: coderRoleId, directory: repoA, title: '暂存空会话' },
        deliveryMode: 'stage_draft'
      })
    });
    expect(stageNewChatRes.statusCode).toBe(201);
    const stagedEmptyChatId = String(stageNewChatRes.json().data.targetChatId);
    expect(stageNewChatRes.json().data.deliveredInputId).toBeUndefined();
    const stagedEmptyInputs = await sidera.modules.chat.service.inputs(stagedEmptyChatId, { limit: 10 });
    expect(stagedEmptyInputs).toHaveLength(0);

    const badGetQuery = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${stagedShareId}?extra=1`,
      headers: { host: '127.0.0.1' }
    });
    expect(badGetQuery.statusCode).toBe(400);

    const revokeRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/shares/${stagedShareId}/revoke`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    expect(revokeRes.statusCode).toBe(200);
    const revokedGet = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${stagedShareId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(revokedGet.statusCode).toBe(410);
    expect(revokedGet.json().error.code).toBe('share_revoked');

    // 6. QA-SHARECTX-R2-01 (R3): first-message auto-title on unnamed default-title chats & buildTitleSummaryContext
    const unnamedPure = await sidera.modules.chat.service.create({
      roleId: coderRoleId,
      title: '新对话',
      directory: repoA
    });
    const unnamedWithNote = await sidera.modules.chat.service.create({
      roleId: coderRoleId,
      title: 'Coder',
      directory: repoA
    });

    const stageForPureRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        sourceChatId: sourceChat.chatId,
        mode: 'summary_and_index',
        summaryMarkdown: '已确认费率按基点计算。',
        searchable: true,
        targetKind: 'chat',
        targetChatId: unnamedPure.chatId,
        deliveryMode: 'stage_draft'
      })
    });
    expect(stageForPureRes.statusCode).toBe(201);
    const pureEnvelope = String(stageForPureRes.json().data.stagedEnvelopeMarkdown);

    // Send pure share card (no trailing note) as first message of unnamedPure
    const pureSubmitRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/chats/${unnamedPure.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        inputId: randomUUID(),
        kind: 'message',
        text: pureEnvelope
      })
    });
    expect(pureSubmitRes.statusCode).toBe(202);
    await waitForChatIdle(sidera, unnamedPure.chatId);

    const pureChatAfter = await sidera.app.inject({
      method: 'GET',
      url: `/api/chats/${unnamedPure.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(pureChatAfter.statusCode).toBe(200);
    const pureChatData = pureChatAfter.json().data as { title: string; titleSource?: string };
    expect(pureChatData.title).toBe('分享：架构评审对话');
    expect(pureChatData.titleSource).toBe('auto_initial');
    expect(pureChatData.title).not.toContain('shr_');
    expect(pureChatData.title).not.toContain('<sidera_conversation_share');

    // Send share card + trailing note as first message of unnamedWithNote via send_now
    const noteShareRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        sourceChatId: sourceChat.chatId,
        mode: 'summary_and_index',
        summaryMarkdown: '已确认费率按基点计算。',
        searchable: true,
        targetKind: 'chat',
        targetChatId: unnamedWithNote.chatId,
        deliveryMode: 'send_now',
        note: '汇总第三季度结算差异'
      })
    });
    expect(noteShareRes.statusCode).toBe(201);
    await waitForChatIdle(sidera, unnamedWithNote.chatId);

    const noteChatAfter = await sidera.app.inject({
      method: 'GET',
      url: `/api/chats/${unnamedWithNote.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(noteChatAfter.statusCode).toBe(200);
    const noteChatData = noteChatAfter.json().data as { title: string; titleSource?: string };
    expect(noteChatData.title).toBe('汇总第三季度结算差异');
    expect(noteChatData.titleSource).toBe('auto_initial');
    expect(noteChatData.title).not.toContain('shr_');
    expect(noteChatData.title).not.toContain('<sidera_conversation_share');
  });

  it('QA-SHARECTX-R2-01 (unit): deriveAutoChatTitle & buildTitleSummaryContext strip <sidera_conversation_share> XML/UUID/CLI and legacy share headers', () => {
    // 1. Pure share envelope with XML entities in source_title (and non-double-decoding of &amp;quot;)
    const entityEnvelope = [
      '<sidera_conversation_share id="shr_abcdef0123456789" source_chat="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" source_title="登录 &amp; &quot;OAuth&quot; &lt;v2&gt; &apos;边界&apos;" mode="summary_and_index" turns="3" searchable="true" sender="human">',
      '摘要内容',
      'On-demand history search authorized for this snapshot:',
      '- `sidera task search-shared shr_abcdef0123456789 "<keywords>" --json`',
      '</sidera_conversation_share>'
    ].join('\n');
    expect(deriveAutoChatTitle(entityEnvelope)).toBe('分享：登录 & "OAuth" <v2> \'边界\'');
    expect(
      deriveAutoChatTitle(
        '<sidera_conversation_share id="shr_esc" source_title="字面量 &amp;quot;不二次解码&amp;quot;">\n内容\n</sidera_conversation_share>'
      )
    ).toBe('分享：字面量 &quot;不二次解码&quot;');

    // 2. title="..." fallback when source_title is absent, and fallback to 对话分享 when empty
    expect(
      deriveAutoChatTitle(
        '<sidera_conversation_share id="shr_1234" title="接口重构结论">\n内容\n</sidera_conversation_share>'
      )
    ).toBe('分享：接口重构结论');
    expect(
      deriveAutoChatTitle(
        '<sidera_conversation_share id="shr_1234" source_title="">\n内容\n</sidera_conversation_share>'
      )
    ).toBe('对话分享');

    // 3. Share envelope + trailing human note derives title from trailing note
    expect(deriveAutoChatTitle(`${entityEnvelope}\n\n帮我排查网关 504 超时原因`)).toBe(
      '帮我排查网关 504 超时原因'
    );

    // 4. Legacy [SIDERA Shared Conversation: ...] header block
    const legacyShare = [
      '[SIDERA Shared Conversation: 旧版税率讨论]',
      '- Source: 税率排查会话 (aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa)',
      '- Share ID: shr_legacy999999 (summary_and_index, 2 turns snapshot)',
      '',
      '旧版摘要正文。'
    ].join('\n');
    const legacyTitle = deriveAutoChatTitle(legacyShare);
    expect(legacyTitle).toBe('分享：税率排查会话');
    expect(legacyTitle).not.toContain('shr_');
    expect(legacyTitle).not.toContain('aaaaaaaa');

    // 5. buildTitleSummaryContext strips XML/UUID/CLI and keeps concise [分享对话：<sourceTitle>] + trailing note
    const summaryContext = buildTitleSummaryContext([
      {
        turnNumber: 1,
        userText: `${entityEnvelope}\n\n汇总第三季度结算差异`,
        assistantText: '已完成结算差异核对。'
      }
    ]);
    expect(summaryContext).toContain('[分享对话：登录 & "OAuth" <v2> \'边界\']');
    expect(summaryContext).toContain('汇总第三季度结算差异');
    expect(summaryContext).not.toContain('<sidera_conversation_share');
    expect(summaryContext).not.toContain('shr_abcdef0123456789');
    expect(summaryContext).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(summaryContext).not.toContain('sidera task search-shared');

    // 6. buildTitleSummaryContext also strips legacy share metadata & CLI lines
    const legacyWithCli = [
      legacyShare,
      'Retrieve detailed turns from the previous conversation on demand:',
      '- `sidera task search-shared shr_legacy999999 "<query>" --json`'
    ].join('\n');
    const legacySummaryContext = buildTitleSummaryContext([
      { turnNumber: 1, userText: legacyWithCli, assistantText: '已确认旧版税率规则。' }
    ]);
    expect(legacySummaryContext).toContain('[分享对话：税率排查会话]');
    expect(legacySummaryContext).not.toContain('shr_legacy999999');
    expect(legacySummaryContext).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(legacySummaryContext).not.toContain('sidera task search-shared');
  });
});
