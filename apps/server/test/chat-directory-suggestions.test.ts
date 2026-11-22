import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  chatMigrations,
  createChatModule,
  type ChatDatabase,
  type ChatInputView,
  type ChatRuntimePort,
  type ChatService
} from '@workbench/chat';

import { resolveServerConfig } from '../src/config.js';
import { chatErrorStatus, registerChatRoutes } from '../src/routes/chats.js';
import { openDatabase } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const TEMP: string[] = [];
const CLOSERS: Array<() => Promise<void> | void> = [];

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Root Suggestion Role',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: [],
      runnable: true
    };
  }
} as unknown as CatalogService;

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly service: ChatService;
  readonly chatId: string;
  readonly db: ReturnType<typeof openDatabase>;
}

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'workbench-b2-roots-')));
  TEMP.push(directory);
  return directory;
}

async function fixture(options: {
  readonly roots: readonly string[];
  readonly show: boolean;
  readonly chatDirectory?: string;
  readonly defaultWorkspace?: string;
}): Promise<Fixture> {
  const root = temporaryDirectory();
  const workspace = options.defaultWorkspace ?? path.join(root, 'workspace');
  const chatDirectory = options.chatDirectory ?? path.join(options.roots[0] ?? root, 'project');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(chatDirectory, { recursive: true });
  const db = openDatabase({
    dataDir: path.join(root, 'db'),
    migrations: [{ module: 'chat', migrations: chatMigrations }]
  });
  const service = createChatModule({
    database: db.db as unknown as ChatDatabase,
    catalog,
    runtime: {} as ChatRuntimePort,
    defaultWorkspaceDirectory: workspace,
    projectRoots: options.roots,
    showProjectRootsInComposer: options.show,
    pollIntervalMs: 20
  }).service;
  const chat = await service.create({ roleId: ROLE_ID, directory: chatDirectory });
  CLOSERS.push(async () => {
    await service.close();
    db.close();
  });
  return { root, workspace, service, chatId: chat.chatId, db };
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  while (CLOSERS.length > 0) {
    await CLOSERS.pop()!();
  }
  while (TEMP.length > 0) {
    rmSync(TEMP.pop()!, { recursive: true, force: true });
  }
});

describe('W11-B2 authorized root suggestions', () => {
  it('is empty when visibility is not opted in, while the root still grants read/move', async () => {
    const root = temporaryDirectory();
    const project = path.join(root, 'project-a');
    const sibling = path.join(root, 'project-b');
    mkdirSync(project, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    const run = await fixture({ roots: [root], show: false, chatDirectory: project });
    expect(await run.service.projectContext(run.chatId)).toEqual({ authorized: true });
    expect(await run.service.directorySuggestions(run.chatId)).toEqual({
      chatId: run.chatId,
      scope: 'authorized-roots',
      suggestions: [],
      truncated: false
    });

    const inputId = randomUUID();
    await run.service.submit(run.chatId, {
      inputId,
      kind: 'directory_command',
      text: '/cd ../project-b'
    });
    await waitFor(async () => {
      const input = await run.service.readInput(run.chatId, inputId);
      return input.status === 'succeeded';
    });
    expect((await run.service.read(run.chatId)).directory).toBe(sibling);
  });

  it('returns only opted-in configured roots, canonical, deduplicated and in order', async () => {
    const root = temporaryDirectory();
    const first = path.join(root, 'first-root');
    const second = path.join(root, 'second-root');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    const run = await fixture({ roots: [first, second, first], show: true, chatDirectory: first });
    const result = await run.service.directorySuggestions(run.chatId);
    expect(result).toEqual({
      chatId: run.chatId,
      scope: 'authorized-roots',
      suggestions: [
        { path: realpathSync(first), label: 'first-root' },
        { path: realpathSync(second), label: 'second-root' }
      ],
      truncated: false
    });
    expect(JSON.stringify(result)).not.toContain(run.workspace);
    expect(JSON.stringify(result)).not.toContain('project');
  });

  it('preserves real project-file selection while visibility is off', async () => {
    const root = temporaryDirectory();
    const project = path.join(root, 'project-a');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'note.txt'), 'hello');
    const run = await fixture({ roots: [root], show: false, chatDirectory: project });
    const inputId = randomUUID();
    await run.service.submit(run.chatId, {
      inputId,
      kind: 'message',
      text: 'read this',
      projectRefs: [{ relativePath: 'note.txt' }]
    });
    const input = await run.service.readInput(run.chatId, inputId);
    expect(input.projectRefs?.[0]).toMatchObject({ relativePath: 'note.txt', bytes: 5 });
  });

  it('keeps same basenames distinguishable by their returned paths', async () => {
    const root = temporaryDirectory();
    const firstParent = path.join(root, 'first');
    const secondParent = path.join(root, 'second');
    const first = path.join(firstParent, 'shared');
    const second = path.join(secondParent, 'shared');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    const run = await fixture({ roots: [first, second], show: true, chatDirectory: first });
    const result = await run.service.directorySuggestions(run.chatId);
    expect(result.suggestions.map((entry) => entry.label)).toEqual(['shared', 'shared']);
    expect(result.suggestions.map((entry) => entry.path)).toEqual([
      realpathSync(first),
      realpathSync(second)
    ]);
  });

  it('excludes the internal default workspace and returns empty without configured roots', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const run = await fixture({
      roots: [],
      show: true,
      chatDirectory: workspace
    });
    expect(await run.service.directorySuggestions(run.chatId)).toEqual({
      chatId: run.chatId,
      scope: 'authorized-roots',
      suggestions: [],
      truncated: false
    });
  });

  it('excludes the internal default workspace even when configured through a symlink alias', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    const alias = path.join(root, 'workspace-alias');
    mkdirSync(workspace, { recursive: true });
    symlinkSync(workspace, alias, 'dir');
    const run = await fixture({
      roots: [alias],
      show: true,
      chatDirectory: workspace,
      defaultWorkspace: workspace
    });
    expect(await run.service.projectContext(run.chatId)).toEqual({ authorized: true });
    expect(await run.service.directorySuggestions(run.chatId)).toEqual({
      chatId: run.chatId,
      scope: 'authorized-roots',
      suggestions: [],
      truncated: false
    });
  });

  it('omits roots that cannot round-trip the literal grammar and caps eligible roots at eight', async () => {
    const root = temporaryDirectory();
    const roots: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const candidate = path.join(root, `root-${index}`);
      mkdirSync(candidate);
      roots.push(candidate);
    }
    const unrepresentable = path.join(root, `both-"quotes'-${randomUUID()}`);
    mkdirSync(unrepresentable);
    const run = await fixture({ roots: [...roots, unrepresentable, roots[0]!], show: true });
    const result = await run.service.directorySuggestions(run.chatId);
    expect(result.suggestions).toHaveLength(8);
    expect(result.truncated).toBe(true);
    expect(result.suggestions.map((entry) => entry.path)).toEqual(
      roots.slice(0, 8).map((entry) => realpathSync(entry))
    );
    expect(result.suggestions.some((entry) => entry.path.includes('quotes'))).toBe(false);
  });

  it('does not mark exactly eight eligible roots as truncated', async () => {
    const root = temporaryDirectory();
    const roots: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const candidate = path.join(root, `eight-${index}`);
      mkdirSync(candidate);
      roots.push(candidate);
    }
    const run = await fixture({ roots, show: true });
    const result = await run.service.directorySuggestions(run.chatId);
    expect(result.suggestions).toHaveLength(8);
    expect(result.truncated).toBe(false);
  });

  it('omit changed roots and reject their old target', async () => {
    const root = temporaryDirectory();
    const configured = path.join(root, 'configured');
    const replacement = path.join(root, 'replacement');
    const project = path.join(configured, 'project');
    mkdirSync(configured, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(replacement, { recursive: true });
    const run = await fixture({ roots: [configured], show: true, chatDirectory: project });
    const oldDirectory = (await run.service.read(run.chatId)).directory;
    renameSync(configured, path.join(root, 'configured-old'));
    symlinkSync(replacement, configured);
    expect((await run.service.directorySuggestions(run.chatId)).suggestions).toEqual([]);

    const inputId = randomUUID();
    await run.service.submit(run.chatId, {
      inputId,
      kind: 'directory_command',
      text: `/cd ${JSON.stringify(configured)}`
    });
    await waitFor(async () => {
      const input = await run.service.readInput(run.chatId, inputId);
      return input.status === 'rejected';
    });
    expect((await run.service.read(run.chatId)).directory).toBe(oldDirectory);
  });

  it('does not revoke ancestor destination authority or hide unknown/archived behavior', async () => {
    const root = temporaryDirectory();
    const projectA = path.join(root, 'project-a');
    const projectB = path.join(root, 'project-b');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const run = await fixture({ roots: [root], show: true, chatDirectory: projectA });
    const inputId = randomUUID();
    await run.service.submit(run.chatId, {
      inputId,
      kind: 'directory_command',
      text: '/cd ../project-b'
    });
    await waitFor(async () => {
      const input = await run.service.readInput(run.chatId, inputId);
      return input.status === 'succeeded';
    });
    expect((await run.service.read(run.chatId)).directory).toBe(realpathSync(projectB));

    await expect(run.service.directorySuggestions(randomUUID())).rejects.toMatchObject({
      reasonCode: 'chat_not_found'
    });

    const chat = await run.service.read(run.chatId);
    await run.service.archive(run.chatId, { expectedRevision: chat.revision });
    expect(await run.service.directorySuggestions(run.chatId)).toEqual({
      chatId: run.chatId,
      scope: 'authorized-roots',
      suggestions: [],
      truncated: false
    });
  });

  it('serves the same payload through the public GET with no-store', async () => {
    const root = temporaryDirectory();
    const project = path.join(root, 'project');
    mkdirSync(project, { recursive: true });
    const run = await fixture({ roots: [root], show: true, chatDirectory: project });
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof Error && 'reasonCode' in error) {
        const reason = String((error as { reasonCode?: unknown }).reasonCode ?? '');
        return reply
          .code(chatErrorStatus(error as never))
          .send({ error: reason, message: error.message });
      }
      throw error;
    });
    registerChatRoutes(app, { service: run.service } as never);
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/chats/${run.chatId}/directory-suggestions`,
        headers: { host: '127.0.0.1' }
      });
      expect(response.statusCode).toBe(200);
      const forbiddenHost = await app.inject({
        method: 'GET',
        url: `/api/chats/${run.chatId}/directory-suggestions`,
        headers: { host: 'attacker.example' }
      });
      expect(forbiddenHost.statusCode).toBe(403);
      expect(forbiddenHost.json()).toMatchObject({ error: 'forbidden_host' });
      const forbiddenOrigin = await app.inject({
        method: 'GET',
        url: `/api/chats/${run.chatId}/directory-suggestions`,
        headers: { host: '127.0.0.1', origin: 'https://attacker.example' }
      });
      expect(forbiddenOrigin.statusCode).toBe(403);
      expect(forbiddenOrigin.json()).toMatchObject({ error: 'forbidden_origin' });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({
        data: {
          chatId: run.chatId,
          scope: 'authorized-roots',
          suggestions: [{ path: realpathSync(root), label: path.basename(root) }],
          truncated: false
        }
      });
    } finally {
      await app.close();
    }
  });

  it('parses the host visibility opt-in only for the exact value 1', () => {
    const root = temporaryDirectory();
    expect(
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: root
      }).showProjectRootsInComposer
    ).toBe(false);
    expect(
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: root,
        WORKBENCH_SHOW_PROJECT_ROOTS_IN_COMPOSER: '1'
      }).showProjectRootsInComposer
    ).toBe(true);
    expect(
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: root,
        WORKBENCH_SHOW_PROJECT_ROOTS_IN_COMPOSER: 'true'
      }).showProjectRootsInComposer
    ).toBe(false);
    expect(
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: root,
        WORKBENCH_SHOW_PROJECT_ROOTS_IN_COMPOSER: ' 1 '
      }).showProjectRootsInComposer
    ).toBe(false);
  });
});
