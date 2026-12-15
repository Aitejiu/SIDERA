import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  applyTaskSpaceMigrations,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceError,
  TaskSpaceStore,
  type ProjectIdentity,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskSpaceCaller
} from '../src/task-space/index.js';
import { DEFAULT_PROJECT_OVERVIEW, hasProjectOverviewContent } from '../src/task-space/types.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-home-v3-'): string {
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
  writeFileSync(path.join(repoDir, 'README.md'), '# Project Home V3\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function createFakeOarAdapter(): OarRuntimeAdapter {
  return {
    probeInstallation: async (_kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: '0.175.0'
    }),
    sessionCapabilities: async () => ({
      mcpTransports: ['stdio'],
      steer: true,
      images: false,
      permissionModes: ['full-access', 'plan']
    }),
    refusedSessionOptions: async () => ({}),
    credentialsOf: async () => undefined,
    authStatus: async () => ({ kind: 'logged_in', source: 'synthetic' }),
    providers: async () => [] as never,
    listModels: async () => ({ kind: 'ok', models: [] }),
    accountUsage: async () => undefined,
    openSession: async () => {
      throw new Error('openSession should not be called');
    }
  };
}

function createUnitHarness(initialNow = '2026-12-15T10:00:00.000Z') {
  const db = new Database(':memory:');
  applyTaskSpaceMigrations(db);
  const retriever = new TaskConversationRetriever(db);
  const store = new TaskSpaceStore(db, retriever);
  const pulses = new Map<string, TaskExecutionPulse>();
  let now = initialNow;
  let currentBranch: string | null = 'main';

  const bridge: TaskExecutionBridge = {
    async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
      return {
        projectKey: directory,
        displayName: path.basename(directory) || directory,
        branch: currentBranch,
        isWorktree: currentBranch !== 'main'
      };
    },
    async readExecutionPulses(links) {
      const out = new Map<string, TaskExecutionPulse>();
      for (const link of links) {
        if (link.chatId && pulses.has(link.chatId)) {
          out.set(link.chatId, pulses.get(link.chatId)!);
        }
      }
      return out;
    },
    async readCompletedTurns() {
      return null;
    },
    async summarizeConversationDraft() {
      return 'summary';
    },
    async deliverHandoffPrompt() {
      return { chatId: 'chat-1', inputId: 'inp-1' };
    },
    async replyPendingQuestion() {}
  };

  const coordinator = new TaskSpaceCoordinator({
    store,
    retriever,
    bridge,
    now: () => now
  });

  return {
    db,
    store,
    coordinator,
    pulses,
    setNow: (iso: string) => {
      now = iso;
    },
    setBranch: (branch: string | null) => {
      currentBranch = branch;
    }
  };
}

describe('PROJECT-HOME-V3 boundary & migration invariants', () => {
  it('preserves exact migration IDs and keeps task-space/types.ts free of cross-module imports', () => {
    expect(SERVER_TASK_SPACE_MIGRATIONS.map((m) => m.id)).toEqual([
      '0002-task-space',
      '0003-task-space-collaboration',
      '0004-task-space-demands'
    ]);

    const typesText = readFileSync(path.resolve('apps/server/src/task-space/types.ts'), 'utf8');
    for (const token of [
      '@sidera/chat',
      '@sidera/catalog',
      '@sidera/runtime',
      'DispatchCoordinator',
      'WorktreeManager',
      'better-sqlite3',
      'fastify'
    ]) {
      expect(typesText).not.toContain(token);
    }
  });
});

describe('PROJECT-HOME-V3 overview persistence, validation, and panorama metrics', () => {
  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('persists projectOverview cleanly inside conventions_json without cross-contamination or breaking silent empty state', async () => {
    const h = createUnitHarness('2026-12-15T10:00:00.000Z');
    try {
      const project = '/repo/sidera';
      const emptyBoard = await h.coordinator.getProjectBoard(project, owner);
      expect(emptyBoard.projectOverview).toEqual(DEFAULT_PROJECT_OVERVIEW);
      expect(emptyBoard.space.projectOverview).toEqual(DEFAULT_PROJECT_OVERVIEW);
      expect(emptyBoard.space.revision).toBe(0);
      expect(await h.coordinator.listProjectSummaries(owner)).toEqual([]);

      // Write conventions first
      await h.coordinator.updateProjectBoard(
        {
          project,
          conventions: {
            branchPolicy: 'isolated_no_merge',
            baseBranch: 'main',
            branchPrefix: 'feat/'
          }
        },
        owner
      );

      // Add summary, milestone, and memo via partial projectOverview patch
      h.setNow('2026-12-15T10:05:00.000Z');
      const updated = await h.coordinator.updateProjectBoard(
        {
          project,
          expectedRevision: 1,
          projectOverview: {
            summary: '# SIDERA\n\n模块化本机 AI 工作台。',
            milestones: [
              {
                title: 'M1 基础内核',
                status: 'locked_pass',
                branch: 'main',
                commitSha: '7032e7fa972f',
                summary: '六道门禁全绿'
              },
              {
                title: 'M2 项目主页',
                status: 'active',
                branch: 'feat/project-home'
              }
            ],
            notes: [
              { text: '核查深色模式对比度' },
              { text: '清理旧缓存', resolved: true }
            ]
          }
        },
        owner
      );

      expect(updated.revision).toBe(2);
      expect(updated.projectOverview.summary).toBe('# SIDERA\n\n模块化本机 AI 工作台。');
      expect(updated.projectOverview.milestones).toHaveLength(2);
      expect(updated.projectOverview.milestones[0]!.id).toMatch(/^ms_[0-9a-f]{12}$/);
      expect(updated.projectOverview.milestones[0]!.updatedAt).toBe('2026-12-15T10:05:00.000Z');
      expect(updated.projectOverview.notes[0]!.id).toMatch(/^nt_[0-9a-f]{12}$/);
      expect(updated.projectOverview.notes[0]!.resolved).toBe(false);
      expect(updated.projectOverview.notes[1]!.resolved).toBe(true);
      expect(updated.conventions.branchPolicy).toBe('isolated_no_merge');
      expect('projectOverview' in (updated.conventions as unknown as Record<string, unknown>)).toBe(false);

      // Update conventions only -> projectOverview MUST survive
      await h.coordinator.updateProjectBoard(
        {
          project,
          expectedRevision: 2,
          conventions: { docPaths: ['ARCHITECTURE.md'] }
        },
        owner
      );
      const afterConv = await h.coordinator.getProjectBoard(project, owner);
      expect(afterConv.space.conventions.docPaths).toEqual(['ARCHITECTURE.md']);
      expect(afterConv.projectOverview.summary).toBe('# SIDERA\n\n模块化本机 AI 工作台。');
      expect(afterConv.projectOverview.milestones).toHaveLength(2);

      // Update one milestone & toggle note -> unchanged milestone keeps updatedAt, toggled note keeps createdAt
      const ms0 = afterConv.projectOverview.milestones[0]!;
      const ms1 = afterConv.projectOverview.milestones[1]!;
      const nt0 = afterConv.projectOverview.notes[0]!;
      h.setNow('2026-12-15T11:30:00.000Z');
      const afterEdit = await h.coordinator.updateProjectBoard(
        {
          project,
          expectedRevision: 3,
          projectOverview: {
            milestones: [
              { id: ms0.id, title: ms0.title, status: ms0.status, branch: ms0.branch, commitSha: ms0.commitSha, summary: ms0.summary },
              { id: ms1.id, title: ms1.title, status: 'verified', branch: ms1.branch, commitSha: 'deadbeef1234' }
            ],
            notes: [{ id: nt0.id, text: nt0.text, resolved: true }]
          }
        },
        owner
      );
      expect(afterEdit.projectOverview.milestones[0]!.updatedAt).toBe('2026-12-15T10:05:00.000Z');
      expect(afterEdit.projectOverview.milestones[1]!.updatedAt).toBe('2026-12-15T11:30:00.000Z');
      expect(afterEdit.projectOverview.notes[0]!.createdAt).toBe('2026-12-15T10:05:00.000Z');
      expect(afterEdit.projectOverview.notes[0]!.resolved).toBe(true);

      // Project with ONLY projectOverview (0 tasks, empty blackboard, default conventions) is listed
      const projectOnlyOverview = '/repo/overview-only';
      await h.coordinator.updateProjectBoard(
        { project: projectOnlyOverview, projectOverview: { notes: [{ text: '首条备忘' }] } },
        owner
      );
      const summaries = await h.coordinator.listProjectSummaries(owner);
      expect(summaries.some((s) => s.projectKey === projectOnlyOverview)).toBe(true);

      // Clearing projectOverview omits the embedded key in SQLite and hides empty project again
      await h.coordinator.updateProjectBoard(
        { project: projectOnlyOverview, projectOverview: { summary: '', milestones: [], notes: [] } },
        owner
      );
      const row = h.db
        .prepare('SELECT conventions_json FROM task_spaces WHERE project_key = ?')
        .get(projectOnlyOverview) as { conventions_json: string };
      expect(JSON.parse(row.conventions_json).projectOverview).toBeUndefined();
      expect(hasProjectOverviewContent(DEFAULT_PROJECT_OVERVIEW)).toBe(false);
      expect((await h.coordinator.listProjectSummaries(owner)).some((s) => s.projectKey === projectOnlyOverview)).toBe(
        false
      );

      // Stale expectedRevision throws 409
      await expect(
        h.coordinator.updateProjectBoard(
          { project, expectedRevision: 1, projectOverview: { summary: 'stale' } },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 409, code: 'revision_conflict' });
    } finally {
      h.db.close();
    }
  });

  it('computes accurate panorama progress and branch rollups while keeping board.stats untouched', async () => {
    const h = createUnitHarness('2026-12-15T09:00:00.000Z');
    try {
      const project = '/repo/sidera';
      await h.coordinator.updateProjectBoard(
        {
          project,
          conventions: { baseBranch: 'main' },
          projectOverview: {
            milestones: [
              { title: 'M1', status: 'locked_pass' },
              { title: 'M2', status: 'verified' },
              { title: 'M3', status: 'planned' }
            ],
            notes: [
              { text: 'open 1', resolved: false },
              { text: 'open 2', resolved: false },
              { text: 'closed 1', resolved: true }
            ]
          }
        },
        owner
      );

      h.pulses.set('chat-run', {
        chatId: 'chat-run',
        exists: true,
        archived: false,
        title: 'Mobile Worker',
        runState: 'running'
      });
      h.pulses.set('chat-archived', {
        chatId: 'chat-archived',
        exists: true,
        archived: true,
        title: 'Old Worker',
        runState: 'idle'
      });

      // Older task on feat/mobile with commitSha
      h.setNow('2026-12-15T09:10:00.000Z');
      await h.coordinator.createTask(
        {
          project,
          title: 'Mobile shell',
          status: 'needs_me',
          needsMeReason: 'review',
          verificationStatus: 'passed',
          branch: 'feat/mobile',
          subtopic: '移动端',
          commitSha: '1111aaaa',
          activeChatId: 'chat-run'
        },
        owner
      );

      // Newer task on feat/mobile WITHOUT commitSha must not erase 1111aaaa
      h.setNow('2026-12-15T09:20:00.000Z');
      await h.coordinator.createTask(
        {
          project,
          title: 'Mobile docs',
          status: 'in_progress',
          branch: 'feat/mobile',
          activeChatId: 'chat-archived'
        },
        owner
      );

      // Even newer task on feat/api with failed verification
      h.setNow('2026-12-15T09:30:00.000Z');
      await h.coordinator.createTask(
        {
          project,
          title: 'API audit',
          status: 'done',
          verificationStatus: 'failed',
          branch: 'feat/api',
          commitSha: '2222bbbb'
        },
        owner
      );

      // Subtopic-only task without branch
      h.setNow('2026-12-15T09:40:00.000Z');
      await h.coordinator.createTask(
        {
          project,
          title: 'Design notes',
          status: 'backlog',
          subtopic: '视觉探索'
        },
        owner
      );

      const board = await h.coordinator.getProjectBoard(project, owner);
      expect(board.stats).toEqual({ total: 4, backlog: 1, inProgress: 1, needsMe: 1, done: 1 });
      expect(board.panorama.baseBranch).toBe('main');
      expect(board.panorama.progress).toEqual({
        totalTasks: 4,
        completedTasks: 1,
        verifiedTasks: 1,
        failedTasks: 1,
        awaitingSignoffTasks: 1,
        completionRate: 25,
        verificationRate: 25,
        milestonesTotal: 3,
        milestonesCompleted: 2,
        milestonesLocked: 1,
        openNotes: 2,
        resolvedNotes: 1
      });

      // Sorted: main (isBase + isCurrent), feat/mobile (running + needsMe), feat/api, subtopic:视觉探索 (newest idle)
      expect(board.panorama.branches.map((b) => b.key)).toEqual([
        'branch:main',
        'branch:feat/mobile',
        'subtopic:视觉探索',
        'branch:feat/api'
      ]);
      const mobile = board.panorama.branches[1]!;
      expect(mobile.latestCommitSha).toBe('1111aaaa');
      expect(mobile.taskCount).toBe(2);
      expect(mobile.verifiedCount).toBe(1);
      expect(mobile.needsMeCount).toBe(1);
      expect(mobile.runningCount).toBe(1);
      expect(mobile.chatIds).toEqual(['chat-run']);
    } finally {
      h.db.close();
    }
  });

  it('rejects malformed projectOverview payloads and duplicate IDs', async () => {
    const h = createUnitHarness();
    try {
      const project = '/repo/sidera';
      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              milestones: [{ title: 'Bad', status: 'invalid' as never }]
            }
          },
          owner
        )
      ).rejects.toThrow(TaskSpaceError);

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              milestones: [
                { id: 'dup', title: 'One', status: 'planned' },
                { id: 'dup', title: 'Two', status: 'active' }
              ]
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              milestones: [{ title: 'Bad branch', status: 'planned', branch: 'bad branch name' }]
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              milestones: [{ title: 'Bad sha', status: 'planned', commitSha: 'abc def' }]
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              notes: [{ text: '   ' }]
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              notes: [{ text: 'ok', createdAt: 'not-a-date' }]
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              milestones: Array.from({ length: 51 }, (_, i) => ({ title: `M${i}`, status: 'planned' as const }))
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              notes: Array.from({ length: 101 }, (_, i) => ({ text: `N${i}` }))
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });
    } finally {
      h.db.close();
    }
  });
});

describe('PROJECT-HOME-V3 HTTP route integration', () => {
  it('accepts PATCH /api/task-space/board projectOverview, enforces strict keys, and returns panorama on GET', async () => {
    const dataDir = temporaryDirectory('sidera-home-data-');
    const rootDir = temporaryDirectory('sidera-home-root-');
    const repoDir = initGitRepo(path.join(rootDir, 'demo-repo'));
    const binDir = temporaryDirectory('sidera-home-bin-');
    const fakeBin = path.join(binDir, 'codex');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const sidera = await createSideraApp({
      dataDir,
      runtimeOarAdapter: createFakeOarAdapter(),
      chatTitleSummarizer: null,
      projectRoots: [rootDir],
      strictProjectRoots: true
    });
    openApps.push(sidera);

    // Reject unknown field inside projectOverview
    const badRes = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
      payload: {
        project: repoDir,
        projectOverview: { summary: 'ok', extra: true }
      }
    });
    expect(badRes.statusCode).toBe(400);

    // Valid PATCH
    const patchRes = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
      payload: {
        project: repoDir,
        projectOverview: {
          summary: '全局定位摘要',
          milestones: [{ title: 'Alpha', status: 'locked_pass', branch: 'main', commitSha: 'abc1234' }],
          notes: [{ text: '补充真机回归' }]
        }
      }
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json().data;
    expect(patched.projectOverview.summary).toBe('全局定位摘要');
    expect(patched.projectOverview.milestones).toHaveLength(1);
    expect(patched.projectOverview.notes).toHaveLength(1);

    // GET returns projectOverview and panorama
    const getRes = await sidera.app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: { host: '127.0.0.1:4519' }
    });
    expect(getRes.statusCode).toBe(200);
    const board = getRes.json().data;
    expect(board.projectOverview.summary).toBe('全局定位摘要');
    expect(board.panorama.progress.milestonesLocked).toBe(1);
    expect(board.panorama.progress.openNotes).toBe(1);
    expect(board.panorama.branches[0]).toMatchObject({ branch: 'main', isBase: true, isCurrent: true });

    // Plan-mode agent session is rejected with 403 plan_mode_readonly
    const inst = await sidera.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: fakeBin
    });
    const cfg = await sidera.modules.catalog.service.createRuntimeConfig({
      name: 'Cfg',
      runtimeId: inst.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'codex', modelId: 'm1' }
    });
    const planRole = await sidera.modules.catalog.service.createRole({
      name: 'Reviewer',
      description: 'Read only',
      instructions: 'Review only.',
      runtimeConfigId: cfg.runtimeConfigId,
      permissionMode: 'plan'
    });
    const planChat = await sidera.modules.chat.service.create({
      roleId: planRole.roleId,
      directory: repoDir,
      title: 'Plan Chat'
    });
    const token = sidera.cliAuth.mintAgentSessionToken({
      chatId: planChat.chatId,
      roleId: planRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const planRes = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: {
        host: '127.0.0.1:4519',
        'content-type': 'application/json',
        'x-sidera-cli-token': token
      },
      payload: {
        project: repoDir,
        projectOverview: { summary: 'blocked' }
      }
    });
    expect(planRes.statusCode).toBe(403);
    const planBody = planRes.json() as { code?: string; error?: { code?: string } };
    expect(planBody.error?.code ?? planBody.code).toBe('plan_mode_readonly');
  });
});
