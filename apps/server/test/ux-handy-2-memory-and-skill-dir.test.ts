import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error -- pinned engine ships no declaration file.
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js';

import { createSideraApp, type SideraApp } from '../src/app.js';

const tempDirs: string[] = [];
const apps: SideraApp[] = [];

function tempDir(prefix = 'ux-handy-2-'): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(directory);
  return directory;
}

async function createApp(): Promise<SideraApp> {
  const app = await createSideraApp({ dataDir: tempDir('ux-handy-2-data-') });
  apps.push(app);
  return app;
}

async function createMemory(app: SideraApp, name = '测试记忆'): Promise<string> {
  const response = await app.app.inject({
    method: 'POST',
    url: '/api/memory-connections',
    headers: { 'content-type': 'application/json' },
    payload: { name, ownership: { kind: 'shared' } }
  });
  expect(response.statusCode).toBe(201);
  return response.json().data.connectionId as string;
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close().catch(() => undefined);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('UX-HANDY-2 managed memory items', () => {
  it('adds, lists, searches (client-side shape) and deletes graph observations', async () => {
    const app = await createApp();
    const connectionId = await createMemory(app);

    const empty = await app.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${connectionId}/items`
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data).toMatchObject({
      connectionId,
      archived: false,
      entities: [],
      relations: []
    });

    const added = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items`,
      headers: { 'content-type': 'application/json' },
      payload: {
        entityName: '代码与工具偏好',
        entityType: '偏好与记忆',
        observation: '始终使用中文回复，测试统一使用 vitest'
      }
    });
    expect(added.statusCode).toBe(200);
    expect(added.json().data.entities).toEqual([
      {
        name: '代码与工具偏好',
        entityType: '偏好与记忆',
        observations: ['始终使用中文回复，测试统一使用 vitest']
      }
    ]);

    const second = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items`,
      headers: { 'content-type': 'application/json' },
      payload: {
        entityName: '代码与工具偏好',
        observation: '优先使用 TypeScript'
      }
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.entities[0].observations).toEqual([
      '始终使用中文回复，测试统一使用 vitest',
      '优先使用 TypeScript'
    ]);

    const deletedOne = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items/delete`,
      headers: { 'content-type': 'application/json' },
      payload: {
        entityName: '代码与工具偏好',
        observation: '优先使用 TypeScript'
      }
    });
    expect(deletedOne.statusCode).toBe(200);
    expect(deletedOne.json().data.entities[0].observations).toEqual([
      '始终使用中文回复，测试统一使用 vitest'
    ]);

    const deletedEntity = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items/delete`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '代码与工具偏好' }
    });
    expect(deletedEntity.statusCode).toBe(200);
    expect(deletedEntity.json().data.entities).toEqual([]);
  });

  it('writes a new entity once and only appends observations for existing entities', async () => {
    const app = await createApp();
    const connectionId = await createMemory(app);
    const file = path.join(
      path.dirname(app.database.filePath),
      'memory-connections',
      connectionId,
      'memory.jsonl'
    );
    const append = vi.spyOn(
      KnowledgeGraphManager.prototype,
      'addObservations'
    );
    try {
      const first = await app.app.inject({
        method: 'POST',
        url: `/api/memory-connections/${connectionId}/items`,
        headers: { 'content-type': 'application/json' },
        payload: {
          entityName: '单写主题',
          observation: '第一条观察'
        }
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().data.entities).toHaveLength(1);
      expect(first.json().data.entities[0].observations).toEqual(['第一条观察']);
      expect(append).toHaveBeenCalledTimes(0);
      const firstLines = readFileSync(file, 'utf8').trim().split('\n');
      expect(firstLines).toHaveLength(1);
      expect(JSON.parse(firstLines[0]!).observations).toEqual(['第一条观察']);

      const second = await app.app.inject({
        method: 'POST',
        url: `/api/memory-connections/${connectionId}/items`,
        headers: { 'content-type': 'application/json' },
        payload: {
          entityName: '单写主题',
          observation: '第二条观察'
        }
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().data.entities[0].observations).toEqual([
        '第一条观察',
        '第二条观察'
      ]);
      expect(append).toHaveBeenCalledTimes(1);
    } finally {
      append.mockRestore();
    }
  });

  it('keeps archived connections readable but rejects writes', async () => {
    const app = await createApp();
    const connectionId = await createMemory(app);
    await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '项目约定', observation: '提交前跑全量测试' }
    });
    const read = await app.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${connectionId}`
    });
    const archived = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/archive`,
      headers: { 'content-type': 'application/json' },
      payload: { expectedRevision: read.json().data.resourceRef.revision }
    });
    expect(archived.statusCode).toBe(200);

    const items = await app.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${connectionId}/items`
    });
    expect(items.statusCode).toBe(200);
    expect(items.json().data.archived).toBe(true);
    expect(items.json().data.entities[0].observations).toEqual(['提交前跑全量测试']);

    const rejected = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '项目约定', observation: '不应写入' }
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toBe('memory_connection_archived');
  });

  it('deletes raw MCP observations with whitespace and long content, and rejects archived deletes', async () => {
    const app = await createApp();
    const connectionId = await createMemory(app);
    const file = path.join(
      path.dirname(app.database.filePath),
      'memory-connections',
      connectionId,
      'memory.jsonl'
    );
    const manager = new KnowledgeGraphManager(file);
    const long = '长'.repeat(4_100);
    await manager.createEntities([
      {
        name: '原始观察',
        entityType: '偏好与记忆',
        observations: ['  带首尾空白\n', long]
      }
    ]);

    const deletedWhitespace = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items/delete`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '原始观察', observation: '  带首尾空白\n' }
    });
    expect(deletedWhitespace.statusCode).toBe(200);
    expect(deletedWhitespace.json().data.entities[0].observations).toEqual([long]);

    const deletedLong = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items/delete`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '原始观察', observation: long }
    });
    expect(deletedLong.statusCode).toBe(200);
    expect(deletedLong.json().data.entities).toEqual([]);

    const read = await app.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${connectionId}`
    });
    await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/archive`,
      headers: { 'content-type': 'application/json' },
      payload: { expectedRevision: read.json().data.resourceRef.revision }
    });
    const archivedDelete = await app.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${connectionId}/items/delete`,
      headers: { 'content-type': 'application/json' },
      payload: { entityName: '原始观察' }
    });
    expect(archivedDelete.statusCode).toBe(409);
    expect(archivedDelete.json().error).toBe('memory_connection_archived');
  });

  it('validates item bodies and unknown connections', async () => {
    const app = await createApp();
    const connectionId = await createMemory(app);
    for (const payload of [
      { entityName: '', observation: 'x' },
      { entityName: 'a', observation: '' },
      { entityName: 'a', observation: 'x', unknown: true },
      { entityName: 'a'.repeat(201), observation: 'x' }
    ]) {
      const response = await app.app.inject({
        method: 'POST',
        url: `/api/memory-connections/${connectionId}/items`,
        headers: { 'content-type': 'application/json' },
        payload
      });
      expect(response.statusCode).toBe(400);
    }
    const missing = await app.app.inject({
      method: 'GET',
      url: '/api/memory-connections/00000000-0000-4000-8000-000000000000/items'
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('UX-HANDY-2 local skill directory import', () => {
  function skillDirectory(): string {
    const directory = tempDir('ux-handy-2-skill-');
    writeFileSync(
      path.join(directory, 'SKILL.md'),
      '---\nname: local-skill\ndescription: "本地技能"\n---\n\n# 本地技能\n'
    );
    writeFileSync(path.join(directory, 'notes.txt'), 'hello\n');
    return directory;
  }

  it('imports a local directory idempotently through the controlled endpoint', async () => {
    const app = await createApp();
    const directory = skillDirectory();
    const first = await app.app.inject({
      method: 'POST',
      url: '/api/skills/import-directory',
      headers: { 'content-type': 'application/json' },
      payload: { directory }
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.counts).toEqual({ created: 1, updated: 0, upToDate: 0 });
    expect(first.json().data.imported[0].name).toBe('local-skill');

    const second = await app.app.inject({
      method: 'POST',
      url: '/api/skills/import-directory',
      headers: { 'content-type': 'application/json' },
      payload: { directory }
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.counts).toEqual({ created: 0, updated: 0, upToDate: 1 });
  });

  it('rejects root, non-directory, unknown fields and symlinks inside the skill', async () => {
    const app = await createApp();
    const directory = skillDirectory();
    const outside = tempDir('ux-handy-2-skill-outside-');
    symlinkSync(outside, path.join(directory, 'escape'));

    const rootLink = path.join(tempDir('ux-handy-2-root-link-parent-'), 'root-link');
    symlinkSync('/', rootLink);
    for (const payload of [
      { directory: '/' },
      { directory: '/.' },
      { directory: '//' },
      { directory: '/tmp/..' },
      { directory: rootLink },
      { directory: path.join(directory, 'SKILL.md') },
      { directory, unknown: true }
    ]) {
      const response = await app.app.inject({
        method: 'POST',
        url: '/api/skills/import-directory',
        headers: { 'content-type': 'application/json' },
        payload
      });
      expect(response.statusCode).toBe(400);
    }
    const symlinkResponse = await app.app.inject({
      method: 'POST',
      url: '/api/skills/import-directory',
      headers: { 'content-type': 'application/json' },
      payload: { directory }
    });
    expect(symlinkResponse.statusCode).toBe(400);
    expect(symlinkResponse.json().error).toBe('invalid_request');
    expect(symlinkResponse.json().reasonCode).toBe('symlink_inside_skill_not_allowed');
  });
});
