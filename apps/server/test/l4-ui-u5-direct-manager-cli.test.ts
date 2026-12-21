import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentWorkspace, createFakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import { parseArgs, resolveRoute } from '../src/cli-bin.js';
import { CLEANROOM_ROLE_SEEDS, seedCleanroomProfiles } from '../src/modules/roles/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  waitForCondition
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const UI = { 'x-sidera-client': 'ui' } as const;

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function startServer(
  options: Parameters<typeof createSideraServer>[0]
): Promise<{ readonly server: SideraServerInstance; readonly url: string }> {
  const server = await createSideraServer(options);
  servers.push(server);
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  return { server, url: address.url };
}

function cliEnv(
  dataDir: string,
  baseUrl: string,
  extra: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SIDERA_DATA_DIR: dataDir,
    SIDERA_API_URL: baseUrl
  };
  delete env.SIDERA_CHAT_ID;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function spawnCli(
  shimPath: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(shimPath, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => resolve({ code: 1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function runCliJson(
  shimPath: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }
): Promise<Record<string, any>> {
  const result = await spawnCli(shimPath, args, options);
  expect(
    result.code,
    `sidera ${args.join(' ')} failed\nstdout=${result.stdout}\nstderr=${result.stderr}`
  ).toBe(0);
  return JSON.parse(result.stdout) as Record<string, any>;
}

describe('L4-UI-U5 direct Manager chat CLI workflow', () => {
  it('parses and resolves every rolePresets.ts V1/V2 CLI command dialect and flag alias', () => {
    const cases: Array<{
      readonly argv: readonly string[];
      readonly route: string;
      readonly check?: (parsed: ReturnType<typeof parseArgs>) => void;
    }> = [
      { argv: ['task', 'board', '--json'], route: 'task/board' },
      {
        argv: [
          'task',
          'conventions',
          '--branch-policy',
          'verify_then_merge',
          '--base-branch',
          'main',
          '--branch-prefix',
          'feat/',
          '--docs',
          'ARCHITECTURE.md,AGENTS.md',
          '--protected',
          'apps/web/**',
          '--verify-cmd',
          'npm test',
          '--review-policy',
          'code_review',
          '--autonomy-mode',
          'auto_until_merge_gate',
          '--json'
        ],
        route: 'task/conventions',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            branchPolicy: 'verify_then_merge',
            baseBranch: 'main',
            branchPrefix: 'feat/',
            docPaths: 'ARCHITECTURE.md,AGENTS.md',
            protectedPaths: 'apps/web/**',
            verificationCommands: 'npm test',
            reviewPolicy: 'code_review',
            autonomyMode: 'auto_until_merge_gate'
          });
        }
      },
      {
        argv: [
          'task',
          'blackboard',
          '--demand',
          'dmd_1',
          '--next-step',
          '等待确认',
          '--next-owner',
          'human',
          '--propose-role',
          '{"profileId":"docs","name":"文档"}',
          '--gate',
          'request_plan',
          '--json'
        ],
        route: 'task/blackboard',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            demandId: 'dmd_1',
            nextStepText: '等待确认',
            nextStepOwner: 'human',
            proposeRole: '{"profileId":"docs","name":"文档"}',
            gate: 'request_plan'
          });
        }
      },
      {
        argv: ['task', 'create', '--demand', 'new', '--title', 'T', '--demand-only', '--json'],
        route: 'task/create',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            demandId: 'new',
            title: 'T',
            demandOnly: 'true'
          });
        }
      },
      { argv: ['task', 'list', '--json'], route: 'task/list' },
      {
        argv: [
          'task',
          'update',
          'tsk_1',
          '--status',
          'needs_me',
          '--needs-me',
          'review',
          '--verification',
          'passed',
          '--verification-summary',
          'OK',
          '--commit',
          'abc123',
          '--json'
        ],
        route: 'task/update',
        check: (parsed) => {
          expect(parsed.positionals[0]).toBe('tsk_1');
          expect(parsed.flags).toMatchObject({
            status: 'needs_me',
            needsMeReason: 'review',
            verificationStatus: 'passed',
            verificationSummary: 'OK',
            commit: 'abc123'
          });
        }
      },
      {
        argv: [
          'dispatch',
          'start',
          '--role',
          '全栈开发',
          '--task',
          'tsk_1',
          '--spec',
          '实现功能',
          '--allow-paths',
          'apps/server/**',
          '--depends-on',
          'tsk_0',
          '--fresh',
          '--json'
        ],
        route: 'dispatch/create',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            profile: '全栈开发',
            task: 'tsk_1',
            prompt: '实现功能',
            allowPaths: 'apps/server/**',
            dependsOnTaskIds: 'tsk_0',
            fresh: 'true'
          });
        }
      },
      {
        argv: ['dispatch', 'done', '--summary', '完成', '--json'],
        route: 'dispatch/report',
        check: (parsed) => {
          expect(parsed.flags.summary).toBe('完成');
        }
      },
      {
        argv: ['dispatch', 'read', 'dsp_1', '--json'],
        route: 'dispatch/status',
        check: (parsed) => {
          expect(parsed.positionals[0]).toBe('dsp_1');
        }
      },
      { argv: ['worktree', 'archive-branch', '--branch', 'feat/x', '--json'], route: 'worktree/archive-branch' },
      {
        argv: [
          'worktree',
          'recall',
          '--branch',
          'feat/x',
          '--role',
          '代码审查',
          '--prompt',
          '返工',
          '--json'
        ],
        route: 'worktree/recall',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            branch: 'feat/x',
            profile: '代码审查',
            prompt: '返工'
          });
        }
      },
      { argv: ['demand', 'merge', '--demand', 'dmd_1', '--json'], route: 'demand/resolve-gate' },
      { argv: ['demand', 'resolve-gate', '--demand', 'dmd_1', '--json'], route: 'demand/resolve-gate' },
      { argv: ['studio', 'role', 'list', '--json'], route: 'studio/role-list' },
      {
        argv: [
          'studio',
          'role',
          'create',
          '--id',
          'temp-role',
          '--name',
          '临时角色',
          '--ephemeral-demand',
          'dmd_1',
          '--json'
        ],
        route: 'studio/role-create',
        check: (parsed) => {
          expect(parsed.flags).toMatchObject({
            id: 'temp-role',
            name: '临时角色',
            ephemeralDemandId: 'dmd_1'
          });
        }
      },
      { argv: ['studio', 'skill', 'list', '--json'], route: 'skills/list' },
      { argv: ['studio', 'mcp', 'list', '--json'], route: 'studio/mcp-list' },
      { argv: ['studio', 'runtimes', 'list', '--json'], route: 'studio/runtimes-list' },
      {
        argv: ['studio', 'runtimes', 'models', 'codex', '--json'],
        route: 'studio/runtimes-models',
        check: (parsed) => {
          expect(parsed.positionals[1]).toBe('codex');
        }
      }
    ];
    for (const entry of cases) {
      const parsed = parseArgs(entry.argv);
      expect(resolveRoute(parsed), entry.argv.join(' ')).toBe(entry.route);
      entry.check?.(parsed);
    }
  });

  it('lazily initializes a bound direct Manager chat TaskSpace, resolves Chinese role names, streams tracked turns, and merges via CLI', async () => {
    const { repoDir } = createTempGitRepo('sdr-u5-manager-repo-');
    const { repoDir: otherRepo } = createTempGitRepo('sdr-u5-other-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[u5-coder]', replyText: 'coder implemented feature' },
        { matchText: '[u5-review]', replyText: 'review PASS' },
        { matchText: '[u5-verify]', replyText: 'verify PASS' },
        { replyText: 'manager wakeup handled' }
      ]
    });
    const dataDir = makeTempDir('sdr-u5-manager-data-');
    const { server, url } = await startServer({
      dataDir,
      defaultWorkspaceCwd: repoDir,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-u5-manager-home-'),
      wakeupQuietWindowMs: 40
    });
    const app = server.app;

    const shimPath = path.join(dataDir, 'l4', 'bin-shims', 'sidera');
    expect(server.composition.runtimeHostEnv.SIDERA_CLI).toBe(shimPath);
    expect(fs.existsSync(shimPath)).toBe(true);
    expect(fs.statSync(shimPath).mode & 0o111).not.toBe(0);

    // Seed a different project's TaskSpace first to prove only-space fallback never leaks across projects.
    const otherSpaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Other Project Space',
        projectPath: otherRepo,
        autonomyMode: 'full_local_auto'
      }
    });
    expect(otherSpaceRes.statusCode).toBe(201);
    const otherSpaceId = otherSpaceRes.json().spaceId as string;

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: {
        roleId: 'manager',
        directory: repoDir,
        title: 'Direct Manager Chat'
      }
    });
    expect(chatRes.statusCode).toBe(200);
    const managerChatId = chatRes.json().data.chatId as string;

    const persistedBefore = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'l4', 'task-spaces.json'), 'utf8')
    ) as { spaces: Record<string, { projectPath: string }> };
    expect(Object.values(persistedBefore.spaces).some((space) => space.projectPath === repoDir)).toBe(
      false
    );

    const cliBase = cliEnv(dataDir, url);
    const board = await runCliJson(shimPath, ['task', 'board', '--json'], {
      cwd: repoDir,
      env: cliBase
    });
    expect(board.spaceId).toBeTruthy();
    expect(board.spaceId).not.toBe(otherSpaceId);
    expect(board.space.projectKey).toBe(fs.realpathSync(repoDir));
    expect(board.space.managerChatId).toBe(managerChatId);
    expect(board.space.managerRoleId).toBe('manager');

    const otherSnapshot = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${otherSpaceId}`
    });
    expect(otherSnapshot.statusCode).toBe(200);
    expect(otherSnapshot.json().space.agentPool.managerChatId).toBeNull();

    const managerDetail = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(managerDetail.json().chatMetadata).toMatchObject({
      spaceId: board.spaceId,
      roleKind: 'manager'
    });
    expect(managerDetail.json().chatMetadata.repoRoot).toBe(fs.realpathSync(repoDir));

    const managerInputsBefore = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}/inputs`,
      headers: UI
    });
    expect(managerInputsBefore.json().data).toEqual([]);

    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;
    const roleList = await app.inject({
      method: 'POST',
      url: '/api/cli/studio/role-list',
      headers: cliHeaders,
      payload: { asChatId: managerChatId }
    });
    expect(roleList.statusCode).toBe(200);
    expect(roleList.json().roles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ roleId: 'manager', name: '项目总管' }),
        expect.objectContaining({ roleId: 'coder', name: '全栈开发' }),
        expect.objectContaining({ roleId: 'reviewer', name: '代码审查' }),
        expect.objectContaining({ roleId: 'qa', name: '测试验证' })
      ])
    );
    const mcpList = await app.inject({
      method: 'POST',
      url: '/api/cli/studio/mcp-list',
      headers: cliHeaders,
      payload: { asChatId: managerChatId }
    });
    expect(mcpList.statusCode).toBe(200);
    expect(Array.isArray(mcpList.json().servers)).toBe(true);
    const runtimeList = await app.inject({
      method: 'POST',
      url: '/api/cli/studio/runtimes-list',
      headers: cliHeaders,
      payload: { asChatId: managerChatId }
    });
    expect(runtimeList.statusCode).toBe(200);
    expect(runtimeList.json().runtimes).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'codex' })])
    );
    const runtimeModels = await app.inject({
      method: 'POST',
      url: '/api/cli/studio/runtimes-models',
      headers: cliHeaders,
      payload: { asChatId: managerChatId, runtimeId: 'codex' }
    });
    expect(runtimeModels.statusCode).toBe(200);
    expect(runtimeModels.json()).toMatchObject({ runtimeId: 'codex', models: [] });

    const created = await runCliJson(
      shimPath,
      [
        'task',
        'create',
        '--demand',
        'new',
        '--title',
        'U5 Direct Flow',
        '--goal',
        'Deliver feature end to end',
        '--subtopic',
        'Feature Lane',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(created.spaceId).toBe(board.spaceId);
    expect(created.demandId).toBeTruthy();
    expect(created.taskId).toBeTruthy();
    expect(created.task).toMatchObject({
      taskId: created.taskId,
      title: 'U5 Direct Flow',
      demandId: created.demandId,
      subtopic: 'Feature Lane',
      status: 'backlog'
    });
    const demandId = created.demandId as string;
    const taskId = created.taskId as string;

    const managerInputsAfterCreate = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}/inputs`,
      headers: UI
    });
    expect(managerInputsAfterCreate.json().data).toEqual([]);

    const boardAfterCreate = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(boardAfterCreate.statusCode).toBe(200);
    expect(
      (boardAfterCreate.json().data.tasks as Array<Record<string, any>>).some(
        (task) => task.taskId === taskId
      )
    ).toBe(true);

    const coderDispatch = await runCliJson(
      shimPath,
      [
        'dispatch',
        'start',
        '--task',
        taskId,
        '--role',
        '全栈开发',
        '--spec',
        '[u5-coder] implement feature',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(coderDispatch.profileId).toBe('coder');
    expect(coderDispatch.roleKind).toBe('worker');
    expect(coderDispatch.readOnly).toBe(false);
    expect(coderDispatch.dispatchId).toBe(coderDispatch.chatId);
    expect(coderDispatch.subtopicId).toBeTruthy();
    expect(coderDispatch.branch).toMatch(/^feat\//);
    const workerChatId = coderDispatch.chatId as string;
    const subtopicId = coderDispatch.subtopicId as string;
    const branch = coderDispatch.branch as string;
    const worktreePath = coderDispatch.worktreePath as string;

    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${workerChatId}/inputs`,
        headers: UI
      });
      const rows = res.json().data as Array<Record<string, any>>;
      return rows.length >= 1 && rows[0]?.status === 'succeeded';
    }, 8000, 25);
    const workerRecords = await app.inject({
      method: 'GET',
      url: `/api/chats/${workerChatId}/records?after=0&limit=200`,
      headers: UI
    });
    const workerKinds = (workerRecords.json().data.records as Array<Record<string, any>>).map(
      (record) => record.kind
    );
    expect(workerKinds).toEqual(
      expect.arrayContaining([
        'input.submitted',
        'input.accepted',
        'reply.delta',
        'terminal',
        'input.finished'
      ])
    );

    const boardAfterCoder = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    const linkedTask = (boardAfterCoder.json().data.tasks as Array<Record<string, any>>).find(
      (task) => task.taskId === taskId
    );
    expect(linkedTask).toMatchObject({
      taskId,
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      ownerRoleId: 'coder',
      activeChatId: workerChatId,
      branch,
      worktreePath,
      demandId
    });

    const workerEnv = cliEnv(dataDir, url, { SIDERA_CHAT_ID: workerChatId });
    const doneResult = await runCliJson(
      shimPath,
      [
        'dispatch',
        'done',
        '--summary',
        'coder implemented feature and passed gates',
        '--commit',
        'abc1234',
        '--json'
      ],
      { cwd: worktreePath, env: workerEnv }
    );
    expect(doneResult).toMatchObject({
      ok: true,
      status: 'completed',
      summary: 'coder implemented feature and passed gates',
      commit: 'abc1234'
    });
    const boardAfterDone = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(
      (boardAfterDone.json().data.tasks as Array<Record<string, any>>).find(
        (task) => task.taskId === taskId
      )
    ).toMatchObject({
      progressSummary: 'coder implemented feature and passed gates',
      commitSha: 'abc1234'
    });

    const reviewDispatch = await runCliJson(
      shimPath,
      [
        'dispatch',
        'start',
        '--task',
        taskId,
        '--role',
        '代码审查',
        '--fresh',
        '--spec',
        '[u5-review] review changes',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(reviewDispatch.profileId).toBe('reviewer');
    expect(reviewDispatch.roleKind).toBe('reviewer');
    expect(reviewDispatch.readOnly).toBe(true);
    expect(reviewDispatch.chatId).not.toBe(workerChatId);
    expect(reviewDispatch.subtopicId).toBe(subtopicId);
    expect(reviewDispatch.branch).toBe(branch);
    const reviewerChatId = reviewDispatch.chatId as string;
    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${reviewerChatId}/inputs`,
        headers: UI
      });
      const rows = res.json().data as Array<Record<string, any>>;
      return rows.length >= 1 && rows[0]?.status === 'succeeded';
    }, 8000, 25);

    const verifyDispatch = await runCliJson(
      shimPath,
      [
        'dispatch',
        'start',
        '--task',
        taskId,
        '--role',
        '测试验证',
        '--fresh',
        '--spec',
        '[u5-verify] verify feature',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(verifyDispatch.profileId).toBe('qa');
    expect(verifyDispatch.roleKind).toBe('verifier');
    expect(verifyDispatch.chatId).not.toBe(workerChatId);
    expect(verifyDispatch.chatId).not.toBe(reviewerChatId);
    expect(verifyDispatch.subtopicId).toBe(subtopicId);
    expect(verifyDispatch.branch).toBe(branch);
    const verifierChatId = verifyDispatch.chatId as string;
    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${verifierChatId}/inputs`,
        headers: UI
      });
      const rows = res.json().data as Array<Record<string, any>>;
      return rows.length >= 1 && rows[0]?.status === 'succeeded';
    }, 8000, 25);

    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${board.spaceId}` });
      const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
        (entry) => entry.demandId === demandId
      );
      return demand?.status === 'awaiting_merge';
    }, 8000, 25);
    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
        headers: UI
      });
      const task = (res.json().data.tasks as Array<Record<string, any>>).find(
        (entry) => entry.taskId === taskId
      );
      return task?.verificationStatus === 'passed';
    }, 8000, 25);
    const verifiedBoard = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(
      (verifiedBoard.json().data.tasks as Array<Record<string, any>>).find(
        (entry) => entry.taskId === taskId
      )
    ).toMatchObject({
      ownerRoleId: 'qa',
      activeChatId: verifierChatId,
      verificationStatus: 'passed',
      verificationSummary: 'verify PASS'
    });

    const merged = await runCliJson(
      shimPath,
      ['demand', 'merge', '--demand', demandId, '--json'],
      { cwd: repoDir, env: cliBase }
    );
    expect(merged).toMatchObject({
      demandId,
      approved: true,
      decision: 'merge',
      status: 'done'
    });
    expect(merged.mergedSubtopicIds).toContain(subtopicId);
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(false);
    expect(
      execFileSync('git', ['rev-parse', '--verify', branch], {
        cwd: repoDir,
        encoding: 'utf8'
      }).trim().length
    ).toBeGreaterThan(0);

    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/inputs`,
        headers: UI
      });
      const rows = res.json().data as Array<Record<string, any>>;
      return rows.some((row) => String(row.text ?? '').includes('<sidera_dispatch_wakeup>'));
    }, 8000, 25);

    const finalBoard = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(finalBoard.statusCode).toBe(200);
    expect(finalBoard.json().data.space.spaceId).toBe(board.spaceId);
    expect(finalBoard.json().data.demands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          demandId,
          status: 'archived',
          effectiveStatus: 'archived'
        })
      ])
    );
  }, 30_000);

  it('auto-transitions an awaiting_plan demand to in_progress when Manager dispatches a peer via CLI', async () => {
    const { repoDir } = createTempGitRepo('sdr-u5-plan-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: '[u5-plan]', replyText: 'plan work done' }]
    });
    const { server } = await startServer({
      dataDir: makeTempDir('sdr-u5-plan-data-'),
      defaultWorkspaceCwd: repoDir,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-u5-plan-home-'),
      wakeupQuietWindowMs: 60_000
    });
    const app = server.app;
    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'manager', directory: repoDir, title: 'Plan Manager Chat' }
    });
    expect(chatRes.statusCode).toBe(200);
    const managerChatId = chatRes.json().data.chatId as string;
    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;

    const demandRes = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/create',
      headers: cliHeaders,
      payload: {
        asChatId: managerChatId,
        cwd: repoDir,
        title: 'Awaiting Plan Demand',
        goal: 'Plan first then implement'
      }
    });
    expect(demandRes.statusCode, demandRes.body).toBe(200);
    expect(demandRes.json().demand.status).toBe('awaiting_plan');
    const spaceId = demandRes.json().spaceId as string;
    const demandId = demandRes.json().demandId as string;

    const dispatchRes = await app.inject({
      method: 'POST',
      url: '/api/cli/dispatch/create',
      headers: cliHeaders,
      payload: {
        asChatId: managerChatId,
        cwd: repoDir,
        demandId,
        profile: '全栈开发',
        prompt: '[u5-plan] implement after chat approval'
      }
    });
    expect(dispatchRes.statusCode, dispatchRes.body).toBe(200);
    expect(dispatchRes.json()).toMatchObject({
      dispatched: true,
      profileId: 'coder',
      demandId
    });
    const subtopicId = dispatchRes.json().subtopicId as string;

    const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
    expect(snapshot.statusCode).toBe(200);
    const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
      (entry) => entry.demandId === demandId
    );
    expect(demand?.status).toBe('in_progress');
    expect(demand?.archivedAt).toBeNull();
    expect(demand?.completedAt).toBeNull();

    const board = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(
      (board.json().data.demands as Array<Record<string, any>>).find(
        (entry) => entry.demandId === demandId
      )
    ).toMatchObject({ status: 'active', effectiveStatus: 'active' });

    await waitForCondition(async () => {
      const latest = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (latest.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    }, 8000, 25);
  });

  it('lazily initializes TaskSpace and binds managerChatId from the very first agent-context CLI call', async () => {
    const { repoDir } = createTempGitRepo('sdr-u5-context-repo-');
    const dataDir = makeTempDir('sdr-u5-context-data-');
    const { server, url } = await startServer({
      dataDir,
      defaultWorkspaceCwd: repoDir,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-u5-context-home-')
    });
    const chatRes = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'manager', directory: repoDir, title: 'Context Manager Chat' }
    });
    expect(chatRes.statusCode).toBe(200);
    const managerChatId = chatRes.json().data.chatId as string;
    const shimPath = server.composition.runtimeHostEnv.SIDERA_CLI!;
    const context = await runCliJson(shimPath, ['agent-context', '--json'], {
      cwd: repoDir,
      env: cliEnv(dataDir, url)
    });
    expect(context).toMatchObject({
      studioAuthority: true,
      isTopLevelManager: true,
      projectPath: fs.realpathSync(repoDir),
      managerChatId
    });
    expect(context.spaceId).toBeTruthy();
    expect(context.agentPool.managerChatId).toBe(managerChatId);
    const detail = await server.app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(detail.json().chatMetadata).toMatchObject({
      spaceId: context.spaceId,
      roleKind: 'manager'
    });
  }, 20_000);

  it('upgrades built-in seed prompts with $SIDERA_CLI workflow commands and migrates legacy placeholders', () => {
    const byId = new Map(CLEANROOM_ROLE_SEEDS.map((seed) => [seed.id, seed]));
    for (const roleId of ['manager', 'coder', 'reviewer', 'qa']) {
      const prompt = byId.get(roleId)?.appendSystemPrompt ?? '';
      expect(prompt, roleId).toContain('$SIDERA_CLI');
      expect(prompt, roleId).toContain('dispatch done');
    }
    const managerPrompt = byId.get('manager')?.appendSystemPrompt ?? '';
    expect(managerPrompt).toContain('task board');
    expect(managerPrompt).toContain('demand create');
    expect(managerPrompt).toContain('worktree ensure');
    expect(managerPrompt).toContain('dispatch start');
    expect(managerPrompt).toContain('<sidera_dispatch_wakeup>');
    expect(managerPrompt).toMatch(/plan/i);
    expect(managerPrompt).toMatch(/merge/i);

    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-u5-seed-workspace-'),
      runtime: createFakeRuntime()
    });
    const legacyManagerPrompt =
      'You are the project manager with studio authority. Decompose objectives into executable tasks, coordinate specialist seats, keep changes isolated in worktrees, and guard integration gates. Ask for human approval at plan and merge gates unless autonomy explicitly skips them.';
    workspace.profiles.upsertProfile({
      id: 'manager',
      name: '项目总管',
      description: 'legacy',
      avatar: 'pixel:manager',
      appendSystemPrompt: legacyManagerPrompt,
      skillSlugs: [],
      mcpServerNames: [],
      permissions: { mode: 'full-access' }
    });
    seedCleanroomProfiles(workspace.profiles);
    const upgraded = workspace.profiles.getProfile('manager');
    expect(upgraded?.appendSystemPrompt).toContain('$SIDERA_CLI');
    expect(upgraded?.appendSystemPrompt).toContain('task board');
    expect(upgraded?.appendSystemPrompt).not.toBe(legacyManagerPrompt);
  });
});
