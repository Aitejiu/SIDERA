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
  createServerTaskExecutionBridge,
  DEFAULT_PROJECT_CONVENTIONS,
  formatProjectConventionsBlock,
  hasNonDefaultConventions,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceError,
  TaskSpaceStore,
  type ProjectIdentity,
  type TaskExecutionBridge,
  type TaskSpaceCaller
} from '../src/task-space/index.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-collab-v2-'): string {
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

function initGitRepo(repoDir: string, extraFiles: Record<string, string> = {}): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# Collab V2 Repo\n', 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(repoDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function createScriptedOarAdapter(
  onPrompt?: (input: string) => string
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
          const reply = onPrompt ? onPrompt(input) : `Ack: ${input.slice(0, 60)}`;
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
  options: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {}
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

async function setupServerWithSquad(options: {
  readonly projectRoots?: readonly string[];
  readonly strictProjectRoots?: boolean;
  readonly onPrompt?: (input: string) => string;
} = {}) {
  const dataDir = temporaryDirectory('sidera-collab-data-');
  const fakeBinDir = temporaryDirectory('sidera-collab-bin-');
  const fakeCodexBin = path.join(fakeBinDir, 'codex');
  writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const sidera = await createSideraApp({
    dataDir,
    runtimeOarAdapter: createScriptedOarAdapter(options.onPrompt),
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

  const createRole = (name: string, permissionMode?: 'full-access' | 'plan') =>
    sidera.modules.catalog.service.createRole({
      name,
      description: `${name} role`,
      instructions: `Act as ${name}.`,
      runtimeConfigId: runtimeConfig.runtimeConfigId,
      ...(permissionMode === undefined ? {} : { permissionMode })
    });

  const [manager, coder, designer, reviewer, verifier] = await Promise.all([
    createRole('Manager', 'full-access'),
    createRole('Coder', 'full-access'),
    createRole('Designer', 'full-access'),
    createRole('Reviewer', 'plan'),
    createRole('Verifier', 'full-access')
  ]);

  return {
    sidera,
    dataDir,
    baseUrl: address,
    roles: {
      managerId: manager.roleId,
      coderId: coder.roleId,
      designerId: designer.roleId,
      reviewerId: reviewer.roleId,
      verifierId: verifier.roleId
    }
  };
}

describe('COLLAB-V2 migrations, boundary hygiene, and DAG invariants', () => {
  it('applies 0003-task-space-collaboration idempotently without duplicate column errors and preserves deep-module boundaries', () => {
    expect(SERVER_TASK_SPACE_MIGRATIONS.map((m) => m.id)).toContain('0003-task-space-collaboration');

    const db = new Database(':memory:');
    try {
      applyTaskSpaceMigrations(db);
      applyTaskSpaceMigrations(db);

      const spaceCols = (
        db.prepare('PRAGMA table_info(task_spaces)').all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(spaceCols).toEqual(expect.arrayContaining(['conventions_json', 'roster_json']));

      const taskCols = (
        db.prepare('PRAGMA table_info(task_items)').all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(taskCols).toEqual(
        expect.arrayContaining([
          'subtopic',
          'depends_on_json',
          'commit_sha',
          'verification_status',
          'verification_summary'
        ])
      );
    } finally {
      db.close();
    }

    const coreFiles = ['contracts.ts', 'migrations.ts', 'store.ts', 'coordinator.ts'];
    const forbidden = [
      '@sidera/chat',
      '@sidera/catalog',
      '@sidera/runtime',
      'DispatchCoordinator',
      'WorktreeManager'
    ];
    for (const file of coreFiles) {
      const content = readFileSync(path.resolve('apps/server/src/task-space', file), 'utf8');
      for (const token of forbidden) {
        expect(content, `${file} must not reference ${token}`).not.toContain(token);
      }
    }
  });

  it('validates conventions security rules, DAG cycle detection, dependencyState readiness, and strict isolation rendering', async () => {
    const db = new Database(':memory:');
    try {
      applyTaskSpaceMigrations(db);
      const retriever = new TaskConversationRetriever(db);
      const store = new TaskSpaceStore(db, retriever);
      const deliveredPrompts: string[] = [];

      const bridge: TaskExecutionBridge = {
        async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
          return {
            projectKey: directory,
            displayName: path.basename(directory),
            branch: 'main',
            isWorktree: false
          };
        },
        async readExecutionPulses() {
          return new Map();
        },
        async readCompletedTurns() {
          return null;
        },
        async summarizeConversationDraft() {
          return 'summary';
        },
        async deliverHandoffPrompt(input) {
          deliveredPrompts.push(input.prompt);
          return { chatId: 'chat-new-1', inputId: 'inp-1' };
        },
        async replyPendingQuestion() {},
        async resolveRole(ref) {
          if (ref === 'role-exec') {
            return { roleId: 'role-exec', name: 'Coder', archived: false, permissionMode: 'full-access' };
          }
          if (ref === 'role-archived') {
            return { roleId: 'role-archived', name: 'OldRole', archived: true, permissionMode: null };
          }
          return null;
        },
        async detectProjectDocs() {
          return ['ARCHITECTURE.md', 'AGENTS.md'];
        }
      };

      const coordinator = new TaskSpaceCoordinator({ store, retriever, bridge });
      const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };
      const projectA = '/proj/alpha';
      const projectB = '/proj/beta';

      // Rejects traversal, absolute path, backslash, and control chars in docPaths
      await expect(
        coordinator.updateProjectBoard(
          { project: projectA, conventions: { docPaths: ['../secrets.md'] } },
          owner
        )
      ).rejects.toThrow(TaskSpaceError);
      await expect(
        coordinator.updateProjectBoard(
          { project: projectA, conventions: { docPaths: ['/etc/passwd'] } },
          owner
        )
      ).rejects.toThrow(TaskSpaceError);
      await expect(
        coordinator.updateProjectBoard(
          { project: projectA, conventions: { docPaths: ['docs\\bad.md'] } },
          owner
        )
      ).rejects.toThrow(TaskSpaceError);

      // Rejects archived roster role
      await expect(
        coordinator.updateProjectBoard(
          { project: projectA, roster: { executorRoleId: 'role-archived' } },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'role_archived' });

      // Valid conventions save & STRICT ISOLATION block formatting
      const updatedSpace = await coordinator.updateProjectBoard(
        {
          project: projectA,
          conventions: {
            branchPolicy: 'isolated_no_merge',
            baseBranch: 'main',
            branchPrefix: 'feat/',
            docPaths: ['ARCHITECTURE.md', 'AGENTS.md'],
            protectedPaths: ['packages/**', 'package*.json'],
            verificationCommands: ['npm run build', 'npm run typecheck'],
            reviewPolicy: 'code_and_ux_review'
          },
          roster: { executorRoleId: 'role-exec' }
        },
        owner
      );

      const block = formatProjectConventionsBlock(updatedSpace.conventions);
      expect(block).not.toBeNull();
      expect(block).toContain('STRICT ISOLATION (isolated_no_merge)');
      expect(block).toContain("NEVER checkout, commit to, or merge back into 'main'");
      expect(block).toContain('ARCHITECTURE.md, AGENTS.md');
      expect(block).toContain('packages/**, package*.json');
      expect(block).toContain('npm run build');
      expect(block).toContain('code_and_ux_review');

      // DAG dependencies: A <- B <- C
      const taskA = await coordinator.createTask(
        { project: projectA, title: 'Base Shell', subtopic: '壳层' },
        owner
      );
      const taskB = await coordinator.createTask(
        { project: projectA, title: 'Subpages', dependsOnTaskIds: [taskA.taskId] },
        owner
      );
      const taskC = await coordinator.createTask(
        { project: projectA, title: 'Mobile QA', dependsOnTaskIds: [taskB.taskId] },
        owner
      );
      const taskOtherProject = await coordinator.createTask(
        { project: projectB, title: 'Other Project Task' },
        owner
      );

      expect(taskB.dependencyState).toEqual({
        total: 1,
        completed: 0,
        ready: false,
        blockingTitles: ['Base Shell']
      });

      // Self-dependency -> 400 task_dependency_cycle
      await expect(
        coordinator.updateTask(taskA.taskId, { dependsOnTaskIds: [taskA.taskId] }, owner)
      ).rejects.toMatchObject({ statusCode: 400, code: 'task_dependency_cycle' });

      // Multi-hop cycle A -> C -> B -> A -> 400 task_dependency_cycle
      await expect(
        coordinator.updateTask(taskA.taskId, { dependsOnTaskIds: [taskC.taskId] }, owner)
      ).rejects.toMatchObject({ statusCode: 400, code: 'task_dependency_cycle' });

      // Cross-project & nonexistent dependency -> 400 invalid_task_dependency
      await expect(
        coordinator.updateTask(taskA.taskId, { dependsOnTaskIds: [taskOtherProject.taskId] }, owner)
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_task_dependency' });
      await expect(
        coordinator.updateTask(taskA.taskId, { dependsOnTaskIds: ['tsk_missing'] }, owner)
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_task_dependency' });

      // Completing A makes B ready while C still waits on B
      await coordinator.updateTask(taskA.taskId, { status: 'done' }, owner);
      const board = await coordinator.getProjectBoard(projectA, owner);
      const bView = board.tasks.find((t) => t.taskId === taskB.taskId)!;
      const cView = board.tasks.find((t) => t.taskId === taskC.taskId)!;
      expect(bView.dependencyState).toEqual({
        total: 1,
        completed: 1,
        ready: true,
        blockingTitles: []
      });
      expect(cView.dependencyState).toEqual({
        total: 1,
        completed: 0,
        ready: false,
        blockingTitles: ['Subpages']
      });

      // Handoff automatically injects Project Collaboration Conventions
      await coordinator.handoffTask(
        taskB.taskId,
        { kind: 'assign_role', toRoleId: 'role-exec', note: 'Start subpages' },
        owner
      );
      expect(deliveredPrompts).toHaveLength(1);
      expect(deliveredPrompts[0]).toContain('## Project Collaboration Conventions');
      expect(deliveredPrompts[0]).toContain('STRICT ISOLATION (isolated_no_merge)');
    } finally {
      db.close();
    }
  });
});

describe('COLLAB-V2 full-app HTTP, SSE, Git worktree handoff & dispatch <-> task-space sync', () => {
  it('supports doc detection (skipping symlinks), roster resolution, managerChatId validation, plan-mode gating, and CLI task conventions', async () => {
    const rootDir = temporaryDirectory('sidera-collab-projects-');
    const repoA = initGitRepo(path.join(rootDir, 'repo-a'), {
      'ARCHITECTURE.md': '# Arch\n',
      'AGENTS.md': '# Agents\n',
      'REVIEW.md': '# Review\n'
    });
    const repoB = initGitRepo(path.join(rootDir, 'repo-b'));
    // Symlinked DESIGN.md must NOT be returned by detectProjectDocs
    const outsideDoc = path.join(rootDir, 'outside-design.md');
    writeFileSync(outsideDoc, '# External\n', 'utf8');
    symlinkSync(outsideDoc, path.join(repoA, 'DESIGN.md'));

    const { sidera, baseUrl, roles } = await setupServerWithSquad({
      projectRoots: [rootDir],
      strictProjectRoots: true
    });

    const managerChat = await sidera.modules.chat.service.create({
      roleId: roles.managerId,
      directory: repoA,
      title: 'Repo A Manager'
    });
    const repoBChat = await sidera.modules.chat.service.create({
      roleId: roles.managerId,
      directory: repoB,
      title: 'Repo B Chat'
    });
    const dailyChat = await sidera.modules.chat.service.create({
      roleId: roles.managerId,
      title: 'Private Daily Chat'
    });
    const archivedChat = await sidera.modules.chat.service.create({
      roleId: roles.managerId,
      directory: repoA,
      title: 'Old Manager Chat'
    });
    await sidera.modules.chat.service.archive(archivedChat.chatId, {
      expectedRevision: archivedChat.revision
    });
    const planChat = await sidera.modules.chat.service.create({
      roleId: roles.reviewerId,
      directory: repoA,
      title: 'Read-only Reviewer'
    });

    const ownerEnv: NodeJS.ProcessEnv = {
      SIDERA_URL: baseUrl,
      SIDERA_DATA_DIR: sidera.cliAuth.dataDir
    };
    const planToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: planChat.chatId,
      roleId: roles.reviewerId,
      workspaceDirectory: repoA,
      orchestrationDepth: 0
    });
    const planEnv: NodeJS.ProcessEnv = {
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: baseUrl,
      SIDERA_CALLER_TOKEN: planToken,
      SIDERA_CHAT_ID: planChat.chatId
    };

    // 1. CLI `sidera task conventions` updates conventions + team roster by role names
    const setConv = await runCliCapture(
      [
        'task',
        'conventions',
        '--project',
        repoA,
        '--branch-policy',
        'isolated_no_merge',
        '--base-branch',
        'main',
        '--branch-prefix',
        'feat/',
        '--docs',
        'ARCHITECTURE.md,AGENTS.md,REVIEW.md',
        '--protected',
        'packages/**,apps/web/**,package*.json',
        '--verify-cmd',
        'npm run build;;npm run typecheck',
        '--review-policy',
        'code_and_ux_review',
        '--manager-role',
        'Manager',
        '--executor-role',
        'Coder',
        '--designer-role',
        'Designer',
        '--reviewer-role',
        'Reviewer',
        '--verifier-role',
        'Verifier',
        '--json'
      ],
      { env: ownerEnv }
    );
    expect(setConv.code).toBe(0);

    // 2. Bind managerChatId: rejects cross-project (403), daily no-dir (400), archived (409), missing (404), accepts same-project active chat
    const bindWrongProj = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ project: repoA, managerChatId: repoBChat.chatId })
    });
    expect(bindWrongProj.statusCode).toBe(403);

    const bindDaily = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ project: repoA, managerChatId: dailyChat.chatId })
    });
    expect(bindDaily.statusCode).toBe(400);

    const bindArchived = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ project: repoA, managerChatId: archivedChat.chatId })
    });
    expect(bindArchived.statusCode).toBe(409);

    const bindOk = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({ project: repoA, managerChatId: managerChat.chatId })
    });
    expect(bindOk.statusCode).toBe(200);

    // 3. Plan-mode agent_session CAN read `sidera task conventions`, CANNOT mutate it
    const planRead = await runCliCapture(['task', 'conventions', '--json'], { env: planEnv });
    expect(planRead.code).toBe(0);
    const readData = planRead.json!.data as Record<string, unknown>;
    expect(readData.detectedDocPaths).toEqual(['ARCHITECTURE.md', 'AGENTS.md', 'REVIEW.md', 'README.md']);
    expect(readData.detectedDocPaths).not.toContain('DESIGN.md');
    const resolvedRoster = readData.resolvedRoster as Record<string, Record<string, unknown>>;
    expect(resolvedRoster.manager?.roleId).toBe(roles.managerId);
    expect(resolvedRoster.executor?.roleId).toBe(roles.coderId);
    expect(resolvedRoster.designer?.roleId).toBe(roles.designerId);
    expect(resolvedRoster.reviewer?.roleId).toBe(roles.reviewerId);
    expect(resolvedRoster.reviewer?.permissionMode).toBe('plan');
    expect(resolvedRoster.verifier?.roleId).toBe(roles.verifierId);

    const planWrite = await runCliCapture(
      ['task', 'conventions', '--branch-policy', 'direct_branch', '--json'],
      { env: planEnv }
    );
    expect(planWrite.code).toBe(1);
    expect((planWrite.json!.error as Record<string, unknown>).code).toBe('plan_mode_readonly');

    // 4. Board returns live managerChatPulse
    const boardRes = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoA)}`,
      headers: { host: '127.0.0.1' }
    });
    expect(boardRes.statusCode).toBe(200);
    const boardData = (boardRes.json() as { data: Record<string, unknown> }).data;
    const managerPulse = boardData.managerChatPulse as Record<string, unknown>;
    expect(managerPulse.chatId).toBe(managerChat.chatId);
    expect(managerPulse.exists).toBe(true);
    expect(managerPulse.archived).toBe(false);
    expect(managerPulse.runState).toBe('idle');
  });

  it('syncs `dispatch start --task`, injects conventions into Worker Preamble, auto-backfills commitSha & progress on `dispatch done`, and supports fail-closed `handoff --create-worktree`', async () => {
    const rootDir = temporaryDirectory('sidera-collab-e2e-');
    const repoA = initGitRepo(path.join(rootDir, 'repo-main'), {
      'ARCHITECTURE.md': '# Architecture\n'
    });
    const repoB = initGitRepo(path.join(rootDir, 'repo-other'));

    const capturedPrompts: string[] = [];
    const { sidera, baseUrl, roles } = await setupServerWithSquad({
      projectRoots: [rootDir],
      strictProjectRoots: true,
      onPrompt: (input) => {
        capturedPrompts.push(input);
        return 'Understood.';
      }
    });

    const sseEvents: UiEvent[] = [];
    const unsubEvents = sidera.uiEvents.subscribe((ev) => sseEvents.push(ev));

    try {
      const managerChat = await sidera.modules.chat.service.create({
        roleId: roles.managerId,
        directory: repoA,
        title: 'Collab Manager'
      });
      const managerToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: managerChat.chatId,
        roleId: roles.managerId,
        workspaceDirectory: repoA,
        orchestrationDepth: 0
      });
      const managerEnv: NodeJS.ProcessEnv = {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: baseUrl,
        SIDERA_CALLER_TOKEN: managerToken,
        SIDERA_CHAT_ID: managerChat.chatId
      };
      const ownerEnv: NodeJS.ProcessEnv = {
        SIDERA_URL: baseUrl,
        SIDERA_DATA_DIR: sidera.cliAuth.dataDir
      };

      // Configure strict isolation conventions on repoA
      const setConv = await runCliCapture(
        [
          'task',
          'conventions',
          '--branch-policy',
          'isolated_no_merge',
          '--base-branch',
          'main',
          '--branch-prefix',
          'feat/',
          '--docs',
          'ARCHITECTURE.md',
          '--protected',
          'packages/**',
          '--verify-cmd',
          'npm run typecheck',
          '--review-policy',
          'code_review',
          '--executor-role',
          'Coder',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(setConv.code).toBe(0);

      // Create task in repoA and another task in repoB
      const taskACli = await runCliCapture(
        [
          'task',
          'create',
          '--title',
          'Responsive Header Shell',
          '--subtopic',
          '移动端壳层',
          '--goal',
          'Implement mobile drawer & safe-area header',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(taskACli.code).toBe(0);
      const taskAId = String((taskACli.json!.data as Record<string, unknown>).taskId);

      const taskBCli = await runCliCapture(
        [
          'task',
          'create',
          '--project',
          repoB,
          '--title',
          'Repo B Task',
          '--json'
        ],
        { env: ownerEnv }
      );
      expect(taskBCli.code).toBe(0);
      const taskBId = String((taskBCli.json!.data as Record<string, unknown>).taskId);

      // Cross-project `dispatch start --task <repoBTask>` must fail with 403 before creating worktree
      const crossDispatch = await runCliCapture(
        [
          'dispatch',
          'start',
          '--task',
          taskBId,
          '--title',
          'Illegal Cross Dispatch',
          '--role',
          'Coder',
          '--worktree',
          'new',
          '--branch',
          'feat/illegal-cross',
          '--spec',
          'Should not run',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(crossDispatch.code).toBe(1);
      expect((crossDispatch.json!.error as Record<string, unknown>).code).toBe(
        'task_project_forbidden'
      );

      // Launch real supervised dispatch bound to taskA without passing explicit --subtopic
      const started = await runCliCapture(
        [
          'dispatch',
          'start',
          '--task',
          taskAId,
          '--title',
          'Build Mobile Shell',
          '--role',
          'Coder',
          '--worktree',
          'new',
          '--branch',
          'feat/mobile-shell',
          '--spec',
          'Implement responsive shell and tests.',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(started.code).toBe(0);
      const dispatchData = started.json!.data as Record<string, unknown>;
      const dispatchId = String(dispatchData.dispatchId);
      const workerChatId = String(dispatchData.workerChatId);
      const worktreePath = String(dispatchData.worktreePath);
      expect(dispatchData.taskId).toBe(taskAId);
      expect(dispatchData.subtopic).toBe('移动端壳层');
      expect(worktreePath).not.toBe(repoA);

      await waitForChatIdle(sidera, workerChatId);

      // Worker preamble received Project Collaboration Conventions & Task ID & Linked Task Goal
      const workerPrompt = capturedPrompts.find((p) => p.includes(dispatchId));
      expect(workerPrompt).toBeDefined();
      expect(workerPrompt).toContain(`- Task ID: ${taskAId}`);
      expect(workerPrompt).toContain('## Project Collaboration Conventions');
      expect(workerPrompt).toContain('STRICT ISOLATION (isolated_no_merge)');
      expect(workerPrompt).toContain('## Linked Task Goal');
      expect(workerPrompt).toContain('Implement mobile drawer & safe-area header');

      // Task card automatically transitioned to in_progress with activeChatId, activeDispatchId, branch, handoff record
      const midDetail = await runCliCapture(['task', 'get', taskAId, '--json'], { env: managerEnv });
      expect(midDetail.code).toBe(0);
      const midData = midDetail.json!.data as Record<string, unknown>;
      const midTask = midData.task as Record<string, unknown>;
      expect(midTask.status).toBe('in_progress');
      expect(midTask.activeChatId).toBe(workerChatId);
      expect(midTask.activeDispatchId).toBe(dispatchId);
      expect(midTask.ownerRoleId).toBe(roles.coderId);
      expect(midTask.branch).toBe('feat/mobile-shell');
      expect(Array.isArray(midData.handoffs) && (midData.handoffs as unknown[]).length).toBe(1);

      // Worker asks a question -> task_space.updated SSE fires & board shows needs_me (question)
      const workerToken = sidera.cliAuth.mintAgentSessionToken({
        chatId: workerChatId,
        roleId: roles.coderId,
        parentChatId: managerChat.chatId,
        workspaceDirectory: worktreePath,
        dispatchId,
        orchestrationDepth: 1
      });
      const workerEnv: NodeJS.ProcessEnv = {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: baseUrl,
        SIDERA_CALLER_TOKEN: workerToken,
        SIDERA_CHAT_ID: workerChatId,
        SIDERA_DISPATCH_ID: dispatchId
      };

      const sseCountBeforeAsk = sseEvents.filter((e) => e.type === 'task_space.updated').length;
      const askRes = await runCliCapture(
        ['dispatch', 'ask', '--question', 'Keep 56px mobile header height?', '--json'],
        { env: workerEnv }
      );
      expect(askRes.code).toBe(0);
      const questionId = String((askRes.json!.data as Record<string, unknown>).questionId);
      expect(sseEvents.filter((e) => e.type === 'task_space.updated').length).toBeGreaterThan(
        sseCountBeforeAsk
      );

      const askBoard = await runCliCapture(['task', 'get', taskAId, '--json'], { env: managerEnv });
      expect(
        ((askBoard.json!.data as Record<string, unknown>).task as Record<string, unknown>)
          .effectiveStatus
      ).toBe('needs_me');

      // Coordinator replies -> task_space.updated SSE fires
      const replyRes = await runCliCapture(
        ['dispatch', 'reply', '--id', questionId, '--body', 'Yes, keep 56px.', '--json'],
        { env: managerEnv }
      );
      expect(replyRes.code).toBe(0);
      await waitForChatIdle(sidera, workerChatId);

      // Worker commits a change inside its isolated worktree and calls `dispatch done`
      writeFileSync(path.join(worktreePath, 'shell.txt'), 'responsive shell\n', 'utf8');
      execFileSync('git', ['add', 'shell.txt'], { cwd: worktreePath });
      execFileSync('git', ['commit', '-m', 'feat: add responsive shell'], { cwd: worktreePath });
      const expectedShortSha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
        cwd: worktreePath,
        encoding: 'utf8'
      }).trim();

      const doneRes = await runCliCapture(
        ['dispatch', 'done', '--summary', 'Responsive shell complete and typechecked.', '--json'],
        { env: workerEnv }
      );
      expect(doneRes.code).toBe(0);

      // Task progressSummary and commitSha are automatically backfilled!
      const afterDone = await runCliCapture(['task', 'get', taskAId, '--json'], { env: managerEnv });
      expect(afterDone.code).toBe(0);
      const afterTask = (afterDone.json!.data as Record<string, unknown>).task as Record<string, unknown>;
      expect(afterTask.progressSummary).toBe('Responsive shell complete and typechecked.');
      expect(afterTask.commitSha).toBe(expectedShortSha);

      // Update verification status & summary via CLI
      const verifyRes = await runCliCapture(
        [
          'task',
          'update',
          taskAId,
          '--verification',
          'passed',
          '--verification-summary',
          'All 6 gates passed on 1440x900 and 390x844',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(verifyRes.code).toBe(0);
      const verifiedTask = verifyRes.json!.data as Record<string, unknown>;
      expect(verifiedTask.verificationStatus).toBe('passed');
      expect(verifiedTask.verificationSummary).toBe('All 6 gates passed on 1440x900 and 390x844');

      // Test `handoff --create-worktree`: creates isolated worktree & injects conventions
      const taskCCli = await runCliCapture(
        ['task', 'create', '--title', 'Handoff Worktree Task', '--json'],
        { env: managerEnv }
      );
      expect(taskCCli.code).toBe(0);
      const taskCId = String((taskCCli.json!.data as Record<string, unknown>).taskId);

      const handoffWt = await runCliCapture(
        [
          'task',
          'handoff',
          taskCId,
          '--kind',
          'assign_role',
          '--to-role',
          'Designer',
          '--create-worktree',
          '--branch',
          'feat/handoff-isolated',
          '--subtopic',
          '视觉走查',
          '--note',
          'Please audit mobile layout',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(handoffWt.code).toBe(0);
      const hTask = (handoffWt.json!.data as Record<string, unknown>).task as Record<string, unknown>;
      expect(hTask.branch).toBe('feat/handoff-isolated');
      expect(hTask.subtopic).toBe('视觉走查');
      expect(typeof hTask.worktreePath).toBe('string');
      expect(hTask.worktreePath).not.toBe(repoA);
      await waitForChatIdle(sidera, String(hTask.activeChatId));

      // Fail-closed: another task attempting to check out an already-active branch rejects cleanly
      const conflictHandoff = await runCliCapture(
        [
          'task',
          'handoff',
          taskAId,
          '--kind',
          'assign_role',
          '--to-role',
          'Coder',
          '--create-worktree',
          '--branch',
          'feat/handoff-isolated',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(conflictHandoff.code).toBe(1);
      expect((conflictHandoff.json!.error as Record<string, unknown>).code).toBe(
        'worktree_branch_conflict'
      );

      // Dispatch WITHOUT --task still auto-injects Project Collaboration Conventions
      const nonTaskDispatch = await runCliCapture(
        [
          'dispatch',
          'start',
          '--title',
          'Adhoc Check',
          '--role',
          'Reviewer',
          '--worktree',
          'new',
          '--branch',
          'feat/adhoc-check',
          '--spec',
          'Review docs.',
          '--json'
        ],
        { env: managerEnv }
      );
      expect(nonTaskDispatch.code).toBe(0);
      const adhocId = String((nonTaskDispatch.json!.data as Record<string, unknown>).dispatchId);
      const adhocChatId = String((nonTaskDispatch.json!.data as Record<string, unknown>).workerChatId);
      await waitForChatIdle(sidera, adhocChatId);
      const adhocPrompt = capturedPrompts.find((p) => p.includes(adhocId));
      expect(adhocPrompt).toContain('## Project Collaboration Conventions');
      expect(adhocPrompt).toContain('STRICT ISOLATION (isolated_no_merge)');
    } finally {
      unsubEvents();
    }
  });

  it('R2-01/02/03 regressions: clears stale activeDispatchId on handoff & takeover, enforces orchestrationDepth < 1 & worktree ownership, and detects custom branchPrefix', async () => {
    // R2-03 unit check: custom branchPrefix alone marks conventions as non-default and renders capsule
    expect(hasNonDefaultConventions(DEFAULT_PROJECT_CONVENTIONS)).toBe(false);
    const customPrefixOnly = {
      ...DEFAULT_PROJECT_CONVENTIONS,
      branchPrefix: 'release/'
    };
    expect(hasNonDefaultConventions(customPrefixOnly)).toBe(true);
    const prefixBlock = formatProjectConventionsBlock(customPrefixOnly);
    expect(prefixBlock).not.toBeNull();
    expect(prefixBlock).toContain('- Branch Prefix: release/');

    const workspaceRoot = temporaryDirectory('sidera-collab-v2-r2-');
    const repoMain = initGitRepo(path.join(workspaceRoot, 'repo-r2'));
    const repoPrefixOnly = initGitRepo(path.join(workspaceRoot, 'repo-prefix-only'));

    const capturedPrompts: string[] = [];
    const { sidera, baseUrl, roles } = await setupServerWithSquad({
      projectRoots: [workspaceRoot],
      strictProjectRoots: true,
      onPrompt: (text) => {
        capturedPrompts.push(text);
        return 'R2 worker reply ok';
      }
    });

    // R2-03 integration: project with ONLY custom branchPrefix appears in summaries and injects conventions
    const prefixPatch = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        project: repoPrefixOnly,
        conventions: { branchPrefix: 'release/' }
      })
    });
    expect(prefixPatch.statusCode).toBe(200);

    const summariesRes = await sidera.app.inject({
      method: 'GET',
      url: '/api/task-space/summaries',
      headers: { host: '127.0.0.1' }
    });
    expect(summariesRes.statusCode).toBe(200);
    const summaries = (summariesRes.json().data as Record<string, unknown>[]) ?? [];
    expect(summaries.some((s) => s.projectKey === repoPrefixOnly)).toBe(true);

    // Manager chat at depth 0 in repoMain
    const managerChat = await sidera.modules.chat.service.create({
      roleId: roles.managerId,
      directory: repoMain,
      title: 'R2 Manager Session'
    });
    const managerToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: managerChat.chatId,
      roleId: roles.managerId,
      workspaceDirectory: repoMain,
      orchestrationDepth: 0
    });
    const managerEnv: NodeJS.ProcessEnv = {
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: baseUrl,
      SIDERA_CALLER_TOKEN: managerToken,
      SIDERA_CHAT_ID: managerChat.chatId
    };

    // --- R2-01 Scenario A: waiting_answer task reassigned via role_relay clears activeDispatchId & ignores late done ---
    const tRelayCreate = await runCliCapture(
      ['task', 'create', '--title', 'R2 Relay Task', '--goal', 'Test relay dispatch detach', '--json'],
      { env: managerEnv }
    );
    expect(tRelayCreate.code).toBe(0);
    const tRelayId = String((tRelayCreate.json!.data as Record<string, unknown>).taskId);

    const dsp1Start = await runCliCapture(
      [
        'dispatch',
        'start',
        '--task',
        tRelayId,
        '--title',
        'Worker 1',
        '--role',
        'Coder',
        '--worktree',
        'new',
        '--branch',
        'feat/r2-dsp1',
        '--spec',
        'Work on relay task',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(dsp1Start.code).toBe(0);
    const dsp1Data = dsp1Start.json!.data as Record<string, unknown>;
    const dsp1Id = String(dsp1Data.dispatchId);
    const dsp1ChatId = String(dsp1Data.workerChatId);
    const dsp1Worktree = String(dsp1Data.worktreePath);
    await waitForChatIdle(sidera, dsp1ChatId);

    const dsp1Token = sidera.cliAuth.mintAgentSessionToken({
      chatId: dsp1ChatId,
      roleId: roles.coderId,
      parentChatId: managerChat.chatId,
      workspaceDirectory: dsp1Worktree,
      dispatchId: dsp1Id,
      orchestrationDepth: 1
    });
    const dsp1Env: NodeJS.ProcessEnv = {
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: baseUrl,
      SIDERA_CALLER_TOKEN: dsp1Token,
      SIDERA_CHAT_ID: dsp1ChatId,
      SIDERA_DISPATCH_ID: dsp1Id
    };

    // Worker 1 blocks on a question -> task becomes needs_me / waiting_answer
    const ask1 = await runCliCapture(
      ['dispatch', 'ask', '--question', 'Need decision before continuing?', '--json'],
      { env: dsp1Env }
    );
    expect(ask1.code).toBe(0);
    const q1Id = String((ask1.json!.data as Record<string, unknown>).questionId);

    const detailWhileWaiting = await runCliCapture(['task', 'get', tRelayId, '--json'], {
      env: managerEnv
    });
    expect(detailWhileWaiting.code).toBe(0);
    const taskWaiting = (detailWhileWaiting.json!.data as Record<string, unknown>)
      .task as Record<string, unknown>;
    expect(taskWaiting.effectiveStatus).toBe('needs_me');
    expect((taskWaiting.pulse as Record<string, unknown>).runState).toBe('waiting_answer');

    // Manager reassigns task to Reviewer in a new chat -> activeDispatchId cleared, pulse clean, in_progress!
    const relayRes = await runCliCapture(
      [
        'task',
        'handoff',
        tRelayId,
        '--kind',
        'role_relay',
        '--to-role',
        'Reviewer',
        '--note',
        'Reassigning to fresh Reviewer chat',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(relayRes.code).toBe(0);
    const relayedTask = (relayRes.json!.data as Record<string, unknown>)
      .task as Record<string, unknown>;
    const newReviewerChatId = String(relayedTask.activeChatId);
    expect(newReviewerChatId).not.toBe(dsp1ChatId);
    expect(relayedTask.activeDispatchId).toBeNull();
    expect(relayedTask.effectiveStatus).toBe('in_progress');
    expect((relayedTask.pulse as Record<string, unknown>).runState).not.toBe('waiting_answer');
    expect((relayedTask.pulse as Record<string, unknown>).pendingQuestion).toBeUndefined();
    await waitForChatIdle(sidera, newReviewerChatId);

    // Record known progress/commit on the reassigned task
    const markRes = await runCliCapture(
      [
        'task',
        'update',
        tRelayId,
        '--progress',
        'Reviewer owns this task now',
        '--commit',
        '1111111aaaa',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(markRes.code).toBe(0);

    // Old dsp1 receives reply and calls late `dispatch done` with a new commit -> must NOT overwrite reassigned task!
    await runCliCapture(['dispatch', 'reply', '--id', q1Id, '--body', 'Wrap up', '--json'], {
      env: managerEnv
    });
    await waitForChatIdle(sidera, dsp1ChatId);
    writeFileSync(path.join(dsp1Worktree, 'stale.txt'), 'late commit\n', 'utf8');
    execFileSync('git', ['add', 'stale.txt'], { cwd: dsp1Worktree });
    execFileSync('git', ['commit', '-m', 'chore: late stale commit'], { cwd: dsp1Worktree });
    const lateDone = await runCliCapture(
      ['dispatch', 'done', '--summary', 'STALE LATE SUMMARY MUST NOT OVERWRITE', '--json'],
      { env: dsp1Env }
    );
    expect(lateDone.code).toBe(0);

    const afterLateDone = await runCliCapture(['task', 'get', tRelayId, '--json'], {
      env: managerEnv
    });
    const afterLateTask = (afterLateDone.json!.data as Record<string, unknown>)
      .task as Record<string, unknown>;
    expect(afterLateTask.activeDispatchId).toBeNull();
    expect(afterLateTask.activeChatId).toBe(newReviewerChatId);
    expect(afterLateTask.progressSummary).toBe('Reviewer owns this task now');
    expect(afterLateTask.commitSha).toBe('1111111aaaa');

    // --- R2-01 Scenario B: human_takeover on waiting_answer dispatch clears activeDispatchId & yields clean pulse ---
    const tTakeoverCreate = await runCliCapture(
      ['task', 'create', '--title', 'R2 Takeover Task', '--json'],
      { env: managerEnv }
    );
    const tTakeoverId = String((tTakeoverCreate.json!.data as Record<string, unknown>).taskId);
    const dsp2Start = await runCliCapture(
      [
        'dispatch',
        'start',
        '--task',
        tTakeoverId,
        '--title',
        'Worker 2',
        '--role',
        'Coder',
        '--worktree',
        'new',
        '--branch',
        'feat/r2-dsp2',
        '--spec',
        'Ask and wait',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(dsp2Start.code).toBe(0);
    const dsp2Data = dsp2Start.json!.data as Record<string, unknown>;
    const dsp2Id = String(dsp2Data.dispatchId);
    const dsp2ChatId = String(dsp2Data.workerChatId);
    const dsp2Worktree = String(dsp2Data.worktreePath);
    await waitForChatIdle(sidera, dsp2ChatId);

    const dsp2Token = sidera.cliAuth.mintAgentSessionToken({
      chatId: dsp2ChatId,
      roleId: roles.coderId,
      parentChatId: managerChat.chatId,
      workspaceDirectory: dsp2Worktree,
      dispatchId: dsp2Id,
      orchestrationDepth: 1
    });
    const ask2 = await runCliCapture(
      ['dispatch', 'ask', '--question', 'Waiting question before takeover?', '--json'],
      {
        env: {
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_URL: baseUrl,
          SIDERA_CALLER_TOKEN: dsp2Token,
          SIDERA_CHAT_ID: dsp2ChatId,
          SIDERA_DISPATCH_ID: dsp2Id
        }
      }
    );
    expect(ask2.code).toBe(0);

    const takeoverRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${tTakeoverId}/handoff`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        kind: 'human_takeover',
        nextStatus: 'in_progress',
        note: 'Human taking direct control'
      })
    });
    expect(takeoverRes.statusCode).toBe(200);
    const takenTask = (takeoverRes.json().data as Record<string, unknown>)
      .task as Record<string, unknown>;
    expect(takenTask.activeDispatchId).toBeNull();
    expect(takenTask.ownerRoleId).toBeNull();
    expect(takenTask.effectiveStatus).toBe('in_progress');
    expect((takenTask.pulse as Record<string, unknown>).runState).toBe('idle');
    expect((takenTask.pulse as Record<string, unknown>).pendingQuestion).toBeUndefined();

    // --- R2-01 Scenario C: bridge.readExecutionPulses rejects mismatched workerChatId and lets live running beat escalated ---
    const syntheticBridge = createServerTaskExecutionBridge({
      chat: {
        service: {
          list: async () => [
            {
              chatId: 'chat-a',
              title: 'Active Worker',
              status: 'active',
              queuePaused: false,
              currentExecutionId: 'exec-live-1'
            },
            {
              chatId: 'chat-b',
              title: 'Fresh Reviewer',
              status: 'active',
              queuePaused: false
            }
          ]
        }
      } as never,
      catalog: {} as never,
      workspaceRoots: {} as never,
      dispatchCoordinator: {
        listDispatches: () => [
          {
            dispatchId: 'dsp-esc',
            workerChatId: 'chat-a',
            status: 'escalated',
            pendingQuestionId: null,
            pendingQuestion: null
          }
        ]
      } as never,
      uiEvents: { publish: () => undefined } as never
    });
    const pulseMap = await syntheticBridge.readExecutionPulses([
      { chatId: 'chat-a', dispatchId: 'dsp-esc' },
      { chatId: 'chat-b', dispatchId: 'dsp-esc' }
    ]);
    expect(pulseMap.get('chat-a')?.runState).toBe('running');
    expect(pulseMap.get('chat-b')?.runState).toBe('idle');

    // --- R2-02 Check 1: depth=1 Worker CANNOT call `task handoff --create-worktree` (403 cli_orchestration_depth_exceeded, zero worktree created) ---
    const tNestedCreate = await runCliCapture(
      ['task', 'create', '--title', 'R2 Depth Fence Task', '--json'],
      { env: managerEnv }
    );
    const tNestedId = String((tNestedCreate.json!.data as Record<string, unknown>).taskId);
    const wtListBeforeNested = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoMain,
      encoding: 'utf8'
    });

    const depthBlocked = await runCliCapture(
      [
        'task',
        'handoff',
        tNestedId,
        '--kind',
        'assign_role',
        '--to-role',
        'Coder',
        '--create-worktree',
        '--branch',
        'feat/forbidden-nested',
        '--json'
      ],
      { env: dsp1Env }
    );
    expect(depthBlocked.code).toBe(1);
    expect((depthBlocked.json!.error as Record<string, unknown>).code).toBe(
      'cli_orchestration_depth_exceeded'
    );
    const wtListAfterNested = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoMain,
      encoding: 'utf8'
    });
    expect(wtListAfterNested).toBe(wtListBeforeNested);

    // --- R2-02 Check 2: depth=0 Manager `task handoff --create-worktree` records ownership, child parentChatId & depth=1, visible in `worktree list` and removable via `worktree rm --archive-chats` ---
    const mgrHandoff = await runCliCapture(
      [
        'task',
        'handoff',
        tNestedId,
        '--kind',
        'assign_role',
        '--to-role',
        'Designer',
        '--create-worktree',
        '--branch',
        'feat/mgr-owned-wt',
        '--subtopic',
        '经理直派',
        '--note',
        'Check worktree ownership',
        '--json'
      ],
      { env: managerEnv }
    );
    expect(mgrHandoff.code).toBe(0);
    const mgrHandoffTask = (mgrHandoff.json!.data as Record<string, unknown>)
      .task as Record<string, unknown>;
    const childChatId = String(mgrHandoffTask.activeChatId);
    const childWorktreePath = String(mgrHandoffTask.worktreePath);
    await waitForChatIdle(sidera, childChatId);

    // Child chat has parentChatId = managerChat.chatId and recorded orchestrationDepth = 1
    const childSummary = await sidera.modules.chat.service.read(childChatId);
    expect(childSummary.parentChatId).toBe(managerChat.chatId);
    expect(sidera.cliAuth.getChatOrchestrationDepth(childChatId)).toBe(1);

    // Manager sees bound child chat in `sidera worktree list`
    const wtListRes = await runCliCapture(['worktree', 'list', '--json'], { env: managerEnv });
    expect(wtListRes.code).toBe(0);
    const worktrees = ((wtListRes.json!.data as Record<string, unknown>).worktrees ??
      []) as Record<string, unknown>[];
    const ownedEntry = worktrees.find((w) => w.branch === 'feat/mgr-owned-wt');
    expect(ownedEntry).toBeDefined();
    expect(ownedEntry!.path).toBe(childWorktreePath);
    const boundChats = (ownedEntry!.chats ?? []) as Record<string, unknown>[];
    expect(boundChats.some((c) => c.chatId === childChatId)).toBe(true);

    // Manager can remove its own handoff-created worktree with `--archive-chats` (exit 0, no 403 cli_caller_scope_denied)
    const wtRmRes = await runCliCapture(
      ['worktree', 'rm', 'feat/mgr-owned-wt', '--archive-chats', '--json'],
      { env: managerEnv }
    );
    expect(wtRmRes.code).toBe(0);
  });
});
