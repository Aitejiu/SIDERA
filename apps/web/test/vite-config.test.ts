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

  it('rejects an invalid port with a clear message', () => {
    expect(() => resolveDevProxyTarget({ WORKBENCH_PORT: 'not-a-port' })).toThrow(
      /WORKBENCH_PORT must be an integer/
    );
  });
});
