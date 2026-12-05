import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { chatMigrations, createChatModule, type ChatDatabase } from '@workbench/chat';
import {
  RuntimeModuleError
} from '@workbench/runtime';
import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { registerChatWorkspaceRoutes } from '../src/routes/chat-workspace.js';
import { registerChatRoutes, sendChatError } from '../src/routes/chats.js';
import { runtimeErrorStatus } from '../src/routes/runtimes.js';
import { openDatabase } from '../src/storage/database.js';
import {
  WorkspaceInspectorError,
  createWorkspaceAuthorizedRoots,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity
} from '../src/workspace-inspector.js';
import { PNG_1X1 } from '../../../packages/runtime/test/oar-test-helpers.js';

const tempDirs: string[] = [];
const openApps: WorkbenchApp[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'workbench-dsx1-srv-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => undefined);
  }
  while (closers.length > 0) {
    await closers.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('DSX-1 workspace browse, local apps, open-local, file-preview, and compact HTTP routes', () => {
  it('enforces GET /api/workspace-directories authorized=false when unconfigured and strict containment when configured', async () => {
    const dataDir1 = makeTempDir('wb-dsx1-unauth-');
    const appNoRoots = await createWorkbenchApp({ dataDir: dataDir1 });
    openApps.push(appNoRoots);

    const noRootRes = await appNoRoots.app.inject({
      method: 'GET',
      url: '/api/workspace-directories'
    });
    expect(noRootRes.statusCode).toBe(200);
    expect(noRootRes.json()).toEqual({
      data: {
        authorized: false,
        currentPath: null,
        parentPath: null,
        roots: [],
        directories: []
      }
    });

    const deniedBrowse = await appNoRoots.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(os.tmpdir())}`
    });
    expect(deniedBrowse.statusCode).toBe(403);
    expect(deniedBrowse.json().error).toBe('project_not_authorized');

    // App with explicit projectRoot
    const root = makeTempDir('wb-dsx1-roots-');
    const projectRoot = path.join(root, 'projects');
    const appDataDir = path.join(root, 'data');
    const outsideDir = path.join(root, 'outside');
    mkdirSync(path.join(projectRoot, 'beta'), { recursive: true });
    mkdirSync(path.join(projectRoot, 'alpha', 'nested'), { recursive: true });
    mkdirSync(path.join(projectRoot, '.hidden-dir'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(projectRoot, 'plain-file.txt'), 'not a dir');
    symlinkSync(outsideDir, path.join(projectRoot, 'symlink-escape'));

    const app = await createWorkbenchApp({
      dataDir: appDataDir,
      projectRoots: [projectRoot]
    });
    openApps.push(app);

    const listRoots = await app.app.inject({
      method: 'GET',
      url: '/api/workspace-directories'
    });
    expect(listRoots.statusCode).toBe(200);
    expect(listRoots.json()).toEqual({
      data: {
        authorized: true,
        currentPath: null,
        parentPath: null,
        roots: [{ path: projectRoot, name: 'projects' }],
        directories: []
      }
    });

    const browseRoot = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(projectRoot)}`
    });
    expect(browseRoot.statusCode).toBe(200);
    expect(browseRoot.json()).toEqual({
      data: {
        authorized: true,
        currentPath: projectRoot,
        parentPath: null,
        roots: [{ path: projectRoot, name: 'projects' }],
        directories: [
          { name: 'alpha', path: path.join(projectRoot, 'alpha') },
          { name: 'beta', path: path.join(projectRoot, 'beta') }
        ]
      }
    });

    const browseChild = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(path.join(projectRoot, 'alpha'))}`
    });
    expect(browseChild.statusCode).toBe(200);
    expect(browseChild.json().data.parentPath).toBe(projectRoot);
    expect(browseChild.json().data.directories).toEqual([
      { name: 'nested', path: path.join(projectRoot, 'alpha', 'nested') }
    ]);

    // Symlink escape and outside directory refused with 403
    const symRes = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(path.join(projectRoot, 'symlink-escape'))}`
    });
    expect(symRes.statusCode).toBe(403);

    const outsideRes = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(outsideDir)}`
    });
    expect(outsideRes.statusCode).toBe(403);
  });

  it('probes local apps without spawning child processes and validates open-local loopback/symlink/zero-shell argv', async () => {
    const root = makeTempDir('wb-dsx1-open-');
    const appsDir = path.join(root, 'Applications');
    const binDir = path.join(root, 'bin');
    const ws = path.join(root, 'workspace');
    const outsideFile = path.join(root, 'outside.txt');
    mkdirSync(path.join(appsDir, 'Cursor.app'), { recursive: true });
    mkdirSync(path.join(appsDir, 'Visual Studio Code.app'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(binDir, 'cursor'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const x = 1;\n');
    writeFileSync(outsideFile, 'secret');
    symlinkSync(outsideFile, path.join(ws, 'escape-link.txt'));

    const dbHandle = openDatabase({
      dataDir: path.join(root, 'db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const db = dbHandle.db;
    closers.push(() => dbHandle.close());

    const roleId = randomUUID();
    const chatId = randomUUID();
    const unauthChatId = randomUUID();
    const unauthDir = makeTempDir('wb-dsx1-unauth-chat-');

    const chatMod = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog: {
        async getRole() {
          return {
            roleId,
            name: 'Role',
            description: '',
            instructions: '',
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            archived: false,
            resources: [],
            missing: [],
            runnable: true
          };
        },
        async resolveExecution() {
          throw new Error('unused');
        }
      },
      runtime: {} as never,
      defaultWorkspaceDirectory: ws,
      idFactory: () => (db.prepare('SELECT COUNT(*) as c FROM chat_chats').get() as { c: number }).c === 0 ? chatId : unauthChatId
    });
    closers.push(() => chatMod.close());

    await chatMod.service.create({ roleId, directory: ws, title: 'Authorized Chat' });
    await chatMod.service.create({ roleId, directory: unauthDir, title: 'Unauthorized Chat' });

    const invocations: Array<{
      command: string;
      args: readonly string[];
      options: { shell: false };
    }> = [];
    const fakeExecutor = vi.fn(
      async (command: string, args: readonly string[], options: { shell: false }) => {
        invocations.push({ command, args, options });
      }
    );

    const server = Fastify();
    closers.push(() => server.close());
    registerChatWorkspaceRoutes(server, chatMod, {
      projectRoots: [ws],
      defaultWorkspaceDirectory: ws,
      discoverLocalAppsOptions: {
        platform: 'darwin',
        applicationsDirs: [appsDir],
        pathEnv: binDir
      },
      localAppExecutor: fakeExecutor
    });

    // 1. GET /api/local-apps zero child process check + always contains reveal & system-default
    const appsRes = await server.inject({ method: 'GET', url: '/api/local-apps' });
    expect(appsRes.statusCode).toBe(200);
    const appIds = appsRes.json().data.apps.map((a: { id: string }) => a.id);
    expect(appIds).toContain('reveal');
    expect(appIds).toContain('system-default');
    expect(appIds).toContain('cursor');
    expect(appIds).toContain('vscode');
    expect(fakeExecutor).not.toHaveBeenCalled();

    // 2. Non-loopback remote IP returns 403 and NEVER spawns
    const nonLoopback = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      remoteAddress: '203.0.113.9',
      payload: { relativePath: 'src/index.ts' }
    });
    expect(nonLoopback.statusCode).toBe(403);
    expect(fakeExecutor).not.toHaveBeenCalled();

    // 3. Unauthorized chat.directory outside authorized roots returns 403
    const unauthOpen = await server.inject({
      method: 'POST',
      url: `/api/chats/${unauthChatId}/workspace/open-local`,
      payload: { appId: 'reveal' }
    });
    expect(unauthOpen.statusCode).toBe(403);

    // 4. Path traversal & symlink escape refused
    const traversal = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { relativePath: '../outside.txt' }
    });
    expect(traversal.statusCode).toBe(400);

    const backslash = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { relativePath: 'src\\index.ts' }
    });
    expect(backslash.statusCode).toBe(400);

    const symlinkEscape = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { relativePath: 'escape-link.txt' }
    });
    expect(symlinkEscape.statusCode).toBe(403);
    expect(fakeExecutor).not.toHaveBeenCalled();

    // 5. Valid open-local with editor CLI --goto <target>:<line> & shell: false
    const okEditor = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { relativePath: 'src/index.ts', line: 42, appId: 'cursor' }
    });
    expect(okEditor.statusCode).toBe(200);
    expect(invocations[0]).toEqual({
      command: path.join(binDir, 'cursor'),
      args: ['--goto', `${path.join(ws, 'src', 'index.ts')}:42`],
      options: { shell: false }
    });

    // 6. Valid open-local with reveal
    const okReveal = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { appId: 'reveal' }
    });
    expect(okReveal.statusCode).toBe(200);
    expect(invocations[1]).toEqual({
      command: 'open',
      args: ['-R', ws],
      options: { shell: false }
    });
  });

  it('serves image & UTF-8 text previews with strict CSP/nosniff headers while rejecting symlinks, FIFOs, binary, and oversized files', async () => {
    const root = makeTempDir('wb-dsx1-preview-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    const outsideSecret = path.join(root, 'host-secret.txt');
    mkdirSync(ws, { recursive: true });
    writeFileSync(outsideSecret, 'DO_NOT_READ');

    writeFileSync(path.join(ws, 'hello.txt'), 'Hello DSX-1\nLine 2');
    writeFileSync(path.join(ws, 'big-text.log'), 'a'.repeat(270 * 1024));
    writeFileSync(path.join(ws, 'pic.png'), PNG_1X1);
    writeFileSync(path.join(ws, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(path.join(ws, 'oversized.svg'), '<svg>' + 'x'.repeat(520 * 1024) + '</svg>');
    writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    symlinkSync(outsideSecret, path.join(ws, 'link-out.txt'));
    execFileSync('mkfifo', [path.join(ws, 'pipe.fifo')]);

    const app = await createWorkbenchApp({ dataDir, projectRoots: [ws] });
    openApps.push(app);

    const roleRes = await app.app.inject({
      method: 'POST',
      url: '/api/roles',
      payload: { name: 'Preview Role', permissionMode: 'plan' }
    });
    expect(roleRes.statusCode).toBe(201);
    expect(roleRes.json().data.permissionMode).toBe('plan');

    const chatRes = await app.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        roleId: roleRes.json().data.roleId,
        directory: ws,
        permissionMode: 'auto'
      }
    });
    expect(chatRes.statusCode).toBe(201);
    expect(chatRes.json().data.settings.permissionMode).toBe('auto');
    const chatId = chatRes.json().data.chatId;

    // Update settings permissionMode + check compact without session returns 409
    const putSettings = await app.app.inject({
      method: 'PUT',
      url: `/api/chats/${chatId}/settings`,
      payload: { expectedRevision: chatRes.json().data.revision, permissionMode: 'accept-edits' }
    });
    expect(putSettings.statusCode).toBe(200);
    expect(putSettings.json().data.settings.permissionMode).toBe('accept-edits');

    const compactNoSession = await app.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: randomUUID() }
    });
    expect(compactNoSession.statusCode).toBe(409);

    // 1. PNG preview headers
    const pngRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=pic.png`
    });
    expect(pngRes.statusCode).toBe(200);
    expect(pngRes.headers['content-type']).toContain('image/png');
    expect(pngRes.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    expect(pngRes.headers['x-content-type-options']).toBe('nosniff');
    expect(pngRes.headers['cache-control']).toBe('no-store');
    expect(Buffer.compare(pngRes.rawPayload, Buffer.from(PNG_1X1))).toBe(0);

    // 2. Oversized SVG rejected with 413
    const bigSvgRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=oversized.svg`
    });
    expect(bigSvgRes.statusCode).toBe(413);

    // 3. UTF-8 text preview + Accept: text/plain + 256 KiB cap truncation
    const textJson = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=hello.txt`
    });
    expect(textJson.statusCode).toBe(200);
    expect(textJson.json()).toEqual({
      data: {
        kind: 'text',
        path: 'hello.txt',
        sizeBytes: Buffer.byteLength('Hello DSX-1\nLine 2', 'utf8'),
        truncated: false,
        content: 'Hello DSX-1\nLine 2'
      }
    });

    const plainText = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=hello.txt`,
      headers: { accept: 'text/plain' }
    });
    expect(plainText.statusCode).toBe(200);
    expect(plainText.headers['content-type']).toContain('text/plain');
    expect(plainText.body).toBe('Hello DSX-1\nLine 2');

    const truncatedText = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=big-text.log`
    });
    expect(truncatedText.statusCode).toBe(200);
    expect(truncatedText.json().data.truncated).toBe(true);
    expect(Buffer.byteLength(truncatedText.json().data.content, 'utf8')).toBe(256 * 1024);

    // 4. Reject binary NUL, symlink escape, and FIFO
    const binRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=bin.dat`
    });
    expect(binRes.statusCode).toBe(415);

    const symRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=link-out.txt`
    });
    expect(symRes.statusCode).toBe(403);

    const fifoRes = await app.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=pipe.fifo`
    });
    expect(fifoRes.statusCode).toBe(403);
  });

  it('returns HTTP 409 compaction_unsupported & permission_mode_unsupported and supports HTTP idempotent POST /api/chats/:chatId/compact', async () => {
    const root = makeTempDir('wb-dsx1-http-compact-');
    const ws = path.join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const dbHandle = openDatabase({
      dataDir: path.join(root, 'db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const chatDb = dbHandle.db;
    closers.push(() => dbHandle.close());

    const roleId = randomUUID();
    const runtimeId = randomUUID();
    const sessionId = 'sess-http-compact-1';
    const chatId = randomUUID();
    const opId = randomUUID();
    let allowCompact = false;

    const chatMod = createChatModule({
      database: chatDb as unknown as ChatDatabase,
      catalog: {
        async getRole() {
          return {
            roleId,
            name: 'Role',
            description: '',
            instructions: '',
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            archived: false,
            resources: [],
            missing: [],
            runnable: true
          };
        },
        async resolveExecution(req) {
          return {
            role: { roleId: req.roleRef.roleId, revision: 1 },
            runtimeId,
            scopeId: req.roleRef.roleId,
            settings: {
              roleRevision: 1,
              scopeId: req.roleRef.roleId,
              authSource: 'native_current',
              model: { providerId: 'openai', modelId: 'gpt-5.2' },
              instructions: [],
              skills: [],
              mcp: []
            },
            configHash: 'h',
            fieldSources: { model: 'role' },
            runnable: true,
            missing: []
          };
        }
      },
      runtime: {
        async start() {
          throw new Error('unused');
        },
        async getOperation() {
          throw new Error('unused');
        },
        async observe() {
          throw new Error('unused');
        },
        async events() {
          throw new Error('unused');
        },
        async interrupt() {
          throw new Error('unused');
        },
        async replyApproval() {},
        async reconcile() {
          throw new Error('unused');
        },
        async moveSessionForAttempt() {
          throw new Error('unused');
        },
        async verifySessionMove() {
          throw new Error('unused');
        },
        async compactSession(req) {
          if (!allowCompact) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'Manual compaction unsupported',
              'compaction_unsupported'
            );
          }
          return {
            contractVersion: 'workbench.v1',
            operationId: req.operationId,
            status: 'completed',
            nativeSessionRef: req.nativeSessionRef,
            contextUsage: { contextTokens: 1200, contextWindow: 200000 }
          };
        }
      },
      defaultWorkspaceDirectory: ws,
      idFactory: () => chatId
    });
    closers.push(() => chatMod.close());

    await chatMod.service.create({ roleId, directory: ws, title: 'Compact HTTP' });
    chatDb
      .prepare('UPDATE chat_chats SET native_session_ref_json = ? WHERE chat_id = ?')
      .run(JSON.stringify({ runtimeId, sessionId }), chatId);

    const server = Fastify();
    closers.push(() => server.close());
    server.setErrorHandler((err, _req, reply) => {
      if (err && typeof err === 'object' && 'code' in err && err.name === 'ChatModuleError') {
        return sendChatError(reply, err as never);
      }
      throw err;
    });
    registerChatRoutes(server, chatMod);

    const unsupportedRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: randomUUID() }
    });
    expect(unsupportedRes.statusCode).toBe(409);
    expect(unsupportedRes.json().error).toBe('compaction_unsupported');

    allowCompact = true;
    const okRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: opId }
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().data).toMatchObject({
      operationId: opId,
      chatId,
      status: 'completed',
      nativeSessionRef: { runtimeId, sessionId },
      contextUsage: { contextTokens: 1200, contextWindow: 200000 }
    });

    expect(
      runtimeErrorStatus(
        new RuntimeModuleError('runtime_unavailable', 'unsupported', 'permission_mode_unsupported')
      )
    ).toBe(409);
    expect(
      runtimeErrorStatus(
        new RuntimeModuleError('runtime_unavailable', 'unsupported', 'compaction_unsupported')
      )
    ).toBe(409);
    expect(
      runtimeErrorStatus(
        new RuntimeModuleError(
          'runtime_unavailable',
          'unsupported',
          'builder_readonly_compaction_disallowed'
        )
      )
    ).toBe(409);
  });

  it('DSX1-R1-05 & DSX1-R1-03: enforces parent-pinned symlink confinement on file-preview & returns HTTP 409 on unconfirmed compact', async () => {
    const root = makeTempDir('wb-dsx1-r2-srv-');
    const ws = path.join(root, 'ws');
    const nested = path.join(ws, 'nested');
    const outsideDir = path.join(root, 'outside');
    mkdirSync(nested, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret-value');
    symlinkSync(outsideDir, path.join(nested, 'escape-dir'));

    const dbHandle = openDatabase({
      dataDir: path.join(root, 'db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const chatDb = dbHandle.db;
    closers.push(() => dbHandle.close());

    const roleId = randomUUID();
    const runtimeId = randomUUID();
    const chatId = randomUUID();
    const unconfirmedOp = randomUUID();
    let compactCalls = 0;

    const chatMod = createChatModule({
      database: chatDb as unknown as ChatDatabase,
      catalog: {
        async getRole() {
          return {
            roleId,
            name: 'Role',
            description: '',
            instructions: '',
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            archived: false,
            resources: [],
            missing: [],
            runnable: true
          };
        },
        async resolveExecution(req) {
          return {
            role: { roleId: req.roleRef.roleId, revision: 1 },
            runtimeId,
            scopeId: req.roleRef.roleId,
            settings: {
              roleRevision: 1,
              scopeId: req.roleRef.roleId,
              authSource: 'native_current',
              model: { providerId: 'openai', modelId: 'gpt-5.2' },
              instructions: [],
              skills: [],
              mcp: []
            },
            configHash: 'h',
            fieldSources: { model: 'role' },
            runnable: true,
            missing: []
          };
        }
      },
      runtime: {
        async start() {
          throw new Error('unused');
        },
        async getOperation() {
          throw new Error('unused');
        },
        async observe() {
          throw new Error('unused');
        },
        async events() {
          throw new Error('unused');
        },
        async interrupt() {
          throw new Error('unused');
        },
        async replyApproval() {},
        async reconcile() {
          throw new Error('unused');
        },
        async moveSessionForAttempt() {
          throw new Error('unused');
        },
        async verifySessionMove() {
          throw new Error('unused');
        },
        async compactSession(req) {
          compactCalls += 1;
          return {
            contractVersion: 'workbench.v1',
            operationId: req.operationId,
            status: 'unconfirmed',
            reasonCode: 'compaction_unconfirmed',
            nativeSessionRef: req.nativeSessionRef
          };
        }
      },
      defaultWorkspaceDirectory: ws,
      projectRoots: [ws],
      idFactory: () => chatId
    });
    closers.push(() => chatMod.close());

    await chatMod.service.create({ roleId, directory: ws, title: 'R2 Server Check' });
    chatDb
      .prepare('UPDATE chat_chats SET native_session_ref_json = ? WHERE chat_id = ?')
      .run(JSON.stringify({ runtimeId, sessionId: 'sess-unconfirmed-1' }), chatId);

    const server = Fastify();
    closers.push(() => server.close());
    server.setErrorHandler((err, _req, reply) => {
      if (err && typeof err === 'object' && 'code' in err && err.name === 'ChatModuleError') {
        return sendChatError(reply, err as never);
      }
      throw err;
    });
    registerChatRoutes(server, chatMod);
    registerChatWorkspaceRoutes(server, chatMod, { projectRoots: [ws] });

    // Parent symlink escape blocked across nested traversal on file-preview & open-local
    const previewSym = await server.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('nested/escape-dir/secret.txt')}`
    });
    expect(previewSym.statusCode).toBe(403);
    expect(previewSym.json().error).toBe('workspace_symlink_refused');

    // HTTP POST /compact with unconfirmed outcome returns 409 + error: 'compaction_unconfirmed' + idempotent replay
    const unconf1 = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: unconfirmedOp }
    });
    expect(unconf1.statusCode).toBe(409);
    expect(unconf1.json()).toMatchObject({
      error: 'compaction_unconfirmed',
      data: { operationId: unconfirmedOp, chatId, status: 'unconfirmed' }
    });
    expect(compactCalls).toBe(1);

    const unconfReplay = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: unconfirmedOp }
    });
    expect(unconfReplay.statusCode).toBe(409);
    expect(unconfReplay.json()).toEqual(unconf1.json());
    expect(compactCalls).toBe(1);
  });

  it('DSX1-R1-04 & DSX1-R1-05 (R3): returns HTTP 409 compaction_in_progress on new /inputs while preserving inputId replay, and binds per-segment O_NOFOLLOW identities for browse and open-local', async () => {
    const root = makeTempDir('wb-dsx1-r3-srv-');
    const ws = path.join(root, 'ws');
    const nested = path.join(ws, 'nested');
    const deep = path.join(nested, 'deep');
    const outsideDir = path.join(root, 'outside');
    mkdirSync(deep, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret-value');
    writeFileSync(path.join(deep, 'app.ts'), 'export const x = 1;\n');
    symlinkSync(outsideDir, path.join(nested, 'escape-dir'));

    const dbHandle = openDatabase({
      dataDir: path.join(root, 'db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const chatDb = dbHandle.db;
    closers.push(() => dbHandle.close());

    const roleId = randomUUID();
    const runtimeId = randomUUID();
    const chatId = randomUUID();
    const existingInputId = randomUUID();
    let holdCompact = false;
    let compactStartedResolve: (() => void) | undefined;
    let releaseCompact: (() => void) | undefined;

    const chatMod = createChatModule({
      database: chatDb as unknown as ChatDatabase,
      catalog: {
        async getRole() {
          return {
            roleId,
            name: 'Role',
            description: '',
            instructions: '',
            revision: 1,
            createdAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:00.000Z',
            archived: false,
            resources: [],
            missing: [],
            runnable: true
          };
        },
        async resolveExecution(req) {
          return {
            role: { roleId: req.roleRef.roleId, revision: 1 },
            runtimeId,
            scopeId: req.roleRef.roleId,
            settings: {
              roleRevision: 1,
              scopeId: req.roleRef.roleId,
              authSource: 'native_current',
              model: { providerId: 'openai', modelId: 'gpt-5.2' },
              instructions: [],
              skills: [],
              mcp: []
            },
            configHash: 'h',
            fieldSources: { model: 'role' },
            runnable: true,
            missing: []
          };
        }
      },
      runtime: {
        async start() {
          return {
            contractVersion: 'workbench.v1',
            operationId: randomUUID(),
            executionId: randomUUID(),
            status: 'accepted',
            state: 'running',
            nativeSessionRef: { runtimeId, sessionId: 'sess-r3' }
          };
        },
        async getOperation() {
          throw new Error('unused');
        },
        async observe(executionId) {
          return {
            contractVersion: 'workbench.v1',
            executionId,
            runtimeId,
            workspaceDirectory: ws,
            state: 'succeeded',
            nativeSessionRef: { runtimeId, sessionId: 'sess-r3' },
            startedAt: '2026-12-05T00:00:00.000Z',
            updatedAt: '2026-12-05T00:00:01.000Z'
          } as never;
        },
        async events(_executionId, afterSequence) {
          return {
            contractVersion: 'workbench.v1',
            events: afterSequence < 1
              ? [
                  {
                    contractVersion: 'workbench.v1',
                    executionId: 'exec',
                    sequence: 1,
                    kind: 'terminal',
                    occurredAt: '2026-12-05T00:00:01.000Z',
                    data: { outcome: 'succeeded', text: 'done' }
                  }
                ]
              : [],
            hasMore: false,
            nextSequence: 1
          };
        },
        async interrupt() {
          throw new Error('unused');
        },
        async replyApproval() {},
        async reconcile(executionId) {
          return this.observe(executionId);
        },
        async moveSessionForAttempt() {
          throw new Error('unused');
        },
        async verifySessionMove() {
          throw new Error('unused');
        },
        async compactSession(req) {
          if (holdCompact) {
            compactStartedResolve?.();
            await new Promise<void>((resolve) => {
              releaseCompact = resolve;
            });
          }
          return {
            contractVersion: 'workbench.v1',
            operationId: req.operationId,
            status: 'completed',
            nativeSessionRef: req.nativeSessionRef
          };
        }
      },
      defaultWorkspaceDirectory: ws,
      projectRoots: [ws],
      pollIntervalMs: 10,
      idFactory: () => chatId
    });
    closers.push(() => chatMod.close());

    await chatMod.service.create({ roleId, directory: ws, title: 'R3 Server Check' });

    const server = Fastify();
    closers.push(() => server.close());
    server.setErrorHandler((err, _req, reply) => {
      if (err && typeof err === 'object' && 'code' in err && err.name === 'ChatModuleError') {
        return sendChatError(reply, err as never);
      }
      throw err;
    });
    registerChatRoutes(server, chatMod);
    const localExecCalls: string[] = [];
    registerChatWorkspaceRoutes(server, chatMod, {
      projectRoots: [ws],
      localAppExecutor: async (_cmd, args) => {
        localExecCalls.push(args.join(' '));
      }
    });

    // Seed an initial input & let turn 1 finish cleanly
    const seedRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: existingInputId, kind: 'message', text: 'turn 1' }
    });
    expect(seedRes.statusCode).toBe(202);
    for (let i = 0; i < 60; i += 1) {
      const snap = await chatMod.service.read(chatId);
      if (snap.currentExecutionId === undefined && snap.nativeSessionRef !== undefined) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // Hold compaction open via POST /compact
    holdCompact = true;
    const compactStarted = new Promise<void>((resolve) => {
      compactStartedResolve = resolve;
    });
    const compactReqPromise = server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      payload: { operationId: randomUUID() }
    });
    await compactStarted;

    // 1. Existing inputId idempotent replay succeeds even while compaction is in progress
    const replayRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: existingInputId, kind: 'message', text: 'turn 1' }
    });
    expect(replayRes.statusCode).toBe(202);
    expect(replayRes.json().data.status).toBe('duplicate');

    // 2. New inputId during compaction returns HTTP 409 compaction_in_progress
    const blockedRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: randomUUID(), kind: 'message', text: 'new message while compacting' }
    });
    expect(blockedRes.statusCode).toBe(409);
    expect(blockedRes.json().error).toBe('compaction_in_progress');

    holdCompact = false;
    releaseCompact!();
    const compactDone = await compactReqPromise;
    expect(compactDone.statusCode).toBe(200);

    // After compaction settles, new input is admitted normally
    const afterRes = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: randomUUID(), kind: 'message', text: 'after compact' }
    });
    expect(afterRes.statusCode).toBe(202);

    // 3. browse & open-local worker per-segment pinning rejects intermediate & target symlinks
    const browseEscape = await server.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(path.join(nested, 'escape-dir'))}`
    });
    expect(browseEscape.statusCode).toBe(403);
    expect(browseEscape.json().error).toBe('workspace_symlink_refused');

    const browseNested = await server.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(nested)}`
    });
    expect(browseNested.statusCode).toBe(200);
    expect(browseNested.json().data.directories.map((d: { name: string }) => d.name)).toEqual(['deep']);

    const openSym = await server.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      payload: { relativePath: 'nested/escape-dir/secret.txt', appId: 'reveal' }
    });
    expect(openSym.statusCode).toBe(403);
    expect(openSym.json().error).toBe('workspace_symlink_refused');
    expect(localExecCalls).toHaveLength(0);

    // 4. Pre-launch verifyResolvedChatTargetIdentity requires pinnedChain and catches symlink swap between resolution and execFile
    const authRoots = createWorkspaceAuthorizedRoots({ projectRoots: [ws] });
    const resolvedTarget = await resolveChatAuthorizedTarget(
      chatMod.service,
      chatId,
      'nested/deep/app.ts',
      authRoots
    );
    expect(resolvedTarget.pinnedChain.length).toBeGreaterThanOrEqual(4);
    expect(() =>
      verifyResolvedChatTargetIdentity({ ...resolvedTarget, pinnedChain: [] })
    ).toThrowError(WorkspaceInspectorError);
    unlinkSync(path.join(deep, 'app.ts'));
    symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(deep, 'app.ts'));
    expect(() => verifyResolvedChatTargetIdentity(resolvedTarget)).toThrowError(
      WorkspaceInspectorError
    );

    // 5. Post-R3: browse rejects intermediate raw symlink segments even when target stays inside the SAME authorized root
    const realMid = path.join(ws, 'real-mid');
    const realLeaf = path.join(realMid, 'leaf');
    mkdirSync(realLeaf, { recursive: true });
    symlinkSync(realMid, path.join(ws, 'sym-mid'));

    const browseSymMidLeaf = await server.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(path.join(ws, 'sym-mid', 'leaf'))}`
    });
    expect(browseSymMidLeaf.statusCode).toBe(403);
    expect(browseSymMidLeaf.json().error).toBe('workspace_symlink_refused');

    const browseRealMidLeaf = await server.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(realLeaf)}`
    });
    expect(browseRealMidLeaf.statusCode).toBe(200);
    expect(browseRealMidLeaf.json().data.currentPath).toBe(realLeaf);
  });
});
