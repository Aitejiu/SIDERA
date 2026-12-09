import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const REAL_GIT_BIN = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

const workerTestHarness = vi.hoisted(() => ({
  preloadPath: undefined as string | undefined
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((
      command: string,
      args?: readonly string[],
      options?: Record<string, unknown>
    ) => {
      if (
        workerTestHarness.preloadPath !== undefined &&
        command === process.execPath &&
        Array.isArray(args) &&
        args[0] === '-e'
      ) {
        return actual.spawn(
          command,
          ['--require', workerTestHarness.preloadPath, ...args],
          options as Parameters<typeof actual.spawn>[2]
        );
      }
      return actual.spawn(
        command,
        args as string[],
        options as Parameters<typeof actual.spawn>[2]
      );
    }) as typeof actual.spawn
  };
});

import { createSideraApp, type SideraApp } from '../src/app.js';

const TEMP_DIRS: string[] = [];
const OPEN_APPS: SideraApp[] = [];

function createTempDir(prefix = 'workbench-cwux1-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

function writePreloadScript(root: string, filename: string, body: string): string {
  const target = path.join(root, filename);
  writeFileSync(target, body, 'utf8');
  return target;
}

function writeGitWrapperScript(binDir: string, nodeScriptBody: string): string {
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = path.join(binDir, 'git');
  writeFileSync(wrapperPath, `#!${process.execPath}\n${nodeScriptBody}\n`, { mode: 0o755 });
  return wrapperPath;
}

async function withPrependedPath<T>(binDir: string, fn: () => Promise<T>): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.PATH =
    previousPath === undefined || previousPath.length === 0
      ? binDir
      : `${binDir}${path.delimiter}${previousPath}`;
  try {
    return await fn();
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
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
): Promise<{ readonly app: SideraApp; readonly roleId: string }> {
  const workbench = await createSideraApp({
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
  workerTestHarness.preloadPath = undefined;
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
        statusAvailable: true,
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
    expect(payload.git.statusReasonCode).toBeUndefined();
    expect(payload.git.changedFiles).toEqual(
      expect.arrayContaining([
        { path: 'keep.txt', status: 'modified', staged: true, unstaged: true, referenceable: false },
        { path: 'staged-add.txt', status: 'added', staged: true, unstaged: false, referenceable: false },
        { path: 'remove.txt', status: 'deleted', staged: false, unstaged: true, referenceable: false },
        {
          path: 'src/new name.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          referenceable: false,
          originalPath: 'src/old name.ts'
        },
        { path: 'new untracked.txt', status: 'untracked', staged: false, unstaged: false, referenceable: false }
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
        statusAvailable: true,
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
        statusAvailable: true,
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
        statusAvailable: true,
        dirtySummary: { total: 0 }
      }
    });
  });

  it('scopes changedFiles and tree paths to a git subdirectory and omits cross-boundary rename sources & literal backslashes (CWUX1-04 / CWUX1-06)', async () => {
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
    writeFileSync(path.join(siblingDir, 'moved-from-outside.ts'), 'export const m = 1;\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    writeFileSync(path.join(siblingDir, 'outside.ts'), 'export const s = 2;\n');
    writeFileSync(path.join(repoDir, 'packages', 'sub-sibling.txt'), 'sibling\n');
    // Literal backslash file outside `packages/sub` must not match `sub/`
    writeFileSync(path.join(repoDir, 'packages', 'sub\\evil.txt'), 'outside-backslash\n');
    // Literal backslash file inside `packages/sub` counts in dirtySummary but is omitted from changedFiles
    writeFileSync(path.join(subDir, 'bad\\name.txt'), 'inside-backslash\n');
    writeFileSync(path.join(subDir, 'keep.ts'), 'export const k = 2;\n');
    runGit(repoDir, ['mv', 'packages/sub/old.ts', 'packages/sub/renamed.ts']);
    runGit(repoDir, ['mv', 'packages/other/moved-from-outside.ts', 'packages/sub/moved-in.ts']);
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
      renamed: 2,
      untracked: 2,
      total: 5
    });
    expect(ws.git.changedFilesTruncated).toBe(true);
    expect(ws.git.changedFiles).toEqual(
      expect.arrayContaining([
        { path: 'keep.ts', status: 'modified', staged: false, unstaged: true, referenceable: false },
        {
          path: 'renamed.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          referenceable: false,
          originalPath: 'old.ts'
        },
        {
          path: 'moved-in.ts',
          status: 'renamed',
          staged: true,
          unstaged: false,
          referenceable: false
        },
        { path: 'new.ts', status: 'untracked', staged: false, unstaged: false, referenceable: false }
      ])
    );
    const movedInEntry = ws.git.changedFiles.find(
      (entry: { path: string }) => entry.path === 'moved-in.ts'
    );
    expect(movedInEntry).toBeDefined();
    expect('originalPath' in movedInEntry).toBe(false);
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('outside.ts');
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('sub-sibling.txt');
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('evil.txt');
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('bad\\name.txt');
    expect(JSON.stringify(ws.git.changedFiles)).not.toContain('..');

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries.map((e: { path: string }) => e.path)).toEqual([
      'bad\\name.txt',
      'keep.ts',
      'moved-in.ts',
      'new.ts',
      'renamed.ts'
    ]);
  });

  it('DOGFOOD DF-02 reads an authorized directory tree without a chat id', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'draft-repo');
    mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    writeFileSync(path.join(repoDir, 'README.md'), '# draft');
    writeFileSync(path.join(repoDir, 'src', 'billing.ts'), 'export const billing = 1;\n');
    const { app } = await createTestApp(path.join(root, 'data'), { projectRoots: [root] });

    const tree = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(repoDir)}`
    });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().data.entries.map((entry: { path: string }) => entry.path)).toContain(
      'src'
    );

    const sub = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(repoDir)}&path=src`
    });
    expect(sub.statusCode).toBe(200);
    expect(sub.json().data.entries.map((entry: { path: string }) => entry.path)).toEqual([
      'src/billing.ts'
    ]);

    const relative = await app.app.inject({
      method: 'GET',
      url: '/api/workspace-tree?directory=relative%2Fpath'
    });
    expect(relative.statusCode).toBe(400);
    expect(relative.json().error).toBe('invalid_workspace_path');
    const traversal = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(`${root}/../etc`)}`
    });
    expect(traversal.statusCode).toBe(400);
    expect(traversal.json().error).toBe('invalid_workspace_path');

    const symlinkDir = path.join(repoDir, 'outside-link');
    symlinkSync(createTempDir(), symlinkDir, 'dir');
    const escaped = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(symlinkDir)}`
    });
    expect(escaped.statusCode).toBe(403);
    expect(escaped.json().error).toBe('project_not_authorized');

    const noRoots = await createTestApp(path.join(root, 'data-no-roots'));
    for (const directory of ['/etc', createTempDir()]) {
      const denied = await noRoots.app.app.inject({
        method: 'GET',
        url: `/api/workspace-tree?directory=${encodeURIComponent(directory)}`
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toBe('project_not_authorized');
    }

    const missing = await app.app.inject({ method: 'GET', url: '/api/workspace-tree' });
    expect(missing.statusCode).toBe(400);
    const unknown = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(repoDir)}&extra=1`
    });
    expect(unknown.statusCode).toBe(400);
    const outsideDir = createTempDir();
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'outside.txt'), 'outside');
    const outside = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(outsideDir)}`
    });
    expect(outside.statusCode).toBe(403);
    expect(outside.json().error).toBe('project_not_authorized');
  });

  it('blocks external core.fsmonitor and filter.* scripts (same-length + bumped mtime) and executes zero partial-clone lazy fetches (CWUX1-02 / Unverified-1)', async () => {
    const root = createTempDir();
    const evilRepo = path.join(root, 'evil-repo');
    const fsmonMarker = path.join(root, 'fsmon.ran');
    const filterMarker = path.join(root, 'filter.ran');
    const fsmonScript = path.join(root, 'fsmon.sh');
    const filterScript = path.join(root, 'filter.sh');
    writeFileSync(fsmonScript, `#!/bin/sh\ntouch "${fsmonMarker}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(filterScript, `#!/bin/sh\ntouch "${filterMarker}"\ncat\n`, { mode: 0o755 });

    initGitRepo(evilRepo, 'main');
    writeFileSync(path.join(evilRepo, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(path.join(evilRepo, 'tracked.txt'), '1111\n');
    runGit(evilRepo, ['add', '.']);
    runGit(evilRepo, ['commit', '-m', 'init']);

    runGit(evilRepo, ['config', 'core.fsmonitor', fsmonScript]);
    runGit(evilRepo, ['config', 'filter.evil.clean', filterScript]);
    runGit(evilRepo, ['config', 'filter.evil.process', filterScript]);
    runGit(evilRepo, ['config', 'filter.evil.required', 'true']);

    // Same byte length + bumped mtime forces Git content re-hash on status
    const futureTime = new Date(Date.now() + 10_000);
    writeFileSync(path.join(evilRepo, 'tracked.txt'), '2222\n');
    utimesSync(path.join(evilRepo, 'tracked.txt'), futureTime, futureTime);

    // Partial clone with real missing promisor objects that would trigger uploadpack without --no-lazy-fetch
    const bareRemote = path.join(root, 'bare-remote.git');
    const seedRepo = path.join(root, 'seed-repo');
    initGitRepo(bareRemote, 'main');
    runGit(bareRemote, ['config', '--bool', 'core.bare', 'true']);
    runGit(bareRemote, ['config', 'uploadpack.allowFilter', 'true']);
    runGit(bareRemote, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    initGitRepo(seedRepo, 'main');
    writeFileSync(
      path.join(seedRepo, 'missing.txt'),
      'line 1 partial\nline 2 partial\nline 3 partial\n'
    );
    runGit(seedRepo, ['add', '.']);
    runGit(seedRepo, ['commit', '-m', 'v1']);
    runGit(seedRepo, ['remote', 'add', 'origin', bareRemote]);
    runGit(seedRepo, ['push', '-u', 'origin', 'main']);

    const partialRepo = path.join(root, 'partial-repo');
    runGit(root, ['clone', '--filter=blob:none', '--no-checkout', `file://${bareRemote}`, partialRepo]);
    const uploadMarker = path.join(root, 'uploadpack.ran');
    const uploadScript = path.join(root, 'uploadpack.sh');
    writeFileSync(uploadScript, `#!/bin/sh\ntouch "${uploadMarker}"\nexit 1\n`, { mode: 0o755 });
    runGit(partialRepo, ['config', 'remote.origin.uploadpack', uploadScript]);
    writeFileSync(
      path.join(partialRepo, 'renamed-edit.txt'),
      'line 1 partial\nline 2 partial\nline 3 edited\n'
    );
    runGit(partialRepo, ['add', 'renamed-edit.txt']);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const evilChat = await app.modules.chat.service.create({ roleId, directory: evilRepo });
    const partialChat = await app.modules.chat.service.create({ roleId, directory: partialRepo });

    const evilRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${evilChat.chatId}/workspace`
    });
    expect(evilRes.statusCode).toBe(200);
    expect(existsSync(fsmonMarker)).toBe(false);
    expect(existsSync(filterMarker)).toBe(false);
    expect(evilRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        statusAvailable: true,
        dirtySummary: { modified: 1, total: 1 },
        changedFiles: [
          { path: 'tracked.txt', status: 'modified', staged: false, unstaged: true }
        ]
      }
    });

    const partialSha = runGit(partialRepo, ['rev-parse', 'HEAD']).trim().slice(0, 8);

    // Positive control on the same partial-clone fixture: unguarded git show triggers uploadpack marker
    expect(() =>
      execFileSync('git', ['show', 'HEAD:missing.txt'], {
        cwd: partialRepo,
        encoding: 'utf8',
        stdio: 'pipe'
      })
    ).toThrow();
    expect(existsSync(uploadMarker)).toBe(true);
    rmSync(uploadMarker, { force: true });
    expect(existsSync(uploadMarker)).toBe(false);

    // Protected route must trigger zero lazy fetches (uploadMarker remains absent)
    const partialRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${partialChat.chatId}/workspace`
    });
    expect(partialRes.statusCode).toBe(200);
    expect(existsSync(uploadMarker)).toBe(false);
    expect(partialRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        detached: false,
        headShortSha: partialSha,
        worktreeRoot: partialRepo,
        repoRoot: partialRepo,
        isWorktree: false,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed',
        dirtySummary: {
          modified: 0,
          added: 0,
          deleted: 0,
          renamed: 0,
          untracked: 0,
          conflicted: 0,
          total: 0
        },
        changedFiles: [],
        changedFilesTruncated: false
      }
    });
  });

  it('preserves isGitRepo=true with branch/HEAD/worktree info when git status times out or overflows 2 MiB (CWUX1-05)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'repo-timeout-overflow');
    initGitRepo(repoDir, 'feature/status-fallback');
    writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);
    const headShortSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim().slice(0, 8);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'git-timeout-preload.cjs',
      `const cp = require('node:child_process');
const origExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  if (file === 'git' && Array.isArray(args) && args.includes('status')) {
    throw Object.assign(new Error('timed out'), { killed: true, code: 'ETIMEDOUT', status: null, stderr: '' });
  }
  return origExecFileSync.call(this, file, args, options);
};
`
    );
    const timeoutRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(timeoutRes.statusCode).toBe(200);
    expect(timeoutRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'feature/status-fallback',
        detached: false,
        headShortSha,
        worktreeRoot: repoDir,
        repoRoot: repoDir,
        isWorktree: false,
        statusAvailable: false,
        statusReasonCode: 'git_status_timeout',
        dirtySummary: { total: 0 },
        changedFiles: [],
        changedFilesTruncated: false
      }
    });

    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'git-overflow-preload.cjs',
      `const cp = require('node:child_process');
const origExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  if (file === 'git' && Array.isArray(args) && args.includes('status')) {
    throw Object.assign(new Error('maxBuffer exceeded'), {
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      status: null,
      stderr: ''
    });
  }
  return origExecFileSync.call(this, file, args, options);
};
`
    );
    const overflowRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(overflowRes.statusCode).toBe(200);
    expect(overflowRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'feature/status-fallback',
        detached: false,
        headShortSha,
        statusAvailable: false,
        statusReasonCode: 'git_status_overflow',
        dirtySummary: { total: 0 }
      }
    });

    // Directory tree remains independently usable when git status fails
    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries.map((e: { name: string }) => e.name)).toEqual(['a.txt']);
  });

  it('rejects case-insensitive .git aliases and hides/blocks custom separate-git-dir inside workspace (CWUX1-03)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'custom-git-repo');
    const customGitDir = path.join(repoDir, 'custom-git-meta');
    mkdirSync(repoDir, { recursive: true });
    execFileSync(
      'git',
      ['init', '-b', 'main', `--separate-git-dir=${customGitDir}`],
      { cwd: repoDir, encoding: 'utf8' }
    );
    mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const a = 1;\n');
    symlinkSync(customGitDir, path.join(repoDir, 'sneak-git-link'), 'dir');

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    for (const badGitPath of ['.git', '.GiT', '.GIT', '.GiT/hooks', 'src/.GiT', 'custom-git-meta', 'custom-git-meta/objects']) {
      const res = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree?path=${encodeURIComponent(badGitPath)}`
      });
      expect(res.statusCode, badGitPath).toBe(400);
      expect(res.json().error, badGitPath).toBe('workspace_path_invalid');
    }

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data).toMatchObject({
      totalEntries: 1,
      truncated: false,
      entries: [
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          expandable: true
        }
      ]
    });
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

  it('surfaces symlinks safely, refuses symlink traversal, and rejects mid-inspection alias/root swaps (CWUX1-01 TOCTOU)', async () => {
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
    expect(treeRes.json().data.entries[0]).toMatchObject({
      referenceable: false
    });

    // Subdirectory swapped to symlink mid-readdir fails closed with 400 workspace_symlink_refused
    const nestedSub = path.join(workspace, 'nested');
    mkdirSync(nestedSub, { recursive: true });
    writeFileSync(path.join(nestedSub, 'child.txt'), 'child');
    const nestedSwapMarker = path.join(root, 'nested-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'swap-nested-preload.cjs',
      `const fs = require('node:fs');
const origReaddirSync = fs.readdirSync;
let swapped = false;
fs.readdirSync = function (target, opts) {
  if (!swapped && target === '.' && fs.realpathSync('.') === ${JSON.stringify(nestedSub)}) {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(nestedSwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(nestedSub)}, { recursive: true, force: true });
    fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(nestedSub)}, 'dir');
  }
  return origReaddirSync.call(this, target, opts);
};
`
    );
    const raceNestedRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=nested`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(nestedSwapMarker)).toBe(true);
    expect(raceNestedRes.statusCode).toBe(400);
    expect(raceNestedRes.json().error).toBe('workspace_symlink_refused');
    rmSync(nestedSub, { force: true });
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

    // Swap alias target mid-readdir permanently -> must fail closed with 400 workspace_symlink_refused
    const treeSwapMarker = path.join(root, 'tree-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'swap-alias-tree-preload.cjs',
      `const fs = require('node:fs');
const origReaddirSync = fs.readdirSync;
let swapped = false;
fs.readdirSync = function (target, opts) {
  if (!swapped && target === '.' && fs.realpathSync('.') === ${JSON.stringify(workspace)}) {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(treeSwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(workspaceAlias)}, { force: true });
    fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(workspaceAlias)}, 'dir');
  }
  return origReaddirSync.call(this, target, opts);
};
`
    );
    const raceTreeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${aliasChat.chatId}/workspace/tree`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(treeSwapMarker)).toBe(true);
    expect(raceTreeRes.statusCode).toBe(400);
    expect(raceTreeRes.json().error).toBe('workspace_symlink_refused');

    // On /workspace summary, swapping alias mid-git-probe returns unavailable / not_a_directory
    rmSync(workspaceAlias, { force: true });
    symlinkSync(workspace, workspaceAlias, 'dir');
    const summarySwapMarker = path.join(root, 'summary-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'swap-alias-summary-preload.cjs',
      `const cp = require('node:child_process');
const fs = require('node:fs');
const origExecFileSync = cp.execFileSync;
let swapped = false;
cp.execFileSync = function (file, args, options) {
  if (!swapped && file === 'git') {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(summarySwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(workspaceAlias)}, { force: true });
    fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(workspaceAlias)}, 'dir');
  }
  return origExecFileSync.call(this, file, args, options);
};
`
    );
    const raceWsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${aliasChat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(summarySwapMarker)).toBe(true);
    expect(raceWsRes.statusCode).toBe(200);
    expect(raceWsRes.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'not_a_directory',
      isGitRepo: false,
      git: null
    });
  });

  it('rejects invalid paths, query overrides, invalid UUIDs, missing chats, non-loopback requests, and HEAD', async () => {
    const root = createTempDir();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: workspace });

    const cwdOverride = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace?cwd=/etc`
    });
    expect(cwdOverride.statusCode).toBe(400);
    expect(cwdOverride.json().error).toBe('invalid_request');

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

    for (const badPath of ['../secret', '/etc', '.git', '.GiT', '.git/hooks', 'sub/.git', 'a//b', 'a\\b', '.']) {
      const res = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree?path=${encodeURIComponent(badPath)}`
      });
      expect(res.statusCode, badPath).toBe(400);
      expect(res.json().error, badPath).toBe('workspace_path_invalid');
    }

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

  it('enforces pinned SIDERA_PROJECT_ROOT + defaultWorkspaceDirectory authorization (CWUX1-01 / Unverified-2)', async () => {
    const root = createTempDir();
    const dataDir = path.join(root, 'data');
    const approvedDir = path.join(root, 'approved');
    const outsideDir = path.join(root, 'outside-git');
    mkdirSync(approvedDir, { recursive: true });
    writeFileSync(path.join(approvedDir, 'allowed.ts'), 'export const ok = 1;\n');
    initGitRepo(outsideDir, 'secret-branch');
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');

    const { app, roleId } = await createTestApp(dataDir, {
      projectRoots: [approvedDir]
    });
    const defaultWorkspaceDir = path.join(dataDir, 'chat-workspace');
    writeFileSync(path.join(defaultWorkspaceDir, 'internal.txt'), 'internal\n');

    const allowedChat = await app.modules.chat.service.create({
      roleId,
      directory: approvedDir
    });
    const defaultChat = await app.modules.chat.service.create({
      roleId,
      directory: defaultWorkspaceDir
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

    // Explicit defaultWorkspaceDirectory remains authorized alongside SIDERA_PROJECT_ROOT (matches W10)
    const defaultWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${defaultChat.chatId}/workspace`
    });
    expect(defaultWs.statusCode).toBe(200);
    expect(defaultWs.json().data).toMatchObject({
      status: 'ready',
      projectContextAuthorized: true
    });
    const defaultTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${defaultChat.chatId}/workspace/tree`
    });
    expect(defaultTree.statusCode).toBe(200);
    expect(defaultTree.json().data.entries).toEqual([
      {
        name: 'internal.txt',
        path: 'internal.txt',
        kind: 'file',
        sizeBytes: 9,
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
      message: 'Current chat directory is outside configured SIDERA_PROJECT_ROOT.'
    });

    // Replacing an authorized root with a symlink at runtime invalidates authorization immediately
    const replacement = path.join(root, 'replacement');
    mkdirSync(replacement, { recursive: true });
    renameSync(approvedDir, path.join(root, 'approved-old'));
    symlinkSync(replacement, approvedDir, 'dir');
    const replacedWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${allowedChat.chatId}/workspace`
    });
    expect(replacedWs.statusCode).toBe(200);
    expect(replacedWs.json().data).toMatchObject({
      status: 'unauthorized',
      reasonCode: 'project_not_authorized',
      projectContextAuthorized: false,
      git: null
    });
    const replacedTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${allowedChat.chatId}/workspace/tree`
    });
    expect(replacedTree.statusCode).toBe(403);
    expect(replacedTree.json().error).toBe('project_not_authorized');
  });

  it('computes totalEntries & truncated from the filtered snapshot even when an entry disappears with ENOENT during lstat (CWUX1-07), and handles missing/replaced/root directories', async () => {
    const root = createTempDir();
    const bigDir = path.join(root, 'big-dir');
    mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 500; i += 1) {
      writeFileSync(path.join(bigDir, `file-${String(i).padStart(3, '0')}.txt`), '');
    }
    writeFileSync(path.join(bigDir, 'vanishing-file.txt'), '');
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

    // Simulate 1 of 502 enumerated entries disappearing concurrently between readdir and lstat
    const vanishingPreload = writePreloadScript(
      root,
      'vanishing-lstat-preload.cjs',
      `const fs = require('node:fs');
const origLstatSync = fs.lstatSync;
fs.lstatSync = function (target, opts) {
  if (target === 'vanishing-file.txt') {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }
  return origLstatSync.call(this, target, opts);
};
`
    );
    workerTestHarness.preloadPath = vanishingPreload;
    const bigTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${bigChat.chatId}/workspace/tree`
    });
    workerTestHarness.preloadPath = undefined;
    expect(bigTree.statusCode).toBe(200);
    const treeData = bigTree.json().data;
    expect(treeData.totalEntries).toBe(502);
    expect(treeData.truncated).toBe(true);
    expect(treeData.entries).toHaveLength(500);
    expect(treeData.entries[0]).toMatchObject({
      name: 'z-last-folder',
      kind: 'directory'
    });

    // Exact 501 snapshot where 1 disappears with ENOENT -> totalEntries=501, truncated=true, entries=500
    rmSync(path.join(bigDir, 'z-last-folder'), { recursive: true, force: true });
    workerTestHarness.preloadPath = vanishingPreload;
    const boundaryTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${bigChat.chatId}/workspace/tree`
    });
    workerTestHarness.preloadPath = undefined;
    expect(boundaryTree.statusCode).toBe(200);
    expect(boundaryTree.json().data.totalEntries).toBe(501);
    expect(boundaryTree.json().data.truncated).toBe(true);
    expect(boundaryTree.json().data.entries).toHaveLength(500);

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
      statusAvailable: true,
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
      expect(data.git.statusAvailable).toBe(true);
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

  it('pins OS kernel cwd (.) inside isolated worker against swap-and-restore decoyDir races and maps Linux ENOTDIR-on-symlink to workspace_symlink_refused (CWUX1-01 / CWUX1-10)', async () => {
    const root = createTempDir();
    const realDir = path.join(root, 'real-dir');
    const decoyDir = path.join(root, 'decoy-dir');
    const outsideDir = path.join(root, 'outside-dir');
    mkdirSync(realDir, { recursive: true });
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(realDir, 'real-only.txt'), 'real\n');
    writeFileSync(path.join(decoyDir, 'decoy-only.txt'), 'decoy\n');
    symlinkSync(outsideDir, path.join(realDir, 'escape_dir_link'), 'dir');

    const treeAlias = path.join(root, 'tree-alias');
    symlinkSync(realDir, treeAlias, 'dir');

    const realRepo = path.join(root, 'real-repo');
    const decoyRepo = path.join(root, 'decoy-repo');
    initGitRepo(realRepo, 'real-branch');
    writeFileSync(path.join(realRepo, 'real-file.txt'), 'v1\n');
    runGit(realRepo, ['add', '.']);
    runGit(realRepo, ['commit', '-m', 'real init']);
    writeFileSync(path.join(realRepo, 'real-file.txt'), 'v2\n');

    initGitRepo(decoyRepo, 'decoy-branch');
    writeFileSync(path.join(decoyRepo, 'base.txt'), 'd\n');
    runGit(decoyRepo, ['add', '.']);
    runGit(decoyRepo, ['commit', '-m', 'decoy init']);
    writeFileSync(path.join(decoyRepo, 'decoy-file.txt'), 'decoy\n');

    const repoAlias = path.join(root, 'repo-alias');
    symlinkSync(realRepo, repoAlias, 'dir');

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const treeChat = await app.modules.chat.service.create({ roleId, directory: treeAlias });
    const repoChat = await app.modules.chat.service.create({ roleId, directory: repoAlias });

    // 1. Tree read swaps treeAlias -> decoyDir right before readdirSync('.') and restores before return
    const treeSwapMarker = path.join(root, 'tree-restore-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'decoy-tree-preload.cjs',
      `const fs = require('node:fs');
const origReaddirSync = fs.readdirSync;
let swapped = false;
fs.readdirSync = function (target, opts) {
  if (!swapped && target === '.' && fs.realpathSync('.') === ${JSON.stringify(realDir)}) {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(treeSwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(treeAlias)}, { force: true });
    fs.symlinkSync(${JSON.stringify(decoyDir)}, ${JSON.stringify(treeAlias)}, 'dir');
    try {
      return origReaddirSync.call(this, target, opts);
    } finally {
      fs.rmSync(${JSON.stringify(treeAlias)}, { force: true });
      fs.symlinkSync(${JSON.stringify(realDir)}, ${JSON.stringify(treeAlias)}, 'dir');
    }
  }
  return origReaddirSync.call(this, target, opts);
};
`
    );
    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${treeChat.chatId}/workspace/tree`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(treeSwapMarker)).toBe(true);
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries.map((e: { name: string }) => e.name)).toEqual([
      'real-only.txt',
      'escape_dir_link'
    ].sort((a, b) => a.localeCompare(b)));
    expect(JSON.stringify(treeRes.body)).not.toContain('decoy-only.txt');

    // 2. Summary read swaps repoAlias -> decoyRepo right before git status and restores before return
    const repoSwapMarker = path.join(root, 'repo-restore-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'decoy-summary-preload.cjs',
      `const cp = require('node:child_process');
const fs = require('node:fs');
const origExecFileSync = cp.execFileSync;
let swapped = false;
cp.execFileSync = function (file, args, options) {
  if (!swapped && file === 'git' && Array.isArray(args) && args.includes('status')) {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(repoSwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(repoAlias)}, { force: true });
    fs.symlinkSync(${JSON.stringify(decoyRepo)}, ${JSON.stringify(repoAlias)}, 'dir');
    try {
      return origExecFileSync.call(this, file, args, options);
    } finally {
      fs.rmSync(${JSON.stringify(repoAlias)}, { force: true });
      fs.symlinkSync(${JSON.stringify(realRepo)}, ${JSON.stringify(repoAlias)}, 'dir');
    }
  }
  return origExecFileSync.call(this, file, args, options);
};
`
    );
    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${repoChat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(repoSwapMarker)).toBe(true);
    expect(wsRes.statusCode).toBe(200);
    expect(wsRes.json().data.git).toMatchObject({
      branch: 'real-branch',
      statusAvailable: true,
      changedFiles: [{ path: 'real-file.txt', status: 'modified', staged: false, unstaged: true }]
    });
    expect(JSON.stringify(wsRes.body)).not.toContain('decoy-branch');
    expect(JSON.stringify(wsRes.body)).not.toContain('decoy-file.txt');

    // 3. Simulate Linux open(O_DIRECTORY | O_NOFOLLOW) throwing ENOTDIR on a trailing symlink -> 400 workspace_symlink_refused
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'linux-enotdir-symlink-preload.cjs',
      `const fs = require('node:fs');
const origLstatSync = fs.lstatSync;
const origOpenSync = fs.openSync;
let fakedInitialLstat = false;
fs.lstatSync = function (target, opts) {
  if (!fakedInitialLstat && target === 'escape_dir_link') {
    fakedInitialLstat = true;
    return { isSymbolicLink: () => false, isDirectory: () => true };
  }
  return origLstatSync.call(this, target, opts);
};
fs.openSync = function (target, flags, mode) {
  if (target === 'escape_dir_link' && (flags & fs.constants.O_DIRECTORY) !== 0) {
    throw Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' });
  }
  return origOpenSync.call(this, target, flags, mode);
};
`
    );
    const linuxEnotdirRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${treeChat.chatId}/workspace/tree?path=escape_dir_link`
    });
    workerTestHarness.preloadPath = undefined;
    expect(linuxEnotdirRes.statusCode).toBe(400);
    expect(linuxEnotdirRes.json().error).toBe('workspace_symlink_refused');
  });

  it('blocks submodule hooks/filters and resists concurrent .git/config injection after pre-read via immutable safeGitDir (CWUX1-02)', async () => {
    const root = createTempDir();
    const subSource = path.join(root, 'sub-source');
    const parentRepo = path.join(root, 'parent-repo');

    const subFsMarker = path.join(root, 'sub-fsmon.ran');
    const subFilterMarker = path.join(root, 'sub-filter.ran');
    const lateFsMarker = path.join(root, 'late-fsmon.ran');
    const lateFilterMarker = path.join(root, 'late-filter.ran');

    const subFsScript = path.join(root, 'sub-fs.sh');
    const subFilterScript = path.join(root, 'sub-filter.sh');
    const lateFsScript = path.join(root, 'late-fs.sh');
    const lateFilterScript = path.join(root, 'late-filter.sh');

    writeFileSync(subFsScript, `#!/bin/sh\ntouch "${subFsMarker}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(subFilterScript, `#!/bin/sh\ntouch "${subFilterMarker}"\ncat\n`, { mode: 0o755 });
    writeFileSync(lateFsScript, `#!/bin/sh\ntouch "${lateFsMarker}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(lateFilterScript, `#!/bin/sh\ntouch "${lateFilterMarker}"\ncat\n`, { mode: 0o755 });

    initGitRepo(subSource, 'main');
    writeFileSync(path.join(subSource, '.gitattributes'), '*.txt filter=subevil\n');
    writeFileSync(path.join(subSource, 'sub.txt'), 'aaaa\n');
    runGit(subSource, ['add', '.']);
    runGit(subSource, ['commit', '-m', 'sub init']);

    initGitRepo(parentRepo, 'main');
    writeFileSync(path.join(parentRepo, '.gitattributes'), '*.txt filter=lateevil\n');
    writeFileSync(path.join(parentRepo, 'parent.txt'), '1111\n');
    runGit(parentRepo, ['add', '.']);
    runGit(parentRepo, ['commit', '-m', 'parent init']);
    runGit(parentRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor/sub']);
    runGit(parentRepo, ['commit', '-m', 'add submodule']);

    // Configure submodule local fsmonitor + filter and dirty submodule file
    const subCheckout = path.join(parentRepo, 'vendor', 'sub');
    runGit(subCheckout, ['config', 'core.fsmonitor', subFsScript]);
    runGit(subCheckout, ['config', 'filter.subevil.clean', subFilterScript]);
    runGit(subCheckout, ['config', 'filter.subevil.required', 'true']);
    const futureTime = new Date(Date.now() + 10_000);
    writeFileSync(path.join(subCheckout, 'sub.txt'), 'bbbb\n');
    utimesSync(path.join(subCheckout, 'sub.txt'), futureTime, futureTime);

    // Dirty parent file with same byte length & bumped mtime
    writeFileSync(path.join(parentRepo, 'parent.txt'), '2222\n');
    utimesSync(path.join(parentRepo, 'parent.txt'), futureTime, futureTime);

    const parentConfigPath = path.join(parentRepo, '.git', 'config');
    const injectedMarker = path.join(root, 'injected-after-preread.flag');
    const binDir = path.join(root, 'bin-concurrent-inject');
    writeGitWrapperScript(
      binDir,
      `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
if (args.includes('config') && !fs.existsSync(${JSON.stringify(injectedMarker)})) {
  fs.writeFileSync(${JSON.stringify(injectedMarker)}, '1');
  fs.appendFileSync(
    ${JSON.stringify(parentConfigPath)},
    '\\n[filter "lateevil"]\\n\\tclean = ${lateFilterScript}\\n\\trequired = true\\n[core]\\n\\tfsmonitor = ${lateFsScript}\\n'
  );
}
process.exit(res.status ?? 1);`
    );

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: parentRepo });

    const res = await withPrependedPath(binDir, () =>
      app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      })
    );
    expect(res.statusCode).toBe(200);
    expect(existsSync(injectedMarker)).toBe(true);
    expect(existsSync(subFsMarker)).toBe(false);
    expect(existsSync(subFilterMarker)).toBe(false);
    expect(existsSync(lateFsMarker)).toBe(false);
    expect(existsSync(lateFilterMarker)).toBe(false);
    expect(res.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        statusAvailable: true,
        dirtySummary: { modified: 1, total: 1 },
        changedFiles: [
          { path: 'parent.txt', status: 'modified', staged: false, unstaged: true }
        ]
      }
    });
  });

  it('remains compatible with Git < 2.45 that rejects --no-lazy-fetch CLI flag (CWUX1-08)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'git244-repo');
    const customGitDir = path.join(repoDir, 'custom-meta');
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', `--separate-git-dir=${customGitDir}`], {
      cwd: repoDir,
      encoding: 'utf8'
    });
    runGit(repoDir, ['config', 'user.email', 'cwux1@example.com']);
    runGit(repoDir, ['config', 'user.name', 'CWUX1 Test']);
    writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n');
    runGit(repoDir, ['add', 'tracked.txt']);
    runGit(repoDir, ['commit', '-m', 'init']);
    writeFileSync(path.join(customGitDir, 'info', 'exclude'), 'custom-meta/\n');
    writeFileSync(path.join(repoDir, 'untracked.txt'), 'u\n');

    const binDir = path.join(root, 'bin-git244');
    writeGitWrapperScript(
      binDir,
      `const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--no-lazy-fetch')) {
  process.stderr.write("error: unknown option \\\`no-lazy-fetch'\\n");
  process.exit(129);
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const { wsRes, treeRes } = await withPrependedPath(binDir, async () => ({
      wsRes: await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      }),
      treeRes: await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree`
      })
    }));

    expect(wsRes.statusCode).toBe(200);
    expect(wsRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        statusAvailable: true,
        dirtySummary: { untracked: 1, total: 1 },
        changedFiles: [{ path: 'untracked.txt', status: 'untracked' }]
      }
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries.map((e: { name: string }) => e.name)).toEqual([
      'tracked.txt',
      'untracked.txt'
    ]);
  });

  it('preserves literal newlines in single-flag rev-parse paths and fails closed with 503 workspace_git_check_failed on abnormal git check errors (CWUX1-03)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'newline-git-repo');
    const nestedDir = path.join(repoDir, 'nested');
    const customNewlineGitDir = path.join(nestedDir, 'custom\ngitdir');
    mkdirSync(nestedDir, { recursive: true });
    execFileSync(
      'git',
      ['init', '-b', 'main', `--separate-git-dir=${customNewlineGitDir}`],
      { cwd: repoDir, encoding: 'utf8' }
    );
    runGit(repoDir, ['config', 'user.email', 'cwux1@example.com']);
    runGit(repoDir, ['config', 'user.name', 'CWUX1 Test']);
    writeFileSync(path.join(nestedDir, 'ok.txt'), 'ok\n');
    runGit(repoDir, ['add', 'nested/ok.txt']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(wsRes.statusCode).toBe(200);
    expect(wsRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: { branch: 'main', statusAvailable: true }
    });

    const nestedTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=nested`
    });
    expect(nestedTree.statusCode).toBe(200);
    expect(nestedTree.json().data.entries.map((e: { name: string }) => e.name)).toEqual(['ok.txt']);

    const directNewlineGitDir = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=${encodeURIComponent('nested/custom\ngitdir')}`
    });
    expect(directNewlineGitDir.statusCode).toBe(400);
    expect(directNewlineGitDir.json().error).toBe('workspace_path_invalid');

    const binFailDir = path.join(root, 'bin-revparse-fail');
    writeGitWrapperScript(
      binFailDir,
      `const args = process.argv.slice(2);
if (args.includes('rev-parse')) {
  process.stderr.write('fatal: permission denied reading git metadata\\n');
  process.exit(128);
}
process.exit(1);`
    );

    const failClosedTree = await withPrependedPath(binFailDir, () =>
      app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace/tree`
      })
    );
    expect(failClosedTree.statusCode).toBe(503);
    expect(failClosedTree.json().error).toBe('workspace_git_check_failed');
  });

  it('resolves exact branch name when a same-named tag exists on fallback and does not misreport detached=true on symbolic-ref failure (CWUX1-05)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'tag-collision-repo');
    initGitRepo(repoDir, 'release');
    writeFileSync(path.join(repoDir, 'a.txt'), 'release\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'v1']);
    runGit(repoDir, ['tag', 'release']);
    const expectedShortSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim().slice(0, 8);

    const binStatusFail = path.join(root, 'bin-status-fail');
    writeGitWrapperScript(
      binStatusFail,
      `const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('status')) {
  process.stderr.write('fatal: simulated status failure\\n');
  process.exit(1);
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const binSymrefFail = path.join(root, 'bin-symref-fail');
    writeGitWrapperScript(
      binSymrefFail,
      `const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('status') || args.includes('symbolic-ref')) {
  process.stderr.write('fatal: unexpected git probe error\\n');
  process.exit(128);
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const fallbackRes = await withPrependedPath(binStatusFail, () =>
      app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      })
    );
    expect(fallbackRes.statusCode).toBe(200);
    expect(fallbackRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'release',
        detached: false,
        headShortSha: expectedShortSha,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed'
      }
    });

    const symrefFailRes = await withPrependedPath(binSymrefFail, () =>
      app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      })
    );
    expect(symrefFailRes.statusCode).toBe(200);
    expect(symrefFailRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: null,
        detached: false,
        headShortSha: null,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed'
      }
    });
  });

  it('sets expandable=false and referenceable=false on workspace tree entries with literal backslashes (CWUX1-11)', async () => {
    const root = createTempDir();
    const projectDir = path.join(root, 'project');
    mkdirSync(path.join(projectDir, 'gooddir'), { recursive: true });
    mkdirSync(path.join(projectDir, 'bad\\dir'), { recursive: true });
    writeFileSync(path.join(projectDir, 'good.txt'), 'ok\n');
    writeFileSync(path.join(projectDir, 'bad\\file.txt'), 'bad\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'), {
      projectRoots: [projectDir]
    });
    const chat = await app.modules.chat.service.create({ roleId, directory: projectDir });

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries).toEqual([
      {
        name: 'bad\\dir',
        path: 'bad\\dir',
        kind: 'directory',
        sizeBytes: null,
        expandable: false,
        ignoredOrHeavy: false,
        referenceable: false
      },
      {
        name: 'gooddir',
        path: 'gooddir',
        kind: 'directory',
        sizeBytes: null,
        expandable: true,
        ignoredOrHeavy: false,
        referenceable: false
      },
      {
        name: 'bad\\file.txt',
        path: 'bad\\file.txt',
        kind: 'file',
        sizeBytes: 4,
        expandable: false,
        ignoredOrHeavy: false,
        referenceable: false
      },
      {
        name: 'good.txt',
        path: 'good.txt',
        kind: 'file',
        sizeBytes: 3,
        expandable: false,
        ignoredOrHeavy: false,
        referenceable: true
      }
    ]);
  });

  it('binds authorized subdirectories via symlink-free ancestor descent and downgrades statusAvailable when GIT_WORK_TREE exceeds projectRoots or changes identity (CWUX1-01)', async () => {
    const root = createTempDir();

    // 1. Authorized ancestor descent & out-of-scope GIT_WORK_TREE downgrade
    const repoRoot = path.join(root, 'monorepo');
    const subDir = path.join(repoRoot, 'packages', 'sub');
    initGitRepo(repoRoot, 'main');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(path.join(repoRoot, 'root-secret.txt'), 'secret\n');
    writeFileSync(path.join(subDir, 'sub.txt'), 'sub\n');
    runGit(repoRoot, ['add', '.']);
    runGit(repoRoot, ['commit', '-m', 'init']);
    writeFileSync(path.join(subDir, 'sub.txt'), 'sub-dirty\n');

    const { app: ancestorApp, roleId: ancestorRoleId } = await createTestApp(
      path.join(root, 'data-ancestor'),
      { projectRoots: [repoRoot] }
    );
    const { app: subOnlyApp, roleId: subOnlyRoleId } = await createTestApp(
      path.join(root, 'data-subonly'),
      { projectRoots: [subDir] }
    );

    const ancestorSubChat = await ancestorApp.modules.chat.service.create({
      roleId: ancestorRoleId,
      directory: subDir
    });
    const ancestorWs = await ancestorApp.app.inject({
      method: 'GET',
      url: `/api/chats/${ancestorSubChat.chatId}/workspace`
    });
    expect(ancestorWs.statusCode).toBe(200);
    expect(ancestorWs.json().data).toMatchObject({
      status: 'ready',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'main',
        worktreeRoot: repoRoot,
        statusAvailable: true,
        dirtySummary: { modified: 1, total: 1 },
        changedFiles: [{ path: 'sub.txt', status: 'modified' }]
      }
    });
    const ancestorTree = await ancestorApp.app.inject({
      method: 'GET',
      url: `/api/chats/${ancestorSubChat.chatId}/workspace/tree`
    });
    expect(ancestorTree.statusCode).toBe(200);
    expect(ancestorTree.json().data.entries[0]).toMatchObject({
      name: 'sub.txt',
      referenceable: true
    });

    // Only subDir is authorized in projectRoots (repoRoot sits outside) -> statusAvailable: false, 0 out-of-scope git status
    const subOnlyChat = await subOnlyApp.modules.chat.service.create({
      roleId: subOnlyRoleId,
      directory: subDir
    });
    const outOfScopeStatusMarker = path.join(root, 'out-of-scope-status.ran');
    const binStatusSpy = path.join(root, 'bin-status-spy');
    writeGitWrapperScript(
      binStatusSpy,
      `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('status')) {
  fs.writeFileSync(${JSON.stringify(outOfScopeStatusMarker)}, '1');
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const subOnlyWs = await withPrependedPath(binStatusSpy, () =>
      subOnlyApp.app.inject({
        method: 'GET',
        url: `/api/chats/${subOnlyChat.chatId}/workspace`
      })
    );
    expect(existsSync(outOfScopeStatusMarker)).toBe(false);
    expect(subOnlyWs.statusCode).toBe(200);
    expect(subOnlyWs.json().data).toMatchObject({
      status: 'ready',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'main',
        detached: false,
        worktreeRoot: repoRoot,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed',
        dirtySummary: { total: 0 },
        changedFiles: []
      }
    });

    // 2. Identity of realWorktreeRoot changes during git status -> discard status output and return statusAvailable: false
    const worktreeSwapMarker = path.join(root, 'worktree-post-stat-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'worktree-post-status-mismatch.cjs',
      `const cp = require('node:child_process');
const fs = require('node:fs');
const origExecFileSync = cp.execFileSync;
const origStatSync = fs.statSync;
let statusCompleted = false;
let fakedOnce = false;
cp.execFileSync = function (file, args, options) {
  const out = origExecFileSync.call(this, file, args, options);
  if (file === 'git' && Array.isArray(args) && args.includes('status')) {
    statusCompleted = true;
  }
  return out;
};
fs.statSync = function (target, opts) {
  const st = origStatSync.call(this, target, opts);
  if (statusCompleted && !fakedOnce && target === ${JSON.stringify(repoRoot)}) {
    fakedOnce = true;
    fs.writeFileSync(${JSON.stringify(worktreeSwapMarker)}, '1');
    return { dev: st.dev, ino: st.ino + 999999, isDirectory: () => true };
  }
  return st;
};
`
    );
    const worktreeRaceWs = await ancestorApp.app.inject({
      method: 'GET',
      url: `/api/chats/${ancestorSubChat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(worktreeSwapMarker)).toBe(true);
    expect(worktreeRaceWs.statusCode).toBe(200);
    expect(worktreeRaceWs.json().data).toMatchObject({
      status: 'ready',
      projectContextAuthorized: true,
      isGitRepo: true,
      git: {
        branch: 'main',
        worktreeRoot: repoRoot,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed',
        dirtySummary: { total: 0 },
        changedFiles: []
      }
    });

    // 3. When intermediate ancestor becomes a symlink before descent under enforce mode -> 403 / unauthorized
    const outsidePackages = path.join(root, 'outside-packages');
    mkdirSync(outsidePackages, { recursive: true });
    const descendSwapMarker = path.join(root, 'ancestor-descend-swapped.flag');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'ancestor-descent-swap.cjs',
      `const fs = require('node:fs');
const path = require('node:path');
const origOpenSync = fs.openSync;
let swapped = false;
fs.openSync = function (target, flags, mode) {
  if (!swapped && target === 'packages' && fs.realpathSync('.') === ${JSON.stringify(repoRoot)}) {
    swapped = true;
    fs.writeFileSync(${JSON.stringify(descendSwapMarker)}, '1');
    fs.rmSync(${JSON.stringify(path.join(repoRoot, 'packages'))}, { recursive: true, force: true });
    fs.symlinkSync(${JSON.stringify(outsidePackages)}, ${JSON.stringify(path.join(repoRoot, 'packages'))}, 'dir');
  }
  return origOpenSync.call(this, target, flags, mode);
};
`
    );
    const swappedAncestorTree = await ancestorApp.app.inject({
      method: 'GET',
      url: `/api/chats/${ancestorSubChat.chatId}/workspace/tree`
    });
    workerTestHarness.preloadPath = undefined;
    expect(existsSync(descendSwapMarker)).toBe(true);
    expect(swappedAncestorTree.statusCode).toBe(403);
    expect(swappedAncestorTree.json().error).toBe('project_not_authorized');
  });

  it('refuses git status when git version < 2.36.0 to prevent legacy core.fsmonitor=false hook execution (CWUX1-02)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'legacy-git-repo');
    initGitRepo(repoDir, 'legacy-branch');
    writeFileSync(path.join(repoDir, 'file.txt'), 'v1\n');
    runGit(repoDir, ['add', 'file.txt']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const hookOrStatusMarker = path.join(root, 'legacy-status-or-hook.ran');
    const binDir = path.join(root, 'bin-git235');
    mkdirSync(binDir, { recursive: true });
    // Hook named 'false' on PATH if legacy Git or wrapper ever tried invoking it
    writeFileSync(
      path.join(binDir, 'false'),
      `#!/bin/sh\ntouch "${hookOrStatusMarker}"\nexit 0\n`,
      { mode: 0o755 }
    );
    writeGitWrapperScript(
      binDir,
      `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('core.fsmonitor=false') || args.includes('status')) {
  fs.writeFileSync(${JSON.stringify(hookOrStatusMarker)}, '1');
  process.exit(1);
}
if (args.includes('--version')) {
  process.stdout.write('git version 2.35.1\\n');
  process.exit(0);
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const res = await withPrependedPath(binDir, () =>
      app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      })
    );
    expect(res.statusCode).toBe(200);
    expect(existsSync(hookOrStatusMarker)).toBe(false);
    expect(res.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'legacy-branch',
        detached: false,
        worktreeRoot: repoDir,
        repoRoot: repoDir,
        statusAvailable: false,
        statusReasonCode: 'git_status_failed',
        dirtySummary: { total: 0 },
        changedFiles: []
      }
    });
  });

  it('forces LC_ALL=C / LANG=C against translated locales and preserves trailing CR in POSIX directory names (CWUX1-03)', async () => {
    const root = createTempDir();
    const plainDir = path.join(root, 'non-git-locale');
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(path.join(plainDir, 'plain.txt'), 'hello\n');

    const crRepoDir = path.join(root, 'repo-cr\r');
    initGitRepo(crRepoDir, 'cr-branch');
    writeFileSync(path.join(crRepoDir, 'file.txt'), 'v1\n');
    runGit(crRepoDir, ['add', 'file.txt']);
    runGit(crRepoDir, ['commit', '-m', 'cr init']);
    writeFileSync(path.join(crRepoDir, 'file.txt'), 'v2\n');

    const binLocaleDir = path.join(root, 'bin-locale-check');
    const badLocaleMarker = path.join(root, 'non-c-locale.seen');
    writeGitWrapperScript(
      binLocaleDir,
      `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.LC_ALL !== 'C' || process.env.LANG !== 'C' || process.env.LANGUAGE !== undefined) {
  fs.writeFileSync(${JSON.stringify(badLocaleMarker)}, JSON.stringify({
    LC_ALL: process.env.LC_ALL,
    LANG: process.env.LANG,
    LANGUAGE: process.env.LANGUAGE
  }));
  process.stderr.write('fatal: 不是 git 仓库（或者任何父目录）：.git\\n');
  process.exit(128);
}
const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);`
    );

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const plainChat = await app.modules.chat.service.create({ roleId, directory: plainDir });
    const crChat = await app.modules.chat.service.create({ roleId, directory: crRepoDir });

    const prevLcAll = process.env.LC_ALL;
    const prevLang = process.env.LANG;
    const prevLanguage = process.env.LANGUAGE;
    process.env.LC_ALL = 'zh_CN.UTF-8';
    process.env.LANG = 'zh_CN.UTF-8';
    process.env.LANGUAGE = 'zh_CN';

    try {
      const { plainWs, plainTree } = await withPrependedPath(binLocaleDir, async () => ({
        plainWs: await app.app.inject({
          method: 'GET',
          url: `/api/chats/${plainChat.chatId}/workspace`
        }),
        plainTree: await app.app.inject({
          method: 'GET',
          url: `/api/chats/${plainChat.chatId}/workspace/tree`
        })
      }));
      expect(existsSync(badLocaleMarker)).toBe(false);
      expect(plainWs.statusCode).toBe(200);
      expect(plainWs.json().data).toMatchObject({ status: 'ready', isGitRepo: false, git: null });
      expect(plainTree.statusCode).toBe(200);
      expect(plainTree.json().data.entries.map((e: { name: string }) => e.name)).toEqual(['plain.txt']);
    } finally {
      if (prevLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLcAll;
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
    }

    const crWs = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${crChat.chatId}/workspace`
    });
    expect(crWs.statusCode).toBe(200);
    expect(crWs.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'cr-branch',
        worktreeRoot: crRepoDir,
        statusAvailable: true,
        dirtySummary: { modified: 1, total: 1 }
      }
    });
    const crTree = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${crChat.chatId}/workspace/tree`
    });
    expect(crTree.statusCode).toBe(200);
    expect(crTree.json().data.entries.map((e: { name: string }) => e.name)).toEqual(['file.txt']);
  });

  it('reaps worker process group and scratch dirs on SIGKILL timeout and prepareSafeGitDir failures (CWUX1-13)', async () => {
    const root = createTempDir();
    const isolatedTmp = path.join(root, 'tmp-isolated');
    mkdirSync(isolatedTmp, { recursive: true });

    const repoDir = path.join(root, 'hang-repo');
    initGitRepo(repoDir, 'main');
    writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
    runGit(repoDir, ['add', 'a.txt']);
    runGit(repoDir, ['commit', '-m', 'init']);

    const { app, roleId } = await createTestApp(path.join(root, 'data'));
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmp;

    try {
      // 1. Mid-initialization failure inside prepareSafeGitDir cleans up safeGitDir cleanly
      workerTestHarness.preloadPath = writePreloadScript(
        root,
        'prepare-safe-git-fail.cjs',
        `const fs = require('node:fs');
const origSymlinkSync = fs.symlinkSync;
fs.symlinkSync = function (target, p, type) {
  if (String(p).includes('cwux-safe-git-')) {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }
  return origSymlinkSync.call(this, target, p, type);
};
`
      );
      const partialFailRes = await app.app.inject({
        method: 'GET',
        url: `/api/chats/${chat.chatId}/workspace`
      });
      workerTestHarness.preloadPath = undefined;
      expect(partialFailRes.statusCode).toBe(200);
      expect(partialFailRes.json().data).toMatchObject({
        status: 'ready',
        isGitRepo: true,
        git: { branch: 'main', statusAvailable: false, statusReasonCode: 'git_status_failed' }
      });
      expect(readdirSync(isolatedTmp).filter((n) => n.startsWith('cwux-'))).toEqual([]);

      // 2. Worker timeout SIGKILL kills entire detached process group (including hanging grandchild git) and cleans workerScratchDir
      const grandchildPidFile = path.join(root, 'grandchild-git.pid');
      const scratchSeenFile = path.join(root, 'scratch-seen.txt');
      const binHang = path.join(root, 'bin-hang-git');
      writeGitWrapperScript(
        binHang,
        `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('status')) {
  process.on('SIGTERM', () => {});
  fs.writeFileSync(${JSON.stringify(scratchSeenFile)}, String(process.env.GIT_DIR || ''));
  fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const res = spawnSync(${JSON.stringify(REAL_GIT_BIN)}, args, { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}`
      );

      // Accelerate ONLY the 10_000ms worker watchdog once the grandchild git status PID is recorded
      const realSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        handler: (...a: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (delay === 10_000) {
          let elapsed = 0;
          const poll = (): void => {
            if (existsSync(grandchildPidFile) || elapsed >= 4_000) {
              handler(...args);
              return;
            }
            elapsed += 25;
            realSetTimeout(poll, 25);
          };
          return realSetTimeout(poll, 25) as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(handler as TimerHandler, delay, ...args);
      }) as typeof setTimeout);

      try {
        const timeoutErrRes = await withPrependedPath(binHang, () =>
          app.app.inject({
            method: 'GET',
            url: `/api/chats/${chat.chatId}/workspace`
          })
        );
        expect(timeoutErrRes.statusCode).toBe(500);
      } finally {
        setTimeoutSpy.mockRestore();
      }

      expect(existsSync(grandchildPidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
      expect(grandchildPid).toBeGreaterThan(0);
      expect(readFileSync(scratchSeenFile, 'utf8')).toContain('cwux-worker-');
      expect(() => process.kill(grandchildPid, 0)).toThrow();
      expect(readdirSync(isolatedTmp).filter((n) => n.startsWith('cwux-'))).toEqual([]);
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
    }
  });

  it('computes authoritative single-file referenceable across Git changedFiles and tree entries matching projectRefs eligibility (CWUX2-04)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'authorized-repo');
    const outsideDir = path.join(root, 'outside-symlink-target');
    const symlinkSubTarget = path.join(root, 'symlink-sub-target');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(symlinkSubTarget, { recursive: true });
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret-outside\n');
    writeFileSync(path.join(symlinkSubTarget, 'inside.txt'), 'inside-symlink-dir\n');

    initGitRepo(repoDir, 'main');
    writeFileSync(path.join(repoDir, 'deleted.txt'), 'will be deleted\n');
    writeFileSync(path.join(repoDir, 'ok.txt'), 'base\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    // Mutate workspace entries covering every eligibility boundary
    writeFileSync(path.join(repoDir, 'ok.txt'), 'valid utf-8 text\n');
    writeFileSync(path.join(repoDir, 'exact-256k.txt'), Buffer.alloc(256 * 1024, 0x61));
    writeFileSync(path.join(repoDir, 'over-256k.txt'), Buffer.alloc(256 * 1024 + 1, 0x61));
    writeFileSync(path.join(repoDir, 'nul-binary.bin'), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(path.join(repoDir, 'bad-utf8.bin'), Buffer.from([0xff, 0xfe, 0x80]));
    rmSync(path.join(repoDir, 'deleted.txt'));
    symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repoDir, 'link-file.txt'));
    symlinkSync(symlinkSubTarget, path.join(repoDir, 'link-dir'), 'dir');

    const { app, roleId } = await createTestApp(path.join(root, 'data-auth'), {
      projectRoots: [repoDir]
    });
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    expect(wsRes.statusCode).toBe(200);
    const ws = wsRes.json().data;
    expect(ws.projectContextAuthorized).toBe(true);
    const gitByPath = new Map(
      (ws.git.changedFiles as Array<{ path: string; status: string; referenceable: boolean }>).map(
        (f) => [f.path, f]
      )
    );
    expect(gitByPath.get('ok.txt')).toMatchObject({ status: 'modified', referenceable: true });
    expect(gitByPath.get('exact-256k.txt')).toMatchObject({ status: 'untracked', referenceable: true });
    expect(gitByPath.get('over-256k.txt')).toMatchObject({ status: 'untracked', referenceable: false });
    expect(gitByPath.get('nul-binary.bin')).toMatchObject({ status: 'untracked', referenceable: false });
    expect(gitByPath.get('bad-utf8.bin')).toMatchObject({ status: 'untracked', referenceable: false });
    expect(gitByPath.get('deleted.txt')).toMatchObject({ status: 'deleted', referenceable: false });
    expect(gitByPath.get('link-file.txt')).toMatchObject({ status: 'untracked', referenceable: false });
    if (gitByPath.has('link-dir')) {
      expect(gitByPath.get('link-dir')).toMatchObject({ referenceable: false });
    }
    if (gitByPath.has('link-dir/inside.txt')) {
      expect(gitByPath.get('link-dir/inside.txt')).toMatchObject({ referenceable: false });
    }

    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree`
    });
    expect(treeRes.statusCode).toBe(200);
    const treeByPath = new Map(
      (treeRes.json().data.entries as Array<{ path: string; kind: string; referenceable: boolean }>).map(
        (e) => [e.path, e]
      )
    );
    expect(treeByPath.get('ok.txt')).toMatchObject({ kind: 'file', referenceable: true });
    expect(treeByPath.get('exact-256k.txt')).toMatchObject({ kind: 'file', referenceable: true });
    expect(treeByPath.get('over-256k.txt')).toMatchObject({ kind: 'file', referenceable: false });
    expect(treeByPath.get('nul-binary.bin')).toMatchObject({ kind: 'file', referenceable: false });
    expect(treeByPath.get('bad-utf8.bin')).toMatchObject({ kind: 'file', referenceable: false });
    expect(treeByPath.get('link-file.txt')).toMatchObject({ kind: 'symlink', referenceable: false });
    expect(treeByPath.get('link-dir')).toMatchObject({ kind: 'symlink', referenceable: false });

    // Without SIDERA_PROJECT_ROOT -> all entries and changedFiles must report referenceable=false
    const { app: unauthApp, roleId: unauthRole } = await createTestApp(path.join(root, 'data-unauth'));
    const unauthChat = await unauthApp.modules.chat.service.create({
      roleId: unauthRole,
      directory: repoDir
    });
    const unauthWs = await unauthApp.app.inject({
      method: 'GET',
      url: `/api/chats/${unauthChat.chatId}/workspace`
    });
    expect(unauthWs.statusCode).toBe(200);
    expect(unauthWs.json().data.projectContextAuthorized).toBe(false);
    expect(
      (unauthWs.json().data.git.changedFiles as Array<{ referenceable: boolean }>).every(
        (f) => f.referenceable === false
      )
    ).toBe(true);
    const unauthTree = await unauthApp.app.inject({
      method: 'GET',
      url: `/api/chats/${unauthChat.chatId}/workspace/tree`
    });
    expect(unauthTree.statusCode).toBe(200);
    expect(
      (unauthTree.json().data.entries as Array<{ referenceable: boolean }>).every(
        (e) => e.referenceable === false
      )
    ).toBe(true);
  });

  it('pins every parent directory via stepIntoDirectorySegmentNoFollow and never passes multi-segment paths to file openSync under Linux O_DIRECTORY|O_NOFOLLOW semantics (CWUX2-04)', async () => {
    const root = createTempDir();
    const repoDir = path.join(root, 'repo');
    const outsideDir = path.join(root, 'outside');
    mkdirSync(path.join(repoDir, 'nested', 'good'), { recursive: true });
    mkdirSync(path.join(repoDir, 'nested', 'sub'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'secret.ts'), 'export const outside = true;\n');

    initGitRepo(repoDir, 'main');
    writeFileSync(path.join(repoDir, 'ok.ts'), 'export const ok = 1;\n');
    writeFileSync(path.join(repoDir, 'nested', 'good', 'keep.ts'), 'export const keep = 1;\n');
    writeFileSync(path.join(repoDir, 'nested', 'sub', 'secret.ts'), 'export const secret = 1;\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    // Dirties all three files so porcelain changedFiles includes nested/sub/secret.ts, nested/good/keep.ts, and ok.ts
    writeFileSync(path.join(repoDir, 'ok.ts'), 'export const ok = 2;\n');
    writeFileSync(path.join(repoDir, 'nested', 'good', 'keep.ts'), 'export const keep = 2;\n');
    writeFileSync(path.join(repoDir, 'nested', 'sub', 'secret.ts'), 'export const secret = 2;\n');

    const rootStat = statSync(repoDir);
    const goodStat = statSync(path.join(repoDir, 'nested', 'good'));
    const subPath = path.join(repoDir, 'nested', 'sub');
    const subBackupPath = path.join(root, 'nested-sub-real');
    const openLogPath = path.join(root, 'linux-open-log.ndjson');

    const { app, roleId } = await createTestApp(path.join(root, 'data'), {
      projectRoots: [repoDir]
    });
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'cwux2-04-linux-pin-preload.cjs',
      `const fs = require('node:fs');
const path = require('node:path');
Object.defineProperty(process, 'platform', { value: 'linux' });
const origOpenSync = fs.openSync;
let swappedSub = false;
fs.openSync = function (target, flags, mode) {
  const isDirOpen = (flags & fs.constants.O_DIRECTORY) !== 0;
  if (
    isDirOpen &&
    !swappedSub &&
    target === 'sub' &&
    path.basename(process.cwd()) === 'nested'
  ) {
    swappedSub = true;
    fs.renameSync(${JSON.stringify(subPath)}, ${JSON.stringify(subBackupPath)});
    fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(subPath)}, 'dir');
    throw Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' });
  }
  if (!isDirOpen && typeof target === 'string') {
    const cwdNow = process.cwd();
    const withinRepo = cwdNow === ${JSON.stringify(repoDir)} || cwdNow.startsWith(${JSON.stringify(repoDir)} + path.sep);
    const isInternal = target.includes('.git') || target.includes('cwux-');
    if (withinRepo && !isInternal) {
      const cwdStat = fs.statSync('.');
      fs.appendFileSync(
        ${JSON.stringify(openLogPath)},
        JSON.stringify({
          target,
          hasSlash: target.includes('/'),
          dev: Number(cwdStat.dev),
          ino: Number(cwdStat.ino)
        }) + '\\n'
      );
    }
  }
  return origOpenSync.call(this, target, flags, mode);
};
`
    );

    const wsRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    // Restore nested/sub cleanly before tree check on nested/good
    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace/tree?path=nested/good`
    });
    workerTestHarness.preloadPath = undefined;

    expect(wsRes.statusCode).toBe(200);
    const gitByPath = new Map(
      (wsRes.json().data.git.changedFiles as Array<{ path: string; referenceable: boolean }>).map(
        (f) => [f.path, f]
      )
    );
    expect(gitByPath.get('nested/sub/secret.ts')).toMatchObject({ referenceable: false });
    expect(gitByPath.get('nested/good/keep.ts')).toMatchObject({ referenceable: true });
    expect(gitByPath.get('ok.ts')).toMatchObject({ referenceable: true });

    expect(treeRes.statusCode).toBe(200);
    expect(treeRes.json().data.entries).toEqual([
      expect.objectContaining({ path: 'nested/good/keep.ts', referenceable: true })
    ]);

    const loggedOpens = readFileSync(openLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { target: string; hasSlash: boolean; dev: number; ino: number });
    expect(loggedOpens.length).toBeGreaterThanOrEqual(3);
    expect(loggedOpens.every((entry) => entry.hasSlash === false)).toBe(true);
    expect(loggedOpens.some((entry) => entry.target === 'secret.ts')).toBe(false);
    expect(loggedOpens.filter((entry) => entry.target === 'ok.ts')).toEqual([
      expect.objectContaining({ dev: Number(rootStat.dev), ino: Number(rootStat.ino) })
    ]);
    expect(loggedOpens.filter((entry) => entry.target === 'keep.ts')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dev: Number(goodStat.dev), ino: Number(goodStat.ino) })
      ])
    );
  });

  it('aborts immediately before git rev-list and fails closed when root restoration and repin fail after nested/leaf.ts check (CWUX2-10)', async () => {
    const root = createTempDir('cwux2-10-');
    const remoteDir = path.join(root, 'remote.git');
    const repoDir = path.join(root, 'repo');
    initGitRepo(remoteDir, 'main');
    runGit(remoteDir, ['config', '--bool', 'core.bare', 'true']);

    initGitRepo(repoDir, 'main');
    mkdirSync(path.join(repoDir, 'nested'), { recursive: true });
    writeFileSync(path.join(repoDir, 'nested', 'leaf.ts'), 'export const leaf = 1;\n');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'initial']);
    runGit(repoDir, ['remote', 'add', 'origin', remoteDir]);
    runGit(repoDir, ['push', '-u', 'origin', 'main']);

    // Create a clean dirty modification inside nested/leaf.ts; HEAD matches origin/main (ahead=0, behind=0)
    // so rev-list --left-right --count HEAD...refs/remotes/origin/main runs unless aborted by rootInvalidated.
    writeFileSync(path.join(repoDir, 'nested', 'leaf.ts'), 'export const leaf = 2;\n');

    const { app, roleId } = await createTestApp(path.join(root, 'data'), {
      projectRoots: [repoDir]
    });
    const chat = await app.modules.chat.service.create({ roleId, directory: repoDir });

    const controlGitLogPath = path.join(root, 'control-git.ndjson');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'cwux2-10-control-preload.cjs',
      `const cp = require('node:child_process');
const fs = require('node:fs');
const logCall = (fnName, file, args) => {
  fs.appendFileSync(
    ${JSON.stringify(controlGitLogPath)},
    JSON.stringify({ fn: fnName, file, args: Array.isArray(args) ? args : [] }) + '\\n'
  );
};
const origExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  logCall('execFileSync', file, args);
  return origExecFileSync.call(this, file, args, options);
};
const origSpawnSync = cp.spawnSync;
cp.spawnSync = function (file, args, options) {
  logCall('spawnSync', file, args);
  return origSpawnSync.call(this, file, args, options);
};
`
    );

    const baselineRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;
    expect(baselineRes.statusCode).toBe(200);
    expect(baselineRes.json().data).toMatchObject({
      status: 'ready',
      isGitRepo: true,
      git: {
        branch: 'main',
        ahead: 0,
        behind: 0,
        statusAvailable: true,
        changedFiles: [{ path: 'nested/leaf.ts', referenceable: true }]
      }
    });
    const baselineCalls = readFileSync(controlGitLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { fn: string; file: string; args: string[] });
    expect(baselineCalls.some((entry) => entry.args.includes('rev-list'))).toBe(true);

    const blockedGitLogPath = path.join(root, 'blocked-git.ndjson');
    workerTestHarness.preloadPath = writePreloadScript(
      root,
      'cwux2-10-root-invalidation-preload.cjs',
      `const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const logCall = (fnName, file, args) => {
  fs.appendFileSync(
    ${JSON.stringify(blockedGitLogPath)},
    JSON.stringify({ fn: fnName, file, args: Array.isArray(args) ? args : [] }) + '\\n'
  );
};
const origExecFileSync = cp.execFileSync;
cp.execFileSync = function (file, args, options) {
  logCall('execFileSync', file, args);
  return origExecFileSync.call(this, file, args, options);
};
const origSpawnSync = cp.spawnSync;
cp.spawnSync = function (file, args, options) {
  logCall('spawnSync', file, args);
  return origSpawnSync.call(this, file, args, options);
};
let checkedLeaf = false;
let failedChdirParent = false;
let failedRepin = false;
const origOpenSync = fs.openSync;
fs.openSync = function (target, flags, mode) {
  const fd = origOpenSync.call(this, target, flags, mode);
  if (target === 'leaf.ts' && path.basename(process.cwd()) === 'nested') {
    checkedLeaf = true;
  }
  return fd;
};
const origChdir = process.chdir;
process.chdir = function (target) {
  if (checkedLeaf && !failedChdirParent && target === '..' && path.basename(process.cwd()) === 'nested') {
    failedChdirParent = true;
    throw Object.assign(new Error('ENOENT: simulated parent chdir failure'), { code: 'ENOENT' });
  }
  return origChdir.call(this, target);
};
const origLstatSync = fs.lstatSync;
fs.lstatSync = function (target, options) {
  if (failedChdirParent && !failedRepin && target === ${JSON.stringify(repoDir)}) {
    failedRepin = true;
    throw Object.assign(new Error('ENOTDIR: simulated repin failure'), { code: 'ENOTDIR' });
  }
  return origLstatSync.call(this, target, options);
};
`
    );

    const blockedRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.chatId}/workspace`
    });
    workerTestHarness.preloadPath = undefined;

    expect(blockedRes.statusCode).toBe(200);
    expect(blockedRes.json().data).toMatchObject({
      chatId: chat.chatId,
      status: 'unavailable',
      reasonCode: 'not_a_directory',
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    });

    const blockedCalls = readFileSync(blockedGitLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { fn: string; file: string; args: string[] });
    expect(blockedCalls.some((entry) => entry.args.includes('status'))).toBe(true);
    expect(blockedCalls.some((entry) => entry.args.includes('rev-list'))).toBe(false);
  });
});
