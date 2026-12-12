import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createSideraApp, type SideraApp } from '../src/app.js';
import type { LocalAppExecutor } from '../src/local-apps.js';
import { registerChatWorkspaceRoutes } from '../src/routes/chat-workspace.js';

describe('WSF-01 server workspace fallback resolution routes', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  let rootDir = '';
  let dataDir = '';
  let projectDir = '';
  let outsideFile = '';
  let sideraApp: SideraApp;
  let chatId = '';

  beforeEach(async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'sidera-ws-routes-'));
    dataDir = path.join(rootDir, 'data');
    projectDir = path.join(rootDir, 'taskpulse');
    outsideFile = path.join(rootDir, 'secret-outside.txt');

    mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    mkdirSync(path.join(projectDir, 'packages', 'core'), { recursive: true });
    mkdirSync(path.join(projectDir, 'node_modules', 'fake'), { recursive: true });
    mkdirSync(path.join(projectDir, 'dist'), { recursive: true });
    mkdirSync(path.join(projectDir, '.git', 'hooks'), { recursive: true });
    mkdirSync(path.join(projectDir, 'escape-dir'), { recursive: true });

    writeFileSync(path.join(projectDir, 'src', 'store.mjs'), 'export const store = 42;\n', 'utf8');
    writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(path.join(projectDir, 'packages', 'core', 'index.ts'), 'export const b = 2;\n', 'utf8');
    // Ignored heavy/internal directories must not create false matches or ambiguities
    writeFileSync(path.join(projectDir, 'node_modules', 'fake', 'store.mjs'), '// ignored\n', 'utf8');
    writeFileSync(path.join(projectDir, 'dist', 'store.mjs'), '// ignored dist\n', 'utf8');
    writeFileSync(path.join(projectDir, '.git', 'hooks', 'store.mjs'), '# ignored git\n', 'utf8');
    writeFileSync(outsideFile, 'outside secret\n', 'utf8');
    symlinkSync(outsideFile, path.join(projectDir, 'escape-link.ts'));
    symlinkSync(outsideFile, path.join(projectDir, 'escape-dir', 'only-escaped.ts'));

    sideraApp = await createSideraApp({
      dataDir,
      projectRoots: [rootDir]
    });
    cleanups.push(() => sideraApp.close());

    const role = await sideraApp.modules.catalog.service.createRole({ name: 'Coder' });
    const created = await sideraApp.modules.chat.service.create({
      roleId: role.roleId,
      directory: projectDir,
      title: 'WSF-01 route fallback test'
    });
    chatId = created.chatId;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('strips duplicated repo-folder prefix and resolves unique bare filenames for file-preview', async () => {
    const dupPrefixRes = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('taskpulse/src/store.mjs')}`
    });
    expect(dupPrefixRes.statusCode).toBe(200);
    const dupBody = dupPrefixRes.json();
    expect(dupBody.data.path).toBe('src/store.mjs');
    expect(dupBody.data.content).toContain('export const store = 42;');

    const bareRes = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('store.mjs')}`
    });
    expect(bareRes.statusCode).toBe(200);
    const bareBody = bareRes.json();
    expect(bareBody.data.path).toBe('src/store.mjs');
    expect(bareBody.data.content).toContain('export const store = 42;');
  });

  it('returns 409 workspace_path_ambiguous with Chinese candidate paths when multiple matches exist', async () => {
    const res = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('index.ts')}`
    });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.error).toBe('workspace_path_ambiguous');
    expect(body.message).toContain('工作区存在多个同名文件');
    expect(body.message).toContain('packages/core/index.ts');
    expect(body.message).toContain('src/index.ts');
  });

  it('returns 404 workspace_path_not_found for missing files and skips symlink escapes', async () => {
    const missingRes = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('tasks.json')}`
    });
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.json().error).toBe('workspace_path_not_found');

    const symlinkInDirRes = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('only-escaped.ts')}`
    });
    expect(symlinkInDirRes.statusCode).toBe(404);
    expect(symlinkInDirRes.json().error).toBe('workspace_path_not_found');

    const rootSymlinkRes = await sideraApp.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('escape-link.ts')}`
    });
    expect(rootSymlinkRes.statusCode).toBe(403);
    expect(rootSymlinkRes.json().error).toBe('workspace_symlink_refused');
  });

  it('applies fallback resolution to open-local with argv-only shell:false execution and blocks ambiguity', async () => {
    const appsDir = path.join(rootDir, 'Applications');
    const binDir = path.join(rootDir, 'bin');
    mkdirSync(path.join(appsDir, 'Cursor.app'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const cursorCli = path.join(binDir, 'cursor');
    writeFileSync(cursorCli, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(cursorCli, 0o755);

    const execCalls: Array<{
      command: string;
      args: readonly string[];
      options: { readonly shell: false };
    }> = [];
    const localAppExecutor: LocalAppExecutor = vi.fn(async (command, args, options) => {
      execCalls.push({ command, args, options });
    });

    const server = Fastify();
    registerChatWorkspaceRoutes(server, sideraApp.modules.chat, {
      projectRoots: [rootDir],
      discoverLocalAppsOptions: {
        platform: 'darwin',
        applicationsDirs: [appsDir],
        pathEnv: binDir
      },
      localAppExecutor
    });
    cleanups.push(() => server.close());

    const okRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: {
        relativePath: 'store.mjs',
        appId: 'cursor',
        line: 12
      }
    });
    expect(okRes.statusCode).toBe(200);
    const expectedRealTarget = realpathSync(path.join(projectDir, 'src', 'store.mjs'));
    const okBody = okRes.json();
    expect(okBody.data.targetPath).toBe(expectedRealTarget);
    expect(execCalls).toEqual([
      {
        command: cursorCli,
        args: ['--goto', `${expectedRealTarget}:12`],
        options: { shell: false }
      }
    ]);

    const ambiguousRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: {
        relativePath: 'index.ts',
        appId: 'cursor'
      }
    });
    expect(ambiguousRes.statusCode).toBe(409);
    expect(ambiguousRes.json().error).toBe('workspace_path_ambiguous');
    expect(execCalls).toHaveLength(1);

    const missingRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: {
        relativePath: 'not-here.mjs',
        appId: 'cursor'
      }
    });
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.json().error).toBe('workspace_path_not_found');
    expect(execCalls).toHaveLength(1);
  });
});
