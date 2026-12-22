import { afterEach, describe, expect, it } from 'vitest';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import { cleanupTempDirs, createStubRuntimeEngine, makeTempDir } from './test-helpers.js';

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

async function startServer() {
  const server = await createSideraServer({
    dataDir: makeTempDir('sdr-step3-clean-data-'),
    defaultWorkspaceCwd: makeTempDir('sdr-step3-clean-cwd-'),
    runtimeEngine: createStubRuntimeEngine(),
    hostHomeDir: makeTempDir('sdr-step3-clean-home-')
  });
  servers.push(server);
  return server;
}

async function pairDevice(
  server: SideraServerInstance,
  remoteAddress: string
): Promise<{ readonly cookie: string }> {
  await server.app.inject({
    method: 'PATCH',
    url: '/api/remote/settings',
    headers: UI,
    payload: { remoteEnabled: true, machineLabel: 'Step3 Host' }
  });
  const pairing = await server.app.inject({
    method: 'POST',
    url: '/api/remote/pairings',
    headers: UI,
    payload: { ttlSeconds: 300 }
  });
  const pairingData = pairing.json().data as Record<string, any>;
  const claim = await server.app.inject({
    method: 'POST',
    url: '/api/remote/pairings/claim',
    headers: UI,
    remoteAddress,
    payload: { pairingCode: pairingData.pairingCode, deviceLabel: 'Step3 Phone' }
  });
  const rawCookie = Array.isArray(claim.headers['set-cookie'])
    ? claim.headers['set-cookie'][0]!
    : String(claim.headers['set-cookie']);
  return { cookie: rawCookie.split(';')[0]! };
}

describe('Step 3 clean catalog endpoints', () => {
  it('retires /api/resources and /api/runtime-configs with 404', async () => {
    const server = await startServer();
    for (const request of [
      { method: 'GET' as const, url: '/api/resources' },
      { method: 'POST' as const, url: '/api/resources', payload: { kind: 'skill', name: 'legacy' } },
      { method: 'GET' as const, url: '/api/runtime-configs' },
      {
        method: 'POST' as const,
        url: '/api/runtime-configs',
        payload: { runtimeId: 'claude' }
      },
      {
        method: 'PATCH' as const,
        url: '/api/runtime-configs/rcfg_manager',
        payload: { runtimeId: 'codex' }
      }
    ]) {
      const response = await server.app.inject({
        ...request,
        headers: UI
      });
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(404);
    }
  });

  it('serves full UI skill lifecycle on /api/skills with CAS, archive, delete and paired-device access', async () => {
    const server = await startServer();
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: UI,
      payload: {
        name: 'clean-skill',
        description: 'Clean skill description',
        configuration: { sources: ['claude'] },
        package: {
          format: 'sidera-skill-v1',
          files: [
            {
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '---\nname: clean-skill\ndescription: Clean skill description\n---\nbody\n'
            }
          ]
        }
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().data).toMatchObject({
      slug: 'clean-skill',
      resourceId: 'skill:clean-skill',
      kind: 'skill',
      name: 'clean-skill',
      description: 'Clean skill description',
      archived: false,
      revision: 1,
      configuration: { slug: 'clean-skill', sources: ['claude'] },
      package: { format: 'sidera-skill-v1' }
    });

    const listed = await server.app.inject({
      method: 'GET',
      url: '/api/skills',
      headers: UI
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ resourceId: 'skill:clean-skill' })])
    );
    const legacyList = await server.app.inject({ method: 'GET', url: '/api/skills' });
    expect(legacyList.json().skills).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: 'clean-skill' })])
    );

    const fetched = await server.app.inject({
      method: 'GET',
      url: `/api/skills/${encodeURIComponent('skill:clean-skill')}`,
      headers: UI
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().data).toMatchObject({
      resourceId: 'skill:clean-skill',
      revision: 1
    });
    expect(fetched.json().data.content).toContain('body');

    const pkg = await server.app.inject({
      method: 'GET',
      url: '/api/skills/clean-skill/package'
    });
    expect(pkg.statusCode).toBe(200);
    expect(pkg.json().data.files).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'SKILL.md' })])
    );

    const updated = await server.app.inject({
      method: 'PUT',
      url: '/api/skills/clean-skill/package',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: {
          format: 'sidera-skill-v1',
          files: [
            {
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '---\nname: clean-skill\ndescription: Updated description\n---\nnext\n'
            },
            { path: 'docs/note.txt', encoding: 'utf8', content: 'note' }
          ]
        }
      }
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().data).toMatchObject({
      resourceId: 'skill:clean-skill',
      description: 'Updated description',
      revision: 2
    });

    const stale = await server.app.inject({
      method: 'PUT',
      url: '/api/skills/clean-skill',
      headers: UI,
      payload: { expectedRevision: 1, content: '---\nname: clean-skill\ndescription: stale\n---\n' }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('revision_conflict');

    const archived = await server.app.inject({
      method: 'POST',
      url: '/api/skills/clean-skill/archive',
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data).toMatchObject({
      archived: true,
      revision: 3,
      resourceId: 'skill:clean-skill',
      package: { format: 'sidera-skill-v1' }
    });
    const activeList = await server.app.inject({
      method: 'GET',
      url: '/api/skills',
      headers: UI
    });
    expect(
      (activeList.json().data as any[]).some((entry) => entry.resourceId === 'skill:clean-skill')
    ).toBe(false);
    const allList = await server.app.inject({
      method: 'GET',
      url: '/api/skills?includeArchived=true',
      headers: UI
    });
    expect(
      (allList.json().data as any[]).find((entry) => entry.resourceId === 'skill:clean-skill')
    ).toMatchObject({ archived: true, revision: 3 });

    const unarchived = await server.app.inject({
      method: 'POST',
      url: '/api/skills/clean-skill/unarchive',
      headers: UI,
      payload: { expectedRevision: 3 }
    });
    expect(unarchived.statusCode).toBe(200);
    expect(unarchived.json().data).toMatchObject({ archived: false, revision: 4 });

    const paired = await pairDevice(server, '192.168.88.21');
    const pairedCreate = await server.app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: { cookie: paired.cookie, ...UI },
      remoteAddress: '192.168.88.21',
      payload: { name: 'paired-skill', description: 'Paired skill' }
    });
    expect(pairedCreate.statusCode, pairedCreate.body).toBe(200);
    const pairedUpdate = await server.app.inject({
      method: 'PUT',
      url: '/api/skills/paired-skill',
      headers: { cookie: paired.cookie, ...UI },
      remoteAddress: '192.168.88.21',
      payload: { content: '---\nname: paired-skill\ndescription: Paired updated\n---\n' }
    });
    expect(pairedUpdate.statusCode, pairedUpdate.body).toBe(200);
    const pairedArchive = await server.app.inject({
      method: 'POST',
      url: '/api/skills/paired-skill/archive',
      headers: { cookie: paired.cookie, ...UI },
      remoteAddress: '192.168.88.21',
      payload: { expectedRevision: 2 }
    });
    expect(pairedArchive.statusCode, pairedArchive.body).toBe(200);

    const deleted = await server.app.inject({
      method: 'DELETE',
      url: '/api/skills/clean-skill',
      headers: UI
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().data).toEqual({
      deleted: true,
      slug: 'clean-skill',
      resourceId: 'skill:clean-skill'
    });
    const packageAfterDelete = await server.app.inject({
      method: 'GET',
      url: '/api/skills/clean-skill/package',
      headers: UI
    });
    expect(packageAfterDelete.statusCode).toBe(404);
    expect(packageAfterDelete.json().error).toBe('skill_not_found');
  });

  it('serves full UI MCP lifecycle on /api/connections/mcps with CAS, cwd, host guards and peer guards', async () => {
    const server = await startServer();
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: UI,
      payload: {
        name: 'clean-mcp',
        description: 'Clean MCP description',
        configuration: { sources: ['codex'] },
        package: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'clean-mcp-server'],
          cwd: '/tmp/clean-workdir'
        }
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().data).toMatchObject({
      name: 'clean-mcp',
      resourceId: 'mcp:clean-mcp',
      kind: 'mcp',
      description: 'Clean MCP description',
      archived: false,
      revision: 1,
      configuration: {},
      package: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'clean-mcp-server'],
        cwd: '/tmp/clean-workdir'
      }
    });

    const listed = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps',
      headers: UI
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ resourceId: 'mcp:clean-mcp' })])
    );
    const legacyList = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps'
    });
    expect(legacyList.json().mcps).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'clean-mcp' })])
    );

    const updated = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/clean-mcp',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: { transport: 'http', url: 'https://example.com/mcp' }
      }
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().data).toMatchObject({
      resourceId: 'mcp:clean-mcp',
      description: 'Clean MCP description',
      revision: 2,
      package: { transport: 'http', url: 'https://example.com/mcp' }
    });

    const stale = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/clean-mcp',
      headers: UI,
      payload: {
        expectedRevision: 1,
        package: { transport: 'http', url: 'https://example.com/stale' }
      }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('revision_conflict');

    const archived = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps/clean-mcp/archive',
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data).toMatchObject({ archived: true, revision: 3 });
    const staleArchive = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps/clean-mcp/unarchive',
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(staleArchive.statusCode).toBe(409);
    expect(staleArchive.json().error).toBe('revision_conflict');
    const activeList = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps',
      headers: UI
    });
    expect(
      (activeList.json().data as any[]).some((entry) => entry.resourceId === 'mcp:clean-mcp')
    ).toBe(false);
    const allList = await server.app.inject({
      method: 'GET',
      url: '/api/connections/mcps?includeArchived=true',
      headers: UI
    });
    expect(
      (allList.json().data as any[]).find((entry) => entry.resourceId === 'mcp:clean-mcp')
    ).toMatchObject({ archived: true, revision: 3 });
    const unarchived = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps/clean-mcp/unarchive',
      headers: UI,
      payload: { expectedRevision: 3 }
    });
    expect(unarchived.statusCode).toBe(200);
    expect(unarchived.json().data).toMatchObject({ archived: false, revision: 4 });

    const peerToken = 'step3-clean-peer-token-1234567890';
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_step3_guard_peer',
      label: 'Guard Peer',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken
    });
    const peerHeaders = { 'x-sidera-peer-token': peerToken };
    for (const request of [
      {
        method: 'POST' as const,
        url: '/api/connections/mcps',
        payload: { name: 'peer-mcp', package: { transport: 'stdio', command: 'npx' } }
      },
      {
        method: 'PUT' as const,
        url: '/api/connections/mcps/clean-mcp',
        payload: { package: { transport: 'http', url: 'https://example.com/peer' } }
      },
      {
        method: 'POST' as const,
        url: '/api/connections/mcps/clean-mcp/archive',
        payload: {}
      },
      {
        method: 'POST' as const,
        url: '/api/connections/mcps/clean-mcp/unarchive',
        payload: {}
      },
      { method: 'DELETE' as const, url: '/api/connections/mcps/clean-mcp' }
    ]) {
      const response = await server.app.inject({ ...request, headers: peerHeaders });
      expect(response.statusCode, `peer ${request.method} ${request.url}`).toBe(403);
      expect(response.json().error).toBe('federation_host_action_forbidden');
    }

    const paired = await pairDevice(server, '192.168.88.22');
    for (const request of [
      {
        method: 'POST' as const,
        url: '/api/connections/mcps',
        payload: { name: 'paired-mcp', package: { transport: 'stdio', command: 'npx' } }
      },
      {
        method: 'PUT' as const,
        url: '/api/connections/mcps/clean-mcp',
        payload: { package: { transport: 'http', url: 'https://example.com/paired' } }
      },
      {
        method: 'POST' as const,
        url: '/api/connections/mcps/clean-mcp/archive',
        payload: {}
      },
      {
        method: 'POST' as const,
        url: '/api/connections/mcps/clean-mcp/unarchive',
        payload: {}
      },
      { method: 'DELETE' as const, url: '/api/connections/mcps/clean-mcp' }
    ]) {
      const response = await server.app.inject({
        ...request,
        headers: { cookie: paired.cookie, ...UI },
        remoteAddress: '192.168.88.22'
      });
      expect(response.statusCode, `paired ${request.method} ${request.url}`).toBe(403);
      expect(response.json().error).toBe('local_owner_required');
    }

    const deleted = await server.app.inject({
      method: 'DELETE',
      url: '/api/connections/mcps/clean-mcp',
      headers: UI
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().data).toEqual({
      deleted: true,
      name: 'clean-mcp',
      resourceId: 'mcp:clean-mcp'
    });
    const deletedAgain = await server.app.inject({
      method: 'DELETE',
      url: '/api/connections/mcps/clean-mcp',
      headers: UI
    });
    expect(deletedAgain.statusCode).toBe(404);
    expect(deletedAgain.json().error).toBe('mcp_not_found');
  });

  it('reads and writes role runtime bindings directly through /api/roles and offline federation snapshots', async () => {
    const server = await startServer();
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'Clean Role',
        description: 'Direct binding role',
        runtimeId: 'codex',
        authSource: 'workbench_credential',
        credentialIds: ['cred-clean-1'],
        model: { providerId: 'openai', modelId: 'gpt-6' },
        thinking: { variant: 'high' },
        permissionMode: 'plan',
        resources: [{ resourceId: 'skill:clean-skill', revision: 1 }]
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    const createdRole = created.json().data as Record<string, any>;
    expect(createdRole).toMatchObject({
      name: 'Clean Role',
      runtimeId: 'codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-clean-1'],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: { variant: 'high' },
      permissionMode: 'plan',
      runnable: true,
      revision: 1
    });
    expect(createdRole.runtimeConfigId).toBeUndefined();
    const roleId = createdRole.roleId as string;

    const listed = await server.app.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(
      (listed.json().data as any[]).find((entry) => entry.roleId === roleId)
    ).toMatchObject({
      runtimeId: 'codex',
      authSource: 'workbench_credential',
      credentialIds: ['cred-clean-1'],
      model: { providerId: 'openai', modelId: 'gpt-6' },
      thinking: { variant: 'high' }
    });

    const patched = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: {
        expectedRevision: 1,
        runtimeId: 'claude',
        authSource: 'native_current',
        credentialIds: [],
        model: null,
        thinking: null
      }
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().data).toMatchObject({
      roleId,
      runtimeId: 'claude',
      authSource: 'native_current',
      credentialIds: [],
      model: null,
      thinking: null,
      revision: 2
    });

    const stale = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: { expectedRevision: 1, name: 'Stale Role' }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('revision_conflict');
    const invalidRuntime = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: { runtimeId: '' }
    });
    expect(invalidRuntime.statusCode).toBe(400);
    const invalidAuth = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: { authSource: 'invalid_source' }
    });
    expect(invalidAuth.statusCode).toBe(400);
    const invalidCredentials = await server.app.inject({
      method: 'PATCH',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI,
      payload: { credentialIds: 'not-an-array' }
    });
    expect(invalidCredentials.statusCode).toBe(400);

    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_step3_offline',
      label: 'Offline Peer',
      hostname: 'offline-peer',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'step3-offline-peer-token-123456',
      summary: {
        chats: [],
        runtimes: [{ id: 'codex', label: 'Codex', installed: true, version: '2.0.0' }],
        catalog: {
          roles: [
            {
              kind: 'role',
              id: 'off-role',
              hash: 'hash-off-role',
              archived: false,
              role: {
                id: 'off-role',
                name: 'Offline Role',
                description: 'Offline role description',
                skillSlugs: ['off-skill'],
                mcpServerNames: [],
                preferredRuntimeId: 'codex',
                preferredModel: 'gpt-6'
              }
            }
          ],
          skills: [
            {
              kind: 'skill',
              id: 'off-skill',
              hash: 'hash-off-skill',
              archived: false,
              skill: {
                slug: 'off-skill',
                name: 'Offline Skill',
                description: 'Offline skill description',
                content: '# Offline\n'
              }
            }
          ]
        }
      }
    });

    const offlineRoles = await server.app.inject({
      method: 'GET',
      url: '/api/m/mch_step3_offline/api/roles',
      headers: UI
    });
    expect(offlineRoles.statusCode).toBe(200);
    expect(offlineRoles.headers['x-sidera-offline-snapshot']).toBe('1');
    expect(offlineRoles.json().data).toEqual([
      expect.objectContaining({
        roleId: 'off-role',
        runtimeId: 'codex',
        authSource: 'native_current',
        credentialIds: [],
        model: { modelId: 'gpt-6' }
      })
    ]);
    expect(JSON.stringify(offlineRoles.json().data)).not.toContain('runtimeConfigId');

    const offlineSkills = await server.app.inject({
      method: 'GET',
      url: '/api/m/mch_step3_offline/api/skills?includeArchived=true',
      headers: UI
    });
    expect(offlineSkills.statusCode).toBe(200);
    expect(offlineSkills.json().data).toEqual([
      expect.objectContaining({
        slug: 'off-skill',
        resourceId: 'skill:off-skill',
        kind: 'skill',
        name: 'Offline Skill',
        description: 'Offline skill description',
        archived: false,
        revision: 1,
        configuration: { slug: 'off-skill', sources: [] },
        package: expect.objectContaining({
          format: 'sidera-skill-v1',
          files: [
            expect.objectContaining({
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '# Offline\n'
            })
          ]
        })
      })
    ]);

    const offlineMcps = await server.app.inject({
      method: 'GET',
      url: '/api/m/mch_step3_offline/api/connections/mcps',
      headers: UI
    });
    expect(offlineMcps.statusCode).toBe(200);
    expect(offlineMcps.json().data).toEqual([]);
  });

  it('accepts wrapped package/definition input on non-UI MCP POST/PUT with cwd and CAS', async () => {
    const server = await startServer();
    const created = await server.app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      payload: {
        name: 'wrapped-mcp',
        package: {
          transport: 'stdio',
          command: 'node',
          args: ['-v'],
          cwd: '/tmp/wrapped-cwd'
        }
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().server).toMatchObject({
      name: 'wrapped-mcp',
      transport: 'stdio',
      command: 'node',
      args: ['-v'],
      revision: 1,
      metadata: { cwd: '/tmp/wrapped-cwd' }
    });
    expect(created.json().data).toBeUndefined();

    const updated = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/wrapped-mcp',
      payload: {
        expectedRevision: 1,
        definition: {
          transport: 'stdio',
          command: 'node',
          args: ['--version'],
          cwd: '/tmp/wrapped-cwd-2'
        }
      }
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().server).toMatchObject({
      name: 'wrapped-mcp',
      command: 'node',
      args: ['--version'],
      revision: 2,
      metadata: { cwd: '/tmp/wrapped-cwd-2' }
    });

    const stale = await server.app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/wrapped-mcp',
      payload: {
        expectedRevision: 1,
        package: { transport: 'stdio', command: 'node', cwd: '/tmp/stale' }
      }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('revision_conflict');
  });
});
