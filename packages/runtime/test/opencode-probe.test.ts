import { describe, expect, it } from 'vitest';

import { runOpenCodeProbe, readScopeInventory } from '../src/adapters/opencode/probe.js';
import type { SafeProbeClient } from '../src/adapters/opencode/safe-client.js';
import { createProbeOwnershipManifest } from '../src/adapters/opencode/probe-policy.js';

const ALPHA = '/tmp/w02-f1-alpha';
const BETA = '/tmp/w02-f1-beta';

function fakeClient(ready: boolean): {
  client: SafeProbeClient;
  calls: string[];
} {
  const calls: string[] = [];
  const manifest = createProbeOwnershipManifest({
    probeRunId: 'run-metadata',
    allowedDirectories: [ALPHA, BETA],
    allowedAgents: ['probe-alpha']
  });
  const client = {
    manifest,
    async info() {
      calls.push('info');
      return { version: '2.2.7', pid: 1 };
    },
    async modelReadiness() {
      calls.push('modelReadiness');
      return ready
        ? { ready: true, variants: ['max'] }
        : { ready: false, reason: 'go-route-not-listed', variants: [] };
    },
    async listAgents(directory: string) {
      calls.push(`agents:${directory}`);
      return [
        { id: directory === ALPHA ? 'scope-alpha-agent' : 'scope-beta-agent', name: 'probe', mode: 'primary' }
      ];
    },
    async listSkills(directory: string) {
      calls.push(`skills:${directory}`);
      return [
        {
          id: directory === ALPHA ? 'unique-alpha-skill' : 'unique-beta-skill',
          name: directory === ALPHA ? 'unique-alpha-skill' : 'unique-beta-skill',
          path: `${directory}/SKILL.md`
        },
        { id: 'shared', name: 'shared-skill', path: '/shared/SKILL.md' }
      ];
    },
    async listMcp(directory: string) {
      calls.push(`mcp:${directory}`);
      return [
        {
          name: directory === ALPHA ? 'unique-alpha-mcp' : 'unique-beta-mcp',
          status: { status: 'disabled' }
        }
      ];
    },
    async listConfig(directory: string) {
      calls.push(`config:${directory}`);
      return [{ type: 'document', path: `${directory}/opencode.json` }];
    },
    async createOwnedSession() {
      calls.push('createOwnedSession');
      throw new Error('must not create a session in metadata-only mode');
    }
  } as unknown as SafeProbeClient;
  return { client, calls };
}

describe('W02-F1 probe modes', () => {
  it('waits for named fixtures instead of stopping at the first global Skill', async () => {
    let skillCalls = 0;
    const client = {
      async listAgents() {
        return [{ id: 'scope-alpha-agent', name: 'a', mode: 'primary' }];
      },
      async listSkills() {
        skillCalls += 1;
        return skillCalls === 1
          ? [{ id: 'global', name: 'global-skill', path: '/global/SKILL.md' }]
          : [{ id: 'alpha', name: 'unique-alpha-skill', path: `${ALPHA}/SKILL.md` }];
      },
      async listMcp() {
        return [{ name: 'unique-alpha-mcp', status: { status: 'disabled' } }];
      },
      async listConfig() {
        return [{ type: 'document', path: `${ALPHA}/opencode.json` }];
      }
    } as unknown as SafeProbeClient;

    const inventory = await readScopeInventory(client, ALPHA, {
      expected: { skills: ['unique-alpha-skill'], mcp: ['unique-alpha-mcp'] },
      waitMs: 1_500
    });
    expect(skillCalls).toBeGreaterThan(1);
    expect(inventory.ready).toBe(true);
    expect(inventory.missing.skills).toEqual([]);
  });

  it('does not create or move any session in metadata-only mode', async () => {
    const { client, calls } = fakeClient(false);
    const report = await runOpenCodeProbe({
      client,
      alphaDirectory: ALPHA,
      betaDirectory: BETA,
      mode: 'metadata-only'
    });

    expect(report.mode).toBe('metadata-only');
    expect(report.checks.find((check) => check.id === 'model.catalog')).toMatchObject({
      status: 'unconfirmed'
    });
    expect(report.checks.find((check) => check.id === 'scope.skills')).toMatchObject({
      status: 'pass'
    });
    expect(report.checks.find((check) => check.id === 'safe-empty-session')).toMatchObject({
      status: 'unconfirmed'
    });
    expect(calls).not.toContain('createOwnedSession');
    expect(report.facts.probeRunId).toBe('run-metadata');
  });

  it('does not create a safe session when the Go catalog is not ready', async () => {
    const { client, calls } = fakeClient(false);
    const report = await runOpenCodeProbe({
      client,
      alphaDirectory: ALPHA,
      betaDirectory: BETA,
      mode: 'safe-empty-session'
    });

    expect(report.checks.find((check) => check.id === 'safe-empty-session')).toMatchObject({
      status: 'unconfirmed'
    });
    expect(calls).not.toContain('createOwnedSession');
  });
});
