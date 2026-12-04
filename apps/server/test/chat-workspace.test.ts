import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

const TEMP_DIRS: string[] = [];
const OPEN_APPS: WorkbenchApp[] = [];

function createTempDir(prefix = 'workbench-cwux1-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: '0'
    }
  });
}

function initGitRepo(repoDir: string, branch = 'main'): void {
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', branch]);
  runGit(repoDir, ['config', 'user.email', 'cwux1@example.com']);
  runGit(repoDir, ['config', 'user.name', 'CWUX1 Test']);
}

async function createTestApp(
  dataDir: string,
  options: { readonly projectRoots?: readonly string[] } = {}
): Promise<{ readonly app: WorkbenchApp; readonly roleId: string }> {
  const workbench = await createWorkbenchApp({
    dataDir,
    runtimeProbeVersion: async () => 'v2.4.3',
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots })
  });
  OPEN_APPS.push(workbench);

  const runtime = await workbench.modules.runtime.installations.register({
    executablePath: '/opt/opencode',
    kind: 'opencode'
  });
  const config = await workbench.modules.catalog.service.createRuntimeConfig({
    name: 'Workspace Test Config',
    runtimeId: runtime.runtimeId,
    authSource: 'native_current',
    model: { providerId: 'openai', modelId: 'gpt-5' }
  });
  const role = await workbench.modules.catalog.service.createRole({
    name: 'Workspace Inspector Role',
    runtimeConfigId: config.runtimeConfigId
  });

  return { app: workbench, roleId: role.roleId };
}

afterEach(async () => {
  while (OPEN_APPS.length > 0) {
    await OPEN_APPS.pop()!.close();
  }
  while (TEMP_DIRS.length > 0) {
    rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('CWUX-1 chat workspace & git inspector routes', () => {
  it('inspects a normal Git repo with staged, unstaged, added, deleted, renamed (spaces), untracked, and ahead/behind', async () => {
    const root = createTempDir();
    const remoteDir = path.join(root, 'remote.git');
    const repoDir = path.join(root, 'repo');
    initGitRepo(remoteDir, 'main');
    runGit(remoteDir, ['config', '--bool', 'core.bare', 'true']);

    initGitRepo(repoDir, 'main');
    mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    writeFileSync(path.join(repoDir, 'README.md'), 'base\n');
    writeFileSync(path.join(repoDir, 'keep.txt'), 'v1\n');
    writeFileSync(path.join(repoDir, 'remove.txt'), 'bye\n');
    writeFileSync(path.join(repoDir, 'src/old name.ts'), 'export const x = 1;\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'initial']);
    runGit(repoDir, ['remote', 'add', 'origin', remoteDir]);
    runGit(repoDir, ['push', '-u', 'origin', 'main']);

    // Advance local branch by 1 commit to test ahead: 1, behind: 0
    writeFileSync(path.join(repoDir, 'committed.txt'), 'ahead\n');
    runGit(repoDir, ['add', 'committed.txt']);
    runGit(repoDir, ['commit', '-m', 'local ahead']);

    // Staged + unstaged modified, staged added, unstaged deleted, renamed with spaces, untracked
    writeFileSync(path.join(repoDir, 'keep.txt'), 'v2\n');
    runGit(repoDir, ['add', 'keep.txt']);
    writeFileSync(path.join(repoDir, 'keep.txt'), 'v3\n');
    writeFileSync(path.join(repoDir, 'staged-add.txt'), 'added\n');
    runGit(repoDir, ['add', 'staged-add.txt']);
    rmSync(path.join(repoDir, 'remove.txt'));
    runGit(repoDir, ['mv', 'src/old name.ts', 'src/new name.ts']);
    writeFileSync(path.join(repoDir, 'new untracked.txt'), 'untracked\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const expectedSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim().slice(0, 8);
    const res = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['pragma']).toBe('no-cache');

    const payload = res.json().data;
    expect(payload).toMatchObject({
      chatId: chat.chatId,
      status: 'ready',
      workspaceDirectory: repoDir,
      directoryName: 'repo',
      projectContextAuthorized: false,
      isGitRepo: true,
      git: {
        branch: 'main',
        detached: false,
        headShortSha: expectedSha,
        ahead: 1,
        behind: 0,
        worktreeRoot: repoDir,
        repoRoot: repoDir,
        isWorktree: false,
        changedFilesTruncated: false,
        dirtySummary: {
          modified: 1,
          added: 1,
          deleted: 1,
          renamed: 1,
          untracked: 1,
          conflicted: 0,
          total: 5
        }
      }
    });
    expect(payload.git.changedFiles).toEqual(
      expect.arrayContaining([
        { path: 'keep.txt', status: 'modified', staged: true, unstaged: true },
        { path: 'staged-add.txt', status: 'added', staged: true, unstaged: false },
        { path: 'remove.txt', status: 'deleted', staged: false, unstaged: true },
        {
          path: 'src/new name.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          originalPath: 'src/old name.ts'
        },
        { path: 'new untracked.txt', status: 'untracked', staged: false, unstaged: false }
      ])
    );
  });

  it('detects linked git worktrees with isWorktree=true and primary repoRoot', async () => {
    const root = createTempDir();
    const mainRepo = path.join(root, 'main-repo');
    const worktreeDir = path.join(root, 'wt-feature');
    initGitRepo(mainRepo, 'main');
    writeFileSync(path.join(mainRepo, 'index.ts'), 'export const v = 1;\n');
    runGit(mainRepo, ['add', '.']);
    runGit(mainRepo, ['commit', '-m', 'init']);
    runGit(mainRepo, ['worktree', 'add', '-b', 'feat/worktree-test', worktreeDir]);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: worktreeDir });

    const res = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'feat/worktree-test',
        detached: false,
        worktreeRoot: worktreeDir,
        repoRoot: mainRepo,
        isWorktree: true,
        dirtySummary: { total: 0 }
      }
    });
  });

  it('handles unborn initial git repos and detached HEAD cleanly', async () => {
    const root = createTempDir();
    const unbornRepo = path.join(root, 'unborn');
    initGitRepo(unbornRepo, 'main');
    writeFileSync(path.join(unbornRepo, 'draft.txt'), 'untracked\n');

    const detachedRepo = path.join(root, 'detached');
    initGitRepo(detachedRepo, 'main');
    writeFileSync(path.join(detachedRepo, 'a.txt'), 'a\n');
    runGit(detachedRepo, ['add', '.']);
    runGit(detachedRepo, ['commit', '-m', 'commit']);
    runGit(detachedRepo, ['checkout', '--detach']);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const unbornChat = await app.modules.chat.service.create({ roleId, directory: unbornRepo });
    const detachedChat = await app.modules.chat.service.create({ roleId, directory: detachedRepo });

    const unbornRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${unbornChat.chatId}/workspace`
    });
    expect(unbornRes.statusCode).toBe(200);
    expect(unbornRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        detached: false,
        headShortSha: null,
        dirtySummary: { untracked: 1, total: 1 }
      }
    });

    const expectedSha = runGit(detachedRepo, ['rev-parse', 'HEAD']).trim().slice(0, 8);
    const detachedRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${detachedChat.chatId}/workspace`
    });
    expect(detachedRes.statusCode).toBe(200);
    expect(detachedRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: null,
        detached: true,
        headShortSha: expectedSha,
        dirtySummary: { total: 0 }
      }
    });
  });

  it('scopes changedFiles and tree paths to a git repository subdirectory', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'monorepo');
    const subDir = path.join(repoDir, 'packages', 'sub');
    const siblingDir = path.join(repoDir, 'packages', 'other');
    initGitRepo(repoDir, 'main');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(path.join(subDir, 'keep.ts'), 'export const k = 1;\n');
    writeFileSync(path.join(subDir, 'old.ts'), 'export const o = 1;\n');
    writeFileSync(path.join(siblingDir, 'outside.ts'), 'export const s = 1;\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    writeFileSync(path.join(siblingDir, 'outside.ts'), 'export const s = 2;\n');
    writeFileSync(path.join(repoDir, 'packages', 'sub-sibling.txt'), 'sibling\n');
    writeFileSync(path.join(subDir, 'keep.ts'), 'export const k = 2;\n');
    runGit(repoDir, ['mv', 'packages/sub/old.ts', 'packages/sub/renamed.ts']);
    writeFileSync(path.join(subDir, 'new.ts'), 'export const n = 1;\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: subDir });

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(wsRes.statusCode).toBe(200);
    const ws = wsRes.json().data;
    expect(ws.git.worktreeRoot).toBe(repoDir);
    expect(ws.git.repoRoot).toBe(repoDir);
    expect(ws.git.dirtySummary).toMatchObject({
      modified: 1,
      renamed: 1,
      untracked: 1,
      total: 3
    });
    expect(ws.git.changedFiles).toEqual(
      expect.arrayContaining([
        { path: 'keep.ts', status: 'modified', staged: false, unstaged: true },
        {
          path: 'renamed.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          originalPath: 'old.ts'
        },
        { path: 'new.ts', status: 'untracked', staged: false, unstaged: false }
      ])
    );
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('outside.ts');
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('sub-sibling.txt');

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries.map((e: { path: string }) => e.path)).toEqual([
      'keep.ts',
      'new.ts',
      'renamed.ts'
    ]);
  });

  it('inspects non-git directories, hides .git, flags heavy dirs, sorts deterministically, and traverses subdirs', async () => {
    const root = createTempDir();
    const plainDir = path.join(root, 'plain');
    mkdirSync(path.join(plainDir, '.git', 'objects'), { recursive: true });
    mkdirSync(path.join(plainDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(path.join(plainDir, 'dist'), { recursive: true });
    mkdirSync(path.join(plainDir, 'Assets'), { recursive: true });
    mkdirSync(path.join(plainDir, 'src'), { recursive: true });
    writeFileSync(path.join(plainDir, 'zebra.txt'), '12345');
    writeFileSync(path.join(plainDir, 'Beta.txt'), 'BB');
    writeFileSync(path.join(plainDir, 'alpha.txt'), 'a');
    writeFileSync(path.join(plainDir, 'src', 'main.ts'), 'export const ok = true;\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: plainDir });

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(wsRes.statusCode).toBe(200);
    expect(wsRes.json().data).toEqual({
      chatId: chat.chatId,
      status: 'ready',
      workspaceDirectory: plainDir,
      directoryName: 'plain',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.body).not.toContain('export const ok');
    expect(treeRes.json().data).toEqual({
      chatId: chat.chatId,
      status: 'ready',
      relativePath: '',
      totalEntries: 7,
      truncated: false,
      entries: [
        {
          name: 'Assets',
          path: 'Assets',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'dist',
          path: 'dist',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: true,
          referenceable: false
        },
        {
          name: 'node_modules',
          path: 'node_modules',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: true,
          referenceable: false
        },
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'alpha.txt',
          path: 'alpha.txt',
          kind: 'file',
          sizeBytes: 1,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'Beta.txt',
          path: 'Beta.txt',
          kind: 'file',
          sizeBytes: 2,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'zebra.txt',
          path: 'zebra.txt',
          kind: 'file',
          sizeBytes: 5,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        }
      ]
    });

    const subTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=src`
    });
    expect(subTree.statusCode).toBe(200);
    expect(subTree.json().data).toEqual({
      chatId: chat.chatId,
      status: 'ready',
      relativePath: 'src',
      totalEntries: 1,
      truncated: false,
      entries: [
        {
          name: 'main.ts',
          path: 'src/main.ts',
          kind: 'file',
          sizeBytes: 24,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        }
      ]
    });
  });

  it('returns no_directory without leaking dataDir chat-workspace when chat has no directory', async () => {
    const root = createTempDir();
    const dataDir = path.join(root, 'data-secret-root');
    const { app, roleId } = await createTestApp(dataDir);
    const chat = await app.modules.chat.service.create({ roleId });

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(wsRes.statusCode).toBe(200);
    expect(wsRes.body).not.toContain('chat-workspace');
    expect(wsRes.body).not.toContain(dataDir);
    expect(wsRes.json().data).toEqual({
      chatId: chat.chatId,
      status: 'no_directory',
      workspaceDirectory: null,
      directoryName: null,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });

    const treeRootRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRootRes.statusCode).toBe(200);
    expect(treeRootRes.json().data).toEqual({
      chatId: chat.chatId,
      status: 'no_directory',
      relativePath: '',
      entries: [],
      totalEntries: 0,
      truncated: false
    });

    const treeSubRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=src`
    });
    expect(treeSubRes.statusCode).toBe(400);
    expect(treeSubRes.json().error).toBe('workspace_path_invalid');
  });

  it('surfaces symlinks safely in listings and refuses symlink traversal in tree queries', async () => {
    const root = createTempDir();
    const workspace = path.join(root, 'workspace');
    const outsideDir = path.join(root, 'outside');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, 'top-secret');
    writeFileSync(path.join(workspace, 'regular.txt'), 'ok');
    symlinkSync(outsideDir, path.join(workspace, 'escape_dir_link'), 'dir');
    symlinkSync(outsideFile, path.join(workspace, 'escape_file_link'), 'file');
    symlinkSync(path.join(workspace, 'does-not-exist'), path.join(workspace, 'broken_link'));

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: workspace });

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries).toEqual(
      expect.arrayContaining([
        {
          name: 'escape_dir_link',
          path: 'escape_dir_link',
          kind: 'symlink',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'escape_file_link',
          path: 'escape_file_link',
          kind: 'symlink',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        {
          name: 'broken_link',
          path: 'broken_link',
          kind: 'symlink',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        }
      ])
    );

    for (const badLink of ['escape_dir_link', 'escape_dir_link/secret.txt', 'escape_file_link']) {
      const escaped = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree?path=${encodeURIComponent(badLink)}`
      });
      expect(escaped.statusCode, badLink).toBe(400);
      expect(escaped.json().error, badLink).toBe('workspace_symlink_refused');
    }

    const notDir = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=regular.txt`
    });
    expect(notDir.statusCode).toBe(400);
    expect(notDir.json().error).toBe('workspace_not_a_directory');

    const missing = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=no-such-folder`
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('workspace_path_not_found');

    // A chat created via a directory symlink resolves cleanly while interior symlinks stay refused
    const workspaceAlias = path.join(root, 'workspace-alias');
    symlinkSync(workspace, workspaceAlias, 'dir');
    const aliasChat = await app.modules.chat.service.create({
      roleId,
      directory: workspaceAlias
    });
    const aliasWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${aliasChat.chatId}/workspace`
    });
    expect(aliasWs.statusCode).toBe(200);
    expect(aliasWs.json().data.status).toBe('ready');
    const aliasEscape = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${aliasChat.chatId}/workspace/tree?path=escape_dir_link`
    });
    expect(aliasEscape.statusCode).toBe(400);
    expect(aliasEscape.json().error).toBe('workspace_symlink_refused');
  });

  it('rejects invalid paths, query overrides, invalid UUIDs, missing chats, non-loopback requests, and HEAD', async () => {
    const root = createTempDir();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: workspace });

    // Query override on /workspace
    const cwdOverride = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace?cwd=/etc`
    });
    expect(cwdOverride.statusCode).toBe(400);
    expect(cwdOverride.json().error).toBe('invalid_request');

    // Unknown query key & repeated path on /workspace/tree
    const unknownKey = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?cwd=/etc`
    });
    expect(unknownKey.statusCode).toBe(400);
    expect(unknownKey.json().error).toBe('invalid_request');

    const repeatedPath = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=a&path=b`
    });
    expect(repeatedPath.statusCode).toBe(400);
    expect(repeatedPath.json().error).toBe('invalid_request');

    // Invalid relative paths
    for (const badPath of ['../secret', '/etc', '.git', '.git/hooks', 'sub/.git', 'a//b', 'a\\b', '.']) {
      const res = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree?path=${encodeURIComponent(badPath)}`
      });
      expect(res.statusCode, badPath).toBe(400);
      expect(res.json().error, badPath).toBe('workspace_path_invalid');
    }

    // Invalid UUID and missing chat on both routes
    for (const badEndpoint of [
      '/api/chats/not-a-uuid/workspace',
      '/api/chats/not-a-uuid/workspace/tree'
    ]) {
      const invalidUuid = await app.app.inject({
        method: 'GET',
        url: badEndpoint
      });
      expect(invalidUuid.statusCode, badEndpoint).toBe(400);
      expect(invalidUuid.json().error, badEndpoint).toBe('invalid_request');
    }

    const missingChatId = randomUUID();
    for (const missingEndpoint of [
      `/api/chats/${missingChatId}/workspace`,
      `/api/chats/${missingChatId}/workspace/tree`
    ]) {
      const missingChat = await app.app.inject({
        method: 'GET',
        url: missingEndpoint
      });
      expect(missingChat.statusCode, missingEndpoint).toBe(404);
      expect(missingChat.json().error, missingEndpoint).toBe('chat_not_found');
    }

    // Non-loopback host / origin / remoteAddress and HEAD on both routes
    for (const endpoint of [
      `/api/chats/${chat.chatId}/workspace`,
      `/api/chats/${chat.chatId}/workspace/tree`
    ]) {
      const badHost = await app.app.inject({
        method: 'GET',
        url: endpoint,
        headers: { host: 'attacker.example' }
      });
      expect(badHost.statusCode).toBe(403);
      expect(badHost.json().error).toBe('forbidden_host');

      const badOrigin = await app.app.inject({
        method: 'GET',
        url: endpoint,
        headers: { origin: 'https://attacker.example' }
      });
      expect(badOrigin.statusCode).toBe(403);
      expect(badOrigin.json().error).toBe('forbidden_origin');

      const badPeer = await app.app.inject({
        method: 'GET',
        url: endpoint,
        remoteAddress: '203.0.113.9',
        headers: { host: 'localhost' }
      });
      expect(badPeer.statusCode).toBe(403);
      expect(badPeer.json().error).toBe('forbidden_peer');

      const head = await app.app.inject({
        method: 'HEAD',
        url: endpoint
      });
      expect(head.statusCode).toBe(404);
    }
  });

  it('enforces WORKBENCH_PROJECT_ROOT boundary on authorized vs outside chat directories', async () => {
    const root = createTempDir();
    const approvedDir = path.join(root, 'approved');
    const outsideDir = path.join(root, 'outside-git');
    mkdirSync(approvedDir, { recursive: true });
    writeFileSync(path.join(approvedDir, 'allowed.ts'), 'export const ok = 1;\n');
    initGitRepo(outsideDir, 'secret-branch');
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'), {
      projectRoots: [approvedDir]
    });
    const allowedChat = await app.modules.chat.service.create({
      roleId,
      directory: approvedDir
    });
    const outsideChat = await app.modules.chat.service.create({
      roleId,
      directory: outsideDir
    });

    const allowedWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${allowedChat.chatId}/workspace`
    });
    expect(allowedWs.statusCode).toBe(200);
    expect(allowedWs.json().data).toMatchObject({
      status: 'ready',
      projectContextAuthorized: true
    });

    const allowedTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${allowedChat.chatId}/workspace/tree`
    });
    expect(allowedTree.statusCode).toBe(200);
    expect(allowedTree.json().data.entries).toEqual([
      {
        name: 'allowed.ts',
        path: 'allowed.ts',
        kind: 'file',
        sizeBytes: 21,
        expandable: false,
        ignoredOrHeavy: false,
        referenceable: true
      }
    ]);

    const outsideWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${outsideChat.chatId}/workspace`
    });
    expect(outsideWs.statusCode).toBe(200);
    expect(outsideWs.json().data).toEqual({
      chatId: outsideChat.chatId,
      status: 'unauthorized',
      reasonCode: 'project_not_authorized',
      workspaceDirectory: outsideDir,
      directoryName: 'outside-git',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });
    expect(outsideWs.body).not.toContain('secret-branch');

    const outsideTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${outsideChat.chatId}/workspace/tree`
    });
    expect(outsideTree.statusCode).toBe(403);
    expect(outsideTree.json()).toEqual({
      error: 'project_not_authorized',
      message: 'Current chat directory is outside configured WORKBENCH_PROJECT_ROOT.'
    });
  });

  it('truncates directories exceeding 500 entries and handles missing/replaced/root directories safely', async () => {
    const root = createTempDir();
    const bigDir = path.join(root, 'big-dir');
    mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 512; i += 1) {
      writeFileSync(path.join(bigDir, `file-${String(i).padStart(3, '0')}.txt`), '');
    }
    mkdirSync(path.join(bigDir, 'z-last-folder'));

    const missingAfterCreate = path.join(root, 'disappearing');
    mkdirSync(missingAfterCreate, { recursive: true });

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const bigChat = await app.modules.chat.service.create({ roleId, directory: bigDir });
    const disappearingChat = await app.modules.chat.service.create({
      roleId,
      directory: missingAfterCreate
    });
    const rootChat = await app.modules.chat.service.create({ roleId, directory: '/' });

    const bigTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${bigChat.chatId}/workspace/tree`
    });
    expect(bigTree.statusCode).toBe(200);
    const treeData = bigTree.json().data;
    expect(treeData.totalEntries).toBe(513);
    expect(treeData.truncated).toBe(true);
    expect(treeData.entries).toHaveLength(500);
    expect(treeData.entries[0]).toMatchObject({
      name: 'z-last-folder',
      kind: 'directory'
    });

    // Delete directory after chat creation
    rmSync(missingAfterCreate, { recursive: true, force: true });
    const missingWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace`
    });
    expect(missingWs.statusCode).toBe(200);
    expect(missingWs.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'directory_missing',
      isGitRepo: false,
      git: null
    });
    const missingTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace/tree`
    });
    expect(missingTree.statusCode).toBe(409);
    expect(missingTree.json().error).toBe('directory_missing');

    // Replace with regular file
    writeFileSync(missingAfterCreate, 'now a file');
    const fileWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace`
    });
    expect(fileWs.statusCode).toBe(200);
    expect(fileWs.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'not_a_directory',
      isGitRepo: false,
      git: null
    });
    const fileTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace/tree`
    });
    expect(fileTree.statusCode).toBe(409);
    expect(fileTree.json().error).toBe('not_a_directory');

    // Replace with dangling symlink
    rmSync(missingAfterCreate, { force: true });
    symlinkSync(path.join(root, 'never-existed'), missingAfterCreate, 'dir');
    const danglingWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace`
    });
    expect(danglingWs.statusCode).toBe(200);
    expect(danglingWs.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'directory_missing',
      isGitRepo: false,
      git: null
    });
    const danglingTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${disappearingChat.chatId}/workspace/tree`
    });
    expect(danglingTree.statusCode).toBe(409);
    expect(danglingTree.json().error).toBe('directory_missing');

    // Filesystem root '/' refused
    const rootWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${rootChat.chatId}/workspace`
    });
    expect(rootWs.statusCode).toBe(200);
    expect(rootWs.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'filesystem_root_refused',
      isGitRepo: false,
      git: null
    });
    const rootTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${rootChat.chatId}/workspace/tree`
    });
    expect(rootTree.statusCode).toBe(409);
    expect(rootTree.json().error).toBe('filesystem_root_refused');
  });

  it('reports merge conflicts accurately and strips ambient GIT_DIR/GIT_WORK_TREE while truncating >200 changedFiles', async () => {
    const root = createTempDir();
    const conflictRepo = path.join(root, 'conflict-repo');
    initGitRepo(conflictRepo, 'main');
    writeFileSync(path.join(conflictRepo, 'shared.txt'), 'base\n');
    runGit(conflictRepo, ['add', '.']);
    runGit(conflictRepo, ['commit', '-m', 'base']);
    runGit(conflictRepo, ['checkout', '-b', 'side']);
    writeFileSync(path.join(conflictRepo, 'shared.txt'), 'side\n');
    runGit(conflictRepo, ['commit', '-am', 'side']);
    runGit(conflictRepo, ['checkout', 'main']);
    writeFileSync(path.join(conflictRepo, 'shared.txt'), 'main\n');
    runGit(conflictRepo, ['commit', '-am', 'main']);
    expect(() => runGit(conflictRepo, ['merge', 'side'])).toThrow();

    const otherRepo = path.join(root, 'other-repo');
    initGitRepo(otherRepo, 'wrong-branch');
    writeFileSync(path.join(otherRepo, 'x.txt'), 'x\n');
    runGit(otherRepo, ['add', '.']);
    runGit(otherRepo, ['commit', '-m', 'init']);

    const targetRepo = path.join(root, 'target-repo');
    initGitRepo(targetRepo, 'target-branch');
    writeFileSync(path.join(targetRepo, 'base.txt'), 'base\n');
    runGit(targetRepo, ['add', '.']);
    runGit(targetRepo, ['commit', '-m', 'init']);
    for (let i = 0; i < 205; i += 1) {
      writeFileSync(path.join(targetRepo, `u-${String(i).padStart(3, '0')}.txt`), 'u\n');
    }

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const conflictChat = await app.modules.chat.service.create({ roleId, directory: conflictRepo });
    const chat = await app.modules.chat.service.create({ roleId, directory: targetRepo });

    const conflictWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${conflictChat.chatId}/workspace`
    });
    expect(conflictWs.statusCode).toBe(200);
    expect(conflictWs.json().data.git).toMatchObject({
      branch: 'main',
      dirtySummary: { conflicted: 1, total: 1 },
      changedFiles: [
        { path: 'shared.txt', status: 'conflicted', staged: true, unstaged: true }
      ]
    });

    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = path.join(otherRepo, '.git');
    process.env.GIT_WORK_TREE = otherRepo;
    try {
      const ws = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      });
      expect(ws.statusCode).toBe(200);
      const data = ws.json().data;
      expect(data.git.branch).toBe('target-branch');
      expect(data.git.worktreeRoot).toBe(targetRepo);
      expect(data.git.dirtySummary).toMatchObject({ untracked: 205, total: 205 });
      expect(data.git.changedFiles).toHaveLength(200);
      expect(data.git.changedFilesTruncated).toBe(true);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
  });
});
