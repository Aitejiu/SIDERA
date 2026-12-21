import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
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

async function makeServer(options: { readonly webDistDir?: string } = {}) {
  const dataDir = makeTempDir('sdr-l4-remote-data-');
  const cwd = makeTempDir('sdr-l4-remote-cwd-');
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    runtimeEngine: createStubRuntimeEngine(),
    networkInterfacesProvider: () => ({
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
          address: '192.168.1.25',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:ff',
          internal: false,
          cidr: '192.168.1.25/24'
        }
      ],
      utun3: [
        {
          address: '100.101.102.103',
          netmask: '255.255.255.255',
          family: 'IPv4',
          mac: '',
          internal: false,
          cidr: '100.101.102.103/32'
        }
      ]
    })
  });
  servers.push(server);
  return { server, dataDir, cwd, app: server.app };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function extractSessionCookie(setCookie: string | string[] | undefined): string {
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = values.find((value) => value.startsWith('sidera_remote_session='));
  if (!found) throw new Error(`Missing session cookie in ${String(setCookie)}`);
  return found;
}

describe('L4-A remote-access module', () => {
  it('grants loopback owner access and downgrades loopback requests carrying spoofed proxy headers', async () => {
    const { app } = await makeServer();

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.json()).toMatchObject({ ok: true, version: '0.2.0' });
    expect(typeof health.json().defaultWorkspaceCwd).toBe('string');

    const status = await app.inject({ method: 'GET', url: '/api/remote/status' });
    expect(status.statusCode).toBe(200);
    const statusBody = status.json();
    expect(statusBody).toMatchObject({
      authMode: 'local_loopback',
      remoteEnabled: false,
      machineLabel: expect.any(String),
      devices: []
    });
    expect(statusBody.addresses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: '192.168.1.25', kind: 'lan' }),
        expect.objectContaining({ host: '100.101.102.103', kind: 'tailscale' })
      ])
    );

    const loopbackChats = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(loopbackChats.statusCode).toBe(200);
    expect(loopbackChats.json()).toEqual({ chats: [] });

    const spoofedStatus = await app.inject({
      method: 'GET',
      url: '/api/remote/status',
      headers: { 'x-forwarded-for': '203.0.113.9' }
    });
    expect(spoofedStatus.statusCode).toBe(200);
    expect(spoofedStatus.json().authMode).toBe('unauthenticated');
    expect(spoofedStatus.json().devices).toEqual([]);

    const spoofedChats = await app.inject({
      method: 'GET',
      url: '/api/chats',
      headers: { forwarded: 'for=203.0.113.9' }
    });
    expect(spoofedChats.statusCode).toBe(403);
    expect(spoofedChats.json().error).toBe('remote_access_disabled');

    const enable = await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      payload: { remoteEnabled: true, machineLabel: 'Studio Main' }
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json()).toMatchObject({
      remoteEnabled: true,
      machineLabel: 'Studio Main'
    });

    const spoofedChatsAfterEnable = await app.inject({
      method: 'GET',
      url: '/api/chats',
      headers: { 'x-real-ip': '203.0.113.9' }
    });
    expect(spoofedChatsAfterEnable.statusCode).toBe(401);
    expect(spoofedChatsAfterEnable.json().error).toBe('remote_auth_required');

    const spoofedAdmin = await app.inject({
      method: 'PUT',
      url: '/api/runtimes/codex/binary-path',
      headers: { 'x-forwarded-host': 'evil.example' },
      payload: { binaryPath: null }
    });
    expect(spoofedAdmin.statusCode).toBe(401);
    expect(spoofedAdmin.json().error).toBe('remote_auth_required');
  });

  it('serves static assets and SPA shell to unauthenticated remote clients while blocking API', async () => {
    const webDist = makeTempDir('sdr-l4-webdist-');
    writeFile(path.join(webDist, 'index.html'), '<!doctype html><div>SIDERA_UI_SHELL</div>');
    writeFile(path.join(webDist, 'manifest.webmanifest'), '{"name":"Sidera"}');
    writeFile(path.join(webDist, 'avatars', 'coder.png'), 'PNG');

    const { app } = await makeServer({ webDistDir: webDist });
    const remote = { remoteAddress: '192.168.1.50' };

    const root = await app.inject({ method: 'GET', url: '/', ...remote });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain('SIDERA_UI_SHELL');

    const asset = await app.inject({
      method: 'GET',
      url: '/avatars/coder.png',
      ...remote
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('PNG');

    const manifest = await app.inject({
      method: 'GET',
      url: '/manifest.webmanifest',
      ...remote
    });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.body).toContain('Sidera');

    const spaFallback = await app.inject({
      method: 'GET',
      url: '/pair/some-deep-link',
      ...remote
    });
    expect(spaFallback.statusCode).toBe(200);
    expect(spaFallback.body).toContain('SIDERA_UI_SHELL');

    const status = await app.inject({ method: 'GET', url: '/api/remote/status', ...remote });
    expect(status.statusCode).toBe(200);
    expect(status.json().authMode).toBe('unauthenticated');

    const chats = await app.inject({ method: 'GET', url: '/api/chats', ...remote });
    expect(chats.statusCode).toBe(403);
    expect(chats.json().error).toBe('remote_access_disabled');

    const claimWhileDisabled = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      ...remote,
      payload: { code: 'ABCDEF' }
    });
    expect(claimWhileDisabled.statusCode).toBe(403);
    expect(claimWhileDisabled.json().error).toBe('remote_access_disabled');
  });

  it('pairs via one-time code and QR token, sets HttpOnly cookie, blocks admin, and revokes devices', async () => {
    const { app, dataDir } = await makeServer();
    const remote = { remoteAddress: '192.168.1.50' };

    const invalidTtl = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { ttlSeconds: 30 }
    });
    expect(invalidTtl.statusCode).toBe(400);

    const enable = await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      payload: { remoteEnabled: true, machineLabel: 'Studio Mac' }
    });
    expect(enable.statusCode).toBe(200);

    const pairingRes = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'Alice iPhone', ttlSeconds: 120 }
    });
    expect(pairingRes.statusCode).toBe(201);
    const pairing = pairingRes.json() as {
      pairingId: string;
      token: string;
      code: string;
      expiresAt: string;
    };
    expect(pairing.pairingId).toMatch(/^pairing-/);
    expect(pairing.token.length).toBeGreaterThan(20);
    expect(pairing.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(Date.parse(pairing.expiresAt)).toBeGreaterThan(Date.now());

    const persistedPath = path.join(dataDir, 'l4', 'remote-access.json');
    const persistedStat = fs.statSync(persistedPath);
    expect(persistedStat.mode & 0o777).toBe(0o600);
    const persistedRaw = fs.readFileSync(persistedPath, 'utf8');
    expect(persistedRaw).not.toContain(pairing.token);
    expect(persistedRaw).not.toContain(pairing.code);
    expect(persistedRaw).toContain(sha256Hex(pairing.token));
    expect(persistedRaw).toContain(sha256Hex(pairing.code));

    const claimRes = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      ...remote,
      headers: { 'user-agent': 'SideraMobile/1.0' },
      payload: { code: pairing.code, deviceLabel: 'Alice iPhone' }
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json() as {
      deviceId: string;
      label: string;
      expiresAt: string;
    };
    expect(claimed.deviceId).toMatch(/^device-/);
    expect(claimed.label).toBe('Alice iPhone');
    const rawSetCookie = claimRes.headers['set-cookie'];
    const setCookie = extractSessionCookie(rawSetCookie);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=2592000');
    const cookiePair = setCookie.split(';')[0]!;

    const pairedChats = await app.inject({
      method: 'GET',
      url: '/api/chats',
      ...remote,
      headers: { cookie: cookiePair }
    });
    expect(pairedChats.statusCode).toBe(200);
    expect(pairedChats.json()).toEqual({ chats: [] });

    const pairedSpaces = await app.inject({
      method: 'GET',
      url: '/api/task-spaces',
      ...remote,
      headers: { cookie: cookiePair }
    });
    expect(pairedSpaces.statusCode).toBe(200);
    expect(pairedSpaces.json()).toEqual({ spaces: [] });

    const pairedStatus = await app.inject({
      method: 'GET',
      url: '/api/remote/status',
      ...remote,
      headers: { cookie: cookiePair }
    });
    expect(pairedStatus.statusCode).toBe(200);
    expect(pairedStatus.json()).toMatchObject({
      authMode: 'remote_device',
      remoteEnabled: true,
      currentDevice: {
        deviceId: claimed.deviceId,
        label: 'Alice iPhone',
        userAgentSummary: 'SideraMobile/1.0'
      },
      devices: []
    });
    expect(JSON.stringify(pairedStatus.json())).not.toContain('sessionTokenHash');
    expect(JSON.stringify(pairedStatus.json())).not.toContain(cookiePair.split('=')[1]);

    const adminRequests = [
      { method: 'PUT' as const, url: '/api/runtimes/codex/binary-path', payload: { binaryPath: null } },
      { method: 'PUT' as const, url: '/api/connections/secrets/OPENAI_API_KEY', payload: { value: 'x' } },
      { method: 'DELETE' as const, url: '/api/connections/secrets/OPENAI_API_KEY' },
      { method: 'POST' as const, url: '/api/remote/pairings', payload: {} },
      { method: 'PATCH' as const, url: '/api/remote/settings', payload: { remoteEnabled: false } },
      { method: 'DELETE' as const, url: `/api/remote/devices/${claimed.deviceId}` },
      { method: 'POST' as const, url: '/api/skills-host/import', payload: { sourceDirs: ['/tmp/nope'] } }
    ];
    for (const admin of adminRequests) {
      const response = await app.inject({
        ...admin,
        ...remote,
        headers: { cookie: cookiePair }
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe('local_owner_required');
    }

    const loopbackStatus = await app.inject({ method: 'GET', url: '/api/remote/status' });
    expect(loopbackStatus.statusCode).toBe(200);
    expect(loopbackStatus.json().devices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deviceId: claimed.deviceId, label: 'Alice iPhone' })
      ])
    );
    expect(JSON.stringify(loopbackStatus.json())).not.toContain('sessionTokenHash');

    const pairing2Res = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'QR Phone' }
    });
    expect(pairing2Res.statusCode).toBe(201);
    const pairing2 = pairing2Res.json() as { token: string; code: string };
    const claimTokenRes = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '192.168.1.51',
      payload: { token: pairing2.token, deviceLabel: 'QR Phone' }
    });
    expect(claimTokenRes.statusCode).toBe(200);
    const cookie2Pair = extractSessionCookie(claimTokenRes.headers['set-cookie']).split(';')[0]!;

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/remote/logout',
      remoteAddress: '192.168.1.51',
      headers: { cookie: cookie2Pair }
    });
    expect(logoutRes.statusCode).toBe(200);
    const logoutCookie = extractSessionCookie(logoutRes.headers['set-cookie']);
    expect(logoutCookie).toContain('Max-Age=0');
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/chats',
      remoteAddress: '192.168.1.51',
      headers: { cookie: cookie2Pair }
    });
    expect(afterLogout.statusCode).toBe(401);
    expect(afterLogout.json().error).toBe('remote_auth_required');

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/remote/devices/${claimed.deviceId}`
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json()).toEqual({ revoked: true, deviceId: claimed.deviceId });

    const afterRevoke = await app.inject({
      method: 'GET',
      url: '/api/chats',
      ...remote,
      headers: { cookie: cookiePair }
    });
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json().error).toBe('remote_auth_required');
  });

  it('enforces per-IP rate limits and invalidates a pairing after five wrong code attempts', async () => {
    const { app } = await makeServer();
    await app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      payload: { remoteEnabled: true }
    });

    const pairingRes = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'Review Phone' }
    });
    const pairing = pairingRes.json() as { token: string; code: string };

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: `10.1.0.${attempt}`,
        payload: { token: pairing.token, code: 'ZZZZZZ' }
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toBe('invalid_pairing_code');
    }
    const fifth = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '10.1.0.5',
      payload: { token: pairing.token, code: 'ZZZZZZ' }
    });
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error).toBe('pairing_invalidated');

    const afterInvalidation = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '10.1.0.99',
      payload: { token: pairing.token }
    });
    expect(afterInvalidation.statusCode).toBe(401);
    expect(afterInvalidation.json().error).toBe('invalid_pairing');

    const pairingCodeOnlyRes = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'Code Only Phone' }
    });
    const pairingCodeOnly = pairingCodeOnlyRes.json() as { code: string };
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: `10.2.0.${attempt}`,
        payload: { code: 'YYYYYY' }
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toBe('invalid_pairing');
    }
    const fifthCodeOnly = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '10.2.0.5',
      payload: { code: 'YYYYYY' }
    });
    expect(fifthCodeOnly.statusCode).toBe(429);
    expect(fifthCodeOnly.json().error).toBe('pairing_invalidated');
    const afterCodeOnlyInvalidation = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '10.2.0.6',
      payload: { code: pairingCodeOnly.code }
    });
    expect(afterCodeOnlyInvalidation.statusCode).toBe(401);
    expect(afterCodeOnlyInvalidation.json().error).toBe('invalid_pairing');

    const rateLimitedIp = '192.168.1.99';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: rateLimitedIp,
        payload: { code: 'ABCDEF' }
      });
      expect(response.statusCode).toBe(401);
    }
    const ninth = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: rateLimitedIp,
      payload: { code: 'ABCDEF' }
    });
    expect(ninth.statusCode).toBe(429);
    expect(ninth.json().error).toBe('rate_limited');

    const otherIp = await app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '192.168.1.100',
      payload: { code: 'ABCDEF' }
    });
    expect(otherIp.statusCode).toBe(401);
  });
});
