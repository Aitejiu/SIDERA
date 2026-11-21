import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatModuleError, type ChatModule } from '@workbench/chat';

import { resolveServerConfig, WorkbenchConfigError } from '../src/config.js';
import { chatErrorStatus, registerChatRoutes } from '../src/routes/chats.js';

const CHAT_ID = '00000000-0000-4000-8000-000000000001';
const INPUT_ID = '00000000-0000-4000-8000-000000000002';
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-project-api-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('W10 A1 chat project HTTP surface', () => {
  it('passes ordered project references through submit and edit', async () => {
    const submit = vi.fn(async () => ({
      inputId: INPUT_ID,
      chatId: CHAT_ID,
      status: 'accepted'
    }));
    const editPending = vi.fn(async () => ({
      inputId: INPUT_ID,
      chatId: CHAT_ID,
      kind: 'message',
      text: 'edited',
      status: 'pending',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z'
    }));
    const projectContext = vi.fn(async () => ({ authorized: true }));
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ChatModuleError) {
        return reply
          .code(chatErrorStatus(error))
          .send({ error: error.reasonCode ?? error.code, message: error.message });
      }
      throw error;
    });
    registerChatRoutes(app, {
      service: { submit, editPending, projectContext }
    } as unknown as ChatModule);
    try {
      const submitResponse = await app.inject({
        method: 'POST',
        url: `/api/chats/${CHAT_ID}/inputs`,
        payload: {
          inputId: INPUT_ID,
          kind: 'message',
          text: '',
          projectRefs: [
            { relativePath: 'src/app.ts', lineStart: 2, lineEnd: 4 },
            { relativePath: 'README.md' }
          ]
        }
      });
      expect(submitResponse.statusCode).toBe(202);
      expect(submit).toHaveBeenCalledWith(CHAT_ID, {
        inputId: INPUT_ID,
        kind: 'message',
        text: '',
        projectRefs: [
          { relativePath: 'src/app.ts', lineStart: 2, lineEnd: 4 },
          { relativePath: 'README.md' }
        ]
      });

      const editResponse = await app.inject({
        method: 'PATCH',
        url: `/api/chats/${CHAT_ID}/inputs/${INPUT_ID}`,
        payload: { expectedRevision: 1, text: 'edited', projectRefs: [] }
      });
      expect(editResponse.statusCode).toBe(200);
      expect(editPending).toHaveBeenCalledWith(CHAT_ID, INPUT_ID, {
        expectedRevision: 1,
        text: 'edited',
        projectRefs: []
      });

      submit.mockClear();
      editPending.mockClear();
      const badSubmit = await app.inject({
        method: 'POST',
        url: `/api/chats/${CHAT_ID}/inputs`,
        payload: {
          inputId: INPUT_ID,
          kind: 'message',
          text: 7,
          projectRefs: [{ relativePath: 'README.md' }]
        }
      });
      expect(badSubmit.statusCode).toBe(400);
      expect(submit).not.toHaveBeenCalled();

      const badEdit = await app.inject({
        method: 'PATCH',
        url: `/api/chats/${CHAT_ID}/inputs/${INPUT_ID}`,
        payload: { expectedRevision: 1, text: null, projectRefs: [] }
      });
      expect(badEdit.statusCode).toBe(400);
      expect(editPending).not.toHaveBeenCalled();

      const emptyEdit = await app.inject({
        method: 'PATCH',
        url: `/api/chats/${CHAT_ID}/inputs/${INPUT_ID}`,
        payload: { expectedRevision: 1, text: '', projectRefs: [] }
      });
      expect(emptyEdit.statusCode).toBe(200);
      expect(editPending).toHaveBeenCalledWith(CHAT_ID, INPUT_ID, {
        expectedRevision: 1,
        text: '',
        projectRefs: []
      });

      const contextResponse = await app.inject({
        method: 'GET',
        url: `/api/chats/${CHAT_ID}/project-context`
      });
      expect(contextResponse.statusCode).toBe(200);
      expect(contextResponse.json()).toEqual({ data: { authorized: true } });
    } finally {
      await app.close();
    }
  });

  it('accepts WORKBENCH_PROJECT_ROOT only as an existing absolute directory', () => {
    const root = temporaryDirectory();
    const configured = resolveServerConfig({
      WORKBENCH_DATA_DIR: path.join(root, 'data'),
      WORKBENCH_PROJECT_ROOT: root
    });
    expect(configured.projectRoots).toEqual([realpathSync(root)]);

    expect(() =>
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: 'relative/project'
      })
    ).toThrow(WorkbenchConfigError);
    expect(() =>
      resolveServerConfig({
        WORKBENCH_DATA_DIR: path.join(root, 'data'),
        WORKBENCH_PROJECT_ROOT: path.join(root, 'missing')
      })
    ).toThrow(WorkbenchConfigError);
  });
});
