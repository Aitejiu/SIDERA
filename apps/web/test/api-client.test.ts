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

  it('keeps the existing Chat includeArchived=1 contract untouched', async () => {
    const calls = recordFetch();
    await chatApi.listChats(true);
    expect(calls).toEqual(['/api/chats?includeArchived=1']);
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
