import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STRIPPED_HOST_ENV_KEYS,
  buildEffectivePath,
  buildSanitizedHostEnvOverlay
} from '../src/core/host-env.js';
import { createRedactor } from '../src/core/redaction.js';

describe('redaction', () => {
  it('redacts registered secrets >= 8 chars and leaves shorter values untouched', () => {
    const redactor = createRedactor(['short', 'super-secret-value-123']);
    redactor.addSecret('another-key-9876');
    expect(redactor.redact('token=super-secret-value-123 second=another-key-9876 short=short')).toBe(
      'token=[REDACTED] second=[REDACTED] short=short'
    );
  });

  it('redacts common API keys, bearer tokens, URL credentials, and PEM private keys', () => {
    const redactor = createRedactor();
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
    const input = [
      'openai=sk-1234567890abcdef123456',
      'anthropic=sk-ant-api03-abcdefghijklmnop123',
      'auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc',
      'url=https://alice:hunter2secret@proxy.internal:8443/v1',
      pem
    ].join('\n');

    const redacted = redactor.redact(input);
    expect(redacted).not.toContain('sk-1234567890abcdef123456');
    expect(redacted).not.toContain('sk-ant-api03-abcdefghijklmnop123');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(redacted).not.toContain('hunter2secret');
    expect(redacted).not.toContain('MIIEowIBAAKCAQEA');
    expect(redacted).toContain('https://alice:[REDACTED]@proxy.internal:8443/v1');
    expect(redacted).toContain('Bearer [REDACTED]');
  });

  it('redacts nested objects and handles circular references safely', () => {
    const redactor = createRedactor(['secret-token-xyz']);
    const cyclic: Record<string, unknown> = { nested: { key: 'val=secret-token-xyz' } };
    cyclic.self = cyclic;

    const out = redactor.redactUnknown(cyclic);
    expect((out.nested as Record<string, unknown>).key).toBe('val=[REDACTED]');
  });
});

describe('host-env', () => {
  it('strips polluted parent terminal env keys and prefixes', () => {
    const hostEnv: Record<string, string> = {
      KEEP_ME: 'yes',
      npm_config_cache: '/tmp/npm',
      npm_lifecycle_event: 'test',
      VSCODE_IPC_HOOK: '/tmp/vscode.sock'
    };
    for (const key of DEFAULT_STRIPPED_HOST_ENV_KEYS) {
      hostEnv[key] = '1';
    }

    const overlay = buildSanitizedHostEnvOverlay(hostEnv);
    for (const key of DEFAULT_STRIPPED_HOST_ENV_KEYS) {
      expect(overlay[key]).toBeNull();
    }
    expect(overlay.npm_config_cache).toBeNull();
    expect(overlay.npm_lifecycle_event).toBeNull();
    expect(overlay.VSCODE_IPC_HOOK).toBeNull();
    expect('KEEP_ME' in overlay).toBe(false);
    expect('NO_PROXY' in overlay).toBe(false);
  });

  it('preserves proxy vars and merges loopback NO_PROXY / no_proxy entries when proxy is active', () => {
    const overlay = buildSanitizedHostEnvOverlay({
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      NO_PROXY: 'corp.internal, localhost',
      no_proxy: 'internal.svc'
    });

    expect('HTTPS_PROXY' in overlay).toBe(false);
    expect(overlay.NO_PROXY).toBe('corp.internal,localhost,internal.svc,127.0.0.1,::1');
    expect(overlay.no_proxy).toBe('corp.internal,localhost,internal.svc,127.0.0.1,::1');
  });

  it('prepends host Node bin dir and guarantees /usr/bin and /bin in effective PATH', () => {
    const nodeDir = path.dirname(process.execPath);
    const effective = buildEffectivePath('/custom/bin');
    const parts = effective.split(path.delimiter);
    expect(parts[0]).toBe(nodeDir);
    expect(parts).toContain('/custom/bin');
    expect(parts).toContain('/usr/bin');
    expect(parts).toContain('/bin');
  });
});
