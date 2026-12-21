import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime, type FakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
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
    const metadataPath = path.join(dataDir, 'l4', 'chat-index.json');
    expect(fs.statSync(metadataPath).mode & 0o777).toBe(0o600);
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
