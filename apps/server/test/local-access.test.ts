import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import {
  WorkbenchConfigError,
  isLoopbackHost,
  isLoopbackPeer,
  normalizePeerAddress,
  resolveServerConfig
} from '../src/config.js';

const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-local-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const app of openApps.splice(0)) await app.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('local server configuration', () => {
  it('rejects wildcard, DNS, and non-loopback bind hosts', () => {
    for (const host of ['0.0.0.0', '::', '[::]', '127.attacker.example', 'example.com', '10.0.0.1']) {
      expect(() => resolveServerConfig({ WORKBENCH_HOST: host }), host).toThrow(
        WorkbenchConfigError
      );
    }
  });

  it('accepts only precise loopback hosts and normalizes IPv6 brackets', () => {
    expect(resolveServerConfig({ WORKBENCH_HOST: '127.0.0.1' }).host).toBe('127.0.0.1');
    expect(resolveServerConfig({ WORKBENCH_HOST: '127.0.0.42' }).host).toBe('127.0.0.42');
    expect(resolveServerConfig({ WORKBENCH_HOST: 'localhost' }).host).toBe('localhost');
    expect(resolveServerConfig({ WORKBENCH_HOST: '[::1]' }).host).toBe('::1');
    expect(isLoopbackHost('127.255.255.255')).toBe(true);
    expect(isLoopbackHost('127.attacker.example')).toBe(false);
    expect(isLoopbackHost('127.0.0.256')).toBe(false);
    expect(normalizePeerAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(isLoopbackPeer('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('203.0.113.9')).toBe(false);
  });
});

describe('local write peer guard', () => {
  it('rejects a non-local socket peer even with a forged local Host', async () => {
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);

    const response = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '203.0.113.9',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe('forbidden_peer');
  });

  it('rejects DNS masquerading as loopback and accepts IPv4-mapped loopback', async () => {
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);

    const dnsHost = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.attacker.example', 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(dnsHost.statusCode).toBe(403);
    expect(dnsHost.json().error).toBe('forbidden_host');

    const mapped = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '::ffff:127.0.0.1',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: '{}'
    });
    expect(mapped.statusCode).toBe(201);

    const localOrigin = await workbench.app.inject({
      method: 'POST',
      url: '/api/roles',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1:5173',
        'content-type': 'application/json'
      },
      payload: '{}'
    });
    expect(localOrigin.statusCode).toBe(201);
  });
});
