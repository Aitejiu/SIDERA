import { describe, expect, it } from 'vitest';

import { resolveDevProxyTarget } from '../vite.config.js';

describe('Vite dev proxy target', () => {
  it('uses the same default backend as the server', () => {
    expect(resolveDevProxyTarget({})).toBe('http://127.0.0.1:4519');
  });

  it('follows a configured WORKBENCH_PORT', () => {
    expect(resolveDevProxyTarget({ WORKBENCH_PORT: '4523' })).toBe('http://127.0.0.1:4523');
  });

  it('maps a wildcard bind host to loopback for the proxy client', () => {
    expect(
      resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: '0.0.0.0' })
    ).toBe('http://127.0.0.1:4523');
  });

  it('brackets IPv6 literals exactly once and normalizes wildcard IPv6', () => {
    for (const host of ['::1', '[::1]']) {
      const target = resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: host });
      expect(target).toBe('http://[::1]:4523');
      const url = new URL(target);
      expect(url.host).toBe('[::1]:4523');
      expect(url.port).toBe('4523');
    }

    expect(
      resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: '::' })
    ).toBe('http://[::1]:4523');
    expect(
      resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: '[::]' })
    ).toBe('http://[::1]:4523');
  });

  it('keeps IPv4 and hostname targets URL-parseable', () => {
    const ipv4 = resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: '127.0.0.1' });
    expect(new URL(ipv4).hostname).toBe('127.0.0.1');
    const hostname = resolveDevProxyTarget({ WORKBENCH_PORT: '4523', WORKBENCH_HOST: 'localhost' });
    expect(new URL(hostname).hostname).toBe('localhost');
  });

  it('rejects an invalid port with a clear message', () => {
    expect(() => resolveDevProxyTarget({ WORKBENCH_PORT: 'not-a-port' })).toThrow(
      /WORKBENCH_PORT must be an integer/
    );
  });
});
