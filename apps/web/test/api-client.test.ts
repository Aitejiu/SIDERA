import { afterEach, describe, expect, it, vi } from 'vitest';

import { chatApi } from '../src/shared/api/client.js';

const originalFetch = globalThis.fetch;

function recordFetch(): string[] {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('central Web API query serialization', () => {
  it('sends Catalog includeArchived/includeRevoked as true instead of 1', async () => {
    const calls = recordFetch();
    await chatApi.listRoles(true);
    await chatApi.listRuntimeConfigs(true);
    await chatApi.listResources(true);
    await chatApi.listCredentials(true);
    expect(calls).toEqual([
      '/api/roles?includeArchived=true',
      '/api/runtime-configs?includeArchived=true',
      '/api/resources?includeArchived=true',
      '/api/credentials?includeRevoked=true'
    ]);
  });

  it('uses the memory connection HTTP contract without generic package reads', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input), method: init?.method ?? 'GET',
        ...(init?.body === undefined ? {} : { body: String(init.body) })
      });
      return new Response(JSON.stringify({ data: [] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }) as typeof fetch;
    await chatApi.listMemoryConnections(true);
    await chatApi.createMemoryConnection({
      name: 'Memory', description: 'Synthetic',
      ownership: { kind: 'role', roleId: '11111111-1111-4111-8111-111111111111' }
    });
    await chatApi.getMemoryConnection('memory id');
    await chatApi.archiveMemoryConnection('memory id', 4);
    expect(calls[0]).toEqual({ url: '/api/memory-connections?includeArchived=true', method: 'GET' });
    expect(calls[1]).toMatchObject({ url: '/api/memory-connections', method: 'POST' });
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      name: 'Memory', description: 'Synthetic',
      ownership: { kind: 'role', roleId: '11111111-1111-4111-8111-111111111111' }
    });
    expect(calls[2]).toEqual({ url: '/api/memory-connections/memory%20id', method: 'GET' });
    expect(calls[3]).toMatchObject({ url: '/api/memory-connections/memory%20id/archive', method: 'POST' });
    expect(JSON.parse(calls[3]!.body!)).toEqual({ expectedRevision: 4 });
    expect(calls.some((call) => call.url.includes('/package'))).toBe(false);
  });

  it('keeps the existing Chat includeArchived=1 contract untouched', async () => {
    const calls = recordFetch();
    await chatApi.listChats(true);
    expect(calls).toEqual(['/api/chats?includeArchived=1']);
  });

  it('serializes MCP definition, preparation status and credential usage contract fields', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(init?.body === undefined ? {} : { body: String(init.body) })
      });
      const data = String(input).includes('/preparations/')
        ? {
            preparationId: 'prep',
            runtimeId: 'runtime',
            scopeId: 'role',
            snapshotHash: 'hash',
            status: 'unverified',
            verified: false,
            observedAt: '2026-11-18T00:00:00.000Z',
            resources: []
          }
        : String(input).includes('/package')
          ? {
              definition: {
                format: 'workbench-mcp-v1',
                transport: 'stdio',
                enabled: true,
                command: ['node', 'server.mjs']
              },
              digest: 'sha256:digest',
              credentialIds: []
            }
          : {};
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }) as typeof fetch;

    await chatApi.getMcpDefinition('mcp id', 7, 'role-id');
    await chatApi.saveMcpDefinition('mcp id', 7, {
      roleId: 'role-id',
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['node', 'server.mjs']
      }
    });
    await chatApi.getPreparationResources('prep id');
    await chatApi.createCredential({
      alias: 'mcp-key',
      secret: 'synthetic',
      usage: 'mcp'
    });

    expect(calls[0]).toEqual({
      url: '/api/resources/mcp%20id/package?revision=7&roleId=role-id',
      method: 'GET'
    });
    expect(calls[1]).toMatchObject({
      url: '/api/resources/mcp%20id/package',
      method: 'PUT'
    });
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      expectedRevision: 7,
      roleId: 'role-id',
      package: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['node', 'server.mjs']
      }
    });
    expect(calls[2]).toEqual({
      url: '/api/preparations/prep%20id/resources',
      method: 'GET'
    });
    expect(JSON.parse(calls[3]!.body!)).toEqual({
      alias: 'mcp-key',
      secret: 'synthetic',
      usage: 'mcp'
    });
  });

  it('serializes Skill package revision and role ownership without adding fields', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(init?.body === undefined ? {} : { body: String(init.body) })
      });
      return new Response(
        JSON.stringify({ data: String(input).includes('/package') ? { manifest: {}, files: [] } : {} }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    await chatApi.getSkillPackage('resource id', 7, 'role-id');
    await chatApi.saveSkillPackage('resource id', 7, {
      roleId: 'role-id',
      package: {
        format: 'workbench-skill-v1',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: 'draft' }]
      }
    });
    await chatApi.createResource({
      kind: 'skill',
      name: '合成 Skill',
      ownership: { kind: 'shared' }
    });
    await chatApi.archiveResource('resource id', 7);

    expect(calls[0]).toEqual({
      url: '/api/resources/resource%20id/package?revision=7&roleId=role-id',
      method: 'GET'
    });
    expect(calls[1]).toMatchObject({
      url: '/api/resources/resource%20id/package',
      method: 'PUT'
    });
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      expectedRevision: 7,
      roleId: 'role-id',
      package: {
        format: 'workbench-skill-v1',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: 'draft' }]
      }
    });
    expect(calls[2]).toMatchObject({ url: '/api/resources', method: 'POST' });
    expect(JSON.parse(calls[2]!.body!)).toEqual({
      kind: 'skill',
      name: '合成 Skill',
      ownership: { kind: 'shared' }
    });
    expect(calls[3]).toMatchObject({
      url: '/api/resources/resource%20id/archive',
      method: 'POST'
    });
  });

  it('omits optional boolean query parameters when not requested', async () => {
    const calls = recordFetch();
    await chatApi.listRoles();
    await chatApi.listRuntimeConfigs();
    await chatApi.listResources();
    await chatApi.listCredentials();
    expect(calls).toEqual([
      '/api/roles',
      '/api/runtime-configs',
      '/api/resources',
      '/api/credentials'
    ]);
  });
});
