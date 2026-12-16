import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@sidera/catalog';
import type { RuntimeExecutionGateway } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const temporaryDirectories: string[] = [];
const openApps: SideraApp[] = [];

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close().catch(() => undefined);
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

const catalog = {
  async getRole(reference: { roleId: string }) {
    return {
      roleId: reference.roleId,
      name: 'Developer',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: [],
      runnable: true
    };
  },
  async resolveExecution() {
    throw new Error('resolveExecution is not used in this test');
  }
} as unknown as CatalogService;

const gateway = {} as unknown as RuntimeExecutionGateway;

async function createApp(): Promise<SideraApp> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sidera-chat-sse-'));
  temporaryDirectories.push(dataDir);
  const workbench = await createSideraApp({
    dataDir,
    catalogService: catalog,
    runtimeExecutionGateway: gateway,
    chatPollIntervalMs: 60_000
  });
  openApps.push(workbench);
  return workbench;
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: unknown
) {
  const headers: Record<string, string> = { host: '127.0.0.1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 1500
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for SSE chunk. Received:\n${text}`);
    }
    const step = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out reading SSE stream. Received:\n${text}`)), remaining)
      )
    ]);
    if (step.done) break;
    text += decoder.decode(step.value, { stream: true });
  }
  return text;
}

describe('F5 chat SSE immediate handshake flush and clean teardown', () => {
  it('flushes retry directive and connected comment immediately even when after equals latestSequence', async () => {
    const workbench = await createApp();
    const created = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Initial SSE Flush'
    });
    expect(created.statusCode).toBe(201);
    const chat = created.json().data as { chatId: string; revision: number };

    const recordsRes = await inject(workbench, 'GET', `/api/chats/${chat.chatId}/records?after=0&limit=50`);
    expect(recordsRes.statusCode).toBe(200);
    const latestSeq = recordsRes.json().data.nextSequence as number;
    expect(latestSeq).toBeGreaterThanOrEqual(1);

    const address = await workbench.app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const startedAt = Date.now();
    const response = await fetch(`${address}/api/chats/${chat.chatId}/events?after=${latestSeq}`, {
      signal: controller.signal
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-store, no-transform');
    expect(response.headers.get('pragma')).toBe('no-cache');

    const reader = response.body!.getReader();
    const firstPayload = await readUntil(reader, (text) => text.includes(': connected'), 1000);
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1000);
    expect(firstPayload).toContain('retry: 2500\n\n: connected\n\n');
    expect(firstPayload).not.toContain('chat.created');

    // Subsequent live mutations still stream normally after the initial handshake frame.
    const renamed = await inject(workbench, 'PATCH', `/api/chats/${chat.chatId}`, {
      expectedRevision: chat.revision,
      title: 'Live After Handshake'
    });
    expect(renamed.statusCode).toBe(200);

    const livePayload = await readUntil(reader, (text) => text.includes('chat.renamed'), 1500);
    expect(livePayload).toContain('Live After Handshake');

    // Aborting the client stream releases the observer cleanly so app.close() finishes promptly.
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const closeStart = Date.now();
    await workbench.close();
    openApps.pop();
    expect(Date.now() - closeStart).toBeLessThan(1000);
  });

  it('closes active chat SSE streams promptly on server shutdown without hanging', async () => {
    const workbench = await createApp();
    const created = await inject(workbench, 'POST', '/api/chats', {
      roleId: ROLE_ID,
      title: 'Shutdown SSE'
    });
    expect(created.statusCode).toBe(201);
    const chat = created.json().data as { chatId: string };

    const address = await workbench.app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/chats/${chat.chatId}/events?after=1`, {
      signal: controller.signal
    });
    const reader = response.body!.getReader();
    const initial = await readUntil(reader, (text) => text.includes(': connected'), 1000);
    expect(initial).toContain(': connected');

    const closeStart = Date.now();
    await workbench.close();
    openApps.pop();
    expect(Date.now() - closeStart).toBeLessThan(1000);

    // Stream should reach EOF once server closes.
    const eof = await reader.read();
    expect(eof.done).toBe(true);
    controller.abort();
  });
});
