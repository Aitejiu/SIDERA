import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAgentWorkspace,
  createFakeRuntime,
  type FakeRuntime,
  type RuntimePort
} from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition,
  writeFile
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

async function startServer(options: Parameters<typeof createSideraServer>[0]) {
  const server = await createSideraServer(options);
  servers.push(server);
  return server;
}

function createReasoningRuntime(): { readonly runtime: RuntimePort; readonly base: FakeRuntime } {
  const base = createFakeRuntime({
    turns: [
      {
        matchText: 'shadow message',
        replyText: 'shadow reply',
        toolCalls: [
          {
            callId: 'call-shadow-1',
            toolName: 'edit_file',
            input: { path: 'shadow.txt', content: 'hello' },
            outputText: 'edited shadow.txt',
            fileChanges: [{ path: 'shadow.txt', kind: 'modify' }]
          }
        ]
      },
      {
        matchText: 'ask-user-turn',
        replyText: 'ask answered',
        barrierId: 'step2a-ask-turn'
      }
    ]
  });
  const runtime = {
    ...base,
    async openSession(options: Parameters<RuntimePort['openSession']>[0]) {
      const session = await base.openSession(options);
      return {
        ...session,
        events(
          observer: Parameters<typeof session.events>[0],
          eventOptions?: Parameters<typeof session.events>[1]
        ) {
          return session.events((event) => {
            if (event.kind === 'turn_started') {
              observer({
                ...event,
                kind: 'reasoning_delta',
                text: 'shadow reasoning trace',
                agentPath: []
              } as typeof event);
            }
            observer(event);
          }, eventOptions);
        }
      };
    }
  } as unknown as RuntimePort;
  return { runtime, base };
}

function parseAskUserServer(config: {
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}): { readonly url: string; readonly token: string } {
  expect(config.url).toBeTruthy();
  const auth = config.headers?.Authorization;
  expect(auth).toMatch(/^Bearer [0-9a-f]+$/);
  return { url: config.url!, token: auth!.slice('Bearer '.length) };
}

async function mcpAskUser(
  url: string,
  token: string,
  questions: readonly Record<string, unknown>[]
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_user', arguments: { questions } }
    })
  });
  const json = (await response.json()) as Record<string, any>;
  return {
    status: response.status,
    text: json?.result?.content?.[0]?.text ?? '',
    isError: json?.result?.isError === true
  };
}

function assertNoShadowStores(dataDir: string): void {
  const l4Dir = path.join(dataDir, 'l4');
  for (const entry of [
    'role-tags.json',
    'runtime-configs.json',
    'resource-meta.json',
    'chat-index.json',
    'chat-records'
  ]) {
    expect(fs.existsSync(path.join(l4Dir, entry)), `${entry} must not exist`).toBe(false);
  }
}

describe('Step 2A L4 zero shadow stores', () => {
  it('persists roles, skills, MCP and chats only in L2 and restores live ledger projections after restart', async () => {
    const dataDir = makeTempDir('sdr-step2a-data-');
    const cwd = makeTempDir('sdr-step2a-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-home-');
    const { runtime, base } = createReasoningRuntime();
    const server1 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: runtime,
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const app = server1.app;

    // 1) Runtime config + role create/edit/archive.
    const cfgRes = await app.inject({
      method: 'POST',
      url: '/api/runtime-configs',
      headers: UI,
      payload: {
        name: 'Shadow Cfg',
        description: 'Shadow config description',
        runtimeId: 'codex',
        authSource: 'workbench_credential',
        credentialIds: ['cred-shadow'],
        model: { providerId: 'openai', modelId: 'gpt-shadow' },
        thinking: { variant: 'high' }
      }
    });
    expect(cfgRes.statusCode, cfgRes.body).toBe(200);
    const config = cfgRes.json().data as Record<string, any>;
    const roleCreate = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'Shadow Role',
        description: 'Keeps model config',
        runtimeConfigId: config.runtimeConfigId,
        permissionMode: 'plan',
        studioAuthority: true,
        resources: [{ resourceId: 'mem:default', revision: 1 }],
        model: { providerId: 'openai', modelId: 'gpt-shadow' },
        thinking: { variant: 'high' }
      }
    });
    expect(roleCreate.statusCode, roleCreate.body).toBe(200);
    const createdRole = roleCreate.json().data as Record<string, any>;
    expect(createdRole).toMatchObject({
      name: 'Shadow Role',
      runtimeConfigId: config.runtimeConfigId,
      revision: 1,
      archived: false,
      model: { providerId: 'openai', modelId: 'gpt-shadow' },
      thinking: { variant: 'high' }
    });
    const roleId = createdRole.roleId as string;
    const rolePatch = await app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: {
        expectedRevision: 1,
        name: 'Shadow Role v2',
        description: 'Keeps model config v2',
        runtimeConfigId: config.runtimeConfigId,
        model: { providerId: 'openai', modelId: 'gpt-shadow-2' },
        thinking: { variant: 'xhigh' },
        studioAuthority: false
      }
    });
    expect(rolePatch.statusCode, rolePatch.body).toBe(200);
    expect(rolePatch.json().data).toMatchObject({
      roleId,
      revision: 2,
      studioAuthority: false,
      model: { providerId: 'openai', modelId: 'gpt-shadow-2' },
      thinking: { variant: 'xhigh' }
    });
    const roleArchive = await app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(roleId)}/archive`,
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(roleArchive.statusCode, roleArchive.body).toBe(200);
    expect(roleArchive.json().data).toMatchObject({ archived: true, revision: 3 });

    // 2) Skill + MCP create / archive / restore.
    const skillCreate = await app.inject({
      method: 'POST',
      url: '/api/resources',
      payload: {
        kind: 'skill',
        name: 'shadow-skill',
        description: 'Shadow skill description',
        configuration: { sources: ['claude'] }
      }
    });
    expect(skillCreate.statusCode, skillCreate.body).toBe(200);
    expect(skillCreate.json().data).toMatchObject({
      resourceId: 'skill:shadow-skill',
      archived: false,
      revision: 1,
      description: 'Shadow skill description',
      configuration: { sources: ['claude'] }
    });
    const skillArchive = await app.inject({
      method: 'POST',
      url: `/api/resources/${encodeURIComponent('skill:shadow-skill')}/archive`,
      payload: { expectedRevision: 1 }
    });
    expect(skillArchive.statusCode).toBe(200);
    expect(skillArchive.json().data).toMatchObject({ archived: true, revision: 2 });
    const skillUnarchive = await app.inject({
      method: 'POST',
      url: `/api/resources/${encodeURIComponent('skill:shadow-skill')}/unarchive`,
      payload: { expectedRevision: 2 }
    });
    expect(skillUnarchive.statusCode).toBe(200);
    expect(skillUnarchive.json().data).toMatchObject({ archived: false, revision: 3 });

    const mcpCreate = await app.inject({
      method: 'POST',
      url: '/api/resources',
      payload: {
        kind: 'mcp',
        name: 'shadow-mcp',
        description: 'Shadow MCP description',
        command: 'node',
        args: ['-v'],
        configuration: { sources: ['codex'] }
      }
    });
    expect(mcpCreate.statusCode, mcpCreate.body).toBe(200);
    expect(mcpCreate.json().data).toMatchObject({
      resourceId: 'mcp:shadow-mcp',
      archived: false,
      revision: 1,
      description: 'Shadow MCP description'
    });
    const mcpArchive = await app.inject({
      method: 'POST',
      url: `/api/resources/${encodeURIComponent('mcp:shadow-mcp')}/archive`,
      payload: { expectedRevision: 1 }
    });
    expect(mcpArchive.statusCode).toBe(200);
    expect(mcpArchive.json().data).toMatchObject({ archived: true, revision: 2 });
    const mcpUnarchive = await app.inject({
      method: 'POST',
      url: `/api/resources/${encodeURIComponent('mcp:shadow-mcp')}/unarchive`,
      payload: { expectedRevision: 2 }
    });
    expect(mcpUnarchive.statusCode).toBe(200);
    expect(mcpUnarchive.json().data).toMatchObject({ archived: false, revision: 3 });

    // 3) Chat lifecycle: title / pin / message with reasoning + tool file changes / shell / ask_user.
    const chatCreate = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { runtimeId: 'claude', cwd, roleId: 'coder' }
    });
    expect(chatCreate.statusCode, chatCreate.body).toBe(200);
    const chatId = chatCreate.json().data.chatId as string;
    const chatTitle = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      headers: UI,
      payload: { expectedRevision: 1, title: 'Shadow Chat Title' }
    });
    expect(chatTitle.statusCode, chatTitle.body).toBe(200);
    const chatPinned = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/pin`,
      headers: UI,
      payload: { pinned: true, expectedRevision: 2 }
    });
    expect(chatPinned.statusCode, chatPinned.body).toBe(200);
    expect(chatPinned.json().data).toMatchObject({ pinned: true, revision: 3 });

    const messageSend = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'shadow message' }
    });
    expect(messageSend.statusCode, messageSend.body).toBe(202);
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 1;
    }, 6000, 25);

    const shellRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/shell`,
      payload: { command: "printf 'shadow-shell-ok'" }
    });
    expect(shellRes.statusCode, shellRes.body).toBe(200);
    expect(shellRes.json()).toMatchObject({
      ok: true,
      stdout: 'shadow-shell-ok'
    });

    // ask_user via the L2 ask-user plugin and native AgentSession APIs.
    const askSend = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'ask-user-turn' }
    });
    expect(askSend.statusCode, askSend.body).toBe(202);
    await base.waitForBarrier('step2a-ask-turn', 5000);
    const opened = base.getLastOpenedSession('claude');
    expect(opened).toBeDefined();
    const env = opened!.options.env;
    expect(env?.SIDERA_CHAT_ID).toBe(chatId);
    expect(env?.SIDERA_DATA_DIR).toBe(dataDir);
    expect(typeof env?.SIDERA_CLI).toBe('string');
    const askConfig = opened!.options.mcp?.servers.find(
      (serverConfig) => serverConfig.name === 'sidera_ask_user'
    );
    expect(askConfig).toBeDefined();
    const askServer = parseAskUserServer(askConfig as never);
    const toolCallPromise = mcpAskUser(askServer.url, askServer.token, [
      { id: 'q1', question: 'Shadow question?', options: ['Answer A', 'Answer B'] }
    ]);
    let requestId = '';
    await waitForCondition(async () => {
      const questions = await app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/questions`
      });
      if (questions.statusCode !== 200) return false;
      const pending = questions.json().pendingQuestions as Array<Record<string, any>>;
      if (pending.length === 0) return false;
      requestId = pending[0]!.requestId as string;
      return true;
    }, 5000, 25);
    expect(requestId).toBeTruthy();
    const detailWithQuestion = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}`
    });
    expect(detailWithQuestion.json().pendingAskUser).toMatchObject({
      requestId,
      sessionId: chatId
    });
    expect(detailWithQuestion.json().pendingQuestions).toHaveLength(1);
    const answerRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/questions/${encodeURIComponent(requestId)}`,
      payload: { answers: { q1: 'Answer A' } }
    });
    expect(answerRes.statusCode, answerRes.body).toBe(200);
    expect(answerRes.json()).toMatchObject({ ok: true, sessionId: chatId, requestId });
    const toolResult = await toolCallPromise;
    expect(toolResult.status).toBe(200);
    expect(toolResult.isError).toBe(false);
    expect(toolResult.text).toContain('Answer A');
    base.releaseBarrier('step2a-ask-turn');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 2;
    }, 6000, 25);

    const liveRecordsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=1000`,
      headers: UI
    });
    expect(liveRecordsRes.statusCode).toBe(200);
    const liveRecords = liveRecordsRes.json().data.records as Array<Record<string, any>>;
    expect(liveRecords.some((record) => record.kind === 'reasoning.delta')).toBe(true);
    expect(
      liveRecords.some(
        (record) =>
          record.kind === 'tool.start' &&
          (record.data.input as Record<string, unknown> | undefined)?.path === 'shadow.txt'
      )
    ).toBe(true);
    expect(
      liveRecords.some(
        (record) =>
          record.kind === 'tool.result' &&
          Array.isArray(record.data.fileChanges) &&
          record.data.fileChanges.length > 0
      )
    ).toBe(true);
    expect(
      liveRecords.some(
        (record) =>
          record.kind === 'chat.shell_command' && String(record.data.command).includes('shadow-shell-ok')
      )
    ).toBe(true);

    const archiveChat = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/archive`,
      headers: UI,
      payload: {}
    });
    expect(archiveChat.statusCode, archiveChat.body).toBe(200);
    expect(archiveChat.json().data.archived).toBe(true);
    const unarchiveChat = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/unarchive`,
      headers: UI,
      payload: {}
    });
    expect(unarchiveChat.statusCode, unarchiveChat.body).toBe(200);
    expect(unarchiveChat.json().data.archived).toBe(false);

    const rawBeforeRestart = await app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
    const uiBeforeRestart = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}`,
      headers: UI
    });
    expect(rawBeforeRestart.statusCode).toBe(200);
    expect(uiBeforeRestart.statusCode).toBe(200);
    const diskBeforeRestart = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'agent', 'sessions', chatId, 'state.json'), 'utf8')
    ) as Record<string, any>;
    expect(rawBeforeRestart.json().state.revision).toBe(diskBeforeRestart.revision);
    expect(rawBeforeRestart.json().chatMetadata.revision).toBe(diskBeforeRestart.revision);
    expect(uiBeforeRestart.json().data.revision).toBe(diskBeforeRestart.revision);
    const revisionBeforeRestart = diskBeforeRestart.revision as number;
    expect(revisionBeforeRestart).toBeGreaterThan(0);

    assertNoShadowStores(dataDir);
    expect(fs.existsSync(path.join(dataDir, 'agent', 'profiles.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'agent', 'skills-index.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'agent', 'mcps.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'agent', 'sessions', chatId, 'ledger.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'agent', 'sessions', chatId, 'state.json'))).toBe(true);

    // 4) Restart from the same dataDir: everything restores from L2.
    await server1.close();
    servers.splice(servers.indexOf(server1), 1);
    const server2 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const app2 = server2.app;
    assertNoShadowStores(dataDir);

    const rawAfterRestart = await app2.inject({ method: 'GET', url: `/api/chats/${chatId}` });
    const uiAfterRestart = await app2.inject({
      method: 'GET',
      url: `/api/chats/${chatId}`,
      headers: UI
    });
    const diskAfterRestart = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'agent', 'sessions', chatId, 'state.json'), 'utf8')
    ) as Record<string, any>;
    expect(diskAfterRestart.revision).toBe(revisionBeforeRestart);
    expect(rawAfterRestart.json().state.revision).toBe(revisionBeforeRestart);
    expect(rawAfterRestart.json().chatMetadata.revision).toBe(revisionBeforeRestart);
    expect(uiAfterRestart.json().data.revision).toBe(revisionBeforeRestart);

    const rolesAfter = await app2.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(rolesAfter.statusCode).toBe(200);
    const roleAfter = (rolesAfter.json().data as Array<Record<string, any>>).find(
      (entry) => entry.roleId === roleId
    );
    expect(roleAfter).toMatchObject({
      name: 'Shadow Role v2',
      archived: true,
      revision: 3,
      studioAuthority: false,
      runtimeConfigId: config.runtimeConfigId,
      model: { providerId: 'openai', modelId: 'gpt-shadow-2' },
      thinking: { variant: 'xhigh' }
    });

    const configsAfter = await app2.inject({
      method: 'GET',
      url: '/api/runtime-configs?includeArchived=true',
      headers: UI
    });
    const configAfter = (configsAfter.json().data as Array<Record<string, any>>).find(
      (entry) => entry.runtimeConfigId === config.runtimeConfigId
    );
    expect(configAfter).toMatchObject({
      runtimeConfigId: config.runtimeConfigId,
      name: 'Shadow Cfg',
      runtimeId: 'codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-shadow'],
      model: { providerId: 'openai', modelId: 'gpt-shadow-2' },
      thinking: { variant: 'xhigh' }
    });

    const resourcesAfter = await app2.inject({
      method: 'GET',
      url: '/api/resources?includeArchived=true',
      headers: UI
    });
    const resourcesData = resourcesAfter.json().data as Array<Record<string, any>>;
    expect(resourcesData.find((entry) => entry.resourceId === 'skill:shadow-skill')).toMatchObject({
      archived: false,
      revision: 3,
      description: 'Shadow skill description',
      configuration: { sources: ['claude'] }
    });
    expect(resourcesData.find((entry) => entry.resourceId === 'mcp:shadow-mcp')).toMatchObject({
      archived: false,
      revision: 3,
      description: 'Shadow MCP description'
    });

    const chatAfter = await app2.inject({ method: 'GET', url: `/api/chats/${chatId}` });
    expect(chatAfter.statusCode).toBe(200);
    expect(chatAfter.json().chat).toMatchObject({
      id: chatId,
      title: 'Shadow Chat Title',
      pinned: true,
      archived: false
    });
    const shellRecords = chatAfter.json().chat.shellRecords as Array<Record<string, any>>;
    expect(shellRecords).toHaveLength(1);
    expect(shellRecords[0]).toMatchObject({
      command: "printf 'shadow-shell-ok'",
      exitCode: 0,
      stdout: 'shadow-shell-ok'
    });

    const inputsAfter = await app2.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/inputs?afterOrder=0&limit=200`,
      headers: UI
    });
    expect(inputsAfter.statusCode).toBe(200);
    const inputs = inputsAfter.json().data as Array<Record<string, any>>;
    expect(inputs.map((entry) => entry.text)).toEqual(['shadow message', 'ask-user-turn']);
    expect(inputs.every((entry) => entry.status === 'succeeded')).toBe(true);
    expect(inputs.every((entry) => typeof entry.executionId === 'string')).toBe(true);

    const recordsAfter = await app2.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=1000`,
      headers: UI
    });
    expect(recordsAfter.statusCode).toBe(200);
    const records = recordsAfter.json().data.records as Array<Record<string, any>>;
    expect(records.map((entry) => entry.sequence)).toEqual(
      records.map((_, index) => index + 1)
    );
    expect(
      records.some(
        (entry) =>
          entry.kind === 'reasoning.delta' &&
          String(entry.data.delta).includes('shadow reasoning trace')
      )
    ).toBe(true);
    expect(
      records.some(
        (entry) =>
          entry.kind === 'tool.start' &&
          entry.data.name === 'edit_file' &&
          (entry.data.input as Record<string, unknown> | undefined)?.path === 'shadow.txt'
      )
    ).toBe(true);
    expect(
      records.some(
        (entry) =>
          entry.kind === 'tool.result' &&
          entry.data.name === 'edit_file' &&
          Array.isArray(entry.data.fileChanges) &&
          entry.data.fileChanges[0]?.path === 'shadow.txt' &&
          entry.data.fileChanges[0]?.kind === 'modify'
      )
    ).toBe(true);
    expect(
      records.some(
        (entry) =>
          entry.kind === 'reply.delta' && String(entry.data.delta).includes('shadow reply')
      )
    ).toBe(true);
    expect(
      records.some(
        (entry) =>
          entry.kind === 'terminal' && String(entry.data.text).includes('shadow reply')
      )
    ).toBe(true);
    expect(
      records.some(
        (entry) =>
          entry.kind === 'chat.shell_command' &&
          String(entry.data.command).includes('shadow-shell-ok')
      )
    ).toBe(true);
    expect(
      records.filter((entry) => entry.kind === 'input.finished').every((entry) =>
        ['succeeded', 'failed', 'interrupted'].includes(String(entry.data.state))
      )
    ).toBe(true);
    assertNoShadowStores(dataDir);
  });

  it('persists permissionMode across restart and keeps state/chatMetadata/UI revisions identical', async () => {
    const dataDir = makeTempDir('sdr-step2a-perm-data-');
    const cwd = makeTempDir('sdr-step2a-perm-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-perm-home-');
    const runtime = createFakeRuntime({
      turns: [
        {
          matchText: 'permission busy turn',
          replyText: 'permission turn done',
          barrierId: 'perm-busy'
        }
      ]
    });
    const server1 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: runtime,
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const chatReadOnly = await server1.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, permissionMode: 'read-only' }
    });
    expect(chatReadOnly.statusCode, chatReadOnly.body).toBe(200);
    const readOnlyId = chatReadOnly.json().chat.id as string;
    const chatPlan = await server1.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, permissionMode: 'plan' }
    });
    expect(chatPlan.statusCode, chatPlan.body).toBe(200);
    const planId = chatPlan.json().chat.id as string;

    for (const chatId of [readOnlyId, planId]) {
      const raw = await server1.app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const ui = await server1.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}`,
        headers: UI
      });
      const disk = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'agent', 'sessions', chatId, 'state.json'), 'utf8')
      ) as Record<string, any>;
      expect(raw.json().state.permissionMode).toBe('read-only');
      expect(raw.json().chatMetadata.permissionMode).toBe('read-only');
      expect(ui.json().data.permissionMode).toBe('read-only');
      expect(disk.permissionMode).toBe('read-only');
      expect(raw.json().state.revision).toBe(disk.revision);
      expect(raw.json().chatMetadata.revision).toBe(disk.revision);
      expect(ui.json().data.revision).toBe(disk.revision);
    }

    const switchFullAccess = await server1.app.inject({
      method: 'PUT',
      url: `/api/chats/${planId}/settings`,
      headers: UI,
      payload: { permissionMode: 'full-access' }
    });
    expect(switchFullAccess.statusCode, switchFullAccess.body).toBe(200);
    const switchedDetail = await server1.app.inject({
      method: 'GET',
      url: `/api/chats/${planId}`
    });
    expect(switchedDetail.json().state.permissionMode).toBe('full-access');
    expect(switchedDetail.json().chatMetadata.permissionMode).toBe('full-access');
    const switchedDisk = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'agent', 'sessions', planId, 'state.json'), 'utf8')
    ) as Record<string, any>;
    expect(switchedDisk.permissionMode).toBe('full-access');
    expect(switchedDetail.json().state.revision).toBe(switchedDisk.revision);
    expect(switchedDetail.json().chatMetadata.revision).toBe(switchedDisk.revision);

    const busySend = await server1.app.inject({
      method: 'POST',
      url: `/api/chats/${planId}/messages`,
      payload: { text: 'permission busy turn' }
    });
    expect(busySend.statusCode, busySend.body).toBe(202);
    await runtime.waitForBarrier('perm-busy', 5000);
    const busySwitch = await server1.app.inject({
      method: 'PUT',
      url: `/api/chats/${planId}/settings`,
      headers: UI,
      payload: { permissionMode: 'read-only' }
    });
    expect(busySwitch.statusCode, busySwitch.body).toBe(409);
    expect(busySwitch.json().error).toBe('chat_busy');
    runtime.releaseBarrier('perm-busy');
    await waitForCondition(async () => {
      const detail = await server1.app.inject({ method: 'GET', url: `/api/chats/${planId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 1;
    }, 6000, 25);
    const planDetailBeforeRestart = await server1.app.inject({
      method: 'GET',
      url: `/api/chats/${planId}`
    });
    expect(planDetailBeforeRestart.json().state.permissionMode).toBe('full-access');
    const planDiskBefore = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'agent', 'sessions', planId, 'state.json'), 'utf8')
    ) as Record<string, any>;
    const planRevision = planDiskBefore.revision as number;
    expect(planDetailBeforeRestart.json().state.revision).toBe(planRevision);
    expect(planDetailBeforeRestart.json().chatMetadata.revision).toBe(planRevision);

    await server1.close();
    servers.splice(servers.indexOf(server1), 1);
    const server2 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const expectedModes: ReadonlyArray<readonly [string, string]> = [
      [readOnlyId, 'read-only'],
      [planId, 'full-access']
    ];
    for (const [chatId, expectedMode] of expectedModes) {
      const raw = await server2.app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const ui = await server2.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}`,
        headers: UI
      });
      expect(raw.json().state.permissionMode).toBe(expectedMode);
      expect(raw.json().chatMetadata.permissionMode).toBe(expectedMode);
      expect(ui.json().data.permissionMode).toBe(expectedMode);
      expect(
        server2.composition.workspace.profiles.getProfile(`__chat_perm__${chatId}`)?.permissions
          ?.mode
      ).toBe(expectedMode);
    }
    const planAfter = await server2.app.inject({ method: 'GET', url: `/api/chats/${planId}` });
    expect(planAfter.json().state.revision).toBe(planRevision);
    expect(planAfter.json().chatMetadata.revision).toBe(planRevision);
    assertNoShadowStores(dataDir);
  });

  it('clears L2 role model and thinking preferences when PATCHed to null', async () => {
    const dataDir = makeTempDir('sdr-step2a-role-clear-data-');
    const cwd = makeTempDir('sdr-step2a-role-clear-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-role-clear-home-');
    const server = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const cfgRes = await server.app.inject({
      method: 'POST',
      url: '/api/runtime-configs',
      headers: UI,
      payload: {
        name: 'Clear Cfg',
        runtimeId: 'claude',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        thinking: { variant: 'high' }
      }
    });
    expect(cfgRes.statusCode).toBe(200);
    const cfg = cfgRes.json().data as Record<string, any>;
    const roleRes = await server.app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'Clear Role',
        description: 'Role that will be cleared',
        runtimeConfigId: cfg.runtimeConfigId,
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        thinking: { variant: 'high' }
      }
    });
    expect(roleRes.statusCode, roleRes.body).toBe(200);
    const roleId = roleRes.json().data.roleId as string;
    let profile = server.composition.workspace.profiles.getProfile(roleId);
    expect(profile?.preferredModel).toBe('claude-sonnet-4-5');
    expect(profile?.preferredProviderId).toBe('anthropic');
    expect(profile?.preferredEffort).toBe('high');

    const patch = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: { model: null, thinking: null }
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().data.model).toBeNull();
    expect(patch.json().data.thinking).toBeNull();
    profile = server.composition.workspace.profiles.getProfile(roleId);
    expect(profile?.preferredModel).toBeUndefined();
    expect(profile?.preferredProviderId).toBeUndefined();
    expect(profile?.preferredEffort).toBeUndefined();
    const configs = await server.app.inject({
      method: 'GET',
      url: '/api/runtime-configs?includeArchived=true',
      headers: UI
    });
    const cfgAfter = (configs.json().data as Array<Record<string, any>>).find(
      (entry) => entry.runtimeConfigId === cfg.runtimeConfigId
    );
    expect(cfgAfter).toBeDefined();
    expect(cfgAfter!.model).toBeUndefined();
    expect(cfgAfter!.thinking).toBeUndefined();
  });

  it('attributes drained L2 queued turns to their own executions and preserves terminal ordering', async () => {
    const dataDir = makeTempDir('sdr-step2a-cr05-data-');
    const cwd = makeTempDir('sdr-step2a-cr05-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-cr05-home-');
    const seedRuntime = createFakeRuntime({
      turns: [{ matchText: 'historical-turn', replyText: 'historical-reply' }]
    });
    const server1 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: seedRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const created = await server1.app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { runtimeId: 'claude', cwd, roleId: 'coder' }
    });
    expect(created.statusCode, created.body).toBe(200);
    const chatId = created.json().data.chatId as string;
    const historicalSend = await server1.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'historical-turn' }
    });
    expect(historicalSend.statusCode).toBe(202);
    await waitForCondition(async () => {
      const detail = await server1.app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 1;
    }, 6000, 25);
    await server1.close();
    servers.splice(servers.indexOf(server1), 1);

    const liveRuntime = createFakeRuntime({
      turns: [
        { matchText: 'new-A', replyText: 'reply-A', delayMs: 60 },
        { matchText: 'queued-B', replyText: 'reply-B' }
      ]
    });
    const server2 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: liveRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    // Cold start: do not touch /inputs or /records before sending new-A.
    const firstNew = await server2.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'new-A' }
    });
    expect(firstNew.statusCode, firstNew.body).toBe(202);
    expect(firstNew.json().mode).toBe('started');
    await waitForCondition(
      () => liveRuntime.getPrompts().some((prompt) => prompt.includes('new-A')),
      3000,
      5
    );
    const secondNew = await server2.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'queued-B' }
    });
    expect(secondNew.statusCode, secondNew.body).toBe(202);
    expect(secondNew.json().mode).toBe('queued');
    await waitForCondition(async () => {
      const detail = await server2.app.inject({ method: 'GET', url: `/api/chats/${chatId}` });
      const body = detail.json() as Record<string, any>;
      return body.running === false && body.state?.turnCount === 3;
    }, 8000, 30);

    const inputsRes = await server2.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/inputs?afterOrder=0&limit=200`,
      headers: UI
    });
    expect(inputsRes.statusCode).toBe(200);
    const inputs = inputsRes.json().data as Array<Record<string, any>>;
    expect(inputs.map((entry) => entry.text)).toEqual([
      'historical-turn',
      'new-A',
      'queued-B'
    ]);
    expect(inputs.map((entry) => entry.queueOrder)).toEqual([1, 2, 3]);
    expect(inputs.every((entry) => entry.status === 'succeeded')).toBe(true);
    const executionIds = inputs.map((entry) => entry.executionId);
    expect(
      executionIds.every((value) => typeof value === 'string' && value.length > 0)
    ).toBe(true);
    expect(new Set(executionIds).size).toBe(3);

    const recordsRes = await server2.app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=1000`,
      headers: UI
    });
    expect(recordsRes.statusCode).toBe(200);
    const records = recordsRes.json().data.records as Array<Record<string, any>>;
    expect(records.map((entry) => entry.sequence)).toEqual(
      records.map((_, index) => index + 1)
    );
    const textByExecution = new Map<string, string>(
      inputs.map((entry) => [String(entry.executionId), String(entry.text)])
    );
    const inputIdToText = new Map<string, string>(
      inputs.map((entry) => [String(entry.inputId), String(entry.text)])
    );
    const expectedTexts = ['historical-turn', 'new-A', 'queued-B'];
    const expectedReplies = ['historical-reply', 'reply-A', 'reply-B'];

    const submitted = records.filter((entry) => entry.kind === 'input.submitted');
    expect(submitted).toHaveLength(3);
    expect(submitted.map((entry) => String(entry.data.text))).toEqual(expectedTexts);

    const accepted = records.filter((entry) => entry.kind === 'input.accepted');
    expect(accepted).toHaveLength(3);
    expect(
      accepted.map((entry) => inputIdToText.get(String(entry.data.inputId)))
    ).toEqual(expectedTexts);

    const terminals = records.filter((entry) => entry.kind === 'terminal');
    expect(terminals).toHaveLength(3);
    expect(terminals.map((entry) => String(entry.data.text))).toEqual(expectedReplies);

    const finished = records.filter((entry) => entry.kind === 'input.finished');
    expect(finished).toHaveLength(3);
    expect(
      finished.map((entry) => inputIdToText.get(String(entry.data.inputId)))
    ).toEqual(expectedTexts);

    const indexOfRecord = (predicate: (entry: Record<string, any>) => boolean): number =>
      records.findIndex(predicate);
    const aInputId = String(inputs[1]!.inputId);
    const bInputId = String(inputs[2]!.inputId);
    const aExecutionId = String(inputs[1]!.executionId);
    const bExecutionId = String(inputs[2]!.executionId);
    const aTerminalIndex = indexOfRecord(
      (entry) => entry.kind === 'terminal' && entry.data.text === 'reply-A'
    );
    const aFinishedIndex = indexOfRecord(
      (entry) =>
        entry.kind === 'input.finished' && String(entry.data.inputId) === aInputId
    );
    const bAcceptedIndex = indexOfRecord(
      (entry) =>
        entry.kind === 'input.accepted' && String(entry.data.inputId) === bInputId
    );
    const bReplyIndex = indexOfRecord(
      (entry) => entry.kind === 'reply.delta' && entry.executionId === bExecutionId
    );
    const bTerminalIndex = indexOfRecord(
      (entry) => entry.kind === 'terminal' && entry.data.text === 'reply-B'
    );
    const bFinishedIndex = indexOfRecord(
      (entry) =>
        entry.kind === 'input.finished' && String(entry.data.inputId) === bInputId
    );
    expect(aTerminalIndex).toBeGreaterThanOrEqual(0);
    expect(aFinishedIndex).toBeGreaterThanOrEqual(0);
    expect(bAcceptedIndex).toBeGreaterThanOrEqual(0);
    expect(bReplyIndex).toBeGreaterThanOrEqual(0);
    expect(bTerminalIndex).toBeGreaterThanOrEqual(0);
    expect(bFinishedIndex).toBeGreaterThanOrEqual(0);
    expect(aTerminalIndex).toBeLessThan(bAcceptedIndex);
    expect(aFinishedIndex).toBeLessThan(bAcceptedIndex);
    expect(aTerminalIndex).toBeLessThan(bReplyIndex);
    expect(aFinishedIndex).toBeLessThan(bReplyIndex);
    expect(aTerminalIndex).toBeLessThan(bTerminalIndex);
    expect(aFinishedIndex).toBeLessThan(bTerminalIndex);
    expect(aTerminalIndex).toBeLessThan(bFinishedIndex);
    expect(aFinishedIndex).toBeLessThan(bFinishedIndex);

    const replyByExecution = new Map<string, string>();
    for (const record of records) {
      if (record.kind !== 'reply.delta') continue;
      const execId = String(record.executionId ?? '');
      replyByExecution.set(
        execId,
        (replyByExecution.get(execId) ?? '') + String(record.data.delta ?? '')
      );
    }
    expect(replyByExecution.size).toBe(3);
    expect(replyByExecution.get(String(inputs[0]!.executionId))).toBe('historical-reply');
    expect(replyByExecution.get(aExecutionId)).toBe('reply-A');
    expect(replyByExecution.get(bExecutionId)).toBe('reply-B');
    expect(textByExecution.get(aExecutionId)).toBe('new-A');
    expect(textByExecution.get(bExecutionId)).toBe('queued-B');
  });

  it('writes a clean migration marker and tolerates symlinked or corrupt legacy files', async () => {
    const cleanDataDir = makeTempDir('sdr-step2a-clean-data-');
    const cleanServer = await startServer({
      dataDir: cleanDataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-step2a-clean-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-step2a-clean-home-')
    });
    const cleanMarker = path.join(cleanDataDir, 'l4', '.migrated-to-l2-v21');
    expect(fs.existsSync(cleanMarker)).toBe(true);
    expect(fs.lstatSync(cleanMarker).isFile()).toBe(true);
    expect(fs.statSync(cleanMarker).mode & 0o777).toBe(0o600);
    void cleanServer;

    const dataDir = makeTempDir('sdr-step2a-hazard-data-');
    const cwd = makeTempDir('sdr-step2a-hazard-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-hazard-home-');
    const l4Dir = path.join(dataDir, 'l4');
    fs.mkdirSync(l4Dir, { recursive: true });
    const externalDir = makeTempDir('sdr-step2a-external-');
    const externalMarker = path.join(externalDir, 'external-marker.json');
    fs.writeFileSync(externalMarker, '{"external":"marker"}', 'utf8');
    const externalChatRecordsSentinel = path.join(externalDir, 'sentinel.txt');
    fs.writeFileSync(externalChatRecordsSentinel, 'keep-me', 'utf8');
    const externalRecordsDir = path.join(externalDir, 'records');
    fs.mkdirSync(externalRecordsDir, { recursive: true });
    fs.writeFileSync(path.join(externalRecordsDir, 'keep.txt'), 'external-records', 'utf8');
    fs.symlinkSync(externalMarker, path.join(l4Dir, '.migrated-to-l2-v21'));
    fs.symlinkSync(externalMarker, path.join(l4Dir, 'chat-index.json'));
    fs.symlinkSync(externalRecordsDir, path.join(l4Dir, 'chat-records'));
    fs.writeFileSync(path.join(l4Dir, 'role-tags.json'), '{broken-json', 'utf8');

    const server = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    const health = await server.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const markerPath = path.join(l4Dir, '.migrated-to-l2-v21');
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.lstatSync(markerPath).isSymbolicLink()).toBe(false);
    expect(fs.statSync(markerPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(l4Dir, 'role-tags.json'))).toBe(false);
    expect(fs.existsSync(path.join(l4Dir, 'chat-index.json'))).toBe(false);
    expect(fs.existsSync(path.join(l4Dir, 'chat-records'))).toBe(false);
    expect(fs.readFileSync(externalMarker, 'utf8')).toBe('{"external":"marker"}');
    expect(fs.readFileSync(externalChatRecordsSentinel, 'utf8')).toBe('keep-me');
    expect(fs.readFileSync(path.join(externalRecordsDir, 'keep.txt'), 'utf8')).toBe(
      'external-records'
    );
  });

  it('losslessly migrates legacy l4 shadow files into L2 on startup and is idempotent', async () => {
    const dataDir = makeTempDir('sdr-step2a-migrate-data-');
    const cwd = makeTempDir('sdr-step2a-migrate-cwd-');
    const hostHomeDir = makeTempDir('sdr-step2a-migrate-home-');
    const agentDir = path.join(dataDir, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    const workspace = createAgentWorkspace({
      dataDir: agentDir,
      runtime: createFakeRuntime()
    });
    workspace.profiles.upsertProfile({
      id: 'legacy-role',
      name: 'Legacy Role',
      description: 'Legacy role description',
      skillSlugs: ['legacy-skill'],
      mcpServerNames: ['legacy-mcp']
    });
    workspace.skills.upsertSkill({
      slug: 'legacy-skill',
      files: {
        'SKILL.md': '---\nname: legacy-skill\ndescription: Legacy skill\n---\nLegacy body\n'
      }
    });
    await workspace.mcps.upsertServer({
      name: 'legacy-mcp',
      transport: 'stdio',
      command: 'node',
      args: ['-v']
    });
    const now = new Date().toISOString();
    await workspace.sessionStore.saveSessionState('sess-legacy', {
      sessionId: 'sess-legacy',
      runtimeId: 'claude',
      cwd,
      profileId: 'legacy-role',
      title: 'Old L2 Title',
      archived: false,
      pinnedAt: null,
      permissionMode: null,
      queuePaused: false,
      revision: 1,
      metadata: {},
      turnCount: 0,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: now,
      updatedAt: now
    });
    await workspace.dispose();

    const l4Dir = path.join(dataDir, 'l4');
    writeFile(
      path.join(l4Dir, 'role-tags.json'),
      JSON.stringify({
        version: 1,
        roles: {
          'legacy-role': {
            profileId: 'legacy-role',
            studioAuthority: true,
            archived: false,
            revision: 2,
            runtimeConfigId: 'rcfg_legacy-role',
            ephemeral: {
              demandId: 'dmd-legacy',
              demandTitle: 'Legacy Demand',
              spaceId: 'sp-legacy',
              archived: false,
              createdAt: now
            },
            memoryConnectionIds: ['mem:default']
          }
        }
      })
    );
    writeFile(
      path.join(l4Dir, 'runtime-configs.json'),
      JSON.stringify({
        version: 1,
        configs: [
          {
            runtimeConfigId: 'rcfg_legacy-role',
            name: 'Legacy Config',
            description: 'Legacy cfg desc',
            runtimeId: 'codex',
            authSource: 'workbench_credential',
            credentialIds: ['cred-legacy'],
            model: { providerId: 'openai', modelId: 'gpt-legacy' },
            thinking: { variant: 'high' },
            archived: false,
            revision: 5,
            createdAt: now,
            updatedAt: now
          }
        ]
      })
    );
    writeFile(
      path.join(l4Dir, 'resource-meta.json'),
      JSON.stringify({
        version: 1,
        resources: {
          'skill:legacy-skill': {
            resourceId: 'skill:legacy-skill',
            archived: true,
            revision: 4,
            description: 'Legacy custom skill desc',
            sources: ['claude'],
            updatedAt: now
          },
          'mcp:legacy-mcp': {
            resourceId: 'mcp:legacy-mcp',
            archived: true,
            revision: 3,
            description: 'Legacy custom mcp desc',
            sources: ['codex'],
            updatedAt: now
          }
        }
      })
    );
    writeFile(
      path.join(l4Dir, 'chat-index.json'),
      JSON.stringify({
        version: 2,
        chats: {
          'sess-legacy': {
            sessionId: 'sess-legacy',
            title: 'Legacy Chat Title',
            pinned: true,
            pinnedAt: '2026-12-01T00:00:00.000Z',
            archived: false,
            unbound: false,
            workspaceCwd: cwd,
            parentChatId: null,
            spaceId: null,
            demandId: null,
            subtopicId: null,
            subtopic: null,
            branch: null,
            worktreePath: null,
            repoRoot: null,
            isWorktree: false,
            roleKind: null,
            baseProfileId: 'legacy-role',
            permissionMode: null,
            autonomyMode: null,
            lastReadAt: null,
            unreadCompletedAt: null,
            lastRuntimeSwitchNotice: null,
            shellRecords: [
              {
                id: 'shl-legacy-1',
                command: "printf 'legacy shell'",
                cwd,
                exitCode: 0,
                stdout: 'legacy shell',
                stderr: '',
                truncated: false,
                timedOut: false,
                startedAt: now,
                completedAt: now,
                durationMs: 12
              }
            ],
            stagedShares: [],
            deliveredShares: [],
            revision: 3,
            topic: 'Legacy Topic',
            queuePaused: false,
            modelOverride: null,
            thinkingOverride: null,
            todoSummary: null,
            createdAt: now,
            updatedAt: now
          }
        }
      })
    );
    writeFile(path.join(l4Dir, 'chat-records', 'sess-legacy.json'), '{"legacy":true}');

    const server1 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    assertNoShadowStores(dataDir);
    const markerPath = path.join(l4Dir, '.migrated-to-l2-v21');
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.statSync(markerPath).mode & 0o777).toBe(0o600);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, any>;
    expect(marker.counts).toMatchObject({
      roles: 1,
      runtimeConfigs: 1,
      skills: 1,
      mcps: 1,
      chats: 1
    });
    expect(typeof marker.migratedAt).toBe('string');

    const profileOnDisk = JSON.parse(
      fs.readFileSync(path.join(agentDir, 'profiles.json'), 'utf8')
    ) as { profiles: Record<string, Record<string, any>> };
    expect(profileOnDisk.profiles['legacy-role']).toMatchObject({
      preferredRuntimeId: 'codex',
      preferredProviderId: 'openai',
      preferredModel: 'gpt-legacy',
      preferredEffort: 'high',
      metadata: {
        studioAuthority: true,
        runtimeConfigId: 'rcfg_legacy-role',
        authSource: 'workbench_credential',
        credentialIds: ['cred-legacy'],
        memoryConnectionIds: ['mem:default'],
        ephemeral: {
          demandId: 'dmd-legacy',
          demandTitle: 'Legacy Demand',
          spaceId: 'sp-legacy',
          archived: false
        }
      }
    });
    const roleMeta = server1.composition.roleMetadataStore.get('legacy-role');
    expect(roleMeta).toMatchObject({
      profileId: 'legacy-role',
      studioAuthority: true,
      runtimeConfigId: 'rcfg_legacy-role',
      model: { providerId: 'openai', modelId: 'gpt-legacy' },
      thinking: { variant: 'high' },
      memoryConnectionIds: ['mem:default'],
      ephemeral: { demandId: 'dmd-legacy', archived: false }
    });

    const configsRes = await server1.app.inject({
      method: 'GET',
      url: '/api/runtime-configs?includeArchived=true',
      headers: UI
    });
    const migratedConfig = (configsRes.json().data as Array<Record<string, any>>).find(
      (entry) => entry.runtimeConfigId === 'rcfg_legacy-role'
    );
    expect(migratedConfig).toMatchObject({
      runtimeConfigId: 'rcfg_legacy-role',
      runtimeId: 'codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-legacy'],
      model: { providerId: 'openai', modelId: 'gpt-legacy' },
      thinking: { variant: 'high' }
    });

    const skillsIndex = JSON.parse(
      fs.readFileSync(path.join(agentDir, 'skills-index.json'), 'utf8')
    ) as { meta: Record<string, Record<string, any>> };
    expect(skillsIndex.meta['legacy-skill']).toMatchObject({
      archived: true,
      metadata: { description: 'Legacy custom skill desc', sources: ['claude'] }
    });
    const mcpsOnDisk = JSON.parse(
      fs.readFileSync(path.join(agentDir, 'mcps.json'), 'utf8')
    ) as { servers: Record<string, Record<string, any>> };
    expect(mcpsOnDisk.servers['legacy-mcp']).toMatchObject({
      archived: true,
      description: 'Legacy custom mcp desc',
      metadata: { description: 'Legacy custom mcp desc', sources: ['codex'] }
    });

    const resourcesRes = await server1.app.inject({
      method: 'GET',
      url: '/api/resources?includeArchived=true',
      headers: UI
    });
    const resourcesData = resourcesRes.json().data as Array<Record<string, any>>;
    expect(resourcesData.find((entry) => entry.resourceId === 'skill:legacy-skill')).toMatchObject({
      archived: true,
      description: 'Legacy custom skill desc',
      configuration: { sources: ['claude'] }
    });
    expect(resourcesData.find((entry) => entry.resourceId === 'mcp:legacy-mcp')).toMatchObject({
      archived: true,
      description: 'Legacy custom mcp desc'
    });

    const sessionStatePath = path.join(agentDir, 'sessions', 'sess-legacy', 'state.json');
    const migratedState = JSON.parse(fs.readFileSync(sessionStatePath, 'utf8')) as Record<string, any>;
    expect(migratedState).toMatchObject({
      title: 'Legacy Chat Title',
      pinnedAt: '2026-12-01T00:00:00.000Z',
      archived: false,
      revision: 3,
      metadata: {
        workspaceCwd: cwd,
        baseProfileId: 'legacy-role',
        topic: 'Legacy Topic'
      }
    });
    expect(migratedState.metadata.shellRecords[0]).toMatchObject({
      id: 'shl-legacy-1',
      command: "printf 'legacy shell'"
    });

    const chatRes = await server1.app.inject({
      method: 'GET',
      url: '/api/chats/sess-legacy'
    });
    expect(chatRes.statusCode).toBe(200);
    expect(chatRes.json().chat).toMatchObject({
      id: 'sess-legacy',
      title: 'Legacy Chat Title',
      pinned: true,
      workspaceCwd: cwd
    });
    expect(chatRes.json().chatMetadata.shellRecords).toHaveLength(1);
    const recordsRes = await server1.app.inject({
      method: 'GET',
      url: '/api/chats/sess-legacy/records?after=0&limit=100',
      headers: UI
    });
    expect(
      (recordsRes.json().data.records as Array<Record<string, any>>).some(
        (entry) =>
          entry.kind === 'chat.shell_command' && entry.data.id === 'shl-legacy-1'
      )
    ).toBe(true);

    // Idempotent restart: marker short-circuits migration, no shadow files reappear.
    await server1.close();
    servers.splice(servers.indexOf(server1), 1);
    const server2 = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost: createFakeActorHost(),
      hostHomeDir
    });
    assertNoShadowStores(dataDir);
    expect(server2.composition.roleMetadataStore.get('legacy-role').ephemeral?.demandId).toBe(
      'dmd-legacy'
    );
    const chatAgain = await server2.app.inject({ method: 'GET', url: '/api/chats/sess-legacy' });
    expect(chatAgain.json().chat.title).toBe('Legacy Chat Title');
  });
});
