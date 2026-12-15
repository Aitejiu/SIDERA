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
  DEFAULT_PROJECT_CONVENTIONS,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceStore,
  type ProjectIdentity,
  type TaskExecutionBridge,
  type TaskSpaceCaller
} from '../src/task-space/index.js';
import {
  DEFAULT_AUTONOMY_MODE,
  DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY,
  DEFAULT_PROJECT_OVERVIEW,
  hasNonDefaultConventions,
  hasProjectOverviewContent
} from '../src/task-space/types.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-autonomy-v4-'): string {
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
  writeFileSync(path.join(repoDir, 'README.md'), '# Autonomy V4\n', 'utf8');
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

function createUnitHarness(initialNow = '2026-12-15T12:00:00.000Z') {
  const db = new Database(':memory:');
  applyTaskSpaceMigrations(db);
  const retriever = new TaskConversationRetriever(db);
  const store = new TaskSpaceStore(db, retriever);
  let now = initialNow;
  const branchByDir = new Map<string, { projectKey: string; branch: string | null }>();

  const bridge: TaskExecutionBridge = {
    async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
      const mapped = branchByDir.get(directory);
      const projectKey = mapped?.projectKey ?? directory;
      const branch = mapped?.branch ?? 'main';
      return {
        projectKey,
        displayName: path.basename(projectKey) || projectKey,
        branch,
        isWorktree: directory !== projectKey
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
    async deliverHandoffPrompt() {
      return { chatId: 'chat-1', inputId: 'inp-1' };
    },
    async replyPendingQuestion() {}
  };

  const events: unknown[] = [];
  const coordinator = new TaskSpaceCoordinator({
    store,
    retriever,
    bridge,
    now: () => now,
    onMutated: (ev) => events.push(ev)
  });

  return {
    db,
    store,
    coordinator,
    events,
    setNow: (iso: string) => {
      now = iso;
    },
    mapDir: (dir: string, projectKey: string, branch: string | null) => {
      branchByDir.set(dir, { projectKey, branch });
    }
  };
}

describe('PROJECT-HOME-AUTONOMY-V4 boundaries, persistence & conventions rendering', () => {
  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('adds zero SQLite migrations and keeps core task-space files isolated', () => {
    expect(SERVER_TASK_SPACE_MIGRATIONS.map((m) => m.id)).toEqual([
      '0002-task-space',
      '0003-task-space-collaboration',
      '0004-task-space-demands'
    ]);
    for (const file of ['types.ts', 'store.ts', 'coordinator.ts']) {
      const text = readFileSync(path.resolve('apps/server/src/task-space', file), 'utf8');
      for (const token of ['@sidera/chat', '@sidera/catalog', '@sidera/runtime', 'fastify']) {
        expect(text, `${file} must not import ${token}`).not.toContain(token);
      }
    }
  });

  it('defaults and persists autonomyMode & workstreams inside conventions_json without leaking projectOverview', async () => {
    const h = createUnitHarness('2026-12-15T12:00:00.000Z');
    try {
      const project = '/repo/autonomy';
      const empty = await h.coordinator.getProjectBoard(project, owner);
      expect(empty.space.conventions.autonomyMode).toBe(DEFAULT_AUTONOMY_MODE);
      expect(empty.projectOverview.workstreams).toEqual([]);
      expect(hasNonDefaultConventions(DEFAULT_PROJECT_CONVENTIONS)).toBe(false);
      expect(hasNonDefaultConventions(DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY)).toBe(false);
      expect(
        hasNonDefaultConventions({ ...DEFAULT_PROJECT_CONVENTIONS, autonomyMode: 'full_local_auto' })
      ).toBe(true);
      expect(hasProjectOverviewContent(DEFAULT_PROJECT_OVERVIEW)).toBe(false);
      expect(await h.coordinator.listProjectSummaries(owner)).toEqual([]);

      // Setting non-default autonomyMode alone makes the project visible in summaries
      const updated = await h.coordinator.updateProjectBoard(
        { project, conventions: { autonomyMode: 'auto_until_merge_gate' } },
        owner
      );
      expect(updated.conventions.autonomyMode).toBe('auto_until_merge_gate');
      expect((await h.coordinator.listProjectSummaries(owner)).map((s) => s.projectKey)).toEqual([
        project
      ]);

      // Reject unknown autonomyMode
      await expect(
        h.coordinator.updateProjectBoard(
          { project, conventions: { autonomyMode: 'yolo' as never } },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      // Patch workstreams + preserve summary/milestones/notes & autonomyMode
      h.setNow('2026-12-15T12:10:00.000Z');
      const withWs = await h.coordinator.updateProjectBoard(
        {
          project,
          expectedRevision: 1,
          projectOverview: {
            summary: '长期演进项目',
            workstreams: [
              {
                branch: 'feat/alpha',
                subtopic: 'Alpha 战线',
                gateState: 'awaiting_plan_approval',
                isolatedExperiment: true,
                planSummary: '第一步：搭建接口'
              }
            ]
          }
        },
        owner
      );
      expect(withWs.conventions.autonomyMode).toBe('auto_until_merge_gate');
      expect('projectOverview' in (withWs.conventions as unknown as Record<string, unknown>)).toBe(
        false
      );
      expect('__projectOverview' in (withWs.conventions as unknown as Record<string, unknown>)).toBe(
        false
      );
      expect(withWs.projectOverview.workstreams).toEqual([
        {
          key: 'branch:feat/alpha',
          branch: 'feat/alpha',
          subtopic: 'Alpha 战线',
          title: 'Alpha 战线',
          gateState: 'awaiting_plan_approval',
          isolatedExperiment: true,
          planSummary: '第一步：搭建接口',
          mergeSummary: '',
          updatedAt: '2026-12-15T12:10:00.000Z',
          archivedAt: null
        }
      ]);

      // Unchanged workstream keeps updatedAt; rejecting >100 entries & duplicate keys
      h.setNow('2026-12-15T12:30:00.000Z');
      const reSaved = await h.coordinator.updateProjectBoard(
        {
          project,
          projectOverview: {
            workstreams: [
              {
                branch: 'feat/alpha',
                subtopic: 'Alpha 战线',
                gateState: 'awaiting_plan_approval',
                isolatedExperiment: true,
                planSummary: '第一步：搭建接口'
              }
            ]
          }
        },
        owner
      );
      expect(reSaved.projectOverview.workstreams[0]!.updatedAt).toBe('2026-12-15T12:10:00.000Z');

      await expect(
        h.coordinator.updateProjectBoard(
          {
            project,
            projectOverview: {
              workstreams: [{ branch: 'feat/dup' }, { branch: 'feat/dup' }]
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
              workstreams: Array.from({ length: 101 }, (_, i) => ({ branch: `feat/w-${i}` }))
            }
          },
          owner
        )
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_request' });

      // Resetting back to default autonomyMode & empty overview omits projectOverview and hides from summaries
      await h.coordinator.updateProjectBoard(
        {
          project,
          conventions: { autonomyMode: 'plan_then_merge_gate' },
          projectOverview: { summary: '', milestones: [], notes: [], workstreams: [] }
        },
        owner
      );
      const rawRow = h.db
        .prepare('SELECT conventions_json FROM task_spaces WHERE project_key = ?')
        .get(project) as { conventions_json: string };
      expect(JSON.parse(rawRow.conventions_json).projectOverview).toBeUndefined();
      expect(await h.coordinator.listProjectSummaries(owner)).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  it('injects autonomyMode, 1 Subtopic = 1 Git Branch rule, and isolatedExperiment constraints in renderProjectConventionsBlock', async () => {
    const h = createUnitHarness();
    try {
      const repo = '/repo/demo';
      const wtExp = '/wt/exp-spike';
      h.mapDir(repo, repo, 'main');
      h.mapDir(wtExp, repo, 'feat/exp-spike');

      // Uninitialized space returns null
      expect(await h.coordinator.renderProjectConventionsBlock(repo)).toBeNull();

      // Default autonomy mode space still renders autonomy + 1 Subtopic = 1 Git Branch
      await h.coordinator.applyWorkstreamGate(
        { project: repo, branch: 'feat/exp-spike', action: 'set_isolated', isolatedExperiment: true },
        owner
      );
      const mainBlock = await h.coordinator.renderProjectConventionsBlock(repo);
      expect(mainBlock).toContain('Autonomy Mode: plan_then_merge_gate');
      expect(mainBlock).toContain('1 Subtopic = 1 Git Branch');
      expect(mainBlock).toContain('feat/exp-spike');
      expect(mainBlock).not.toContain('CURRENT BRANCH');

      const expBlock = await h.coordinator.renderProjectConventionsBlock(wtExp);
      expect(expBlock).toContain("CURRENT BRANCH 'feat/exp-spike' IS ISOLATED");

      await h.coordinator.updateProjectBoard(
        { project: repo, conventions: { autonomyMode: 'full_local_auto' } },
        owner
      );
      const autoBlock = await h.coordinator.renderProjectConventionsBlock(repo);
      expect(autoBlock).toContain('Autonomy Mode: full_local_auto');
    } finally {
      h.db.close();
    }
  });
});

describe('PROJECT-HOME-AUTONOMY-V4 HTTP route & hard server merge-stop gate', () => {
  it('enforces human-only approval, merge_approval_required, branch_isolated_experiment, and updates stats/summaries needsMe', async () => {
    const dataDir = temporaryDirectory('sidera-v4-data-');
    const rootDir = temporaryDirectory('sidera-v4-root-');
    const repoDir = initGitRepo(path.join(rootDir, 'repo-a'));
    const otherRepoDir = initGitRepo(path.join(rootDir, 'repo-b'));
    const binDir = temporaryDirectory('sidera-v4-bin-');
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
    const managerRole = await sidera.modules.catalog.service.createRole({
      name: 'Manager',
      description: 'Coordinator',
      instructions: 'Manage work.',
      runtimeConfigId: cfg.runtimeConfigId,
      permissionMode: 'full-access'
    });
    const planRole = await sidera.modules.catalog.service.createRole({
      name: 'Reviewer',
      description: 'Read-only',
      instructions: 'Review.',
      runtimeConfigId: cfg.runtimeConfigId,
      permissionMode: 'plan'
    });
    const managerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager A'
    });
    const planChat = await sidera.modules.chat.service.create({
      roleId: planRole.roleId,
      directory: repoDir,
      title: 'Plan A'
    });
    const otherChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: otherRepoDir,
      title: 'Manager B'
    });

    const agentToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: managerChat.chatId,
      roleId: managerRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const planToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: planChat.chatId,
      roleId: planRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const otherToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: otherChat.chatId,
      roleId: managerRole.roleId,
      workspaceDirectory: otherRepoDir,
      orchestrationDepth: 0
    });

    const ownerHeaders = { host: '127.0.0.1:4519', 'content-type': 'application/json' };
    const agentHeaders = { ...ownerHeaders, 'x-sidera-cli-token': agentToken };
    const planHeaders = { ...ownerHeaders, 'x-sidera-cli-token': planToken };
    const otherHeaders = { ...ownerHeaders, 'x-sidera-cli-token': otherToken };
    const errCode = (res: { json: () => unknown }) => {
      const body = res.json() as { error?: { code?: string }; code?: string };
      return body.error?.code ?? body.code;
    };

    // Validation: unknown field, missing action, missing branch/subtopic, invalid autonomyMode
    expect(
      (
        await sidera.app.inject({
          method: 'POST',
          url: '/api/task-space/workstreams/gate',
          headers: ownerHeaders,
          payload: { project: repoDir, branch: 'feat/x', action: 'request_plan', bogus: 1 }
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await sidera.app.inject({
          method: 'POST',
          url: '/api/task-space/workstreams/gate',
          headers: ownerHeaders,
          payload: { project: repoDir, action: 'request_plan' }
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await sidera.app.inject({
          method: 'PATCH',
          url: '/api/task-space/board',
          headers: ownerHeaders,
          payload: { project: repoDir, conventions: { autonomyMode: 'invalid_mode' } }
        })
      ).statusCode
    ).toBe(400);

    // Plan-mode agent rejected
    const planGateRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: planHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'request_plan', summary: 'plan' }
    });
    expect(planGateRes.statusCode).toBe(403);
    expect(errCode(planGateRes)).toBe('plan_mode_readonly');

    // Cross-project agent rejected
    const crossRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: otherHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'request_plan', summary: 'plan' }
    });
    expect(crossRes.statusCode).toBe(403);
    expect(errCode(crossRes)).toBe('task_project_forbidden');

    // Agent requests plan approval
    const reqPlan = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/pay',
        subtopic: '支付改造',
        action: 'request_plan',
        summary: '1. 写接口 2. 写前端'
      }
    });
    expect(reqPlan.statusCode).toBe(200);
    expect(reqPlan.json().data.workstream).toMatchObject({
      key: 'branch:feat/pay',
      gateState: 'awaiting_plan_approval',
      planSummary: '1. 写接口 2. 写前端',
      isolatedExperiment: false,
      archivedAt: null
    });

    // stats.needsMe & summaries.needsMe & pendingGatesCount increment
    const boardAfterPlan = (
      await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data;
    expect(boardAfterPlan.stats.needsMe).toBe(1);

    const summariesAfterPlan = (
      await sidera.app.inject({
        method: 'GET',
        url: '/api/task-space/summaries',
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data as { projectKey: string; needsMe: number; pendingGatesCount: number }[];
    expect(summariesAfterPlan.find((s) => s.projectKey === repoDir)).toMatchObject({
      needsMe: 1,
      pendingGatesCount: 1
    });

    // Agent CANNOT self-approve plan or bypass via PATCH /board
    const agentApprovePlan = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'approve_plan' }
    });
    expect(agentApprovePlan.statusCode).toBe(403);
    expect(errCode(agentApprovePlan)).toBe('human_approval_required');

    const agentBypassPlan = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: agentHeaders,
      payload: {
        project: repoDir,
        projectOverview: {
          workstreams: [{ branch: 'feat/pay', gateState: 'active' }]
        }
      }
    });
    expect(agentBypassPlan.statusCode).toBe(403);
    expect(errCode(agentBypassPlan)).toBe('human_approval_required');

    // R2-01 (C3-QA-01): agent CANNOT rework, skip to request_merge, unarchive, or cross-overwrite awaiting_plan_approval
    for (const action of ['rework', 'request_merge', 'unarchive'] as const) {
      const blocked = await sidera.app.inject({
        method: 'POST',
        url: '/api/task-space/workstreams/gate',
        headers: agentHeaders,
        payload: { project: repoDir, branch: 'feat/pay', action }
      });
      expect(blocked.statusCode, `agent ${action} on awaiting_plan_approval`).toBe(403);
      expect(errCode(blocked)).toBe('human_approval_required');
    }
    const agentCrossPlan = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: agentHeaders,
      payload: {
        project: repoDir,
        projectOverview: {
          workstreams: [{ branch: 'feat/pay', gateState: 'awaiting_merge_approval' }]
        }
      }
    });
    expect(agentCrossPlan.statusCode).toBe(403);
    expect(errCode(agentCrossPlan)).toBe('human_approval_required');

    // Agent CANNOT escalate autonomyMode via PATCH /board
    const agentEscalate = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: agentHeaders,
      payload: { project: repoDir, conventions: { autonomyMode: 'full_local_auto' } }
    });
    expect(agentEscalate.statusCode).toBe(403);
    expect(errCode(agentEscalate)).toBe('human_approval_required');

    // Human approves plan -> active, needsMe back to 0
    const rev1 = reqPlan.json().data.space.revision as number;
    const staleRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'approve_plan', expectedRevision: rev1 - 1 }
    });
    expect(staleRes.statusCode).toBe(409);

    const ownerApprovePlan = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'approve_plan', expectedRevision: rev1 }
    });
    expect(ownerApprovePlan.statusCode).toBe(200);
    expect(ownerApprovePlan.json().data.workstream.gateState).toBe('active');

    // Agent CANNOT archive directly under plan_then_merge_gate or auto_until_merge_gate
    for (const mode of ['plan_then_merge_gate', 'auto_until_merge_gate'] as const) {
      await sidera.app.inject({
        method: 'PATCH',
        url: '/api/task-space/board',
        headers: ownerHeaders,
        payload: { project: repoDir, conventions: { autonomyMode: mode } }
      });
      const directArchive = await sidera.app.inject({
        method: 'POST',
        url: '/api/task-space/workstreams/gate',
        headers: agentHeaders,
        payload: { project: repoDir, branch: 'feat/pay', action: 'archive' }
      });
      expect(directArchive.statusCode).toBe(403);
      expect(errCode(directArchive)).toBe('merge_approval_required');

      const patchArchive = await sidera.app.inject({
        method: 'PATCH',
        url: '/api/task-space/board',
        headers: agentHeaders,
        payload: {
          project: repoDir,
          projectOverview: { workstreams: [{ branch: 'feat/pay', gateState: 'merged_archived' }] }
        }
      });
      expect(patchArchive.statusCode).toBe(403);
      expect(errCode(patchArchive)).toBe('merge_approval_required');
    }

    // Agent calls request_merge -> agent cannot approve_merge -> human sends rework
    const reqMerge = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/pay',
        action: 'request_merge',
        summary: '六道门禁全绿'
      }
    });
    expect(reqMerge.statusCode).toBe(200);
    expect(reqMerge.json().data.workstream.gateState).toBe('awaiting_merge_approval');

    const agentApproveMerge = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'approve_merge' }
    });
    expect(agentApproveMerge.statusCode).toBe(403);
    expect(errCode(agentApproveMerge)).toBe('human_approval_required');

    // R2-01 (C3-QA-01): agent CANNOT clear or cross-overwrite awaiting_merge_approval via PATCH /board or gate actions
    for (const nextState of ['active', 'awaiting_plan_approval', 'merged_archived'] as const) {
      const patchMerge = await sidera.app.inject({
        method: 'PATCH',
        url: '/api/task-space/board',
        headers: agentHeaders,
        payload: {
          project: repoDir,
          projectOverview: { workstreams: [{ branch: 'feat/pay', gateState: nextState }] }
        }
      });
      expect(patchMerge.statusCode, `agent PATCH awaiting_merge_approval -> ${nextState}`).toBe(403);
      expect(errCode(patchMerge)).toBe('human_approval_required');
    }
    for (const action of ['rework', 'request_plan', 'unarchive'] as const) {
      const blocked = await sidera.app.inject({
        method: 'POST',
        url: '/api/task-space/workstreams/gate',
        headers: agentHeaders,
        payload: { project: repoDir, branch: 'feat/pay', action }
      });
      expect(blocked.statusCode, `agent ${action} on awaiting_merge_approval`).toBe(403);
      expect(errCode(blocked)).toBe('human_approval_required');
    }
    const agentArchivePendingMerge = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'archive' }
    });
    expect(agentArchivePendingMerge.statusCode).toBe(403);
    expect(['merge_approval_required', 'human_approval_required']).toContain(
      errCode(agentArchivePendingMerge)
    );

    const reworkRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/pay',
        action: 'rework',
        summary: '补齐空状态提示'
      }
    });
    expect(reworkRes.statusCode).toBe(200);
    expect(reworkRes.json().data.workstream).toMatchObject({
      gateState: 'active',
      archivedAt: null,
      mergeSummary: '六道门禁全绿\n[返工] 补齐空状态提示'
    });

    // Human approves merge -> merged_archived; subsequent agent archive is idempotent
    const approveMerge = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'approve_merge' }
    });
    expect(approveMerge.statusCode).toBe(200);
    expect(approveMerge.json().data.workstream.gateState).toBe('merged_archived');
    expect(approveMerge.json().data.workstream.archivedAt).not.toBeNull();

    const idemArchive = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'archive' }
    });
    expect(idemArchive.statusCode).toBe(200);

    // Unarchive back to active
    const unarchiveRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'unarchive' }
    });
    expect(unarchiveRes.statusCode).toBe(200);
    expect(unarchiveRes.json().data.workstream).toMatchObject({
      gateState: 'active',
      archivedAt: null
    });

    // Under full_local_auto, agent IS allowed to archive non-isolated branch
    await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: ownerHeaders,
      payload: { project: repoDir, conventions: { autonomyMode: 'full_local_auto' } }
    });
    const autoArchive = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'archive' }
    });
    expect(autoArchive.statusCode).toBe(200);
    expect(autoArchive.json().data.workstream.gateState).toBe('merged_archived');

    // Isolated experiment branch: even under full_local_auto, agent cannot archive or lift isolation
    const setIso = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/spike',
        action: 'set_isolated',
        isolatedExperiment: true
      }
    });
    expect(setIso.statusCode).toBe(200);
    expect(setIso.json().data.workstream.isolatedExperiment).toBe(true);

    const isoArchive = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/spike', action: 'archive' }
    });
    expect(isoArchive.statusCode).toBe(403);
    expect(errCode(isoArchive)).toBe('branch_isolated_experiment');

    const agentLiftIso = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/spike',
        action: 'set_isolated',
        isolatedExperiment: false
      }
    });
    expect(agentLiftIso.statusCode).toBe(403);
    expect(errCode(agentLiftIso)).toBe('branch_isolated_experiment');

    // Owner can lift isolation & archive
    const ownerLiftIso = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: {
        project: repoDir,
        branch: 'feat/spike',
        action: 'set_isolated',
        isolatedExperiment: false
      }
    });
    expect(ownerLiftIso.statusCode).toBe(200);
    expect(ownerLiftIso.json().data.workstream.isolatedExperiment).toBe(false);

    // R2-01: even under full_local_auto, agent cannot archive a pending human approval gate; agent rework still allowed from active/merged_archived; owner rework allowed on pending plan gate
    const reqSpikePlan = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/spike', action: 'request_plan', summary: 'draft' }
    });
    expect(reqSpikePlan.statusCode).toBe(200);

    const autoArchivePending = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/spike', action: 'archive' }
    });
    expect(autoArchivePending.statusCode).toBe(403);
    expect(errCode(autoArchivePending)).toBe('human_approval_required');

    const ownerReworkPlan = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: ownerHeaders,
      payload: { project: repoDir, branch: 'feat/spike', action: 'rework', summary: 'adjust scope' }
    });
    expect(ownerReworkPlan.statusCode).toBe(200);
    expect(ownerReworkPlan.json().data.workstream.gateState).toBe('active');

    const agentReworkArchived = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/workstreams/gate',
      headers: agentHeaders,
      payload: { project: repoDir, branch: 'feat/pay', action: 'rework', summary: 'follow-up' }
    });
    expect(agentReworkArchived.statusCode).toBe(200);
    expect(agentReworkArchived.json().data.workstream.gateState).toBe('active');
  });
});
