import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import { createSharesModule } from '../src/modules/shares/index.js';
import type { ChatCoordinationPort } from '../src/shared/chat-bridge.js';
import type { ChatMetadataStore } from '../src/shared/session-meta-ports.js';
import type { KeepAwakeRunner } from '../src/modules/remote-access/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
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
  vi.restoreAllMocks();
});

async function startServer(
  options: Parameters<typeof createSideraServer>[0],
  listen = true
): Promise<{ readonly server: SideraServerInstance; readonly url: string }> {
  const server = await createSideraServer(options);
  servers.push(server);
  if (!listen) return { server, url: '' };
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  return { server, url: address.url };
}

function baseOptions(prefix: string): Parameters<typeof createSideraServer>[0] {
  return {
    dataDir: makeTempDir(`sdr-u7-${prefix}-data-`),
    defaultWorkspaceCwd: makeTempDir(`sdr-u7-${prefix}-cwd-`),
    runtimeEngine: createStubRuntimeEngine(),
    hostHomeDir: makeTempDir(`sdr-u7-${prefix}-home-`),
    networkInterfacesProvider: () => ({})
  };
}

async function jsonFetch<T>(
  url: string,
  init: RequestInit = {}
): Promise<{ readonly status: number; readonly body: T; readonly text: string }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body !== undefined && typeof init.body === 'string'
        ? { 'content-type': 'application/json' }
        : {}),
      ...(init.headers ?? {})
    }
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body: body as T, text };
}

function decodeJoinCode(joinCode: string): Record<string, any> {
  return JSON.parse(
    Buffer.from(joinCode.slice('sidera-join://'.length), 'base64url').toString('utf8')
  ) as Record<string, any>;
}

describe('L4-UI-U7 functional audit repairs', () => {
  it('FUNC-01: normalizes cross-machine proxy suffixes without /api while keeping /api-prefixed proxies intact', async () => {
    const { server: serverB, url: urlB } = await startServer(baseOptions('func01-b'));
    const { server: serverA, url: urlA } = await startServer(baseOptions('func01-a'));
    const idA = serverA.composition.modules.federation.getSelfMachineId();
    const idB = serverB.composition.modules.federation.getSelfMachineId();
    const token = 'u7-func01-peer-token-1234567890';
    await serverA.composition.modules.federation.registerPeer({
      machineId: idB,
      label: 'B',
      hostname: serverA.composition.modules.federation.getSelfIdentity().hostname,
      endpoints: [{ kind: 'lan', url: urlB }],
      peerToken: token
    });
    await serverB.composition.modules.federation.registerPeer({
      machineId: idA,
      label: 'A',
      hostname: serverB.composition.modules.federation.getSelfIdentity().hostname,
      endpoints: [{ kind: 'lan', url: urlA }],
      peerToken: token
    });
    const created = await jsonFetch<Record<string, any>>(`${urlB}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', title: 'U7 Proxy Chat' })
    });
    expect(created.status).toBe(200);
    const chatId = created.body.chat.id as string;

    // core.tsx machineApiUrl(scope, 'chats') strips /api, yielding /api/m/:id/chats.
    const withoutApiPrefix = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(idB)}/chats`
    );
    expect(withoutApiPrefix.status, withoutApiPrefix.text).toBe(200);
    expect(withoutApiPrefix.body.chats).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: chatId })])
    );

    const withApiPrefix = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(idB)}/api/chats`
    );
    expect(withApiPrefix.status, withApiPrefix.text).toBe(200);
    expect(withApiPrefix.body.chats).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: chatId })])
    );

    const forbidden = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(idB)}/remote/settings`
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('federation_host_action_forbidden');
  });

  it('FUNC-02: advertises loopback-only self endpoints on loopback baseUrl, filters self/loopback aliases, and routes tunnel-first', async () => {
    const { networkInterfacesProvider: _defaultNicProvider, ...defaultNicOptions } =
      baseOptions('func02-self');
    const { server: localOnly, url: localUrl } = await startServer(defaultNicOptions);
    const port = new URL(localUrl).port;
    const selfIdentity = localOnly.composition.modules.federation.getSelfIdentity();
    expect(selfIdentity.endpoints.every((endpoint) => endpoint.kind === 'loopback')).toBe(true);
    expect(selfIdentity.endpoints.some((endpoint) => endpoint.url.includes(`127.0.0.1:${port}`))).toBe(
      true
    );

    // A non-loopback advertised baseUrl restores external interface advertising.
    localOnly.composition.runtimeHostEnv.SIDERA_API_URL = `http://192.168.50.10:${port}`;
    const advertised = localOnly.composition.modules.federation.getSelfIdentity();
    expect(
      advertised.endpoints.some(
        (endpoint) =>
          endpoint.kind === 'lan' && endpoint.url === `http://192.168.50.10:${port}`
      )
    ).toBe(true);
    expect(advertised.endpoints.some((endpoint) => endpoint.kind === 'loopback')).toBe(true);

    // Direct endpoint filtering: own baseUrl origin and loopback endpoints are skipped for a
    // different-hostname peer, while non-loopback endpoints remain reachable.
    let responderHits = 0;
    const responder = http.createServer((_req, res) => {
      responderHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => responder.listen(0, '127.0.0.1', resolve));
    const responderUrl = `http://127.0.0.1:${(responder.address() as net.AddressInfo).port}`;
    try {
      const { server: filterServer, url: filterUrl } = await startServer(baseOptions('func02-filter'));
      const filterPort = new URL(filterUrl).port;
      const filterToken = 'u7-func02-filter-token-1234567890';
      await filterServer.composition.modules.federation.registerPeer({
        machineId: 'mch_u7_loop_peer',
        label: 'Loopback Peer',
        hostname: 'other-host-loopback',
        // Legacy persisted peers may store loopback URLs under kind 'lan'; filtering must be URL-based.
        endpoints: [{ kind: 'lan', url: responderUrl }],
        peerToken: filterToken
      });
      await filterServer.composition.modules.federation.registerPeer({
        machineId: 'mch_u7_self_peer',
        label: 'Self Alias Peer',
        hostname: 'other-host-self',
        endpoints: [{ kind: 'lan', url: `http://127.0.0.1:${filterPort}` }],
        peerToken: filterToken
      });
      await expect(
        filterServer.composition.modules.federation.requestPeer('mch_u7_loop_peer', {
          method: 'GET',
          path: '/api/health',
          transport: 'direct',
          timeoutMs: 500
        })
      ).rejects.toMatchObject({ statusCode: 502 });
      await expect(
        filterServer.composition.modules.federation.requestPeer('mch_u7_self_peer', {
          method: 'GET',
          path: '/api/health',
          transport: 'direct',
          timeoutMs: 500
        })
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(responderHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => responder.close(() => resolve()));
    }

    // Tunnel-first routing: an open reverse tunnel is used immediately even when the peer also
    // advertises a blackholed direct endpoint (which must never be dialed).
    let blackholeConnections = 0;
    const blackholeSockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      blackholeConnections += 1;
      blackholeSockets.add(socket);
      socket.on('close', () => blackholeSockets.delete(socket));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
    const blackholePort = (blackhole.address() as net.AddressInfo).port;
    try {
      const keepAliveSpy = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
      const { server: serverB, url: urlB } = await startServer(baseOptions('func02-tunnel-b'));
      const { server: serverA, url: urlA } = await startServer(baseOptions('func02-tunnel-a'));
      const idA = serverA.composition.modules.federation.getSelfMachineId();
      const idB = serverB.composition.modules.federation.getSelfMachineId();
      const tunnelToken = 'u7-func02-tunnel-token-1234567890';
      await serverB.composition.modules.federation.registerPeer({
        machineId: idA,
        label: 'Hub A',
        hostname: serverB.composition.modules.federation.getSelfIdentity().hostname,
        endpoints: [
          { kind: 'lan', url: `http://127.0.0.1:${blackholePort}` },
          { kind: 'loopback', url: `http://127.0.0.1:${new URL(urlB).port}` }
        ],
        peerToken: tunnelToken,
        initiateTunnel: false
      });
      await serverA.composition.modules.federation.registerPeer({
        machineId: idB,
        label: 'NAT B',
        hostname: serverA.composition.modules.federation.getSelfIdentity().hostname,
        endpoints: [{ kind: 'public', url: urlB }],
        peerToken: tunnelToken,
        initiateTunnel: true
      });
      // Wait for the upgrade-triggered initial peer refresh to settle on the tunnel so the
      // subsequent proxy request is the only thing that could dial the direct endpoint.
      await waitForCondition(async () => blackholeConnections >= 1, 3000, 30);
      await new Promise((resolve) => setTimeout(resolve, 1400));
      const connectionsBeforeProxy = blackholeConnections;
      const started = Date.now();
      const proxied = await jsonFetch<Record<string, any>>(
        `${urlB}/api/m/${encodeURIComponent(idA)}/api/chats`
      );
      const elapsed = Date.now() - started;
      expect(proxied.status, proxied.text).toBe(200);
      expect(Array.isArray(proxied.body.chats)).toBe(true);
      expect(blackholeConnections).toBe(connectionsBeforeProxy);
      expect(elapsed).toBeLessThan(1500);
      expect(keepAliveSpy).toHaveBeenCalledWith(true, 15_000);
      void urlA;
    } finally {
      for (const socket of blackholeSockets) socket.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });

  it('FUNC-02: registers an unref-ed 15s tunnel reconnect interval and clears it on dispose', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const { server } = await startServer(baseOptions('func02-interval'));
    const reconnectIndex = setIntervalSpy.mock.calls.findIndex((call) => call[1] === 15_000);
    expect(reconnectIndex).toBeGreaterThanOrEqual(0);
    const timerHandle = setIntervalSpy.mock.results[reconnectIndex]!.value;
    expect(timerHandle && typeof timerHandle.unref).toBe('function');
    await server.close();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timerHandle);
  });

  it('U7-CR-01: reports actual listenHost on 0.0.0.0, advertises NIC endpoints there, and stays loopback-only on 127.0.0.1 with default OS NICs', async () => {
    const externalProvider = () =>
      ({
        lo0: [
          {
            address: '127.0.0.1',
            netmask: '255.0.0.0',
            family: 'IPv4' as const,
            mac: '00:00:00:00:00:00',
            internal: true,
            cidr: '127.0.0.1/8'
          }
        ],
        en0: [
          {
            address: '192.168.50.10',
            netmask: '255.255.255.0',
            family: 'IPv4' as const,
            mac: 'aa:bb:cc:dd:ee:ff',
            internal: false,
            cidr: '192.168.50.10/24'
          }
        ],
        utun3: [
          {
            address: '100.64.1.2',
            netmask: '255.255.255.255',
            family: 'IPv4' as const,
            mac: '',
            internal: false,
            cidr: '100.64.1.2/32'
          }
        ]
      }) as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

    const wildcard = await createSideraServer({
      ...baseOptions('cr01-wildcard'),
      networkInterfacesProvider: externalProvider
    });
    servers.push(wildcard);
    const wildcardListen = await wildcard.listen({ host: '0.0.0.0', port: 0 });
    expect(wildcard.composition.runtimeHostEnv.SIDERA_LISTEN_HOST).toBe('0.0.0.0');
    const wildcardStatus = await wildcard.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(wildcardStatus.statusCode).toBe(200);
    expect(wildcardStatus.json().data).toMatchObject({
      listenHost: '0.0.0.0',
      listenPort: wildcardListen.port
    });
    const wildcardEndpoints = wildcard.composition.modules.federation.getSelfIdentity().endpoints;
    expect(wildcardEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'lan',
          url: `http://192.168.50.10:${wildcardListen.port}`
        }),
        expect.objectContaining({
          kind: 'overlay_ip',
          url: `http://100.64.1.2:${wildcardListen.port}`
        })
      ])
    );

    const { networkInterfacesProvider: _defaultNicProvider, ...loopbackOptions } =
      baseOptions('cr01-loopback');
    const loopback = await createSideraServer(loopbackOptions);
    servers.push(loopback);
    const loopbackListen = await loopback.listen({ host: '127.0.0.1', port: 0 });
    const loopbackStatus = await loopback.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(loopbackStatus.statusCode).toBe(200);
    expect(loopbackStatus.json().data).toMatchObject({
      listenHost: '127.0.0.1',
      listenPort: loopbackListen.port
    });
    const loopbackEndpoints = loopback.composition.modules.federation.getSelfIdentity().endpoints;
    expect(loopbackEndpoints.length).toBeGreaterThan(0);
    expect(loopbackEndpoints.every((endpoint) => endpoint.kind === 'loopback')).toBe(true);
  });

  it('FUNC-03: returns complete offline snapshot responses for every App.refresh endpoint', async () => {
    const { server, url } = await startServer(baseOptions('func03'));
    void url;
    const summary = {
      chats: [
        {
          id: 'chat-offline-u7',
          sessionId: 'chat-offline-u7',
          title: '离线快照对话',
          pinned: false,
          archived: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          runtimeId: 'claude',
          cwd: '/repo/u7',
          workspaceCwd: '/repo/u7',
          profileId: 'coder',
          baseProfileId: 'coder',
          model: null,
          effort: null,
          turnCount: 2,
          running: false,
          status: 'idle',
          parentChatId: null,
          spaceId: null,
          demandId: null,
          subtopicId: null,
          subtopic: null,
          branch: null,
          worktreePath: null,
          repoRoot: '/repo/u7',
          isWorktree: false,
          roleKind: null,
          unbound: false
        }
      ],
      runtimes: [
        { id: 'claude', label: 'Claude Code', installed: true, version: '1.0.0' },
        { id: 'codex', label: 'Codex', installed: true, version: '2.0.0' }
      ],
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
              mcpServerNames: [],
              preferredRuntimeId: 'codex'
            }
          },
          {
            kind: 'role',
            id: 'assistant',
            hash: 'hash-assistant',
            role: {
              id: 'assistant',
              name: '日常助手',
              description: 'Default runtime role',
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
      machineId: 'mch_u7_offline',
      label: 'Offline Box',
      hostname: 'offline-box',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'u7-offline-token-1234567890abcdef',
      summary
    });

    const base = '/api/m/mch_u7_offline';
    for (const suffix of [
      '/api/chats',
      '/api/roles',
      '/api/skills',
      '/api/connections/mcps',
      '/api/runtimes',
      '/api/credentials',
      '/api/memory-connections',
      '/api/local-apps'
    ]) {
      const response = await server.app.inject({
        method: 'GET',
        url: `${base}${suffix}`,
        headers: UI
      });
      expect(response.statusCode, `${suffix}: ${response.body}`).toBe(200);
      expect(response.headers['x-sidera-offline-snapshot']).toBe('1');
      expect(response.json().ok).toBe(true);
    }

    const runtimes = await server.app.inject({
      method: 'GET',
      url: `${base}/api/runtimes`,
      headers: UI
    });
    expect(runtimes.json()).toMatchObject({
      ok: true,
      preferences: {},
      data: expect.arrayContaining([expect.objectContaining({ runtimeId: 'claude' })]),
      runtimes: expect.arrayContaining([expect.objectContaining({ runtimeId: 'codex' })])
    });

    const rolesOffline = await server.app.inject({
      method: 'GET',
      url: `${base}/api/roles`,
      headers: UI
    });
    expect(rolesOffline.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          roleId: 'coder',
          runtimeId: 'codex',
          authSource: 'native_current',
          credentialIds: [],
          model: null
        })
      ])
    );
    const skillsOffline = await server.app.inject({
      method: 'GET',
      url: `${base}/api/skills`,
      headers: UI
    });
    expect(skillsOffline.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: 'skill:offline-skill',
          kind: 'skill',
          slug: 'offline-skill',
          package: expect.objectContaining({ format: 'sidera-skill-v1' })
        })
      ])
    );
    const mcpsOffline = await server.app.inject({
      method: 'GET',
      url: `${base}/api/connections/mcps`,
      headers: UI
    });
    expect(mcpsOffline.json().data).toEqual([]);

    for (const suffix of ['/api/credentials', '/api/memory-connections']) {
      const response = await server.app.inject({
        method: 'GET',
        url: `${base}${suffix}`,
        headers: UI
      });
      expect(response.json().data).toEqual([]);
    }

    const localApps = await server.app.inject({
      method: 'GET',
      url: `${base}/api/local-apps`,
      headers: UI
    });
    expect(localApps.json().data).toEqual({
      apps: [],
      availableApps: [],
      editors: [],
      terminals: [],
      system: [],
      installedIds: [],
      platform: 'darwin'
    });
  });

  it('FUNC-05: waits up to JOIN_PROBE_TIMEOUT_MS on join/accept-code and keeps loopback endpoints after external ones in mint-code ep', async () => {
    // Slow WAN-like host that responds after 250ms (> old 80ms probe timeout).
    let consumeCalls = 0;
    const slowHost = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/peer-transfer/join/probe') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, machineId: 'mch_slow_host', label: 'Slow Host' }));
        }, 250);
        return;
      }
      if (req.method === 'POST' && req.url === '/api/peer-transfer/join/consume') {
        consumeCalls += 1;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              accepted: true,
              self: {
                machineId: 'mch_slow_host',
                label: 'Slow Host',
                hostname: 'slow-host',
                platform: 'linux',
                endpoints: []
              }
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => slowHost.listen(0, '127.0.0.1', resolve));
    const slowUrl = `http://127.0.0.1:${(slowHost.address() as net.AddressInfo).port}`;
    try {
      const { server: guest, url: guestUrl } = await startServer(baseOptions('func05-guest'));
      const joinPayload = {
        v: 1,
        u: [slowUrl],
        ep: [{ kind: 'lan', url: slowUrl }],
        l: 'Slow Host',
        exp: Date.now() + 60_000,
        t: 'u7-slow-join-token-1234567890abcdef'
      };
      const joinCode =
        'sidera-join://' + Buffer.from(JSON.stringify(joinPayload), 'utf8').toString('base64url');
      const accepted = await jsonFetch<Record<string, any>>(
        `${guestUrl}/api/peer-transfer/join/accept-code`,
        {
          method: 'POST',
          headers: UI,
          body: JSON.stringify({ joinCode, machineLabel: 'Guest Mac' })
        }
      );
      expect(accepted.status, accepted.text).toBe(200);
      expect(accepted.body.data).toMatchObject({
        connectedUrl: slowUrl,
        peerLabel: 'Slow Host',
        machine: expect.objectContaining({ machineId: 'mch_slow_host' })
      });
      expect(consumeCalls).toBe(1);
      void guest;
    } finally {
      await new Promise<void>((resolve) => slowHost.close(() => resolve()));
    }

    // mint-code keeps external URLs first for display and appends loopback endpoints in ep.
    const { server: host, url: hostUrl } = await startServer({
      ...baseOptions('func05-mint'),
      networkInterfacesProvider: () =>
        ({
          lo0: [
            {
              address: '127.0.0.1',
              netmask: '255.0.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: true,
              cidr: '127.0.0.1/8'
            }
          ],
          en0: [
            {
              address: '192.168.70.10',
              netmask: '255.255.255.0',
              family: 'IPv4',
              mac: 'aa:bb:cc:dd:ee:22',
              internal: false,
              cidr: '192.168.70.10/24'
            }
          ]
        }) as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>
    });
    const port = new URL(hostUrl).port;
    host.composition.runtimeHostEnv.SIDERA_API_URL = `http://192.168.70.10:${port}`;
    const minted = await host.app.inject({
      method: 'POST',
      url: '/api/peer-transfer/join/mint-code',
      headers: UI,
      payload: { labelHint: 'Mint Host' }
    });
    expect(minted.statusCode, minted.body).toBe(200);
    const mintData = minted.json().data as Record<string, any>;
    expect(mintData.urls).toEqual([`http://192.168.70.10:${port}`]);
    const decoded = decodeJoinCode(mintData.joinCode as string);
    const epUrls = (decoded.ep as Array<{ url: string }>).map((entry) => entry.url);
    const externalIndex = epUrls.indexOf(`http://192.168.70.10:${port}`);
    const loopbackIndex = epUrls.indexOf(`http://127.0.0.1:${port}`);
    expect(externalIndex).toBeGreaterThanOrEqual(0);
    expect(loopbackIndex).toBeGreaterThan(externalIndex);
  });

  it('FUNC-06: supports unarchive and permanent delete for roles, skills, MCPs, and memory connections with MCP host-action guards', async () => {
    const { server } = await startServer(baseOptions('func06'));
    const app = server.app;

    // Roles
    const roleCreate = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: { name: 'U7 临时角色', description: 'archive test', instructions: 'do work', resources: [] }
    });
    expect(roleCreate.statusCode, roleCreate.body).toBe(200);
    const roleId = roleCreate.json().data.roleId as string;
    expect(roleCreate.json().data.revision).toBe(1);
    const roleArchived = await app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(roleId)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(roleArchived.statusCode).toBe(200);
    expect(roleArchived.json().data).toMatchObject({ archived: true, revision: 2 });
    const roleStale = await app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(roleId)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(roleStale.statusCode).toBe(409);
    expect(roleStale.json().error).toBe('revision_conflict');
    const roleUnarchived = await app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(roleId)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(roleUnarchived.statusCode).toBe(200);
    expect(roleUnarchived.json().data).toMatchObject({ archived: false, revision: 3 });
    const roleDeleted = await app.inject({
      method: 'DELETE',
      url: `/api/roles/${encodeURIComponent(roleId)}`,
      headers: UI
    });
    expect(roleDeleted.statusCode).toBe(200);
    expect(roleDeleted.json().data).toEqual({ deleted: true, roleId });
    const rolesAfter = await app.inject({
      method: 'GET',
      url: '/api/roles?includeArchived=true',
      headers: UI
    });
    expect(rolesAfter.json().data.some((entry: any) => entry.roleId === roleId)).toBe(false);

    // Skills
    const skillCreate = await app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: UI,
      payload: { name: 'u7-skill', description: 'U7 skill' }
    });
    expect(skillCreate.statusCode, skillCreate.body).toBe(200);
    const skillId = skillCreate.json().data.resourceId as string;
    expect(skillId).toBe('skill:u7-skill');
    const skillSlug = skillCreate.json().data.slug as string;
    await app.inject({
      method: 'POST',
      url: `/api/skills/${encodeURIComponent(skillSlug)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    const skillStale = await app.inject({
      method: 'POST',
      url: `/api/skills/${encodeURIComponent(skillSlug)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(skillStale.statusCode).toBe(409);
    const skillUnarchived = await app.inject({
      method: 'POST',
      url: `/api/skills/${encodeURIComponent(skillSlug)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(skillUnarchived.statusCode, skillUnarchived.body).toBe(200);
    expect(skillUnarchived.json().data).toMatchObject({ archived: false, revision: 3 });
    const skillDeleted = await app.inject({
      method: 'DELETE',
      url: `/api/skills/${encodeURIComponent(skillSlug)}`,
      headers: UI
    });
    expect(skillDeleted.statusCode).toBe(200);
    expect(skillDeleted.json().data).toEqual({
      deleted: true,
      slug: skillSlug,
      resourceId: skillId
    });
    const skillPackageAfter = await app.inject({
      method: 'GET',
      url: `/api/skills/${encodeURIComponent(skillSlug)}/package`,
      headers: UI
    });
    expect(skillPackageAfter.statusCode).toBe(404);

    // MCP servers
    const mcpCreate = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      headers: UI,
      payload: { name: 'u7-mcp', package: { transport: 'stdio', command: 'npx' } }
    });
    expect(mcpCreate.statusCode, mcpCreate.body).toBe(200);
    const mcpId = mcpCreate.json().data.name as string;
    expect(mcpCreate.json().data.resourceId).toBe('mcp:u7-mcp');
    expect(mcpId).toBe('u7-mcp');
    await app.inject({
      method: 'POST',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    const mcpUnarchived = await app.inject({
      method: 'POST',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(mcpUnarchived.statusCode, mcpUnarchived.body).toBe(200);
    expect(mcpUnarchived.json().data).toMatchObject({ archived: false, revision: 3 });

    const peerToken = 'u7-func06-peer-token-1234567890';
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_u7_guard_peer',
      label: 'Guard Peer',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken
    });
    const peerDelete = await app.inject({
      method: 'DELETE',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}`,
      headers: { 'x-sidera-peer-token': peerToken }
    });
    expect(peerDelete.statusCode).toBe(403);
    expect(peerDelete.json().error).toBe('federation_host_action_forbidden');

    await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true, machineLabel: 'U7 Host' }
    });
    const pairing = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: UI,
      payload: { ttlSeconds: 300 }
    });
    const pairingData = pairing.json().data as Record<string, any>;
    const remoteAddress = '192.168.90.10';
    const claim = await app.inject({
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
    const pairedDelete = await app.inject({
      method: 'DELETE',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}`,
      headers: { cookie, ...UI },
      remoteAddress
    });
    expect(pairedDelete.statusCode).toBe(403);
    expect(pairedDelete.json().error).toBe('local_owner_required');

    const mcpDeleted = await app.inject({
      method: 'DELETE',
      url: `/api/connections/mcps/${encodeURIComponent(mcpId)}`,
      headers: UI
    });
    expect(mcpDeleted.statusCode).toBe(200);
    expect(mcpDeleted.json().data).toEqual({
      deleted: true,
      name: mcpId,
      resourceId: 'mcp:' + mcpId
    });
    const resourcesAfter = await app.inject({
      method: 'GET',
      url: '/api/connections/mcps?includeArchived=true',
      headers: UI
    });
    expect(
      resourcesAfter.json().data.some((entry: any) => entry.resourceId === 'mcp:' + mcpId)
    ).toBe(false);

    // Memory connections
    const memoryCreate = await app.inject({
      method: 'POST',
      url: '/api/memory-connections',
      headers: UI,
      payload: { name: 'U7 Memory', description: 'temp' }
    });
    expect(memoryCreate.statusCode).toBe(200);
    const connectionId = memoryCreate.json().data.connectionId as string;
    await app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent(connectionId)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    const memoryStale = await app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent(connectionId)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(memoryStale.statusCode).toBe(409);
    const memoryUnarchived = await app.inject({
      method: 'POST',
      url: `/api/memory-connections/${encodeURIComponent(connectionId)}/unarchive`,
      headers: UI,
      payload: { expectedRevision: 2 }
    });
    expect(memoryUnarchived.statusCode).toBe(200);
    expect(memoryUnarchived.json().data).toMatchObject({ archived: false, revision: 3 });
    const defaultDelete = await app.inject({
      method: 'DELETE',
      url: `/api/memory-connections/${encodeURIComponent('mem:default')}`,
      headers: UI
    });
    expect(defaultDelete.statusCode).toBe(400);
    expect(defaultDelete.json().error).toBe('cannot_delete_default_memory');
    const memoryDeleted = await app.inject({
      method: 'DELETE',
      url: `/api/memory-connections/${encodeURIComponent(connectionId)}`,
      headers: UI
    });
    expect(memoryDeleted.statusCode).toBe(200);
    expect(memoryDeleted.json().data).toEqual({ deleted: true, connectionId });
    const memoriesAfter = await app.inject({
      method: 'GET',
      url: '/api/memory-connections?includeArchived=true',
      headers: UI
    });
    expect(
      memoriesAfter.json().data.some((entry: any) => entry.connectionId === connectionId)
    ).toBe(false);
  });

  it('FUNC-08: persists Keep Mac Awake, reconciles caffeinate runner state, and guards unsupported hosts', async () => {
    const calls: string[] = [];
    let active = false;
    const runner: KeepAwakeRunner = {
      supported: true,
      start() {
        calls.push('start');
        active = true;
        return true;
      },
      stop() {
        calls.push('stop');
        active = false;
      },
      isActive() {
        return active;
      }
    };
    const dataDir = makeTempDir('sdr-u7-func08-data-');
    const { server, url } = await startServer({
      dataDir,
      defaultWorkspaceCwd: makeTempDir('sdr-u7-func08-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-u7-func08-home-'),
      networkInterfacesProvider: () => ({}),
      keepAwakeRunner: runner
    });
    void url;

    const initial = await server.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toMatchObject({
      keepAwakeSupported: true,
      keepAwakeEnabled: false,
      keepAwakeActive: false
    });

    const enable = await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true, keepAwakeEnabled: true }
    });
    expect(enable.statusCode, enable.body).toBe(200);
    expect(enable.json().data).toMatchObject({
      remoteEnabled: true,
      keepAwakeSupported: true,
      keepAwakeEnabled: true,
      keepAwakeActive: true
    });
    expect(calls).toEqual(['start']);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'l4', 'remote-access.json'), 'utf8')
    ) as Record<string, any>;
    expect(persisted.settings).toMatchObject({ keepAwakeEnabled: true, remoteEnabled: true });

    const disableKeepAwake = await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { keepAwakeEnabled: false }
    });
    expect(disableKeepAwake.statusCode).toBe(200);
    expect(disableKeepAwake.json().data).toMatchObject({
      keepAwakeEnabled: false,
      keepAwakeActive: false
    });
    expect(calls).toEqual(['start', 'stop']);

    const reenable = await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { keepAwakeEnabled: true }
    });
    expect(reenable.statusCode).toBe(200);
    expect(calls).toEqual(['start', 'stop', 'start']);
    const disableRemote = await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: false }
    });
    expect(disableRemote.statusCode).toBe(200);
    expect(disableRemote.json().data).toMatchObject({
      remoteEnabled: false,
      keepAwakeEnabled: true,
      keepAwakeActive: false
    });
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']);

    // Re-enabling remote resumes the persisted keep-awake preference.
    await server.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { remoteEnabled: true }
    });
    expect(calls).toEqual(['start', 'stop', 'start', 'stop', 'start']);
    await server.close();
    expect(calls).toEqual(['start', 'stop', 'start', 'stop', 'start', 'stop']);
    expect(active).toBe(false);

    // Unsupported runner rejects enabling keep-awake with 400 keep_awake_unsupported.
    const unsupportedRunner: KeepAwakeRunner = {
      supported: false,
      start: vi.fn(() => false),
      stop: vi.fn(),
      isActive: () => false
    };
    const { server: unsupported } = await startServer({
      ...baseOptions('func08-unsupported'),
      keepAwakeRunner: unsupportedRunner
    });
    const unsupportedStatus = await unsupported.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(unsupportedStatus.json().data.keepAwakeSupported).toBe(false);
    const rejected = await unsupported.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { keepAwakeEnabled: true }
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toBe('keep_awake_unsupported');
    const allowedOff = await unsupported.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: UI,
      payload: { keepAwakeEnabled: false }
    });
    expect(allowedOff.statusCode).toBe(200);

    // Default runner is automatically disabled when spawn is explicitly disabled.
    const { server: noSpawn } = await startServer({
      ...baseOptions('func08-nospawn'),
      disableKeepAwakeSpawn: true
    });
    const noSpawnStatus = await noSpawn.app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: UI
    });
    expect(noSpawnStatus.json().data.keepAwakeSupported).toBe(false);
  });

  it('U7-QA-01: propagates archived metadata, avatars, and descriptions through panorama/matrix and offline snapshots without changing spec hashes', async () => {
    const { server } = await startServer(baseOptions('qa01'));
    const app = server.app;
    const roleCreate = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: UI,
      payload: {
        name: 'U7 Archived Role',
        description: 'Archived role description',
        avatar: 'pixel:coder',
        instructions: 'archived role instructions',
        resources: []
      }
    });
    expect(roleCreate.statusCode, roleCreate.body).toBe(200);
    const roleId = roleCreate.json().data.roleId as string;
    const skillCreate = await app.inject({
      method: 'POST',
      url: '/api/skills',
      headers: UI,
      payload: {
        name: 'u7-archived-skill',
        description: 'Archived skill description',
        configuration: {}
      }
    });
    expect(skillCreate.statusCode, skillCreate.body).toBe(200);
    const skillResourceId = skillCreate.json().data.resourceId as string;
    const skillSlug = skillResourceId.slice('skill:'.length);

    const beforePanorama = await app.inject({
      method: 'GET',
      url: '/api/federation/panorama',
      headers: UI
    });
    expect(beforePanorama.statusCode).toBe(200);
    const beforeData = beforePanorama.json().data as Record<string, any>;
    const beforeRole = (beforeData.roleAssets as any[]).find(
      (asset) => asset.assetKey === `role:${roleId}`
    );
    const beforeSkill = (beforeData.skillAssets as any[]).find(
      (asset) => asset.assetKey === `skill:${skillSlug}`
    );
    expect(beforeRole).toBeDefined();
    expect(beforeSkill).toBeDefined();
    expect(beforeRole).toMatchObject({
      description: 'Archived role description',
      avatar: 'pixel:coder'
    });
    expect(beforeSkill.description).toBe('Archived skill description');
    expect(beforeRole.instances[0].archived).toBe(false);
    expect(beforeSkill.instances[0].archived).toBe(false);
    const fingerprintBefore = beforeRole.instances[0].definitionFingerprint as string;
    const packageHashBefore = beforeSkill.instances[0].packageHash as string;

    const roleArchive = await app.inject({
      method: 'POST',
      url: `/api/roles/${encodeURIComponent(roleId)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(roleArchive.statusCode).toBe(200);
    const skillArchive = await app.inject({
      method: 'POST',
      url: `/api/skills/${encodeURIComponent(skillSlug)}/archive`,
      headers: UI,
      payload: { expectedRevision: 1 }
    });
    expect(skillArchive.statusCode).toBe(200);

    const selfId = server.composition.modules.federation.getSelfMachineId();
    const afterPanorama = await app.inject({
      method: 'GET',
      url: '/api/federation/panorama',
      headers: UI
    });
    const afterData = afterPanorama.json().data as Record<string, any>;
    const afterRole = (afterData.roleAssets as any[]).find(
      (asset) => asset.assetKey === `role:${roleId}`
    );
    const afterSkill = (afterData.skillAssets as any[]).find(
      (asset) => asset.assetKey === `skill:${skillSlug}`
    );
    expect(afterRole).toMatchObject({
      description: 'Archived role description',
      avatar: 'pixel:coder'
    });
    expect(afterRole.instances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ machineId: selfId, archived: true })
      ])
    );
    expect(afterRole.instances[0].definitionFingerprint).toBe(fingerprintBefore);
    expect(afterSkill.description).toBe('Archived skill description');
    expect(afterSkill.instances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ machineId: selfId, archived: true })
      ])
    );
    expect(afterSkill.instances[0].packageHash).toBe(packageHashBefore);

    const legacyPanorama = await app.inject({
      method: 'GET',
      url: '/api/federation/panorama'
    });
    const matrix = legacyPanorama.json().catalogMatrix as Record<string, any>;
    const roleMatrix = (matrix.roles as any[]).find((entry) => entry.id === roleId);
    const skillMatrix = (matrix.skills as any[]).find((entry) => entry.id === skillSlug);
    expect(roleMatrix).toMatchObject({
      description: 'Archived role description',
      avatar: 'pixel:coder'
    });
    expect(roleMatrix.instances[selfId]).toMatchObject({ present: true, archived: true });
    expect(skillMatrix.description).toBe('Archived skill description');
    expect(skillMatrix.instances[selfId]).toMatchObject({ present: true, archived: true });

    const offlineSummary = {
      chats: [],
      runtimes: [{ id: 'claude', label: 'Claude Code', installed: true, version: '1.0.0' }],
      catalog: {
        roles: [
          {
            kind: 'role',
            id: 'off-archived-role',
            hash: 'hash-off-archived-role',
            archived: true,
            role: {
              id: 'off-archived-role',
              name: 'Offline Archived Role',
              description: 'Offline archived role',
              skillSlugs: [],
              mcpServerNames: []
            }
          },
          {
            kind: 'role',
            id: 'off-active-role',
            hash: 'hash-off-active-role',
            archived: false,
            role: {
              id: 'off-active-role',
              name: 'Offline Active Role',
              description: 'Offline active role',
              skillSlugs: [],
              mcpServerNames: []
            }
          }
        ],
        skills: [
          {
            kind: 'skill',
            id: 'off-archived-skill',
            hash: 'hash-off-archived-skill',
            archived: true,
            skill: {
              slug: 'off-archived-skill',
              name: 'Offline Archived Skill',
              description: 'Offline archived skill',
              content: '# archived'
            }
          },
          {
            kind: 'skill',
            id: 'off-active-skill',
            hash: 'hash-off-active-skill',
            archived: false,
            skill: {
              slug: 'off-active-skill',
              name: 'Offline Active Skill',
              description: 'Offline active skill',
              content: '# active'
            }
          }
        ]
      }
    };
    await server.composition.modules.federation.registerPeer({
      machineId: 'mch_qa01_offline',
      label: 'Offline QA Box',
      hostname: 'offline-qa',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'qa01-offline-token-1234567890abcdef',
      summary: offlineSummary
    });

    const offlineRolesAll = await app.inject({
      method: 'GET',
      url: '/api/m/mch_qa01_offline/api/roles?includeArchived=true',
      headers: UI
    });
    expect(offlineRolesAll.statusCode).toBe(200);
    expect(offlineRolesAll.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ roleId: 'off-archived-role', archived: true }),
        expect.objectContaining({ roleId: 'off-active-role', archived: false })
      ])
    );
    const offlineRolesActive = await app.inject({
      method: 'GET',
      url: '/api/m/mch_qa01_offline/api/roles',
      headers: UI
    });
    expect(
      (offlineRolesActive.json().data as any[]).some(
        (role) => role.roleId === 'off-archived-role'
      )
    ).toBe(false);
    expect(
      (offlineRolesActive.json().data as any[]).some(
        (role) => role.roleId === 'off-active-role'
      )
    ).toBe(true);

    const offlineResourcesAll = await app.inject({
      method: 'GET',
      url: '/api/m/mch_qa01_offline/api/skills?includeArchived=true',
      headers: UI
    });
    expect(offlineResourcesAll.statusCode).toBe(200);
    expect(offlineResourcesAll.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: 'skill:off-archived-skill',
          archived: true,
          description: 'Offline archived skill'
        }),
        expect.objectContaining({
          resourceId: 'skill:off-active-skill',
          archived: false,
          description: 'Offline active skill'
        })
      ])
    );
    const offlineResourcesActive = await app.inject({
      method: 'GET',
      url: '/api/m/mch_qa01_offline/api/skills',
      headers: UI
    });
    expect(
      (offlineResourcesActive.json().data as any[]).some(
        (resource) => resource.resourceId === 'skill:off-archived-skill'
      )
    ).toBe(false);
    expect(
      (offlineResourcesActive.json().data as any[]).some(
        (resource) => resource.resourceId === 'skill:off-active-skill'
      )
    ).toBe(true);
  });

  it('FUNC-09: includes source_title, turns, and searchable attributes in conversation share envelopes', async () => {
    const dataDir = makeTempDir('sdr-u7-func09-shares-');
    const transcript = {
      chatId: 'chat-u7-share',
      sessionId: 'chat-u7-share',
      title: 'A & B 对话',
      cwd: null,
      unbound: true,
      metadata: null,
      turns: [
        {
          turnNumber: 1,
          userText: 'hello',
          assistantText: 'world'
        }
      ]
    };
    const metadataStore = {
      appendShareDelivery: () => undefined
    } as unknown as ChatMetadataStore;
    const chatPort = {
      metadataStore,
      publishEvent: () => undefined,
      ensureAttached: async () => undefined,
      readTranscript: async () => transcript,
      sendMessage: async () => ({ mode: 'started' as const }),
      getSummary: async () => null
    } as unknown as ChatCoordinationPort;
    const shares = createSharesModule({ dataDir, chatMetadataStore: metadataStore, chatPort });
    const searchableShare = await shares.createShare({
      chatId: 'chat-u7-share',
      targetKind: 'chat',
      targetChatId: 'target-chat',
      deliveryMode: 'stage_draft',
      mode: 'selected_turns',
      turnNumbers: [1],
      searchable: true
    });
    expect(searchableShare.envelope).toContain('source_title="A &amp; B 对话"');
    expect(searchableShare.envelope).toContain('turns="1"');
    expect(searchableShare.envelope).toContain('searchable="true"');

    const unsearchableShare = await shares.createShare({
      chatId: 'chat-u7-share',
      targetKind: 'chat',
      targetChatId: 'target-chat',
      deliveryMode: 'stage_draft',
      mode: 'summary_and_index',
      searchable: false
    });
    expect(unsearchableShare.envelope).toContain('source_title="A &amp; B 对话"');
    expect(unsearchableShare.envelope).toContain('turns="1"');
    expect(unsearchableShare.envelope).toContain('searchable="false"');
    shares.dispose();
  });
});
