import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startLocalHttpMcpServer, type LocalHttpMcpServer } from '@sidera/agent';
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
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const mcpServers: LocalHttpMcpServer[] = [];

const UI = { 'x-sidera-client': 'ui' } as const;

afterEach(async () => {
  for (const mcp of mcpServers.splice(0).reverse()) {
    try {
      await mcp.close();
    } catch {
      // Best-effort cleanup.
    }
  }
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
      // Aborted SSE connections are expected in cleanup.
    }
  })();
  return {
    status: response.status,
    headers: response.headers,
    async waitFor(predicate, timeoutMs = 4000) {
      const start = Date.now();
      for (;;) {
        if (predicate(text)) return text;
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for SSE content. Got: ${text}`);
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

class FakePtyHandle implements PtyProcessHandle {
  readonly pid: number;
  readonly inputs: string[] = [];
  readonly controls: string[] = [];
  readonly signals: NodeJS.Signals[] = [];
  exited = false;
  private readonly dataListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly diagnosticListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly exitListeners: Array<(event: PtyExitEvent) => void> = [];

  constructor(pid: number) {
    this.pid = pid;
  }

  onData(listener: (chunk: Buffer | string) => void): void {
    this.dataListeners.push(listener);
  }

  onDiagnostic(listener: (chunk: Buffer | string) => void): void {
    this.diagnosticListeners.push(listener);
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

describe('L4-UI-U1 server contract bridge', () => {
  it('publishes named ui-events with monotonic ids and exposes /api/ui-events over SSE', async () => {
    const { server, url } = await startServer(
      {
        dataDir: makeTempDir('sdr-ui-u1-events-data-'),
        defaultWorkspaceCwd: makeTempDir('sdr-ui-u1-events-cwd-'),
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u1-events-home-')
      },
      true
    );
    const stream = await openRawSse(`${url}/api/ui-events`);
    try {
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toContain('text/event-stream');
      const sync = await server.app.inject({ method: 'POST', url: '/api/runtimes/sync', payload: {} });
      expect(sync.statusCode).toBe(200);
      await stream.waitFor((text) => text.includes('event: catalog.changed') && text.includes('id: 1'));
      expect(stream.text()).toContain('"type":"catalog.changed"');
      expect(stream.text()).toContain('"resource":"runtimes"');

      const created = await server.app.inject({
        method: 'POST',
        url: '/api/skills',
        payload: { name: 'events-skill', description: 'Events test' }
      });
      expect(created.statusCode).toBe(200);
      await stream.waitFor(
        (text) => text.includes('event: catalog.changed') && text.includes('id: 2')
      );
      expect(stream.text()).toContain('"resource":"resources"');
    } finally {
      await stream.close();
    }
  });

  it('implements runtime brands, installs, auth-status, usage projection, updates, sync and preferences with dual protocol', async () => {
    const baseEngine = createStubRuntimeEngine({
      models: {
        claude: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', effortLevels: ['low', 'high'] }],
        codex: [{ id: 'gpt-6', label: 'GPT 6' }]
      },
      authStatuses: {
        claude: { authenticated: true, method: 'api-key', accountLabel: 'dev@example.com' }
      },
      updates: {
        claude: {
          runtimeId: 'claude',
          currentVersion: '1.0.0',
          latestVersion: '1.2.0',
          updateAvailable: true
        },
        codex: {
          runtimeId: 'codex',
          currentVersion: '2.0.0',
          latestVersion: '2.0.0',
          updateAvailable: false
        }
      }
    });
    const runtimeEngine: RuntimeEngine = {
      ...baseEngine,
      async upgrade(runtimeId) {
        return {
          runtimeId,
          kind: 'upgraded',
          previousVersion: '1.0.0',
          installedVersion: '1.2.0',
          output: 'upgraded in test'
        };
      }
    };
    const dataDir = makeTempDir('sdr-ui-u1-runtimes-data-');
    const { server, url } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: makeTempDir('sdr-ui-u1-runtimes-cwd-'),
        runtimeEngine,
        hostHomeDir: makeTempDir('sdr-ui-u1-runtimes-home-')
      },
      true
    );

    const brands = await server.app.inject({ method: 'GET', url: '/api/runtime-brands' });
    expect(brands.statusCode).toBe(200);
    expect(brands.json().ok).toBe(true);
    const brandList = brands.json().data as Array<Record<string, any>>;
    expect(brandList).toHaveLength(17);
    expect(brandList.find((entry) => entry.kind === 'muse')?.name).toBe('Muse Code');
    expect(brandList.every((entry) => entry.icons?.light && entry.icons?.dark)).toBe(true);

    const legacyList = await server.app.inject({ method: 'GET', url: '/api/runtimes' });
    expect(legacyList.statusCode).toBe(200);
    expect(legacyList.json().runtimes).toHaveLength(3);
    expect(legacyList.json().ok).toBeUndefined();

    const uiList = await server.app.inject({ method: 'GET', url: '/api/runtimes', headers: UI });
    expect(uiList.statusCode).toBe(200);
    const uiListBody = uiList.json() as Record<string, any>;
    expect(uiListBody.ok).toBe(true);
    expect(uiListBody.preferences.claude).toBe('claude');
    expect(uiListBody.runtimes).toHaveLength(3);
    expect(uiListBody.data).toHaveLength(2);
    const claudeInstall = uiListBody.data.find((entry: any) => entry.runtimeId === 'claude');
    expect(claudeInstall).toMatchObject({
      runtimeId: 'claude',
      kind: 'claude',
      version: '1.0.0',
      installed: true,
      brand: { kind: 'claude', name: 'Claude Code' }
    });
    expect(claudeInstall.capabilities.session.status).toBe('supported');
    expect(claudeInstall.capabilities.permissionModes.constraints.supportedModes).toContain('plan');

    const authStatus = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/claude/auth-status'
    });
    expect(authStatus.statusCode).toBe(200);
    const authData = authStatus.json().data as Record<string, any>;
    expect(authData.runtimeId).toBe('claude');
    expect(authData.auth).toMatchObject({
      providerId: 'anthropic',
      status: 'present',
      connectionCount: 1,
      method: 'api-key',
      accountLabel: 'dev@example.com'
    });
    expect(authData.models[0]).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
      isDefault: true
    });
    expect(authData.models[0].efforts).toEqual(['low', 'high']);

    const usageUi = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=all&refresh=1',
      headers: UI
    });
    expect(usageUi.statusCode).toBe(200);
    const usageData = usageUi.json().data as Record<string, any>;
    expect(usageData.refreshing).toBe(false);
    expect(Array.isArray(usageData.availableProviders)).toBe(true);
    expect(usageData.totals).toHaveProperty('succeeded');
    expect(usageData.totals).toHaveProperty('failed');
    expect(Array.isArray(usageData.series)).toBe(true);
    expect(Array.isArray(usageData.byModel)).toBe(true);
    expect(Array.isArray(usageData.byProvider)).toBe(true);
    expect(Array.isArray(usageData.byRuntimeKind)).toBe(true);
    expect(Array.isArray(usageData.byRole)).toBe(true);

    const usageLegacy = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=all&refresh=0'
    });
    expect(usageLegacy.statusCode).toBe(200);
    expect(usageLegacy.json().totals).toBeDefined();
    expect(usageLegacy.json().data).toBeUndefined();

    const executable = path.join(dataDir, 'custom-claude');
    writeFile(executable, '#!/bin/sh\nexit 0\n', 0o755);
    const register = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes',
      payload: { kind: 'claude', executablePath: executable }
    });
    expect(register.statusCode).toBe(200);
    expect(register.json().ok).toBe(true);
    expect(register.json().data).toMatchObject({
      runtimeId: 'claude',
      executablePath: executable,
      installed: true
    });
    const missingRegister = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes',
      payload: { kind: 'claude', executablePath: path.join(dataDir, 'missing') }
    });
    expect(missingRegister.statusCode).toBe(400);
    expect(missingRegister.json().error).toBe('binary_not_found');

    const preference = await server.app.inject({
      method: 'PUT',
      url: '/api/runtimes/preferences/claude',
      payload: { runtimeId: 'codex' }
    });
    expect(preference.statusCode).toBe(200);
    expect(preference.json()).toMatchObject({ ok: true, data: { kind: 'claude', runtimeId: 'codex' } });
    const afterPref = await server.app.inject({ method: 'GET', url: '/api/runtimes', headers: UI });
    expect(afterPref.json().preferences.claude).toBe('codex');
    const settings = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'l4', 'runtime-settings.json'), 'utf8')
    ) as Record<string, any>;
    expect(settings.preferences.claude).toBe('codex');
    expect(settings.binaryPaths.claude).toBe(executable);

    const sync = await server.app.inject({ method: 'POST', url: '/api/runtimes/sync', payload: {} });
    expect(sync.statusCode).toBe(200);
    expect(sync.json()).toMatchObject({ ok: true, data: { synced: true } });
    expect(sync.json().data.count).toBeGreaterThanOrEqual(2);

    const checkCallsBefore = baseEngine.checkUpdateCalls.length;
    const updates = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/updates?refresh=1',
      headers: UI
    });
    expect(updates.statusCode).toBe(200);
    const updatesBody = updates.json().data as Record<string, any>;
    expect(updatesBody.items.claude).toMatchObject({
      runtimeId: 'claude',
      kind: 'claude',
      status: 'update_available',
      installedVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateAvailable: true,
      canOneClickUpdate: true
    });
    expect(updatesBody.items.codex.status).toBe('up_to_date');
    expect(updatesBody.jobs).toBeTypeOf('object');
    expect(baseEngine.checkUpdateCalls.length).toBeGreaterThan(checkCallsBefore);
    const callsAfterFirst = baseEngine.checkUpdateCalls.length;
    await server.app.inject({ method: 'GET', url: '/api/runtimes/updates?refresh=0', headers: UI });
    expect(baseEngine.checkUpdateCalls.length).toBe(callsAfterFirst);

    const singleUpdate = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes/claude/update',
      payload: {}
    });
    expect(singleUpdate.statusCode).toBe(200);
    const singleJob = singleUpdate.json().data as Record<string, any>;
    expect(singleJob.jobId).toMatch(/^rtjob-/);
    expect(singleJob.runtimeId).toBe('claude');
    await waitForCondition(async () => {
      const res = await server.app.inject({
        method: 'GET',
        url: '/api/runtimes/updates?refresh=0',
        headers: UI
      });
      const job = (res.json().data as Record<string, any>).jobs[singleJob.jobId];
      return job?.status === 'succeeded';
    }, 4000, 25);

    const batchUpdate = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes/updates/batch',
      payload: { runtimeIds: ['codex'] }
    });
    expect(batchUpdate.statusCode).toBe(200);
    expect(Array.isArray(batchUpdate.json().data.jobs)).toBe(true);
    expect(batchUpdate.json().data.jobs).toHaveLength(1);
    expect(batchUpdate.json().data.jobs[0].runtimeId).toBe('codex');

    // Proxy/peer host action guard also covers the new update routes.
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_u1_peer',
      label: 'U1 Peer',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'u1-runtime-peer-token-1234567890'
    });
    const peerUpdate = await server.app.inject({
      method: 'POST',
      url: '/api/runtimes/updates/batch',
      headers: { 'x-sidera-peer-token': 'u1-runtime-peer-token-1234567890' },
      payload: { runtimeIds: ['claude'] }
    });
    expect(peerUpdate.statusCode).toBe(403);
    expect(peerUpdate.json().error).toBe('federation_host_action_forbidden');
    const proxyUpdate = await server.app.inject({
      method: 'POST',
      url: '/api/m/mch_remote/api/runtimes/claude/update',
      payload: {}
    });
    expect(proxyUpdate.statusCode).toBe(403);
    expect(proxyUpdate.json().error).toBe('federation_host_action_forbidden');
    expect(url).toContain('http://127.0.0.1:');
  }, 20_000);

  it('bridges runtime-configs, roles CAS/resources mapping, resources packages and agent-builder turns', async () => {
    const dataDir = makeTempDir('sdr-ui-u1-studio-data-');
    const { server } = await startServer({
      dataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-ui-u1-studio-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-ui-u1-studio-home-'),
      aiDraftGenerator: async (request) => {
        if (request.request.includes('slow')) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return {
          name: 'AI Draft Role',
          description: request.request,
          appendSystemPrompt: 'AI generated instructions'
        };
      }
    });

    const legacyConfigs = await server.app.inject({
      method: 'GET',
      url: '/api/runtime-configs',
      headers: UI
    });
    expect(legacyConfigs.statusCode).toBe(404);
    const legacyResources = await server.app.inject({
      method: 'GET',
      url: '/api/resources',
      headers: UI
    });
    expect(legacyResources.statusCode).toBe(404);
    const initialRoles = await server.app.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(initialRoles.statusCode).toBe(200);
    expect(initialRoles.json().ok).toBe(true);
    const initialRoleList = initialRoles.json().data as Array<Record<string, any>>;
    expect(initialRoleList.find((entry) => entry.roleId === 'manager')).toBeDefined();
    expect(initialRoleList.every((entry) => typeof entry.runtimeId === 'string')).toBe(true);

    const skillCreated = await server.app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: UI,
      payload: {
        name: 'role-skill',
        description: 'Role skill'
      }
    });
    expect(skillCreated.statusCode).toBe(200);
    const skillResource = skillCreated.json().data as Record<string, any>;
    expect(skillResource).toMatchObject({
      slug: 'role-skill',
      resourceId: 'skill:role-skill',
      kind: 'skill',
      name: 'role-skill',
      archived: false,
      revision: 1
    });
    expect(skillResource.package.files[0].path).toBe('SKILL.md');
    const skillPackage = await server.app.inject({
      method: 'GET',
      url: '/api/skills/role-skill/package'
    });
    expect(skillPackage.statusCode).toBe(200);
    expect(skillPackage.json().data.files[0].content).toContain('role-skill');

    const mcpCreated = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: UI,
      payload: {
        name: 'role-mcp',
        description: 'Role MCP',
        package: { transport: 'stdio', command: 'npx' }
      }
    });
    expect(mcpCreated.statusCode).toBe(200);
    expect(mcpCreated.json().data).toMatchObject({
      resourceId: 'mcp:role-mcp',
      kind: 'mcp',
      revision: 1
    });
    const mcpPackagePut = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/role-mcp',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: { transport: 'stdio', command: 'node', args: ['-v'] }
      }
    });
    expect(mcpPackagePut.statusCode).toBe(200);
    expect(mcpPackagePut.json().data).toMatchObject({
      resourceId: 'mcp:role-mcp',
      revision: 2,
      package: { transport: 'stdio', command: 'node', args: ['-v'] }
    });
    const mcpPackageGet = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps?includeArchived=true',
      headers: UI
    });
    expect(mcpPackageGet.statusCode).toBe(200);
    const listedMcp = (mcpPackageGet.json().data as Array<Record<string, any>>).find(
      (entry) => entry.resourceId === 'mcp:role-mcp'
    );
    expect(listedMcp!.package.command).toBe('node');

    const skillPackagePut = await server.app.inject({
      method: 'PUT',
      url: '/api/skills/role-skill/package',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: {
          format: 'sidera-skill-v1',
          files: [
            {
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '---\nname: role-skill\ndescription: Role skill updated\n---\nbody\n'
            },
            { path: 'notes/extra.txt', encoding: 'utf8', content: 'extra' }
          ]
        }
      }
    });
    expect(skillPackagePut.statusCode).toBe(200);
    expect(skillPackagePut.json().data.revision).toBe(2);
    const skillPackageAfter = await server.app.inject({
      method: 'GET',
      url: '/api/skills/role-skill/package'
    });
    expect(
      (skillPackageAfter.json().data.files as Array<Record<string, any>>).map((file) => file.path)
    ).toEqual(expect.arrayContaining(['SKILL.md', 'notes/extra.txt']));
    const stalePackagePut = await server.app.inject({
      method: 'PUT',
      url: '/api/skills/role-skill/package',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: {
          files: [{ path: 'SKILL.md', encoding: 'utf8', content: '---\nname: role-skill\ndescription: Role skill\n---\n' }]
        }
      }
    });
    expect(stalePackagePut.statusCode).toBe(409);
    expect(stalePackagePut.json().error).toBe('revision_conflict');

    const roleCreate = await server.app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'UI Planner',
        description: 'Plans work',
        instructions: 'Be careful and concise',
        avatar: 'pixel:reviewer',
        runtimeId: 'claude',
        authSource: 'workbench_credential',
        credentialIds: ['cred-1'],
        resources: [
          { resourceId: 'skill:role-skill', revision: 2 },
          { resourceId: 'mcp:role-mcp', revision: 2 },
          { resourceId: 'mem:default', revision: 1 }
        ],
        permissionMode: 'plan',
        studioAuthority: true,
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        thinking: { variant: 'high' }
      }
    });
    expect(roleCreate.statusCode).toBe(200);
    expect(roleCreate.json().ok).toBe(true);
    const uiRole = roleCreate.json().data as Record<string, any>;
    expect(uiRole).toMatchObject({
      name: 'UI Planner',
      description: 'Plans work',
      instructions: 'Be careful and concise',
      avatar: 'pixel:reviewer',
      runtimeId: 'claude',
      authSource: 'workbench_credential',
      credentialIds: ['cred-1'],
      permissionMode: 'plan',
      studioAuthority: true,
      archived: false,
      revision: 1,
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
      thinking: { variant: 'high' }
    });
    expect(uiRole.runtimeConfigId).toBeUndefined();
    expect(uiRole.roleId).toBeTypeOf('string');
    expect(uiRole.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceId: 'skill:role-skill' }),
        expect.objectContaining({ resourceId: 'mcp:role-mcp' }),
        expect.objectContaining({ resourceId: 'mem:default' })
      ])
    );
    const legacyRoles = await server.app.inject({ method: 'GET', url: '/api/roles' });
    expect(legacyRoles.json().roles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: uiRole.roleId,
          permissions: expect.objectContaining({ mode: 'read-only' }),
          skillSlugs: ['role-skill'],
          mcpServerNames: ['role-mcp']
        })
      ])
    );
    expect(server.composition.roleMetadataStore.get(uiRole.roleId).memoryConnectionIds).toEqual([
      'mem:default'
    ]);

    const uiRoles = await server.app.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(uiRoles.statusCode).toBe(200);
    expect(Array.isArray(uiRoles.json().data)).toBe(true);
    expect(uiRoles.json().data.some((role: any) => role.roleId === uiRole.roleId)).toBe(true);

    const patched = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(uiRole.roleId)}`,
      payload: {
        name: 'UI Planner v2',
        description: 'Plans work v2',
        instructions: 'Updated instructions',
        permissionMode: 'full-access',
        studioAuthority: false,
        runtimeId: 'codex',
        authSource: 'native_current',
        credentialIds: [],
        resources: [{ resourceId: 'skill:role-skill', revision: 2 }],
        model: null,
        thinking: null,
        expectedRevision: 1
      }
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().data).toMatchObject({
      roleId: uiRole.roleId,
      name: 'UI Planner v2',
      instructions: 'Updated instructions',
      permissionMode: 'full-access',
      studioAuthority: false,
      runtimeId: 'codex',
      authSource: 'native_current',
      credentialIds: [],
      revision: 2,
      model: null,
      thinking: null
    });
    expect(patched.json().data.resources).toEqual([
      expect.objectContaining({ resourceId: 'skill:role-skill' })
    ]);
    const stalePatch = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(uiRole.roleId)}`,
      payload: { name: 'Stale', expectedRevision: 1 }
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error).toBe('revision_conflict');

    const archivedRole = await server.app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(uiRole.roleId)}/archive`,
      payload: { expectedRevision: 2 }
    });
    expect(archivedRole.statusCode).toBe(200);
    expect(archivedRole.json().data).toMatchObject({ archived: true, revision: 3 });
    const activeRoles = await server.app.inject({ method: 'GET', url: '/api/roles', headers: UI });
    expect(activeRoles.json().data.some((role: any) => role.roleId === uiRole.roleId)).toBe(false);
    const allRoles = await server.app.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(allRoles.json().data.some((role: any) => role.roleId === uiRole.roleId && role.archived)).toBe(
      true
    );

    const archivedSkill = await server.app.inject({
      method: 'POST',
      url: '/api/skills/role-skill/archive',
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(archivedSkill.statusCode).toBe(200);
    expect(archivedSkill.json().data).toMatchObject({
      resourceId: 'skill:role-skill',
      archived: true,
      revision: 3
    });
    const resourcesActive = await server.app.inject({
      method: 'GET',
      url: '/api/skills',
      headers: UI
    });
    expect(
      resourcesActive.json().data.some((entry: any) => entry.resourceId === 'skill:role-skill')
    ).toBe(false);
    const resourcesAll = await server.app.inject({
      method: 'GET',
      url: '/api/skills?includeArchived=true',
      headers: UI
    });
    expect(
      resourcesAll.json().data.find((entry: any) => entry.resourceId === 'skill:role-skill')
    ).toMatchObject({ archived: true, revision: 3 });

    const builder = await server.app.inject({
      method: 'POST',
      url: '/api/agent-builder/turns',
      payload: { userRequest: 'Build a release manager role', runtimeId: 'claude' }
    });
    expect(builder.statusCode).toBe(200);
    const executionId = builder.json().data.executionId as string;
    expect(builder.json().data.state).toBe('running');
    await waitForCondition(async () => {
      const res = await server.app.inject({
        method: 'GET',
        url: `/api/agent-builder/turns/${encodeURIComponent(executionId)}`
      });
      return res.json().data?.state === 'succeeded';
    }, 3000, 25);
    const builderDone = await server.app.inject({
      method: 'GET',
      url: `/api/agent-builder/turns/${encodeURIComponent(executionId)}`
    });
    expect(builderDone.json().data).toMatchObject({
      executionId,
      state: 'succeeded',
      draft: {
        name: 'AI Draft Role',
        description: 'Build a release manager role',
        instructions: 'AI generated instructions'
      }
    });

    const slowBuilder = await server.app.inject({
      method: 'POST',
      url: '/api/agent-builder/turns',
      payload: { userRequest: 'slow draft request' }
    });
    const slowId = slowBuilder.json().data.executionId as string;
    const interrupted = await server.app.inject({
      method: 'POST',
      url: `/api/agent-builder/turns/${encodeURIComponent(slowId)}/interrupt`,
      payload: {}
    });
    expect(interrupted.statusCode).toBe(200);
    expect(interrupted.json().data).toEqual({ interrupted: true });
    await new Promise((resolve) => setTimeout(resolve, 160));
    const slowDone = await server.app.inject({
      method: 'GET',
      url: `/api/agent-builder/turns/${encodeURIComponent(slowId)}`
    });
    expect(slowDone.json().data.state).toBe('interrupted');
    expect(slowDone.json().data.draft).toBeUndefined();
  }, 20_000);

  it('bridges skills host import/updates, MCP discovery/parse/probe, credentials vault and memory connections', async () => {
    const dataDir = makeTempDir('sdr-ui-u1-conn-data-');
    const homeDir = makeTempDir('sdr-ui-u1-conn-home-');
    const alphaDir = path.join(homeDir, '.agents', 'skills', 'host-alpha');
    const betaDir = path.join(homeDir, '.agents', 'skills', 'host-beta');
    writeFile(
      path.join(alphaDir, 'SKILL.md'),
      '---\nname: host-alpha\ndescription: Alpha host skill\nversion: 1.0.0\n---\nAlpha body\n'
    );
    writeFile(
      path.join(betaDir, 'SKILL.md'),
      '---\nname: host-beta\ndescription: Beta host skill\nversion: 1.0.0\n---\nBeta body\n'
    );
    const secretValue = 'super-secret-mcp-token-value';
    writeFile(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'host-mcp': {
            command: 'node',
            args: ['-e', 'console.log(1)'],
            env: { API_TOKEN: secretValue }
          }
        }
      })
    );
    const { server } = await startServer({
      dataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-ui-u1-conn-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: homeDir
    });

    const discoveredSkills = await server.app.inject({
      method: 'GET',
      url: '/api/skills/host-discovered'
    });
    expect(discoveredSkills.statusCode).toBe(200);
    const skillRows = discoveredSkills.json().data as Array<Record<string, any>>;
    const alphaRow = skillRows.find((row) => row.name === 'host-alpha');
    expect(alphaRow).toMatchObject({
      key: alphaDir,
      name: 'host-alpha',
      description: 'Alpha host skill',
      status: 'new',
      importable: true,
      sources: ['agents'],
      fileCount: 1
    });
    const importedHost = await server.app.inject({
      method: 'POST',
      url: '/api/skills/import-host',
      payload: { keys: [alphaRow!.key] }
    });
    expect(importedHost.statusCode).toBe(200);
    expect(importedHost.json().data.imported).toHaveLength(1);
    expect(importedHost.json().data.imported[0]).toMatchObject({
      resourceId: 'skill:host-alpha',
      slug: 'host-alpha'
    });
    const discoveredAfter = await server.app.inject({
      method: 'GET',
      url: '/api/skills/host-discovered'
    });
    expect(
      (discoveredAfter.json().data as Array<Record<string, any>>).find(
        (row) => row.name === 'host-alpha'
      )?.status
    ).toBe('already_up_to_date');

    writeFile(
      path.join(alphaDir, 'SKILL.md'),
      '---\nname: host-alpha\ndescription: Alpha host skill\nversion: 1.1.0\n---\nAlpha body v2\n'
    );
    const discoveredUpdated = await server.app.inject({
      method: 'GET',
      url: '/api/skills/host-discovered'
    });
    expect(
      (discoveredUpdated.json().data as Array<Record<string, any>>).find(
        (row) => row.name === 'host-alpha'
      )?.status
    ).toBe('update_available');

    const skillUpdatesUi = await server.app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=1',
      headers: UI
    });
    expect(skillUpdatesUi.statusCode).toBe(200);
    const skillUpdatesData = skillUpdatesUi.json().data as Record<string, any>;
    expect(skillUpdatesData.items['skill:host-alpha']).toMatchObject({
      resourceId: 'skill:host-alpha',
      name: 'host-alpha',
      skillSlug: 'host-alpha',
      status: 'update_available',
      updateAvailable: true,
      canOneClickUpdate: true,
      strategy: 'host_directory'
    });
    expect(skillUpdatesData.jobs).toBeTypeOf('object');
    const skillUpdatesLegacy = await server.app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=0'
    });
    expect(skillUpdatesLegacy.json().items['host-alpha']).toBeDefined();
    expect(Array.isArray(skillUpdatesLegacy.json().jobs)).toBe(true);
    expect(skillUpdatesLegacy.json().ok).toBeUndefined();

    const singleSkillUpdate = await server.app.inject({
      method: 'POST',
      url: `/api/skills/${encodeURIComponent('skill:host-alpha')}/update`,
      headers: UI,
      payload: {}
    });
    expect(singleSkillUpdate.statusCode).toBe(200);
    const skillJob = singleSkillUpdate.json().data as Record<string, any>;
    expect(skillJob).toMatchObject({
      resourceId: 'skill:host-alpha',
      name: 'host-alpha'
    });
    await waitForCondition(async () => {
      const res = await server.app.inject({
        method: 'GET',
        url: '/api/skills/updates?refresh=0',
        headers: UI
      });
      return res.json().data.jobs[skillJob.jobId]?.status === 'succeeded';
    }, 4000, 25);

    const importDirectory = await server.app.inject({
      method: 'POST',
      url: '/api/skills/import-directory',
      payload: { directory: path.join(homeDir, '.agents', 'skills') }
    });
    expect(importDirectory.statusCode).toBe(200);
    const importedDirSkills = importDirectory.json().data.imported as Array<Record<string, any>>;
    expect(importedDirSkills.map((entry) => entry.slug)).toEqual(
      expect.arrayContaining(['host-alpha', 'host-beta'])
    );

    const batchSkills = await server.app.inject({
      method: 'POST',
      url: '/api/skills/updates/batch',
      headers: UI,
      payload: { resourceIds: ['skill:host-beta'] }
    });
    expect(batchSkills.statusCode).toBe(200);
    expect(Array.isArray(batchSkills.json().data.jobs)).toBe(true);
    expect(batchSkills.json().data.jobs[0].resourceId).toBe('skill:host-beta');

    const discoveredMcp = await server.app.inject({
      method: 'GET',
      url: '/api/mcp/host-discovered'
    });
    expect(discoveredMcp.statusCode).toBe(200);
    const mcpRows = discoveredMcp.json().data as Array<Record<string, any>>;
    const hostMcp = mcpRows.find((row) => row.name === 'host-mcp');
    expect(hostMcp).toMatchObject({
      name: 'host-mcp',
      source: 'claude',
      transport: 'stdio',
      importable: true,
      status: 'new',
      hasInlineEnv: true,
      envKeys: ['API_TOKEN'],
      headerKeys: []
    });
    expect(String(hostMcp!.summary)).toContain('node');
    const importedMcp = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/import-host',
      payload: { keys: [hostMcp!.key] }
    });
    expect(importedMcp.statusCode).toBe(200);
    expect(importedMcp.json().data.counts.created).toBe(1);
    const resources = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps?includeArchived=true',
      headers: UI
    });
    const hostMcpResource = (resources.json().data as Array<Record<string, any>>).find(
      (entry) => entry.resourceId === 'mcp:host-mcp'
    );
    expect(hostMcpResource).toBeDefined();
    expect(hostMcpResource!.package.env.API_TOKEN).toEqual({ kind: 'literal', value: '' });
    expect(JSON.stringify(hostMcpResource)).not.toContain(secretValue);
    expect(fs.readFileSync(path.join(dataDir, 'agent', 'mcps.json'), 'utf8')).not.toContain(
      secretValue
    );
    const discoveredMcpAfter = await server.app.inject({
      method: 'GET',
      url: '/api/mcp/host-discovered'
    });
    expect(
      (discoveredMcpAfter.json().data as Array<Record<string, any>>).find(
        (row) => row.name === 'host-mcp'
      )?.status
    ).toBe('already_imported');

    const parsedMcp = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/parse-json',
      payload: {
        json: JSON.stringify({
          mcpServers: {
            local: { command: 'node', args: ['-v'], cwd: '/tmp' },
            remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } }
          }
        })
      }
    });
    expect(parsedMcp.statusCode).toBe(200);
    const parsedServers = parsedMcp.json().data.servers as Array<Record<string, any>>;
    expect(parsedServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'local',
          definition: expect.objectContaining({
            transport: 'stdio',
            command: 'node',
            args: ['-v'],
            cwd: '/tmp'
          })
        }),
        expect.objectContaining({
          name: 'remote',
          definition: expect.objectContaining({
            transport: 'http',
            url: 'https://example.com/mcp'
          })
        })
      ])
    );
    const invalidMcpJson = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/parse-json',
      payload: { json: '{broken' }
    });
    expect(invalidMcpJson.statusCode).toBe(400);

    const localMcp = await startLocalHttpMcpServer({
      name: 'u1-probe-mcp',
      tools: [
        {
          name: 'echo_tool',
          description: 'Echo tool',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
        }
      ],
      callTool: (_name, args) => ({ text: String(args.text ?? '') })
    });
    mcpServers.push(localMcp);
    const probeResource = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: UI,
      payload: {
        name: 'probe-mcp',
        package: { transport: 'stdio', command: 'npx' }
      }
    });
    expect(probeResource.statusCode).toBe(200);
    const probePut = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/probe-mcp',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: {
          transport: 'http',
          url: localMcp.url,
          headers: { Authorization: `Bearer ${localMcp.token}` }
        }
      }
    });
    expect(probePut.statusCode).toBe(200);
    const probeRes = await server.app.inject({
      method: 'POST',
      url: '/api/mcp/probe',
      payload: { resourceId: 'mcp:probe-mcp', timeoutMs: 3000 }
    });
    expect(probeRes.statusCode).toBe(200);
    expect(probeRes.json().data).toMatchObject({ ok: true, status: '连接成功' });
    expect(probeRes.json().data.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'echo_tool' })])
    );
    expect(probeRes.json().data.message).toContain('发现 1 个工具');

    const credentialCreate = await server.app.inject({
      method: 'POST',
      url: '/api/credentials',
      payload: { alias: 'OPENAI_API_KEY', usage: 'model-provider', providerId: 'openai' }
    });
    expect(credentialCreate.statusCode).toBe(200);
    const credential = credentialCreate.json().data as Record<string, any>;
    expect(credential).toMatchObject({
      alias: 'OPENAI_API_KEY',
      usage: 'model-provider',
      providerId: 'openai',
      status: 'active',
      version: 1
    });
    const secretPut = await server.app.inject({
      method: 'PUT',
      url: `/api/credentials/${encodeURIComponent(credential.credentialId)}/secret`,
      payload: { expectedVersion: 1, secret: 'sk-test-secret-value' }
    });
    expect(secretPut.statusCode).toBe(200);
    expect(secretPut.json().data.version).toBe(2);
    expect(secretPut.body).not.toContain('sk-test-secret-value');
    expect(server.composition.workspace.secretStore.getSecret(credential.credentialId)).toBe(
      'sk-test-secret-value'
    );
    expect(server.composition.workspace.secretStore.getSecret('OPENAI_API_KEY')).toBe(
      'sk-test-secret-value'
    );
    const credentialsList = await server.app.inject({
      method: 'GET',
      url: '/api/credentials?includeRevoked=true'
    });
    expect(credentialsList.statusCode).toBe(200);
    expect(credentialsList.body).not.toContain('sk-test-secret-value');
    expect(credentialsList.json().data[0]).toMatchObject({
      credentialId: credential.credentialId,
      status: 'active',
      version: 2
    });
    const revoked = await server.app.inject({
      method: 'POST',
      url: `/api/credentials/${encodeURIComponent(credential.credentialId)}/revoke`,
      payload: { expectedVersion: 2 }
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.status).toBe('revoked');
    expect(server.composition.workspace.secretStore.getSecret(credential.credentialId)).toBeNull();
    const activeCredentials = await server.app.inject({
      method: 'GET',
      url: '/api/credentials'
    });
    expect(activeCredentials.json().data.some((entry: any) => entry.credentialId === credential.credentialId)).toBe(
      false
    );
    const allCredentials = await server.app.inject({
      method: 'GET',
      url: '/api/credentials?includeRevoked=true'
    });
    expect(allCredentials.json().data.some((entry: any) => entry.credentialId === credential.credentialId)).toBe(
      true
    );

    const memoryList = await server.app.inject({
      method: 'GET',
      url: '/api/memory-connections?includeArchived=true'
    });
    expect(memoryList.statusCode).toBe(200);
    expect(memoryList.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connectionId: 'mem:default',
          name: '共享记忆库',
          archived: false,
          revision: 1,
          resourceId: 'mem:default'
        })
      ])
    );
    const newMemory = await server.app.inject({
      method: 'POST',
      url: '/api/memory-connections',
      payload: { name: '项目记忆', description: 'Project memory', ownership: { kind: 'shared' } }
    });
    expect(newMemory.statusCode).toBe(200);
    const memoryConnection = newMemory.json().data as Record<string, any>;
    expect(memoryConnection.connectionId).toMatch(/^mem:/);
    expect(memoryConnection.revision).toBe(1);

    const addOne = await server.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}/items`,
      payload: { entityName: 'Alice', observation: 'Likes tea' }
    });
    expect(addOne.statusCode).toBe(200);
    expect(addOne.json().data).toEqual({ added: true });
    await server.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}/items`,
      payload: { entityName: 'Alice', observation: 'Works on SIDERA' }
    });
    const items = await server.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}/items`
    });
    expect(items.statusCode).toBe(200);
    expect(items.json().data.entities).toHaveLength(1);
    expect(items.json().data.entities[0]).toMatchObject({
      name: 'Alice',
      entityType: 'global'
    });
    expect(items.json().data.entities[0].observations).toEqual(
      expect.arrayContaining(['Likes tea', 'Works on SIDERA'])
    );
    const deletedItem = await server.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}/items/delete`,
      payload: { entityName: 'Alice', observation: 'Likes tea' }
    });
    expect(deletedItem.statusCode).toBe(200);
    expect(deletedItem.json().data).toEqual({ deleted: true });
    const itemsAfter = await server.app.inject({
      method: 'GET',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}/items`
    });
    expect(itemsAfter.json().data.entities[0].observations).toEqual(['Works on SIDERA']);
    const archivedMemory = await server.app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent(memoryConnection.connectionId)}/archive`,
      payload: { expectedRevision: 1 }
    });
    expect(archivedMemory.statusCode).toBe(200);
    expect(archivedMemory.json().data).toMatchObject({ archived: true, revision: 2 });
    const activeMemory = await server.app.inject({
      method: 'GET',
      url: '/api/memory-connections'
    });
    expect(
      activeMemory.json().data.some((entry: any) => entry.connectionId === memoryConnection.connectionId)
    ).toBe(false);
    const allMemory = await server.app.inject({
      method: 'GET',
      url: '/api/memory-connections?includeArchived=true'
    });
    expect(
      allMemory.json().data.some((entry: any) => entry.connectionId === memoryConnection.connectionId)
    ).toBe(true);
  }, 20_000);

  it('bridges remote-access UI status/pairings/devices, workspace drawer routes, terminal SSE metadata and host guards', async () => {
    const cwd = makeTempDir('sdr-ui-u1-drawer-cwd-');
    writeFile(path.join(cwd, 'readme.md'), '# Readme\n');
    writeFile(path.join(cwd, 'src', 'app.ts'), 'export const x = 1;\n');
    writeFile(path.join(cwd, 'node_modules', 'pkg.js'), 'module.exports = 1;\n');
    const pickerCalls: Array<Record<string, unknown>> = [];
    const spawner = new FakeSpawner();
    const dataDir = makeTempDir('sdr-ui-u1-remote-data-');
    const { server, url } = await startServer(
      {
        dataDir,
        defaultWorkspaceCwd: cwd,
        runtimeEngine: createStubRuntimeEngine(),
        hostHomeDir: makeTempDir('sdr-ui-u1-remote-home-'),
        networkInterfacesProvider: () =>
          ({
            en0: [
              {
                address: '192.168.1.50',
                netmask: '255.255.255.0',
                family: 'IPv4',
                mac: '00:00:00:00:00:01',
                internal: false,
                cidr: '192.168.1.50/24'
              }
            ],
            tailscale0: [
              {
                address: '100.64.0.8',
                netmask: '255.255.255.0',
                family: 'IPv4',
                mac: '00:00:00:00:00:02',
                internal: false,
                cidr: '100.64.0.8/24'
              }
            ]
          }) as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>,
        systemPathPicker: {
          async pickPath(request) {
            pickerCalls.push({ ...(request ?? {}) });
            return { cancelled: false, path: cwd };
          }
        },
        localAppsProvider: {
          list: () => [
            { id: 'cursor', name: 'Cursor', kind: 'editor' as const, installed: true },
            { id: 'ghostty', name: 'Ghostty', kind: 'terminal' as const, installed: false }
          ]
        },
        workspaceTerminalPtySpawner: spawner,
        workspaceTerminalExitKillDelayMs: 25
      },
      true
    );

    const localStatus = await server.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(localStatus.statusCode).toBe(200);
    const localStatusData = localStatus.json().data as Record<string, any>;
    expect(localStatusData).toMatchObject({
      authenticated: true,
      authMode: 'local_loopback',
      remoteEnabled: false,
      machineId: server.composition.modules.federation.getSelfMachineId(),
      currentDeviceId: null,
      listenPort: expect.any(Number),
      pairedDevicesCount: 0
    });
    expect(localStatusData.addresses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'lan',
          interface: 'en0',
          address: '192.168.1.50',
          url: expect.stringContaining('http://192.168.1.50:'),
          recommended: false
        }),
        expect.objectContaining({
          kind: 'tailscale',
          interface: 'tailscale0',
          address: '100.64.0.8',
          recommended: true
        })
      ])
    );
    const legacyStatus = await server.app.inject({ method: 'GET', url: '/api/remote/status' });
    expect(legacyStatus.json().authMode).toBe('local_loopback');
    expect(legacyStatus.json().data).toBeUndefined();

    const settings = await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true, machineLabel: 'U1 Host' }
    });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().data).toMatchObject({
      remoteEnabled: true,
      machineLabel: 'U1 Host'
    });
    expect(settings.json().ok).toBe(true);

    const pairing = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: UI,
      payload: { ttlSeconds: 300 }
    });
    expect(pairing.statusCode).toBe(201);
    const pairingData = pairing.json().data as Record<string, any>;
    expect(pairingData).toMatchObject({
      pairingId: expect.any(String),
      pairingToken: expect.any(String),
      pairingCode: expect.stringMatching(/^[A-Z0-9]{6}$/),
      ttlSeconds: 300,
      remoteEnabled: true
    });
    expect(pairingData.pairingToken.length).toBeGreaterThan(16);
    const formattedCode = `${pairingData.pairingCode.slice(0, 3)}-${pairingData.pairingCode.slice(3)}`;
    const remoteAddress = '192.168.77.40';
    const claim = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      headers: UI,
      remoteAddress,
      payload: { pairingCode: formattedCode, deviceLabel: 'Pixel 9' }
    });
    expect(claim.statusCode).toBe(200);
    const claimData = claim.json().data as Record<string, any>;
    expect(claimData).toMatchObject({
      deviceId: expect.any(String),
      label: 'Pixel 9',
      expiresAt: expect.any(String),
      machineId: server.composition.modules.federation.getSelfMachineId(),
      machineLabel: 'U1 Host'
    });
    const cookieHeader = claim.headers['set-cookie'];
    const rawCookie = Array.isArray(cookieHeader) ? cookieHeader[0]! : String(cookieHeader);
    const cookie = rawCookie.split(';')[0]!;

    const pairedStatus = await server.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: { ...UI, cookie },
      remoteAddress
    });
    expect(pairedStatus.statusCode).toBe(200);
    expect(pairedStatus.json().data).toMatchObject({
      authenticated: true,
      authMode: 'paired_device',
      currentDeviceId: claimData.deviceId,
      pairedDevicesCount: 1
    });

    const devices = await server.app.inject({
      method: 'GET',
      url: '/api/remote/devices',
      headers: UI
    });
    expect(devices.statusCode).toBe(200);
    const deviceItems = devices.json().data.items as Array<Record<string, any>>;
    expect(deviceItems).toHaveLength(1);
    expect(deviceItems[0]).toMatchObject({
      deviceId: claimData.deviceId,
      label: 'Pixel 9',
      current: false
    });
    expect(typeof deviceItems[0]!.expiresAt).toBe('string');

    const secondPairing = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: UI,
      payload: {}
    });
    const tokenClaim = await server.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      headers: UI,
      remoteAddress: '192.168.77.41',
      payload: {
        pairingToken: secondPairing.json().data.pairingToken,
        deviceLabel: 'Tablet'
      }
    });
    expect(tokenClaim.statusCode).toBe(200);
    expect(tokenClaim.json().data.label).toBe('Tablet');

    // Paired remote device cannot perform host-mutating writes, but reads stay available.
    const blockedRemoteWrites: Array<{ method: 'POST' | 'PUT'; url: string; payload?: unknown }> = [
      { method: 'POST', url: '/api/runtimes', payload: { kind: 'claude', executablePath: cwd } },
      { method: 'POST', url: '/api/runtimes/claude/update', payload: {} },
      { method: 'POST', url: '/api/runtimes/updates/batch', payload: { runtimeIds: ['claude'] } },
      { method: 'POST', url: '/api/skills/import-host', payload: { keys: [] } },
      { method: 'POST', url: '/api/skills/import-directory', payload: { directory: cwd } },
      { method: 'POST', url: '/api/mcp/import-host', payload: { keys: [] } },
      { method: 'POST', url: '/api/credentials', payload: { alias: 'X', usage: 'mcp' } },
      { method: 'PUT', url: '/api/credentials/cred-1/secret', payload: { secret: 'x' } },
      { method: 'POST', url: '/api/credentials/cred-1/revoke', payload: {} }
    ];
    for (const entry of blockedRemoteWrites) {
      const res = await server.app.inject({
        method: entry.method,
        url: entry.url,
        headers: { cookie, ...UI },
        remoteAddress,
        ...(entry.payload !== undefined ? { payload: entry.payload } : {})
      });
      expect(res.statusCode, `${entry.method} ${entry.url}: ${res.body}`).toBe(403);
      expect(res.json().error).toBe('local_owner_required');
    }
    for (const readUrl of [
      '/api/runtimes',
      '/api/runtime-brands',
      '/api/skills?includeArchived=true',
      '/api/connections/mcps?includeArchived=true',
      '/api/credentials',
      '/api/memory-connections',
      '/api/mcp/host-discovered',
      '/api/skills/host-discovered'
    ]) {
      const res = await server.app.inject({
        method: 'GET',
        url: readUrl,
        headers: { cookie, ...UI },
        remoteAddress
      });
      expect(res.statusCode, `GET ${readUrl}: ${res.body}`).toBe(200);
    }

    const logout = await server.app.inject({
      method: 'POST',
      url: '/api/remote/logout',
      headers: { cookie, ...UI },
      remoteAddress,
      payload: {}
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.json()).toEqual({ ok: true, data: { ok: true } });
    const deletedDevice = await server.app.inject({
      method: 'DELETE',
      url: `/api/remote/devices/${encodeURIComponent(claimData.deviceId)}`,
      headers: UI
    });
    expect(deletedDevice.statusCode).toBe(200);
    expect(deletedDevice.json().data).toMatchObject({
      revoked: true,
      deviceId: claimData.deviceId
    });

    // Workspace drawer UI routes.
    const localAppsUi = await server.app.inject({
      method: 'GET',
      url: '/api/local-apps',
      headers: UI
    });
    expect(localAppsUi.statusCode).toBe(200);
    expect(localAppsUi.json().ok).toBe(true);
    const apps = localAppsUi.json().data.apps as Array<Record<string, any>>;
    expect(apps.find((app) => app.id === 'cursor')).toMatchObject({
      installed: true,
      available: true
    });
    expect(apps.find((app) => app.id === 'ghostty')).toMatchObject({
      installed: false,
      available: false
    });
    const localAppsLegacy = await server.app.inject({ method: 'GET', url: '/api/local-apps' });
    expect(localAppsLegacy.json().apps[0].available).toBe(true);

    const dirsUi = await server.app.inject({
      method: 'GET',
      url: `/api/workspace-directories?path=${encodeURIComponent(cwd)}`,
      headers: UI
    });
    expect(dirsUi.statusCode).toBe(200);
    expect(dirsUi.json().ok).toBe(true);
    expect(dirsUi.json().data.currentPath).toBe(cwd);
    expect(Array.isArray(dirsUi.json().data.directories)).toBe(true);

    const pickUi = await server.app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      headers: UI,
      payload: { mode: 'directory', prompt: '选择工作区', defaultPath: cwd }
    });
    expect(pickUi.statusCode).toBe(200);
    expect(pickUi.json().ok).toBe(true);
    expect(pickUi.json().data).toMatchObject({ cancelled: false, path: cwd });
    expect(pickerCalls.at(-1)).toMatchObject({
      mode: 'directory',
      title: '选择工作区',
      initialPath: cwd
    });

    const tree = await server.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(cwd)}&path=`,
      headers: UI
    });
    expect(tree.statusCode).toBe(200);
    const treeEntries = tree.json().data.entries as Array<Record<string, any>>;
    expect(treeEntries.find((entry) => entry.name === 'src')).toMatchObject({
      kind: 'directory',
      expandable: true,
      referenceable: false
    });
    expect(treeEntries.find((entry) => entry.name === 'node_modules')).toMatchObject({
      kind: 'directory',
      ignoredOrHeavy: true,
      referenceable: false
    });
    expect(treeEntries.find((entry) => entry.name === 'readme.md')).toMatchObject({
      kind: 'file',
      expandable: false,
      referenceable: true
    });
    const nestedTree = await server.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(cwd)}&path=src`,
      headers: UI
    });
    expect(nestedTree.json().data.entries).toEqual([
      expect.objectContaining({
        name: 'app.ts',
        path: 'src/app.ts',
        kind: 'file',
        referenceable: true
      })
    ]);
    const escapeTree = await server.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(cwd)}&path=..`,
      headers: UI
    });
    expect(escapeTree.statusCode).toBe(403);
    expect(escapeTree.json().error).toBe('path_outside_root');

    // Workspace terminal UI wrappers and named SSE metadata.
    const chat = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { profileId: 'assistant', runtimeId: 'claude', cwd }
    });
    expect(chat.statusCode).toBe(200);
    const chatId = chat.json().chat.id as string;
    const terminalCreate = await server.app.inject({
      method: 'POST',
      url: `/api/chats/${encodeURIComponent(chatId)}/terminals`,
      headers: UI,
      payload: { cols: 100, rows: 40, title: 'UI Terminal' }
    });
    expect(terminalCreate.statusCode).toBe(201);
    const terminal = terminalCreate.json().data as Record<string, any>;
    expect(terminal).toMatchObject({ cols: 100, rows: 40, title: 'UI Terminal' });
    const terminalId = terminal.terminalId as string;
    const terminalList = await server.app.inject({
      method: 'GET',
      url: `/api/chats/${encodeURIComponent(chatId)}/terminals`,
      headers: UI
    });
    expect(terminalList.json().data.items).toHaveLength(1);
    const terminalResize = await server.app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${encodeURIComponent(terminalId)}/resize`,
      headers: UI,
      payload: { cols: 120, rows: 45 }
    });
    expect(terminalResize.json().data).toEqual({ cols: 120, rows: 45 });
    const terminalInput = await server.app.inject({
      method: 'POST',
      url: `/api/workspace-terminals/${encodeURIComponent(terminalId)}/input`,
      headers: UI,
      payload: { data: 'echo hi\r' }
    });
    expect(terminalInput.statusCode).toBe(200);
    expect(terminalInput.json().ok).toBe(true);
    expect(terminalInput.json().data.ok).toBe(true);

    const terminalStream = await openRawSse(
      `${url}/api/workspace-terminals/${encodeURIComponent(terminalId)}/events?afterSeq=0`
    );
    try {
      await terminalStream.waitFor((text) => text.includes('event: snapshot'));
      const snapshotText = terminalStream.text();
      expect(snapshotText).toContain('event: snapshot\n');
      expect(snapshotText).toContain('id: 0\n');
      expect(snapshotText).toContain('"type":"snapshot"');
      expect(snapshotText).toContain('"cols":120');
      expect(snapshotText).toContain('"rows":45');
      spawner.spawned[0]!.handle.emitData('terminal-output');
      await terminalStream.waitFor(
        (text) => text.includes('event: output') && text.includes('terminal-output')
      );
      expect(terminalStream.text()).toContain('"type":"output"');
    } finally {
      await terminalStream.close();
    }
    const terminalDelete = await server.app.inject({
      method: 'DELETE',
      url: `/api/workspace-terminals/${encodeURIComponent(terminalId)}`,
      headers: UI
    });
    expect(terminalDelete.statusCode).toBe(200);
    expect(terminalDelete.json().data).toMatchObject({ closed: true, terminalId });
  }, 25_000);
});
