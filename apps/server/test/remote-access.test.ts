import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { readRuntimeEndpoint } from '../src/cli/endpoint.js';
import { parseCliArgs } from '../src/cli/parser.js';
import { CLI_COMMAND_SPECS } from '../src/cli/specs.js';
import { SideraConfigError, resolveServerConfig } from '../src/config.js';
import {
  DEVICE_SESSION_COOKIE_NAME,
  FORWARDED_PROXY_HEADERS,
  KeepAwakeController,
  RemoteAccessManager,
  SERVER_REMOTE_ACCESS_MIGRATIONS,
  detectAccessAddresses,
  normalizeWildcardToLoopback,
  sha256Hex,
  type KeepAwakeChildProcess,
  type KeepAwakeSpawner
} from '../src/remote-access/index.js';
import { DATABASE_FILE_NAME, openDatabase } from '../src/storage/database.js';

const serverDistMain = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const temporaryDirectories: string[] = [];
const openApps: SideraApp[] = [];
const openDatabases: Database.Database[] = [];

function temporaryDirectory(prefix = 'sidera-remote-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

function extractSetCookie(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  expect(typeof raw).toBe('string');
  return raw!;
}

function cookiePairFromSetCookie(setCookie: string): string {
  return setCookie.split(';', 1)[0]!;
}

function cookieValueFromPair(pair: string): string {
  const eq = pair.indexOf('=');
  return pair.slice(eq + 1);
}

interface FakeSpawnedChild {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: { readonly stdio: 'ignore'; readonly shell: false };
  readonly killCalls: Array<NodeJS.Signals | number | undefined>;
  readonly unrefCalled: () => boolean;
  readonly process: KeepAwakeChildProcess;
  emitExit(code?: number | null, signal?: NodeJS.Signals | null): void;
}

function createFakeKeepAwakeSpawner(): {
  readonly spawned: FakeSpawnedChild[];
  readonly spawner: KeepAwakeSpawner;
} {
  const spawned: FakeSpawnedChild[] = [];
  const spawner: KeepAwakeSpawner = (command, args, options) => {
    const emitter = new EventEmitter();
    const killCalls: Array<NodeJS.Signals | number | undefined> = [];
    let unrefed = false;
    let killed = false;
    const child: KeepAwakeChildProcess = {
      pid: 40_000 + spawned.length,
      get killed() {
        return killed;
      },
      exitCode: null,
      kill(signal?: NodeJS.Signals | number): boolean {
        killed = true;
        killCalls.push(signal);
        emitter.emit('exit', null, typeof signal === 'string' ? signal : null);
        return true;
      },
      unref() {
        unrefed = true;
      },
      once(event: string, listener: (...listenerArgs: any[]) => void) {
        emitter.once(event, listener);
        return child;
      }
    };
    spawned.push({
      command,
      args: [...args],
      options,
      killCalls,
      unrefCalled: () => unrefed,
      process: child,
      emitExit: (code = 0, signal = null) => {
        emitter.emit('exit', code, signal);
      }
    });
    return child;
  };
  return { spawned, spawner };
}

function runChild(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (status) => resolve({ status, stdout, stderr }));
  });
}

async function openSseStream(options: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly waitForChunk?: string;
}): Promise<{
  readonly statusCode: number;
  readonly closed: Promise<void>;
  readonly isClosed: () => boolean;
  readonly destroy: () => void;
}> {
  return new Promise((resolve, reject) => {
    let closedFlag = false;
    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((res) => {
      resolveClosed = res;
    });
    const markClosed = (): void => {
      if (closedFlag) return;
      closedFlag = true;
      resolveClosed();
    };

    const req = http.get(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        headers: options.headers ?? {}
      },
      (res) => {
        res.setEncoding('utf8');
        res.once('end', markClosed);
        res.once('close', markClosed);
        const statusCode = res.statusCode ?? 0;
        if (options.waitForChunk === undefined || statusCode !== 200) {
          res.resume();
          resolve({
            statusCode,
            closed,
            isClosed: () => closedFlag,
            destroy: () => req.destroy()
          });
          return;
        }
        let buffer = '';
        let settled = false;
        const onData = (chunk: string): void => {
          buffer += chunk;
          if (!settled && buffer.includes(options.waitForChunk!)) {
            settled = true;
            res.off('data', onData);
            resolve({
              statusCode,
              closed,
              isClosed: () => closedFlag,
              destroy: () => req.destroy()
            });
          }
        };
        res.on('data', onData);
        res.once('end', () => {
          if (!settled) {
            settled = true;
            resolve({
              statusCode,
              closed,
              isClosed: () => closedFlag,
              destroy: () => req.destroy()
            });
          }
        });
      }
    );
    req.once('error', (err) => {
      markClosed();
      reject(err);
    });
  });
}

async function waitWithin<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

afterEach(async () => {
  for (const app of openApps.splice(0)) {
    await app.close();
  }
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('remote access configuration and CLI surface', () => {
  it('keeps CLI_COMMAND_SPECS at 99 commands and adds optional serve flags', () => {
    expect(CLI_COMMAND_SPECS).toHaveLength(99);
    const serveSpec = CLI_COMMAND_SPECS.find((spec) => spec.command === 'serve');
    expect(serveSpec).toBeDefined();
    expect(serveSpec!.flags.map((flag) => flag.name)).toEqual([
      '--port',
      '--host',
      '--remote',
      '--hub-url',
      '--enroll-token'
    ]);
    const remoteFlag = serveSpec!.flags.find((flag) => flag.name === '--remote');
    expect(remoteFlag?.type).toBe('boolean');

    const parsed = parseCliArgs(['serve', '--host', '0.0.0.0', '--remote', '--port', '4519']);
    expect(parsed.kind).toBe('command');
    if (parsed.kind === 'command') {
      expect(parsed.command).toBe('serve');
      expect(parsed.flags['--remote']).toBe(true);
      expect(parsed.flags['--host']).toBe('0.0.0.0');
    }
  });

  it('rejects non-loopback hosts by default and permits wildcard/IP literals only when remote access is enabled', () => {
    expect(resolveServerConfig({}).remoteAccessEnabled).toBe(false);
    expect(() => resolveServerConfig({ SIDERA_HOST: '0.0.0.0' })).toThrow(SideraConfigError);
    expect(() => resolveServerConfig({ SIDERA_HOST: '::' })).toThrow(SideraConfigError);

    expect(
      resolveServerConfig({ SIDERA_HOST: '0.0.0.0', SIDERA_REMOTE_ACCESS: '1' })
    ).toMatchObject({ host: '0.0.0.0', remoteAccessEnabled: true });
    expect(resolveServerConfig({ SIDERA_HOST: '[::]' }, {}, { allowRemoteHost: true })).toMatchObject(
      { host: '::', remoteAccessEnabled: true }
    );
    expect(
      resolveServerConfig({ SIDERA_HOST: '100.88.1.2' }, {}, { allowRemoteHost: true })
    ).toMatchObject({ host: '100.88.1.2', remoteAccessEnabled: true });
    expect(
      resolveServerConfig({ SIDERA_HOST: '192.168.1.20', SIDERA_REMOTE_ACCESS: '1' })
    ).toMatchObject({ host: '192.168.1.20', remoteAccessEnabled: true });

    for (const dnsHost of ['example.com', '127.attacker.example', 'not-an-ip']) {
      expect(
        () => resolveServerConfig({ SIDERA_HOST: dnsHost, SIDERA_REMOTE_ACCESS: '1' }),
        dnsHost
      ).toThrow(SideraConfigError);
    }
  });

  it('exits with code 2 when `sidera serve --host 0.0.0.0` is run without `--remote`', async () => {
    if (!existsSync(serverDistMain)) return;
    const cleanEnv = { ...process.env };
    delete cleanEnv.SIDERA_REMOTE_ACCESS;
    const result = await runChild([serverDistMain, 'serve', '--host', '0.0.0.0'], cleanEnv);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('loopback');

    const badDns = await runChild(
      [serverDistMain, 'serve', '--host', 'evil.example', '--remote'],
      cleanEnv
    );
    expect(badDns.status).toBe(2);

    const serveDataDir = temporaryDirectory('sidera-serve-remote-');
    const serveProc = spawn(
      process.execPath,
      [serverDistMain, 'serve', '--host', '0.0.0.0', '--remote', '--port', '0', '--data-dir', serveDataDir],
      { env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    try {
      let ep = readRuntimeEndpoint(serveDataDir);
      const deadline = Date.now() + 8_000;
      while (ep === undefined && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
        ep = readRuntimeEndpoint(serveDataDir);
      }
      expect(ep).toBeDefined();
      expect(ep!.baseUrl).toBe(`http://127.0.0.1:${ep!.port}`);
    } finally {
      serveProc.kill('SIGTERM');
      await new Promise((r) => serveProc.once('exit', r));
    }
  });
});

describe('remote access default boundary and proxy-header anti-bypass', () => {
  it('persists stable machineId across restarts and blocks all forwarded proxy headers when disabled', async () => {
    const dataDir = temporaryDirectory();
    const first = await createSideraApp({ dataDir });
    openApps.push(first);

    const localStatus = await first.app.inject({ method: 'GET', url: '/api/remote/status' });
    expect(localStatus.statusCode).toBe(200);
    expect(localStatus.headers['cache-control']).toBe('no-store');
    const localData = localStatus.json().data;
    expect(localData.authenticated).toBe(true);
    expect(localData.authMode).toBe('local_loopback');
    expect(localData.remoteEnabled).toBe(false);
    expect(localData.machineId).toMatch(/^mch_[0-9a-f]{16}$/);
    expect(localData.currentDeviceId).toBeNull();
    expect(localData.pairedDevicesCount).toBe(0);
    expect(Array.isArray(localData.addresses)).toBe(true);

    const sampleHeaderValues: Readonly<Record<string, string>> = {
      'x-forwarded-for': '203.0.113.42',
      'x-real-ip': '203.0.113.42',
      forwarded: 'for=203.0.113.42;proto=https',
      'x-forwarded-host': 'sidera.example.com',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': '203.0.113.42'
    };

    for (const headerName of FORWARDED_PROXY_HEADERS) {
      const headers = { host: '127.0.0.1', [headerName]: sampleHeaderValues[headerName]! };

      const chatsRes = await first.app.inject({
        method: 'GET',
        url: '/api/chats',
        remoteAddress: '127.0.0.1',
        headers
      });
      expect(chatsRes.statusCode, headerName).toBe(403);
      expect(chatsRes.json().error, headerName).toBe('remote_access_disabled');

      const writeRes = await first.app.inject({
        method: 'POST',
        url: '/api/roles',
        remoteAddress: '127.0.0.1',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'spoofed' })
      });
      expect(writeRes.statusCode, headerName).toBe(403);
      expect(writeRes.json().error, headerName).toBe('remote_access_disabled');

      const cliRes = await first.app.inject({
        method: 'GET',
        url: '/api/cli/status',
        remoteAddress: '127.0.0.1',
        headers: { ...headers, 'x-sidera-cli-token': first.cliAuth.localCliToken }
      });
      expect(cliRes.statusCode, headerName).toBe(403);
      expect(cliRes.json(), headerName).toEqual({
        ok: false,
        error: {
          code: 'cli_endpoint_local_only',
          message: 'Internal CLI endpoints are restricted to local loopback.'
        }
      });

      const statusRes = await first.app.inject({
        method: 'GET',
        url: '/api/remote/status',
        remoteAddress: '127.0.0.1',
        headers
      });
      expect(statusRes.statusCode, headerName).toBe(200);
      expect(statusRes.json()).toEqual({
        ok: true,
        data: {
          authenticated: false,
          authMode: 'unauthenticated',
          remoteEnabled: false,
          machineId: localData.machineId,
          machineLabel: localData.machineLabel
        }
      });

      const claimRes = await first.app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: '127.0.0.1',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: JSON.stringify({ code: '123456' })
      });
      expect(claimRes.statusCode, headerName).toBe(403);
      expect(claimRes.json().error, headerName).toBe('remote_access_disabled');
    }

    const healthRes = await first.app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', 'x-forwarded-for': '203.0.113.42' }
    });
    expect(healthRes.statusCode).toBe(200);

    await first.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ machineLabel: 'Studio Mac' })
    });
    const badPatch = await first.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ unknownFlag: true })
    });
    expect(badPatch.statusCode).toBe(400);
    expect(badPatch.json().error).toBe('invalid_request');

    await first.close();
    openApps.pop();

    const reopened = await createSideraApp({ dataDir });
    openApps.push(reopened);
    const reopenedStatus = (
      await reopened.app.inject({ method: 'GET', url: '/api/remote/status' })
    ).json().data;
    expect(reopenedStatus.machineId).toBe(localData.machineId);
    expect(reopenedStatus.machineLabel).toBe('Studio Mac');
  });

  it('auto-enables remoteEnabled when remoteAccessEnabled option or SIDERA_REMOTE_ACCESS=1 is set', async () => {
    const dirA = temporaryDirectory();
    const appA = await createSideraApp({ dataDir: dirA, remoteAccessEnabled: true });
    openApps.push(appA);
    expect(
      (await appA.app.inject({ method: 'GET', url: '/api/remote/status' })).json().data
        .remoteEnabled
    ).toBe(true);

    const prevEnv = process.env.SIDERA_REMOTE_ACCESS;
    process.env.SIDERA_REMOTE_ACCESS = '1';
    try {
      const dirB = temporaryDirectory();
      const appB = await createSideraApp({ dataDir: dirB });
      openApps.push(appB);
      expect(
        (await appB.app.inject({ method: 'GET', url: '/api/remote/status' })).json().data
          .remoteEnabled
      ).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.SIDERA_REMOTE_ACCESS;
      else process.env.SIDERA_REMOTE_ACCESS = prevEnv;
    }
  });
});

describe('remote pairing lifecycle, zero-plaintext persistence, and rate limiting', () => {
  it('supports token and 6-digit code claims, single-use replay rejection, Secure cookie over HTTPS, and zero plaintext in SQLite/WAL', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createSideraApp({ dataDir });
    openApps.push(workbench);

    // Creating a pairing auto-enables remote access.
    const createRes1 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ label: 'Pixel 9' })
    });
    expect(createRes1.statusCode).toBe(201);
    expect(createRes1.headers['cache-control']).toBe('no-store');
    const p1 = createRes1.json().data;
    expect(p1.pairingId).toMatch(/^pair_/);
    expect(p1.pairingToken.length).toBeGreaterThanOrEqual(43);
    expect(p1.pairingCode).toMatch(/^\d{6}$/);
    expect(p1.ttlSeconds).toBe(300);
    expect(p1.remoteEnabled).toBe(true);

    // Invalid TTL rejected.
    const badTtl = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ ttlSeconds: 30 })
    });
    expect(badTtl.statusCode).toBe(400);

    // Token claim over plain HTTP -> no Secure flag.
    const claim1 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '100.88.1.9',
      headers: {
        host: '100.88.1.2:4519',
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/131.0.0.0 Mobile'
      },
      payload: JSON.stringify({ token: p1.pairingToken })
    });
    expect(claim1.statusCode).toBe(200);
    expect(claim1.json().ok).toBe(true);
    expect(claim1.json().data.label).toBe('Pixel 9');
    const setCookie1 = extractSetCookie(claim1.headers['set-cookie']);
    expect(setCookie1).toContain(`${DEVICE_SESSION_COOKIE_NAME}=`);
    expect(setCookie1).toContain('HttpOnly');
    expect(setCookie1).toContain('Path=/');
    expect(setCookie1).toContain('SameSite=Lax');
    expect(setCookie1).toContain('Max-Age=2592000');
    expect(setCookie1).not.toContain('Secure');
    const sessionToken1 = cookieValueFromPair(cookiePairFromSetCookie(setCookie1));

    // Replay rejected (single-use).
    const replay1 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '100.88.1.9',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({ token: p1.pairingToken })
    });
    expect(replay1.statusCode).toBe(401);

    // 6-digit code claim with hyphen/space + x-forwarded-proto: https -> Secure cookie + sanitized UA.
    const createRes2 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    expect(createRes2.statusCode).toBe(201);
    const p2 = createRes2.json().data;
    const formattedCode = `${p2.pairingCode.slice(0, 3)}-${p2.pairingCode.slice(3)} `;
    const evilUa = `Mozilla/5.0 (Linux; Android 15) Chrome/131.0 <script>alert(1)</script> ${'X'.repeat(1500)}`;

    const claim2 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:4519',
        'x-forwarded-for': '198.51.100.5',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'sidera.example.com',
        origin: 'https://sidera.example.com',
        'content-type': 'application/json',
        'user-agent': evilUa
      },
      payload: JSON.stringify({ code: formattedCode })
    });
    expect(claim2.statusCode).toBe(200);
    expect(claim2.json().data.label).toBe('Android Chrome');
    const setCookie2 = extractSetCookie(claim2.headers['set-cookie']);
    expect(setCookie2).toContain('; Secure');
    const sessionToken2 = cookieValueFromPair(cookiePairFromSetCookie(setCookie2));

    // Verify stored SHA-256 digests and zero plaintext secrets across SQLite main DB & WAL bytes.
    const row1 = workbench.database.db
      .prepare('SELECT token_hash, code_hash, consumed_at FROM server_remote_pairings WHERE pairing_id = ?')
      .get(p1.pairingId) as { token_hash: string; code_hash: string; consumed_at: string | null };
    expect(row1.token_hash).toBe(sha256Hex(p1.pairingToken));
    expect(row1.code_hash).toBe(sha256Hex(p1.pairingCode));
    expect(row1.consumed_at).not.toBeNull();

    const devRow1 = workbench.database.db
      .prepare('SELECT session_token_hash FROM server_remote_devices WHERE device_id = ?')
      .get(claim1.json().data.deviceId) as { session_token_hash: string };
    expect(devRow1.session_token_hash).toBe(sha256Hex(sessionToken1));

    const dbPath = path.join(dataDir, DATABASE_FILE_NAME);
    const walPath = `${dbPath}-wal`;
    const mainBytes = readFileSync(dbPath);
    const walBytes = existsSync(walPath) ? readFileSync(walPath) : Buffer.alloc(0);

    for (const secret of [
      p1.pairingToken,
      p1.pairingCode,
      p2.pairingToken,
      p2.pairingCode,
      sessionToken1,
      sessionToken2
    ]) {
      expect(mainBytes.includes(Buffer.from(secret, 'utf8')), `main db leaked ${secret}`).toBe(false);
      expect(walBytes.includes(Buffer.from(secret, 'utf8')), `wal leaked ${secret}`).toBe(false);
    }

    // Expired pairing rejected.
    const createRes3 = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    const p3 = createRes3.json().data;
    workbench.database.db
      .prepare('UPDATE server_remote_pairings SET expires_at = ? WHERE pairing_id = ?')
      .run('2020-01-01T00:00:00.000Z', p3.pairingId);
    const expiredClaim = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '100.88.1.99',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({ token: p3.pairingToken })
    });
    expect(expiredClaim.statusCode).toBe(401);

    // Neither/both token and code -> 400.
    const neither = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '100.88.1.98',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    expect(neither.statusCode).toBe(400);
    const both = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '100.88.1.98',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({ token: 'abc', code: '123456' })
    });
    expect(both.statusCode).toBe(400);
  });

  it('enforces 5/60s per-client rate limit, invalidates active pairing after 5 wrong codes, and enforces 20/60s global limit', async () => {
    const workbench = await createSideraApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);

    const p1 = (
      await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({})
      })
    ).json().data;
    const wrongCode = p1.pairingCode === '000000' ? '999999' : '000000';

    for (let i = 0; i < 5; i += 1) {
      const res = await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: '198.51.100.10',
        headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ code: wrongCode })
      });
      expect(res.statusCode, `attempt ${i + 1}`).toBe(401);
    }

    // 6th attempt from same IP -> 429 even with valid token of a fresh pairing.
    const p2 = (
      await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({})
      })
    ).json().data;
    const rateLimited = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '198.51.100.10',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({ token: p2.pairingToken })
    });
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.json().error).toBe('pairing_rate_limited');

    // Different IP attempting p1's REAL code -> rejected because p1 was invalidated after 5 failed codes.
    const invalidated = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '198.51.100.11',
      headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
      payload: JSON.stringify({ code: p1.pairingCode })
    });
    expect(invalidated.statusCode).toBe(401);

    // Exhaust remaining global budget (6 failures so far -> 14 more across distinct forwarded IPs).
    for (let i = 0; i < 14; i += 1) {
      const res = await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: '127.0.0.1',
        headers: {
          host: '127.0.0.1',
          'x-forwarded-for': `203.0.113.${100 + i}`,
          'content-type': 'application/json'
        },
        payload: JSON.stringify({ token: 'bogus-token' })
      });
      expect(res.statusCode, `global attempt ${i + 7}`).toBe(401);
    }

    // 21st attempt from yet another IP -> 429 global rate limit.
    const globalLimited = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/pairings/claim',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1',
        'x-forwarded-for': '203.0.113.250',
        'content-type': 'application/json'
      },
      payload: JSON.stringify({ token: 'bogus-token' })
    });
    expect(globalLimited.statusCode).toBe(429);
    expect(globalLimited.json().error).toBe('pairing_rate_limited');
  });
});

describe('paired device access, host-GUI guard, CLI whitelist, and CSRF', () => {
  it('allows full paired_device workflow via direct IP and reverse proxy while enforcing all fine-grained guards', async () => {
    const dataDir = temporaryDirectory();
    const projectRoot = temporaryDirectory('sidera-proj-');
    mkdirSync(path.join(projectRoot, 'sub'), { recursive: true });
    const pickerSpy = vi.fn(async () => ({ cancelled: false as const, path: projectRoot }));
    const workbench = await createSideraApp({
      dataDir,
      projectRoots: [projectRoot],
      systemPathPicker: pickerSpy
    });
    openApps.push(workbench);

    const pairDevice = async (deviceLabel: string) => {
      const p = (
        await workbench.app.inject({
          method: 'POST',
          url: '/api/remote/pairings',
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({})
        })
      ).json().data;
      const c = await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: '100.88.1.9',
        headers: { host: '100.88.1.2:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ token: p.pairingToken, deviceLabel })
      });
      expect(c.statusCode).toBe(200);
      return {
        deviceId: c.json().data.deviceId as string,
        cookie: cookiePairFromSetCookie(extractSetCookie(c.headers['set-cookie']))
      };
    };

    const dev1 = await pairDevice('Phone One');
    const dev2 = await pairDevice('Phone Two');

    // Unauthenticated remote /api/** -> 401 remote_auth_required; static/health/status -> 200.
    for (const url of ['/api/chats', '/api/roles', '/api/ui-events', '/api/does-not-exist']) {
      const res = await workbench.app.inject({
        method: 'GET',
        url,
        remoteAddress: '100.88.1.9',
        headers: { host: '100.88.1.2:4519' }
      });
      expect(res.statusCode, url).toBe(401);
      expect(res.json().error, url).toBe('remote_auth_required');
    }
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/api/chats',
          remoteAddress: '127.0.0.1',
          headers: { host: '127.0.0.1', 'x-forwarded-for': '203.0.113.55' }
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/',
          remoteAddress: '100.88.1.9',
          headers: { host: '100.88.1.2:4519' }
        })
      ).statusCode
    ).toBe(200);

    const directHeaders = { host: '100.88.1.2:4519', cookie: dev1.cookie };
    const proxyHeaders = {
      host: '127.0.0.1:4519',
      'x-forwarded-for': '203.0.113.88',
      'x-forwarded-host': 'sidera.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://sidera.example.com',
      cookie: dev1.cookie
    };

    // Status omits host interface addresses for paired_device.
    const pairedStatus = (
      await workbench.app.inject({
        method: 'GET',
        url: '/api/remote/status',
        remoteAddress: '100.88.1.9',
        headers: directHeaders
      })
    ).json().data;
    expect(pairedStatus.authMode).toBe('paired_device');
    expect(pairedStatus.currentDeviceId).toBe(dev1.deviceId);
    expect(pairedStatus.addresses).toEqual([]);
    expect(pairedStatus.pairedDevicesCount).toBe(2);

    // Roles & chats & task-space & workspace-directories & whitelisted CLI endpoints.
    const roleRes = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'Remote Coder', instructions: 'help' })
    });
    expect(roleRes.statusCode).toBe(201);
    const roleId = roleRes.json().data.roleId as string;

    const chatRes = await workbench.app.inject({
      method: 'POST',
      url: '/api/chats',
      remoteAddress: '127.0.0.1',
      headers: { ...proxyHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify({ roleId, directory: projectRoot, title: 'Mobile Chat' })
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = chatRes.json().data.chatId as string;

    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/api/chats',
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/api/roles',
          remoteAddress: '127.0.0.1',
          headers: proxyHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: `/api/task-space/board?project=${encodeURIComponent(projectRoot)}`,
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/api/workspace-directories',
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: `/api/chats/${chatId}/workspace`,
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: `/api/cli/orchestration/inbox?chatId=${chatId}`,
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'POST',
          url: '/api/cli/orchestration/presence',
          remoteAddress: '127.0.0.1',
          headers: { ...proxyHeaders, 'content-type': 'application/json' },
          payload: JSON.stringify({ chatId, active: true, reason: 'typing' })
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await workbench.app.inject({
          method: 'GET',
          url: '/api/cli/worktrees/peer-bindings',
          remoteAddress: '100.88.1.9',
          headers: directHeaders
        })
      ).statusCode
    ).toBe(200);
    // Reaches the 7th whitelisted route handler (missing branch -> 400 invalid_request, not 403 cli_endpoint_local_only).
    const peersMissingBranch = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peers',
      remoteAddress: '100.88.1.9',
      headers: directHeaders
    });
    expect(peersMissingBranch.statusCode).toBe(400);
    expect(peersMissingBranch.json().error.code).not.toBe('cli_endpoint_local_only');
    const peersWithBranch = await workbench.app.inject({
      method: 'GET',
      url: `/api/cli/worktrees/peers?project=${encodeURIComponent(projectRoot)}&branch=main`,
      remoteAddress: '127.0.0.1',
      headers: proxyHeaders
    });
    expect(peersWithBranch.json().error?.code).not.toBe('cli_endpoint_local_only');
    expect(peersWithBranch.statusCode).not.toBe(403);
    expect(peersWithBranch.statusCode).not.toBe(401);

    expect(
      (
        await workbench.app.inject({
          method: 'POST',
          url: '/api/cli/orchestration/inbox/flush',
          remoteAddress: '100.88.1.9',
          headers: { ...directHeaders, 'content-type': 'application/json' },
          payload: JSON.stringify({ chatId })
        })
      ).statusCode
    ).toBe(200);
    for (const branchRoute of [
      '/api/cli/worktrees/archive-branch',
      '/api/cli/worktrees/recall-branch'
    ]) {
      const res = await workbench.app.inject({
        method: 'POST',
        url: branchRoute,
        remoteAddress: '100.88.1.9',
        headers: { ...directHeaders, 'content-type': 'application/json' },
        payload: '{}'
      });
      // Reaches the route handler's own validation (not 403 cli_endpoint_local_only).
      expect(res.statusCode, branchRoute).toBe(400);
      expect(res.json().error.code, branchRoute).not.toBe('cli_endpoint_local_only');
    }

    // Host-GUI Guard.
    const localAppsRes = await workbench.app.inject({
      method: 'GET',
      url: '/api/local-apps',
      remoteAddress: '100.88.1.9',
      headers: directHeaders
    });
    expect(localAppsRes.statusCode).toBe(200);
    expect(localAppsRes.json()).toEqual({ data: { apps: [] } });

    const pickRes = await workbench.app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify({ mode: 'directory' })
    });
    expect(pickRes.statusCode).toBe(403);
    expect(pickRes.json().error).toBe('host_gui_action_local_only');
    expect(pickerSpy).not.toHaveBeenCalled();

    const openLocalRes = await workbench.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/workspace/open-local`,
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    expect(openLocalRes.statusCode).toBe(403);
    expect(openLocalRes.json().error).toBe('host_gui_action_local_only');

    // Non-whitelisted /api/cli/** and whitelisted routes with x-sidera-cli-token -> 403 cli_endpoint_local_only.
    for (const req of [
      { method: 'GET' as const, url: '/api/cli/status' },
      { method: 'POST' as const, url: '/api/cli/dispatch/start' },
      { method: 'GET' as const, url: '/api/cli/worktrees' },
      { method: 'POST' as const, url: '/api/cli/worktrees/peers' }
    ]) {
      const res = await workbench.app.inject({
        method: req.method,
        url: req.url,
        remoteAddress: '100.88.1.9',
        headers:
          req.method === 'POST'
            ? { ...directHeaders, 'content-type': 'application/json' }
            : directHeaders,
        ...(req.method === 'POST' ? { payload: '{}' } : {})
      });
      expect(res.statusCode, `${req.method} ${req.url}`).toBe(403);
      expect(res.json(), `${req.method} ${req.url}`).toEqual({
        ok: false,
        error: {
          code: 'cli_endpoint_local_only',
          message: 'Internal CLI endpoints are restricted to local loopback.'
        }
      });
    }
    const cliWithToken = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peer-bindings',
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, 'x-sidera-cli-token': workbench.cliAuth.localCliToken }
    });
    expect(cliWithToken.statusCode).toBe(403);
    expect(cliWithToken.json().error.code).toBe('cli_endpoint_local_only');

    // Local-owner-only remote management guards.
    for (const req of [
      { method: 'POST' as const, url: '/api/remote/pairings', payload: '{}' },
      {
        method: 'PATCH' as const,
        url: '/api/remote/settings',
        payload: JSON.stringify({ machineLabel: 'Hijacked' })
      },
      { method: 'DELETE' as const, url: `/api/remote/devices/${dev2.deviceId}` }
    ]) {
      const res = await workbench.app.inject({
        method: req.method,
        url: req.url,
        remoteAddress: '100.88.1.9',
        headers:
          req.payload !== undefined
            ? { ...directHeaders, 'content-type': 'application/json' }
            : directHeaders,
        ...(req.payload !== undefined ? { payload: req.payload } : {})
      });
      expect(res.statusCode, `${req.method} ${req.url}`).toBe(403);
      expect(res.json().error, `${req.method} ${req.url}`).toBe('local_owner_required');
    }

    // Cross-site Origin rejected with 403 forbidden_origin.
    const csrfWrite = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '100.88.1.9',
      headers: {
        ...directHeaders,
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      payload: JSON.stringify({ name: 'CSRF' })
    });
    expect(csrfWrite.statusCode).toBe(403);
    expect(csrfWrite.json().error).toBe('forbidden_origin');

    const csrfSse = await workbench.app.inject({
      method: 'GET',
      url: '/api/ui-events',
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, origin: 'https://evil.example' }
    });
    expect(csrfSse.statusCode).toBe(403);

    // GET /api/remote/devices marks current device and omits token hash.
    const devicesRes = await workbench.app.inject({
      method: 'GET',
      url: '/api/remote/devices',
      remoteAddress: '100.88.1.9',
      headers: directHeaders
    });
    expect(devicesRes.statusCode).toBe(200);
    const items = devicesRes.json().data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items.find((d) => d.deviceId === dev1.deviceId)?.current).toBe(true);
    expect(items.find((d) => d.deviceId === dev2.deviceId)?.current).toBe(false);
    expect(items[0]).not.toHaveProperty('sessionTokenHash');

    // Self-logout revokes current device and clears cookie.
    const logoutRes = await workbench.app.inject({
      method: 'POST',
      url: '/api/remote/logout',
      remoteAddress: '100.88.1.9',
      headers: { ...directHeaders, 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutRes.json()).toEqual({ ok: true, data: { loggedOut: true } });
    expect(extractSetCookie(logoutRes.headers['set-cookie'])).toContain('Max-Age=0');

    const afterLogout = await workbench.app.inject({
      method: 'GET',
      url: '/api/chats',
      remoteAddress: '100.88.1.9',
      headers: directHeaders
    });
    expect(afterLogout.statusCode).toBe(401);

    // Self-DELETE revokes own device and clears cookie; unknown deviceId returns 404 for owner.
    const selfDelete = await workbench.app.inject({
      method: 'DELETE',
      url: `/api/remote/devices/${dev2.deviceId}`,
      remoteAddress: '100.88.1.9',
      headers: { host: '100.88.1.2:4519', cookie: dev2.cookie }
    });
    expect(selfDelete.statusCode).toBe(200);
    expect(selfDelete.json()).toEqual({
      ok: true,
      data: { revoked: true, deviceId: dev2.deviceId }
    });
    expect(extractSetCookie(selfDelete.headers['set-cookie'])).toContain('Max-Age=0');

    const missingDelete = await workbench.app.inject({
      method: 'DELETE',
      url: '/api/remote/devices/dev_nonexistent000000000000'
    });
    expect(missingDelete.statusCode).toBe(404);
    expect(missingDelete.json().error).toBe('device_not_found');
  });
});

describe('instant SSE revocation, wildcard listen normalization, and KeepAwakeController', () => {
  it('immediately closes paired_device SSE streams on revoke and on remoteEnabled=false without closing local SSE', async () => {
    const workbench = await createSideraApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = workbench.app.addresses().find((a) => typeof a !== 'string' && a.port > 0);
    const port = typeof addr === 'string' || addr === undefined ? 0 : addr.port;
    expect(port).toBeGreaterThan(0);

    const roleId = (
      await workbench.app.inject({
        method: 'POST',
        url: '/api/roles',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'SSE Role', instructions: 'hi' })
      })
    ).json().data.roleId as string;
    const chatId = (
      await workbench.app.inject({
        method: 'POST',
        url: '/api/chats',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ roleId })
      })
    ).json().data.chatId as string;

    const pair = async () => {
      const p = (
        await workbench.app.inject({
          method: 'POST',
          url: '/api/remote/pairings',
          headers: { 'content-type': 'application/json' },
          payload: '{}'
        })
      ).json().data;
      const c = await workbench.app.inject({
        method: 'POST',
        url: '/api/remote/pairings/claim',
        remoteAddress: '127.0.0.1',
        headers: {
          host: `127.0.0.1:${port}`,
          'x-forwarded-for': '203.0.113.77',
          'content-type': 'application/json'
        },
        payload: JSON.stringify({ token: p.pairingToken })
      });
      return {
        deviceId: c.json().data.deviceId as string,
        cookie: cookiePairFromSetCookie(extractSetCookie(c.headers['set-cookie']))
      };
    };

    const dev1 = await pair();
    const localStream = await openSseStream({
      port,
      path: '/api/ui-events',
      waitForChunk: ': connected'
    });
    const remoteUiStream = await openSseStream({
      port,
      path: '/api/ui-events',
      headers: { 'x-forwarded-for': '203.0.113.77', cookie: dev1.cookie },
      waitForChunk: ': connected'
    });
    const remoteChatStream = await openSseStream({
      port,
      path: `/api/chats/${chatId}/events`,
      headers: { 'x-forwarded-for': '203.0.113.77', cookie: dev1.cookie }
    });

    try {
      expect(localStream.statusCode).toBe(200);
      expect(remoteUiStream.statusCode).toBe(200);
      expect(remoteChatStream.statusCode).toBe(200);

      const delRes = await workbench.app.inject({
        method: 'DELETE',
        url: `/api/remote/devices/${dev1.deviceId}`
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({ ok: true, data: { revoked: true, deviceId: dev1.deviceId } });

      await waitWithin(remoteUiStream.closed, 1500, 'remote ui-events close');
      await waitWithin(remoteChatStream.closed, 1500, 'remote chat events close');
      expect(localStream.isClosed()).toBe(false);

      const nextHttp = await workbench.app.inject({
        method: 'GET',
        url: '/api/chats',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1', 'x-forwarded-for': '203.0.113.77', cookie: dev1.cookie }
      });
      expect(nextHttp.statusCode).toBe(401);
      expect(nextHttp.json().error).toBe('remote_auth_required');

      // Disabling remoteEnabled disconnects all remaining paired_device SSE streams.
      const dev2 = await pair();
      const dev2Stream = await openSseStream({
        port,
        path: '/api/ui-events',
        headers: { 'x-forwarded-for': '203.0.113.78', cookie: dev2.cookie },
        waitForChunk: ': connected'
      });
      expect(dev2Stream.statusCode).toBe(200);
      const disableRes = await workbench.app.inject({
        method: 'PATCH',
        url: '/api/remote/settings',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ remoteEnabled: false })
      });
      expect(disableRes.statusCode).toBe(200);
      await waitWithin(dev2Stream.closed, 1500, 'dev2 ui-events close on disable');
      expect(localStream.isClosed()).toBe(false);
    } finally {
      localStream.destroy();
      remoteUiStream.destroy();
      remoteChatStream.destroy();
    }
  });

  it('normalizes 0.0.0.0 runtime-endpoint.json baseUrl to http://127.0.0.1:<port> and prioritizes Tailscale addresses', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createSideraApp({ dataDir, remoteAccessEnabled: true });
    openApps.push(workbench);
    await workbench.app.listen({ host: '0.0.0.0', port: 0 });
    const addr = workbench.app.addresses().find((a) => typeof a !== 'string' && a.port > 0);
    const port = typeof addr === 'string' || addr === undefined ? 0 : addr.port;
    expect(port).toBeGreaterThan(0);

    const endpoint = readRuntimeEndpoint(dataDir);
    expect(endpoint).toBeDefined();
    expect(endpoint!.baseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(endpoint!.url).toBe(`http://127.0.0.1:${port}`);

    const status = (await workbench.app.inject({ method: 'GET', url: '/api/remote/status' })).json()
      .data;
    expect(status.listenHost).toBe('0.0.0.0');
    expect(status.listenPort).toBe(port);

    expect(normalizeWildcardToLoopback('0.0.0.0')).toBe('127.0.0.1');
    expect(normalizeWildcardToLoopback('::')).toBe('::1');
    expect(normalizeWildcardToLoopback('[::]')).toBe('::1');

    const withTailscale = detectAccessAddresses(4519, () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
      en0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '192.168.1.20/24' }],
      utun4: [{ address: '100.88.1.2', netmask: '255.192.0.0', family: 'IPv4', mac: '', internal: false, cidr: '100.88.1.2/10' }],
      awdl0: [{ address: '169.254.1.5', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '169.254.1.5/16' }],
      other0: [{ address: '100.63.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '100.63.0.1/16' }]
    }));
    expect(withTailscale).toEqual([
      { kind: 'tailscale', interface: 'utun4', address: '100.88.1.2', url: 'http://100.88.1.2:4519', recommended: true },
      { kind: 'lan', interface: 'en0', address: '192.168.1.20', url: 'http://192.168.1.20:4519', recommended: false },
      { kind: 'loopback', interface: 'lo0', address: '127.0.0.1', url: 'http://127.0.0.1:4519', recommended: false }
    ]);

    const lanOnly = detectAccessAddresses(4519, () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
      en0: [{ address: '10.0.0.8', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '10.0.0.8/24' }]
    }));
    expect(lanOnly[0]?.recommended).toBe(true);
    expect(lanOnly[0]?.kind).toBe('lan');
    expect(lanOnly[1]?.recommended).toBe(false);
  });

  it('manages KeepAwakeController via injected spawner and cleanly SIGTERMs on toggle and app.close()', async () => {
    const linux = new KeepAwakeController({ platform: 'linux' });
    expect(linux.isSupported()).toBe(false);
    expect(linux.setEnabled(true)).toBe(false);
    expect(linux.isActive()).toBe(false);

    const dataDir = temporaryDirectory();
    const fake = createFakeKeepAwakeSpawner();
    const workbench = await createSideraApp({
      dataDir,
      keepAwakeSpawner: fake.spawner
    });
    openApps.push(workbench);

    expect(fake.spawned).toHaveLength(0);
    const on1 = await workbench.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ keepAwakeEnabled: true })
    });
    expect(on1.statusCode).toBe(200);
    expect(on1.json().data.keepAwakeEnabled).toBe(true);
    expect(on1.json().data.keepAwakeActive).toBe(true);
    expect(fake.spawned).toHaveLength(1);
    expect(fake.spawned[0]!.command).toBe('/usr/bin/caffeinate');
    expect(fake.spawned[0]!.args).toEqual(['-i']);
    expect(fake.spawned[0]!.options).toEqual({ stdio: 'ignore', shell: false });
    expect(fake.spawned[0]!.unrefCalled()).toBe(true);

    // Idempotent second enable does not spawn a second child.
    await workbench.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ keepAwakeEnabled: true })
    });
    expect(fake.spawned).toHaveLength(1);

    // Toggle off sends SIGTERM.
    const off = await workbench.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ keepAwakeEnabled: false })
    });
    expect(off.json().data.keepAwakeActive).toBe(false);
    expect(fake.spawned[0]!.killCalls).toEqual(['SIGTERM']);

    // Re-enable and close app -> SIGTERM sent cleanly.
    await workbench.app.inject({
      method: 'PATCH',
      url: '/api/remote/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ keepAwakeEnabled: true })
    });
    expect(fake.spawned).toHaveLength(2);
    await workbench.close();
    openApps.pop();
    expect(fake.spawned[1]!.killCalls).toEqual(['SIGTERM']);

    // Reopening honors persisted keepAwakeEnabled=true and cleans up on close.
    const fake2 = createFakeKeepAwakeSpawner();
    const reopened = await createSideraApp({
      dataDir,
      keepAwakeSpawner: fake2.spawner
    });
    openApps.push(reopened);
    expect(fake2.spawned).toHaveLength(1);
    await reopened.close();
    openApps.pop();
    expect(fake2.spawned[0]!.killCalls).toEqual(['SIGTERM']);
  });

  it('applies 0005-remote-access-v1 migration and throttles device last_seen_at updates', () => {
    const dataDir = temporaryDirectory();
    const handle = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_REMOTE_ACCESS_MIGRATIONS }]
    });
    openDatabases.push(handle.db);
    expect(SERVER_REMOTE_ACCESS_MIGRATIONS.map((m) => m.id)).toEqual(['0005-remote-access-v1']);

    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const manager = new RemoteAccessManager({
      db: handle.db,
      now: () => new Date(nowMs)
    });
    const pairing = manager.createPairing({});
    const fakeReq = {
      raw: { socket: { remoteAddress: '100.88.1.9' } },
      ip: '100.88.1.9',
      hostname: '100.88.1.2',
      headers: { host: '100.88.1.2:4519', 'user-agent': 'Android Chrome' }
    } as unknown as import('fastify').FastifyRequest;

    const claimed = manager.claimPairing(fakeReq, { token: pairing.pairingToken });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    const initialLastSeen = claimed.device.lastSeenAt;

    // 10s later -> throttled (no DB update).
    nowMs += 10_000;
    const req1 = {
      ...fakeReq,
      headers: { ...fakeReq.headers, cookie: `${DEVICE_SESSION_COOKIE_NAME}=${claimed.sessionToken}` }
    } as unknown as import('fastify').FastifyRequest;
    expect(manager.classifyRequest(req1).authMode).toBe('paired_device');
    expect(manager.listDevices()[0]!.lastSeenAt).toBe(initialLastSeen);

    // 35s later -> updated.
    nowMs += 25_000;
    const req2 = {
      ...fakeReq,
      headers: { ...fakeReq.headers, cookie: `${DEVICE_SESSION_COOKIE_NAME}=${claimed.sessionToken}` }
    } as unknown as import('fastify').FastifyRequest;
    expect(manager.classifyRequest(req2).authMode).toBe('paired_device');
    expect(manager.listDevices()[0]!.lastSeenAt).toBe('2026-12-16T00:00:35.000Z');

    // Rate-limit window resets cleanly after 60s.
    for (let i = 0; i < 5; i += 1) {
      expect(manager.claimPairing(fakeReq, { token: 'bad' }).ok).toBe(false);
    }
    expect(manager.isPairingRateLimited(fakeReq)).toBe(true);
    nowMs += 60_001;
    expect(manager.isPairingRateLimited(fakeReq)).toBe(false);
    manager.close();
  });
});
