import { describe, expect, it } from 'vitest';

import {
  ProbePolicyError,
  W02_PROBE_MODEL,
  assertAllowedDirectory,
  assertExplicitProbeModel,
  assertIdleSession,
  assertOwnedSession,
  assertSessionMetadata,
  createProbeOwnershipManifest,
  createProbeRequestPolicy,
  evaluateModelReadiness,
  isLoopbackBaseUrl
} from '../src/adapters/opencode/probe-policy.js';

const BASE = 'http://127.0.0.1:4664';
const ALPHA = '/tmp/workbench-f1-alpha';
const BETA = '/tmp/workbench-f1-beta';

function policy() {
  return createProbeRequestPolicy(BASE);
}

function url(path: string, query = ''): URL {
  return new URL(`${BASE}${path}${query}`);
}

describe('W02-F1 request policy', () => {
  it('allows only the named metadata reads and safe-empty session operations', () => {
    const requestPolicy = policy();
    for (const [method, path] of [
      ['GET', '/api/info'],
      ['GET', '/api/location'],
      ['GET', '/api/model'],
      ['GET', '/api/agent'],
      ['GET', '/api/skill'],
      ['GET', '/api/mcp'],
      ['GET', '/api/config'],
      ['GET', '/api/session/ses_1'],
      ['GET', '/api/session/ses_1/message'],
      ['POST', '/api/session'],
      ['POST', '/api/session/ses_1/move'],
      ['POST', '/api/session/ses_1/model'],
      ['POST', '/api/session/ses_1/agent'],
      ['POST', '/api/session/ses_1/interrupt']
    ]) {
      expect(() => requestPolicy.assertRequest(method!, url(path!)), `${method} ${path}`).not.toThrow();
    }
    expect(() =>
      requestPolicy.assertRequest('GET', url('/api/skill', '?location%5Bdirectory%5D=%2Ftmp%2Fa'))
    ).not.toThrow();
    expect(() =>
      requestPolicy.assertRequest('GET', url('/api/session/ses_1/message', '?order=asc'))
    ).not.toThrow();
  });

  it('rejects model entry points, approval/inbox/resume and generic writes before fetch', () => {
    const requestPolicy = policy();
    const rejected: [string, string][] = [
      ['POST', '/api/session/ses_1/prompt'],
      ['POST', '/api/session/ses_1/command'],
      ['POST', '/api/session/ses_1/synthetic'],
      ['POST', '/api/session/ses_1/shell'],
      ['POST', '/api/session/ses_1/permission'],
      ['POST', '/api/session/ses_1/permission/per_1/reply'],
      ['POST', '/api/session/ses_1/inbox'],
      ['POST', '/api/session/ses_1/fork'],
      ['POST', '/api/session/ses_1/compact'],
      ['POST', '/api/session/ses_1/revert/commit'],
      ['POST', '/api/session/ses_1/background'],
      ['GET', '/api/event'],
      ['POST', '/api/location/reload'],
      ['PATCH', '/api/session/ses_1'],
      ['DELETE', '/api/session/ses_1']
    ];
    for (const [method, path] of rejected) {
      expect(() => requestPolicy.assertRequest(method, url(path)), `${method} ${path}`).toThrow(
        ProbePolicyError
      );
    }
  });

  it('rejects a different origin and unknown query parameters', () => {
    const requestPolicy = policy();
    expect(() =>
      requestPolicy.assertRequest('GET', new URL('http://127.0.0.1:9999/api/info'))
    ).toThrow(/origin/);
    expect(() => requestPolicy.assertRequest('GET', url('/api/info', '?debug=true'))).toThrow(
      /query/
    );
    expect(() =>
      requestPolicy.assertRequest('GET', url('/api/session/ses_1', '?resume=true'))
    ).toThrow(/query/);
    expect(() =>
      requestPolicy.assertRequest('POST', url('/api/session/ses_1/move', '?force=true'))
    ).toThrow(/query/);
  });
});

describe('W02-F1 model and ownership guards', () => {
  it('requires the exact explicit Go route', () => {
    expect(assertExplicitProbeModel(W02_PROBE_MODEL)).toEqual(W02_PROBE_MODEL);
    expect(() => assertExplicitProbeModel(undefined)).toThrow(/explicit/);
    expect(() => assertExplicitProbeModel({ providerID: 'opencode', id: 'big-pickle' })).toThrow(
      /explicit/
    );
    expect(() =>
      assertExplicitProbeModel({ ...W02_PROBE_MODEL, variant: 'low' })
    ).toThrow(/explicit/);
  });

  it('reports catalog readiness without falling back to another model', () => {
    expect(
      evaluateModelReadiness([
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }],
          status: 'active',
          enabled: true
        }
      ])
    ).toMatchObject({ ready: true, variants: ['max'] });

    expect(evaluateModelReadiness([])).toMatchObject({ ready: false, reason: 'go-route-not-listed' });
    expect(
      evaluateModelReadiness([
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: true
        }
      ])
    ).toMatchObject({ ready: false, reason: 'go-max-reasoning-mismatch' });
    expect(
      evaluateModelReadiness([
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }]
        } as never
      ])
    ).toMatchObject({ ready: false, reason: 'go-route-not-enabled' });
    expect(
      evaluateModelReadiness([
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'low' }],
          status: 'active',
          enabled: true
        }
      ])
    ).toMatchObject({ ready: false, reason: 'go-max-variant-missing' });
    expect(
      evaluateModelReadiness([
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          variants: [{ id: 'max' }],
          status: 'active',
          enabled: false
        }
      ])
    ).toMatchObject({ ready: false, reason: 'go-route-not-enabled' });
  });

  it('only accepts owned sessions with matching metadata and idle state', () => {
    const manifest = createProbeOwnershipManifest({
      probeRunId: 'run-1',
      allowedDirectories: [ALPHA, BETA]
    });
    const session = {
      id: 'ses_1',
      projectID: 'p',
      location: { directory: ALPHA },
      metadata: { probeRunId: 'run-1', owner: 'workbench-w02-f1' },
      time: { created: 1, updated: 1 }
    };
    expect(() => assertAllowedDirectory(manifest, ALPHA)).not.toThrow();
    expect(() => assertAllowedDirectory(manifest, '/tmp/other')).toThrow(/allowed/);
    expect(() => assertOwnedSession(manifest, 'ses_1')).toThrow(/not created/);
    expect(() => assertSessionMetadata(manifest, session)).not.toThrow();
    expect(() => assertIdleSession(session)).not.toThrow();
    expect(() =>
      assertIdleSession({ ...session, time: { created: 1, updated: 2, busy: 10, idle: 5 } })
    ).toThrow(/busy/);

    manifest.sessions.push('ses_1');
    expect(() => assertOwnedSession(manifest, 'ses_1')).not.toThrow();
  });

  it('accepts only loopback probe servers', () => {
    expect(isLoopbackBaseUrl('http://127.0.0.1:4664')).toBe(true);
    expect(isLoopbackBaseUrl('http://localhost:4664')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::1]:4664')).toBe(true);
    expect(isLoopbackBaseUrl('https://example.com')).toBe(false);
  });
});
