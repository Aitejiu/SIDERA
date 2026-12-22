import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  createHttpRemoteSkillFetcher,
  type RemoteSkillFetcherPort
} from '../src/shared/skill-update-ports.js';
import { readNativeHistoricalUsage } from '../src/modules/runtimes/usage-analytics/native-usage-reader.js';
import type {
  HostUsageRecord,
  HostUsageScannerPort,
  SideraUsageReaderPort,
  SideraUsageRecord
} from '../src/shared/usage-ports.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];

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

async function makeServer(options: Parameters<typeof createSideraServer>[0]) {
  const server = await createSideraServer(options);
  servers.push(server);
  return server;
}

describe('L4-V2-C roles studio', () => {
  it('returns presets/metadata/recent chats, supports studioAuthority and promote, and runs ephemeral AI drafts', async () => {
    const dataDir = makeTempDir('sdr-v2c-roles-data-');
    const cwd = makeTempDir('sdr-v2c-roles-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: '审查支付模块',
          replyText:
            '```json\n{"id":"payment-reviewer","name":"支付审查员","description":"只读审查支付模块","avatar":"pixel:reviewer","appendSystemPrompt":"请逐条检查支付边界。","permissions":{"mode":"read-only"}}\n```'
        }
      ]
    });
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime
    });
    const { app } = server;

    const createdChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, profileId: 'assistant' }
    });
    expect(createdChat.statusCode).toBe(200);
    const chatId = createdChat.json().chat.id as string;

    const initial = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(initial.statusCode).toBe(200);
    const body = initial.json();
    expect(body.presets).toHaveLength(6);
    expect(
      body.presets.find((preset: Record<string, unknown>) => preset.id === 'manager')
    ).toMatchObject({ studioAuthority: true });
    expect(
      body.presets.find((preset: Record<string, unknown>) => preset.id === 'reviewer')
    ).toMatchObject({ permissions: { mode: 'read-only' } });
    const manager = body.roles.find((role: Record<string, unknown>) => role.id === 'manager');
    expect(manager).toMatchObject({ studioAuthority: true, ephemeral: null });
    const assistant = body.roles.find((role: Record<string, unknown>) => role.id === 'assistant');
    expect(assistant.recentChats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chatId, sessionId: chatId, runtimeId: 'claude' })
      ])
    );
    const assistantChats = await app.inject({
      method: 'GET',
      url: '/api/roles/assistant/chats'
    });
    expect(assistantChats.statusCode).toBe(200);
    expect(assistantChats.json().chats).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId })])
    );

    const created = await app.inject({
      method: 'POST',
      url: '/api/roles',
      payload: {
        id: 'release-manager',
        name: '发布总管',
        description: '负责发布流程',
        avatar: 'pixel:manager',
        appendSystemPrompt: 'Guard releases.',
        skillSlugs: [],
        mcpServerNames: [],
        studioAuthority: true
      }
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().role.studioAuthority).toBe(true);

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/roles/release-manager',
      payload: {
        id: 'release-manager',
        name: '发布总管',
        description: '负责发布流程',
        avatar: 'pixel:manager',
        appendSystemPrompt: 'Guard releases.',
        skillSlugs: [],
        mcpServerNames: [],
        studioAuthority: false
      }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().role.studioAuthority).toBe(false);

    server.composition.roleMetadataStore.setEphemeral('release-manager', {
      demandId: 'demand-1',
      demandTitle: '发布需求',
      spaceId: 'space-1'
    });
    const withEphemeral = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(withEphemeral.json().ephemeralRoles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'release-manager',
          ephemeral: expect.objectContaining({ demandId: 'demand-1', archived: false })
        })
      ])
    );
    const promoted = await app.inject({
      method: 'POST',
      url: '/api/roles/release-manager/promote'
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().promoted).toBe(true);
    expect(promoted.json().role.ephemeral).toBeNull();
    const afterPromote = await app.inject({ method: 'GET', url: '/api/roles' });
    expect(
      afterPromote
        .json()
        .ephemeralRoles.some((role: Record<string, unknown>) => role.id === 'release-manager')
    ).toBe(false);

    const draft = await app.inject({
      method: 'POST',
      url: '/api/roles/ai-draft',
      payload: { request: '帮我创建一个只读审查支付模块的角色', runtimeId: 'claude' }
    });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().draft).toMatchObject({
      id: 'payment-reviewer',
      name: '支付审查员',
      description: '只读审查支付模块',
      avatar: 'pixel:reviewer',
      appendSystemPrompt: '请逐条检查支付边界。',
      permissions: { mode: 'read-only' }
    });
    const opened = fakeRuntime.getOpenedSessions();
    expect(opened.some((record) => record.options.ephemeral === true)).toBe(true);
    expect(
      opened.some(
        (record) =>
          record.options.permissions !== undefined &&
          (record.options.permissions as { mode?: string }).mode === 'read-only'
      )
    ).toBe(true);
    expect(fakeRuntime.getActiveSessionCount()).toBe(0);
    expect(server.composition.roleMetadataStore.get('manager').studioAuthority).toBe(true);
  });
});

describe('L4-V2-C skills studio update center', () => {
  it('supports form frontmatter, one-step assignment, four source channels, persistent jobs, and updates', async () => {
    const dataDir = makeTempDir('sdr-v2c-skills-data-');
    const cwd = makeTempDir('sdr-v2c-skills-cwd-');
    const hostHomeDir = makeTempDir('sdr-v2c-skills-home-');
    const lockPath = path.join(hostHomeDir, '.agents', '.skill-lock.json');
    writeFile(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          'github-skill': {
            sourceType: 'github',
            source: 'acme/skills',
            version: '1.0.0',
            latestVersion: '1.0.0'
          },
          'well-skill': {
            sourceType: 'well-known',
            sourceUrl: 'https://skills.example.com/.well-known/well-skill',
            version: '0.9.0'
          }
        }
      })
    );

    let remotePublished = false;
    const remoteChecks: string[] = [];
    const updatedRemoteMarkdown = [
      '---',
      'name: github-skill',
      'description: Updated remote skill',
      'version: 2.0.0',
      '---',
      '',
      '# Remote v2'
    ].join('\n');
    const remoteSkillFetcher: RemoteSkillFetcherPort = {
      async check(input) {
        remoteChecks.push(input.slug);
        if (input.slug === 'github-skill' && remotePublished) {
          return {
            latestVersion: '2.0.0',
            content: updatedRemoteMarkdown,
            updateAvailable: true
          };
        }
        return {
          latestVersion: input.installedVersion,
          updateAvailable: false
        };
      },
      async fetch(input) {
        if (input.slug === 'github-skill') {
          return { latestVersion: '2.0.0', content: updatedRemoteMarkdown };
        }
        return null;
      }
    };

    const first = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir,
      remoteSkillFetcher
    });
    const { app } = first;

    const formCreate = await app.inject({
      method: 'POST',
      url: '/api/skills',
      payload: {
        slug: 'form-skill',
        name: 'Form Skill',
        description: 'Created from structured form',
        body: '# Form Skill\n\nSteps here.',
        assignToProfileIds: ['qa']
      }
    });
    expect(formCreate.statusCode).toBe(200);
    expect(formCreate.json().skill).toMatchObject({
      slug: 'form-skill',
      name: 'Form Skill',
      description: 'Created from structured form'
    });
    const formDetail = await app.inject({ method: 'GET', url: '/api/skills/form-skill' });
    expect(formDetail.json().content).toContain('name: "Form Skill"');
    expect(formDetail.json().content).toContain('# Form Skill');

    for (const [slug, description] of [
      ['github-skill', 'GitHub skill'],
      ['well-skill', 'Well known skill']
    ] as const) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/skills',
        payload: {
          slug,
          content: `---\nname: ${slug}\ndescription: ${description}\nversion: 1.0.0\n---\n# ${slug}\n`
        }
      });
      expect(res.statusCode).toBe(200);
    }

    const hostSkillDir = path.join(makeTempDir('sdr-v2c-host-skill-'), 'host-imported');
    writeFile(
      path.join(hostSkillDir, 'SKILL.md'),
      '---\nname: host-imported\ndescription: Host directory skill\nversion: 1.0.0\n---\n# Host Imported\n'
    );
    const imported = await app.inject({
      method: 'POST',
      url: '/api/skills-host/import',
      payload: { sourceDirs: [hostSkillDir], assignToProfileIds: ['coder'] }
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json().imported).toEqual([
      expect.objectContaining({ slug: 'host-imported' })
    ]);

    const assignRes = await app.inject({
      method: 'POST',
      url: '/api/skills/assign',
      payload: {
        slugs: ['form-skill', 'github-skill'],
        profileIds: ['assistant'],
        mode: 'add'
      }
    });
    expect(assignRes.statusCode).toBe(200);
    const rolesAfterAssign = await app.inject({ method: 'GET', url: '/api/roles' });
    const qa = rolesAfterAssign
      .json()
      .roles.find((role: Record<string, unknown>) => role.id === 'qa');
    const coder = rolesAfterAssign
      .json()
      .roles.find((role: Record<string, unknown>) => role.id === 'coder');
    const assistant = rolesAfterAssign
      .json()
      .roles.find((role: Record<string, unknown>) => role.id === 'assistant');
    expect(qa.skillSlugs).toContain('form-skill');
    expect(coder.skillSlugs).toContain('host-imported');
    expect(assistant.skillSlugs).toEqual(
      expect.arrayContaining(['form-skill', 'github-skill'])
    );

    const initialUpdates = await app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=0'
    });
    expect(initialUpdates.statusCode).toBe(200);
    const initialBody = initialUpdates.json();
    expect(typeof initialBody.checkedAt).toBe('string');
    expect(initialBody.items['github-skill']).toMatchObject({
      channel: 'github',
      installedVersion: '1.0.0',
      updateAvailable: false,
      canOneClickUpdate: true
    });
    expect(initialBody.items['well-skill']).toMatchObject({ channel: 'well_known' });
    expect(initialBody.items['host-imported']).toMatchObject({
      channel: 'host_directory',
      updateAvailable: false,
      canOneClickUpdate: true
    });
    expect(initialBody.items['form-skill']).toMatchObject({
      channel: 'local_created',
      updateAvailable: false,
      canOneClickUpdate: false
    });

    writeFile(
      path.join(hostSkillDir, 'SKILL.md'),
      '---\nname: host-imported\ndescription: Host directory skill\nversion: 1.1.0\n---\n# Host Updated\n'
    );
    const refreshedHost = await app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=1'
    });
    expect(refreshedHost.json().items['host-imported'].updateAvailable).toBe(true);

    const hostUpdate = await app.inject({
      method: 'POST',
      url: '/api/skills/host-imported/update'
    });
    expect(hostUpdate.statusCode).toBe(200);
    expect(hostUpdate.json().job).toMatchObject({
      slug: 'host-imported',
      status: 'queued'
    });
    await waitForCondition(async () => {
      const res = await app.inject({ method: 'GET', url: '/api/skills/updates?refresh=0' });
      const jobs = res.json().jobs as Array<Record<string, unknown>>;
      return jobs.some(
        (job) => job.slug === 'host-imported' && job.status === 'succeeded'
      );
    });
    const hostDetail = await app.inject({ method: 'GET', url: '/api/skills/host-imported' });
    expect(hostDetail.json().content).toContain('# Host Updated');
    expect(
      (await app.inject({ method: 'GET', url: '/api/roles' }))
        .json()
        .roles.find((role: Record<string, unknown>) => role.id === 'coder')
        .skillSlugs
    ).toContain('host-imported');

    remotePublished = true;
    const refreshedRemote = await app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=1'
    });
    expect(remoteChecks).toContain('github-skill');
    expect(refreshedRemote.json().items['github-skill']).toMatchObject({
      channel: 'github',
      updateAvailable: true,
      latestVersion: '2.0.0',
      canOneClickUpdate: true
    });

    const batch = await app.inject({
      method: 'POST',
      url: '/api/skills/updates/batch',
      payload: { slugs: ['github-skill'] }
    });
    expect(batch.statusCode).toBe(200);
    expect(batch.json().jobs).toHaveLength(1);
    const batchJobId = batch.json().jobs[0].id as string;
    await waitForCondition(async () => {
      const res = await app.inject({ method: 'GET', url: '/api/skills/updates?refresh=0' });
      const job = (res.json().jobs as Array<Record<string, unknown>>).find(
        (entry) => entry.id === batchJobId
      );
      return job?.status === 'succeeded';
    });
    const remoteDetail = await app.inject({ method: 'GET', url: '/api/skills/github-skill' });
    expect(remoteDetail.json().content).toContain('# Remote v2');
    const afterUpdate = await app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=0'
    });
    expect(afterUpdate.json().items['github-skill']).toMatchObject({
      installedVersion: '2.0.0',
      updateAvailable: false
    });
    expect(
      (await app.inject({ method: 'GET', url: '/api/roles' }))
        .json()
        .roles.find((role: Record<string, unknown>) => role.id === 'assistant')
        .skillSlugs
    ).toEqual(expect.arrayContaining(['form-skill', 'github-skill']));

    // Persisted source channels and jobs survive server restart.
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const second = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir,
      remoteSkillFetcher
    });
    const persisted = await second.app.inject({
      method: 'GET',
      url: '/api/skills/updates?refresh=0'
    });
    expect(persisted.json().items['github-skill']).toMatchObject({
      channel: 'github',
      installedVersion: '2.0.0'
    });
    expect(
      (persisted.json().jobs as Array<Record<string, unknown>>).some(
        (job) => job.id === batchJobId && job.status === 'succeeded'
      )
    ).toBe(true);
    const storePath = path.join(dataDir, 'l4', 'skill-sources.json');
    expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
  });
});

describe('L4-V2-C connections studio', () => {
  it('exposes MCP templates, supports assignment, and persists managed memory CRUD with scope/search', async () => {
    const dataDir = makeTempDir('sdr-v2c-connections-data-');
    const cwd = makeTempDir('sdr-v2c-connections-cwd-');
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine()
    });
    const { app } = server;

    const templates = await app.inject({
      method: 'GET',
      url: '/api/connections/mcp-templates'
    });
    expect(templates.statusCode).toBe(200);
    expect(templates.json().templates).toHaveLength(4);
    expect(
      (templates.json().templates as Array<Record<string, unknown>>).map((entry) => entry.id)
    ).toEqual(expect.arrayContaining(['filesystem', 'git', 'fetch', 'remote-http']));
    expect(
      (templates.json().templates as Array<Record<string, unknown>>).find(
        (entry) => entry.id === 'remote-http'
      )
    ).toMatchObject({ transport: 'http' });

    const createMcp = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      payload: {
        name: 'demo-fetch',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        assignToProfileIds: ['coder']
      }
    });
    expect(createMcp.statusCode).toBe(200);
    const updateMcp = await app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/demo-fetch',
      payload: {
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        description: 'fetch tool',
        assignToProfileIds: ['qa']
      }
    });
    expect(updateMcp.statusCode).toBe(200);
    const roles = (await app.inject({ method: 'GET', url: '/api/roles' })).json();
    expect(
      roles.roles.find((role: Record<string, unknown>) => role.id === 'coder').mcpServerNames
    ).toContain('demo-fetch');
    expect(
      roles.roles.find((role: Record<string, unknown>) => role.id === 'qa').mcpServerNames
    ).toContain('demo-fetch');

    const createMemory = await app.inject({
      method: 'POST',
      url: '/api/connections/memories',
      payload: {
        title: '发布红线',
        content: '严禁执行 git push',
        scope: 'project',
        scopeTarget: '/tmp/repo',
        tags: ['release', 'safety']
      }
    });
    expect(createMemory.statusCode).toBe(200);
    const memoryId = createMemory.json().memory.id as string;
    expect(createMemory.json().memory).toMatchObject({
      title: '发布红线',
      scope: 'project',
      scopeTarget: '/tmp/repo',
      tags: ['release', 'safety']
    });
    const memoryPath = path.join(dataDir, 'l4', 'memories.json');
    expect(fs.statSync(memoryPath).mode & 0o777).toBe(0o600);

    const search = await app.inject({
      method: 'GET',
      url: `/api/connections/memories?q=${encodeURIComponent('git push')}&scope=project`
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().memories).toEqual([
      expect.objectContaining({ id: memoryId, title: '发布红线' })
    ]);
    const wrongScope = await app.inject({
      method: 'GET',
      url: '/api/connections/memories?scope=global'
    });
    expect(wrongScope.json().memories).toEqual([]);

    const update = await app.inject({
      method: 'PUT',
      url: `/api/connections/memories/${memoryId}`,
      payload: { title: '发布红线（更新）', scope: 'global', scopeTarget: null, tags: [] }
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().memory).toMatchObject({
      title: '发布红线（更新）',
      scope: 'global',
      scopeTarget: null,
      tags: []
    });

    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/connections/memories/${memoryId}`
    });
    expect(remove.statusCode).toBe(200);
    expect(remove.json().removed).toBe(true);
    const afterDelete = await app.inject({
      method: 'GET',
      url: '/api/connections/memories'
    });
    expect(afterDelete.json().memories).toEqual([]);
  });
});

describe('L4-V2-C R2 regressions', () => {
  it('rejects custom host discovery paths for paired remote devices', async () => {
    const server = await makeServer({
      dataDir: makeTempDir('sdr-v2c-r2-remote-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2c-r2-remote-cwd-'),
      runtimeEngine: createStubRuntimeEngine()
    });
    const { app } = server;
    const enable = await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      payload: { remoteEnabled: true, machineLabel: 'R2 Studio' }
    });
    expect(enable.statusCode).toBe(200);
    const pairing = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'R2 Phone' }
    });
    expect(pairing.statusCode).toBe(201);
    const remoteAddress = '192.168.9.88';
    const claim = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress,
      payload: { code: pairing.json().code, deviceLabel: 'R2 Phone' }
    });
    expect(claim.statusCode).toBe(200);
    const rawSetCookie = claim.headers['set-cookie'];
    const header = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
    expect(header).toBeTruthy();
    const cookie = header!.split(';')[0]!;

    const remoteGet = (url: string) =>
      app.inject({
        method: 'GET',
        url,
        remoteAddress,
        headers: { cookie }
      });

    const skillDirs = await remoteGet(
      `/api/skills-host/discover?directories=${encodeURIComponent('/tmp')}`
    );
    expect(skillDirs.statusCode).toBe(403);
    expect(skillDirs.json().error).toBe('local_owner_required');
    const skillHome = await remoteGet(
      `/api/skills-host/discover?homeDir=${encodeURIComponent('/tmp')}`
    );
    expect(skillHome.statusCode).toBe(403);
    expect(skillHome.json().error).toBe('local_owner_required');
    const mcpSources = await remoteGet(
      `/api/connections/mcps-host/discover?sources=${encodeURIComponent('/tmp/mcp.json')}`
    );
    expect(mcpSources.statusCode).toBe(403);
    expect(mcpSources.json().error).toBe('local_owner_required');
    const mcpHome = await remoteGet(
      `/api/connections/mcps-host/discover?homeDir=${encodeURIComponent('/tmp')}`
    );
    expect(mcpHome.statusCode).toBe(403);
    expect(mcpHome.json().error).toBe('local_owner_required');
  });

  it('fetches and updates real lockfile github skills through createHttpRemoteSkillFetcher and production default wiring', async () => {
    const updatedMarkdown = [
      '---',
      'name: ego-browser',
      'description: Browser automation skill',
      'version: 2.0.0',
      '---',
      '',
      '# Ego Browser Updated'
    ].join('\n');
    const initialMarkdown = [
      '---',
      'name: ego-browser',
      'description: Browser automation skill',
      'version: 1.0.0',
      '---',
      '',
      '# Ego Browser'
    ].join('\n');
    const requests: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => updatedMarkdown
      } as Response;
    }) as typeof fetch;

    const directFetcher = createHttpRemoteSkillFetcher({ fetchImpl: mockFetch });
    const directInput = {
      slug: 'ego-browser',
      channel: 'github' as const,
      sourceLabel: 'citrolabs/ego-lite',
      sourceMeta: {
        source: 'citrolabs/ego-lite',
        skillPath: 'skills/ego-browser/SKILL.md',
        version: '1.0.0'
      }
    };
    const checked = await directFetcher.checkUpdate?.(directInput);
    expect(requests[0]).toBe(
      'https://raw.githubusercontent.com/citrolabs/ego-lite/HEAD/skills/ego-browser/SKILL.md'
    );
    expect(checked).toMatchObject({
      content: updatedMarkdown,
      latestContent: updatedMarkdown,
      latestVersion: '2.0.0'
    });
    expect(checked?.latestHash).toMatch(/^[0-9a-f]{64}$/);
    const updated = await directFetcher.fetchUpdate?.({
      ...directInput,
      installedVersion: '1.0.0'
    });
    expect(updated?.latestVersion).toBe('2.0.0');
    expect(requests).toHaveLength(2);

    const httpOnlyRequests: string[] = [];
    const insecureFetcher = createHttpRemoteSkillFetcher({
      fetchImpl: (async (input: RequestInfo | URL) => {
        httpOnlyRequests.push(String(input));
        return { ok: true, status: 200, text: async () => updatedMarkdown } as Response;
      }) as typeof fetch
    });
    expect(
      await insecureFetcher.checkUpdate?.({
        slug: 'ego-browser',
        channel: 'well_known',
        sourceLabel: 'insecure',
        sourceUrl: 'http://example.com/skills/ego-browser/SKILL.md'
      })
    ).toBeNull();
    expect(httpOnlyRequests).toEqual([]);

    const dataDir = makeTempDir('sdr-v2c-r2-remote-skill-data-');
    const cwd = makeTempDir('sdr-v2c-r2-remote-skill-cwd-');
    const hostHomeDir = makeTempDir('sdr-v2c-r2-remote-skill-home-');
    writeFile(
      path.join(hostHomeDir, '.agents', '.skill-lock.json'),
      JSON.stringify({
        version: 3,
        skills: {
          'ego-browser': {
            sourceType: 'github',
            source: 'citrolabs/ego-lite',
            skillPath: 'skills/ego-browser/SKILL.md',
            version: '1.0.0'
          }
        }
      })
    );
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir
    });
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/skills',
      payload: {
        slug: 'ego-browser',
        content: initialMarkdown
      }
    });
    expect(created.statusCode).toBe(200);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const updates = await server.app.inject({
        method: 'GET',
        url: '/api/skills/updates?refresh=1'
      });
      expect(updates.statusCode).toBe(200);
      expect(updates.json().items['ego-browser']).toMatchObject({
        channel: 'github',
        installedVersion: '1.0.0',
        latestVersion: '2.0.0',
        updateAvailable: true,
        canOneClickUpdate: true
      });
      expect(requests[requests.length - 1]).toBe(
        'https://raw.githubusercontent.com/citrolabs/ego-lite/HEAD/skills/ego-browser/SKILL.md'
      );
      const updateRes = await server.app.inject({
        method: 'POST',
        url: '/api/skills/ego-browser/update'
      });
      expect(updateRes.statusCode).toBe(200);
      await waitForCondition(async () => {
        const res = await server.app.inject({
          method: 'GET',
          url: '/api/skills/updates?refresh=0'
        });
        return (res.json().jobs as Array<Record<string, unknown>>).some(
          (job) => job.slug === 'ego-browser' && job.status === 'succeeded'
        );
      });
      const detail = await server.app.inject({
        method: 'GET',
        url: '/api/skills/ego-browser'
      });
      expect(detail.json().content).toContain('# Ego Browser Updated');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('L4-V2-C runtimes usage analytics and persistent upgrade jobs', () => {
  it('computes closed three-scope usage analytics, provider filters, cache savings, and cached snapshots', async () => {
    const dataDir = makeTempDir('sdr-v2c-runtimes-data-');
    const cwd = makeTempDir('sdr-v2c-runtimes-cwd-');
    const now = Date.now();
    const recentIso = new Date(now - 60 * 60 * 1000).toISOString();
    const olderIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const sideraRecords: SideraUsageRecord[] = [
      {
        sessionId: 'sidera-s1',
        requestId: 'turn-1',
        runtimeId: 'claude',
        model: 'claude-sonnet-4-5',
        profileId: 'coder',
        roleName: '全栈开发',
        timestamp: recentIso,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 200,
        cacheWriteTokens: 100,
        outcome: 'completed'
      },
      {
        sessionId: 'sidera-s2',
        requestId: 'turn-1',
        runtimeId: 'codex',
        model: 'gpt-5',
        profileId: 'qa',
        roleName: '测试验证',
        timestamp: recentIso,
        inputTokens: 2000,
        outputTokens: 1000,
        outcome: 'failed'
      }
    ];
    const localRecords: HostUsageRecord[] = [
      {
        sessionId: 'local-l1',
        runtimeId: 'claude',
        model: 'claude-sonnet-4-5',
        timestamp: recentIso,
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 50,
        outcome: 'completed'
      },
      {
        sessionId: 'local-l2',
        runtimeId: 'codex',
        model: 'mystery-local-model',
        timestamp: olderIso,
        inputTokens: 100,
        outputTokens: 20,
        outcome: 'completed'
      }
    ];
    let sideraReads = 0;
    let hostScans = 0;
    const sideraUsageReader: SideraUsageReaderPort = {
      readUsage() {
        sideraReads += 1;
        return sideraRecords;
      }
    };
    const hostUsageScanner: HostUsageScannerPort = {
      scan() {
        hostScans += 1;
        return localRecords;
      }
    };
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      sideraUsageReader,
      hostUsageScanner,
      usageCacheTtlMs: 60_000
    });
    const { app } = server;

    const allRes = await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=all&refresh=1'
    });
    expect(allRes.statusCode).toBe(200);
    const all = allRes.json();
    const sideraRes = await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=sidera&refresh=0'
    });
    const localRes = await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=local&refresh=0'
    });
    const sidera = sideraRes.json();
    const local = localRes.json();
    expect(sideraReads).toBe(1);
    expect(hostScans).toBe(1);

    for (const field of [
      'sessions',
      'requests',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'totalTokens',
      'costUsd',
      'cacheSavingsUsd'
    ] as const) {
      expect(all.totals[field]).toBe(sidera.totals[field] + local.totals[field]);
    }
    expect(all.totals).toMatchObject({
      sessions: 4,
      requests: 4,
      inputTokens: 3600,
      outputTokens: 1620,
      cacheReadTokens: 250,
      totalTokens: 5220,
      unpricedRequests: 1,
      failedRequests: 1,
      completedRequests: 3
    });
    expect(all.totals.costUsd).toBeGreaterThan(0);
    expect(all.totals.cacheSavingsUsd).toBeGreaterThan(0);
    expect(all.totals.cacheHitRate).toBeCloseTo(250 / 3600);
    expect(all.series).toHaveLength(7);
    expect(all.series[all.series.length - 1].date).toBe(new Date().toISOString().slice(0, 10));
    expect(all.series.reduce((sum: number, point: { readonly tokens: number }) => sum + point.tokens, 0)).toBe(
      all.totals.totalTokens
    );
    expect(all.byModel).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'claude-sonnet-4-5', provider: 'anthropic' }),
        expect.objectContaining({ model: 'gpt-5', provider: 'openai' }),
        expect.objectContaining({ model: 'mystery-local-model', provider: 'unknown' })
      ])
    );
    expect(all.byProvider).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'anthropic' }),
        expect.objectContaining({ key: 'openai' }),
        expect.objectContaining({ key: 'unknown' })
      ])
    );
    expect(all.byRuntimeKind).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'claude' }),
        expect.objectContaining({ key: 'codex' })
      ])
    );
    expect(all.byRole).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'coder', roleName: '全栈开发' }),
        expect.objectContaining({ key: 'qa', roleName: '测试验证' })
      ])
    );
    expect(all.availableProviders).toEqual(['anthropic', 'openai', 'unknown']);

    const providerFiltered = await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=all&provider=anthropic&refresh=0'
    });
    expect(providerFiltered.statusCode).toBe(200);
    expect(providerFiltered.json().totals.requests).toBe(2);
    expect(providerFiltered.json().byProvider).toEqual([
      expect.objectContaining({ key: 'anthropic' })
    ]);

    const kindCodex = await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=codex&days=7&scope=all&refresh=0'
    });
    expect(kindCodex.json().totals.requests).toBe(2);
    expect(kindCodex.json().totals.totalTokens).toBe(3120);

    expect(
      (await app.inject({ method: 'GET', url: '/api/runtimes/usage?days=9' })).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/runtimes/usage?scope=other' })).statusCode
    ).toBe(400);

    await app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=all&days=7&scope=all&refresh=1'
    });
    expect(sideraReads).toBe(2);
    expect(hostScans).toBe(2);
  });

  it('scans read-only host fixture directories by default when hostHomeDir is injected', async () => {
    const dataDir = makeTempDir('sdr-v2c-usage-fixture-data-');
    const cwd = makeTempDir('sdr-v2c-usage-fixture-cwd-');
    const hostHomeDir = makeTempDir('sdr-v2c-usage-fixture-home-');
    const logPath = path.join(hostHomeDir, '.claude', 'projects', 'demo', 'session-1.jsonl');
    const nowIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const content = `${JSON.stringify({
      type: 'assistant',
      sessionId: 'host-session-1',
      timestamp: nowIso,
      message: {
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 30 }
      }
    })}\n`;
    writeFile(logPath, content);
    const beforeStat = fs.statSync(logPath);
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir
    });
    const res = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=local&refresh=1'
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().totals).toMatchObject({
      requests: 1,
      inputTokens: 330,
      outputTokens: 50,
      cacheReadTokens: 30,
      totalTokens: 380
    });
    expect(fs.statSync(logPath).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(fs.readFileSync(logPath, 'utf8')).toBe(content);
  });

  it('reads Sidera L2 ledger usage incrementally from multi-turn sessions in composition', async () => {
    const dataDir = makeTempDir('sdr-v2c-ledger-usage-data-');
    const cwd = makeTempDir('sdr-v2c-ledger-usage-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: 'first usage turn',
          replyText: 'first reply',
          usage: { inputTokens: 10, outputTokens: 5 }
        },
        {
          matchText: 'second usage turn',
          replyText: 'second reply',
          usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 4 }
        }
      ]
    });
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      hostHomeDir: makeTempDir('sdr-v2c-ledger-usage-host-')
    });
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd, profileId: 'coder' }
    });
    expect(created.statusCode).toBe(200);
    const chatId = created.json().chat.id as string;
    for (const [text, expectedTurn] of [
      ['first usage turn', 1],
      ['second usage turn', 2]
    ] as const) {
      const sent = await server.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/messages`,
        payload: { text }
      });
      expect(sent.statusCode).toBe(202);
      await waitForCondition(async () => {
        const detail = await server.app.inject({
          method: 'GET',
          url: `/api/chats/${chatId}`
        });
        const body = detail.json();
        return body.running === false && body.state?.turnCount === expectedTurn;
      });
    }
    const usage = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?kind=claude&days=7&scope=sidera&refresh=1'
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().totals).toMatchObject({
      sessions: 1,
      requests: 2,
      inputTokens: 30,
      outputTokens: 13,
      cacheReadTokens: 4,
      totalTokens: 43
    });
    expect(usage.json().byRole).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'coder', roleName: '全栈开发' })
      ])
    );
  });

  it('scans real Codex/Antigravity fixture shapes with model inheritance, snapshot dedupe, pricing, and Sidera session dedupe', async () => {
    const dataDir = makeTempDir('sdr-v2c-r2-scan-data-');
    const cwd = makeTempDir('sdr-v2c-r2-scan-cwd-');
    const hostHomeDir = makeTempDir('sdr-v2c-r2-scan-home-');
    const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const duplicateIso = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    const codexRollout = path.join(
      hostHomeDir,
      '.codex',
      'sessions',
      '2026',
      '12',
      '21',
      'rollout-2026-12-21T10-00-00-demo.jsonl'
    );
    const codexLines = [
      {
        timestamp: recentIso,
        type: 'session_meta',
        payload: { id: 'codex-conv-1', source: 'cli', cwd: '/tmp/project' }
      },
      {
        timestamp: recentIso,
        type: 'turn_context',
        payload: { model: 'gpt-6.3-astra', effort: 'high' }
      },
      {
        timestamp: recentIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 50
            },
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 50
            }
          },
          rate_limits: { primary: { used_percent: 10 } }
        }
      },
      {
        timestamp: duplicateIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 50
            },
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 50
            }
          },
          rate_limits: { primary: { used_percent: 20 } }
        }
      }
    ];
    writeFile(codexRollout, `${codexLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    const convId = 'gemini-conv-42';
    const antigravityTranscript = path.join(
      hostHomeDir,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    writeFile(
      antigravityTranscript,
      `${JSON.stringify({
        timestamp: recentIso,
        source: 'MODEL',
        model: 'gemini-4-neon',
        usage: {
          input_tokens: 300,
          output_tokens: 40,
          cache_read_input_tokens: 10
        }
      })}\n`
    );

    const scanWindow = {
      windowStartMs: Date.now() - 7 * 24 * 60 * 60 * 1000,
      windowEndMs: Date.now() + 60_000,
      knownWorkbenchSessionIds: new Set<string>(),
      homeDir: hostHomeDir
    };
    const codexScan = await readNativeHistoricalUsage({ ...scanWindow, kind: 'codex' });
    const codexRecords = codexScan.records.filter((record) => record.sessionId === 'codex-conv-1');
    expect(codexRecords).toHaveLength(1);
    expect(codexRecords[0]).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-6.3-astra',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20
    });
    const antigravityScan = await readNativeHistoricalUsage({
      ...scanWindow,
      kind: 'antigravity'
    });
    const antigravityRecords = antigravityScan.records.filter(
      (record) => record.sessionId === convId
    );
    expect(antigravityRecords).toHaveLength(1);
    expect(antigravityRecords[0]).toMatchObject({
      providerId: 'google',
      modelId: 'gemini-4-neon',
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 10
    });
    expect(codexScan.records.some((record) => record.providerId === 'model')).toBe(false);
    expect(codexScan.records.some((record) => record.providerId === 'cli')).toBe(false);

    const sideraUsageReader: SideraUsageReaderPort = {
      readUsage: () => [
        {
          sessionId: 'sidera-antigravity-1',
          runtimeId: 'antigravity',
          model: 'gemini-4-neon',
          timestamp: recentIso,
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 10,
          outcome: 'completed'
        }
      ],
      readKnownSessionIds: () => [convId]
    };
    const server = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir,
      sideraUsageReader
    });
    const localRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=local&refresh=1'
    });
    expect(localRes.statusCode).toBe(200);
    const local = localRes.json();
    expect(local.totals).toMatchObject({
      sessions: 1,
      requests: 1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      totalTokens: 150,
      unpricedRequests: 0
    });
    expect(local.totals.costUsd).toBeGreaterThan(0);
    expect(local.byRuntimeKind.map((row: { key: string }) => row.key)).toEqual(['codex']);
    expect(local.byModel).toEqual([
      expect.objectContaining({ model: 'gpt-6.3-astra', provider: 'openai' })
    ]);
    expect(local.byModel.some((row: { model?: string }) => row.model === 'unknown')).toBe(false);

    const allRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=all&refresh=0'
    });
    const sideraRes = await server.app.inject({
      method: 'GET',
      url: '/api/runtimes/usage?days=7&scope=sidera&refresh=0'
    });
    const all = allRes.json();
    const sidera = sideraRes.json();
    for (const field of [
      'sessions',
      'requests',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'totalTokens',
      'costUsd',
      'cacheSavingsUsd'
    ] as const) {
      expect(all.totals[field]).toBe(sidera.totals[field] + local.totals[field]);
    }
    expect(sidera.totals.requests).toBe(1);
  });

  it('passes managedExternally flags, runs background upgrades with probe refresh, and persists jobs', async () => {
    const dataDir = makeTempDir('sdr-v2c-upgrade-data-');
    const cwd = makeTempDir('sdr-v2c-upgrade-cwd-');
    const runtimeEngine = createStubRuntimeEngine({
      updates: {
        claude: {
          runtimeId: 'claude',
          currentVersion: '1.0.0',
          latestVersion: '2.0.0',
          updateAvailable: true,
          managedExternally: true,
          unavailableReason: 'installed by homebrew'
        }
      }
    });
    const upgraded: string[] = [];
    (runtimeEngine as unknown as {
      upgrade: (runtimeId: string) => Promise<Record<string, unknown>>;
    }).upgrade = async (runtimeId: string) => {
      upgraded.push(runtimeId);
      if (runtimeId === 'claude') {
        return {
          runtimeId,
          kind: 'upgraded',
          previousVersion: '1.0.0',
          installedVersion: '2.0.0',
          output: 'claude upgraded successfully'
        };
      }
      return {
        runtimeId,
        kind: 'unsupported',
        reason: 'managed_externally'
      };
    };

    const first = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine,
      oarVersionChecker: {
        check: async () => ({
          packageName: '@botiverse/oar',
          installedVersion: '0.155.4',
          latestVersion: '0.155.4',
          updateAvailable: false
        })
      }
    });
    const checkRes = await first.app.inject({
      method: 'POST',
      url: '/api/runtimes/check-updates'
    });
    expect(checkRes.statusCode).toBe(200);
    expect(checkRes.json().runtimes.claude).toMatchObject({
      managedExternally: true,
      unavailableReason: 'installed by homebrew',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0'
    });

    const beforeProbes = runtimeEngine.probeCalls.length;
    const jobsRes = await first.app.inject({
      method: 'POST',
      url: '/api/runtimes/update-jobs',
      payload: { runtimeIds: ['claude', 'codex'] }
    });
    expect(jobsRes.statusCode).toBe(200);
    expect(jobsRes.json().jobs).toHaveLength(2);
    expect(jobsRes.json().jobs.map((job: Record<string, unknown>) => job.status)).toEqual([
      'queued',
      'queued'
    ]);

    await waitForCondition(async () => {
      const res = await first.app.inject({ method: 'GET', url: '/api/runtimes/update-jobs' });
      const jobs = res.json().jobs as Array<Record<string, unknown>>;
      return jobs.every((job) => job.status !== 'queued' && job.status !== 'running');
    });
    const done = (
      await first.app.inject({ method: 'GET', url: '/api/runtimes/update-jobs' })
    ).json().jobs as Array<Record<string, unknown>>;
    expect(upgraded).toEqual(expect.arrayContaining(['claude', 'codex']));
    expect(done.find((job) => job.runtimeId === 'claude')).toMatchObject({
      status: 'succeeded',
      previousVersion: '1.0.0',
      installedVersion: '2.0.0',
      output: 'claude upgraded successfully'
    });
    expect(done.find((job) => job.runtimeId === 'codex')).toMatchObject({
      status: 'unsupported',
      reason: 'managed_externally'
    });
    expect(runtimeEngine.probeCalls.length).toBeGreaterThanOrEqual(beforeProbes + 2);
    const jobFile = path.join(dataDir, 'l4', 'runtime-update-jobs.json');
    expect(fs.statSync(jobFile).mode & 0o777).toBe(0o600);

    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const second = await makeServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine
    });
    const persisted = await second.app.inject({
      method: 'GET',
      url: '/api/runtimes/update-jobs'
    });
    expect(persisted.json().jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runtimeId: 'claude', status: 'succeeded' }),
        expect.objectContaining({ runtimeId: 'codex', status: 'unsupported' })
      ])
    );
  });
});
