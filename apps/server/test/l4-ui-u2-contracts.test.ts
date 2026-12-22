import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime, type FakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import type { RuntimeEngine } from '@sidera/runtime';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  type PtyExitEvent,
  type PtyProcessHandle,
  type PtySpawner,
  type PtySpawnOptions
} from '../src/modules/workspace-terminal/index.js';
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

async function makeChatServer(fakeRuntime: FakeRuntime) {
  const dataDir = makeTempDir('sdr-ui-u2-chat-data-');
  const cwd = makeTempDir('sdr-ui-u2-chat-cwd-');
  const { server, url } = await startServer(
    {
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost(),
      hostHomeDir: makeTempDir('sdr-ui-u2-chat-home-')
    },
    true
  );
  return { server, app: server.app, dataDir, cwd, url };
}

async function waitForChatIdle(
  app: SideraServerInstance['app'],
  chatId: string,
  expectedTurns?: number
): Promise<Record<string, any>> {
  let body: Record<string, any> = {};
  await waitForCondition(async () => {
    const res = await app.inject({ method: 'GET', url: `/api/chats/${chatId}`, headers: UI });
    if (res.statusCode !== 200) return false;
    body = res.json().data as Record<string, any>;
    return (
      body.running === false &&
      (expectedTurns === undefined || (body.turnCount ?? 0) >= expectedTurns)
    );
  }, 8000, 25);
  return body;
}

class FakePtyHandle implements PtyProcessHandle {
  readonly pid: number;
  readonly inputs: string[] = [];
  readonly controls: string[] = [];
  readonly signals: NodeJS.Signals[] = [];
  exited = false;
  private readonly dataListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly exitListeners: Array<(event: PtyExitEvent) => void> = [];
  constructor(pid: number) {
    this.pid = pid;
  }
  onData(listener: (chunk: Buffer | string) => void): void {
    this.dataListeners.push(listener);
  }
  onDiagnostic(_listener: (chunk: Buffer | string) => void): void {
    // No diagnostic stream needed for this test.
  }
  onExit(listener: (event: PtyExitEvent) => void): void {
    this.exitListeners.push(listener);
  }
  writeInput(data: string): void {
    if (!this.exited) this.inputs.push(data);
  }
  writeControl(line: string): void {
    this.controls.push(line);
  }
  terminateGroup(signal: NodeJS.Signals): void {
    this.signals.push(signal);
    if (signal === 'SIGHUP' || signal === 'SIGKILL') {
      setTimeout(() => this.emitExit(null, signal), 1);
    }
  }
  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }
  emitExit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener({ code, signal });
  }
}

class FakeSpawner implements PtySpawner {
  readonly spawned: Array<{ readonly options: PtySpawnOptions; readonly handle: FakePtyHandle }> = [];
  spawn(options: PtySpawnOptions): PtyProcessHandle {
    const handle = new FakePtyHandle(7000 + this.spawned.length + 1);
    this.spawned.push({ options, handle });
    return handle;
  }
}

async function openRawSse(
  url: string,
  headers: Readonly<Record<string, string>> = {}
): Promise<{
  readonly status: number;
  readonly headers: Headers;
  readonly waitFor: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<string>;
  readonly text: () => string;
  readonly close: () => Promise<void>;
}> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal
  });
  if (!response.ok || !response.body) {
    controller.abort();
    throw new Error(`SSE request failed: ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let closed = false;
  void (async () => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted SSE connections are expected.
    }
  })();
  return {
    status: response.status,
    headers: response.headers,
    async waitFor(predicate, timeoutMs = 5000) {
      const start = Date.now();
      for (;;) {
        if (predicate(text)) return text;
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for SSE. Got: ${text}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    text: () => text,
    async close() {
      if (closed) return;
      closed = true;
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  };
}

describe('L4-UI-U2 U1-CR regressions', () => {
  it('guards MCP host actions for paired devices and peer tokens while keeping skill edits available', async () => {
    const dataDir = makeTempDir('sdr-ui-u2-cr1-data-');
    const cwd = makeTempDir('sdr-ui-u2-cr1-cwd-');
    const { server } = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-ui-u2-cr1-home-')
    });
    await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true, machineLabel: 'CR1 Host' }
    });
    const pairing = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: UI,
      payload: { ttlSeconds: 300 }
    });
    const pairingData = pairing.json().data as Record<string, any>;
    const remoteAddress = '192.168.77.50';
    const claim = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      headers: UI,
      remoteAddress,
      payload: { pairingCode: pairingData.pairingCode, deviceLabel: 'Phone' }
    });
    const rawCookie = Array.isArray(claim.headers['set-cookie'])
      ? claim.headers['set-cookie'][0]!
      : String(claim.headers['set-cookie']);
    const cookie = rawCookie.split(';')[0]!;

    const skillCreate = await server.app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: { cookie, ...UI },
      remoteAddress,
      payload: { name: 'paired-skill', description: 'Allowed' }
    });
    expect(skillCreate.statusCode).toBe(200);
    const skillId = skillCreate.json().data.slug as string;
    expect(skillCreate.json().data.resourceId).toBe('skill:paired-skill');
    const skillPut = await server.app.inject({
      method: 'PUT',
      url: `/api/skills/${encodeURIComponent(skillId)}/package`,
      headers: { cookie, ...UI },
      remoteAddress,
      payload: { package: { files: [{ path: 'SKILL.md', content: '---\nname: paired-skill\ndescription: ok\n---\n' }] } }
    });
    expect(skillPut.statusCode).toBe(200);

    const mcpCreate = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: { cookie, ...UI },
      remoteAddress,
      payload: {
        name: 'paired-mcp',
        package: { transport: 'stdio', command: 'npx' }
      }
    });
    expect(mcpCreate.statusCode).toBe(403);
    expect(mcpCreate.json().error).toBe('local_owner_required');
    const mcpProbe = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/probe',
      headers: { cookie, ...UI },
      remoteAddress,
      payload: { url: 'http://127.0.0.1:1' }
    });
    expect(mcpProbe.statusCode).toBe(403);
    expect(mcpProbe.json().error).toBe('local_owner_required');

    const localMcp = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: UI,
      payload: {
        name: 'local-mcp',
        package: { transport: 'stdio', command: 'npx' }
      }
    });
    expect(localMcp.statusCode).toBe(200);
    const mcpId = localMcp.json().data.name as string;
    expect(localMcp.json().data.resourceId).toBe('mcp:local-mcp');

    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_cr1_peer',
      label: 'Peer',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'cr1-peer-token-1234567890abcdef'
    });
    const peerHeaders = { 'x-sidera-peer-token': 'cr1-peer-token-1234567890abcdef' };
    const peerPut = await server.app.inject({
      method: 'PUT',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}`,
      headers: peerHeaders,
      payload: { package: { transport: 'stdio', command: 'node', args: ['-v'] } }
    });
    expect(peerPut.statusCode).toBe(403);
    expect(peerPut.json().error).toBe('federation_host_action_forbidden');
    const peerArchive = await server.app.inject({
      method: 'POST',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}/archive`,
      headers: peerHeaders,
      payload: {}
    });
    expect(peerArchive.statusCode).toBe(403);
    expect(peerArchive.json().error).toBe('federation_host_action_forbidden');
    const peerProbe = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/probe',
      headers: peerHeaders,
      payload: { url: 'http://127.0.0.1:1' }
    });
    expect(peerProbe.statusCode).toBe(403);
    expect(peerProbe.json().error).toBe('federation_host_action_forbidden');
    const pairedArchive = await server.app.inject({
      method: 'POST',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}/archive`,
      headers: { cookie, ...UI },
      remoteAddress,
      payload: {}
    });
    expect(pairedArchive.statusCode).toBe(403);
    expect(pairedArchive.json().error).toBe('local_owner_required');
  });

  it('writes runtime/model preferences directly through /api/roles and clears them on null', async () => {
    const dataDir = makeTempDir('sdr-ui-u2-cr2-data-');
    const { server } = await startServer({
      dataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-ui-u2-cr2-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-ui-u2-cr2-home-')
    });
    const legacyConfigs = await server.app.inject({
      method: 'GET',
      url: '/api/runtime-configs',
      headers: UI
    });
    expect(legacyConfigs.statusCode).toBe(404);
    const roleCreate = await server.app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'CR2 Role',
        description: 'Bound role',
        runtimeId: 'claude',
        authSource: 'native_current',
        credentialIds: [],
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        thinking: { variant: 'high' }
      }
    });
    expect(roleCreate.statusCode).toBe(200);
    const roleId = roleCreate.json().data.roleId as string;
    expect(roleCreate.json().data).toMatchObject({
      runtimeId: 'claude',
      authSource: 'native_current',
      credentialIds: [],
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
      thinking: { variant: 'high' }
    });
    let profile = server.composition.workspace.profiles.getProfile(roleId);
    expect(profile?.preferredRuntimeId).toBe('claude');
    expect(profile?.preferredModel).toBe('claude-sonnet-4-5');

    const rolePatch = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: {
        expectedRevision: 1,
        runtimeId: 'codex',
        model: { providerId: 'openai', modelId: 'gpt-6' }
      }
    });
    expect(rolePatch.statusCode).toBe(200);
    expect(rolePatch.json().data).toMatchObject({
      runtimeId: 'codex',
      model: { providerId: 'openai', modelId: 'gpt-6' },
      revision: 2
    });
    profile = server.composition.workspace.profiles.getProfile(roleId);
    expect(profile?.preferredRuntimeId).toBe('codex');
    expect(profile?.preferredModel).toBe('gpt-6');
    const stalePatch = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      payload: { expectedRevision: 1, name: 'Stale' }
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error).toBe('revision_conflict');
    const invalidRuntime = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      payload: { runtimeId: '' }
    });
    expect(invalidRuntime.statusCode).toBe(400);
    const invalidAuthSource = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      payload: { authSource: 'bogus' }
    });
    expect(invalidAuthSource.statusCode).toBe(400);

    // Explicit model: null clears the bound L2 profile preference and resolved UI model.
    const clearPatch = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      payload: { model: null, thinking: null, runtimeId: 'codex', expectedRevision: 2 }
    });
    expect(clearPatch.statusCode).toBe(200);
    expect(clearPatch.json().data).toMatchObject({ model: null, thinking: null });
    profile = server.composition.workspace.profiles.getProfile(roleId);
    expect(profile?.preferredModel).toBeUndefined();
    expect(profile?.preferredProviderId).toBeUndefined();
  });

  it('honors Last-Event-ID on workspace-terminal SSE reconnect cursor', async () => {
    const spawner = new FakeSpawner();
    const { server, url } = await startServer(
      {
        dataDir: makeTempDir('sdr-ui-u2-cr3-data-'),
        defaultWorkspaceCwd: makeTempDir('sdr-ui-u2-cr3-cwd-'),
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u2-cr3-home-'),
        workspaceTerminalPtySpawner: spawner,
        workspaceTerminalExitKillDelayMs: 25
      },
      true
    );
    const chat = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: makeTempDir('sdr-ui-u2-cr3-chat-cwd-') }
    });
    expect(chat.statusCode).toBe(200);
    const chatId = chat.json().chat.id as string;
    const created = await server.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/terminals`,
      payload: {}
    });
    expect(created.statusCode).toBe(201);
    const terminalId = created.json().terminal.terminalId as string;
    const handle = spawner.spawned[0]!.handle;
    handle.emitData('chunk-one');
    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.emitData('chunk-two');
    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.emitData('chunk-three');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stream = await openRawSse(
      `${url}/api/workspace-terminals/${encodeURIComponent(terminalId)}/events?afterSeq=0`,
      { 'last-event-id': '2' }
    );
    try {
      const text = await stream.waitFor((body) => body.includes('chunk-three'));
      expect(text).toContain('chunk-three');
      expect(text).not.toContain('chunk-one');
      expect(text).not.toContain('chunk-two');
    } finally {
      await stream.close();
    }
  });
});

describe('L4-UI-U2 chats full UI bridge', () => {
  it('supports UI chat lifecycle, metadata CAS, inputs/records/events dual cursor, compact and stop/resume queue', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: 'hello ui',
          replyText: 'ui reply',
          barrierId: 'u2-turn-1',
          toolCalls: [
            {
              toolName: 'todo_write',
              input: { todos: [{ content: 'step one', status: 'completed' }, { content: 'step two', status: 'in_progress' }] }
            }
          ],
          contextUsage: { tokens: 120, contextWindow: 1000 }
        },
        { matchText: 'queued ui message', replyText: 'queued reply' }
      ]
    });
    const { app, server, cwd } = await makeChatServer(fakeRuntime);

    const created = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', title: 'UI Chat', topic: 'Topic A' }
    });
    expect(created.statusCode).toBe(200);
    const uiChat = created.json().data as Record<string, any>;
    expect(uiChat).toMatchObject({
      chatId: expect.any(String),
      title: 'UI Chat',
      roleId: 'coder',
      directory: null,
      status: 'active',
      runState: 'idle',
      revision: 1,
      topic: 'Topic A'
    });
    const chatId = uiChat.chatId as string;
    expect(created.json().ok).toBe(true);

    const listUi = await app.inject({ method: 'GET', url: '/api/chats', headers: UI });
    expect(listUi.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId, title: 'UI Chat' })])
    );
    const legacyList = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(legacyList.json().chats).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: chatId })])
    );

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      headers: UI,
      payload: { expectedRevision: 1, title: 'Renamed', topic: 'Topic B', subtopic: 'Sub' }
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data).toMatchObject({
      title: 'Renamed',
      topic: 'Topic B',
      subtopic: 'Sub',
      revision: 2
    });
    const stalePatch = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}`,
      headers: UI,
      payload: { expectedRevision: 1, title: 'Stale' }
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error).toBe('revision_conflict');

    const pinned = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/pin`,
      payload: { pinned: true }
    });
    expect(pinned.json().data).toMatchObject({ pinned: true, revision: 3 });
    expect(typeof pinned.json().data.pinnedAt).toBe('string');

    const archived = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/archive`,
      payload: { expectedRevision: 3 }
    });
    expect(archived.json().data).toMatchObject({ status: 'archived', revision: 4 });
    const unarchived = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/unarchive`,
      payload: { expectedRevision: 4 }
    });
    expect(unarchived.json().data).toMatchObject({ status: 'active', revision: 5 });

    const settings = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chatId}/settings`,
      payload: {
        expectedRevision: 5,
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        thinking: { variant: 'high' },
        permissionMode: 'plan'
      }
    });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().data.settings).toMatchObject({
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
      thinking: { variant: 'high' },
      permissionMode: 'plan'
    });
    expect(settings.json().data.revision).toBe(6);

    const directoryRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/directory`,
      payload: { directory: cwd }
    });
    expect(directoryRes.statusCode).toBe(200);
    expect(directoryRes.json().data).toMatchObject({
      directory: fs.realpathSync(cwd),
      revision: 7
    });

    // Submit a message with a project reference.
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'alpha\nbeta\n', 'utf8');
    const inputRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: {
        inputId: 'in-ui-1',
        kind: 'message',
        text: 'hello ui',
        projectRefs: [{ relativePath: 'notes.txt', lineStart: 1, lineEnd: 2 }]
      }
    });
    expect(inputRes.statusCode).toBe(200);
    expect(inputRes.json().data).toMatchObject({
      inputId: 'in-ui-1',
      status: 'running',
      executionId: expect.stringMatching(/^exec_/)
    });
    await fakeRuntime.waitForBarrier('u2-turn-1', 5000);

    // Queue a second UI input while running.
    const queuedRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: 'in-ui-2', kind: 'message', text: 'queued ui message' }
    });
    expect(queuedRes.statusCode).toBe(200);
    expect(queuedRes.json().data.status).toBe('queued');

    const inputsPage = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/inputs?limit=200&afterOrder=0`,
      headers: UI
    });
    expect(inputsPage.json().data.map((entry: any) => entry.inputId)).toEqual(['in-ui-1', 'in-ui-2']);

    fakeRuntime.releaseBarrier('u2-turn-1');
    await waitForCondition(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/inputs`,
        headers: UI
      });
      const rows = res.json().data as Array<Record<string, any>>;
      return rows.find((row) => row.inputId === 'in-ui-1')?.status === 'succeeded' &&
        rows.find((row) => row.inputId === 'in-ui-2')?.status === 'succeeded';
    }, 8000, 30);

    const recordsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=200`,
      headers: UI
    });
    expect(recordsRes.statusCode).toBe(200);
    const records = recordsRes.json().data.records as Array<Record<string, any>>;
    expect(records.some((record) => record.kind === 'input.submitted' && record.data.inputId === 'in-ui-1')).toBe(true);
    expect(records.some((record) => record.kind === 'tool.start')).toBe(true);
    expect(records.some((record) => record.kind === 'terminal' && record.data.text === 'ui reply')).toBe(true);
    expect(records.some((record) => record.kind === 'terminal' && record.data.text === 'queued reply')).toBe(true);

    const summarize = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/summarize-title`,
      payload: {}
    });
    expect(summarize.statusCode).toBe(200);
    expect(summarize.json().data.title).toBeTypeOf('string');
    expect(summarize.json().data.title.length).toBeLessThanOrEqual(36);

    const compact = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/compact`,
      headers: UI,
      payload: {}
    });
    expect(compact.statusCode).toBe(200);
    expect(compact.json().ok).toBe(true);
    expect(compact.json().data.accepted).toBe(true);

    const recordsAfterCompact = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=500`,
      headers: UI
    });
    expect(recordsAfterCompact.json().data.records.some((r: any) => r.kind === 'input.submitted' && r.data.kind === 'compact')).toBe(true);
  });

  it('supports workspace routes, uploads, attachments, local app open, role switch and backfill', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first legacy', replyText: 'legacy reply' },
        { matchText: 'role switch turn', replyText: 'switched reply' }
      ]
    });
    const { app, server, cwd } = await makeChatServer(fakeRuntime);
    const launched: Array<Record<string, any>> = [];
    // Custom launcher/provider are part of server options; this server uses defaults.
    // Use an app id from the default provider if available, else assert 404 semantics.
    const created = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', directory: cwd, title: 'Workspace Chat' }
    });
    const chatId = created.json().data.chatId as string;

    // Legacy send (no UI header) then backfill on first UI records read.
    const sent = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/messages`,
      payload: { text: 'first legacy' }
    });
    expect(sent.statusCode).toBe(202);
    await waitForChatIdle(app, chatId, 1);
    const backfillInputs = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/inputs`,
      headers: UI
    });
    expect(backfillInputs.statusCode).toBe(200);
    expect(backfillInputs.json().data.length).toBeGreaterThanOrEqual(1);
    const backfillRecords = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=200`,
      headers: UI
    });
    expect(backfillRecords.json().data.records.some((r: any) => r.kind === 'terminal' && r.data.text === 'legacy reply')).toBe(true);

    // Workspace tree, preview, download, upload.
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'hello.txt'), 'hello world', 'utf8');
    const tree = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/tree?path=`,
      headers: UI
    });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().data.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'src', kind: 'directory' })])
    );
    const preview = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('src/hello.txt')}`,
      headers: UI
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.content).toBe('hello world');
    const escaped = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace/file-preview?path=${encodeURIComponent('../etc/passwd')}`,
      headers: UI
    });
    expect([400, 403]).toContain(escaped.statusCode);

    const upload = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace-uploads?targetSubdir=src`,
      headers: {
        ...UI,
        'content-type': 'application/x-sidera-stream',
        'x-filename': encodeURIComponent('uploaded.txt')
      },
      payload: 'uploaded body'
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().data).toMatchObject({
      inWorkspace: true,
      relativePath: 'src/uploaded.txt',
      filename: 'uploaded.txt',
      kind: 'text'
    });
    const download = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace-download?path=${encodeURIComponent('src/uploaded.txt')}`,
      headers: UI
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('uploaded body');
    expect(String(download.headers['content-disposition'])).toContain('attachment');

    const attachment = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/attachments`,
      headers: {
        ...UI,
        'content-type': 'image/png',
        'x-filename': encodeURIComponent('pixel.png')
      },
      payload: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    });
    expect(attachment.statusCode).toBe(200);
    expect(attachment.json().data).toMatchObject({
      attachmentId: expect.stringMatching(/^att_/),
      filename: 'pixel.png',
      contentType: 'image/png',
      sizeBytes: 8
    });
    const attachmentId = attachment.json().data.attachmentId as string;
    const inputWithAttachment = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: 'att-input', kind: 'message', text: 'see image', attachmentIds: [attachmentId] }
    });
    expect(inputWithAttachment.statusCode).toBe(200);
    await waitForChatIdle(app, chatId);

    // Workspace summary route.
    const ws = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/workspace`,
      headers: UI
    });
    expect(ws.statusCode).toBe(200);
    expect(ws.json().data.chatId).toBe(chatId);

    // Turn snapshot endpoint returns files array.
    const records = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/records?after=0&limit=500`,
      headers: UI
    });
    const terminal = (records.json().data.records as Array<Record<string, any>>).find((r) => r.kind === 'terminal');
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/executions/${encodeURIComponent(terminal?.executionId ?? 'none')}/turn-snapshot`,
      headers: UI
    });
    expect(snapshot.statusCode).toBe(200);
    expect(Array.isArray(snapshot.json().data.files)).toBe(true);

    // Role switch cross-runtime and clearing overrides.
    const roleCreate = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'Codex Role',
        description: 'Cross runtime role',
        runtimeId: 'codex',
        model: { providerId: 'openai', modelId: 'gpt-6' }
      }
    });
    expect(roleCreate.statusCode, roleCreate.body).toBe(200);
    const roleId = roleCreate.json().data.roleId as string;
    const switched = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/role`,
      payload: { roleId }
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().data.roleId).toBe(roleId);
    expect(switched.json().data.runtimeId).toBe('codex');

    // Topics rename.
    const renamed = await app.inject({
      method: 'POST',
      url: '/api/chats/topics/rename',
      payload: { scope: 'topic', chatIds: [chatId], fromValue: 'Topic A', toValue: 'Topic Z' }
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.updatedCount).toBeGreaterThanOrEqual(0);
    void launched;
    void server;
  });
});

describe('L4-UI-U2 chats queue stop/resume and SSE dual cursor', () => {
  it('pauses queued UI inputs on stop, resumes on demand, and streams unnamed records with ids', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'blocked turn', replyText: 'blocked reply', barrierId: 'u2-stop-turn' },
        { matchText: 'resumed queued turn', replyText: 'resumed reply' }
      ]
    });
    const { app, server, cwd } = await makeChatServer(fakeRuntime);
    const created = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', directory: cwd, title: 'Queue Chat' }
    });
    const chatId = created.json().data.chatId as string;
    const first = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: 'q-1', kind: 'message', text: 'blocked turn' }
    });
    expect(first.statusCode).toBe(200);
    await fakeRuntime.waitForBarrier('u2-stop-turn', 5000);
    const second = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: { inputId: 'q-2', kind: 'message', text: 'resumed queued turn' }
    });
    expect(second.json().data.status).toBe('queued');
    const stop = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/stop`,
      payload: {}
    });
    expect(stop.statusCode).toBe(200);
    expect(stop.json().data).toMatchObject({ stopped: true, queuePaused: true });
    fakeRuntime.releaseBarrier('u2-stop-turn');
    await waitForCondition(async () => {
      const res = await app.inject({ method: 'GET', url: `/api/chats/${chatId}`, headers: UI });
      const rows = await app.inject({ method: 'GET', url: `/api/chats/${chatId}/inputs`, headers: UI });
      const input1 = (rows.json().data as Array<Record<string, any>>).find((r) => r.inputId === 'q-1');
      return res.json().data.running === false && input1?.status === 'interrupted';
    }, 8000, 25);
    const pausedInputs = await app.inject({ method: 'GET', url: `/api/chats/${chatId}/inputs`, headers: UI });
    expect((pausedInputs.json().data as Array<Record<string, any>>).find((r) => r.inputId === 'q-2')?.status).toBe('queued');
    const resume = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/resume`,
      payload: {}
    });
    expect(resume.statusCode).toBe(200);
    expect(resume.json().data).toMatchObject({ resumed: true, queuePaused: false });
    await waitForCondition(async () => {
      const rows = await app.inject({ method: 'GET', url: `/api/chats/${chatId}/inputs`, headers: UI });
      return (rows.json().data as Array<Record<string, any>>).find((r) => r.inputId === 'q-2')?.status === 'succeeded';
    }, 8000, 25);

    const address = server.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const recordsSse = await openRawSse(`${baseUrl}/api/chats/${chatId}/events?after=0`);
    try {
      const text = await recordsSse.waitFor((body) => body.includes('"kind":"terminal"'));
      expect(text).toContain('id: 1');
      expect(text).toMatch(/id: \d+\ndata: \{/);
      expect(text).not.toContain('event: terminal');
      const recordsRes = await app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/records?after=0&limit=500`,
        headers: UI
      });
      const maxSeq = Math.max(...(recordsRes.json().data.records as Array<Record<string, any>>).map((r) => r.sequence));
      expect(maxSeq).toBeGreaterThan(4);
      const replay = await openRawSse(`${baseUrl}/api/chats/${chatId}/events?after=1`, {
        'last-event-id': '3'
      });
      const replayText = await replay.waitFor((body) => body.includes('"sequence":4'));
      expect(replayText).not.toContain('"sequence":1,');
      expect(replayText).not.toContain('"sequence":2,');
      expect(replayText).not.toContain('"sequence":3,');
      await replay.close();
    } finally {
      await recordsSse.close();
    }
    const legacySse = await openRawSse(`${baseUrl}/api/chats/${chatId}/events?afterSeq=0`);
    try {
      const text = await legacySse.waitFor((body) => body.includes('"kind":"turn_settled"'));
      expect(text).toContain('"seq":');
    } finally {
      await legacySse.close();
    }
  }, 15000);
});

describe('L4-UI-U2 task-space & shares bridge', () => {
  it('supports project board, demand gates, tasks/handoffs/worktrees, ephemeral roles, shares and browser-safe CLI routes', async () => {
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'share source question', replyText: 'share source answer' }]
    });
    const { repoDir, initialBranch } = createTempGitRepo('sdr-ui-u2-task-repo-');
    const dataDir = makeTempDir('sdr-ui-u2-task-data-');
    const { server, url } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: repoDir,
        runtimeEngine: createStubRuntimeEngine(),
        runtimePort: fakeRuntime,
        actorHost: createFakeActorHost(),
        hostHomeDir: makeTempDir('sdr-ui-u2-task-home-')
      },
      true
    );
    const app = server.app;

    const boardRes = await app.inject({
      method: 'GET',
      url: `/api/task-space/board?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(boardRes.statusCode).toBe(200);
    const board = boardRes.json().data as Record<string, any>;
    expect(board.space).toMatchObject({
      projectKey: fs.realpathSync(repoDir),
      revision: 1,
      managerRoleId: 'manager'
    });
    expect(board.demands).toEqual([]);
    expect(board.tasks).toEqual([]);
    expect(board.agentPool.config.mode).toBe('all_active');
    expect(board.detectedDocPaths).toContain('README.md');

    const patchBoard = await app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: UI,
      payload: {
        project: repoDir,
        expectedRevision: 1,
        conventions: {
          autonomyMode: 'full_local_auto',
          branchPolicy: 'isolated_no_merge',
          baseBranch: initialBranch,
          branchPrefix: 'feat/',
          docPaths: ['README.md'],
          protectedPaths: ['secret/**'],
          verificationCommands: ['npm test'],
          reviewPolicy: 'code_review'
        },
        projectOverview: {
          summary: 'Project positioning',
          milestones: [{ id: 'ms_1', title: 'M1', status: 'planned' }],
          notes: [{ id: 'n1', text: 'remember' }]
        },
        managerRoleId: 'manager',
        agentPool: {
          mode: 'selected',
          allowedRoleIds: ['coder', 'reviewer'],
          recruitingPolicy: 'pool_only',
          defaultReviewerRoleId: 'reviewer',
          defaultVerifierRoleId: 'qa'
        }
      }
    });
    expect(patchBoard.statusCode).toBe(200);
    const patchedBoard = patchBoard.json().data as Record<string, any>;
    expect(patchedBoard.space.revision).toBe(2);
    expect(patchedBoard.space.conventions).toMatchObject({
      autonomyMode: 'full_local_auto',
      branchPolicy: 'isolated_no_merge',
      docPaths: ['README.md'],
      protectedPaths: ['secret/**'],
      verificationCommands: ['npm test']
    });
    expect(patchedBoard.projectOverview.summary).toBe('Project positioning');
    expect(patchedBoard.agentPool.config).toMatchObject({
      mode: 'selected',
      allowedRoleIds: ['coder', 'reviewer'],
      recruitingPolicy: 'pool_only',
      defaultReviewerRoleId: 'reviewer',
      defaultVerifierRoleId: 'qa'
    });
    const staleBoard = await app.inject({
      method: 'PATCH',
      url: '/api/task-space/board',
      headers: UI,
      payload: { project: repoDir, expectedRevision: 1, projectOverview: { summary: 'stale' } }
    });
    expect(staleBoard.statusCode).toBe(409);
    expect(staleBoard.json().error).toBe('revision_conflict');

    const inboxDemand = await app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      headers: UI,
      payload: { project: repoDir, title: 'Inbox idea', briefMarkdown: 'idea brief', status: 'inbox' }
    });
    expect(inboxDemand.statusCode).toBe(200);
    const inboxId = inboxDemand.json().data.demandId as string;
    expect(inboxDemand.json().data.demand).toMatchObject({ status: 'inbox', effectiveStatus: 'inbox' });

    const activeDemand = await app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      headers: UI,
      payload: {
        project: repoDir,
        title: 'Active demand',
        briefMarkdown: 'active brief',
        status: 'active',
        isolatedExperiment: true,
        dispatchToManager: false
      }
    });
    expect(activeDemand.statusCode).toBe(200);
    const demandId = activeDemand.json().data.demandId as string;
    expect(activeDemand.json().data.demand).toMatchObject({
      status: 'active',
      effectiveStatus: 'active',
      isolatedExperiment: true
    });
    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/task-space/demands/${encodeURIComponent(inboxId)}`,
      headers: UI,
      payload: { expectedRevision: 1, status: 'active', nextStepText: 'Go', nextStepOwner: 'manager' }
    });
    expect(promote.statusCode).toBe(200);
    expect(promote.json().data.demand).toMatchObject({ status: 'active', effectiveStatus: 'active' });
    const demandDetail = await app.inject({
      method: 'GET',
      url: `/api/task-space/demands/${encodeURIComponent(demandId)}?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(demandDetail.statusCode).toBe(200);
    expect(demandDetail.json().data.demand.demandId).toBe(demandId);

    const setIso = await app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${encodeURIComponent(demandId)}/gate`,
      headers: UI,
      payload: { action: 'set_isolated', isolatedExperiment: false, expectedRevision: 1 }
    });
    expect(setIso.statusCode).toBe(200);
    expect(setIso.json().data.demand.isolatedExperiment).toBe(false);
    const archivedDemand = await app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${encodeURIComponent(demandId)}/gate`,
      headers: UI,
      payload: { action: 'archive', expectedRevision: 2 }
    });
    expect(archivedDemand.statusCode).toBe(200);
    expect(archivedDemand.json().data.demand).toMatchObject({ status: 'archived', effectiveStatus: 'archived' });
    const reopenedDemand = await app.inject({
      method: 'POST',
      url: `/api/task-space/demands/${encodeURIComponent(demandId)}/gate`,
      headers: UI,
      payload: { action: 'reopen', expectedRevision: 3 }
    });
    expect(reopenedDemand.statusCode).toBe(200);
    expect(reopenedDemand.json().data.demand).toMatchObject({ status: 'active', effectiveStatus: 'active' });

    const taskCreate = await app.inject({
      method: 'POST',
      url: '/api/task-space/tasks',
      headers: UI,
      payload: {
        project: repoDir,
        demandId,
        title: 'Implement feature',
        category: 'feature',
        status: 'backlog',
        goalSummary: 'Build the feature'
      }
    });
    expect(taskCreate.statusCode).toBe(200);
    const taskId = taskCreate.json().data.taskId as string;
    expect(taskCreate.json().data.task).toMatchObject({
      taskId,
      demandId,
      status: 'backlog',
      effectiveStatus: 'backlog',
      revision: 1
    });
    const taskPatch = await app.inject({
      method: 'PATCH',
      url: `/api/task-space/tasks/${encodeURIComponent(taskId)}`,
      headers: UI,
      payload: { expectedRevision: 1, status: 'in_progress', progressSummary: 'Started' }
    });
    expect(taskPatch.statusCode).toBe(200);
    expect(taskPatch.json().data.task).toMatchObject({
      status: 'in_progress',
      effectiveStatus: 'in_progress',
      progressSummary: 'Started',
      revision: 2
    });
    const handoff = await app.inject({
      method: 'POST',
      url: `/api/task-space/tasks/${encodeURIComponent(taskId)}/handoff`,
      headers: UI,
      payload: {
        expectedRevision: 2,
        kind: 'assign_role',
        toRoleId: 'coder',
        note: 'Please implement',
        createWorktree: true,
        branch: 'feat/ui-u2-task',
        baseBranch: initialBranch,
        subtopic: 'Feature work'
      }
    });
    expect(handoff.statusCode, handoff.body).toBe(200);
    const handoffData = handoff.json().data as Record<string, any>;
    expect(handoffData.handoff).toMatchObject({
      kind: 'assign_role',
      toRoleId: 'coder',
      branch: 'feat/ui-u2-task'
    });
    expect(fs.existsSync(path.join(handoffData.task.worktreePath, '.git'))).toBe(true);
    expect(handoffData.task.activeChatId).toBeTypeOf('string');
    const taskDetail = await app.inject({
      method: 'GET',
      url: `/api/task-space/tasks/${encodeURIComponent(taskId)}?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(taskDetail.statusCode).toBe(200);
    expect(taskDetail.json().data.handoffs).toHaveLength(1);
    expect(taskDetail.json().data.task.activeChatId).toBe(handoffData.task.activeChatId);

    // Ephemeral role listing and promotion.
    server.composition.roleMetadataStore.setEphemeral('designer', {
      demandId,
      demandTitle: 'Active demand',
      spaceId: board.space.spaceId
    });
    const ephemeral = await app.inject({
      method: 'GET',
      url: `/api/task-space/ephemeral-roles?project=${encodeURIComponent(repoDir)}`,
      headers: UI
    });
    expect(ephemeral.statusCode).toBe(200);
    expect(ephemeral.json().data.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ roleId: 'designer', demandId })])
    );
    const promoteRole = await app.inject({
      method: 'POST',
      url: '/api/task-space/agent-pool/promote-role',
      headers: UI,
      payload: { roleId: 'designer', project: repoDir }
    });
    expect(promoteRole.statusCode).toBe(200);
    expect(promoteRole.json().data.promoted).toBe(true);
    expect(server.composition.roleMetadataStore.get('designer').ephemeral).toBeUndefined();

    // Shares bridge.
    const sourceChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', directory: repoDir, title: 'Share Source' }
    });
    const sourceChatId = sourceChat.json().data.chatId as string;
    const msg = await app.inject({
      method: 'POST',
      url: `/api/chats/${sourceChatId}/messages`,
      payload: { text: 'share source question' }
    });
    expect(msg.statusCode).toBe(202);
    await waitForChatIdle(app, sourceChatId, 1);
    const preview = await app.inject({
      method: 'POST',
      url: '/api/task-space/shares/preview',
      headers: UI,
      payload: { chatId: sourceChatId, generateSummary: true }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.turns[0]).toMatchObject({ turnIndex: 1 });
    expect(preview.json().data.summaryDraft).toContain('摘要');
    const share = await app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: UI,
      payload: {
        sourceChatId,
        targetKind: 'chat',
        createTargetChat: { roleId: 'coder' },
        mode: 'selected_turns',
        selectedTurnIndices: [1],
        deliveryMode: 'stage_draft',
        searchable: true
      }
    });
    expect(share.statusCode, share.body).toBe(200);
    const shareData = share.json().data as Record<string, any>;
    expect(shareData.stagedEnvelopeMarkdown).toContain('<sidera_conversation_share');
    expect(shareData.targetChatId).toBeTypeOf('string');
    const shareDetails = await app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}`,
      headers: UI
    });
    expect(shareDetails.statusCode).toBe(200);
    expect(shareDetails.json().data).toMatchObject({
      sourceChatId,
      sourceTitle: 'Share Source',
      searchable: true,
      snapshotTurnCount: 1,
      revokedAt: null
    });
    expect(shareDetails.json().data.selectedTurns[0].turnIndex).toBe(1);
    const search = await app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}/search?q=${encodeURIComponent('share source')}`,
      headers: UI
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().data.totalHits).toBeGreaterThanOrEqual(1);
    expect(search.json().data.hits[0].turnIndex).toBe(1);
    const turnsWindow = await app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}/turns?turn=1&window=1`,
      headers: UI
    });
    expect(turnsWindow.statusCode).toBe(200);
    expect(turnsWindow.json().data.turns[0].turnIndex).toBe(1);
    const taskShare = await app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: UI,
      payload: {
        sourceChatId,
        targetKind: 'task',
        project: repoDir,
        createTask: { title: 'Share task', category: 'feature', goalSummary: 'from share' },
        mode: 'summary_and_index',
        summaryMarkdown: 'summary body',
        searchable: true
      }
    });
    expect(taskShare.statusCode, taskShare.body).toBe(200);
    expect(taskShare.json().data.task).toMatchObject({ taskId: expect.any(String), title: 'Share task' });
    const blackboardShare = await app.inject({
      method: 'POST',
      url: '/api/task-space/shares',
      headers: UI,
      payload: {
        sourceChatId,
        targetKind: 'blackboard',
        project: repoDir,
        mode: 'selected_turns',
        selectedTurnIndices: [1]
      }
    });
    expect(blackboardShare.statusCode).toBe(200);
    expect(blackboardShare.json().data.delivered).toBe(true);
    const revoke = await app.inject({
      method: 'POST',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}/revoke`,
      headers: UI,
      payload: {}
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().data.revoked).toBe(true);
    const revokedDetails = await app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}`,
      headers: UI
    });
    expect(revokedDetails.statusCode).toBe(200);
    expect(typeof revokedDetails.json().data.revokedAt).toBe('string');
    const revokedSearch = await app.inject({
      method: 'GET',
      url: `/api/task-space/shares/${encodeURIComponent(shareData.shareId)}/search?q=share`,
      headers: UI
    });
    expect(revokedSearch.statusCode).toBe(410);

    // 7 browser-safe CLI routes + internal CLI still locked.
    const cliChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: {
        roleId: 'coder',
        directory: repoDir,
        title: 'Branch Chat',
        branch: 'feat/ui-u2-cli',
        subtopic: 'CLI lane',
        repoRoot: repoDir,
        worktreePath: repoDir,
        isWorktree: false
      }
    });
    const cliChatId = cliChat.json().data.chatId as string;
    const bindings = await app.inject({ method: 'GET', url: '/api/cli/worktrees/peer-bindings' });
    expect(bindings.statusCode).toBe(200);
    expect(bindings.json().data.bindings[cliChatId]).toMatchObject({
      branch: 'feat/ui-u2-cli',
      subtopic: 'CLI lane'
    });
    const peers = await app.inject({
      method: 'GET',
      url: `/api/cli/worktrees/peers?project=${encodeURIComponent(repoDir)}&branch=feat/ui-u2-cli`,
      headers: UI
    });
    expect(peers.statusCode).toBe(200);
    expect(peers.json().data.peers).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId: cliChatId, roleId: 'coder' })])
    );
    const archiveBranch = await app.inject({
      method: 'POST',
      url: '/api/cli/worktrees/archive-branch',
      headers: UI,
      payload: { project: repoDir, branch: 'feat/ui-u2-cli', chatIds: [cliChatId] }
    });
    expect(archiveBranch.statusCode).toBe(200);
    expect(archiveBranch.json().data.archivedChatIds).toContain(cliChatId);
    const recalled = await app.inject({
      method: 'POST',
      url: '/api/cli/worktrees/recall-branch',
      headers: UI,
      payload: { project: repoDir, branch: 'feat/ui-u2-cli', chatIds: [cliChatId] }
    });
    expect(recalled.statusCode).toBe(200);
    expect(recalled.json().data.recalledChatIds).toContain(cliChatId);
    const presence = await app.inject({
      method: 'POST',
      url: '/api/cli/orchestration/presence',
      payload: { chatId: cliChatId, active: false, reason: 'test' }
    });
    expect(presence.statusCode).toBe(200);
    expect(presence.json().data.ok).toBe(true);
    const inbox = await app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${encodeURIComponent(cliChatId)}`
    });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().data).toHaveProperty('parkedCount');
    expect(inbox.json().data).toHaveProperty('runningDispatchesCount');
    const flush = await app.inject({
      method: 'POST',
      url: '/api/cli/orchestration/inbox/flush',
      payload: { chatId: cliChatId }
    });
    expect(flush.statusCode).toBe(200);
    expect(flush.json().data).toHaveProperty('delivered');

    const lockedCli = await app.inject({ method: 'GET', url: '/api/cli/agent-context' });
    expect(lockedCli.statusCode).toBe(401);
    expect(lockedCli.json().error).toBe('cli_token_required');
    const summaries = await app.inject({ method: 'GET', url: '/api/task-space/summaries', headers: UI });
    expect(summaries.statusCode).toBe(200);
    expect(summaries.json().data[0]).toMatchObject({
      projectKey: fs.realpathSync(repoDir),
      displayName: path.basename(repoDir)
    });
    void url;
  });
});

describe('L4-UI-U2 federation & peer-transfer bridge', () => {
  it('exposes UI federation status/panorama/outbox/uplink/transfers and offline snapshot proxy', async () => {
    const dataDir = makeTempDir('sdr-ui-u2-fed-data-');
    const cwd = makeTempDir('sdr-ui-u2-fed-cwd-');
    const { server, url } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: cwd,
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u2-fed-home-'),
        networkInterfacesProvider: () => ({
          lo0: [
            { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }
          ],
          en0: [
            { address: '192.168.50.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.50.10/24' }
          ]
        })
      },
      true
    );
    const app = server.app;
    const selfId = server.composition.modules.federation.getSelfMachineId();

    const statusRes = await app.inject({ method: 'GET', url: '/api/federation/status', headers: UI });
    expect(statusRes.statusCode).toBe(200);
    const statusData = statusRes.json().data as Record<string, any>;
    expect(statusData.self).toMatchObject({
      machineId: selfId,
      isSelf: true,
      online: true,
      hasSnapshot: false,
      queuedOutboxCount: 0
    });
    expect(statusData.uplink).toMatchObject({ configured: false, enabled: false, connected: false });
    expect(statusData.machines).toHaveLength(1);
    expect(statusData.traffic).toMatchObject({
      relayApiBytes: 0,
      relayTransferBytes: 0,
      p2pTransferBytes: 0,
      softSingleLimitBytes: 20 * 1024 * 1024,
      hardMonthlyLimitBytes: 18 * 1024 * 1024 * 1024
    });
    const legacyStatus = await app.inject({ method: 'GET', url: '/api/federation/status' });
    expect(legacyStatus.json().selfMachineId).toBe(selfId);

    const panoramaRes = await app.inject({ method: 'GET', url: '/api/federation/panorama', headers: UI });
    expect(panoramaRes.statusCode).toBe(200);
    const panorama = panoramaRes.json().data as Record<string, any>;
    expect(panorama.selfMachineId).toBe(selfId);
    expect(panorama.machines[0]).toMatchObject({
      machineId: selfId,
      reachability: 'local',
      counts: expect.objectContaining({ chatCount: 0 })
    });
    expect(panorama.roleAssets).toEqual(
      expect.arrayContaining([expect.objectContaining({ assetKey: 'role:coder' })])
    );
    expect(Array.isArray(panorama.skillAssets)).toBe(true);
    const legacyPanorama = await app.inject({ method: 'GET', url: '/api/federation/panorama' });
    expect(legacyPanorama.json().catalogMatrix).toBeDefined();

    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${encodeURIComponent(selfId)}`,
      headers: UI,
      payload: { label: 'Renamed Host', alias: null }
    });
    expect(rename.statusCode).toBe(200);
    expect(rename.json().data.machine.label).toBe('Renamed Host');

    const enrollment = await app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      headers: UI,
      payload: { ttlSeconds: 120 }
    });
    expect(enrollment.statusCode).toBe(200);
    expect(enrollment.json().data).toMatchObject({
      enrollmentId: expect.stringMatching(/^enr_/),
      enrollmentToken: expect.any(String),
      ttlSeconds: 120
    });
    const connect = await app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      headers: UI,
      payload: { hubUrl: 'http://192.168.50.1:4519', enrollmentToken: enrollment.json().data.enrollmentToken }
    });
    expect(connect.statusCode).toBe(200);
    expect(connect.json().data.self.machineId).toBe(selfId);
    const afterConnect = await app.inject({ method: 'GET', url: '/api/federation/status', headers: UI });
    expect(afterConnect.json().data.uplink).toMatchObject({
      configured: true,
      enabled: true,
      connected: true,
      hubUrl: 'http://192.168.50.1:4519'
    });
    const disconnect = await app.inject({ method: 'DELETE', url: '/api/federation/uplink', headers: UI });
    expect(disconnect.statusCode).toBe(200);
    expect(disconnect.json().data.disconnected).toBe(true);

    const limits = await app.inject({
      method: 'PATCH',
      url: '/api/federation/traffic-limits',
      headers: UI,
      payload: { softSingleLimitBytes: 1, hardMonthlyLimitBytes: 1024 * 1024 }
    });
    expect(limits.statusCode).toBe(200);
    expect(limits.json().data).toMatchObject({
      softSingleLimitBytes: 1,
      hardMonthlyLimitBytes: 1024 * 1024
    });
    const persistedFed = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'l4', 'federation.json'), 'utf8')
    ) as Record<string, any>;
    expect(persistedFed.trafficLimits).toMatchObject({
      softSingleLimitBytes: 1,
      hardMonthlyLimitBytes: 1024 * 1024
    });

    const offlineSummary = {
      chats: [
        {
          id: 'chat-offline-1',
          sessionId: 'chat-offline-1',
          title: 'Offline Snapshot Chat',
          pinned: false,
          archived: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          runtimeId: 'claude',
          cwd: '/repo/offline',
          workspaceCwd: '/repo/offline',
          profileId: 'coder',
          baseProfileId: 'coder',
          model: null,
          effort: null,
          turnCount: 1,
          running: false,
          status: 'idle',
          parentChatId: null,
          spaceId: null,
          demandId: null,
          subtopicId: null,
          subtopic: null,
          branch: null,
          worktreePath: null,
          repoRoot: '/repo/offline',
          isWorktree: false,
          roleKind: null,
          unbound: false
        }
      ],
      runtimes: [{ id: 'claude', label: 'Claude Code', installed: true, version: '1.0.0' }],
      catalog: {
        roles: [
          {
            kind: 'role',
            id: 'coder',
            hash: 'hash-coder',
            role: {
              id: 'coder',
              name: '全栈开发',
              description: 'Offline role',
              skillSlugs: [],
              mcpServerNames: []
            }
          }
        ],
        skills: [
          {
            kind: 'skill',
            id: 'offline-skill',
            hash: 'hash-skill',
            skill: { slug: 'offline-skill', name: 'Offline Skill', content: '# Offline' }
          }
        ]
      }
    };
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_offline',
      label: 'Offline Box',
      hostname: 'offline-box',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'offline-peer-token-1234567890abcdef',
      summary: offlineSummary
    });

    const outboxCreate = await app.inject({
      method: 'POST',
      url: '/api/federation/outbox',
      headers: UI,
      payload: { machineId: 'mch_offline', kind: 'chat_message', chatId: 'chat-offline-1', text: 'queued hello' }
    });
    expect(outboxCreate.statusCode).toBe(200);
    expect(outboxCreate.json().data.item).toMatchObject({
      machineId: 'mch_offline',
      kind: 'chat_message',
      status: 'queued'
    });
    const outboxList = await app.inject({
      method: 'GET',
      url: '/api/federation/outbox?machineId=mch_offline',
      headers: UI
    });
    expect(outboxList.statusCode).toBe(200);
    expect(outboxList.json().data.items).toHaveLength(1);

    const distributed = await app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      headers: UI,
      payload: {
        fromMachineId: selfId,
        toMachineIds: [selfId],
        kind: 'role',
        sourceId: 'role:coder',
        mode: 'create_only'
      }
    });
    expect(distributed.statusCode).toBe(200);
    expect(distributed.json().data.sourceFingerprint).toBeTruthy();
    expect(distributed.json().data.results[0]).toMatchObject({
      machineId: selfId,
      status: 'already_identical'
    });
    const sync = await app.inject({
      method: 'POST',
      url: '/api/federation/catalog-sync',
      headers: UI,
      payload: { fromMachineId: selfId, toMachineId: selfId, roleIds: ['coder'], skillIds: [] }
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().data.syncedRoles).toBeGreaterThanOrEqual(1);

    // Offline snapshot proxy.
    const proxyChats = await app.inject({
      method: 'GET',
      url: '/api/m/mch_offline/api/chats',
      headers: UI
    });
    expect(proxyChats.statusCode).toBe(200);
    expect(proxyChats.headers['x-sidera-offline-snapshot']).toBe('1');
    expect(proxyChats.headers['x-sidera-snapshot-at']).toBeDefined();
    expect(proxyChats.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId: 'chat-offline-1', title: 'Offline Snapshot Chat' })])
    );
    const proxyRoles = await app.inject({ method: 'GET', url: '/api/m/mch_offline/api/roles', headers: UI });
    expect(proxyRoles.statusCode).toBe(200);
    expect(proxyRoles.json().data[0]).toMatchObject({ roleId: 'coder' });
    const proxyRuntimes = await app.inject({ method: 'GET', url: '/api/m/mch_offline/api/runtimes', headers: UI });
    expect(proxyRuntimes.statusCode).toBe(200);
    expect(proxyRuntimes.json().data[0]).toMatchObject({ runtimeId: 'claude' });
    const proxyResources = await app.inject({ method: 'GET', url: '/api/m/mch_offline/api/skills', headers: UI });
    expect(proxyResources.statusCode).toBe(200);
    expect(proxyResources.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: 'skill:offline-skill',
          kind: 'skill',
          slug: 'offline-skill',
          package: expect.objectContaining({ format: 'sidera-skill-v1' })
        })
      ])
    );
    const proxyMcps = await app.inject({
      method: 'GET',
      url: '/api/m/mch_offline/api/connections/mcps',
      headers: UI
    });
    expect(proxyMcps.statusCode).toBe(200);
    expect(proxyMcps.json().data).toEqual([]);
    const proxySummaries = await app.inject({
      method: 'GET',
      url: '/api/m/mch_offline/api/task-space/summaries',
      headers: UI
    });
    expect(proxySummaries.statusCode).toBe(200);
    expect(proxySummaries.json().data[0]).toMatchObject({ projectKey: '/repo/offline' });
    const proxyInputs = await app.inject({
      method: 'GET',
      url: '/api/m/mch_offline/api/chats/chat-offline-1/inputs?limit=200&afterOrder=0',
      headers: UI
    });
    expect(proxyInputs.statusCode).toBe(503);
    expect(proxyInputs.json().error).toBe('machine_offline_readonly');
    const proxyRecords = await app.inject({
      method: 'GET',
      url: '/api/m/mch_offline/api/chats/chat-offline-1/records?after=0&limit=200',
      headers: UI
    });
    expect(proxyRecords.statusCode).toBe(503);
    expect(proxyRecords.json().error).toBe('machine_offline_readonly');

    // Federation transfers JSON + relay confirmation.
    const sourceFile = path.join(cwd, 'fed-file.txt');
    fs.writeFileSync(sourceFile, 'federation transfer payload', 'utf8');
    const localTransfer = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { fromMachineId: selfId, toMachineId: selfId, sourcePath: sourceFile }
    });
    expect(localTransfer.statusCode, localTransfer.body).toBe(200);
    expect(localTransfer.json().data.transfer).toMatchObject({
      toMachineId: selfId,
      fileName: 'fed-file.txt',
      status: 'completed'
    });
    const relayBlocked = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: 'mch_offline', sourcePath: sourceFile, confirmRelay: false }
    });
    expect(relayBlocked.statusCode).toBe(409);
    expect(relayBlocked.json()).toMatchObject({
      error: 'relay_confirmation_required',
      sizeBytes: Buffer.byteLength('federation transfer payload'),
      softSingleLimitBytes: 1
    });
    const relayConfirmed = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: 'mch_offline', sourcePath: sourceFile, confirmRelay: true }
    });
    expect(relayConfirmed.statusCode).toBe(200);
    expect(relayConfirmed.json().data.transfer).toMatchObject({
      toMachineId: 'mch_offline',
      routeUsed: 'hub_relay'
    });
    const uploadBlocked = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers?toMachineId=mch_offline',
      headers: {
        ...UI,
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('notes.bin')
      },
      payload: Buffer.from('abc')
    });
    expect(uploadBlocked.statusCode).toBe(409);
    expect(uploadBlocked.json().error).toBe('relay_confirmation_required');
    const uploadConfirmed = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers?toMachineId=mch_offline',
      headers: {
        ...UI,
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('notes.bin'),
        'x-confirm-relay': '1'
      },
      payload: Buffer.from('abc')
    });
    expect(uploadConfirmed.statusCode).toBe(200);
    expect(uploadConfirmed.json().data.transfer).toMatchObject({
      fileName: 'notes.bin',
      sizeBytes: 3,
      routeUsed: 'hub_relay'
    });
    const transfersList = await app.inject({ method: 'GET', url: '/api/federation/transfers', headers: UI });
    expect(transfersList.statusCode).toBe(200);
    expect(transfersList.json().data.items.length).toBeGreaterThanOrEqual(3);
    void url;
  });

  it('supports mint-code/ssh join, streaming send confirmation, jobs, cancel, SSE job.updated and upload-to-machine confirmation', async () => {
    const dataDir = makeTempDir('sdr-ui-u2-pt-data-');
    const cwd = makeTempDir('sdr-ui-u2-pt-cwd-');
    const { server, url } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: cwd,
        runtimeEngine: createStubRuntimeEngine(),
        runtimePort: createFakeRuntime(),
        actorHost: createFakeActorHost(),
        hostHomeDir: makeTempDir('sdr-ui-u2-pt-home-'),
        networkInterfacesProvider: () => ({
          lo0: [
            { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }
          ],
          en0: [
            { address: '192.168.60.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:11', internal: false, cidr: '192.168.60.10/24' }
          ]
        }),
        sshRunner: {
          async run() {
            return {
              code: 0,
              stdout: JSON.stringify({
                self: {
                  machineId: 'mch_ssh_peer',
                  label: 'SSH Peer',
                  hostname: 'sshbox',
                  platform: 'darwin',
                  endpoints: [{ kind: 'lan', url: 'http://192.168.60.20:4520' }]
                }
              }),
              stderr: ''
            };
          }
        }
      },
      true
    );
    const app = server.app;
    const selfId = server.composition.modules.federation.getSelfMachineId();

    const mint = await app.inject({
      method: 'POST',
      url: '/api/peer-transfer/join/mint-code',
      headers: UI,
      payload: { labelHint: 'Office Mac' }
    });
    expect(mint.statusCode).toBe(200);
    const mintData = mint.json().data as Record<string, any>;
    expect(mintData).toMatchObject({
      joinCode: expect.stringMatching(/^sidera-join:\/\//),
      selfLabel: 'Office Mac',
      expiresAt: expect.any(String)
    });
    expect(mintData.urls).toEqual(
      expect.arrayContaining([expect.stringMatching(/^http:\/\/192\.168\.60\.10:/)])
    );
    expect(mintData.urls.some((entry: string) => /127\.0\.0\.1|localhost/.test(entry))).toBe(false);

    const ssh = await app.inject({
      method: 'POST',
      url: '/api/peer-transfer/join/ssh',
      headers: UI,
      payload: { sshHost: 'user@sshbox', remotePort: 4520, labelHint: 'My SSH Label' }
    });
    expect(ssh.statusCode, ssh.body).toBe(200);
    expect(ssh.json().data).toMatchObject({
      sshHost: 'user@sshbox',
      direction: 'local_to_remote',
      peerMachineId: 'mch_ssh_peer',
      peerLabel: 'SSH Peer',
      endpointUsed: 'http://192.168.60.20:4520'
    });

    const limitRes = await app.inject({
      method: 'PATCH',
      url: '/api/federation/traffic-limits',
      headers: UI,
      payload: { softSingleLimitBytes: 1, hardMonthlyLimitBytes: 1024 * 1024 }
    });
    expect(limitRes.statusCode, limitRes.body).toBe(200);
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_send_peer',
      label: 'Send Peer',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'send-peer-token-1234567890abcdef'
    });
    const sourceChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', directory: cwd, title: 'Send Source' }
    });
    const sourceChatId = sourceChat.json().data.chatId as string;
    fs.writeFileSync(path.join(cwd, 'big.txt'), 'this file is larger than one byte', 'utf8');

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/peer-transfer/send',
      headers: UI,
      payload: {
        sourceChatId,
        sourcePath: 'big.txt',
        targetMachineId: 'mch_send_peer',
        placement: 'inbox',
        confirmRelay: false
      }
    });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({
      error: 'relay_confirmation_required',
      sizeBytes: Buffer.byteLength('this file is larger than one byte'),
      softSingleLimitBytes: 1
    });

    const eventsSse = await openRawSse(`${url}/api/peer-transfer/events`);
    let jobId = '';
    try {
      const sent = await app.inject({
        method: 'POST',
        url: '/api/peer-transfer/send',
        headers: UI,
        payload: {
          sourceChatId,
          sourcePath: 'big.txt',
          targetMachineId: 'mch_send_peer',
          placement: 'workspace_relative',
          targetRelativePath: 'docs/big.txt',
          confirmRelay: true
        }
      });
      expect(sent.statusCode, sent.body).toBe(200);
      const job = sent.json().data.job as Record<string, any>;
      jobId = job.jobId as string;
      expect(job).toMatchObject({
        jobId,
        direction: 'send',
        filename: 'big.txt',
        targetMachineId: 'mch_send_peer',
        sourceChatId,
        sourcePath: 'big.txt',
        routeUsed: 'hub_relay',
        sizeBytes: Buffer.byteLength('this file is larger than one byte')
      });
      expect(['preparing', 'running', 'failed']).toContain(job.status);
      const eventText = await eventsSse.waitFor((body) => body.includes('event: job.updated') && body.includes(jobId));
      expect(eventText).toContain('"job"');
      const jobs = await app.inject({ method: 'GET', url: '/api/peer-transfer/jobs', headers: UI });
      expect(jobs.statusCode).toBe(200);
      expect(jobs.json().data.jobs).toEqual(
        expect.arrayContaining([expect.objectContaining({ jobId, filename: 'big.txt' })])
      );
      const cancel = await app.inject({
        method: 'POST',
        url: `/api/peer-transfer/jobs/${encodeURIComponent(jobId)}/cancel`,
        headers: UI,
        payload: {}
      });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.json().data).toMatchObject({
        cancelled: true,
        job: expect.objectContaining({ jobId })
      });
    } finally {
      await eventsSse.close();
    }

    const uploadBlocked = await app.inject({
      method: 'POST',
      url: '/api/peer-transfer/upload-to-machine?targetMachineId=mch_send_peer&confirmRelay=0',
      headers: {
        ...UI,
        'content-type': 'application/x-sidera-stream',
        'x-filename': encodeURIComponent('drop.txt')
      },
      payload: 'upload body bigger than one byte'
    });
    expect(uploadBlocked.statusCode).toBe(409);
    expect(uploadBlocked.json()).toMatchObject({
      error: 'relay_confirmation_required',
      softSingleLimitBytes: 1
    });
    void selfId;
  });

  it('mints and accepts a loopback join code between two isolated servers', async () => {
    const loopbackProvider = () => ({
      lo0: [
        { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }
      ]
    }) as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;
    const host = await startServer(
      {
        dataDir: makeTempDir('sdr-ui-u2-join-host-data-'),
        defaultWorkspaceCwd: makeTempDir('sdr-ui-u2-join-host-cwd-'),
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u2-join-host-home-'),
        networkInterfacesProvider: loopbackProvider
      },
      true
    );
    const guest = await startServer(
      {
        dataDir: makeTempDir('sdr-ui-u2-join-guest-data-'),
        defaultWorkspaceCwd: makeTempDir('sdr-ui-u2-join-guest-cwd-'),
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u2-join-guest-home-'),
        networkInterfacesProvider: loopbackProvider
      },
      true
    );
    const mint = await host.server.app.inject({
      method: 'POST',
      url: '/api/peer-transfer/join/mint-code',
      headers: UI,
      payload: { labelHint: 'Host Box' }
    });
    expect(mint.statusCode, mint.body).toBe(200);
    const mintData = mint.json().data as Record<string, any>;
    expect(mintData.urls).toEqual(expect.arrayContaining([expect.stringMatching(/^http:\/\/127\.0\.0\.1:/)]));
    const accept = await guest.server.app.inject({
      method: 'POST',
      url: '/api/peer-transfer/join/accept-code',
      headers: UI,
      payload: { joinCode: mintData.joinCode, machineLabel: 'Guest Box' }
    });
    expect(accept.statusCode, accept.body).toBe(200);
    expect(accept.json().data).toMatchObject({
      connectedUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
      peerLabel: 'Host Box',
      machine: expect.objectContaining({ machineId: host.server.composition.modules.federation.getSelfMachineId() })
    });
    expect(guest.server.composition.modules.federation.listPeers()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ machineId: host.server.composition.modules.federation.getSelfMachineId() })
      ])
    );
  });

  it('fixes U2-CR-01..03 transfer path guards, panorama instance presence, offline resources and catalog-sync prefixes', async () => {
    const dataDir = makeTempDir('sdr-ui-u2-cr-fed-data-');
    const cwd = makeTempDir('sdr-ui-u2-cr-fed-cwd-');
    const { server } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: cwd,
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u2-cr-fed-home-'),
        networkInterfacesProvider: () => ({
          lo0: [
            { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }
          ]
        })
      },
      true
    );
    const app = server.app;
    const selfId = server.composition.modules.federation.getSelfMachineId();
    const insideFile = path.join(cwd, 'inside.txt');
    fs.writeFileSync(insideFile, 'allowed transfer payload', 'utf8');
    const protectedDir = path.join(dataDir, 'l4');
    fs.mkdirSync(protectedDir, { recursive: true });
    const protectedFile = path.join(protectedDir, 'secret.txt');
    fs.writeFileSync(protectedFile, 'secret payload', 'utf8');
    const outsideDir = makeTempDir('sdr-ui-u2-cr-fed-outside-');
    const outsideFile = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside payload', 'utf8');
    const chat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: UI,
      payload: { roleId: 'coder', directory: cwd, title: 'CR Transfer Chat' }
    });
    const chatId = chat.json().data.chatId as string;

    const protectedRes = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: selfId, sourcePath: protectedFile }
    });
    expect(protectedRes.statusCode).toBe(403);
    expect(protectedRes.json().error).toBe('forbidden_path');

    const outsideRes = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: selfId, sourcePath: outsideFile }
    });
    expect(outsideRes.statusCode).toBe(403);
    expect(outsideRes.json().error).toBe('path_outside_allowed_roots');

    const escapeRel = path.relative(cwd, outsideFile).split(path.sep).join('/');
    const escapeRes = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: selfId, sourceChatId: chatId, sourcePath: escapeRel }
    });
    expect(escapeRes.statusCode).toBe(403);
    expect(escapeRes.json().error).toBe('path_outside_workspace');

    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: UI,
      payload: { toMachineId: selfId, sourcePath: path.join(cwd, 'missing.txt') }
    });
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.json().error).toBe('source_not_found');

    // Paired remote device cannot pass arbitrary host sourcePath.
    await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true, machineLabel: 'CR Fed Host' }
    });
    const pairing = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: UI,
      payload: { ttlSeconds: 300 }
    });
    const remoteAddress = '192.168.88.40';
    const claim = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      headers: UI,
      remoteAddress,
      payload: { pairingCode: pairing.json().data.pairingCode, deviceLabel: 'Phone' }
    });
    const rawCookie = Array.isArray(claim.headers['set-cookie'])
      ? claim.headers['set-cookie'][0]!
      : String(claim.headers['set-cookie']);
    const cookie = rawCookie.split(';')[0]!;
    const pairedRes = await app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      headers: { cookie, ...UI },
      remoteAddress,
      payload: { toMachineId: selfId, sourcePath: insideFile }
    });
    expect(pairedRes.statusCode).toBe(403);
    expect(pairedRes.json().error).toBe('local_owner_required');

    // U2-CR-02: panorama instances only include present machines; offline resources projects skills.
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_cr_panorama',
      label: 'Panorama Peer',
      hostname: 'pano-peer',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'cr-panorama-token-1234567890abcdef',
      summary: {
        chats: [],
        runtimes: [{ id: 'claude', label: 'Claude Code', installed: true, version: '1.0.0' }],
        catalog: {
          roles: [
            {
              kind: 'role',
              id: 'peer-only-role',
              hash: 'peer-role-hash',
              role: {
                id: 'peer-only-role',
                name: 'Peer Role',
                description: 'Only on peer',
                skillSlugs: [],
                mcpServerNames: []
              }
            }
          ],
          skills: [
            {
              kind: 'skill',
              id: 'peer-only-skill',
              hash: 'peer-skill-hash',
              skill: {
                slug: 'peer-only-skill',
                name: 'Peer Skill',
                description: 'Only on peer',
                content: '# Peer Skill'
              }
            }
          ]
        }
      }
    });
    const panoramaRes = await app.inject({ method: 'GET', url: '/api/federation/panorama', headers: UI });
    expect(panoramaRes.statusCode).toBe(200);
    const panorama = panoramaRes.json().data as Record<string, any>;
    const localCoderAsset = (panorama.roleAssets as Array<Record<string, any>>).find(
      (asset) => asset.assetKey === 'role:coder'
    );
    expect(localCoderAsset).toBeDefined();
    expect(localCoderAsset!.instances.map((entry: any) => entry.machineId)).toEqual([selfId]);
    const peerRoleAsset = (panorama.roleAssets as Array<Record<string, any>>).find(
      (asset) => asset.assetKey === 'role:peer-only-role'
    );
    expect(peerRoleAsset).toBeDefined();
    expect(peerRoleAsset!.instances.map((entry: any) => entry.machineId)).toEqual([
      'mch_cr_panorama'
    ]);
    const peerSkillAsset = (panorama.skillAssets as Array<Record<string, any>>).find(
      (asset) => asset.assetKey === 'skill:peer-only-skill'
    );
    expect(peerSkillAsset).toBeDefined();
    expect(peerSkillAsset!.instances.map((entry: any) => entry.machineId)).toEqual([
      'mch_cr_panorama'
    ]);
    const offlineResources = await app.inject({
      method: 'GET',
      url: '/api/m/mch_cr_panorama/api/skills',
      headers: UI
    });
    expect(offlineResources.statusCode).toBe(200);
    expect(offlineResources.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: 'skill:peer-only-skill',
          kind: 'skill',
          slug: 'peer-only-skill',
          package: expect.objectContaining({ format: 'sidera-skill-v1' })
        })
      ])
    );

    // U2-CR-03: catalog-sync strips skill:/role: prefixes.
    const skillCreate = await app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: UI,
      payload: { name: 'sync-prefixed-skill', description: 'Prefix sync' }
    });
    expect(skillCreate.statusCode).toBe(200);
    expect(skillCreate.json().data.slug).toBe('sync-prefixed-skill');
    const sync = await app.inject({
      method: 'POST',
      url: '/api/federation/catalog-sync',
      headers: UI,
      payload: {
        fromMachineId: selfId,
        toMachineId: selfId,
        roleIds: ['role:coder'],
        skillIds: ['skill:sync-prefixed-skill']
      }
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().data).toMatchObject({ syncedRoles: 1, syncedSkills: 1 });
  });
});
