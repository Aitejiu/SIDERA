import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { runSideraCli } from '../src/cli/runner.js';
import { getBuiltinSkillGuide } from '../src/cli/skills-guides.js';
import { CLI_COMMAND_SPECS } from '../src/cli/specs.js';
import {
  applyTaskSpaceMigrations,
  DEFAULT_PROJECT_AGENT_POOL,
  hasNonDefaultAgentPool,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceStore,
  type ProjectIdentity,
  type TaskBridgeChatActivity,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskResolvedRole,
  type TaskSpaceCaller
} from '../src/task-space/index.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function tempDir(prefix = 'sidera-e1-'): string {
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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim();
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# Demand Space V2\n', 'utf8');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'dev@sidera.invalid']);
  git(repoDir, ['config', 'user.name', 'Sidera Dev']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  return realpathSync(repoDir);
}

interface CapturedPrompt {
  readonly sessionId: string;
  readonly input: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function createFakeOarAdapter() {
  const prompts: CapturedPrompt[] = [];
  const adapter: OarRuntimeAdapter = {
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
      permissionModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit']
    }),
    refusedSessionOptions: async () => ({}),
    credentialsOf: async () => undefined,
    authStatus: async () => ({ kind: 'logged_in', source: 'synthetic' }),
    providers: async () =>
      [{ id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model' }]
    }),
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOptions) => {
      const opts = sessionOptions as {
        readonly cwd: string;
        readonly resume?: string;
        readonly env?: Record<string, string | undefined>;
      };
      const sessionId = opts.resume ?? randomUUID();
      const env = opts.env ?? {};
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        for (const listener of listeners) {
          listener({ seq, timestamp: Date.now(), sessionId, agentPath: [], ...event });
        }
      };
      return {
        id: sessionId,
        capabilities: { images: false, steer: true },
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
          prompts.push({ sessionId, input, cwd: opts.cwd, env });
          const inputId = promptOpts?.inputId ?? randomUUID();
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            emit({ kind: 'text_delta', text: 'ok' });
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
  return { adapter, prompts };
}

async function runCli(
  argv: readonly string[],
  dataDir: string,
  env?: NodeJS.ProcessEnv
): Promise<{
  readonly code: number;
  readonly data: any;
  readonly error: any;
  readonly rawStdout: string;
  readonly rawStderr: string;
}> {
  let out = '';
  let err = '';
  const code = await runSideraCli(['--json', '--data-dir', dataDir, ...argv], {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    ...(env === undefined ? {} : { env })
  });
  let parsedOut: any;
  let parsedErr: any;
  try {
    parsedOut = out.trim() ? JSON.parse(out) : undefined;
  } catch {
    // ignore
  }
  try {
    parsedErr = err.trim() ? JSON.parse(err) : undefined;
  } catch {
    // ignore
  }
  return { code, data: parsedOut?.data, error: parsedErr?.error, rawStdout: out, rawStderr: err };
}

function makeAgentEnv(
  sidera: SideraApp,
  chatId: string,
  roleId: string,
  workspaceDirectory: string,
  orchestrationDepth = 0
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SIDERA_AGENT_MANAGED: '1',
    SIDERA_URL: sidera.cliAuth.baseUrl,
    SIDERA_CALLER_TOKEN: sidera.cliAuth.mintAgentSessionToken({
      chatId,
      roleId,
      workspaceDirectory,
      orchestrationDepth
    }),
    SIDERA_CHAT_ID: chatId
  };
}

function createUnitHarness(initialNow = '2026-12-16T08:00:00.000Z') {
  const db = new Database(':memory:');
  applyTaskSpaceMigrations(db);
  const retriever = new TaskConversationRetriever(db);
  const store = new TaskSpaceStore(db, retriever);
  let now = initialNow;
  const branchByDir = new Map<string, { projectKey: string; branch: string | null }>();
  const pulses = new Map<string, TaskExecutionPulse>();
  const roles = new Map<string, TaskResolvedRole>();
  const activities: TaskBridgeChatActivity[] = [];
  const deliveredPrompts: Array<{ targetChatId?: string | null; prompt: string }> = [];
  const archivedRoles: string[] = [];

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
    async readExecutionPulses(links) {
      const out = new Map<string, TaskExecutionPulse>();
      for (const link of links) {
        if (link.chatId && pulses.has(link.chatId)) out.set(link.chatId, pulses.get(link.chatId)!);
        if (link.dispatchId && pulses.has(link.dispatchId)) {
          out.set(link.dispatchId, pulses.get(link.dispatchId)!);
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
    async deliverHandoffPrompt(input) {
      deliveredPrompts.push({ targetChatId: input.targetChatId, prompt: input.prompt });
      return { chatId: input.targetChatId ?? 'chat-created', inputId: randomUUID() };
    },
    async replyPendingQuestion() {},
    async resolveRole(ref) {
      return roles.get(ref) ?? [...roles.values()].find((r) => r.name === ref) ?? null;
    },
    async listAllRoles() {
      return [...roles.values()];
    },
    async listProjectActivity() {
      return [...activities];
    },
    async archiveEphemeralRoles(ids) {
      for (const id of ids) {
        archivedRoles.push(id);
        const r = roles.get(id);
        if (r) roles.set(id, { ...r, archived: true });
      }
    }
  };

  const coordinator = new TaskSpaceCoordinator({ store, retriever, bridge, now: () => now });
  return {
    db,
    store,
    coordinator,
    pulses,
    roles,
    activities,
    deliveredPrompts,
    archivedRoles,
    setNow: (iso: string) => {
      now = iso;
    },
    mapDir: (dir: string, projectKey: string, branch: string | null) => {
      branchByDir.set(dir, { projectKey, branch });
    }
  };
}

async function setupServer() {
  const dataDir = tempDir('sidera-e1-data-');
  const rootDir = tempDir('sidera-e1-root-');
  const repoA = initGitRepo(path.join(rootDir, 'repo-a'));
  const repoRaw = initGitRepo(path.join(rootDir, 'repo-raw'));
  const repoB = initGitRepo(path.join(rootDir, 'repo-b'));
  const fakeBin = path.join(tempDir('sidera-e1-bin-'), 'codex');
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fake = createFakeOarAdapter();
  const sidera = await createSideraApp({
    dataDir,
    projectRoots: [rootDir],
    strictProjectRoots: true,
    runtimeOarAdapter: fake.adapter,
    chatPollIntervalMs: 15,
    dispatchQuietWindowMs: 40,
    chatTitleSummarizer: null
  });
  openApps.push(sidera);
  await sidera.app.listen({ host: '127.0.0.1', port: 0 });

  const inst = await sidera.modules.runtime.installations.register({
    kind: 'codex',
    executablePath: fakeBin
  });
  const rc = await sidera.modules.catalog.service.createRuntimeConfig({
    name: 'Codex RC',
    runtimeId: inst.runtimeId,
    authSource: 'native_current',
    model: { providerId: 'codex', modelId: 'default-model' }
  });
  const managerRole = await sidera.modules.catalog.service.createRole({
    name: 'Manager',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    studioAuthority: true,
    avatar: 'pixel:manager'
  });
  const coderRole = await sidera.modules.catalog.service.createRole({
    name: 'Coder',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    avatar: 'pixel:coder'
  });
  const outsiderRole = await sidera.modules.catalog.service.createRole({
    name: 'Outsider',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    avatar: 'pixel:coder'
  });
  const reviewerRole = await sidera.modules.catalog.service.createRole({
    name: 'Reviewer',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'plan',
    avatar: 'pixel:reviewer'
  });
  const verifierRole = await sidera.modules.catalog.service.createRole({
    name: 'Verifier',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    avatar: 'pixel:qa'
  });
  return {
    dataDir,
    repoA,
    repoRaw,
    repoB,
    sidera,
    fake,
    rc,
    managerRole,
    coderRole,
    outsiderRole,
    reviewerRole,
    verifierRole
  };
}

describe('DEMAND-SPACE-V2 migration, CLI surface & independent CAS', () => {
  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('applies 0004-task-space-demands idempotently, preserves exact 11 task * commands, and keeps boundaries clean', () => {
    expect(SERVER_TASK_SPACE_MIGRATIONS.map((m) => m.id)).toEqual([
      '0002-task-space',
      '0003-task-space-collaboration',
      '0004-task-space-demands'
    ]);
    const db = new Database(':memory:');
    try {
      applyTaskSpaceMigrations(db);
      applyTaskSpaceMigrations(db);
      const spaceCols = (db.prepare('PRAGMA table_info(task_spaces)').all() as Array<{ name: string }>).map((c) => c.name);
      const taskCols = (db.prepare('PRAGMA table_info(task_items)').all() as Array<{ name: string }>).map((c) => c.name);
      const demandCols = (db.prepare('PRAGMA table_info(task_demands)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(spaceCols).toContain('agent_pool_json');
      expect(taskCols).toContain('demand_id');
      expect(demandCols).toEqual(
        expect.arrayContaining([
          'demand_id',
          'project_key',
          'title',
          'status',
          'next_step_text',
          'next_step_owner',
          'next_step_updated_at',
          'brief_markdown',
          'plan_summary',
          'merge_summary',
          'lead_role_id',
          'branches_json',
          'allow_paths_json',
          'isolated_experiment',
          'autonomy_mode_override',
          'proposed_roles_json',
          'ephemeral_role_ids_json',
          'merge_commit_sha',
          'legacy_migrated_key',
          'sort_order',
          'revision',
          'archived_at',
          'created_at',
          'updated_at'
        ])
      );
    } finally {
      db.close();
    }

    expect(hasNonDefaultAgentPool(DEFAULT_PROJECT_AGENT_POOL)).toBe(false);
    expect(hasNonDefaultAgentPool({ ...DEFAULT_PROJECT_AGENT_POOL, mode: 'selected' })).toBe(true);

    // Zero new task * command names; required flags registered
    const taskCommands = CLI_COMMAND_SPECS.filter((s) => s.command.startsWith('task '))
      .map((s) => s.command)
      .sort();
    expect(taskCommands).toEqual([
      'task blackboard',
      'task board',
      'task conventions',
      'task create',
      'task get',
      'task handoff',
      'task list',
      'task read-shared',
      'task search-shared',
      'task share-chat',
      'task update'
    ]);
    const flagsOf = (cmd: string) =>
      CLI_COMMAND_SPECS.find((s) => s.command === cmd)!.flags.map((f) => f.name);
    expect(flagsOf('task list')).toContain('--demand');
    expect(flagsOf('task create')).toEqual(expect.arrayContaining(['--demand', '--demand-only']));
    expect(flagsOf('task update')).toContain('--demand');
    expect(flagsOf('task blackboard')).toEqual(
      expect.arrayContaining(['--demand', '--next-step', '--next-owner', '--gate', '--propose-role'])
    );
    expect(flagsOf('task conventions')).toEqual(
      expect.arrayContaining([
        '--pool-mode',
        '--pool-roles',
        '--recruiting-policy',
        '--default-reviewer',
        '--default-verifier'
      ])
    );
    expect(flagsOf('studio role create')).toContain('--ephemeral-demand');
    expect(flagsOf('dispatch start')).toContain('--demand');

    const cliGuide = getBuiltinSkillGuide('sidera-cli')?.content ?? '';
    const orchGuide = getBuiltinSkillGuide('orchestration')?.content ?? '';
    expect(cliGuide).toContain('--ephemeral-demand');
    expect(cliGuide).toContain('--pool-mode');
    expect(orchGuide).toContain('permanent_role_requires_human_approval');
    expect(orchGuide).toContain('Parallel Demand Context Isolation');

    for (const file of ['types.ts', 'store.ts', 'coordinator.ts']) {
      const text = readFileSync(path.resolve('apps/server/src/task-space', file), 'utf8');
      for (const forbidden of ['@sidera/chat', '@sidera/catalog', '@sidera/runtime', 'fastify']) {
        expect(text).not.toContain(forbidden);
      }
    }
  });

  it('maintains independent CAS revision per demand without contending on task_spaces.revision', async () => {
    const h = createUnitHarness();
    try {
      const repo = '/repo/cas';
      const dA = await h.coordinator.createDemand({ project: repo, title: 'Demand A' }, owner);
      const dB = await h.coordinator.createDemand({ project: repo, title: 'Demand B' }, owner);
      expect(dA.demandId).toMatch(/^dmd_[0-9a-f]{16}$/);
      expect(dA.revision).toBe(1);
      expect(dB.revision).toBe(1);
      const spaceRevBefore = h.store.getSpace(repo)!.revision;

      const dA2 = await h.coordinator.updateDemand(
        dA.demandId,
        { briefMarkdown: 'Alpha brief with Bearer sk-live-secret123456789012345', expectedRevision: 1 },
        owner
      );
      expect(dA2.revision).toBe(2);
      expect(dA2.briefMarkdown).toContain('[REDACTED]');
      expect(dA2.briefMarkdown).not.toContain('sk-live-secret123456789012345');

      // Demand B still succeeds at revision 1; stale revision on A fails 409; space revision untouched
      const dB2 = await h.coordinator.updateDemand(
        dB.demandId,
        { nextStepText: 'Ship beta', nextStepOwner: 'manager', expectedRevision: 1 },
        owner
      );
      expect(dB2.revision).toBe(2);
      expect(h.store.getSpace(repo)!.revision).toBe(spaceRevBefore);

      await expect(
        h.coordinator.updateDemand(dA.demandId, { title: 'Stale', expectedRevision: 1 }, owner)
      ).rejects.toMatchObject({ statusCode: 409, code: 'revision_conflict' });
    } finally {
      h.db.close();
    }
  });
});

describe('DEMAND-SPACE-V2 legacy migration, preamble isolation & participant dedupe', () => {
  const owner: TaskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };

  it('idempotently folds single archived legacy workstream + multi-branch tasks + blackboard into one archived demand', async () => {
    const h = createUnitHarness('2026-12-15T10:00:00.000Z');
    try {
      const repo = '/repo/mobile-legacy';
      await h.coordinator.updateProjectBoard(
        {
          project: repo,
          blackboardMarkdown: '# 全站移动端适配专项\n禁合入 main，仅改 ui-redesign/src/**\nToken ghp_1234567890abcdefghijklmnopqrstuv',
          projectOverview: {
            workstreams: [
              {
                branch: 'feat/mobile-adaptation',
                subtopic: '全站移动端适配',
                title: '全站移动端适配',
                gateState: 'merged_archived',
                planSummary: '分3条分支推进',
                mergeSummary: '全部合并'
              }
            ]
          }
        },
        owner
      );
      const t1 = await h.coordinator.createTask(
        { project: repo, title: 'T1', status: 'done', branch: 'feat/mobile-adaptation', commitSha: 'aaa1111' },
        owner
      );
      h.setNow('2026-12-15T10:05:00.000Z');
      const t2 = await h.coordinator.createTask(
        { project: repo, title: 'T2', status: 'done', branch: 'feat/mobile-studio-and-runtimes', commitSha: 'bbb2222' },
        owner
      );
      h.setNow('2026-12-15T10:10:00.000Z');
      const t3 = await h.coordinator.createTask(
        { project: repo, title: 'T3', status: 'done', branch: 'feat/mobile-workspace-and-space', commitSha: 'ccc3333' },
        owner
      );
      h.setNow('2026-12-15T10:15:00.000Z');
      const t4 = await h.coordinator.createTask(
        { project: repo, title: 'T4', status: 'done', branch: 'feat/mobile-adaptation', subtopic: '全站移动端适配' },
        owner
      );

      const board1 = await h.coordinator.getProjectBoard(repo, owner);
      expect(board1.space.blackboardMarkdown).toBe('');
      expect(board1.demands).toHaveLength(1);
      const migrated = board1.demands[0]!;
      expect(migrated.status).toBe('archived');
      expect(migrated.title).toBe('全站移动端适配');
      expect(migrated.briefMarkdown).toContain('全站移动端适配专项');
      expect(migrated.briefMarkdown).not.toContain('ghp_1234567890abcdefghijklmnopqrstuv');
      expect(migrated.briefMarkdown).toContain('[REDACTED]');
      expect([...migrated.branches].sort()).toEqual([
        'feat/mobile-adaptation',
        'feat/mobile-studio-and-runtimes',
        'feat/mobile-workspace-and-space'
      ]);
      expect(migrated.mergeCommitSha).toBe('ccc3333');
      expect(migrated.taskIds.sort()).toEqual([t1.taskId, t2.taskId, t3.taskId, t4.taskId].sort());
      expect(board1.demandCounts).toEqual({ active: 0, inbox: 0, archived: 1, needsHuman: 0 });

      // Idempotent second call
      const board2 = await h.coordinator.getProjectBoard(repo, owner);
      expect(board2.demands).toHaveLength(1);
      expect(board2.demands[0]!.demandId).toBe(migrated.demandId);
      expect(board2.demands[0]!.revision).toBe(migrated.revision);
      expect(board2.space.revision).toBe(board1.space.revision);

      // Empty workstreams keeps legacy blackboard untouched (M1 safety)
      const repoM1 = '/repo/m1';
      await h.coordinator.updateProjectBoard(
        { project: repoM1, blackboardMarkdown: 'Keep legacy M1 blackboard' },
        owner
      );
      const m1Board = await h.coordinator.getProjectBoard(repoM1, owner);
      expect(m1Board.space.blackboardMarkdown).toBe('Keep legacy M1 blackboard');
      expect(m1Board.demands).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  it('never leaks space.blackboardMarkdown or sibling/archived demand briefs in renderProjectConventionsBlock', async () => {
    const h = createUnitHarness();
    try {
      const repo = '/repo/iso';
      const wtA = '/wt/alpha';
      const wtB = '/wt/beta';
      const wtC = '/wt/archived-c';
      const wtOther = '/wt/unmatched';
      h.mapDir(repo, repo, 'main');
      h.mapDir(wtA, repo, 'feat/alpha');
      h.mapDir(wtB, repo, 'feat/beta');
      h.mapDir(wtC, repo, 'feat/old-c');
      h.mapDir(wtOther, repo, 'feat/other');

      await h.coordinator.updateProjectBoard(
        {
          project: repo,
          blackboardMarkdown: 'STALE_GLOBAL_BLACKBOARD_SECRET_RULE',
          conventions: { docPaths: ['ARCHITECTURE.md'] },
          projectOverview: { summary: 'Durable project positioning.' }
        },
        owner
      );
      await h.coordinator.createDemand(
        {
          project: repo,
          title: 'Alpha Feature',
          branches: ['feat/alpha'],
          allowPaths: ['apps/alpha/**'],
          briefMarkdown: 'ALPHA_ONLY_BRIEF_CONTENT',
          isolatedExperiment: true
        },
        owner
      );
      await h.coordinator.createDemand(
        {
          project: repo,
          title: 'Beta Feature',
          branches: ['feat/beta'],
          allowPaths: ['apps/beta/**'],
          briefMarkdown: 'BETA_ONLY_BRIEF_CONTENT'
        },
        owner
      );
      const dC = await h.coordinator.createDemand(
        {
          project: repo,
          title: 'Old Feature',
          branches: ['feat/old-c'],
          briefMarkdown: 'ARCHIVED_C_BRIEF_CONTENT'
        },
        owner
      );
      await h.coordinator.applyDemandGate(dC.demandId, { action: 'archive' }, owner);

      for (const dir of [repo, wtA, wtB, wtC, wtOther]) {
        const block = (await h.coordinator.renderProjectConventionsBlock(dir))!;
        expect(block).toContain('ARCHITECTURE.md');
        expect(block).toContain('Durable project positioning.');
        expect(block).not.toContain('STALE_GLOBAL_BLACKBOARD_SECRET_RULE');
        expect(block).not.toContain('ARCHIVED_C_BRIEF_CONTENT');
      }

      const blockA = (await h.coordinator.renderProjectConventionsBlock(wtA))!;
      expect(blockA).toContain('Alpha Feature');
      expect(blockA).toContain('apps/alpha/**');
      expect(blockA).toContain('ALPHA_ONLY_BRIEF_CONTENT');
      expect(blockA).toContain("CURRENT BRANCH 'feat/alpha' IS ISOLATED");
      expect(blockA).not.toContain('BETA_ONLY_BRIEF_CONTENT');

      const blockB = (await h.coordinator.renderProjectConventionsBlock(wtB))!;
      expect(blockB).toContain('BETA_ONLY_BRIEF_CONTENT');
      expect(blockB).toContain('apps/beta/**');
      expect(blockB).not.toContain('ALPHA_ONLY_BRIEF_CONTENT');

      const blockMain = (await h.coordinator.renderProjectConventionsBlock(repo))!;
      expect(blockMain).not.toContain('ALPHA_ONLY_BRIEF_CONTENT');
      expect(blockMain).not.toContain('BETA_ONLY_BRIEF_CONTENT');
    } finally {
      h.db.close();
    }
  });

  it('deduplicates participants strictly by roleId and ignores paused_error on detached/archived sessions', async () => {
    const h = createUnitHarness();
    try {
      const repo = '/repo/dedupe';
      h.roles.set('role-coder', {
        roleId: 'role-coder',
        name: 'Coder',
        archived: false,
        permissionMode: 'full-access',
        avatar: 'pixel:coder'
      });
      h.roles.set('role-rev', {
        roleId: 'role-rev',
        name: 'Reviewer',
        archived: false,
        permissionMode: 'plan',
        avatar: 'pixel:reviewer'
      });
      const demand = await h.coordinator.createDemand(
        {
          project: repo,
          title: 'Multi-session Demand',
          leadRoleId: 'role-coder',
          branches: ['feat/multi']
        },
        owner
      );
      await h.coordinator.createTask(
        {
          project: repo,
          demandId: demand.demandId,
          title: 'Subtask 1',
          status: 'done',
          ownerRoleId: 'role-coder',
          activeChatId: 'chat-1',
          branch: 'feat/multi'
        },
        owner
      );
      // Historical archived chat with paused_error must be ignored
      h.pulses.set('chat-1', {
        chatId: 'chat-1',
        exists: true,
        archived: true,
        title: 'Old Session 1',
        runState: 'paused_error',
        sessionDetached: true
      });
      h.activities.push(
        {
          chatId: 'chat-1',
          roleId: 'role-coder',
          title: 'Old Session 1',
          directory: '/wt/multi',
          branch: 'feat/multi',
          archived: true,
          runState: 'paused_error',
          updatedAt: '2026-12-16T08:01:00.000Z',
          source: 'dispatch',
          dispatchId: 'dsp-1',
          dispatchStatus: 'escalated'
        },
        {
          chatId: 'chat-2',
          roleId: 'role-coder',
          title: 'Session 2',
          directory: '/wt/multi',
          branch: 'feat/multi',
          archived: false,
          runState: 'idle',
          updatedAt: '2026-12-16T08:02:00.000Z',
          source: 'dispatch',
          dispatchId: 'dsp-2',
          dispatchStatus: 'done'
        },
        {
          chatId: 'chat-3',
          roleId: 'role-coder',
          title: 'Peer Session 3',
          directory: '/wt/multi',
          branch: 'feat/multi',
          archived: false,
          runState: 'idle',
          updatedAt: '2026-12-16T08:03:00.000Z',
          source: 'peer_binding'
        },
        {
          chatId: 'chat-rev',
          roleId: 'role-rev',
          title: 'Review Chat',
          directory: '/wt/multi',
          branch: 'feat/multi',
          archived: false,
          runState: 'running',
          updatedAt: '2026-12-16T08:04:00.000Z',
          source: 'dispatch',
          dispatchId: 'dsp-rev',
          dispatchTitle: '[CodeReview] Multi-session',
          isReviewDispatch: true
        }
      );

      const board = await h.coordinator.getProjectBoard(repo, owner);
      const view = board.demands[0]!;
      expect(view.effectiveStatus).toBe('active'); // NOT blocked by archived paused_error!
      expect(view.participants).toHaveLength(2);
      const coder = view.participants.find((p) => p.roleId === 'role-coder')!;
      expect(coder.isLead).toBe(true);
      expect(coder.sessions).toHaveLength(3);
      expect(coder.sessions.find((s) => s.chatId === 'chat-1')?.runState).toBe('idle');
      expect(coder.activeState).toBe('completed');
      expect(coder.duties).toEqual(expect.arrayContaining(['负责人', '执行子任务 (1)']));
      const rev = view.participants.find((p) => p.roleId === 'role-rev')!;
      expect(rev.activeState).toBe('running');
      expect(rev.duties).toContain('代码审查');
    } finally {
      h.db.close();
    }
  });
});

describe('DEMAND-SPACE-V2 HTTP, Strategy A guardrails, agent pool, auto-review & CLI E2E', () => {
  it('enforces Strategy A role creation, ephemeral quota/auto-archive/promote, human gate, pool filter & CLI routing', async () => {
    const {
      dataDir,
      repoA,
      repoRaw,
      repoB,
      sidera,
      fake,
      rc,
      managerRole,
      coderRole,
      outsiderRole,
      reviewerRole
    } = await setupServer();

    const mgrChatA = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoA,
      title: 'Manager A'
    });
    const mgrChatRaw = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoRaw,
      title: 'Manager Raw'
    });
    const mgrChatB = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoB,
      title: 'Manager B'
    });
    const planChatA = await sidera.modules.chat.service.create({
      roleId: reviewerRole.roleId,
      directory: repoA,
      title: 'Plan A'
    });

    const mgrEnvA = makeAgentEnv(sidera, mgrChatA.chatId, managerRole.roleId, repoA, 0);
    const mgrEnvRaw = makeAgentEnv(sidera, mgrChatRaw.chatId, managerRole.roleId, repoRaw, 0);
    const mgrEnvB = makeAgentEnv(sidera, mgrChatB.chatId, managerRole.roleId, repoB, 0);
    const planEnvA = makeAgentEnv(sidera, planChatA.chatId, reviewerRole.roleId, repoA, 0);

    const ownerHeaders = { host: '127.0.0.1:4519', 'content-type': 'application/json' };
    const mgrHeadersA = { ...ownerHeaders, 'x-sidera-cli-token': mgrEnvA.SIDERA_CALLER_TOKEN! };
    const mgrHeadersB = { ...ownerHeaders, 'x-sidera-cli-token': mgrEnvB.SIDERA_CALLER_TOKEN! };
    const planHeadersA = { ...ownerHeaders, 'x-sidera-cli-token': planEnvA.SIDERA_CALLER_TOKEN! };

    // 1. Uninitialized project: Manager can still create permanent role freely (backward compatibility)
    const rawCreate = await runCli(['studio', 'role', 'create', '--name', 'RawPermanent'], dataDir, mgrEnvRaw);
    expect(rawCreate.code, rawCreate.rawStderr).toBe(0);

    // 2. Initialize repoA task space with managerRoleId & managerChatId
    const initRes = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: ownerHeaders,
      payload: {
        project: repoA,
        managerRoleId: managerRole.roleId,
        managerChatId: mgrChatA.chatId,
        blackboardMarkdown: 'LEGACY_POLLUTED_BB'
      }
    });
    expect(initRes.statusCode).toBe(200);

    // 3. Create Demand via HTTP with dispatchToManager + operationId idempotency
    const opId = randomUUID();
    const createD1 = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      headers: ownerHeaders,
      payload: {
        project: repoA,
        title: 'Payment Rewrite',
        briefMarkdown: 'Rewrite payment flow',
        branches: ['feat/pay-v2'],
        allowPaths: ['apps/server/**'],
        dispatchToManager: true,
        operationId: opId
      }
    });
    expect(createD1.statusCode).toBe(201);
    const d1 = createD1.json().data;
    expect(d1.demandId).toMatch(/^dmd_[0-9a-f]{16}$/);

    const replayD1 = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      headers: ownerHeaders,
      payload: {
        project: repoA,
        title: 'Payment Rewrite',
        briefMarkdown: 'Rewrite payment flow',
        branches: ['feat/pay-v2'],
        allowPaths: ['apps/server/**'],
        dispatchToManager: true,
        operationId: opId
      }
    });
    expect(replayD1.statusCode).toBe(201);
    expect(replayD1.json().data.demandId).toBe(d1.demandId);
    const mgrInputs = await sidera.modules.chat.service.inputs(mgrChatA.chatId, { limit: 10 });
    expect(mgrInputs.some((i) => i.text.includes(`[NEW DEMAND · ${d1.demandId}]`))).toBe(true);

    // Cross-project & plan-mode guards
    expect(
      (await sidera.app.inject({ method: 'GET', url: `/api/task-space/demands/${d1.demandId}`, headers: mgrHeadersB })).statusCode
    ).toBe(403);
    expect(
      (
        await sidera.app.inject({
          method: 'PATCH',
          url: `/api/task-space/demands/${d1.demandId}`,
          headers: planHeadersA,
          payload: { title: 'Blocked' }
        })
      ).statusCode
    ).toBe(403);

    // 4. Strategy A: permanent role creation rejected; ephemeral allowed up to 3
    const deniedPerm = await runCli(['studio', 'role', 'create', '--name', 'UnauthorizedPerm'], dataDir, mgrEnvA);
    expect(deniedPerm.code).toBe(1);
    expect(deniedPerm.error?.code).toBe('permanent_role_requires_human_approval');

    const ephIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await runCli(
        ['studio', 'role', 'create', '--name', `TempSpec${i}`, '--ephemeral-demand', d1.demandId, '--runtime', rc.runtimeConfigId],
        dataDir,
        mgrEnvA
      );
      expect(res.code, res.rawStderr).toBe(0);
      ephIds.push(String(res.data.roleId));
    }
    const eph4 = await runCli(
      ['studio', 'role', 'create', '--name', 'TempSpec4', '--ephemeral-demand', d1.demandId],
      dataDir,
      mgrEnvA
    );
    expect(eph4.code).toBe(1);
    expect(eph4.error?.code).toBe('ephemeral_role_quota_exceeded');

    // Global GET /api/task-space/ephemeral-roles
    const globalEph = await sidera.app.inject({
      method: 'GET',
      url: '/api/task-space/ephemeral-roles',
      headers: { host: '127.0.0.1:4519' }
    });
    expect(globalEph.statusCode).toBe(200);
    expect(globalEph.headers['cache-control']).toBe('no-store');
    expect(globalEph.json().data.items.map((x: any) => x.roleId).sort()).toEqual([...ephIds].sort());

    // Agent from repoB cannot see repoA's ephemeral roles
    const globalEphB = await sidera.app.inject({
      method: 'GET',
      url: '/api/task-space/ephemeral-roles',
      headers: { host: '127.0.0.1:4519', 'x-sidera-cli-token': mgrEnvB.SIDERA_CALLER_TOKEN! }
    });
    expect(globalEphB.json().data.items).toEqual([]);

    // 5. CLI task blackboard --demand + --propose-role + --gate request_plan (0 touch on space.blackboardMarkdown)
    const propJson = JSON.stringify({
      draftId: 'drf_rust',
      name: 'RustSpecialist',
      preset: 'coder',
      runtimeKind: 'codex'
    });
    const bbReqPlan = await runCli(
      [
        'task',
        'blackboard',
        '--demand',
        d1.demandId,
        '--append',
        'Phase 1: schema',
        '--next-step',
        'Review plan',
        '--next-owner',
        'human',
        '--propose-role',
        propJson,
        '--gate',
        'request_plan'
      ],
      dataDir,
      mgrEnvA
    );
    expect(bbReqPlan.code, bbReqPlan.rawStderr).toBe(0);
    expect(bbReqPlan.data.status).toBe('awaiting_plan');
    expect(bbReqPlan.data.briefMarkdown).toContain('Phase 1: schema');
    expect(bbReqPlan.data.proposedRoles).toHaveLength(1);

    const boardCheck = (
      await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoA)}`,
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data;
    expect(boardCheck.space.blackboardMarkdown).toBe('LEGACY_POLLUTED_BB');

    // Hard human approval gate: agent cannot mutate status away from awaiting_plan or approve_plan
    const agentBypass = await sidera.app.inject({
      method: 'PATCH',
      url: `/api/task-space/demands/${d1.demandId}`,
      headers: mgrHeadersA,
      payload: { status: 'active' }
    });
    expect(agentBypass.statusCode).toBe(403);
    expect(agentBypass.json().error.code).toBe('human_approval_required');

    const agentApprove = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${d1.demandId}/gate`,
      headers: mgrHeadersA,
      payload: { action: 'approve_plan', approvedRoleDraftIds: ['drf_rust'] }
    });
    expect(agentApprove.statusCode).toBe(403);
    expect(agentApprove.json().error.code).toBe('human_approval_required');

    // Agent cannot escalate recruitingPolicy or mode via PATCH /board
    const agentEscalatePool = await sidera.app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: mgrHeadersA,
      payload: { project: repoA, agentPool: { recruitingPolicy: 'allow_permanent' } }
    });
    expect(agentEscalatePool.statusCode).toBe(403);
    expect(agentEscalatePool.json().error.code).toBe('human_approval_required');

    // Human approves plan & materializes proposedRoles -> added to agentPool.allowedRoleIds
    const ownerApprove = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${d1.demandId}/gate`,
      headers: ownerHeaders,
      payload: { action: 'approve_plan', approvedRoleDraftIds: ['drf_rust'] }
    });
    expect(ownerApprove.statusCode).toBe(200);
    const approvedData = ownerApprove.json().data;
    expect(approvedData.demand.status).toBe('active');
    expect(approvedData.demand.proposedRoles).toEqual([]);
    expect(approvedData.createdRoles).toHaveLength(1);
    const createdRustId = String(approvedData.createdRoles[0].roleId);
    expect(approvedData.space.agentPool.allowedRoleIds).toContain(createdRustId);

    // 6. Selected pool enforcement on dispatch start & task handoff + CLI task create/list/update
    const setPool = await runCli(
      [
        'task',
        'conventions',
        '--project',
        repoA,
        '--pool-mode',
        'selected',
        '--pool-roles',
        `${coderRole.roleId},${createdRustId},${reviewerRole.roleId}`,
        '--default-reviewer',
        reviewerRole.roleId
      ],
      dataDir
    );
    expect(setPool.code, setPool.rawStderr).toBe(0);

    const demandOnlyCli = await runCli(
      ['task', 'create', '--title', 'Inbox Idea', '--demand', 'new', '--demand-only', '--status', 'inbox', '--project', repoA],
      dataDir
    );
    expect(demandOnlyCli.code, demandOnlyCli.rawStderr).toBe(0);
    expect(demandOnlyCli.data.task).toBeNull();
    expect(demandOnlyCli.data.demand.status).toBe('inbox');

    const pairCli = await runCli(
      ['task', 'create', '--title', 'Atomic Pair', '--demand', 'new', '--project', repoA],
      dataDir
    );
    expect(pairCli.code, pairCli.rawStderr).toBe(0);
    expect(pairCli.data.demandId).toMatch(/^dmd_[0-9a-f]{16}$/);
    const pairDemandId = String(pairCli.data.demandId);

    const subTaskCli = await runCli(
      ['task', 'create', '--title', 'Pay API', '--demand', d1.demandId, '--branch', 'feat/pay-api', '--project', repoA],
      dataDir
    );
    expect(subTaskCli.code, subTaskCli.rawStderr).toBe(0);
    const subTaskId = String(subTaskCli.data.taskId);

    const filteredList = await runCli(['task', 'list', '--project', repoA, '--demand', d1.demandId], dataDir);
    expect(filteredList.data.tasks.map((t: any) => t.taskId)).toEqual([subTaskId]);

    // Handoff with outsider role rejected 403 role_not_in_project_pool
    const badHandoff = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${subTaskId}/handoff`,
      headers: ownerHeaders,
      payload: { kind: 'assign_role', toRoleId: outsiderRole.roleId }
    });
    expect(badHandoff.statusCode).toBe(403);
    expect(badHandoff.json().error.code).toBe('role_not_in_project_pool');

    // dispatch start with outsider role rejected 403 role_not_in_project_pool
    const badDispatch = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Blocked Dispatch',
        '--demand',
        d1.demandId,
        '--role',
        outsiderRole.roleId,
        '--branch',
        'feat/pay-blocked',
        '--spec',
        'Should fail'
      ],
      dataDir,
      mgrEnvA
    );
    expect(badDispatch.code).toBe(1);
    expect(badDispatch.error?.code).toBe('role_not_in_project_pool');

    // Sibling demand cannot use d1's ephemeral role
    const crossEphDispatch = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Cross Eph',
        '--demand',
        pairDemandId,
        '--role',
        ephIds[0]!,
        '--branch',
        'feat/pair-cross',
        '--spec',
        'Should fail'
      ],
      dataDir,
      mgrEnvA
    );
    expect(crossEphDispatch.code).toBe(1);
    expect(crossEphDispatch.error?.code).toBe('role_not_in_project_pool');

    // dispatch start with d1's own ephemeral role succeeds, auto-registers branch & isolates preamble!
    const okDispatch = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Allowed Eph',
        '--demand',
        d1.demandId,
        '--role',
        ephIds[0]!,
        '--branch',
        'feat/pay-eph',
        '--spec',
        'Do work'
      ],
      dataDir,
      mgrEnvA
    );
    expect(okDispatch.code, okDispatch.rawStderr).toBe(0);
    const workerWt = String(okDispatch.data.worktreePath);
    const workerChatId = String(okDispatch.data.workerChatId);
    const detailAfterDispatch = (
      await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/demands/${d1.demandId}`,
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data;
    expect(detailAfterDispatch.demand.branches).toContain('feat/pay-eph');
    expect(detailAfterDispatch.demand.branches).toContain('feat/pay-api');

    // Worker prompt has d1 brief, NOT LEGACY_POLLUTED_BB
    await new Promise((r) => setTimeout(r, 80));
    const workerPrompt = fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === workerChatId);
    expect(workerPrompt?.input).toContain('Rewrite payment flow');
    expect(workerPrompt?.input).not.toContain('LEGACY_POLLUTED_BB');

    // 7. Auto-routing `task blackboard` without --demand for agent_session bound to feat/pay-eph
    const workerEnv = makeAgentEnv(sidera, workerChatId, ephIds[0]!, workerWt, 1);
    const autoRoute = await runCli(
      ['task', 'blackboard', '--append', 'Auto-routed worker note'],
      dataDir,
      workerEnv
    );
    expect(autoRoute.code, autoRoute.rawStderr).toBe(0);
    expect(autoRoute.data.demandId).toBe(d1.demandId);
    expect(autoRoute.data.briefMarkdown).toContain('Auto-routed worker note');
    const bbStillUntouched = (
      await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoA)}`,
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data.space.blackboardMarkdown;
    expect(bbStillUntouched).toBe('LEGACY_POLLUTED_BB');

    // 8. pool_only rejects even ephemeral role creation
    await runCli(['task', 'conventions', '--project', repoA, '--recruiting-policy', 'pool_only'], dataDir);
    const poolOnlyDeny = await runCli(
      ['studio', 'role', 'create', '--name', 'DeniedPoolOnly', '--ephemeral-demand', pairDemandId],
      dataDir,
      mgrEnvA
    );
    expect(poolOnlyDeny.code).toBe(1);
    expect(poolOnlyDeny.error?.code).toBe('role_creation_disabled_by_project_policy');

    // 9. approve_merge auto-archives all 3 ephemeral roles and releases clean managed worktree
    await sidera.modules.chat.service.archive(workerChatId, {
      expectedRevision: (await sidera.modules.chat.service.read(workerChatId)).revision
    });
    const reqMerge = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${d1.demandId}/gate`,
      headers: mgrHeadersA,
      payload: { action: 'request_merge', mergeSummary: 'Ready', mergeCommitSha: 'deadbeef' }
    });
    expect(reqMerge.statusCode).toBe(200);

    const approveMerge = await sidera.app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${d1.demandId}/gate`,
      headers: ownerHeaders,
      payload: { action: 'approve_merge' }
    });
    expect(approveMerge.statusCode).toBe(200);
    expect(approveMerge.json().data.demand.status).toBe('archived');
    for (const ephId of ephIds) {
      const r = await sidera.modules.catalog.service.getRole({ roleId: ephId });
      expect(r.archived).toBe(true);
    }
    expect(existsSync(workerWt)).toBe(false);

    // 10. promote-role: rejected for agent_session, allowed for local_owner (unarchives & adds to allowedRoleIds)
    const agentPromote = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/agent-pool/promote-role',
      headers: mgrHeadersA,
      payload: { roleId: ephIds[0]! }
    });
    expect(agentPromote.statusCode).toBe(403);
    expect(agentPromote.json().error.code).toBe('human_approval_required');

    const ownerPromote = await sidera.app.inject({
      method: 'POST',
      url: '/api/task-space/agent-pool/promote-role',
      headers: ownerHeaders,
      payload: { roleId: ephIds[0]!, project: repoA }
    });
    expect(ownerPromote.statusCode).toBe(200);
    const promotedRole = await sidera.modules.catalog.service.getRole({ roleId: ephIds[0]! });
    expect(promotedRole.archived).toBe(false);
    const boardAfterPromote = (
      await sidera.app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoA)}`,
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data;
    expect(boardAfterPromote.space.agentPool.allowedRoleIds).toContain(ephIds[0]!);
    const remainingEph = (
      await sidera.app.inject({
        method: 'GET',
        url: '/api/task-space/ephemeral-roles',
        headers: { host: '127.0.0.1:4519' }
      })
    ).json().data.items.map((x: any) => x.roleId);
    expect(remainingEph).not.toContain(ephIds[0]!);
    expect(remainingEph.sort()).toEqual([ephIds[1], ephIds[2]].sort());

    // 11. task update --demand null detaches
    const detach = await runCli(['task', 'update', subTaskId, '--demand', 'null'], dataDir);
    expect(detach.code, detach.rawStderr).toBe(0);
    expect(detach.data.demandId).toBeNull();
  });

  it('resolves auto-review reviewer from agentPool.defaultReviewerRoleId and active pool plan role on initialized spaces', async () => {
    const { dataDir, repoA, sidera, managerRole, coderRole, reviewerRole } = await setupServer();
    const mgrChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoA,
      title: 'Manager'
    });
    const mgrEnv = makeAgentEnv(sidera, mgrChat.chatId, managerRole.roleId, repoA, 0);

    // Initialize space with agentPool.defaultReviewerRoleId (roster.reviewerRoleId remains null)
    const conv = await runCli(
      ['task', 'conventions', '--project', repoA, '--default-reviewer', reviewerRole.roleId],
      dataDir
    );
    expect(conv.code, conv.rawStderr).toBe(0);
    expect(conv.data.roster.reviewerRoleId).toBeNull();

    const start1 = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Pool Default Reviewer',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/pool-rev-1',
        '--allow-paths',
        'f1.txt',
        '--auto-review',
        'code',
        '--spec',
        'Write f1.txt'
      ],
      dataDir,
      mgrEnv
    );
    expect(start1.code, start1.rawStderr).toBe(0);
    const wt1 = String(start1.data.worktreePath);
    writeFileSync(path.join(wt1, 'f1.txt'), 'ok\n');
    git(wt1, ['add', 'f1.txt']);
    git(wt1, ['commit', '-m', 'add f1']);
    const done1 = await runCli(
      ['dispatch', 'done', '--dispatch', String(start1.data.dispatchId), '--summary', 'done'],
      dataDir
    );
    expect(done1.code, done1.rawStderr).toBe(0);
    expect(done1.data.events.find((e: any) => e.kind === 'auto_review_launched')?.reviewDispatchIds).toHaveLength(1);

    // Clear defaultReviewerRoleId -> falls back to active pool's plan-capable Reviewer role
    await runCli(['task', 'conventions', '--project', repoA, '--default-reviewer', 'null'], dataDir);
    const start2 = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Pool Fallback Reviewer',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/pool-rev-2',
        '--allow-paths',
        'f2.txt',
        '--auto-review',
        'code',
        '--spec',
        'Write f2.txt'
      ],
      dataDir,
      mgrEnv
    );
    expect(start2.code, start2.rawStderr).toBe(0);
    const wt2 = String(start2.data.worktreePath);
    writeFileSync(path.join(wt2, 'f2.txt'), 'ok\n');
    git(wt2, ['add', 'f2.txt']);
    git(wt2, ['commit', '-m', 'add f2']);
    const done2 = await runCli(
      ['dispatch', 'done', '--dispatch', String(start2.data.dispatchId), '--summary', 'done'],
      dataDir
    );
    expect(done2.code, done2.rawStderr).toBe(0);
    expect(done2.data.events.find((e: any) => e.kind === 'auto_review_launched')?.reviewDispatchIds).toHaveLength(1);
  });
});
