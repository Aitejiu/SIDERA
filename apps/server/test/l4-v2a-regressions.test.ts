import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime, type FakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import { createRuntimesModule } from '../src/modules/runtimes/index.js';
import type {
  LocalAppLauncherPort,
  LocalAppsProviderPort,
  SystemPathPickerPort
} from '../src/shared/system-ports.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  openSseClient,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const sseClients: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const client of sseClients.splice(0).reverse()) {
    try {
      client.close();
    } catch {
      // Best-effort cleanup.
    }
  }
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
  readonly dataDir?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly fakeRuntime?: FakeRuntime;
  readonly wakeupQuietWindowMs?: number;
  readonly presenceTtlMs?: number;
  readonly systemPathPicker?: SystemPathPickerPort;
  readonly localAppLauncher?: LocalAppLauncherPort;
  readonly localAppsProvider?: LocalAppsProviderPort;
  readonly cliToken?: string;
} = {}) {
  const dataDir = options.dataDir ?? makeTempDir('sdr-v2-data-');
  const defaultWorkspaceCwd = options.defaultWorkspaceCwd ?? makeTempDir('sdr-v2-cwd-');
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
    ...(options.systemPathPicker !== undefined
      ? { systemPathPicker: options.systemPathPicker }
      : {}),
    ...(options.localAppLauncher !== undefined
      ? { localAppLauncher: options.localAppLauncher }
      : {}),
    ...(options.localAppsProvider !== undefined
      ? { localAppsProvider: options.localAppsProvider }
      : {}),
    ...(options.cliToken !== undefined ? { cliToken: options.cliToken } : {})
  });
  servers.push(server);
  return { server, dataDir, defaultWorkspaceCwd, fakeRuntime, app: server.app };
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
    child.on('error', (err) => {
      resolve({ code: 1, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

describe('L4-V2-A chats, workspace-drawer, shares upgrades', () => {
  it('supports unbound chats, running PATCH, shell, fork, two-stage delete and peer lineage visibility', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first turn', replyText: 'assistant answer one' },
        { matchText: 'hold turn', replyText: 'held reply', barrierId: 'hold-1' }
      ]
    });
    const { server, app, dataDir } = await startServer({ fakeRuntime });
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });
    const workspaceCwd = makeTempDir('sdr-v2-chat-cwd-');

    const unboundRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { cwd: null, title: '日常无目录', runtimeId: 'claude' }
    });
    expect(unboundRes.statusCode).toBe(200);
    const unboundChat = unboundRes.json().chat;
    expect(unboundChat).toMatchObject({ title: '日常无目录', cwd: null, unbound: true });
    expect(String(unboundRes.json().state.cwd)).toContain(path.join('l4', 'unbound'));

    const unboundShell = await app.inject({
      method: 'POST',
      url: `/api/chats/${unboundChat.id}/shell`,
      payload: { command: 'echo hi' }
    });
    expect(unboundShell.statusCode).toBe(409);
    expect(unboundShell.json().error).toBe('chat_directory_missing');

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: workspaceCwd, title: '主对话' }
    });
    expect(chatRes.statusCode).toBe(200);
    const chatId = chatRes.json().chat.id as string;

    const sse = await openSseClient(`${listenInfo.url}/api/chats/${chatId}/events`);
    sseClients.push(sse);

    const started = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'first turn please' }
    });
    expect(started.statusCode).toBe(202);
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      return detail.json().running === false && detail.json().state.turnCount === 1;
    });

    const runningStart = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'hold turn please' }
    });
    expect(runningStart.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('hold-1', 5000);

    const patchWhileRunning = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      payload: {
        title: '运行中改名',
        pinned: true,
        markRead: true,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(patchWhileRunning.statusCode).toBe(200);
    expect(patchWhileRunning.json().chat).toMatchObject({
      title: '运行中改名',
      pinned: true,
      pinnedAt: expect.any(String),
      autonomyMode: 'auto_until_merge_gate',
      lastReadAt: expect.any(String)
    });
    await sse.waitFor((event) => event.kind === 'chat_updated');
    fakeRuntime.releaseBarrier('hold-1');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      return detail.json().running === false && detail.json().state.turnCount === 2;
    });

    const forkRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/fork`,
      payload: { upToTurn: 1, prompt: '继续优化' }
    });
    expect(forkRes.statusCode).toBe(200);
    expect(forkRes.json()).toMatchObject({
      parentChatId: chatId,
      sessionId: expect.any(String)
    });
    expect(forkRes.json().forkContext).toContain('assistant answer one');
    expect(forkRes.json().forkContext).toContain('继续优化');
    const forkId = forkRes.json().sessionId as string;
    const forkDetail = await app.inject({ method: 'GET', url: `/api/chats/${forkId}` });
    expect(forkDetail.json().chat).toMatchObject({ parentChatId: chatId });

    const lineageChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        runtimeId: 'claude',
        cwd: workspaceCwd,
        title: '同侪会话',
        parentChatId: chatId,
        demandId: 'dmd_test',
        branch: 'feat/demo',
        worktreePath: workspaceCwd,
        isWorktree: true,
        roleKind: 'worker'
      }
    });
    expect(lineageChat.statusCode).toBe(200);
    const lineageId = lineageChat.json().chat.id as string;
    const list = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(list.json().chats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: unboundChat.id, unbound: true, cwd: null }),
        expect.objectContaining({
          id: lineageId,
          parentChatId: chatId,
          demandId: 'dmd_test',
          branch: 'feat/demo',
          roleKind: 'worker'
        })
      ])
    );

    const shellRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/shell`,
      payload: { command: "printf '你好世界'; printf 'oops' >&2" }
    });
    expect(shellRes.statusCode).toBe(200);
    expect(shellRes.json()).toMatchObject({
      ok: true,
      exitCode: 0,
      stdout: '你好世界',
      stderr: 'oops',
      truncated: false,
      timedOut: false,
      record: expect.objectContaining({ id: expect.any(String) })
    });
    await sse.waitFor((event) => event.kind === 'shell_command_completed');

    const shellWithCliHeader = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/shell`,
      headers: { 'x-sidera-cli-token': compositionToken(server) },
      payload: { command: 'echo nope' }
    });
    expect(shellWithCliHeader.statusCode).toBe(403);

    const bigShell = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/shell`,
      payload: {
        command: `node -e "process.stdout.write('中'.repeat(40000))"`
      }
    });
    expect(bigShell.statusCode).toBe(200);
    expect(bigShell.json().truncated).toBe(true);
    expect(Buffer.byteLength(bigShell.json().stdout, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(bigShell.json().stdout).not.toContain('\uFFFD');

    const deleteUnarchived = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chatId}`
    });
    expect(deleteUnarchived.statusCode).toBe(409);
    expect(deleteUnarchived.json().error).toBe('chat_not_archived');

    const archive = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      payload: { archived: true }
    });
    expect(archive.statusCode).toBe(200);
    const deleted = await app.inject({ method: 'DELETE', url: `/api/chats/${chatId}` });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ deleted: true, sessionId: chatId });
    const forkAfterDelete = await app.inject({ method: 'GET', url: `/api/chats/${forkId}` });
    expect(forkAfterDelete.json().chat.parentChatId).toBeNull();
    const forkStatePath = path.join(dataDir, 'agent', 'sessions', forkId, 'state.json');
    expect(fs.statSync(forkStatePath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(dataDir, 'l4', 'chat-index.json'))).toBe(false);
  });

  it('serves directory browsing, injected picker, local app launching, and file-index', async () => {
    const baseDir = makeTempDir('sdr-v2-dirs-');
    const parent = path.join(baseDir, 'root');
    const repoDir = path.join(parent, 'project');
    fs.mkdirSync(path.join(parent, '.hidden-dir'), { recursive: true });
    fs.mkdirSync(path.join(parent, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(parent, 'plain-dir'), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# repo\n', 'utf8');
    const initialBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim();
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'x', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'dist', 'bundle.js'), 'x', 'utf8');

    const pickedDir = path.join(baseDir, 'picked-folder');
    fs.mkdirSync(pickedDir, { recursive: true });
    let pickerMode: 'pick' | 'cancel' = 'pick';
    const systemPathPicker: SystemPathPickerPort = {
      async pickPath() {
        return pickerMode === 'pick'
          ? { cancelled: false, path: pickedDir }
          : { cancelled: true, path: null };
      }
    };
    const launches: Array<Record<string, unknown>> = [];
    const localAppLauncher: LocalAppLauncherPort = {
      async launch(request) {
        launches.push(request as unknown as Record<string, unknown>);
      }
    };
    const localAppsProvider: LocalAppsProviderPort = {
      list() {
        return [
          {
            id: 'cursor',
            name: 'Cursor',
            kind: 'editor',
            installed: true,
            appPath: '/Applications/Cursor.app',
            command: 'cursor'
          },
          {
            id: 'finder',
            name: 'Finder',
            kind: 'system',
            installed: true,
            appPath: '/System/Library/CoreServices/Finder.app'
          },
          {
            id: 'ghostty',
            name: 'Ghostty',
            kind: 'terminal',
            installed: false,
            command: 'ghostty'
          }
        ];
      }
    };
    const { app } = await startServer({
      defaultWorkspaceCwd: repoDir,
      systemPathPicker,
      localAppLauncher,
      localAppsProvider
    });

    const dirsRes = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(parent)}`
    });
    expect(dirsRes.statusCode).toBe(200);
    expect(dirsRes.json()).toMatchObject({
      homeDirectory: expect.any(String),
      currentPath: parent,
      parentPath: expect.any(String)
    });
    const directories = dirsRes.json().directories as Array<Record<string, unknown>>;
    expect(directories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'project',
          path: repoDir,
          isGitRepo: true,
          gitBranch: initialBranch
        }),
        expect.objectContaining({ name: 'plain-dir', isGitRepo: false, gitBranch: null })
      ])
    );
    expect(directories.some((entry) => entry.name === '.hidden-dir')).toBe(false);
    expect(directories.some((entry) => entry.name === 'node_modules')).toBe(false);

    const fileIndex = await app.inject({
      method: 'GET',
      url: `/api/workspace/file-index?root=${encodeURIComponent(repoDir)}`
    });
    expect(fileIndex.statusCode).toBe(200);
    expect(fileIndex.json().files).toEqual(
      expect.arrayContaining(['README.md', 'src/app.ts'])
    );
    expect(fileIndex.json().files.some((entry: string) => entry.includes('node_modules'))).toBe(false);
    expect(fileIndex.json().files.some((entry: string) => entry.startsWith('dist/'))).toBe(false);

    const pick = await app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      payload: { mode: 'directory', title: '选择目录' }
    });
    expect(pick.statusCode).toBe(200);
    expect(pick.json()).toMatchObject({
      cancelled: false,
      path: pickedDir,
      registeredRoot: pickedDir
    });
    const pickedTree = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(pickedDir)}`
    });
    expect(pickedTree.statusCode).toBe(200);

    pickerMode = 'cancel';
    const cancelPick = await app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      payload: { mode: 'directory' }
    });
    expect(cancelPick.statusCode).toBe(200);
    expect(cancelPick.json()).toMatchObject({ cancelled: true, path: null });

    const localApps = await app.inject({ method: 'GET', url: '/api/local-apps' });
    expect(localApps.statusCode).toBe(200);
    expect(localApps.json().apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'cursor', kind: 'editor', installed: true }),
        expect.objectContaining({ id: 'finder', kind: 'system', installed: true }),
        expect.objectContaining({ id: 'ghostty', kind: 'terminal', installed: false })
      ])
    );

    const openLocal = await app.inject({
      method: 'POST',
      url: '/api/workspace/open-local',
      payload: { appId: 'cursor', directory: repoDir, file: 'README.md', line: 2 }
    });
    expect(openLocal.statusCode).toBe(200);
    expect(openLocal.json()).toMatchObject({
      opened: true,
      appId: 'cursor',
      directory: repoDir,
      file: 'README.md',
      line: 2
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      directory: repoDir,
      file: 'README.md',
      line: 2
    });

    const escapeFile = await app.inject({
      method: 'POST',
      url: '/api/workspace/open-local',
      payload: { appId: 'cursor', directory: repoDir, file: '../escape.ts' }
    });
    expect(escapeFile.statusCode).toBe(403);
    const notInstalled = await app.inject({
      method: 'POST',
      url: '/api/workspace/open-local',
      payload: { appId: 'ghostty', directory: repoDir }
    });
    expect(notInstalled.statusCode).toBe(409);
    const outsideDir = makeTempDir('sdr-v2-outside-app-');
    const outsideLaunch = await app.inject({
      method: 'POST',
      url: '/api/workspace/open-local',
      payload: { appId: 'cursor', directory: outsideDir }
    });
    expect(outsideLaunch.statusCode).toBe(403);
  });

  it('creates, previews, redacts, searches, delivers, and revokes conversation shares', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: 'share secret',
          replyText: 'Here is sk-1234567890abcdef and Authorization: Bearer topsecret123'
        }
      ]
    });
    const { app } = await startServer({ fakeRuntime });
    const cwd = makeTempDir('sdr-v2-share-cwd-');
    const sourceChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, title: '分享源对话' }
    });
    const sourceId = sourceChat.json().chat.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/chats/${sourceId}/messages`,
      payload: { text: 'share secret content please' }
    });
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${sourceId}` });
      return detail.json().running === false && detail.json().state.turnCount === 1;
    });

    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/shares/preview',
      payload: { chatId: sourceId, generateSummary: true }
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().turns).toHaveLength(1);
    expect(previewRes.json().turns[0].assistantText).not.toContain('sk-1234567890abcdef');
    expect(previewRes.json().turns[0].assistantText).toContain('[REDACTED]');
    expect(previewRes.json().summaryDraft).toContain('摘要');

    const targetChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, title: '接收分享' }
    });
    const targetId = targetChat.json().chat.id as string;

    const stageShare = await app.inject({
      method: 'POST',
      url: '/api/shares',
      payload: {
        chatId: sourceId,
        mode: 'selected_turns',
        turnNumbers: [1],
        targetKind: 'chat',
        targetChatId: targetId,
        deliveryMode: 'stage_draft',
        title: '阶段草稿'
      }
    });
    expect(stageShare.statusCode).toBe(200);
    const stageBody = stageShare.json();
    expect(stageBody.shareId).toMatch(/^shr_/);
    expect(stageBody.envelope).toContain(
      `<sidera_conversation_share id="${stageBody.shareId}"`
    );
    expect(stageBody.staged).toBe(true);
    expect(stageBody.delivered).toBe(false);

    const targetAfterStage = await app.inject({ method: 'GET', url: `/api/chats/${targetId}` });
    expect(targetAfterStage.json().chat.stagedShares).toEqual(
      expect.arrayContaining([expect.objectContaining({ shareId: stageBody.shareId })])
    );

    const detail = await app.inject({ method: 'GET', url: `/api/shares/${stageBody.shareId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().share.revoked).toBe(false);
    const search = await app.inject({
      method: 'GET',
      url: `/api/shares/${stageBody.shareId}/search?q=${encodeURIComponent('share secret')}`
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().hits.length).toBeGreaterThanOrEqual(1);

    const revoke = await app.inject({
      method: 'POST',
      url: `/api/shares/${stageBody.shareId}/revoke`
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().revoked).toBe(true);
    const detailRevoked = await app.inject({
      method: 'GET',
      url: `/api/shares/${stageBody.shareId}`
    });
    expect(detailRevoked.statusCode).toBe(410);
    expect(detailRevoked.json().error).toBe('share_revoked');
    const searchRevoked = await app.inject({
      method: 'GET',
      url: `/api/shares/${stageBody.shareId}/search?q=share`
    });
    expect(searchRevoked.statusCode).toBe(410);

    const sendShare = await app.inject({
      method: 'POST',
      url: '/api/shares',
      payload: {
        chatId: sourceId,
        mode: 'summary_and_index',
        selectedTurns: [1],
        targetKind: 'chat',
        targetChatId: targetId,
        deliveryMode: 'send_now',
        title: '立即发送'
      }
    });
    expect(sendShare.statusCode).toBe(200);
    expect(sendShare.json().delivered).toBe(true);
    expect(sendShare.json().envelope).toContain('精简总结');
    await waitForCondition(async () => {
      const detailRes = await app.inject({ method: 'GET', url: `/api/chats/${targetId}` });
      return (
        detailRes.json().ledger.length >= 1 &&
        String(detailRes.json().ledger[0]?.userText ?? '').includes(
          `<sidera_conversation_share id="${sendShare.json().shareId}"`
        )
      );
    });
    const targetAfterSend = await app.inject({ method: 'GET', url: `/api/chats/${targetId}` });
    expect(targetAfterSend.json().chat.deliveredShares).toEqual(
      expect.arrayContaining([expect.objectContaining({ shareId: sendShare.json().shareId })])
    );

    const { repoDir } = createTempGitRepo('sdr-v2-share-repo-');
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: { title: '分享需求空间', projectPath: repoDir }
    });
    const spaceId = spaceRes.json().spaceId as string;
    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'memo', title: '备忘需求' }
    });
    const demandId = demandRes.json().demandId as string;
    const briefShare = await app.inject({
      method: 'POST',
      url: '/api/shares',
      payload: {
        chatId: sourceId,
        mode: 'selected_turns',
        turnNumbers: [1],
        targetKind: 'demand_brief',
        spaceId,
        demandId,
        deliveryMode: 'stage_draft',
        title: '需求简报分享'
      }
    });
    expect(briefShare.statusCode).toBe(200);
    expect(briefShare.json().delivered).toBe(true);
    const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
    const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
      (entry) => entry.demandId === demandId
    );
    expect(demand?.briefMarkdown).toContain(`id="${briefShare.json().shareId}"`);
  });
});

function compositionToken(server: SideraServerInstance): string {
  return server.composition.cliToken;
}

describe('L4-V2-A Parallel Demand Space V2 core lifecycle', () => {
  it('runs conventions, manager sync, demand gates, worktree reuse, read-only review, diff, merge and recall', async () => {
    const { repoDir, initialBranch } = createTempGitRepo('sdr-v2-core-repo-');
    writeFile(path.join(repoDir, 'ARCHITECTURE.md'), '# Architecture\n');
    writeFile(path.join(repoDir, 'AGENTS.md'), '# Agents\n');
    execFileSync('git', ['add', 'ARCHITECTURE.md', 'AGENTS.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'docs'], { cwd: repoDir });

    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[coder-r1]', replyText: 'coder r1 done', barrierId: 'coder-r1-barrier' },
        { matchText: '[coder-r2]', replyText: 'coder r2 done' },
        { matchText: '[reviewer-r1]', replyText: 'reviewer read-only done' },
        { matchText: '[qa-verify]', replyText: 'qa verified' },
        { matchText: '[recall-fix]', replyText: 'recall fixed' }
      ]
    });
    const { server, app } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40
    });
    await server.listen({ host: '127.0.0.1', port: 0 });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: { title: 'V2 主流程', projectPath: repoDir }
    });
    expect(spaceRes.statusCode).toBe(201);
    const snapshot0 = spaceRes.json();
    const spaceId = snapshot0.spaceId as string;
    expect(snapshot0.autonomyMode).toBe('plan_then_merge_gate');
    expect(snapshot0.conventions).toMatchObject({
      baseBranch: initialBranch,
      branchPrefix: 'feat/',
      branchPolicy: 'verify_then_merge'
    });
    expect(snapshot0.conventions.documents).toEqual(
      expect.arrayContaining(['ARCHITECTURE.md', 'README.md', 'AGENTS.md'])
    );
    expect(snapshot0.agentPool).toMatchObject({
      managerProfileId: 'manager',
      mode: 'all'
    });

    const patchConv = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/conventions`,
      payload: {
        branchPolicy: 'verify_then_merge',
        baseBranch: initialBranch,
        branchPrefix: 'feat/',
        protectedPaths: ['package-lock.json'],
        verificationCommands: ['npm test'],
        reviewPolicy: 'strict_readonly'
      }
    });
    expect(patchConv.statusCode).toBe(200);
    expect(patchConv.json().conventions).toMatchObject({
      protectedPaths: ['package-lock.json'],
      verificationCommands: ['npm test'],
      reviewPolicy: 'strict_readonly'
    });

    const openManager = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(openManager.statusCode).toBe(200);
    const managerChatId = openManager.json().chatId as string;
    expect(openManager.json().chatId).toBe(openManager.json().managerChatId);

    const chatAfterManager = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(chatAfterManager.statusCode).toBe(200);
    expect(chatAfterManager.json().chat).toMatchObject({
      spaceId,
      roleKind: 'manager',
      autonomyMode: 'plan_then_merge_gate'
    });

    const patchAutonomy = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/autonomy`,
      payload: { autonomyMode: 'full_local_auto' }
    });
    expect(patchAutonomy.statusCode).toBe(200);
    expect(patchAutonomy.json().autonomyMode).toBe('full_local_auto');
    const chatAfterAutonomy = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(chatAfterAutonomy.json().chat.autonomyMode).toBe('full_local_auto');

    const chatAutonomy = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${managerChatId}`,
      payload: { autonomyMode: 'plan_then_merge_gate' }
    });
    expect(chatAutonomy.statusCode).toBe(200);
    const snapshotAutonomy = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}`
    });
    expect(snapshotAutonomy.json().autonomyMode).toBe('plan_then_merge_gate');

    const memoRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'memo', title: '零 Token 备忘', goal: '稍后整理' }
    });
    expect(memoRes.statusCode).toBe(200);
    expect(memoRes.json().demand.status).toBe('memo');
    expect(memoRes.json().demand.nextStepSummary).toContain('下一步：');

    const promoteRes = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/demands/${memoRes.json().demandId}`,
      payload: { promoteToManager: true }
    });
    expect(promoteRes.statusCode).toBe(200);
    expect(promoteRes.json().demand.status).toBe('awaiting_plan');
    expect(promoteRes.json().promoted).toBe(true);
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return JSON.stringify(detail.json().ledger).includes('零 Token 备忘');
    });

    const managerDemandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: {
        destination: 'manager',
        title: '支付流程改造',
        goal: '实现支付流程',
        briefMarkdown: '## 目标\n完成支付流程'
      }
    });
    expect(managerDemandRes.statusCode).toBe(200);
    const demandId = managerDemandRes.json().demandId as string;
    expect(managerDemandRes.json().demand.status).toBe('awaiting_plan');

    const subtaskRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: {
        destination: 'subtask',
        parentDemandId: demandId,
        title: '补充子任务',
        goal: '补充支付校验'
      }
    });
    expect(subtaskRes.statusCode).toBe(200);
    expect(subtaskRes.json().demand.parentDemandId).toBe(demandId);

    const proposeRes = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/propose-role',
      headers: { 'x-sidera-cli-token': server.composition.cliToken },
      payload: {
        asChatId: managerChatId,
        spaceId,
        demandId,
        profileId: 'docs-writer',
        name: '文档撰写',
        description: '维护架构文档与迁移说明'
      }
    });
    expect(proposeRes.statusCode).toBe(200);
    const proposalId = proposeRes.json().proposalId as string;

    const planGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: {
        decision: 'approve',
        approvedProposalIds: [proposalId]
      }
    });
    expect(planGate.statusCode).toBe(200);
    expect(planGate.json().demand.status).toBe('in_progress');
    expect(planGate.json().approvedProposals).toEqual([
      expect.objectContaining({ proposalId, status: 'approved' })
    ]);
    const rolesAfterProposal = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(rolesAfterProposal.json().roles).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'docs-writer' })])
    );

    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Payment Flow', description: '实现支付' }
    });
    expect(subtopicRes.statusCode).toBe(200);
    const subtopicId = subtopicRes.json().subtopicId as string;
    const branch = subtopicRes.json().branch as string;
    const worktreePath = subtopicRes.json().worktreePath as string;
    expect(branch).toBe('feat/payment-flow');
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);

    const dispatchCoder = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[coder-r1] implement payment flow' }
    });
    expect(dispatchCoder.statusCode).toBe(202);
    const coderChatId = dispatchCoder.json().chatId as string;
    expect(dispatchCoder.json()).toMatchObject({
      dispatched: true,
      reusedSession: false,
      readOnly: false,
      branch,
      worktreePath
    });
    await fakeRuntime.waitForBarrier('coder-r1-barrier', 5000);

    const lockedDispatch = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'qa', prompt: 'should wait' }
    });
    expect(lockedDispatch.statusCode).toBe(409);
    expect(lockedDispatch.json().error).toBe('subtopic_write_locked');

    fakeRuntime.releaseBarrier('coder-r1-barrier');
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      const coder = subtopic?.sessions?.coder;
      return coder?.status === 'completed' && coder?.chatId === coderChatId;
    });

    fs.appendFileSync(path.join(worktreePath, 'README.md'), 'Payment flow committed change\n', 'utf8');
    const uncommittedDiff = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/diff`
    });
    expect(uncommittedDiff.statusCode).toBe(200);
    expect(uncommittedDiff.json().patch).toContain('+Payment flow committed change');
    expect(uncommittedDiff.json().cwd).toBe(worktreePath);
    execFileSync('git', ['add', 'README.md'], { cwd: worktreePath });
    execFileSync('git', ['commit', '-q', '-m', 'feat: payment flow'], { cwd: worktreePath });
    const committedDiff = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/diff`
    });
    expect(committedDiff.statusCode).toBe(200);
    expect(committedDiff.json().patch).toContain('+Payment flow committed change');
    expect(committedDiff.json().headCommit).toBeTruthy();

    const dispatchReviewer = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'reviewer', prompt: '[reviewer-r1] read only review' }
    });
    expect(dispatchReviewer.statusCode).toBe(202);
    expect(dispatchReviewer.json()).toMatchObject({
      readOnly: true,
      roleKind: 'reviewer',
      worktreePath
    });
    const reviewerChatId = dispatchReviewer.json().chatId as string;
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.reviewer?.status === 'completed';
    });
    const openedSessions = fakeRuntime.getOpenedSessions();
    expect(
      openedSessions.some(
        (record) =>
          record.options.cwd === worktreePath &&
          record.options.permissions?.mode === 'read-only'
      )
    ).toBe(true);

    const dispatchCoderR2 = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[coder-r2] fix review comments' }
    });
    expect(dispatchCoderR2.statusCode).toBe(202);
    expect(dispatchCoderR2.json().chatId).toBe(coderChatId);
    expect(dispatchCoderR2.json().reusedSession).toBe(true);
    expect(dispatchCoderR2.json().worktreePath).toBe(worktreePath);
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      const coder = subtopic?.sessions?.coder;
      return coder?.status === 'completed' && coder?.dispatchSeq === 2;
    });
    const coderDetail = await app.inject({ method: 'GET', url: `/api/chats/${coderChatId}` });
    expect(coderDetail.json().chat).toMatchObject({
      parentChatId: managerChatId,
      demandId,
      subtopicId,
      branch,
      worktreePath,
      isWorktree: true,
      roleKind: 'worker'
    });
    expect(coderDetail.json().state.turnCount).toBe(2);
    expect(coderDetail.json().ledger).toHaveLength(2);
    const reviewerDetail = await app.inject({ method: 'GET', url: `/api/chats/${reviewerChatId}` });
    expect(reviewerDetail.json().chat.roleKind).toBe('reviewer');

    const dispatchQa = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'qa', prompt: '[qa-verify] run verification' }
    });
    expect(dispatchQa.statusCode).toBe(202);
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
        (entry) => entry.demandId === demandId
      );
      return demand?.status === 'awaiting_merge';
    });

    writeFile(path.join(worktreePath, 'uncommitted-note.txt'), 'Uncommitted merge checkpoint\n');
    const mergeGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(mergeGate.statusCode).toBe(200);
    expect(mergeGate.json().demand.status).toBe('done');
    expect(mergeGate.json().mergedSubtopicIds).toContain(subtopicId);
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toContain(
      'Payment flow committed change'
    );
    expect(fs.readFileSync(path.join(repoDir, 'uncommitted-note.txt'), 'utf8')).toContain(
      'Uncommitted merge checkpoint'
    );
    const branchHead = execFileSync('git', ['rev-parse', '--verify', branch], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim();
    expect(branchHead.length).toBeGreaterThan(0);

    const recallRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/recall`,
      payload: { profileId: 'coder', prompt: '[recall-fix] address late feedback' }
    });
    expect(recallRes.statusCode).toBe(200);
    expect(recallRes.json()).toMatchObject({
      recalled: true,
      chatId: coderChatId,
      profileId: 'coder',
      branch,
      worktreePath
    });
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const demand = (snapshot.json().demands as Array<Record<string, any>>).find(
        (entry) => entry.demandId === demandId
      );
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return demand?.status === 'in_progress' && subtopic?.status === 'active';
    });
  }, 30000);
});

describe('L4-V2-A R2 regressions (L4V2A-CR-01..04)', () => {
  async function pairRemoteDevice(
    app: SideraServerInstance['app'],
    remoteAddress = '192.168.9.44'
  ): Promise<{ readonly headers: Record<string, string>; readonly remoteAddress: string }> {
    const enable = await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      payload: { remoteEnabled: true, machineLabel: 'R2 Remote Host' }
    });
    expect(enable.statusCode).toBe(200);
    const pairing = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'R2 Phone' }
    });
    expect(pairing.statusCode).toBe(201);
    const claim = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress,
      payload: { code: pairing.json().code, deviceLabel: 'R2 Phone' }
    });
    expect(claim.statusCode).toBe(200);
    const rawSetCookie = claim.headers['set-cookie'];
    const header = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
    expect(header).toBeTruthy();
    const cookie = header!.split(';')[0]!;
    return { headers: { cookie }, remoteAddress };
  }

  it('CR-01: normalizes wildcard listen hosts for local CLI daemon/env and keeps sidera shim during runtime sweep', async () => {
    const { server, dataDir } = await startServer();
    const exposed = await server.listen({ host: '0.0.0.0', port: 0 });
    expect(exposed.port).toBeGreaterThan(0);
    const daemonPath = path.join(dataDir, 'l4', 'daemon.json');
    const daemon = JSON.parse(fs.readFileSync(daemonPath, 'utf8')) as Record<string, any>;
    const expectedLocal = `http://127.0.0.1:${exposed.port}`;
    expect(daemon.baseUrl).toBe(expectedLocal);
    expect(server.composition.runtimeHostEnv.SIDERA_API_URL).toBe(expectedLocal);
    expect(fs.statSync(daemonPath).mode & 0o777).toBe(0o600);

    let v6: Awaited<ReturnType<typeof startServer>> | null = null;
    let v6Info: { readonly port: number } | null = null;
    let v6Supported = true;
    try {
      v6 = await startServer();
      v6Info = await v6.server.listen({ host: '::', port: 0 });
    } catch {
      v6Supported = false;
    }
    if (v6Supported && v6 && v6Info) {
      const v6Daemon = JSON.parse(
        fs.readFileSync(path.join(v6.dataDir, 'l4', 'daemon.json'), 'utf8')
      ) as Record<string, any>;
      const expectedV6 = `http://[::1]:${v6Info.port}`;
      expect(v6Daemon.baseUrl).toBe(expectedV6);
      expect(v6.server.composition.runtimeHostEnv.SIDERA_API_URL).toBe(expectedV6);
    }

    const sweepDataDir = makeTempDir('sdr-v2-sweep-');
    const shimsDir = path.join(sweepDataDir, 'l4', 'bin-shims');
    const sideraShim = path.join(shimsDir, 'sidera');
    const staleShim = path.join(shimsDir, 'stale-old-cli');
    writeFile(sideraShim, '#!/bin/sh\nexit 0\n', 0o755);
    writeFile(staleShim, '#!/bin/sh\nexit 0\n', 0o755);
    createRuntimesModule({
      runtimeEngine: createStubRuntimeEngine(),
      dataDir: sweepDataDir,
      runtimeHostEnv: {},
      oarVersionChecker: {
        check: async () => ({
          packageName: '@botiverse/oar',
          installedVersion: null,
          latestVersion: null,
          updateAvailable: false
        })
      }
    });
    expect(fs.existsSync(sideraShim)).toBe(true);
    expect(fs.existsSync(staleShim)).toBe(false);
  });

  it('CR-02: restricts paired remote workspace directory enumeration to allowed roots', async () => {
    const allowedRoot = makeTempDir('sdr-v2-remote-allowed-');
    const childDir = path.join(allowedRoot, 'project-child');
    fs.mkdirSync(childDir, { recursive: true });
    const outsideDir = makeTempDir('sdr-v2-remote-outside-');
    fs.mkdirSync(path.join(outsideDir, 'secret-dir'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(allowedRoot, 'escape-link'));

    const { app } = await startServer({ defaultWorkspaceCwd: allowedRoot });
    const remote = await pairRemoteDevice(app);

    const noPath = await app.inject({
      method: 'GET',
      url: '/api/workspace-directories',
      ...remote
    });
    expect(noPath.statusCode).toBe(200);
    const noPathBody = noPath.json() as Record<string, any>;
    expect(noPathBody).toMatchObject({
      homeDirectory: null,
      currentPath: null,
      parentPath: null
    });
    expect(noPathBody.directories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: allowedRoot })
      ])
    );
    expect(
      (noPathBody.directories as Array<Record<string, any>>).every(
        (entry) => typeof entry.path === 'string'
      )
    ).toBe(true);

    const rootListing = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(allowedRoot)}`,
      ...remote
    });
    expect(rootListing.statusCode).toBe(200);
    expect(rootListing.json()).toMatchObject({
      homeDirectory: null,
      currentPath: allowedRoot,
      parentPath: null
    });
    expect(rootListing.json().directories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'project-child', path: childDir })
      ])
    );

    const childListing = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(childDir)}`,
      ...remote
    });
    expect(childListing.statusCode).toBe(200);
    expect(childListing.json()).toMatchObject({
      homeDirectory: null,
      currentPath: childDir,
      parentPath: allowedRoot
    });

    const outsideListing = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(outsideDir)}`,
      ...remote
    });
    expect(outsideListing.statusCode).toBe(403);
    expect(outsideListing.json().error).toBe('root_not_allowed');

    const etcListing = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent('/etc')}`,
      ...remote
    });
    expect(etcListing.statusCode).toBe(403);
    expect(etcListing.json().error).toBe('root_not_allowed');

    const symlinkListing = await app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(path.join(allowedRoot, 'escape-link'))}`,
      ...remote
    });
    expect(symlinkListing.statusCode).toBe(403);
    expect(symlinkListing.json().error).toBe('root_not_allowed');

    const localListing = await app.inject({
      method: 'GET',
      url: '/api/workspace-directories'
    });
    expect(localListing.statusCode).toBe(200);
    expect(typeof localListing.json().homeDirectory).toBe('string');
  });

  it('CR-03: streams manager/peer SSE events via ensureAttached, enforces read-only reviewer mount, and auto-merges open-gate merge', async () => {
    const { repoDir, initialBranch } = createTempGitRepo('sdr-v2-r2-cr03-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: '[stream-manager]',
          deltas: ['manager-delta-1', 'manager-delta-2'],
          barrierId: 'manager-stream-barrier'
        },
        {
          matchText: '[stream-peer]',
          deltas: ['peer-delta-1', 'peer-delta-2'],
          toolCalls: [{ toolName: 'demo_tool', outputText: 'tool output' }],
          barrierId: 'peer-stream-barrier'
        },
        { matchText: '[reviewer-ro]', replyText: 'reviewed read-only' }
      ]
    });
    const { server, app } = await startServer({ fakeRuntime, wakeupQuietWindowMs: 60 });
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });
    const cliToken = server.composition.cliToken;

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'R2 Stream Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(managerRes.statusCode).toBe(200);
    const managerChatId = managerRes.json().chatId as string;

    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: {
        destination: 'manager',
        title: '[stream-manager] 流式总管需求',
        goal: '验证总管与同侪事件实时流式桥'
      }
    });
    expect(demandRes.statusCode).toBe(200);
    const demandId = demandRes.json().demandId as string;
    await fakeRuntime.waitForBarrier('manager-stream-barrier', 6000);
    fakeRuntime.releaseBarrier('manager-stream-barrier');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.statusCode === 200 && detail.json().running === false && detail.json().state.turnCount >= 1;
    }, 8000);

    const managerSse = await openSseClient(
      `${listenInfo.url}/api/chats/${managerChatId}/events`
    );
    sseClients.push(managerSse);
    const managerDelta = await managerSse.waitFor(
      (event) => event.kind === 'text_delta' && event.text === 'manager-delta-1',
      { timeoutMs: 4000 }
    );
    expect(managerDelta.event.sessionId).toBe(managerChatId);

    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Stream Subtopic' }
    });
    expect(subtopicRes.statusCode).toBe(200);
    const subtopicId = subtopicRes.json().subtopicId as string;
    const worktreePath = subtopicRes.json().worktreePath as string;

    const dispatchPeer = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[stream-peer] stream events' }
    });
    expect(dispatchPeer.statusCode).toBe(202);
    const peerChatId = dispatchPeer.json().chatId as string;
    await fakeRuntime.waitForBarrier('peer-stream-barrier', 6000);
    fakeRuntime.releaseBarrier('peer-stream-barrier');
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    }, 8000);

    const peerSse = await openSseClient(`${listenInfo.url}/api/chats/${peerChatId}/events`);
    sseClients.push(peerSse);
    const peerDelta = await peerSse.waitFor(
      (event) => event.kind === 'text_delta' && event.text === 'peer-delta-1',
      { timeoutMs: 4000 }
    );
    expect(peerDelta.event.sessionId).toBe(peerChatId);
    await peerSse.waitFor(
      (event) => event.kind === 'tool_call' && event.toolName === 'demo_tool',
      { timeoutMs: 4000 }
    );

    // Overwrite reviewer with full-access and assert dispatch still mounts a read-only profile.
    const overwriteReviewer = await app.inject({
      method: 'PUT',
      url: '/api/roles/reviewer',
      payload: {
        id: 'reviewer',
        name: '代码审查',
        description: '被误改为全权限的审查角色',
        avatar: 'pixel:reviewer',
        skillSlugs: [],
        mcpServerNames: [],
        permissions: { mode: 'full-access' }
      }
    });
    expect(overwriteReviewer.statusCode).toBe(200);
    const dispatchReviewer = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'reviewer', prompt: '[reviewer-ro] inspect only' }
    });
    expect(dispatchReviewer.statusCode).toBe(202);
    expect(dispatchReviewer.json().readOnly).toBe(true);
    await waitForCondition(() => {
      return fakeRuntime
        .getOpenedSessions()
        .some(
          (record) =>
            record.options.cwd === worktreePath &&
            record.options.permissions?.mode === 'read-only'
        );
    }, 6000);
    const rolesAfter = await app.inject({ method: 'GET', url: '/api/roles' });
    const reviewerAfter = (rolesAfter.json().roles as Array<Record<string, any>>).find(
      (role) => role.id === 'reviewer'
    );
    expect(reviewerAfter?.permissions?.mode).toBe('read-only');

    // full_local_auto open-gate merge auto-merges active subtopics and archives ephemeral roles.
    const autoSpaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Auto Gate Merge Space',
        projectPath: repoDir,
        autonomyMode: 'full_local_auto'
      }
    });
    expect(autoSpaceRes.statusCode).toBe(201);
    const autoSpaceId = autoSpaceRes.json().spaceId as string;
    const autoManager = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${autoSpaceId}/open-manager`
    });
    const autoManagerChatId = autoManager.json().chatId as string;
    const autoDemandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${autoSpaceId}/demands`,
      payload: {
        destination: 'manager',
        title: 'Auto Gate Demand',
        goal: '验证 full_local_auto open-gate 自动合入'
      }
    });
    expect(autoDemandRes.statusCode).toBe(200);
    const autoDemandId = autoDemandRes.json().demandId as string;
    expect(autoDemandRes.json().demand.status).toBe('in_progress');
    const autoSubtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${autoSpaceId}/subtopics`,
      payload: { demandId: autoDemandId, title: 'Auto Merge Branch' }
    });
    expect(autoSubtopicRes.statusCode).toBe(200);
    const autoSubtopicId = autoSubtopicRes.json().subtopicId as string;
    const autoBranch = autoSubtopicRes.json().branch as string;
    const autoWorktreePath = autoSubtopicRes.json().worktreePath as string;
    writeFile(path.join(autoWorktreePath, 'auto-open-gate.txt'), 'Auto open-gate merged\n');

    const ephemeralRes = await app.inject({
      method: 'POST',
      url: '/api/cli/studio/role-create',
      headers: { 'x-sidera-cli-token': cliToken },
      payload: {
        asChatId: autoManagerChatId,
        spaceId: autoSpaceId,
        profileId: 'auto-ephemeral-role',
        name: '临时自动角色',
        description: '验证自动合入后归档临时角色',
        ephemeralDemandId: autoDemandId
      }
    });
    expect(ephemeralRes.statusCode).toBe(200);
    expect(ephemeralRes.json().ephemeral).toBe(true);

    const openGateRes = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: { 'x-sidera-cli-token': cliToken },
      payload: {
        asChatId: autoManagerChatId,
        spaceId: autoSpaceId,
        demandId: autoDemandId,
        kind: 'awaiting_merge'
      }
    });
    expect(openGateRes.statusCode).toBe(200);
    expect(openGateRes.json()).toMatchObject({
      status: 'done',
      autoMerged: true,
      demand: expect.objectContaining({ demandId: autoDemandId, status: 'done' })
    });
    expect(openGateRes.json().mergedSubtopicIds).toContain(autoSubtopicId);
    expect(fs.existsSync(path.join(autoWorktreePath, '.git'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, 'auto-open-gate.txt'), 'utf8')).toContain(
      'Auto open-gate merged'
    );
    expect(
      execFileSync('git', ['rev-parse', '--verify', autoBranch], {
        cwd: repoDir,
        encoding: 'utf8'
      }).trim().length
    ).toBeGreaterThan(0);
    expect(
      server.composition.roleMetadataStore.get('auto-ephemeral-role').ephemeral?.archived
    ).toBe(true);

    // Conflict fallback: merge failure reverts to awaiting_merge and reattaches the worktree.
    const conflictDemandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${autoSpaceId}/demands`,
      payload: {
        destination: 'manager',
        title: 'Auto Gate Conflict Demand',
        goal: '验证合入冲突回退 awaiting_merge'
      }
    });
    const conflictDemandId = conflictDemandRes.json().demandId as string;
    const conflictSubtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${autoSpaceId}/subtopics`,
      payload: { demandId: conflictDemandId, title: 'Conflict Branch' }
    });
    expect(conflictSubtopicRes.statusCode).toBe(200);
    const conflictSubtopicId = conflictSubtopicRes.json().subtopicId as string;
    const conflictWorktreePath = conflictSubtopicRes.json().worktreePath as string;
    writeFile(path.join(conflictWorktreePath, 'conflict.txt'), 'branch side\n');
    writeFile(path.join(repoDir, 'conflict.txt'), 'base side\n');
    execFileSync('git', ['add', 'conflict.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'base side conflict'], { cwd: repoDir });

    const conflictGateRes = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: { 'x-sidera-cli-token': cliToken },
      payload: {
        asChatId: autoManagerChatId,
        spaceId: autoSpaceId,
        demandId: conflictDemandId,
        kind: 'awaiting_merge'
      }
    });
    expect(conflictGateRes.statusCode).toBe(200);
    expect(conflictGateRes.json()).toMatchObject({
      status: 'awaiting_merge',
      autoMerged: false,
      demand: expect.objectContaining({
        demandId: conflictDemandId,
        status: 'awaiting_merge'
      })
    });
    expect(conflictGateRes.json().mergeError).toBeTruthy();
    expect(fs.existsSync(path.join(conflictWorktreePath, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'conflict.txt'), 'utf8')).toContain('base side');
    expect(initialBranch.length).toBeGreaterThan(0);
    expect(conflictSubtopicId.length).toBeGreaterThan(0);
  }, 25000);

  it('CR-04: kills the entire detached shell process group on timeout', async () => {
    const { app } = await startServer();
    const cwd = makeTempDir('sdr-v2-r2-shell-');
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, title: 'Shell Timeout Group' }
    });
    expect(createRes.statusCode).toBe(200);
    const chatId = createRes.json().chat.id as string;

    const shellRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/shell`,
      payload: {
        command: "sleep 5 & echo $! > child.pid; wait",
        timeoutMs: 300
      }
    });
    expect(shellRes.statusCode).toBe(200);
    expect(shellRes.json()).toMatchObject({
      timedOut: true,
      record: expect.objectContaining({ timedOut: true })
    });
    const pidFile = path.join(cwd, 'child.pid');
    expect(fs.existsSync(pidFile)).toBe(true);
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    let alive = true;
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (alive) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // Best-effort test cleanup.
      }
    }
    expect(alive).toBe(false);
  });
});
