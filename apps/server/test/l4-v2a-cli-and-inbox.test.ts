import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime, type FakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];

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

async function startServer(options: {
  readonly fakeRuntime?: FakeRuntime;
  readonly wakeupQuietWindowMs?: number;
  readonly presenceTtlMs?: number;
  readonly cliToken?: string;
  readonly dataDir?: string;
  readonly defaultWorkspaceCwd?: string;
} = {}) {
  const dataDir = options.dataDir ?? makeTempDir('sdr-v2b-data-');
  const defaultWorkspaceCwd = options.defaultWorkspaceCwd ?? makeTempDir('sdr-v2b-cwd-');
  const fakeRuntime = options.fakeRuntime ?? createFakeRuntime();
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: fakeRuntime,
    actorHost: createFakeActorHost(),
    ...(options.wakeupQuietWindowMs !== undefined
      ? { wakeupQuietWindowMs: options.wakeupQuietWindowMs }
      : {}),
    ...(options.presenceTtlMs !== undefined ? { presenceTtlMs: options.presenceTtlMs } : {}),
    ...(options.cliToken !== undefined ? { cliToken: options.cliToken } : {})
  });
  servers.push(server);
  return { server, dataDir, defaultWorkspaceCwd, fakeRuntime, app: server.app };
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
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

function extractWakeupPayload(promptText: string): Record<string, any> | null {
  const match = /<sidera_dispatch_wakeup>\s*([\s\S]*?)\s*<\/sidera_dispatch_wakeup>/.exec(
    promptText
  );
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as Record<string, any>;
  } catch {
    return null;
  }
}

describe('L4-V2-A wakeup coalescing, presence hold, and inbox', () => {
  it('coalesces receipts within the quiet window and holds/flushes them through presence and inbox', async () => {
    const { repoDir } = createTempGitRepo('sdr-v2-wakeup-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[w1]', replyText: 'worker one done', barrierId: 'w1-barrier' },
        { matchText: '[w2]', replyText: 'worker two done', barrierId: 'w2-barrier' },
        { matchText: '[w3]', replyText: 'worker three done' },
        { matchText: '[w4]', replyText: 'worker four done' },
        { matchText: '[w5]', replyText: 'worker five done' },
        {
          matchText: '[human-hold]',
          replyText: 'manager human reply',
          barrierId: 'human-hold-barrier'
        }
      ]
    });
    const { app, fakeRuntime: runtime, server } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40
    });
    await server.listen({ host: '127.0.0.1', port: 0 });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Wakeup Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    const spaceId = spaceRes.json().spaceId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    const managerChatId = managerRes.json().chatId as string;
    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: '并行子任务需求' }
    });
    const demandId = demandRes.json().demandId as string;
    expect(demandRes.json().demand.status).toBe('in_progress');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false;
    });

    const subtopic1 = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Worker One' }
    });
    const subtopic2 = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Worker Two' }
    });
    const subtopic3 = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Worker Three' }
    });
    const subtopic4 = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Worker Four' }
    });
    const subtopicId1 = subtopic1.json().subtopicId as string;
    const subtopicId2 = subtopic2.json().subtopicId as string;
    const subtopicId3 = subtopic3.json().subtopicId as string;
    const subtopicId4 = subtopic4.json().subtopicId as string;

    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId1}/dispatch`,
      payload: { profileId: 'coder', prompt: '[w1] first' }
    });
    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId2}/dispatch`,
      payload: { profileId: 'coder', prompt: '[w2] second' }
    });
    await runtime.waitForBarrier('w1-barrier', 5000);
    await runtime.waitForBarrier('w2-barrier', 5000);
    runtime.releaseBarrier('w1-barrier');
    runtime.releaseBarrier('w2-barrier');

    let wakeupPayload: Record<string, any> | null = null;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      const last = ledger[ledger.length - 1];
      if (!last || detail.json().running) return false;
      const parsed = extractWakeupPayload(String(last.userText ?? ''));
      if (!parsed) return false;
      wakeupPayload = parsed;
      return true;
    }, 8000);
    expect(wakeupPayload).not.toBeNull();
    expect(wakeupPayload!.count).toBe(2);
    const receiptIds = (wakeupPayload!.receipts as Array<Record<string, any>>).map(
      (receipt) => receipt.subtopicId
    );
    expect(receiptIds).toEqual(expect.arrayContaining([subtopicId1, subtopicId2]));
    expect(String(wakeupPayload!.readableSummary)).toContain('worker one done');
    expect(String(wakeupPayload!.readableSummary)).toContain('worker two done');

    // Presence typing holds the next receipt in inbox until human stops typing.
    const ledgerBeforeHold = (await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` }))
      .json().ledger.length as number;
    const presenceOn = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: true, reason: 'typing' }
    });
    expect(presenceOn.statusCode).toBe(200);
    expect(presenceOn.json().presence.active).toBe(true);

    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId3}/dispatch`,
      payload: { profileId: 'coder', prompt: '[w3] third' }
    });
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId3
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });

    let inboxBody: Record<string, any> = {};
    await waitForCondition(async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
      });
      inboxBody = response.json() as Record<string, any>;
      return inboxBody.count >= 1;
    });
    expect(inboxBody).toMatchObject({
      chatId: managerChatId,
      count: 1,
      held: true,
      presenceActive: true,
      managerRunning: false
    });
    expect(inboxBody.items[0]).toMatchObject({
      subtopicId: subtopicId3,
      status: 'completed',
      branch: `feat/worker-three`
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const duringHold = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
    expect(duringHold.json().ledger.length).toBe(ledgerBeforeHold);

    const presenceOff = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: false }
    });
    expect(presenceOff.statusCode).toBe(200);
    expect(presenceOff.json().delivered).toBe(true);
    let thirdPayload: Record<string, any> | null = null;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      if (detail.json().running || ledger.length <= ledgerBeforeHold) return false;
      const last = ledger[ledger.length - 1];
      const parsed = extractWakeupPayload(String(last?.userText ?? ''));
      if (!parsed) return false;
      thirdPayload = parsed;
      return true;
    }, 8000);
    expect(thirdPayload!.count).toBe(1);
    expect(thirdPayload!.receipts[0]).toMatchObject({
      subtopicId: subtopicId3,
      status: 'completed',
      branch: 'feat/worker-three'
    });

    // Manual flush bypasses active typing presence.
    await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: true, reason: 'typing' }
    });
    const ledgerBeforeFlush = (await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` }))
      .json().ledger.length as number;
    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId4}/dispatch`,
      payload: { profileId: 'coder', prompt: '[w4] fourth' }
    });
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId4
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });
    await waitForCondition(async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
      });
      return response.json().count >= 1;
    });
    const flushRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/inbox/flush',
      payload: { chatId: managerChatId }
    });
    expect(flushRes.statusCode).toBe(200);
    expect(flushRes.json()).toMatchObject({ delivered: true, flushed: true, held: false, count: 1 });
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      return (
        ledger.length > ledgerBeforeFlush &&
        extractWakeupPayload(String(ledger[ledger.length - 1]?.userText ?? ''))?.receipts?.[0]
          ?.subtopicId === subtopicId4
      );
    }, 8000);
    await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: false }
    });

    // While the manager is busy with a human turn, receipts stay in inbox and
    // are flushed automatically once the turn completes.
    const humanTurn = await app.inject({
      method: 'POST',
      url: `/api/chats/${managerChatId}/messages`,
      payload: { text: '[human-hold] human is talking to manager' }
    });
    expect(humanTurn.statusCode).toBe(202);
    await runtime.waitForBarrier('human-hold-barrier', 5000);
    const ledgerBeforeRunningHold = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;

    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId4}/dispatch`,
      payload: { profileId: 'coder', prompt: '[w5] fifth while manager busy' }
    });
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId4
      );
      return (
        subtopic?.sessions?.coder?.dispatchSeq === 2 &&
        subtopic?.sessions?.coder?.status === 'completed'
      );
    });
    let heldInbox: Record<string, any> = {};
    await waitForCondition(async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
      });
      heldInbox = response.json() as Record<string, any>;
      return heldInbox.count >= 1;
    });
    expect(heldInbox).toMatchObject({
      held: true,
      managerRunning: true
    });
    const ledgerStillHeld = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;
    expect(ledgerStillHeld).toBe(ledgerBeforeRunningHold);

    runtime.releaseBarrier('human-hold-barrier');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      if (detail.json().running || ledger.length <= ledgerBeforeRunningHold) return false;
      const last = ledger[ledger.length - 1];
      const parsed = extractWakeupPayload(String(last?.userText ?? ''));
      return parsed?.receipts?.[0]?.subtopicId === subtopicId4;
    }, 8000);
    const finalInbox = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
    });
    expect(finalInbox.json().count).toBe(0);
  }, 30000);
});

describe('L4-V2-A sidera CLI, authority guards, ephemeral roles, full_local_auto and worker ask', () => {
  it('installs daemon/shim, executes CLI commands, enforces authority, auto-merges, and handles worker ask', async () => {
    const { repoDir, initialBranch } = createTempGitRepo('sdr-v2-cli-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[auto-coder]', replyText: 'auto coder done' },
        { matchText: '[auto-qa]', replyText: 'auto qa verified' },
        { matchText: '[worker-two]', replyText: 'second worker done' },
        { matchText: '[ask-worker]', replyText: 'ask worker completed' },
        { matchText: '选择 A', replyText: 'continued after answer' },
        { matchText: 'share source turn', replyText: 'share source reply' }
      ]
    });
    const cliToken = 'fixed-cli-token-123';
    const { server, app, dataDir } = await startServer({
      fakeRuntime,
      cliToken,
      wakeupQuietWindowMs: 60
    });
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });
    const daemonPath = path.join(dataDir, 'l4', 'daemon.json');
    expect(fs.statSync(daemonPath).mode & 0o777).toBe(0o600);
    const daemon = JSON.parse(fs.readFileSync(daemonPath, 'utf8')) as Record<string, any>;
    expect(daemon).toMatchObject({
      baseUrl: listenInfo.url,
      cliToken,
      dataDir
    });
    expect(server.composition.runtimeHostEnv.SIDERA_API_URL).toBe(listenInfo.url);
    expect(server.composition.runtimeHostEnv.SIDERA_DATA_DIR).toBe(dataDir);
    const shimPath = path.join(dataDir, 'l4', 'bin-shims', 'sidera');
    expect(fs.statSync(shimPath).mode & 0o777).toBe(0o755);

    const ctxAuthNoToken = await app.inject({
      method: 'POST',
      url: '/api/cli/agent-context',
      payload: {}
    });
    expect(ctxAuthNoToken.statusCode).toBe(401);
    expect(ctxAuthNoToken.json().error).toBe('cli_token_required');
    const ctxAuthWrong = await app.inject({
      method: 'POST',
      url: '/api/cli/agent-context',
      headers: { 'x-sidera-cli-token': 'wrong' },
      payload: {}
    });
    expect(ctxAuthWrong.statusCode).toBe(401);
    expect(ctxAuthWrong.json().error).toBe('cli_token_invalid');

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'CLI Space',
        projectPath: repoDir,
        autonomyMode: 'full_local_auto'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    expect(spaceRes.json().autonomyMode).toBe('full_local_auto');
    const spaceId = spaceRes.json().spaceId as string;
    const openManager = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    const managerChatId = openManager.json().chatId as string;

    const cliBase = cliEnv(dataDir, listenInfo.url);
    const cliManager = cliEnv(dataDir, listenInfo.url, { SIDERA_CHAT_ID: managerChatId });

    const contextRun = await spawnCli(shimPath, ['agent-context', '--json'], {
      cwd: repoDir,
      env: cliBase
    });
    expect(contextRun.code, `stdout=${contextRun.stdout} stderr=${contextRun.stderr}`).toBe(0);
    const contextJson = JSON.parse(contextRun.stdout) as Record<string, any>;
    expect(contextJson).toMatchObject({
      studioAuthority: true,
      isTopLevelManager: true,
      spaceId,
      projectPath: repoDir,
      managerChatId
    });
    expect(contextJson.conventions.baseBranch).toBe(initialBranch);
    expect(contextJson.agentPool.managerChatId).toBe(managerChatId);

    const demandCreate = await spawnCli(
      shimPath,
      [
        'demand',
        'create',
        '--space',
        spaceId,
        '--title',
        'CLI Feature',
        '--goal',
        'Ship CLI orchestration',
        '--destination',
        'manager',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(demandCreate.code).toBe(0);
    const demandJson = JSON.parse(demandCreate.stdout) as Record<string, any>;
    const demandId = demandJson.demandId as string;
    expect(demandJson.demand.status).toBe('in_progress');

    const demandList = await spawnCli(
      shimPath,
      ['demand', 'list', '--space', spaceId, '--json'],
      { cwd: repoDir, env: cliManager }
    );
    expect(demandList.code).toBe(0);
    expect(JSON.parse(demandList.stdout).demands).toEqual(
      expect.arrayContaining([expect.objectContaining({ demandId, title: 'CLI Feature' })])
    );

    const ensure1 = await spawnCli(
      shimPath,
      [
        'worktree',
        'ensure',
        '--space',
        spaceId,
        '--demand',
        demandId,
        '--title',
        'Auto Flow',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(ensure1.code).toBe(0);
    const ensureJson = JSON.parse(ensure1.stdout) as Record<string, any>;
    expect(ensureJson.branch).toBe('feat/auto-flow');
    const subtopicId = ensureJson.subtopicId as string;
    expect(fs.existsSync(path.join(ensureJson.worktreePath, '.git'))).toBe(true);
    const ensure2 = await spawnCli(
      shimPath,
      [
        'worktree',
        'ensure',
        '--space',
        spaceId,
        '--demand',
        demandId,
        '--title',
        'Auto Flow',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(ensure2.code).toBe(0);
    expect(JSON.parse(ensure2.stdout)).toMatchObject({
      subtopicId,
      created: false
    });

    const dispatchCoderCli = await spawnCli(
      shimPath,
      [
        'dispatch',
        'create',
        '--space',
        spaceId,
        '--subtopic',
        subtopicId,
        '--profile',
        'coder',
        '--prompt',
        '[auto-coder] implement auto flow',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(dispatchCoderCli.code).toBe(0);
    const coderDispatch = JSON.parse(dispatchCoderCli.stdout) as Record<string, any>;
    const coderChatId = coderDispatch.chatId as string;
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });
    fs.appendFileSync(
      path.join(coderDispatch.worktreePath, 'README.md'),
      'Auto merged line\n',
      'utf8'
    );
    execFileSync('git', ['add', 'README.md'], { cwd: coderDispatch.worktreePath });
    execFileSync('git', ['commit', '-q', '-m', 'feat: auto flow'], {
      cwd: coderDispatch.worktreePath
    });

    const dispatchStatusCli = await spawnCli(
      shimPath,
      ['dispatch', 'status', '--space', spaceId, '--subtopic', subtopicId, '--json'],
      { cwd: repoDir, env: cliManager }
    );
    expect(dispatchStatusCli.code).toBe(0);
    const statusJson = JSON.parse(dispatchStatusCli.stdout) as Record<string, any>;
    expect(statusJson.peers).toEqual(
      expect.arrayContaining([expect.objectContaining({ profileId: 'coder', status: 'completed' })])
    );

    const reportCli = await spawnCli(
      shimPath,
      [
        'dispatch',
        'report',
        '--as-chat',
        coderChatId,
        '--space',
        spaceId,
        '--subtopic',
        subtopicId,
        '--status',
        'completed',
        '--summary',
        'manual report finished',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(reportCli.code).toBe(0);
    expect(JSON.parse(reportCli.stdout)).toMatchObject({
      ok: true,
      reported: true,
      status: 'completed',
      summary: 'manual report finished'
    });

    const dispatchQaCli = await spawnCli(
      shimPath,
      [
        'dispatch',
        'create',
        '--space',
        spaceId,
        '--subtopic',
        subtopicId,
        '--profile',
        'qa',
        '--prompt',
        '[auto-qa] verify auto flow',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(dispatchQaCli.code).toBe(0);
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
        (entry) => entry.demandId === demandId
      );
      return demand?.status === 'done';
    }, 8000);
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toContain('Auto merged line');
    expect(fs.existsSync(path.join(coderDispatch.worktreePath, '.git'))).toBe(false);
    const preservedBranch = execFileSync('git', ['rev-parse', '--verify', 'feat/auto-flow'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim();
    expect(preservedBranch.length).toBeGreaterThan(0);

    // Worker authority guards: subtopic peers may not dispatch or create roles.
    const workerDispatchAttempt = await spawnCli(
      shimPath,
      [
        'dispatch',
        'create',
        '--space',
        spaceId,
        '--subtopic',
        subtopicId,
        '--profile',
        'coder',
        '--json'
      ],
      {
        cwd: repoDir,
        env: cliEnv(dataDir, listenInfo.url, { SIDERA_CHAT_ID: coderChatId })
      }
    );
    expect(workerDispatchAttempt.code).not.toBe(0);
    expect(workerDispatchAttempt.stderr).toContain('recursive_dispatch_forbidden');
    const workerRoleAttempt = await spawnCli(
      shimPath,
      ['studio', 'role-create', '--id', 'forbidden-role', '--name', 'Forbidden', '--json'],
      { cwd: repoDir, env: cliEnv(dataDir, listenInfo.url, { SIDERA_CHAT_ID: coderChatId }) }
    );
    expect(workerRoleAttempt.code).not.toBe(0);
    expect(workerRoleAttempt.stderr).toContain('recursive_dispatch_forbidden');

    // Ephemeral role creation and auto-archival when the demand completes.
    const memoDemand = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'memo', title: '临时角色需求' }
    });
    const ephemeralDemandId = memoDemand.json().demandId as string;
    const ephemeralRoleCli = await spawnCli(
      shimPath,
      [
        'studio',
        'role-create',
        '--id',
        'docs-temp',
        '--name',
        '文档临时角色',
        '--description',
        '临时整理迁移文档',
        '--ephemeral-demand',
        ephemeralDemandId,
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(ephemeralRoleCli.code).toBe(0);
    const ephemeralJson = JSON.parse(ephemeralRoleCli.stdout) as Record<string, any>;
    expect(ephemeralJson).toMatchObject({
      profileId: 'docs-temp',
      ephemeral: true,
      demandId: ephemeralDemandId
    });
    expect(ephemeralJson.roleMetadata.ephemeral).toMatchObject({
      demandId: ephemeralDemandId,
      archived: false
    });
    expect(
      (
        JSON.parse(fs.readFileSync(path.join(dataDir, 'agent', 'profiles.json'), 'utf8')) as {
          profiles: Record<string, { metadata?: { ephemeral?: { demandId?: string } } }>;
        }
      ).profiles['docs-temp']?.metadata?.ephemeral?.demandId
    ).toBe(ephemeralDemandId);
    const snapshotWithEphemeral = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}`
    });
    expect(
      (
        snapshotWithEphemeral.json().demands as Array<Record<string, any>>
      ).find((entry) => entry.demandId === ephemeralDemandId)?.ephemeralProfileIds
    ).toContain('docs-temp');

    const openMergeGate = await spawnCli(
      shimPath,
      [
        'demand',
        'open-gate',
        '--space',
        spaceId,
        '--demand',
        ephemeralDemandId,
        '--kind',
        'awaiting_merge',
        '--json'
      ],
      { cwd: repoDir, env: cliManager }
    );
    expect(openMergeGate.code).toBe(0);
    const archiveDemand = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${ephemeralDemandId}/resolve-gate`,
      payload: { decision: 'archive' }
    });
    expect(archiveDemand.statusCode).toBe(200);
    expect(archiveDemand.json().demand.status).toBe('archived');
    const archivedRoleMeta = server.composition.roleMetadataStore.get('docs-temp');
    expect(archivedRoleMeta.ephemeral?.archived).toBe(true);

    // Worker ask -> inbox / pending decision -> human reply continues original chat.
    const askDemand = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'Worker Ask 需求' }
    });
    const askDemandId = askDemand.json().demandId as string;
    const askSubtopic = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId: askDemandId, title: 'Ask Subtopic' }
    });
    const askSubtopicId = askSubtopic.json().subtopicId as string;
    const askDispatch = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${askSubtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[ask-worker] begin work' }
    });
    const askWorkerChatId = askDispatch.json().chatId as string;
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === askSubtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });
    const askCli = await spawnCli(
      shimPath,
      [
        'dispatch',
        'ask',
        '--as-chat',
        askWorkerChatId,
        '--space',
        spaceId,
        '--subtopic',
        askSubtopicId,
        '--question',
        '需要选择方案吗？',
        '--options',
        'A,B',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(askCli.code).toBe(0);
    const askJson = JSON.parse(askCli.stdout) as Record<string, any>;
    expect(askJson).toMatchObject({
      ok: true,
      status: 'ask',
      question: '需要选择方案吗？',
      options: ['A', 'B']
    });
    const snapshotWithAsk = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}`
    });
    const askDemandSnapshot = (
      snapshotWithAsk.json().demands as Array<Record<string, any>>
    ).find((entry) => entry.demandId === askDemandId);
    expect(askDemandSnapshot?.pendingDecision).toMatchObject({
      kind: 'worker_ask',
      question: '需要选择方案吗？',
      options: ['A', 'B']
    });

    const replyRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${askDemandId}/resolve-gate`,
      payload: { decision: 'reply', reply: '选择 A', askId: askJson.askId }
    });
    expect(replyRes.statusCode).toBe(200);
    expect(replyRes.json()).toMatchObject({ replied: true, status: 'in_progress' });
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${askWorkerChatId}` });
      return detail.json().state.turnCount >= 2;
    }, 8000);
    const workerDetail = await app.inject({ method: 'GET', url: `/api/chats/${askWorkerChatId}` });
    expect(workerDetail.json().state.turnCount).toBe(2);

    // Skills CLI endpoints.
    server.composition.workspace.skills.upsertSkill({
      slug: 'demo-skill',
      files: {
        'SKILL.md': '---\nname: Demo Skill\ndescription: Demo skill description\n---\n# Demo\n'
      }
    });
    const skillsList = await spawnCli(shimPath, ['skills', 'list', '--json'], {
      cwd: repoDir,
      env: cliBase
    });
    expect(skillsList.code).toBe(0);
    expect(JSON.parse(skillsList.stdout).skills).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: 'demo-skill' })])
    );
    const skillGet = await spawnCli(shimPath, ['skills', 'get', 'demo-skill', '--json'], {
      cwd: repoDir,
      env: cliBase
    });
    expect(skillGet.code).toBe(0);
    expect(JSON.parse(skillGet.stdout).content).toContain('# Demo');

    // Share CLI command.
    const shareCwd = makeTempDir('sdr-v2-cli-share-');
    const sourceChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: shareCwd, title: 'CLI 分享源' }
    });
    const sourceChatId = sourceChat.json().chat.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/chats/${sourceChatId}/messages`,
      payload: { text: 'share source turn please' }
    });
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${sourceChatId}` });
      return detail.json().running === false && detail.json().state.turnCount === 1;
    });
    const targetChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: shareCwd, title: 'CLI 分享目标' }
    });
    const targetChatId = targetChat.json().chat.id as string;
    const shareCli = await spawnCli(
      shimPath,
      [
        'share',
        'create',
        '--chat',
        sourceChatId,
        '--mode',
        'selected_turns',
        '--target-kind',
        'chat',
        '--target-chat',
        targetChatId,
        '--delivery-mode',
        'stage_draft',
        '--json'
      ],
      { cwd: repoDir, env: cliBase }
    );
    expect(shareCli.code).toBe(0);
    const shareJson = JSON.parse(shareCli.stdout) as Record<string, any>;
    expect(shareJson.shareId).toMatch(/^shr_/);
    expect(shareJson.envelope).toContain('<sidera_conversation_share');
  }, 40000);
});
