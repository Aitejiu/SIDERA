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
  openSseClient,
  waitForCondition
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const UI = { 'x-sidera-client': 'ui' } as const;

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

async function startServer(
  options: Parameters<typeof createSideraServer>[0],
  listen = false
): Promise<{ readonly server: SideraServerInstance; readonly url: string }> {
  const server = await createSideraServer(options);
  servers.push(server);
  if (!listen) return { server, url: '' };
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  return { server, url: address.url };
}

async function getInputs(
  app: SideraServerInstance['app'],
  chatId: string
): Promise<Array<Record<string, any>>> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatId}/inputs`,
    headers: UI
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as Array<Record<string, any>>;
}

async function getRecords(
  app: SideraServerInstance['app'],
  chatId: string
): Promise<Array<Record<string, any>>> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatId}/records?after=0&limit=500`,
    headers: UI
  });
  expect(res.statusCode).toBe(200);
  return res.json().data.records as Array<Record<string, any>>;
}

async function waitForInputs(
  app: SideraServerInstance['app'],
  chatId: string,
  predicate: (rows: Array<Record<string, any>>) => boolean,
  timeoutMs = 8000
): Promise<Array<Record<string, any>>> {
  let rows: Array<Record<string, any>> = [];
  await waitForCondition(async () => {
    rows = await getInputs(app, chatId);
    return predicate(rows);
  }, timeoutMs, 25);
  return rows;
}

async function waitForPeerStatus(
  app: SideraServerInstance['app'],
  spaceId: string,
  subtopicId: string,
  profileId: string,
  status = 'completed'
): Promise<void> {
  await waitForCondition(async () => {
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}`
    });
    if (snapshot.statusCode !== 200) return false;
    const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
      (entry) => entry.subtopicId === subtopicId
    );
    return subtopic?.sessions?.[profileId]?.status === status;
  }, 8000, 25);
}

describe('L4-UI-U4 live Codex models, execution defaults, tracked orchestration streaming & subtopic projection', () => {
  it('falls back read-only to ~/.codex/models_cache.json with config default and xhigh effort when live Codex models are empty', async () => {
    const homeDir = makeTempDir('sdr-ui-u4-codex-home-');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cachePath = path.join(codexDir, 'models_cache.json');
    const cacheContent = JSON.stringify({
      models: [
        {
          slug: 'gpt-6',
          display_name: 'GPT-6',
          supported_reasoning_levels: ['low', 'medium', 'high']
        },
        {
          slug: 'gpt-6-luna',
          display_name: 'GPT-6 Luna',
          supported_reasoning_levels: ['low', { effort: 'medium' }, 'high', { effort: 'xhigh' }]
        }
      ]
    });
    fs.writeFileSync(cachePath, cacheContent, 'utf8');
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-6-luna"\n', 'utf8');
    const filesBefore = fs.readdirSync(codexDir).sort();

    const { server } = await startServer({
      dataDir: makeTempDir('sdr-ui-u4-codex-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-ui-u4-codex-cwd-'),
      runtimeEngine: createStubRuntimeEngine({ models: { codex: [] } }),
      hostHomeDir: homeDir
    });

    const authRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/codex/auth-status',
      headers: UI
    });
    expect(authRes.statusCode).toBe(200);
    const authModels = authRes.json().data.models as Array<Record<string, any>>;
    expect(authModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: 'gpt-6-luna',
          displayName: 'GPT-6 Luna',
          isDefault: true,
          efforts: ['low', 'medium', 'high', 'xhigh']
        }),
        expect.objectContaining({ modelId: 'gpt-6', isDefault: false })
      ])
    );

    const modelsRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/codex/models'
    });
    expect(modelsRes.statusCode).toBe(200);
    expect(modelsRes.json()).toMatchObject({
      runtimeId: 'codex',
      models: expect.arrayContaining([
        expect.objectContaining({
          id: 'gpt-6-luna',
          label: 'GPT-6 Luna',
          effortLevels: ['low', 'medium', 'high', 'xhigh'],
          isDefault: true
        }),
        expect.objectContaining({ id: 'gpt-6', isDefault: false })
      ])
    });
    expect(fs.readFileSync(cachePath, 'utf8')).toBe(cacheContent);
    expect(fs.readdirSync(codexDir).sort()).toEqual(filesBefore);
  });

  it('propagates runtimeConfigStore runtimeId/model/effort to Manager, seats, and dispatched Executor/CodeReviewer/Verifier', async () => {
    const { repoDir } = createTempGitRepo('sdr-ui-u4-prop-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[manager-codex]', replyText: 'manager codex reply' },
        { matchText: '[executor-task]', replyText: 'executor done' },
        { matchText: '[review-task]', replyText: 'review done' },
        { matchText: '[verify-task]', replyText: 'verify done' },
        { replyText: 'wakeup handled' }
      ]
    });
    const { server } = await startServer({
      dataDir: makeTempDir('sdr-ui-u4-prop-data-'),
      defaultWorkspaceCwd: repoDir,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-ui-u4-prop-home-'),
      wakeupQuietWindowMs: 60_000
    });
    const app = server.app;

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'U4 Propagation Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const firstManager = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(firstManager.statusCode).toBe(200);
    const managerChatId = firstManager.json().chatId as string;

    const configRes = await app.inject({
      method: 'POST',
      url: '/api/runtime-configs',
      payload: {
        name: 'Codex XHigh',
        runtimeId: 'codex',
        model: { providerId: 'openai', modelId: 'gpt-6-luna' },
        thinking: { variant: 'xhigh' }
      }
    });
    expect(configRes.statusCode).toBe(200);
    const configId = configRes.json().data.runtimeConfigId as string;

    const patchManager = await app.inject({
      method: 'PATCH',
      url: '/api/roles/manager',
      headers: UI,
      payload: { runtimeConfigId: configId }
    });
    expect(patchManager.statusCode, patchManager.body).toBe(200);

    const roleDefs = [
      { id: 'executor', name: 'Executor', permissionMode: 'full-access' },
      { id: 'code-reviewer', name: 'CodeReviewer', permissionMode: 'plan' },
      { id: 'verifier', name: 'Verifier', permissionMode: 'full-access' }
    ] as const;
    for (const def of roleDefs) {
      const roleRes = await app.inject({
        method: 'POST',
        url: '/api/roles',
        headers: UI,
        payload: {
          id: def.id,
          name: def.name,
          description: def.name,
          runtimeConfigId: configId,
          permissionMode: def.permissionMode
        }
      });
      expect(roleRes.statusCode, roleRes.body).toBe(200);
      expect(roleRes.json().data).toMatchObject({
        roleId: def.id,
        name: def.name,
        runtimeConfigId: configId
      });
    }

    const reopenedManager = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(reopenedManager.statusCode).toBe(200);
    expect(reopenedManager.json().state).toMatchObject({
      runtimeId: 'codex',
      model: 'gpt-6-luna',
      effort: 'xhigh'
    });

    const seatRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/seats`,
      payload: { profileId: 'executor' }
    });
    expect(seatRes.statusCode, seatRes.body).toBe(200);
    expect(seatRes.json().seat).toMatchObject({
      runtimeId: 'codex',
      model: 'gpt-6-luna',
      effort: 'xhigh'
    });

    const demandRes = await app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      headers: UI,
      payload: {
        project: repoDir,
        title: '[manager-codex] 代码任务',
        briefMarkdown: '请拆解并派发子任务',
        status: 'active',
        dispatchToManager: true
      }
    });
    expect(demandRes.statusCode, demandRes.body).toBe(200);
    const demandId = demandRes.json().data.demandId as string;

    const managerInputs = await waitForInputs(
      app,
      managerChatId,
      (rows) => rows.length >= 1 && rows[0]?.status === 'succeeded'
    );
    const promptText = String(managerInputs[0]!.text ?? '');
    expect(promptText).toContain('executor');
    expect(promptText).toContain('Executor');
    expect(promptText).toContain('读写执行');
    expect(promptText).toContain('code-reviewer');
    expect(promptText).toContain('CodeReviewer');
    expect(promptText).toContain('只读审查');
    expect(promptText).toContain('verifier');
    expect(promptText).toContain('Verifier');

    await waitForCondition(
      () =>
        fakeRuntime
          .getOpenedSessions()
          .some(
            (record) =>
              record.runtimeId === 'codex' && record.options.profileRoot.includes(managerChatId)
          ),
      6000,
      25
    );
    const managerOpened = [...fakeRuntime.getOpenedSessions()]
      .reverse()
      .find((record) => record.options.profileRoot.includes(managerChatId));
    expect(managerOpened?.runtimeId).toBe('codex');
    expect(managerOpened?.options).toMatchObject({
      runtimeId: 'codex',
      model: 'gpt-6-luna',
      effort: 'xhigh'
    });

    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Execution Defaults Subtopic' }
    });
    expect(subtopicRes.statusCode, subtopicRes.body).toBe(200);
    const subtopicId = subtopicRes.json().subtopicId as string;

    const dispatchAndAssert = async (
      profileId: string,
      prompt: string,
      expected: { readonly roleKind: string; readonly readOnly: boolean }
    ): Promise<string> => {
      const dispatchRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId, prompt }
      });
      expect(dispatchRes.statusCode, dispatchRes.body).toBe(202);
      const data = dispatchRes.json() as Record<string, any>;
      expect(data.runtimeId).toBe('codex');
      expect(data.roleKind).toBe(expected.roleKind);
      expect(data.readOnly).toBe(expected.readOnly);
      const chatId = data.chatId as string;
      await waitForPeerStatus(app, spaceId, subtopicId, profileId, 'completed');
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().state).toMatchObject({
        runtimeId: 'codex',
        model: 'gpt-6-luna',
        effort: 'xhigh'
      });
      const opened = [...fakeRuntime.getOpenedSessions()]
        .reverse()
        .find((record) => record.options.profileRoot.includes(chatId));
      expect(opened).toBeDefined();
      expect(opened?.runtimeId).toBe('codex');
      expect(opened?.options).toMatchObject({
        runtimeId: 'codex',
        model: 'gpt-6-luna',
        effort: 'xhigh'
      });
      return chatId;
    };

    await dispatchAndAssert('executor', '[executor-task] build feature', {
      roleKind: 'worker',
      readOnly: false
    });
    await dispatchAndAssert('code-reviewer', '[review-task] inspect changes', {
      roleKind: 'reviewer',
      readOnly: true
    });
    const verifierChatId = await dispatchAndAssert('verifier', '[verify-task] run checks', {
      roleKind: 'verifier',
      readOnly: false
    });

    const boardRes = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(boardRes.statusCode).toBe(200);
    const projected = (boardRes.json().data.tasks as Array<Record<string, any>>).find(
      (task) => task.taskId === subtopicId
    );
    expect(projected).toMatchObject({
      taskId: subtopicId,
      title: 'Execution Defaults Subtopic',
      demandId,
      status: 'done',
      effectiveStatus: 'done',
      verificationStatus: 'passed',
      ownerRoleId: 'verifier',
      activeChatId: verifierChatId,
      progressSummary: 'verify done'
    });
  });

  it('streams tracked Manager/Peer turns into UI records, delivers multi-turn dispatch wakeup, and projects subtopics into board tasks and task details', async () => {
    const { repoDir } = createTempGitRepo('sdr-ui-u4-live-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: '[manager-live]',
          barrierId: 'u4-manager-live',
          deltas: ['manager-live-1', 'manager-live-2'],
          toolCalls: [
            {
              toolName: 'todo_write',
              input: { todos: [{ content: 'dispatch worker', status: 'in_progress' }] },
              outputText: 'todos updated'
            }
          ]
        },
        {
          matchText: '[worker-live]',
          barrierId: 'u4-worker-live',
          deltas: ['worker-live-1', 'worker-live-2'],
          toolCalls: [
            {
              toolName: 'read_file',
              input: { path: 'README.md' },
              outputText: '# Cleanroom demo'
            }
          ]
        },
        {
          matchText: '<sidera_dispatch_wakeup>',
          barrierId: 'u4-wakeup-live',
          deltas: ['wakeup-live-1', 'wakeup-live-2']
        }
      ]
    });
    const { server, url } = await startServer(
      {
        dataDir: makeTempDir('sdr-ui-u4-live-data-'),
        defaultWorkspaceCwd: repoDir,
        runtimeEngine: createStubRuntimeEngine(),
        runtimePort: fakeRuntime,
        actorHost: createFakeActorHost(),
        hostHomeDir: makeTempDir('sdr-ui-u4-live-home-'),
        wakeupQuietWindowMs: 40
      },
      true
    );
    const app = server.app;
    const uiSse = await openSseClient(`${url}/api/ui-events`);
    try {
      const spaceRes = await app.inject({
        method: 'POST',
        url: '/api/task-spaces',
        payload: {
          title: 'U4 Live Space',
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
        url: '/api/task-space/demands',
        headers: UI,
        payload: {
          project: repoDir,
          title: '[manager-live] 实时编排需求',
          briefMarkdown: '请拆解并派发子任务',
          status: 'active',
          dispatchToManager: true
        }
      });
      expect(demandRes.statusCode, demandRes.body).toBe(200);
      const demandId = demandRes.json().data.demandId as string;

      await fakeRuntime.waitForBarrier('u4-manager-live', 6000);
      await waitForInputs(
        app,
        managerChatId,
        (rows) =>
          rows.length === 1 &&
          rows[0]?.status === 'running' &&
          String(rows[0]?.text ?? '').includes('[manager-live]')
      );
      const managerLiveKinds = (await getRecords(app, managerChatId)).map((record) => record.kind);
      expect(managerLiveKinds).toEqual(expect.arrayContaining(['input.submitted', 'input.accepted']));
      expect(managerLiveKinds).not.toContain('terminal');

      fakeRuntime.releaseBarrier('u4-manager-live');
      await waitForInputs(
        app,
        managerChatId,
        (rows) => rows.length >= 1 && rows[0]?.status === 'succeeded'
      );
      const managerRecords = await getRecords(app, managerChatId);
      expect(managerRecords.map((record) => record.kind)).toEqual(
        expect.arrayContaining([
          'input.submitted',
          'input.accepted',
          'reply.delta',
          'tool.start',
          'tool.result',
          'terminal',
          'input.finished'
        ])
      );
      expect(
        managerRecords
          .filter((record) => record.kind === 'reply.delta')
          .map((record) => String(record.data?.delta ?? ''))
          .join('')
      ).toBe('manager-live-1manager-live-2');
      const managerTerminal = managerRecords.find((record) => record.kind === 'terminal');
      expect(String(managerTerminal?.data?.text ?? '')).toContain('manager-live-1manager-live-2');
      const managerExecutionId = String(managerTerminal?.executionId ?? '');
      expect(managerExecutionId.length).toBeGreaterThan(0);
      const managerSnapshot = await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/executions/${encodeURIComponent(managerExecutionId)}/turn-snapshot`,
        headers: UI
      });
      expect(managerSnapshot.statusCode).toBe(200);
      expect(Array.isArray(managerSnapshot.json().data.files)).toBe(true);

      const sseMark = uiSse.events.length;
      const subtopicRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: {
          demandId,
          title: 'Worker Live Subtopic',
          description: 'Projected from subtopic'
        }
      });
      expect(subtopicRes.statusCode, subtopicRes.body).toBe(200);
      const subtopicId = subtopicRes.json().subtopicId as string;
      const branch = subtopicRes.json().branch as string;
      const worktreePath = subtopicRes.json().worktreePath as string;
      const projectKey = fs.realpathSync(repoDir);
      await uiSse.waitFor(
        (event) => event.type === 'task_space.updated' && event.projectKey === projectKey,
        { timeoutMs: 4000, fromIndex: sseMark }
      );
      await uiSse.waitFor(
        (event) => event.type === 'chats.changed' && event.chatId === undefined,
        { timeoutMs: 4000, fromIndex: sseMark }
      );

      const boardBeforeRes = await app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
        headers: UI
      });
      expect(boardBeforeRes.statusCode).toBe(200);
      const projectedBefore = (boardBeforeRes.json().data.tasks as Array<Record<string, any>>).find(
        (task) => task.taskId === subtopicId
      );
      expect(projectedBefore).toMatchObject({
        taskId: subtopicId,
        title: 'Worker Live Subtopic',
        demandId,
        branch,
        worktreePath,
        subtopic: 'Worker Live Subtopic',
        status: 'in_progress',
        effectiveStatus: 'in_progress',
        ownerRoleId: null,
        activeChatId: null,
        verificationStatus: 'unverified',
        progressSummary: 'Projected from subtopic'
      });
      const taskDetailBefore = await app.inject({
        method: 'GET',
        url: `/api/task-space/tasks/${encodeURIComponent(subtopicId)}?project=${encodeURIComponent(repoDir)}`,
        headers: UI
      });
      expect(taskDetailBefore.statusCode).toBe(200);
      expect(taskDetailBefore.json().data.task.taskId).toBe(subtopicId);

      const dispatchRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt: '[worker-live] 实现投影与流式记录' }
      });
      expect(dispatchRes.statusCode, dispatchRes.body).toBe(202);
      const peerChatId = dispatchRes.json().chatId as string;

      await fakeRuntime.waitForBarrier('u4-worker-live', 6000);
      await waitForInputs(
        app,
        peerChatId,
        (rows) => rows.length === 1 && rows[0]?.status === 'running'
      );
      const peerLiveKinds = (await getRecords(app, peerChatId)).map((record) => record.kind);
      expect(peerLiveKinds).toEqual(expect.arrayContaining(['input.submitted', 'input.accepted']));
      expect(peerLiveKinds).not.toContain('terminal');

      fakeRuntime.releaseBarrier('u4-worker-live');
      await waitForPeerStatus(app, spaceId, subtopicId, 'coder', 'completed');
      await waitForInputs(
        app,
        peerChatId,
        (rows) => rows.length >= 1 && rows[0]?.status === 'succeeded'
      );
      const peerRecords = await getRecords(app, peerChatId);
      expect(peerRecords.map((record) => record.kind)).toEqual(
        expect.arrayContaining([
          'input.submitted',
          'input.accepted',
          'reply.delta',
          'tool.start',
          'tool.result',
          'terminal',
          'input.finished'
        ])
      );
      expect(
        peerRecords
          .filter((record) => record.kind === 'reply.delta')
          .map((record) => String(record.data?.delta ?? ''))
          .join('')
      ).toBe('worker-live-1worker-live-2');
      const peerTerminal = peerRecords.find((record) => record.kind === 'terminal');
      expect(String(peerTerminal?.data?.text ?? '')).toContain('worker-live-1worker-live-2');
      const peerExecutionId = String(peerTerminal?.executionId ?? '');
      expect(peerExecutionId.length).toBeGreaterThan(0);
      const peerSnapshot = await app.inject({
        method: 'GET',
        url: `/api/chats/${peerChatId}/executions/${encodeURIComponent(peerExecutionId)}/turn-snapshot`,
        headers: UI
      });
      expect(peerSnapshot.statusCode).toBe(200);
      expect(Array.isArray(peerSnapshot.json().data.files)).toBe(true);

      const boardAfterRes = await app.inject({
        method: 'GET',
        url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
        headers: UI
      });
      const projectedAfter = (boardAfterRes.json().data.tasks as Array<Record<string, any>>).find(
        (task) => task.taskId === subtopicId
      );
      expect(projectedAfter).toMatchObject({
        taskId: subtopicId,
        ownerRoleId: 'coder',
        activeChatId: peerChatId,
        status: 'in_progress',
        effectiveStatus: 'in_progress',
        verificationStatus: 'unverified'
      });
      expect(String(projectedAfter?.progressSummary ?? '')).toContain('worker-live-1worker-live-2');
      const taskDetailAfter = await app.inject({
        method: 'GET',
        url: `/api/task-space/tasks/${encodeURIComponent(subtopicId)}?project=${encodeURIComponent(repoDir)}`,
        headers: UI
      });
      expect(taskDetailAfter.statusCode).toBe(200);
      expect(taskDetailAfter.json().data.task.activeChatId).toBe(peerChatId);

      await fakeRuntime.waitForBarrier('u4-wakeup-live', 6000);
      await waitForInputs(
        app,
        managerChatId,
        (rows) =>
          rows.length >= 2 &&
          rows[1]?.status === 'running' &&
          String(rows[1]?.text ?? '').includes('<sidera_dispatch_wakeup>')
      );
      const wakeupRecordsBeforeRelease = await getRecords(app, managerChatId);
      const acceptedExecutions = wakeupRecordsBeforeRelease
        .filter((record) => record.kind === 'input.accepted')
        .map((record) => String(record.executionId ?? ''));
      expect(acceptedExecutions.length).toBeGreaterThanOrEqual(2);
      const wakeupExecutionId = acceptedExecutions[acceptedExecutions.length - 1]!;
      expect(wakeupExecutionId).not.toBe(managerExecutionId);

      fakeRuntime.releaseBarrier('u4-wakeup-live');
      await waitForInputs(
        app,
        managerChatId,
        (rows) => rows.length >= 2 && rows[1]?.status === 'succeeded'
      );
      const managerRecordsAfter = await getRecords(app, managerChatId);
      expect(
        managerRecordsAfter
          .filter(
            (record) =>
              record.kind === 'reply.delta' && record.executionId === wakeupExecutionId
          )
          .map((record) => String(record.data?.delta ?? ''))
          .join('')
      ).toBe('wakeup-live-1wakeup-live-2');
      expect(
        managerRecordsAfter.filter(
          (record) => record.kind === 'terminal' && record.executionId === wakeupExecutionId
        )
      ).toHaveLength(1);
      const managerDetail = await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}`
      });
      expect(managerDetail.statusCode).toBe(200);
      expect(managerDetail.json().state.turnCount).toBeGreaterThanOrEqual(2);
    } finally {
      await uiSse.close();
    }
  }, 20_000);
});
