import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import type {
  RuntimeDescriptor,
  RuntimeEngine,
  RuntimeProbeResult,
  RuntimeUpdateInfo
} from '@sidera/runtime';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import { createRuntimesModule } from '../src/modules/runtimes/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition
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

describe('L4B-CR-01 chat detail latestEventSeq', () => {
  it('returns latestEventSeq from GET /api/chats/:id and advances it after events', async () => {
    const dataDir = makeTempDir('sdr-l4b-r2-chat-data-');
    const cwd = makeTempDir('sdr-l4b-r2-chat-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'hello events', replyText: 'hello reply' }]
    });
    const server = await createSideraServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost()
    });
    servers.push(server);

    const created = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd }
    });
    expect(created.statusCode).toBe(200);
    const sessionId = created.json().chat.id as string;

    const initialDetail = await server.app.inject({
      method: 'GET',
      url: `/api/chats/${sessionId}`
    });
    expect(initialDetail.statusCode).toBe(200);
    expect(typeof initialDetail.json().latestEventSeq).toBe('number');
    expect(initialDetail.json().latestEventSeq).toBe(0);

    const sent = await server.app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'hello events' }
    });
    expect(sent.statusCode).toBe(202);

    let latestSeq = 0;
    await waitForCondition(async () => {
      const response = await server.app.inject({
        method: 'GET',
        url: `/api/chats/${sessionId}`
      });
      if (response.statusCode !== 200) return false;
      const body = response.json() as {
        readonly running: boolean;
        readonly latestEventSeq?: number;
      };
      latestSeq = body.latestEventSeq ?? 0;
      return body.running === false && latestSeq > 0;
    });

    const afterDetail = await server.app.inject({
      method: 'GET',
      url: `/api/chats/${sessionId}`
    });
    expect(afterDetail.statusCode).toBe(200);
    expect(afterDetail.json().latestEventSeq).toBe(latestSeq);
    expect(latestSeq).toBeGreaterThan(0);
  });
});

describe('L4B-CR-02 bounded per-CLI check-updates timeout', () => {
  it('resolves hanging and failing CLI checks to null within the bounded timeout', async () => {
    const dataDir = makeTempDir('sdr-l4b-r2-runtimes-');
    const descriptors: readonly RuntimeDescriptor[] = [
      {
        id: 'fast-cli',
        brand: { name: 'Fast CLI', icon: 'fast' },
        binaryNames: ['fast'],
        supportsCrossCwdResume: false,
        supportsHistoryInjection: false
      },
      {
        id: 'slow-cli',
        brand: { name: 'Slow CLI', icon: 'slow' },
        binaryNames: ['slow'],
        supportsCrossCwdResume: false,
        supportsHistoryInjection: false
      },
      {
        id: 'broken-cli',
        brand: { name: 'Broken CLI', icon: 'broken' },
        binaryNames: ['broken'],
        supportsCrossCwdResume: false,
        supportsHistoryInjection: false
      }
    ];
    const capabilities = {
      steer: true,
      images: true,
      manualCompaction: true,
      stopTask: false,
      fileChanges: true,
      nativeSessionFile: true,
      historyInjection: false,
      mcpTransports: ['stdio', 'http'] as const,
      supportsMcpCredentials: true,
      supportsSystemPromptReplace: true,
      supportsAppendSystemPrompt: true,
      supportsNativeReadOnly: true,
      supportsSandboxReadOnlyFallback: true
    };
    const probeFor = (runtimeId: string): RuntimeProbeResult => ({
      runtimeId,
      installed: true,
      meetsMinVersion: true,
      capabilities
    });
    const updateCalls: string[] = [];
    const runtimeEngine = {
      listDescriptors: () => descriptors,
      getDescriptor: (runtimeId: string) =>
        descriptors.find((descriptor) => descriptor.id === runtimeId),
      probe: async (runtimeId: string) => probeFor(runtimeId),
      probeAll: async () => descriptors.map((descriptor) => probeFor(descriptor.id)),
      authStatus: async (runtimeId: string) => ({ runtimeId, authenticated: true }),
      listModels: async () => [],
      accountUsage: async () => null,
      checkUpdate: (runtimeId: string): Promise<RuntimeUpdateInfo | null> => {
        updateCalls.push(runtimeId);
        if (runtimeId === 'slow-cli') return new Promise<RuntimeUpdateInfo | null>(() => {});
        if (runtimeId === 'broken-cli') return Promise.reject(new Error('vendor check failed'));
        return Promise.resolve({
          runtimeId,
          currentVersion: '1.0.0',
          latestVersion: '1.2.0',
          updateAvailable: true
        });
      },
      openSession: async () => {
        throw new Error('openSession must not be called by runtimes maintenance');
      },
      registerHarness: () => {},
      registerModule: () => {}
    } as unknown as RuntimeEngine;

    const app = Fastify({ logger: false });
    const module = createRuntimesModule({
      runtimeEngine,
      dataDir,
      runtimeHostEnv: {},
      oarVersionChecker: {
        check: async () => ({
          packageName: '@botiverse/oar',
          installedVersion: '0.143.0',
          latestVersion: '0.155.4',
          updateAvailable: true
        })
      },
      checkUpdateTimeoutMs: 60
    });
    module.register(app);
    await app.ready();
    try {
      const startedAt = Date.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/runtimes/check-updates'
      });
      const elapsedMs = Date.now() - startedAt;
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        readonly checkedAt: string;
        readonly oarDriver: {
          readonly installedVersion: string | null;
          readonly latestVersion: string | null;
          readonly updateAvailable: boolean;
        };
        readonly runtimes: Record<string, RuntimeUpdateInfo | null>;
      };
      expect(typeof body.checkedAt).toBe('string');
      expect(body.oarDriver).toMatchObject({
        installedVersion: '0.143.0',
        latestVersion: '0.155.4',
        updateAvailable: true
      });
      expect(body.runtimes['fast-cli']).toMatchObject({
        runtimeId: 'fast-cli',
        updateAvailable: true
      });
      expect(body.runtimes['slow-cli']).toBeNull();
      expect(body.runtimes['broken-cli']).toBeNull();
      expect(updateCalls).toEqual(
        expect.arrayContaining(['fast-cli', 'slow-cli', 'broken-cli'])
      );
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      await app.close();
    }
  });
});
